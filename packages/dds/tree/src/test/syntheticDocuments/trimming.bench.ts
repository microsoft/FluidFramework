/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { benchmarkIt, ValueType } from "@fluid-tools/benchmark";

import { configureBenchmarkHooks } from "../utils.js";

import {
	createHistoryFixture,
	loadHistoryFixture,
	measureHistory,
	type HistorySnapshot,
} from "./fixture.js";

const editCount = 5000;
const seed = 42;

// Current measurements are the midpoints of the size ranges.
// Review workload/format changes before updating them.
const cases = [
	{
		name: "no optional history",
		retainHistory: false,
		commits: 2,
		wholeSummaryBytes: 709406,
		retainedCostBytes: 1081,
	},
	{
		name: "50 retained commits",
		retainHistory: 50,
		commits: 50,
		wholeSummaryBytes: 772397,
		retainedCostBytes: 64072,
	},
	{
		name: "500 retained commits",
		retainHistory: 500,
		commits: 500,
		wholeSummaryBytes: 1381522,
		retainedCostBytes: 673197,
	},
	{
		name: "full history",
		retainHistory: true,
		commits: editCount + 5,
		wholeSummaryBytes: 7504859,
		retainedCostBytes: 6796534,
	},
] as const;

/** Keeps the existing 20% allowance on either side of each recorded measurement. */
function assertSize(actual: number, center: number, label: string): void {
	const allowance = Math.ceil(center * 0.2);
	const minimum = center - allowance;
	const maximum = center + allowance;
	assert(
		actual >= minimum && actual <= maximum,
		`${label}: ${actual} bytes, expected ${minimum}-${maximum} (center ${center})`,
	);
}

describe("Synthetic history trimming sizes", function () {
	configureBenchmarkHooks();
	this.timeout(60_000);
	let snapshot: HistorySnapshot;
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
		} finally {
			fixture.dispose();
		}
	});

	for (const scenario of cases) {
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
