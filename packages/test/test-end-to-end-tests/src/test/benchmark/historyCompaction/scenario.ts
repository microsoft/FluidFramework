/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import type { ITestObjectProviderOptions } from "@fluid-private/test-version-utils";
import type { IContainer } from "@fluidframework/container-definitions/internal";
import type { ContainerRuntime } from "@fluidframework/container-runtime/internal";
import { SummaryType } from "@fluidframework/driver-definitions";
import { channelsTreeName } from "@fluidframework/runtime-definitions/internal";
import {
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";
import type {
	ITestFluidObject,
	ITestObjectProvider,
} from "@fluidframework/test-utils/internal";
import { TreeBeta } from "@fluidframework/tree/internal";
import {
	measureSharedTreeSummary,
	type ISharedTree,
} from "@fluidframework/tree/internal/test";

import { createDocument } from "../DocumentCreator.js";
import type { DocumentSharedTree } from "../DocumentSharedTree.js";

import { maxCompactionAcknowledgmentCount, type CompactionBenchmarkCase } from "./cases.js";
import type { CompactionDocumentRow } from "./documents.js";
import {
	collectCustomMetadata,
	getRetainedCommits,
	validateCompactionMeasurements,
	type Commit,
	type CompactionMeasurement,
	type CompactionTiming,
} from "./measurements.js";

interface Paired<T> {
	control: T;
	compacted: T;
}
export const pairKeys = ["control", "compacted"] as const;
export const channelIds = { control: "uncompacted", compacted: "compacted" } as const;

export interface BenchmarkResources {
	containers: IContainer[];
	forks: ReturnType<ISharedTree["kernel"]["getLocalBranch"]>[];
}

interface CompactionTimings {
	local: CompactionTiming;
	summarizer: CompactionTiming;
}

interface ClientHistory {
	trees: Paired<ISharedTree>;
	commits: Paired<Commit[]>;
	workloads: Paired<Commit[]>;
	minimumSequenceNumber: number;
	lastSequenceNumber: number;
}

interface BenchmarkBaseline {
	local: ClientHistory;
	summary: ClientHistory;
	summaryContainer: IContainer;
	summarizer: Awaited<ReturnType<DocumentSharedTree["createSummarizer"]>>["summarizer"];
	summaryObject: ITestFluidObject;
	expected: { acknowledgment: number; rows: CompactionDocumentRow[] };
	expectedMetadata: unknown[];
	retainedWorkloadCount: number;
	trimmedWorkloadCount: number;
	eligibleCount: number;
	selectedCount: number;
	assertPausedWriter: () => void;
}

async function loadTrees(dataObject: ITestFluidObject): Promise<Paired<ISharedTree>> {
	const [control, compacted] = await Promise.all(
		pairKeys.map(async (key) => dataObject.getSharedObject<ISharedTree>(channelIds[key])),
	);
	return { control, compacted };
}

function captureHistories(trees: Paired<ISharedTree>): Paired<Commit[]> {
	return {
		control: getRetainedCommits(trees.control),
		compacted: getRetainedCommits(trees.compacted),
	};
}

interface Scenario {
	provider: ITestObjectProvider;
	document: DocumentSharedTree;
	container: IContainer;
	dataObject: ITestFluidObject;
	trees: Paired<ISharedTree>;
	views: Paired<ReturnType<DocumentSharedTree["createView"]>>;
	initialCounts: Paired<number>;
	laggingContainer: IContainer | undefined;
	synchronizeActive: () => Promise<void>;
}

export async function setupScenario(
	getTestObjectProvider: (options?: ITestObjectProviderOptions) => ITestObjectProvider,
	testCase: CompactionBenchmarkCase,
	resources: BenchmarkResources,
): Promise<Scenario> {
	const provider = getTestObjectProvider({ syncSummarizer: true });
	let laggingContainer: IContainer | undefined;
	const document = createDocument(
		{
			testName: `SharedTree history compaction - ${testCase.document.name}`,
			provider,
			documentType: "DocumentSharedTree",
			documentTypeInfo: {
				rowCount: testCase.profile.rowCount,
				retainHistory: testCase.retainHistory,
			},
		},
		{
			channelIds: pairKeys.map((key) => channelIds[key]),
			onContainerCreated: (client) => resources.containers.push(client),
			// Global synchronization would resume the intentionally delayed writer.
			synchronize: async (): Promise<void> =>
				provider.ensureSynchronized(
					...resources.containers.filter(
						(client) => client !== laggingContainer && !client.closed,
					),
				),
		},
	);
	await document.initializeDocument(testCase.document.initialRows);
	const container = document.mainContainer;
	assert(container !== undefined);
	const dataObject = (await container.getEntryPoint()) as ITestFluidObject;
	const trees = await loadTrees(dataObject);
	const views = {
		control: document.createView(trees.control),
		compacted: document.createView(trees.compacted),
	};
	const initialCounts = {
		control: getRetainedCommits(trees.control).length,
		compacted: getRetainedCommits(trees.compacted).length,
	};
	assert.equal(initialCounts.control, initialCounts.compacted);
	if (testCase.eligibility === "partial") {
		laggingContainer = await document.loadDocument();
	}
	return {
		provider,
		document,
		container,
		dataObject,
		trees,
		views,
		initialCounts,
		laggingContainer,
		synchronizeActive: async (): Promise<void> => document.synchronize(),
	};
}

function editMetadata(
	testCase: CompactionBenchmarkCase,
	index: number,
): { operation: string; editIndex: number; rowId: number; note: string } {
	return {
		operation: testCase.document.edits[index].operation,
		editIndex: index,
		rowId: testCase.document.edits[index].rowId,
		note: "m".repeat(256),
	};
}

export async function applyWorkload(
	scenario: Scenario,
	testCase: CompactionBenchmarkCase,
): Promise<{ prefixSequence: number; workloadSequence: number }> {
	const { provider, container, trees, views, laggingContainer, initialCounts } = scenario;
	const { document, eligibility, profile, withMetadata, retainHistory } = testCase;
	const eligiblePrefix =
		eligibility === "full" ? profile.opCount : Math.floor(profile.opCount / 2);
	let prefixSequence = container.deltaManager.lastSequenceNumber;
	for (let index = 0; index < profile.opCount; index++) {
		if (laggingContainer !== undefined && index === eligiblePrefix) {
			await provider.ensureSynchronized();
			prefixSequence = container.deltaManager.lastSequenceNumber;
			const laggingObject = (await laggingContainer.getEntryPoint()) as ITestFluidObject;
			laggingObject.root.set("compaction-boundary", index);
			await provider.ensureSynchronized();
			await provider.opProcessingController.pauseProcessing(laggingContainer);
			assert(laggingContainer.deltaManager.active, "The delayed client must be a writer");
		}
		const edit = document.edits[index];
		for (const key of pairKeys) {
			const view = views[key];
			view.runTransaction(
				() => {
					switch (edit.operation) {
						case "replace-value":
							view.root.rows[edit.index].value = edit.value;
							break;
						case "insert-row":
							view.root.rows.insertAt(edit.index, { id: edit.rowId, value: edit.value });
							break;
						case "delete-row":
							view.root.rows.removeAt(edit.index);
							break;
						default:
							assert.fail("Unknown example edit");
					}
				},
				withMetadata ? { customMetadata: editMetadata(testCase, index) } : undefined,
			);
		}
	}
	await scenario.synchronizeActive();
	const workloadSequence = container.deltaManager.lastSequenceNumber;
	if (laggingContainer !== undefined) {
		assert(laggingContainer.deltaManager.lastSequenceNumber < workloadSequence);
		assert(prefixSequence < workloadSequence);
	}
	for (const key of pairKeys) {
		const tree = trees[key];
		const retainedCount = getRetainedCommits(tree).length;
		const authoredCount = initialCounts[key] + profile.opCount;
		if (retainHistory === true) {
			assert.equal(retainedCount, authoredCount);
		} else {
			assert(retainedCount <= authoredCount);
			assert(retainedCount >= Math.min(retainHistory, authoredCount));
		}
		assert.equal(tree.kernel.getLocalBranch().getHead(), tree.kernel.getTrunkHead());
	}
	return { prefixSequence, workloadSequence };
}

function assertContent(
	document: DocumentSharedTree,
	tree: ISharedTree,
	expected: BenchmarkBaseline["expected"],
): void {
	const view = tree.viewWith(document.viewConfig);
	try {
		assert.deepEqual(TreeBeta.exportConcise(view.root), expected);
	} finally {
		view.dispose();
	}
}

/** Establishes benchmark boundaries and captures the baseline, not production eligibility rules. */
export async function prepareBenchmarkBaseline(
	scenario: Scenario,
	testCase: CompactionBenchmarkCase,
	workload: { prefixSequence: number; workloadSequence: number },
	resources: BenchmarkResources,
): Promise<BenchmarkBaseline> {
	const { document, container, trees, views, laggingContainer, initialCounts, dataObject } =
		scenario;
	const { eligibility, profile, reduction, withMetadata, retainHistory } = testCase;
	const { prefixSequence, workloadSequence } = workload;
	const { container: summaryContainer, summarizer } = await document.createSummarizer();
	await document.summarizeNow(summarizer, {
		reason: "acknowledge uncompacted history",
		fullTree: true,
	});
	await scenario.synchronizeActive();
	// Deliver the collaboration boundary through real tree ops on both channels.
	let acknowledgmentCount = 0;
	const requiredSequence = laggingContainer === undefined ? workloadSequence : prefixSequence;
	for (
		let acknowledgment = 0;
		acknowledgment < maxCompactionAcknowledgmentCount;
		acknowledgment++
	) {
		for (const key of pairKeys) {
			views[key].root.acknowledgment++;
		}
		acknowledgmentCount++;
		await scenario.synchronizeActive();
		if (
			container.deltaManager.minimumSequenceNumber >= requiredSequence &&
			summaryContainer.deltaManager.minimumSequenceNumber >= requiredSequence
		) {
			break;
		}
	}
	assert(
		summaryContainer.deltaManager.minimumSequenceNumber >= requiredSequence,
		"The summarizer must acknowledge the eligible prefix",
	);
	assert(
		container.deltaManager.minimumSequenceNumber >= requiredSequence,
		"The interactive client must acknowledge the eligible prefix",
	);
	const assertPausedWriter = (): void => {
		if (laggingContainer === undefined) {
			return;
		}
		assert(laggingContainer.deltaManager.lastSequenceNumber < workloadSequence);
		for (const client of [container, summaryContainer]) {
			assert(client.deltaManager.minimumSequenceNumber < workloadSequence);
			assert(
				client.deltaManager.minimumSequenceNumber <=
					laggingContainer.deltaManager.lastSequenceNumber,
				"MSN must remain before every edit authored after the writer was paused",
			);
			assert(
				client
					.getQuorum()
					.getMembers()
					.has(laggingContainer.clientId ?? ""),
			);
		}
	};
	assertPausedWriter();
	const summaryRuntime = (summarizer as unknown as { runtime: ContainerRuntime }).runtime;
	const entryPoint = await summaryRuntime.getAliasedDataStoreEntryPoint("default");
	assert(entryPoint !== undefined);
	const summaryObject = (await entryPoint.get()) as ITestFluidObject;
	const summaryTrees = await loadTrees(summaryObject);
	// Capture the baseline after normal summarization has completed retention trimming.
	await Promise.all(
		[...pairKeys.map((key) => trees[key]), ...pairKeys.map((key) => summaryTrees[key])].map(
			async (tree) => tree.summarize(true),
		),
	);
	const histories = captureHistories(summaryTrees);
	const localHistories = captureHistories(trees);
	const getWorkload = (history: Commit[]): Commit[] =>
		history.slice(0, history.length - acknowledgmentCount).slice(-profile.opCount);
	const localWorkloads = {
		control: getWorkload(localHistories.control),
		compacted: getWorkload(localHistories.compacted),
	};
	const summaryWorkloads = {
		control: getWorkload(histories.control),
		compacted: getWorkload(histories.compacted),
	};
	const retainedWorkloadCount = localWorkloads.compacted.length;
	const trimmedWorkloadCount = profile.opCount - retainedWorkloadCount;
	const eligiblePrefix =
		eligibility === "full" ? profile.opCount : Math.floor(profile.opCount / 2);
	const eligibleCount = Math.max(0, eligiblePrefix - trimmedWorkloadCount);
	const selectedCount = reduction === "pair" ? Math.min(2, eligibleCount) : eligibleCount;
	assert(selectedCount >= 2, "Benchmark cases must retain a compactable pair");
	const expectedMetadata = withMetadata
		? Array.from({ length: profile.opCount }, (_, index) =>
				editMetadata(testCase, index),
			).slice(trimmedWorkloadCount)
		: [];
	if (eligibility === "fork-protected") {
		for (const [tree, commits] of [
			[trees.compacted, localWorkloads.compacted],
			[summaryTrees.compacted, summaryWorkloads.compacted],
		] as const) {
			const protectedCommit = commits[eligibleCount];
			assert(protectedCommit !== undefined, "Expected retained fork-protected history");
			const fork = tree.kernel.getLocalBranch().fork(protectedCommit);
			assert.equal(fork.getHead(), protectedCommit);
			resources.forks.push(fork);
		}
	}
	for (const key of pairKeys) {
		const history = histories[key];
		assert.deepEqual(collectCustomMetadata(localHistories[key]), expectedMetadata);
		assert.deepEqual(collectCustomMetadata(history), expectedMetadata);
		assert.equal(summaryWorkloads[key].length, retainedWorkloadCount);
		assert.equal(localWorkloads[key].length, retainedWorkloadCount);
		const authoredCount = initialCounts[key] + profile.opCount + acknowledgmentCount;
		if (retainHistory === true) {
			assert.equal(history.length, authoredCount);
		} else if (eligibility === "full" || eligibility === "fork-protected") {
			assert.equal(history.length, Math.min(retainHistory, authoredCount));
		}
		assert.deepEqual(
			history.map((commit) => {
				assert(summaryObject.runtime.idCompressor !== undefined);
				return typeof commit.revision === "string"
					? commit.revision
					: summaryObject.runtime.idCompressor.decompress(commit.revision);
			}),
			localHistories[key].map((commit) => {
				assert(dataObject.runtime.idCompressor !== undefined);
				return typeof commit.revision === "string"
					? commit.revision
					: dataObject.runtime.idCompressor.decompress(commit.revision);
			}),
		);
	}
	const expected = {
		acknowledgment: acknowledgmentCount,
		rows: testCase.document.expectedRows,
	};
	Object.values(summaryTrees).forEach((tree) => assertContent(document, tree, expected));
	for (const tree of Object.values(trees)) {
		assert.equal(tree.kernel.getLocalBranch().getHead(), tree.kernel.getTrunkHead());
	}
	return {
		local: {
			trees,
			commits: localHistories,
			workloads: localWorkloads,
			minimumSequenceNumber: container.deltaManager.minimumSequenceNumber,
			lastSequenceNumber: container.deltaManager.lastSequenceNumber,
		},
		summary: {
			trees: summaryTrees,
			commits: histories,
			workloads: summaryWorkloads,
			minimumSequenceNumber: summaryContainer.deltaManager.minimumSequenceNumber,
			lastSequenceNumber: summaryContainer.deltaManager.lastSequenceNumber,
		},
		summaryContainer,
		summarizer,
		summaryObject,
		expected,
		expectedMetadata,
		retainedWorkloadCount,
		trimmedWorkloadCount,
		eligibleCount,
		selectedCount,
		assertPausedWriter,
	};
}

export async function verifyCompaction(
	scenario: Scenario,
	baseline: BenchmarkBaseline,
	timings: CompactionTimings,
	groupSize: number,
): Promise<void> {
	const { local, summary, expected, expectedMetadata, selectedCount } = baseline;
	assert.equal(
		timings.local.pairs.length,
		selectedCount - Math.ceil(selectedCount / groupSize),
	);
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

export async function verifyReloads(
	scenario: Scenario,
	baseline: BenchmarkBaseline,
	timings: CompactionTimings,
): Promise<[CompactionMeasurement, CompactionMeasurement]> {
	const { local, summary, expected, expectedMetadata, summaryObject } = baseline;
	const { document } = scenario;
	const { factory } = document;
	const localBeforeSummary = await local.trees.control.summarize(true);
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
			before: measureSharedTreeSummary(localBeforeSummary),
			after: timings.local.after.size,
			beforeCommits: local.commits.control.length,
			afterCommits: getRetainedCommits(local.trees.compacted).length,
			compactionMs: timings.local.compactionMs,
			pairSelectionMs: timings.local.pairSelectionMs,
			pairCount: timings.local.pairs.length,
			minimumSequenceNumber: local.minimumSequenceNumber,
		},
		{
			location: "summarizer",
			before: measureSharedTreeSummary(channelSummaries[0]),
			after: measureSharedTreeSummary(channelSummaries[1]),
			beforeCommits: summary.commits.control.length,
			afterCommits: getRetainedCommits(summary.trees.compacted).length,
			compactionMs: timings.summarizer.compactionMs,
			pairSelectionMs: timings.summarizer.pairSelectionMs,
			pairCount: timings.summarizer.pairs.length,
			minimumSequenceNumber: summary.minimumSequenceNumber,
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
	testCase: CompactionBenchmarkCase,
	baseline: BenchmarkBaseline,
	measurements: readonly [local: CompactionMeasurement, summarizer: CompactionMeasurement],
): void {
	const { retainedWorkloadCount, eligibleCount } = baseline;
	const [, summary] = measurements;
	for (const { beforeCommits, afterCommits, pairCount } of measurements) {
		assert.equal(beforeCommits, summary.beforeCommits);
		assert.equal(afterCommits, summary.afterCommits);
		assert.equal(afterCommits, beforeCommits - pairCount);
		const remainingWorkload = retainedWorkloadCount - pairCount;
		const remainingEligible = eligibleCount - pairCount;
		if (testCase.reduction === "pair" && eligibleCount >= 2) {
			assert.equal(pairCount, 1, "Only one selected commit should be absorbed");
			assert.equal(remainingWorkload, retainedWorkloadCount - 1);
		}
		if (testCase.reduction === "single" && eligibleCount > 0) {
			assert.equal(remainingEligible, 1, "The eligible prefix must have one survivor");
			assert.equal(remainingWorkload, retainedWorkloadCount - eligibleCount + 1);
		}
	}
	validateCompactionMeasurements(measurements);
}
