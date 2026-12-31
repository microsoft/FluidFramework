/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import path from "node:path";
import type { ExportData, PackageJson } from "@fluidframework/build-tools";
import { Flags } from "@oclif/core";
import fs from "fs-extra";
import type { ExportSpecifierStructure, Node } from "ts-morph";
import { ModuleKind, Project, ScriptKind } from "ts-morph";

import type { CommandLogger } from "../../logging.js";
import { ApiLevel, isLegacy } from "../apiLevel.js";
import type { Node10CompatExportData } from "../packageExports.js";
import { queryTypesResolutionPathsFromPackageExports } from "../packageExports.js";
import { getApiExports, getPackageDocumentationText } from "../typescriptApi.js";
import { BaseCommand } from "./base.js";

import { unscopedPackageNameString } from "./constants.js";

interface Options {
	readonly mainEntrypoint: string;
	readonly resolutionConditions: string[];
	readonly outDir: string;
	readonly outFilePrefix: string;

	/**
	 * File path for `@alpha` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue "alpha"
	 */
	readonly outFileAlpha: string | undefined;
	/**
	 * File path for `@beta` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue "beta"
	 */
	readonly outFileBeta: string | undefined;
	/**
	 * File path for `@public` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue "public"
	 */
	readonly outFilePublic: string | undefined;

	/**
	 * File path for `@legacy` + `@alpha` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue "legacy"
	 */
	readonly outFileLegacyAlpha: string | undefined;
	/**
	 * File path for `@legacy` + `@beta` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue `undefined`
	 */
	readonly outFileLegacyBeta: string | undefined;
	/**
	 * File path for `@legacy` + `@public` API entrypoint.
	 * @remarks To opt out of generating this entrypoint, set to `undefined`.
	 * @defaultValue `undefined`
	 */
	readonly outFileLegacyPublic: string | undefined;

	readonly outFileSuffix: string;
}

/**
 * {@link Options} defaults.
 * @privateRemarks Exported for testing.
 */
export const optionDefaults = {
	mainEntrypoint: "./src/index.ts",
	resolutionConditions: [],
	outDir: "./lib",
	outFilePrefix: "",
	outFileAlpha: "alpha",
	outFileBeta: "beta",
	outFilePublic: "public",
	outFileLegacyAlpha: undefined,
	outFileLegacyBeta: undefined,
	outFileLegacyPublic: undefined,
	outFileSuffix: ".d.ts",
} as const satisfies Options;

/**
 * Generates type declarations files for Fluid Framework APIs to support API levels (/alpha, /beta. etc.).
 */
export class GenerateEntrypointsCommand extends BaseCommand<
	typeof GenerateEntrypointsCommand
