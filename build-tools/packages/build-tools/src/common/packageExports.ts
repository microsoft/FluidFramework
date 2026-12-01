/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import path from "node:path";

import type { PackageJson } from "./npmPackage.js";

/**
 * Properties for an "exports" leaf entry block in package.json.
 * A block is the set of conditions and final results as in:
 * ```json
 * {
 *    "types": "./index.d.ts",
 *    "default": "./index.js"
 * }
 * ```
 */
export interface ExportData {
	/**
	 * Location of file relative to package
	 */
	relPath: string;
	/**
	 * Conditions required for export access; in hierarchy order.
	 */
	conditions: readonly string[];
	/**
	 * Package export path is only for "types" (expected .d.ts file(s)).
	 * Precisely, there are no alternate conditions where "types" condition
	 * is set, from the package path this export relates to.
	 * In other words, if "types" condition is removed from all of those that
	 * are required to resolve to this file, there are *definitely* no other
	 * resolutions.
	 */
	isTypeOnly: boolean;
}

/**
 * Only the value types of exports that are records.
 */
type ExportsRecordValue = Exclude<Extract<PackageJson["exports"], object>, unknown[]>;

/**
 * Returns value of first key to match test value, if any.
 *
 * @param test - the value to check key conditions against
 * @param mapQuery - map with keys as match conditions (exact strings or regex)
 * @returns undefined when there are no matches or the value of matched key as \{ value: value \}
 */
function valueOfFirstKeyMatching<TValue>(
	test: string,
	mapQuery: ReadonlyMap<string | RegExp, TValue>,
): { value: TValue } | undefined {
	for (const [key, value] of mapQuery.entries()) {
		if (typeof key === "string" ? path.resolve(test) === path.resolve(key) : key.test(test)) {
			// box value to distinguish nothing found from found value that is undefined.
			return { value };
		}
	}
	return undefined;
}

// Some common "exports" conditions
const typesExportCondition = "types";
const defaultExportCondition = "default";

/**
 * Performs a depth first search for export targets matching keys in the query map.
 *
 * @param mapQueryPathToOutKey - map with match keys
 * @param exports - export conditions
 * @param options - Export traversal options.
 * @param options.onlyFirstMatch - When true, returns only the first matching target.
 * @param options.typesOnly - When true, restricts matches to targets under a "types" condition.
 * @param previous - Accumulated conditions and type-only status.
 * @returns matching export data and matching query entry value as outKey property
 */
export function findExportPathsMatching<TOutKey>(
	mapQueryPathToOutKey: ReadonlyMap<string | RegExp, TOutKey | undefined>,
	exports: Readonly<ExportsRecordValue>,
	options: Readonly<{ onlyFirstMatch?: boolean; typesOnly?: boolean }> = {},
	previous: Readonly<{
		conditions: readonly string[];
		isTypeOnly?: boolean;
	}> = { conditions: [] },
): (ExportData & { outKey: TOutKey | undefined })[] {
	const results: (ExportData & { outKey: TOutKey | undefined })[] = [];
	// All exports are type only if there was a previous condition where the only option
	// was "types" constrained. Otherwise they may still become constrained or not.
	const isTypeOnlySettled =
		(previous.isTypeOnly ?? false) && previous.conditions.includes(typesExportCondition);
	const entries = Object.entries(exports);
	for (const [entry, value] of entries) {
		// Current conditions
		// "default" is not an explicit condition, but a catch all; so, never add it to conditions
		const conditions =
			entry === defaultExportCondition ? previous.conditions : [...previous.conditions, entry];
		const isTypeOnly =
			isTypeOnlySettled || (entries.length === 1 && entry === typesExportCondition);
		// First check if this entry is a leaf; where value is only
		// expected to be a string (a relative file path).
		if (typeof value === "string") {
			const relPath = value;
			// The type-only query requires a current or inherited "types" condition.
			if (!options.typesOnly || conditions.includes(typesExportCondition)) {
				const queryResult = valueOfFirstKeyMatching(relPath, mapQueryPathToOutKey);
				if (queryResult !== undefined) {
					results.push({ outKey: queryResult.value, relPath, conditions, isTypeOnly });
				}
			}
		} else if (value !== null) {
			// Type constrain away array set that is not supported (and not expected
			// but non-fatal to known use cases).
			if (Array.isArray(value)) {
				continue;
			}
			const deepFind = findExportPathsMatching(mapQueryPathToOutKey, value, options, {
				conditions,
				isTypeOnly,
			});
			if (deepFind !== undefined) {
				results.push(...deepFind);
			}
		}

		if (options.onlyFirstMatch && results.length > 0) {
			return results;
		}
	}

	return results;
}

/**
 * Finds all matching export targets, retaining their subpaths and conditions.
 * Unlike module resolution, this visits every condition, including custom conditions.
 * Paths are returned as written in package.json; no source paths are inferred.
 */
export function queryResolutionPathsFromPackageExports<TOutKey>(
	packageJson: Pick<PackageJson, "exports">,
	mapQueryPathToOutKey: ReadonlyMap<string | RegExp, TOutKey | undefined>,
): (ExportData & { exportPath: string; outKey: TOutKey | undefined })[] {
	const exports =
		typeof packageJson.exports === "string"
			? // handle syntatic sugar where "exports" is a string for single
				// root entry point
				{ ".": packageJson.exports }
			: packageJson.exports;
	if (typeof exports !== "object" || exports === null || Array.isArray(exports)) {
		throw new Error('no valid "exports" map within package properties');
	}

	const results: (ExportData & { exportPath: string; outKey: TOutKey | undefined })[] = [];
	const entries = Object.keys(exports).some((key) => key.startsWith("."))
		? Object.entries(exports)
		: [[".", exports] as const];
	for (const [exportPath, value] of entries) {
		if (value === null || Array.isArray(value)) {
			continue;
		}
		const matches = findExportPathsMatching(
			mapQueryPathToOutKey,
			typeof value === "string" ? { default: value } : value,
		);
		results.push(...matches.map((match) => ({ ...match, exportPath })));
	}
	return results;
}
