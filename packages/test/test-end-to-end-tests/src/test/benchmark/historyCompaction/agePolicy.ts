/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const month = 30 * day;
const year = 365 * day;

/** Fixed durations, not calendar periods. Buckets are anchored at each tier's minimum age. */
export const ageTiers = [
	{ name: "under-1h", minAge: 0, maxAge: hour, bucketMs: undefined },
	{ name: "1h-1day", minAge: hour, maxAge: day, bucketMs: hour },
	{ name: "1day-1month", minAge: day, maxAge: month, bucketMs: day },
	{ name: "1month-1year", minAge: month, maxAge: year, bucketMs: month },
	{ name: "1year-5year", minAge: year, maxAge: 5 * year, bucketMs: year },
	{ name: "5year-plus", minAge: 5 * year, maxAge: Infinity, bucketMs: Infinity },
] as const;

export type AgeDistribution = "uniform" | "bursty";

export interface AgeProfile {
	now: number;
	distribution: AgeDistribution;
	timestamps: readonly number[];
}

/** A half-open range of adjacent commits that can be composed into its newest member. */
export interface AgeGroup {
	start: number;
	end: number;
}

export interface AgeTierMeasurement {
	tier: (typeof ageTiers)[number]["name"];
	beforeCommits: number;
	afterCommits: number;
}

/** Returns the tier and time bucket for a timestamp; the newest tier keeps every edit. */
export function getAgeBucket(
	timestamp: number,
	now: number,
): {
	tier: (typeof ageTiers)[number];
	bucket: number;
} {
	assert(Number.isSafeInteger(now) && Number.isSafeInteger(timestamp));
	const age = now - timestamp;
	assert(age >= 0, "Commit timestamps must not be in the future");
	const tier = ageTiers.find(({ maxAge }) => age < maxAge);
	assert(tier !== undefined);
	return {
		tier,
		bucket:
			tier.bucketMs === undefined
				? timestamp
				: Math.floor((age - tier.minAge) / tier.bucketMs),
	};
}

/**
 * Selects contiguous, eligible time buckets without crossing a tier or eligibility boundary.
 * Timestamps must follow commit order, oldest first; equal timestamps are allowed.
 */
export function groupCommitsByAge(
	timestamps: readonly number[],
	now: number,
	eligibleCount: number,
): AgeGroup[] {
	assert(
		Number.isSafeInteger(eligibleCount) &&
			eligibleCount >= 0 &&
			eligibleCount <= timestamps.length,
	);
	const groups: AgeGroup[] = [];
	let previous: ReturnType<typeof getAgeBucket> | undefined;
	for (const [index, timestamp] of timestamps.entries()) {
		assert(
			index === 0 || timestamp >= timestamps[index - 1],
			"Timestamps must follow commit order",
		);
		const current = getAgeBucket(timestamp, now);
		if (index < eligibleCount) {
			const last = groups.at(-1);
			if (
				last !== undefined &&
				current.tier.bucketMs !== undefined &&
				previous?.tier === current.tier &&
				previous.bucket === current.bucket
			) {
				last.end = index + 1;
			} else {
				groups.push({ start: index, end: index + 1 });
			}
		}
		previous = current;
	}
	return groups;
}

/**
 * Distributes edits equally across six age tiers, then orders them oldest first.
 * Uniform spreads edits within each tier; bursty concentrates them in two short sessions.
 * The oldest tier spans five to six years in this synthetic workload.
 */
export function createAgeProfile(
	editCount: number,
	distribution: AgeDistribution,
): AgeProfile {
	assert(Number.isSafeInteger(editCount) && editCount >= 2);
	const now = Date.UTC(2030, 0, 1);
	const timestamps: number[] = [];
	for (const [tierIndex, tier] of ageTiers.entries()) {
		const count =
			Math.floor(editCount / ageTiers.length) +
			(tierIndex < editCount % ageTiers.length ? 1 : 0);
		const width = (Number.isFinite(tier.maxAge) ? tier.maxAge : 6 * year) - tier.minAge;
		for (let index = 0; index < count; index++) {
			const offset =
				distribution === "uniform"
					? ((index + 0.5) / count) * width
					: (index % 2 === 0 ? 0.25 : 0.75) * width +
						(((index + 0.5) / count) * Math.min(tier.bucketMs ?? hour, width)) / 8;
			timestamps.push(now - tier.minAge - Math.floor(offset));
		}
	}
	timestamps.sort((a, b) => a - b);
	return { now, distribution, timestamps };
}