> {
	static readonly description =
		`Generates type declaration entrypoints for Fluid Framework API levels (/alpha, /beta. etc.) as found in package.json "exports"`;

	static readonly flags = {
		mainEntrypoint: Flags.file({
			description: "Main entrypoint file containing all untrimmed exports.",
			default: optionDefaults.mainEntrypoint,
			exists: true,
		}),
		resolutionConditions: Flags.string({
			description: `Import resolution conditions used while resolving imports. If neither "import" nor "require" are specified, one of those will be inferred based on mainEntrypoint file extension and package.json "type" field.`,
			multiple: true,
			default: optionDefaults.resolutionConditions,
		}),
		outDir: Flags.directory({
			description: "Directory to emit entrypoint declaration files.",
			default: optionDefaults.outDir,
			exists: true,
		}),
		outFilePrefix: Flags.string({
			description: `File name prefix for emitting entrypoint declaration files. Pattern of '${unscopedPackageNameString}' within value will be replaced with the unscoped name of this package.`,
			default: optionDefaults.outFilePrefix,
		}),
		outFileAlpha: Flags.string({
			description:
				"Base file name for alpha entrypoint declaration files. To opt out of generating this entrypoint, set to `none`.",
			default: optionDefaults.outFileAlpha,
		}),
		outFileBeta: Flags.string({
			description:
				"Base file name for beta entrypoint declaration files. To opt out of generating this entrypoint, set to `none`.",
			default: optionDefaults.outFileBeta,
		}),
		outFilePublic: Flags.string({
			description:
				"Base file name for public entrypoint declaration files. To opt out of generating this entrypoint, set to `none`.",
			default: optionDefaults.outFilePublic,
		}),
		outFileLegacyAlpha: Flags.string({
			description:
				"Base file name for legacyAlpha entrypoint declaration files. To opt into generating this entrypoint, set to a value other than `none`.",
			default: optionDefaults.outFileLegacyAlpha,
		}),
		outFileLegacyBeta: Flags.string({
			description:
				"Base file name for legacyBeta entrypoint declaration files. To opt into generating this entrypoint, set to a value other than `none`.",
			default: optionDefaults.outFileLegacyBeta,
		}),
		outFileLegacyPublic: Flags.string({
			description:
				"Base file name for legacyPublic entrypoint declaration files. To opt into generating this entrypoint, set to a value other than `none`.",
			default: optionDefaults.outFileLegacyPublic,
		}),
		outFileSuffix: Flags.string({
			description:
				"File name suffix including extension for emitting entrypoint declaration files.",
			default: optionDefaults.outFileSuffix,
		}),
		node10TypeCompat: Flags.boolean({
			description: `Optional generation of Node10 resolution compatible type entrypoints matching others.`,
		}),
		...BaseCommand.flags,
	};

	public async run(): Promise<void> {
		const { mainEntrypoint, resolutionConditions, node10TypeCompat } = this.flags;

		const packageJson = await readPackageJson();

		const {
			mapQueryPathToApiTagLevel,
			mapApiTagLevelToOutput,
			mapNode10CompatExportPathToData,
		} = getOutputConfiguration(this.flags, packageJson, this.logger);

		const promises: Promise<void>[] = [];

		// Requested specific outputs that are not in the output map are explicitly
		// removed for clean incremental build support.
		for (const [outputPath, apiLevel] of mapQueryPathToApiTagLevel.entries()) {
			if (
				apiLevel !== undefined &&
				typeof outputPath === "string" &&
				!mapApiTagLevelToOutput.has(apiLevel)
			) {
				promises.push(fs.rm(outputPath, { force: true }));
			}
		}

		if (node10TypeCompat && mapNode10CompatExportPathToData.size === 0) {
			throw new Error(
				'There are no API level "exports" requiring Node10 type compatibility generation.',
			);
		}

		if (mapApiTagLevelToOutput.size === 0) {
			throw new Error(
				`There are no package exports matching requested output entrypoints:\n\t${[
					...mapQueryPathToApiTagLevel.keys(),
				].join("\n\t")}`,
			);
		}

		const customConditions = [...resolutionConditions];
		const conditionsPresent =
			(customConditions.includes("import") ? 1 : 0) +
			(customConditions.includes("require") ? 2 : 0);
		if (conditionsPresent === 3) {
			// Someone could call using both "import" and "require" conditions,
			// to say they just don't care and will take whatever is found.
			// That is unlikely, so warn about this just in case.
			this.logger.warning(
				'both "import" and "require" --resolutionConditions flags given; results may be unstable',
			);
		} else if (conditionsPresent === 0) {
			const inferredImportCondition = inferImportConditionFromFilePath(
				mainEntrypoint,
				packageJson,
			);
			this.logger.info(`Inferred import resolution condition "${inferredImportCondition}"`);
			customConditions.push(inferredImportCondition);
		}

		const commandLine = `flub generate entrypoints${this.commandLineArgs()}`;
		promises.push(
			generateEntrypoints(
				mainEntrypoint,
				customConditions,
				mapApiTagLevelToOutput,
				commandLine,
				this.logger,
			),
		);

		if (node10TypeCompat) {
			this.logger.info(`Generating Node10 entrypoints...`);
			promises.push(
				generateNode10TypeEntrypoints(
					mapNode10CompatExportPathToData,
					commandLine,
					this.logger,
				),
			);
		}

		// All of the output actions (deletes of stale files or writing of new/updated files)
		// are all independent and can be done in parallel.
		await Promise.all(promises);
	}
}

