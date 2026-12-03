/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { createCompactionDocuments, type CompactionDocument } from "./documents.js";

export interface CompactionBenchmarkCase {
	profile: {
		name: string;
		rowCount: number;
		opCount: number;
		groupedSize: number;
	};
	document: CompactionDocument;
	eligibility: "partial" | "full" | "fork-protected";
	reduction: "pair" | "grouped" | "single";
	groupSize: number;
	withMetadata: boolean;
	retainHistory: true | number;
}

export const maxCompactionAcknowledgmentCount = 10;

/** Creates the benchmark matrix, excluding cases without a guaranteed compactable pair. */
export function createCompactionBenchmarkCases(
	performanceMode: boolean,
): CompactionBenchmarkCase[] {
	const smallProfile = { name: "small", rowCount: 10, opCount: 12, groupedSize: 5 };
	const defaultProfile = performanceMode
		? { name: "large", rowCount: 10_000, opCount: 1000, groupedSize: 100 }
		: smallProfile;
	const rowOverride = process.env.FLUID_TEST_COMPACTION_ROW_COUNT;
	const editOverride = process.env.FLUID_TEST_COMPACTION_EDIT_COUNT;
	const configuredProfile = {
		...defaultProfile,
		name:
			rowOverride === undefined && editOverride === undefined
				? defaultProfile.name
				: `custom-${defaultProfile.name}`,
		rowCount: Number(rowOverride ?? defaultProfile.rowCount),
		opCount: Number(editOverride ?? defaultProfile.opCount),
	};
	assert(
		Number.isSafeInteger(configuredProfile.rowCount) && configuredProfile.rowCount > 0,
		"FLUID_TEST_COMPACTION_ROW_COUNT must be a positive safe integer",
	);
	assert(
		Number.isSafeInteger(configuredProfile.opCount) && configuredProfile.opCount >= 2,
		"FLUID_TEST_COMPACTION_EDIT_COUNT must be a safe integer of at least 2",
	);
	// Overrides replace the large performance profile (or the sole smoke profile).
	const profiles = performanceMode ? [smallProfile, configuredProfile] : [configuredProfile];
	return profiles
		.flatMap((profile) => {
			const reductions = [
				{ reduction: "pair", groupSize: 2 },
				{ reduction: "grouped", groupSize: profile.groupedSize },
				{ reduction: "single", groupSize: profile.opCount },
			] as const;
			return createCompactionDocuments(profile.rowCount, profile.opCount).flatMap((document) =>
				(["partial", "full", "fork-protected"] as const).flatMap((eligibility) =>
					reductions.flatMap(({ reduction, groupSize }) =>
						[false, true].flatMap((withMetadata) =>
							([true, 500, 1000] as const).map((retainHistory) => ({
								profile,
								document,
								eligibility,
								reduction,
								groupSize,
								withMetadata,
								retainHistory,
							})),
						),
					),
				),
			);
		})
		.filter(({ profile, eligibility, retainHistory }) => {
			const eligiblePrefix =
				eligibility === "full" ? profile.opCount : Math.floor(profile.opCount / 2);
			// Retain the protected suffix, acknowledgments, and at least two eligible edits.
			return (
				eligiblePrefix >= 2 &&
				(retainHistory === true ||
					retainHistory >=
						profile.opCount - eligiblePrefix + maxCompactionAcknowledgmentCount + 2)
			);
		});
}
