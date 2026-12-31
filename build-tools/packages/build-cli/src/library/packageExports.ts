/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import path from "node:path";

import {
	type ExportData,
	findExportPathsMatching,
	type Logger,
	type PackageJson,
} from "@fluidframework/build-tools";
import * as resolve from "resolve.exports";

/**
 * Minimal set of properties required from an "exports" entry to generate
 * Node10 compatible redirection files.
 */
export type Node10CompatExportData = Pick<ExportData, "relPath" | "isTypeOnly">;

// Some common "exports" conditions
const typesExportCondition = "types";
const defaultExportCondition = "default";
const importExportCondition = "import";
const requireExportCondition = "require";

const node10AllowedConditions = new Set([
	defaultExportCondition,
	importExportCondition,
	typesExportCondition,
	requireExportCondition,
]);

/**
 * Read package "exports" to determine which of given "types" file paths are present.
 *
 * @param packageJson - json content of package.json
 * @param mapQueryPathToOutKey - keys of map represent paths to match. When one of those
 * paths is found in the package.json's exports, the corresponding value (if defined) is
 * used to set entry key in output mapKeyToOutput.
 * @param node10TypeCompat - when true, populates output mapNode10CompatExportPathToData.
 * @param onlyFirstMatches - when true, only the first matches are returned per exports path.
 * @param logger - optional Logger
 * @returns object with mapKeyToOutput, map of ApiTags to output paths, and
 * mapNode10CompatExportPathToData, map of compat file path to Node16 path.
 *
 * @remarks
 * Only "types" constrained exports are considered. TypeScript will also support inferring
 * a .d.ts file from a .js file when there is no explicit "types" constrained export. Our
 * packages do use that simpler specification but so far only in a case that doesn't
 * require this to resolve the path. (Doesn't yet need to generate Node10 compatible
 * entrypoints.)
 * This does mean that if a "default" condition occurs before a "types" condition in the
 * export conditions hierarchy, this will incorrectly choose the "types" condition when
 * other resolutions would select "default". But that is considered an invalid config.
 */
export function queryTypesResolutionPathsFromPackageExports<TOutKey>(
	packageJson: Pick<PackageJson, "exports">,
	mapQueryPathToOutKey: ReadonlyMap<string | RegExp, TOutKey | undefined>,
	{
		node10TypeCompat,
		onlyFirstMatches,
	}: { node10TypeCompat: boolean; onlyFirstMatches: boolean },
	logger?: Logger,
): {
	mapKeyToOutput: Map<TOutKey, ExportData>;
	mapNode10CompatExportPathToData: Map<string, Node10CompatExportData>;
	mapTypesPathToExportPaths: Map<
		string,
		Readonly<{ exportPath: string; conditions: readonly string[] }>[]
	>;
} {
	const mapKeyToOutput = new Map<TOutKey, ExportData>();
	const mapNode10CompatExportPathToData = new Map<string, Node10CompatExportData>();
	const mapTypesPathToExportPaths = new Map<
		string,
		Readonly<{ exportPath: string; conditions: readonly string[] }>[]
	>();

	const { exports } = packageJson;
	if (typeof exports !== "object" || exports === null) {
		throw new Error('no valid "exports" within package properties');
	}

	if (Array.isArray(exports)) {
		// eslint-disable-next-line unicorn/prefer-type-error
		throw new Error(`required entrypoints cannot be generated for "exports" array`);
	}

	// Iterate through exports looking for properties with values matching keys in map.
	for (const [exportPath, exportValue] of Object.entries(exports)) {
		if (typeof exportValue !== "object") {
			logger?.verbose(`ignoring non-object export path "${exportPath}": "${exportValue}"`);
			continue;
		}
		if (exportValue === null) {
			logger?.verbose(`ignoring null export path "${exportPath}"`);
			continue;
		}
		if (Array.isArray(exportValue)) {
			logger?.verbose(`ignoring array export path "${exportPath}"`);
			continue;
		}

		const findResults = findExportPathsMatching(mapQueryPathToOutKey, exportValue, {
			onlyFirstMatch: onlyFirstMatches,
			typesOnly: true,
		});
		for (const findResult of findResults) {
			const { outKey, relPath, conditions, isTypeOnly } = findResult;

			const existingExportsPaths = mapTypesPathToExportPaths.get(relPath);
			if (existingExportsPaths === undefined) {
				mapTypesPathToExportPaths.set(relPath, [{ exportPath, conditions }]);
			} else {
				existingExportsPaths.push({ exportPath, conditions });
			}

			// Add mapping for using given key, if defined.
			if (outKey !== undefined) {
				if (mapKeyToOutput.has(outKey)) {
					logger?.warning(`${relPath} found in exports multiple times.`);
				} else {
					mapKeyToOutput.set(outKey, { relPath, conditions, isTypeOnly });
				}
			}

			// Add mapping for Node10 type compatibility generation if requested.
			// Exclude root "." path as "types" should handle that.
			if (node10TypeCompat && exportPath !== ".") {
				const node10TypeExportPath = exportPath.replace(/(?:\.([cm]?)js)?$/, ".d.$1ts");
				// Nothing needed when export path already matches internal path.
				if (path.resolve(node10TypeExportPath) !== path.resolve(relPath)) {
					// Filter out any exports with custom conditions. Those are
					// only available with Node16 resolution when specifying
					// conditions which cannot be done within Node10.
					const nonStandardConditions = conditions.filter(
						(condition) => !node10AllowedConditions.has(condition),
					);
					if (nonStandardConditions.length > 0) {
						logger?.info(
							`Skipping Node10 compatibility export path "${node10TypeExportPath}" for "${exportPath}" per condition(s) ${nonStandardConditions.join(
								", ",
							)}.`,
						);
						continue;
					}
					mapNode10CompatExportPathToData.set(node10TypeExportPath, {
						relPath,
						isTypeOnly,
					});
				}
			}
		}
	}

	return { mapKeyToOutput, mapNode10CompatExportPathToData, mapTypesPathToExportPaths };
}

