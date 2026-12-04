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

import {
	ageTiers,
	getAgeBucket,
	groupCommitsByAge,
	type AgeTierMeasurement,
} from "./agePolicy.js";
import type { CompactionBenchmarkCase } from "./cases.js";

export type Commit = ReturnType<ISharedTree["kernel"]["getTrunkHead"]>;

export interface CompactionSummarySize extends SharedTreeSummarySizeStats {
	otherBytes: number;
}

/** Measures blob payloads and attributes bytes outside the forest and edit history. */
export function measureSummary(
	summary: Parameters<typeof measureSharedTreeSummary>[0],
): CompactionSummarySize {
	const size = measureSharedTreeSummary(summary);
	return {
		...size,
		otherBytes: size.totalBytes - size.forestBytes - size.historyBytes,
	};
}

export interface CompactionTiming {
	compactionMs: number;
	pairs: CompactionPairs<Commit["change"]>;
	before: { size: CompactionSummarySize };
	after: { summary: ISummaryTree; size: CompactionSummarySize };
	ageTiers?: AgeTierMeasurement[];
}

export interface CompactionMeasurement {
	// local: Can compact its existing history without affecting document content or ongoing operations.
	// summarizer: Can compact its history, upload the resulting summary, and produce a summary that another client loads correctly.
	location: "local" | "summarizer";
	before: CompactionSummarySize;
	after: CompactionSummarySize;
	beforeCommits: number;
	afterCommits: number;
	compactionMs: number;
	pairCount: number;
	minimumSequenceNumber: number;
	ageTiers?: AgeTierMeasurement[];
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

/**
 * Plans balanced rounds within each group, preserving the newest commit in each group.
 * For A/B/C/D/E and group size 5, the order is A/B, C/D, B/D, D/E.
 * This selects a benchmark workload; production code still checks every pair's eligibility.
 */
export function selectCompactionPairs<T>(
	workload: readonly T[],
	groupSize: number,
	selectedCount: number,
): [T, T][] {
	assert(Number.isSafeInteger(groupSize) && groupSize >= 2);
	assert(
		Number.isSafeInteger(selectedCount) &&
			selectedCount >= 0 &&
			selectedCount <= workload.length,
	);
	const pairs: [T, T][] = [];
	for (let start = 0; start < selectedCount; start += groupSize) {
		let remaining = workload.slice(start, Math.min(start + groupSize, selectedCount));
		while (remaining.length > 1) {
			const survivors: T[] = [];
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
	return pairs;
}

/**
 * Reads the newest authored timestamp from a workload commit, including composed metadata.
 * The benchmark preserves every authored metadata record rather than replacing it with a bucket label.
 */
export function getCommitTimestamp(commit: Commit): number {
	const metadata = collectCustomMetadata([commit]);
	assert(metadata.length > 0, "Age workloads must persist timestamps on every commit");
	let newest = -Infinity;
	for (const record of metadata) {
		assert(record !== null && typeof record === "object" && "timestamp" in record);
		assert(typeof record.timestamp === "number" && Number.isSafeInteger(record.timestamp));
		newest = Math.max(newest, record.timestamp);
	}
	return newest;
}

/** Times only production compaction; snapshots and assertions are outside the timer. */
export async function runCompactionBenchmark(
	tree: ISharedTree,
	workload: Commit[],
	testCase: CompactionBenchmarkCase,
	selectedCount: number,
	beforeSize: CompactionSummarySize,
): Promise<CompactionTiming> {
	const beforeCommits = getRetainedCommits(tree);
	const timestamps =
		testCase.reduction === "age" ? workload.map(getCommitTimestamp) : undefined;
	const pairs =
		testCase.reduction === "age"
			? groupCommitsByAge(timestamps ?? [], testCase.age.now, selectedCount).flatMap(
					({ start, end }) =>
						selectCompactionPairs(
							workload.slice(start, end),
							Math.max(2, end - start),
							end - start,
						),
				)
			: selectCompactionPairs(workload, testCase.groupSize, selectedCount);
	const changedCommits = new Set(pairs.flatMap(([current, target]) => [current, target]));
	const unchangedState = workload
		.filter((commit) => !changedCommits.has(commit))
		.map((commit) => ({
			commit,
			parent: commit.parent,
			change: commit.change,
			customMetadata: commit.customMetadata,
		}));
	const absorbed = new Set(pairs.map(([current]) => current.revision));
	// Pair selection, measurement, and verification are outside the timed production call.
	const startTime = performance.now();
	const result = tree.kernel.compactHistory(pairs);
	const compactionMs = performance.now() - startTime;
	assert.equal(result, pairs.length, "Every benchmark-selected pair must be eligible");
	const afterCommits = getRetainedCommits(tree);
	assert.deepEqual(
		afterCommits,
		beforeCommits.filter((commit) => !absorbed.has(commit.revision)),
	);
	for (const { commit, parent, change, customMetadata } of unchangedState) {
		assert.equal(commit.parent, parent);
		assert.equal(commit.change, change);
		assert.equal(commit.customMetadata, customMetadata);
	}
	let tierMeasurements: AgeTierMeasurement[] | undefined;
	if (testCase.reduction === "age") {
		assert(timestamps !== undefined);
		const workloadRevisions = new Set(workload.map((commit) => commit.revision));
		const afterTimestamps = afterCommits
			.filter((commit) => workloadRevisions.has(commit.revision))
			.map(getCommitTimestamp);
		const countTier = (values: readonly number[], tier: (typeof ageTiers)[number]): number =>
			values.filter((timestamp) => getAgeBucket(timestamp, testCase.age.now).tier === tier)
				.length;
		tierMeasurements = ageTiers.map((tier) => ({
			tier: tier.name,
			beforeCommits: countTier(timestamps, tier),
			afterCommits: countTier(afterTimestamps, tier),
		}));
	}
	const afterSummary = await tree.summarize(true);
	return {
		compactionMs,
		pairs,
		before: { size: beforeSize },
		after: {
			summary: afterSummary.summary,
			size: measureSummary(afterSummary),
		},
		...(tierMeasurements === undefined ? {} : { ageTiers: tierMeasurements }),
	};
}

/** Rejects invalid sizes and timings before measurements are formatted. */
export function validateCompactionMeasurements(
	measurements: readonly CompactionMeasurement[],
): void {
	for (const measurement of measurements) {
		const { before, after } = measurement;
		assert(before.totalBytes > 0);
		assert(measurement.pairCount >= 0);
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
