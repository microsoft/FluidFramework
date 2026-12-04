/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { describeCompat } from "@fluid-private/test-version-utils";
import {
	BenchmarkMode,
	benchmarkIt,
	currentBenchmarkMode,
	type CollectedData,
} from "@fluid-tools/benchmark";

import {
	applyWorkload,
	createCompactionBenchmarkCases,
	createAgeCompactionBenchmarkCases,
	getRetainedCommits,
	prepareBenchmarkBaseline,
	reportCompactionMeasurements,
	runCompactionBenchmark,
	setupScenario,
	verifyCompaction,
	verifyMeasurements,
	verifyReloadsAndMeasure,
	type BenchmarkResources,
} from "./historyCompaction/index.js";

describeCompat(
	"SharedTree history compaction summary size",
	"NoCompat",
	(getTestObjectProvider) => {
		const performanceMode = currentBenchmarkMode === BenchmarkMode.Performance;
		const cases = [
			...createCompactionBenchmarkCases(performanceMode),
			...createAgeCompactionBenchmarkCases(performanceMode),
		];
		for (const testCase of cases) {
			const { profile, document, reduction, eligibility, withMetadata, retainHistory } =
				testCase;
			const { rowCount, opCount } = profile;
			const selection =
				testCase.reduction === "age"
					? `ageDistribution=${testCase.age.distribution}`
					: `group=${testCase.groupSize}`;
			const metadata =
				testCase.reduction === "age" ? "timestamp" : withMetadata ? "256-byte-note" : "none";
			benchmarkIt({
				title: `profile=${profile.name} ${document.name} reduction=${reduction} eligibility=${eligibility} rows=${rowCount} ops=${opCount} ${selection} retainHistory=${retainHistory} metadata=${metadata}`,
				run: async (): Promise<CollectedData> => {
					const resources: BenchmarkResources = { containers: [], forks: [] };
					try {
						const scenario = await setupScenario(getTestObjectProvider, testCase, resources);
						const workload = await applyWorkload(scenario, testCase);
						const baseline = await prepareBenchmarkBaseline(
							scenario,
							testCase,
							workload,
							resources,
						);
						const localTiming = await runCompactionBenchmark(
							baseline.local.trees.compacted,
							baseline.local.workloads.compacted,
							testCase,
							baseline.selectedCount,
							baseline.local.sizes.compacted,
						);
						assert.deepEqual(
							getRetainedCommits(baseline.summary.trees.compacted),
							baseline.summary.commits.compacted,
						);
						const summarizerTiming = await runCompactionBenchmark(
							baseline.summary.trees.compacted,
							baseline.summary.workloads.compacted,
							testCase,
							baseline.selectedCount,
							baseline.summary.sizes.compacted,
						);
						const timings = { local: localTiming, summarizer: summarizerTiming };
						await verifyCompaction(scenario, baseline, timings, testCase);
						const measurements = await verifyReloadsAndMeasure(scenario, baseline, timings);
						verifyMeasurements(measurements);
						const data = reportCompactionMeasurements(
							{
								testCase,
								driver: scenario.provider.driver.type,
								workloadSequence: workload.workloadSequence,
								retainedWorkloadCount: baseline.retainedWorkloadCount,
								trimmedWorkloadCount: baseline.trimmedWorkloadCount,
								eligibleCount: baseline.eligibleCount,
								selectedCount: baseline.selectedCount,
								collaborationProtected: scenario.laggingContainer !== undefined,
							},
							measurements,
						);
						baseline.assertPausedWriter();
						return data;
					} finally {
						for (const fork of resources.forks) {
							fork.dispose();
						}
						for (const container of resources.containers.reverse()) {
							container.close();
						}
					}
				},
			}).timeout(180_000);
		}
	},
);