async function readPackageJson(): Promise<PackageJson> {
	const packageJson = await fs.readFile("./package.json", { encoding: "utf8" });
	return JSON.parse(packageJson) as PackageJson;
}

function inferImportConditionFromFilePath(
	filePath: string,
	packageJson: PackageJson,
): "import" | "require" {
	const ext = path.extname(filePath);
	// Following matches allow for the extension to be longer as in .mjsx.
	// The import part is really the .m or .c for selecting one over the other
	// and the [jt]s helps filter to expectations. Since this is an inference
	// and best guess it is okay if the guess is wrong as the caller can be
	// more prescriptive and avoid inference altogether.
	if (ext.match(/^\.m[jt]s/) !== null) {
		return "import";
	}
	if (ext.match(/^\.c[jt]s/i) !== null) {
		return "require";
	}

	return packageJson.type === "module" ? "import" : "require";
}

/**
 * Returns the path "prefix" for all of the output files.
 * This is the out path + / + any common file prefix.
 */
function getOutPathPrefix(
	{
		outDir,
		outFilePrefix,
	}: {
		/**
		 * {@link GenerateEntrypointsCommand.flags.outDir}.
		 */
		outDir: string;
		/**
		 * {@link GenerateEntrypointsCommand.flags.outFilePrefix}.
		 */
		outFilePrefix: string;
	},
	packageJson: PackageJson,
): string {
	if (!outFilePrefix) {
		// If no other prefix, ensure a trailing path separator.
		// The join with '.' will effectively trim a trailing / or \ from outDir.
		return `${path.join(outDir, ".")}${path.sep}`;
	}

	return path.join(
		outDir,
		outFilePrefix.includes(unscopedPackageNameString)
			? outFilePrefix.replace(
					unscopedPackageNameString,
					getLocalUnscopedPackageName(packageJson),
				)
			: outFilePrefix,
	);
}

function getLocalUnscopedPackageName(packageJson: PackageJson): string {
	const packageName = packageJson.name;
	if (typeof packageName !== "string") {
		// eslint-disable-next-line unicorn/prefer-type-error
		throw new Error(`unable to read package name`);
	}

	const unscopedPackageName = /[^/]+$/.exec(packageName)?.[0];
	if (unscopedPackageName === undefined) {
		throw new Error(`unable to parse package name`);
	}

	return unscopedPackageName;
}

/**
 * External-facing API levels, ordered from most restrictive to least restrictive.
 *
 * @remarks
 * This order is critical as alpha should include beta should include public.
 * Legacy is separate and should not be included in any other level. But it
 * may include public.
 *
 * ```
 * (legacyPublic) -> (legacyBeta) -> (legacyAlpha)
 *       ^                ^                ^
 *       |                |                |
 *    (public)    ->    (beta)    ->    (alpha)
 * ```
 */
const apiLevels: readonly Exclude<ApiLevel, typeof ApiLevel.internal>[] = [
	ApiLevel.public,
	ApiLevel.legacyPublic,
	ApiLevel.beta,
	ApiLevel.legacyBeta,
	ApiLevel.alpha,
	ApiLevel.legacyAlpha,
] as const;

const apiLevelToTagSet = {
	[ApiLevel.public]: "@public",
	[ApiLevel.legacyPublic]: "@legacy @public",
	[ApiLevel.beta]: "@beta",
	[ApiLevel.legacyBeta]: "@legacy @beta",
	[ApiLevel.alpha]: "@alpha",
	[ApiLevel.legacyAlpha]: "@legacy @alpha",
	[ApiLevel.internal]: "@internal",
} as const;

