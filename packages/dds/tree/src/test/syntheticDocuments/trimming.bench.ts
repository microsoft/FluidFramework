/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	BenchmarkMode,
	benchmarkIt,
	currentBenchmarkMode,
	ValueType,
} from "@fluid-tools/benchmark";

import { configureBenchmarkHooks } from "../utils.js";

import {
	createHistoryFixture,
	loadHistoryFixture,
	measureHistory,
	type HistorySnapshot,
} from "./fixture.js";

const performanceMode = currentBenchmarkMode === BenchmarkMode.Performance;
const editCount = performanceMode ? 5000 : 50;
const retainedCommitLimit = performanceMode ? 50 : 10;
const seed = 42;

// Exact serialized-summary and EditManager blob sizes apply only to the 5,000-edit performance workload.
const cases = [
	{
		name: "no optional history",
		retainHistory: false,
		commits: 2,
		wholeSummaryBytes: 805322,
		retainedCostBytes: 1081,
		runInCorrectnessMode: true,
	},
	{
		name: `${retainedCommitLimit} retained commits`,
		retainHistory: retainedCommitLimit,
		commits: retainedCommitLimit,
		wholeSummaryBytes: 876721,
		retainedCostBytes: 64072,
		runInCorrectnessMode: true,
	},
	{
		name: "500 retained commits",
		retainHistory: 500,
		commits: 500,
		wholeSummaryBytes: 1567206,
		retainedCostBytes: 673197,
		runInCorrectnessMode: false,
	},
	{
		name: "full history",
		retainHistory: true,
		commits: editCount + 5,
		wholeSummaryBytes: 8509987,
		retainedCostBytes: 6797836,
		runInCorrectnessMode: true,
	},
] as const;
const filteredCases = cases.filter(
	// The retention-disabled baseline is checked in setup, not included in the geometric mean.
	(scenario) =>
		scenario.retainHistory !== false && (performanceMode || scenario.runInCorrectnessMode),
);

/** Reports exact size changes and the replacement baseline for intentional changes. */
function assertSize(actual: number, expected: number, label: string): void {
	assert.equal(
		actual,
		expected,
		`${label} changed. Expected ${expected} bytes, but got ${actual}, a difference of ${actual - expected} bytes. If this is intentional, update expected to ${actual}.`,
	);
}

describe("Synthetic history trimming sizes", function () {
	configureBenchmarkHooks();
	this.timeout(60_000);
	let snapshot: HistorySnapshot;
	/**
	 * Size of the same document with optional history retention disabled.
	 *
	 * @remarks
	 * Document content, encoding, and collaboration state stay the same.
	 * History needed for correctness is still stored.
	 * Optional-history overhead is the retained summary size minus this baseline size.
	 * The baseline's own overhead is zero, so setup checks it without including it in the geometric mean.
	 *
	 * @example
	 * An 800-byte baseline and a 1,000-byte retained summary give 200 bytes of optional-history overhead.
	 */
	let baseline: Awaited<ReturnType<typeof measureHistory>>;

	before(async () => {
		const source = createHistoryFixture({ seed, editCount });
		try {
			source.advanceCollaboration();
			snapshot = await source.capture();
			// Initialization and four acknowledgment edits are additional commits.
			assert.equal(snapshot.retainedCommits, editCount + 5);
		} finally {
			source.dispose();
		}
		const fixture = await loadHistoryFixture(snapshot, {
			retainHistory: false,
			applyBoundary: true,
		});
		try {
			baseline = await measureHistory(fixture);
			assert.equal(baseline.retainedCommits, cases[0].commits);
			if (performanceMode) {
				assertSize(
					baseline.wholeSummaryBytes,
					cases[0].wholeSummaryBytes,
					"Baseline whole summary bytes",
				);
				assertSize(
					baseline.retainedCostBytes,
					cases[0].retainedCostBytes,
					"Baseline EditManager blob bytes",
				);
			}
			const saved = await fixture.capture();
			assert.deepEqual(saved.content, snapshot.content);
			const reloaded = await loadHistoryFixture(saved);
			reloaded.dispose();
		} finally {
			fixture.dispose();
		}
	});

	for (const scenario of filteredCases) {
		benchmarkIt({
			title: `retained cost and whole summary with ${scenario.name}`,
			run: async () => {
				// Each policy starts from the same captured history and collaboration boundary.
				const fixture = await loadHistoryFixture(snapshot, {
					retainHistory: scenario.retainHistory,
					applyBoundary: true,
				});
				try {
					const result = await measureHistory(fixture);
					const overhead = result.wholeSummaryBytes - baseline.wholeSummaryBytes;
					assert.equal(result.retainedCommits, scenario.commits);
					if (performanceMode) {
						assertSize(
							result.wholeSummaryBytes,
							scenario.wholeSummaryBytes,
							"Whole summary bytes",
						);
						assertSize(
							result.retainedCostBytes,
							scenario.retainedCostBytes,
							"Retained cost bytes",
						);
						assertSize(
							overhead,
							scenario.wholeSummaryBytes - cases[0].wholeSummaryBytes,
							"Optional retained-history overhead",
						);
					}

					const saved = await fixture.capture();
					assert.deepEqual(saved.content, snapshot.content);
					// The loader verifies persisted content, commit count, and revision IDs.
					const reloaded = await loadHistoryFixture(saved);
					reloaded.dispose();

					return [
						{
							name: "optionalHistoryOverhead",
							value: overhead,
							units: "bytes",
							type: ValueType.SmallerIsBetter,
							significance: "Primary",
						},
						{
							name: "wholeSummaryBytes",
							value: result.wholeSummaryBytes,
							units: "bytes",
							type: ValueType.SmallerIsBetter,
							significance: "Secondary",
						},
						{
							name: "retainedCostBytes",
							value: result.retainedCostBytes,
							units: "bytes",
							type: ValueType.SmallerIsBetter,
							significance: "Secondary",
						},
					];
				} finally {
					fixture.dispose();
				}
			},
		});
	}
});
