/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { SummaryType } from "@fluidframework/driver-definitions";
import { channelsTreeName } from "@fluidframework/runtime-definitions/internal";
import {
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";
import type { ITestFluidObject } from "@fluidframework/test-utils/internal";
import { TreeBeta } from "@fluidframework/tree/internal";
import type { ISharedTree } from "@fluidframework/tree/internal/test";

import type { CompactionBenchmarkCase } from "./cases.js";
import {
	collectCustomMetadata,
	getRetainedCommits,
	measureSummary,
	validateCompactionMeasurements,
	type CompactionMeasurement,
	type CompactionTiming,
} from "./measurements.js";
import {
	assertContent,
	channelIds,
	pairKeys,
	type BenchmarkBaseline,
	type Scenario,
} from "./scenario.js";

interface CompactionTimings {
	local: CompactionTiming;
	summarizer: CompactionTiming;
}

export async function verifyCompaction(
	scenario: Scenario,
	baseline: BenchmarkBaseline,
	timings: CompactionTimings,
	testCase: CompactionBenchmarkCase,
): Promise<void> {
	const { local, summary, expected, expectedMetadata, selectedCount } = baseline;
	if (testCase.reduction !== "age") {
		assert.equal(
			timings.local.pairs.length,
			selectedCount - Math.ceil(selectedCount / testCase.groupSize),
		);
		assert(timings.local.pairs.length > 0);
	} else {
		assert.equal(baseline.trimmedWorkloadCount, 0);
		assert.equal(baseline.retainedWorkloadCount, testCase.profile.opCount);
		assert.deepEqual(timings.local.ageTiers, timings.summarizer.ageTiers);
		for (const timing of [timings.local, timings.summarizer]) {
			assert(timing.ageTiers !== undefined);
			const [recent] = timing.ageTiers;
			assert.equal(
				recent.afterCommits,
				recent.beforeCommits,
				"Keep every edit under one hour old",
			);
			assert.equal(
				timing.ageTiers.reduce((sum, tier) => sum + tier.beforeCommits, 0),
				baseline.retainedWorkloadCount,
			);
			assert.equal(
				timing.ageTiers.reduce((sum, tier) => sum + tier.beforeCommits - tier.afterCommits, 0),
				timing.pairs.length,
			);
		}
	}
	assert.equal(timings.summarizer.pairs.length, timings.local.pairs.length);
	assert.equal(scenario.container.deltaManager.lastSequenceNumber, local.lastSequenceNumber);
	assert.equal(
		scenario.container.deltaManager.minimumSequenceNumber,
		local.minimumSequenceNumber,
	);
	assert.deepEqual(getRetainedCommits(local.trees.control), local.commits.control);
	for (const key of pairKeys) {
		assert.deepEqual(TreeBeta.exportConcise(scenario.views[key].root), expected);
		assert.deepEqual(
			collectCustomMetadata(getRetainedCommits(local.trees[key])),
			expectedMetadata,
		);
	}
	assert.equal(
		baseline.summaryContainer.deltaManager.lastSequenceNumber,
		summary.lastSequenceNumber,
	);
	assert.equal(
		baseline.summaryContainer.deltaManager.minimumSequenceNumber,
		summary.minimumSequenceNumber,
	);
	assert.deepEqual(getRetainedCommits(summary.trees.control), summary.commits.control);
	assert.deepEqual(
		collectCustomMetadata(getRetainedCommits(summary.trees.compacted)),
		expectedMetadata,
	);
	Object.values(summary.trees).forEach((tree) =>
		assertContent(scenario.document, tree, expected),
	);
	await scenario.synchronizeActive();
	assert.deepEqual(getRetainedCommits(local.trees.control), local.commits.control);
	assert.deepEqual(getRetainedCommits(summary.trees.control), summary.commits.control);
}

/** Verifies both reload paths and returns measurements from the snapshots they loaded. */
export async function verifyReloadsAndMeasure(
	scenario: Scenario,
	baseline: BenchmarkBaseline,
	timings: CompactionTimings,
): Promise<[CompactionMeasurement, CompactionMeasurement]> {
	const { local, summary, expected, expectedMetadata, summaryObject } = baseline;
	const { document } = scenario;
	const { factory } = document;
	assert(scenario.dataObject.runtime.idCompressor !== undefined);
	const localRuntime = new MockFluidDataStoreRuntime({
		idCompressor: scenario.dataObject.runtime.idCompressor,
	});
	const localReload = (await factory.load(
		localRuntime,
		"local-reloaded",
		{
			deltaConnection: localRuntime.createDeltaConnection(),
			objectStorage: MockStorage.createFromSummary(timings.local.after.summary),
		},
		factory.attributes,
	)) as ISharedTree;
	const localReloadView = localReload.viewWith(document.viewConfig);
	try {
		assert.deepEqual(TreeBeta.exportConcise(localReloadView.root), expected);
		assert.deepEqual(collectCustomMetadata(getRetainedCommits(localReload)), expectedMetadata);
		assert.equal(
			getRetainedCommits(localReload).length,
			getRetainedCommits(local.trees.compacted).length,
		);
	} finally {
		localReloadView.dispose();
	}
	const { summaryTree, summaryVersion } = await document.summarizeNow(baseline.summarizer, {
		reason: "history compaction size",
		fullTree: true,
	});
	const loaded = await document.loadDocument(summaryVersion);
	const loadedObject = (await loaded.getEntryPoint()) as ITestFluidObject;
	for (const key of pairKeys) {
		const tree = await loadedObject.getSharedObject<ISharedTree>(channelIds[key]);
		assert.deepEqual(collectCustomMetadata(getRetainedCommits(tree)), expectedMetadata);
		assert.equal(
			getRetainedCommits(tree).length,
			getRetainedCommits(summary.trees[key]).length,
		);
		assertContent(document, tree, expected);
	}
	const channelSummaries = pairKeys.map((key) => {
		let channel = summaryTree;
		for (const part of [
			channelsTreeName,
			summaryObject.runtime.id,
			channelsTreeName,
			channelIds[key],
		]) {
			const child = channel.tree[part];
			assert(child?.type === SummaryType.Tree, `Expected full summary tree at ${part}`);
			channel = child;
		}
		return channel;
	});
	const measurements: [CompactionMeasurement, CompactionMeasurement] = [
		{
			location: "local",
			before: local.sizes.control,
			after: timings.local.after.size,
			beforeCommits: local.commits.control.length,
			afterCommits: getRetainedCommits(local.trees.compacted).length,
			compactionMs: timings.local.compactionMs,
			pairCount: timings.local.pairs.length,
			minimumSequenceNumber: local.minimumSequenceNumber,
			...(timings.local.ageTiers === undefined ? {} : { ageTiers: timings.local.ageTiers }),
		},
		{
			location: "summarizer",
			before: measureSummary(channelSummaries[0]),
			after: measureSummary(channelSummaries[1]),
			beforeCommits: summary.commits.control.length,
			afterCommits: getRetainedCommits(summary.trees.compacted).length,
			compactionMs: timings.summarizer.compactionMs,
			pairCount: timings.summarizer.pairs.length,
			minimumSequenceNumber: summary.minimumSequenceNumber,
			...(timings.summarizer.ageTiers === undefined
				? {}
				: { ageTiers: timings.summarizer.ageTiers }),
		},
	];
	for (const [index, timing] of [timings.local, timings.summarizer].entries()) {
		assert.deepEqual(measurements[index].before, timing.before.size);
		assert.deepEqual(measurements[index].after, timing.after.size);
	}
	return measurements;
}

/** Checks scenario outcomes before they are passed to the reporter. */
export function verifyMeasurements(
	measurements: readonly [local: CompactionMeasurement, summarizer: CompactionMeasurement],
): void {
	const [local, summary] = measurements;
	assert.equal(local.beforeCommits, summary.beforeCommits);
	assert.equal(local.afterCommits, summary.afterCommits);
	for (const { beforeCommits, afterCommits, pairCount } of measurements) {
		assert.equal(afterCommits, beforeCommits - pairCount);
	}
	validateCompactionMeasurements(measurements);
}
