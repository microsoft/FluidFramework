/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { ValueType, type CollectedData } from "@fluid-tools/benchmark";

import type { CompactionBenchmarkCase } from "./cases.js";
import type { CompactionMeasurement } from "./measurements.js";

export interface CompactionReportContext {
	testCase: CompactionBenchmarkCase;
	driver: string;
	workloadSequence: number;
	retainedWorkloadCount: number;
	trimmedWorkloadCount: number;
	eligibleCount: number;
	selectedCount: number;
	collaborationProtected: boolean;
}

/** Formats validated measurements as benchmark metrics and console output. */
export function reportCompactionMeasurements(
	context: CompactionReportContext,
	measurements: readonly [local: CompactionMeasurement, summarizer: CompactionMeasurement],
): CollectedData {
	const {
		testCase: { profile, document, eligibility, reduction, withMetadata, retainHistory },
		driver,
		workloadSequence,
		retainedWorkloadCount,
		trimmedWorkloadCount,
		eligibleCount,
		selectedCount,
		collaborationProtected,
	} = context;
	const { testCase } = context;
	const { rowCount, opCount } = profile;
	const data = measurements.map((measurement): CollectedData => {
		const { location, beforeCommits, afterCommits, pairCount, before, after } = measurement;
		const remainingWorkload = retainedWorkloadCount - pairCount;
		const remainingEligible = eligibleCount - pairCount;
		// Preserve existing summarizer metric names for report consumers.
		const prefix = location === "local" ? "local." : "";
		const components = Object.keys(before).map((name) => {
			const beforeBytes = before[name as keyof typeof before];
			const afterBytes = after[name as keyof typeof after];
			return { name, beforeBytes, afterBytes };
		});
		const savingsBytes = before.totalBytes - after.totalBytes;
		const savingsPercent = (100 * savingsBytes) / before.totalBytes;
		const ageLines =
			testCase.reduction === "age"
				? [
						`Age policy: ${testCase.age.distribution}; fixed now: ${new Date(testCase.age.now).toISOString()}; month=30 days; year=365 days.`,
						"Age ranges include their lower bound and exclude their upper bound; time buckets start at each tier's lower bound.",
						"| Age | Before commits | After commits |",
						"| --- | ---: | ---: |",
						...(measurement.ageTiers ?? []).map(
							(tier) => `| ${tier.tier} | ${tier.beforeCommits} | ${tier.afterCommits} |`,
						),
						"Timestamp metadata is preserved, including absorbed edits; its encoded bytes are included in both sizes.",
					]
				: [];
		process.stdout.write(
			[
				`\nprofile: ${profile.name}; retainHistory: ${retainHistory}; rows: ${rowCount}; ops: ${opCount}; ${document.name}; ${location}; reduction: ${reduction}; eligibility: ${eligibility}; metadata: ${reduction === "age" ? "timestamp" : withMetadata ? "256-byte-note" : "none"}; driver: ${driver}; workload sequence: ${workloadSequence}; MSN: ${measurement.minimumSequenceNumber}`,
				"| Component | Before (bytes) | After (bytes) | Savings (bytes) |",
				"| --- | ---: | ---: | ---: |",
				...components.map(
					({ name, beforeBytes, afterBytes }) =>
						`| ${name} | ${beforeBytes} | ${afterBytes} | ${beforeBytes - afterBytes} |`,
				),
				`Total savings: ${savingsPercent.toFixed(2)}%`,
				`Summary size (decimal MB): ${(before.totalBytes / 1_000_000).toFixed(6)} -> ${(after.totalBytes / 1_000_000).toFixed(6)}`,
				"Summary bytes include customer metadata; they do not measure retained client heap memory.",
				`Retained commits: ${beforeCommits} -> ${afterCommits}`,
				`Authored workload commits: ${opCount}; trimmed by retention before measurement: ${trimmedWorkloadCount}`,
				`Retained workload commits: ${retainedWorkloadCount} -> ${remainingWorkload}; eligible commits: ${eligibleCount} -> ${remainingEligible}; ${selectedCount} ${reduction === "age" ? "examined by age policy" : "selected"}, ${retainedWorkloadCount - eligibleCount} protected, ${pairCount} removed by compaction`,
				reduction === "age"
					? "Y counts retained workload commits; initialization and acknowledgment commits are additional and are not compacted."
					: "Initialization and acknowledgment commits are retained separately; single means one eligible-workload survivor, not one total retained commit.",
				...ageLines,
				`Compaction: ${measurement.compactionMs.toFixed(3)} ms for ${pairCount} caller-selected pairs (includes eligibility checks, deferred trimming, composition and history updates; excludes pair selection, measurement, test assertions, serialization and service waits)\n`,
			].join("\n"),
		);
		return [
			{
				name: `${prefix}after.totalBytes`,
				value: after.totalBytes,
				units: "bytes",
				significance: "Primary",
				type: ValueType.SmallerIsBetter,
			},
			{ name: `${prefix}before.totalBytes`, value: before.totalBytes, units: "bytes" },
			{ name: `${prefix}before.totalMB`, value: before.totalBytes / 1_000_000, units: "MB" },
			{ name: `${prefix}after.totalMB`, value: after.totalBytes / 1_000_000, units: "MB" },
			...components
				.filter(({ name }) => name !== "totalBytes")
				.flatMap(({ name, beforeBytes, afterBytes }) => [
					{ name: `${prefix}before.${name}`, value: beforeBytes, units: "bytes" },
					{ name: `${prefix}after.${name}`, value: afterBytes, units: "bytes" },
				]),
			{
				name: `${prefix}savings.bytes`,
				value: savingsBytes,
				units: "bytes",
				type: ValueType.LargerIsBetter,
			},
			{
				name: `${prefix}savings.percent`,
				value: savingsPercent,
				units: "%",
				type: ValueType.LargerIsBetter,
			},
			{ name: `${prefix}before.commits`, value: beforeCommits, units: "count" },
			{ name: `${prefix}after.commits`, value: afterCommits, units: "count" },
			{ name: `${prefix}authored.workloadCommits`, value: opCount, units: "count" },
			{
				name: `${prefix}retention.trimmedWorkloadCommits`,
				value: trimmedWorkloadCount,
				units: "count",
			},
			{
				name: `${prefix}before.workloadCommits`,
				value: retainedWorkloadCount,
				units: "count",
			},
			{ name: `${prefix}after.workloadCommits`, value: remainingWorkload, units: "count" },
			{
				name: `${location}.compactionMs`,
				value: measurement.compactionMs,
				units: "ms",
				type: ValueType.SmallerIsBetter,
			},
			{ name: `${location}.pairCount`, value: pairCount, units: "count" },
			{
				name: `${location}.minimumSequenceNumber`,
				value: measurement.minimumSequenceNumber,
				units: "count",
			},
			{ name: `${location}.workloadSequenceNumber`, value: workloadSequence, units: "count" },
			{ name: `${location}.eligibleCommits`, value: eligibleCount, units: "count" },
			{ name: `${location}.selectedCommits`, value: selectedCount, units: "count" },
			{
				name: `${location}.remainingEligibleCommits`,
				value: remainingEligible,
				units: "count",
			},
			{
				name: `${location}.collaborationProtectedCommits`,
				value: collaborationProtected ? retainedWorkloadCount - eligibleCount : 0,
				units: "count",
			},
			{
				name: `${location}.forkProtectedCommits`,
				value: eligibility === "fork-protected" ? retainedWorkloadCount - eligibleCount : 0,
				units: "count",
			},
			...(testCase.reduction === "age"
				? [
						{
							name: `${prefix}savings.historyBytes`,
							value: before.historyBytes - after.historyBytes,
							units: "bytes",
							type: ValueType.LargerIsBetter,
						},
						{
							name: `${prefix}savings.historyPercent`,
							value:
								before.historyBytes === 0
									? 0
									: (100 * (before.historyBytes - after.historyBytes)) / before.historyBytes,
							units: "%",
							type: ValueType.LargerIsBetter,
						},
						...(measurement.ageTiers ?? []).flatMap((tier) => [
							{
								name: `${location}.age.${tier.tier}.beforeCommits`,
								value: tier.beforeCommits,
								units: "count",
							},
							{
								name: `${location}.age.${tier.tier}.afterCommits`,
								value: tier.afterCommits,
								units: "count",
							},
						]),
					]
				: [{ name: `${location}.groupSize`, value: testCase.groupSize, units: "count" }]),
		];
	});
	return [...data[0], ...data[1]];
}