function getOutputConfiguration(
	flags: Pick<Options, `out${string}` & keyof Options> & { node10TypeCompat: boolean },
	packageJson: PackageJson,
	logger?: CommandLogger,
): {
	mapQueryPathToApiTagLevel: Map<string | RegExp, ApiLevel | undefined>;
	mapApiTagLevelToOutput: Map<ApiLevel, ExportData>;
	mapNode10CompatExportPathToData: Map<string, Node10CompatExportData>;
} {
	const {
		outFileSuffix,
		outFileAlpha,
		outFileBeta,
		outFilePublic,
		outFileLegacyAlpha,
		outFileLegacyBeta,
		outFileLegacyPublic,
		node10TypeCompat,
	} = flags;

	const pathPrefix = getOutPathPrefix(flags, packageJson).replace(/\\/g, "/");

	// Note: the order below is significant, as it determines which outfile will take precedence if multiple
	// API levels are mapped to the same outfile.
	// The levels are ordered from most restrictive to least restrictive, such that the least restrictive takes precedence
	// in the case of a collision.
	// This order matches that of the `apiLevels` array above.
	const outFileToApiLevelEntries: [string, ApiLevel][] = [];
	if (outFilePublic !== undefined && outFilePublic !== "none") {
		outFileToApiLevelEntries.push([outFilePublic, ApiLevel.public]);
	}
	if (outFileLegacyPublic !== undefined && outFileLegacyPublic !== "none") {
		outFileToApiLevelEntries.push([outFileLegacyPublic, ApiLevel.legacyPublic]);
	}
	if (outFileBeta !== undefined && outFileBeta !== "none") {
		outFileToApiLevelEntries.push([outFileBeta, ApiLevel.beta]);
	}
	if (outFileLegacyBeta !== undefined && outFileLegacyBeta !== "none") {
		outFileToApiLevelEntries.push([outFileLegacyBeta, ApiLevel.legacyBeta]);
	}
	if (outFileAlpha !== undefined && outFileAlpha !== "none") {
		outFileToApiLevelEntries.push([outFileAlpha, ApiLevel.alpha]);
	}
	if (outFileLegacyAlpha !== undefined && outFileLegacyAlpha !== "none") {
		outFileToApiLevelEntries.push([outFileLegacyAlpha, ApiLevel.legacyAlpha]);
	}

	const mapQueryPathToApiTagLevel: Map<string | RegExp, ApiLevel | undefined> = new Map();
	for (const [outFile, apiLevel] of outFileToApiLevelEntries) {
		const queryPath = `${pathPrefix}${outFile}${outFileSuffix}`;
		if (mapQueryPathToApiTagLevel.has(queryPath)) {
			logger?.warning(
				`The same outFile "${outFile}" is requested for multiple API levels: ${mapQueryPathToApiTagLevel.get(queryPath)} and ${apiLevel}. ${apiLevel} will take precedence.`,
			);
		}
		mapQueryPathToApiTagLevel.set(queryPath, apiLevel);
	}

	if (node10TypeCompat) {
		// /internal export may be supported without API level generation; so
		// add query for such path (assuming index.d.ts is main entrypoint)
		// for Node10 type compat generation.
		// Use "flub generate node10Entrypoints" to generate more complete
		// Node10 entrypoints handling broader configurations.
		const dirPath = pathPrefix.replace(/\/[^/]*$/, "");
		const internalPathRegex = new RegExp(`${dirPath}\\/index\\.d\\.?[cm]?ts$`);
		mapQueryPathToApiTagLevel.set(internalPathRegex, undefined);
	}

	const { mapKeyToOutput: mapApiTagLevelToOutput, mapNode10CompatExportPathToData } =
		queryTypesResolutionPathsFromPackageExports(
			packageJson,
			mapQueryPathToApiTagLevel,
			{ node10TypeCompat, onlyFirstMatches: true },
			logger,
		);

	return {
		mapQueryPathToApiTagLevel,
		mapApiTagLevelToOutput,
		mapNode10CompatExportPathToData,
	};
}