/**
 * Finds the path to the types of a package using the package's export map or types/typings field.
 * If the path is found, it is returned. Otherwise it returns undefined.
 *
 * This implementation uses resolve.exports to resolve the path to types for a level.
 *
 * @param packageJson - The package.json object to check for types paths.
 * @param entrypointSpec - An entrypoint specification (path that trails package name) to get types paths for.
 * @returns A package relative path to the types.
 *
 * @remarks
 *
 * This implementation loosely follows TypeScript's process for finding types as described at
 * {@link https://www.typescriptlang.org/docs/handbook/modules/reference.html#packagejson-main-and-types}. If an export
 * map is found, the `types` and `typings` field are ignored. If an export map is not found, then the `types`/`typings`
 * fields will be used as a fallback _only_ for the public API level (which corresponds to the default export).
 *
 * Importantly, this code _does not_ implement falling back to the `main` field when `types` and `typings` are missing,
 * nor does it look up types from DefinitelyTyped (i.e. \@types/* packages). This fallback logic is not needed for our
 * packages because we always specify types explicitly in the types field, and types are always included in our packages
 * (as opposed to a separate \@types package).
 */
export function getTypesPathFromPackage(
	packageJson: PackageJson,
	entrypointSpec: string,
	conditions: readonly string[],
	log: Logger,
): string | undefined {
	if (packageJson.exports === undefined) {
		log.verbose(`${packageJson.name}: No export map found.`);
		// Use types/typings field only when the public API level is used and no exports field is found
		if (entrypointSpec === "") {
			log.verbose(`${packageJson.name}: Using the types/typings field value.`);
			return packageJson.types ?? packageJson.typings;
		}
		// No exports and a non-public API level, so return undefined.
		return undefined;
	}

	// Package has an export map, so map the requested API level to an entrypoint and check the exports conditions.
	const entrypoint = `.${entrypointSpec}`;

	// resolve.exports sets some conditions by default, so the ones we supply supplement the defaults. For clarity the
	// applied conditions are noted in comments.
	let typesPath: string | undefined;
	try {
		// First try to resolve with the "import" condition, assuming the package is either ESM-only or dual-format.
		// conditions: ["default", "types", "import", "node", ...additional conditions]
		const exports = resolve.exports(packageJson, entrypoint, {
			conditions: ["types", ...conditions],
		});

		// resolve.exports returns a `Exports.Output | void` type, though the documentation isn't clear under what
		// conditions `void` would be the return type vs. just throwing an exception. Since the types say exports could be
		// undefined or an empty array (Exports.Output is an array type), check for those conditions.
		typesPath = exports === undefined || exports.length === 0 ? undefined : exports[0];
	} catch {
		// Catch and ignore any exceptions here; we'll retry with the require condition.
		log.verbose(
			`${packageJson.name}: No types found for ${entrypoint} using "import" condition.`,
		);
	}

	// Found the types using the import condition, so return early.
	if (typesPath !== undefined) {
		return typesPath;
	}

	try {
		// If nothing is found when using the "import" condition, try the "require" condition. It may be possible to do this
		// in a single call to resolve.exports, but the documentation is a little unclear. This seems a safe, if inelegant
		// solution.
		// conditions: ["default", "types", "require", "node", ...additional conditions]
		const exports = resolve.exports(packageJson, entrypoint, {
			conditions: ["types", ...conditions],
			require: true,
		});
		typesPath = exports === undefined || exports.length === 0 ? undefined : exports[0];
	} catch {
		// Catch and ignore any exceptions here; we'll retry with the require condition.
		log.verbose(
			`${packageJson.name}: No types found for ${entrypoint} using "require" condition.`,
		);
	}

	return typesPath;
}
