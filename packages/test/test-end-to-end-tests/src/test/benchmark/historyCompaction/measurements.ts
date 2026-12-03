/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import type { ISummaryTree } from "@fluidframework/driver-definitions";
import {
	measureSharedTreeSummary,
	type CompactionPairs,
	type ISharedTree,
	type SharedTreeSummarySizeStats,
} from "@fluidframework/tree/internal/test";

export type Commit = ReturnType<ISharedTree["kernel"]["getTrunkHead"]>;

export interface CompactionTiming {
	compactionMs: number;
	pairSelectionMs: number;
	pairs: CompactionPairs<Commit["change"]>;
	before: { size: SharedTreeSummarySizeStats };
	after: { summary: ISummaryTree; size: SharedTreeSummarySizeStats };
}

export interface CompactionMeasurement {
	location: "local" | "summarizer";
	before: SharedTreeSummarySizeStats;
	after: SharedTreeSummarySizeStats;
	beforeCommits: number;
	afterCommits: number;
	compactionMs: number;
	pairSelectionMs: number;
	pairCount: number;
	minimumSequenceNumber: number;
}

export function getRetainedCommits(tree: ISharedTree): Commit[] {
	const commits: Commit[] = [];
	for (
		let commit = tree.kernel.getTrunkHead();
		commit.parent !== undefined;
		commit = commit.parent
	) {
		commits.push(commit);
	}
	return commits.reverse();
}

export function collectCustomMetadata(commits: Commit[]): unknown[] {
	const metadata: unknown[] = [];
	function visit(node: NonNullable<Commit["customMetadata"]>): void {
		if (node.metadata !== undefined) {
			metadata.push(node.metadata);
		}
		for (const child of node.children ?? []) {
			visit(child);
		}
	}
	for (const commit of commits) {
		if (commit.customMetadata !== undefined) {
			visit(commit.customMetadata);
		}
	}
	return metadata;
}

/** Selects benchmark pairs, times compaction, and measures actual before/after summaries. */
export async function runCompactionBenchmark(
	tree: ISharedTree,
	workload: Commit[],
	groupSize: number,
	selectedCount: number,
): Promise<CompactionTiming> {
	const beforeSummary = await tree.summarize(true);
	const before = { size: measureSharedTreeSummary(beforeSummary) };
	const beforeCommits = getRetainedCommits(tree);
	const unchangedState = workload.slice(selectedCount).map((commit) => ({
		commit,
		parent: commit.parent,
		change: commit.change,
		customMetadata: commit.customMetadata,
	}));
	const pairSelectionStart = performance.now();
	const pairs: [Commit, Commit][] = [];
	for (let start = 0; start < selectedCount; start += groupSize) {
		let remaining = workload.slice(start, Math.min(start + groupSize, selectedCount));
		while (remaining.length > 1) {
			const survivors: Commit[] = [];
			for (let index = 0; index < remaining.length; index += 2) {
				const current = remaining[index];
				const target = remaining[index + 1];
				if (target === undefined) {
					survivors.push(current);
				} else {
					pairs.push([current, target]);
					survivors.push(target);
				}
			}
			remaining = survivors;
		}
	}
	const pairSelectionMs = performance.now() - pairSelectionStart;
	const absorbed = new Set(pairs.map(([current]) => current.revision));
	// Pair selection, measurement, and verification are outside the timed production call.
	const startTime = performance.now();
	const result = tree.kernel.compactHistory(pairs);
	const compactionMs = performance.now() - startTime;
	assert.equal(result, pairs.length, "Every benchmark-selected pair must be eligible");
	assert.deepEqual(
		getRetainedCommits(tree),
		beforeCommits.filter((commit) => !absorbed.has(commit.revision)),
	);
	for (const { commit, parent, change, customMetadata } of unchangedState) {
		assert.equal(commit.parent, parent);
		assert.equal(commit.change, change);
		assert.equal(commit.customMetadata, customMetadata);
	}
	const afterSummary = await tree.summarize(true);
	return {
		compactionMs,
		pairSelectionMs,
		pairs,
		before,
		after: {
			summary: afterSummary.summary,
			size: measureSharedTreeSummary(afterSummary),
		},
	};
}

/** Rejects invalid sizes and timings before measurements are formatted. */
export function validateCompactionMeasurements(
	measurements: readonly CompactionMeasurement[],
): void {
	for (const measurement of measurements) {
		const [before, after] = [measurement.before, measurement.after].map((size) => ({
			...size,
			otherBytes: size.totalBytes - size.forestBytes - size.historyBytes,
		}));
		assert(before.totalBytes > 0);
		assert(measurement.pairCount > 0, "Benchmark cases must compact at least one pair");
		assert(Number.isFinite(measurement.compactionMs) && measurement.compactionMs >= 0);
		for (const name of Object.keys(before) as (keyof typeof before)[]) {
			const beforeBytes = before[name];
			const afterBytes = after[name];
			assert(
				Number.isFinite(beforeBytes) &&
					beforeBytes >= 0 &&
					Number.isFinite(afterBytes) &&
					afterBytes >= 0,
				"Size measurements must be finite and nonnegative",
			);
		}
	}
}