/**
 * Reads command line argument values that are simple value following option like:
 * --optionName value
 *
 * @param commandLine - command line to extract from
 * @param argQuery - record of arguments to read (keys) with default values
 * @returns record of argument values extracted or given default value
 *
 * @remarks
 * This functionality only supports arguments that are "--flagName single-value" pairs.
 * In practice, other values that come through argQuery are preserved (default values
 * used), but no caller should rely on unsupported arguments. Thus the return type is
 * trimmed to those and also only those named with "out" prefix.
 *
 * @privateRemarks Exported for testing.
 */
export function readArgValues(
	commandLine: string,
	argQuery: Options,
): Pick<
	Options,
	// This selects only "out" prefixed keys whose values are `string | undefined`.
	`out${string}` & keyof Options extends infer Key
		? Options[Key & keyof Options] extends string | undefined
			? Key
			: never
		: never
> {
	const args = commandLine.split(" ");

	const argValues: Record<`out${string}`, string> = {};
	for (const argName of Object.keys(argQuery).filter(
		(key): key is `out${string}` =>
			key.startsWith("out") &&
			["string", "undefined"].includes(typeof argQuery[key as keyof Options]),
	)) {
		const indexOfArgValue = args.indexOf(`--${argName}`) + 1;
		if (0 < indexOfArgValue && indexOfArgValue < args.length) {
			argValues[argName] = args[indexOfArgValue];
		}
	}
	return {
		...argQuery,
		...argValues,
	};
}

export function getGenerateEntrypointsOutput(
	packageJson: PackageJson,
	commandLine: string,
): IterableIterator<ExportData> {
	// Determine select output from flub generate entrypoints.
	// Fluid packages use two import levels: internal and public.
	// internal is built from tsc and public is generated. It is likely exported
	// as . (root), but what matters is matching command implementation and
	// output for public. So, match required logic bits of normal command.
	// If it were possible, it would be better to use the command code
	// more directly.
	const args = readArgValues(commandLine, optionDefaults);

	const { mapApiTagLevelToOutput } = getOutputConfiguration(
		{ ...args, node10TypeCompat: commandLine.includes("--node10TypeCompat") },
		packageJson,
	);
	return mapApiTagLevelToOutput.values();
}

function sourceContext(node: Node): string {
	return `${node.getSourceFile().getFilePath()}:${node.getStartLineNumber()}`;
}

/**
 * Header injected into generated d.ts files.
 */
function generatedHeader(commandLine: string): string {
	return `/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
 * Generated by "${commandLine}" in @fluid-tools/build-cli.
 */

`;
}

/**
 * Generate "rollup" entrypoints for the given main entrypoint file.
 *
 * @param mainEntrypoint - path to main entrypoint file
 * @param customConditions - custom conditions to use for import resolution.
 * ts-morph doesn't configure TypeScript to use import conditions in module
 * context (https://github.com/dsherret/ts-morph/issues/1667), so, set
 * "import" or "require" conditions explicitly.
 * @param mapApiTagLevelToOutput - level oriented ApiTag to output file mapping
 * @param log - logger
 */
async function generateEntrypoints(
	mainEntrypoint: string,
	customConditions: string[],
	mapApiTagLevelToOutput: ReadonlyMap<ApiLevel, ExportData>,
	commandLineForContentHeader: string,
	log: CommandLogger,
): Promise<void> {
	/**
	 * List of out file save promises. Used to collect generated file save
	 * promises so we can await them all at once.
	 */
	const fileSavePromises: Promise<void>[] = [];

	log.info(`Processing: ${mainEntrypoint}`);

	const project = new Project({
		skipAddingFilesFromTsConfig: true,
		// Note: it is likely better to leverage a tsconfig file from package rather than
		// assume Node16 and no other special setup. However, currently configs are pretty
		// standard with simple Node16 module specification and using a tsconfig for just
		// part of its setting may be confusing to document and keep tidy with dual-emit.
		compilerOptions: {
			module: ModuleKind.Node16,
			// Without this, JSX files are not properly handled by ts-morph. "React" is the
			// value we use in our base config, so it should be a safe value.
			jsx: 2 /* JSXEmit.React */,
			customConditions,
		},
	});
	const mainSourceFile = project.addSourceFileAtPath(mainEntrypoint);
	const exports = getApiExports(mainSourceFile, "throwForMissing", log);

	const packageDocumentationHeader = getPackageDocumentationText(mainSourceFile);
	const newFileHeader = `${generatedHeader(commandLineForContentHeader)}${packageDocumentationHeader}`;

	const commonNamedExports: Omit<ExportSpecifierStructure, "kind">[] = [];

	if (exports.unknown.size > 0) {
		log.errorLog(
			`${exports.unknown.size} export(s) found without a recognized API level tag:\n\t${[
				...exports.unknown.entries(),
			]
				.map(
					([name, { exportedDecl, exportDecl }]) =>
						`${name} from ${sourceContext(exportedDecl)}${
							exportDecl === undefined ? "" : ` via ${sourceContext(exportDecl)}`
						}`,
				)
				.join(`\n\t`)}`,
		);

		// Export all unrecognized APIs preserving behavior of api-extractor roll-ups.
		for (const name of [...exports.unknown.keys()].sort()) {
			commonNamedExports.push({ name, leadingTrivia: "\n\t" });
		}
		commonNamedExports[0].leadingTrivia = `\n\t// #region Unrestricted APIs\n\t`;
		commonNamedExports[commonNamedExports.length - 1].trailingTrivia = "\n\t// #endregion\n\t";
	}

	log.verbose(`Generating entrypoints...`);
	log.verbose(`- Public APIs: ${exports["@public"].length}`);
	log.verbose(`- Beta APIs: ${exports["@beta"].length}`);
	log.verbose(`- Alpha APIs: ${exports["@alpha"].length}`);
	log.verbose(`- Legacy Public APIs: ${exports["@legacy @public"].length}`);
	log.verbose(`- Legacy Beta APIs: ${exports["@legacy @beta"].length}`);
	log.verbose(`- Legacy Alpha APIs: ${exports["@legacy @alpha"].length}`);

	const semVerExports = [...commonNamedExports];
	const legacyExports = [...commonNamedExports];

	for (const apiLevel of apiLevels) {
		log.info(`\tProcessing @${apiLevel} APIs...`);

		const isLegacyRelease = isLegacy(apiLevel);

		// Generate this level's additional (or only) exports sorted by ascending case-sensitive name
		const levelExports = [...exports[apiLevelToTagSet[apiLevel]]].sort((a, b) =>
			a.name > b.name ? 1 : -1,
		);

		const levelSectionExports: Omit<ExportSpecifierStructure, "kind">[] = [];
		for (const levelExport of levelExports) {
			levelSectionExports.push({ ...levelExport, leadingTrivia: "\n\t" });
		}
		if (levelSectionExports.length > 0) {
			levelSectionExports[0].leadingTrivia = `\n\t// #region @${apiLevel} APIs\n\t`;
			levelSectionExports[levelSectionExports.length - 1].trailingTrivia =
				`\n\t// #endregion\n`;
		}

		// Accumulate exports for next applicable level(s).
		// Note: non-legacy APIs accumulate to legacy exports, but
		// legacy exports do not accumulate to non-legacy exports.
		legacyExports.push(...levelSectionExports);
		if (!isLegacyRelease) {
			semVerExports.push(...levelSectionExports);
		}

		const output = mapApiTagLevelToOutput.get(apiLevel);
		if (output === undefined) {
			log.info(`\tNo output for ${apiLevel} APIs, skipping`);
			continue;
		}

		const outFile = output.relPath;
		log.info(`\tFound output for ${apiLevel} APIs. Generating ${outFile}`);
		const sourceFile = project.createSourceFile(outFile, undefined, {
			overwrite: true,
			scriptKind: ScriptKind.TS,
		});

		const namedExports = isLegacyRelease ? legacyExports : semVerExports;

		// Avoid adding export declaration unless there are exports.
		// Adding one without any named exports results in a * export (everything).
		if (namedExports.length > 0) {
			sourceFile.insertText(0, newFileHeader);
			sourceFile.addExportDeclaration({
				leadingTrivia: "\n",
				moduleSpecifier: `./${mainSourceFile
					.getBaseName()
					.replace(/\.(?:d\.)?([cm]?)ts$/, ".$1js")}`,
				namedExports,
			});
		} else {
			// At this point we already know that package "export" has a request
			// for this entrypoint. Warn of emptiness, but make it valid for use.
			log.warning(`no exports for ${outFile} using API level tag ${apiLevel}`);
			sourceFile.insertText(0, `${newFileHeader}export {}\n\n`);
		}

		fileSavePromises.push(sourceFile.save());
	}

	await Promise.all(fileSavePromises);
}

/**
 * Create Node10 entrypoint file content.
 *
 * @remarks
 * Generates the necessary export statement to re-export the contents of `sourceTypeRelPath` from a file under `dirPath`.
 * Ensures the generated file path is explicitly relative to ensure Node10 compatibility.
 *
 * @privateRemarks Exported for testing.
 */
export function createNode10EntrypointFileContent({
	dirPath,
	sourceTypeRelPath,
	isTypeOnly,
	contentHeader,
}: {
	readonly dirPath: string;
	readonly sourceTypeRelPath: string;
	readonly isTypeOnly: boolean;
	readonly contentHeader: string;
}): string {
	let entrypointToTypeImportPath = path.posix.relative(dirPath, sourceTypeRelPath);

	// If the path is not explicitly relative, make it so.
	if (!/^(\.\/|\.\.\/)/.test(entrypointToTypeImportPath)) {
		entrypointToTypeImportPath = `./${entrypointToTypeImportPath}`;
	}

	if (isTypeOnly) {
		return `${contentHeader}export type * from "${entrypointToTypeImportPath}";\n`;
	}

	const jsImport = entrypointToTypeImportPath.replace(/\.d\.([cm]?)ts/, ".$1js");
	return `${contentHeader}export * from "${jsImport}";\n`;
}

/**
 * Create Node10 entrypoint file.
 */
async function createEntrypointFile({
	filePath,
	sourceTypeRelPath,
	isTypeOnly,
	contentHeader,
}: {
	filePath: string;
	sourceTypeRelPath: string;
	isTypeOnly: boolean;
	contentHeader: string;
}): Promise<void> {
	const dirPath = path.dirname(filePath);
	await fs.ensureDir(dirPath);

	const content = createNode10EntrypointFileContent({
		dirPath,
		sourceTypeRelPath,
		isTypeOnly,
		contentHeader,
	});

	await fs.writeFile(filePath, content, "utf8");
}

export async function generateNode10TypeEntrypoints(
	mapExportPathToData: ReadonlyMap<string, Node10CompatExportData>,
	commandLineForGeneratedHeader: string,
	log: CommandLogger,
): Promise<void> {
	/**
	 * List of out file save promises. Used to collect generated file save
	 * promises so we can await them all at once.
	 */
	const fileSavePromises: Promise<void>[] = [];

	for (const [outFile, { relPath, isTypeOnly }] of mapExportPathToData.entries()) {
		log.info(`\tGenerating ${outFile}`);
		fileSavePromises.push(
			createEntrypointFile({
				filePath: outFile,
				sourceTypeRelPath: relPath,
				isTypeOnly,
				contentHeader: generatedHeader(commandLineForGeneratedHeader),
			}),
		);
	}

	if (fileSavePromises.length === 0) {
		log.info(`\tNo Node10 compat files generated.`);
	}

	await Promise.all(fileSavePromises);
}
