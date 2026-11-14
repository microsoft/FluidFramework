/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import type { PackageJson } from "@fluidframework/build-tools";
import { TscUtils } from "@fluidframework/build-tools";
import { Flags } from "@oclif/core";
import type { ExportSpecifierStructure } from "ts-morph";
import { IndentationText, ModuleKind, Node, Project } from "ts-morph";

import type { CommandLogger } from "../../logging.js";
import { ApiLevel, isLegacy } from "../apiLevel.js";
import { readPackageJson } from "../package.js";
import { queryResolutionPathsFromPackageExports } from "../packageExports.js";
import { getApiExports, getPackageDocumentationText } from "../typescriptApi.js";
import { BaseCommand } from "./base.js";

/**
 * Generates source entrypoints whose contents are selected by API tags.
 */
export class GenerateSourceEntrypointsCommand extends BaseCommand<
	typeof GenerateSourceEntrypointsCommand
> {
	static readonly description =
		`Generates TypeScript source entrypoints defined by package.json "exports", with contents determined by API tags.`;

	static readonly flags = {
		mainEntrypoint: Flags.file({
			description: "Main source file containing all untrimmed exports.",
			default: "./src/index.ts",
			exists: true,
		}),
		outDir: Flags.string({
			description: "Directory containing the source entrypoints to generate.",
			default: "./src/entrypoints",
		}),
		tsconfig: Flags.file({
			description:
				"TypeScript configuration file for the entrypoints. Defaults to searching from outDir up for tsconfig.json.",
			exists: true,
		}),
		...BaseCommand.flags,
	};

	public async run(): Promise<void> {
		const packageJson = await readPackageJson();
		const outputs = getOutputConfiguration(packageJson, this.flags);
		if (outputs.size === 0) {
			throw new Error(
				"There are no package exports matching the requested source entrypoints",
			);
		}
		const ts = TscUtils.getTscUtils(process.cwd()).tsLib;
		await generateSourceEntrypoints(
			this.flags.mainEntrypoint,
			outputs,
			`flub generate sourceEntrypoints${this.commandLineArgs()}`,
			this.logger,
			this.flags.tsconfig ??
				ts.findConfigFile(path.resolve(this.flags.outDir), ts.sys.fileExists),
		);
	}
}

function isWithinDirectory(relativePath: string): boolean {
	return (
		relativePath !== ".." &&
		!relativePath.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relativePath)
	);
}

/**
 * Resolves source entrypoints from every matching package export condition.
 *
 * @remarks
 * Only sources under `outDir` are generated. Export targets outside the selected
 * TypeScript project's output directories are ignored, as are unrelated subpaths.
 * Both JavaScript and declaration targets are mapped back through the project's
 * effective rootDir, outDir, and declarationDir, including inherited settings.
 * Source paths are inferred without requiring existing files, then checked against
 * TypeScript's emit paths.
 *
 * @privateRemarks Exported for testing.
 */
export function getOutputConfiguration(
	packageJson: PackageJson,
	options: { outDir: string; tsconfig?: string },
	packageDir = process.cwd(),
): Set<string> {
	const sourceDir = path.resolve(packageDir, options.outDir);
	const tscUtils = TscUtils.getTscUtils(packageDir);
	const ts = tscUtils.baseTs(tscUtils.tsLib);
	const tsconfigPath =
		options.tsconfig === undefined
			? ts.findConfigFile(sourceDir, ts.sys.fileExists)
			: path.resolve(packageDir, options.tsconfig);
	if (tsconfigPath === undefined) {
		throw new Error(`Could not find tsconfig.json from ${sourceDir}`);
	}
	const config = tscUtils.readConfigFile(tsconfigPath);
	if (config === undefined) {
		throw new Error(`Could not read ${tsconfigPath}`);
	}
	const parsedConfig = ts.parseJsonConfigFileContent(
		config,
		ts.sys,
		path.dirname(tsconfigPath),
		undefined,
		tsconfigPath,
	);
	const { options: compilerOptions, errors } = parsedConfig;
	// A clean checkout may not have any of the sources we are about to generate.
	const configErrors = errors.filter((error) => error.code !== 18003);
	if (configErrors.length > 0) {
		throw new Error(
			configErrors
				.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
				.join("\n"),
		);
	}
	if (compilerOptions.outFile !== undefined) {
		throw new Error(
			`${tsconfigPath} must not specify outFile: bundled output cannot be mapped to individual source entrypoints`,
		);
	}

	const { rootDir, outDir, declarationDir, noEmit } = compilerOptions;
	if (rootDir === undefined || outDir === undefined || noEmit === true) {
		throw new Error(`${tsconfigPath} must specify rootDir and outDir and enable emit`);
	}

	const outputs = new Set<string>();
	const targets = queryResolutionPathsFromPackageExports(packageJson, new Map([[/.+/, true]]));
	for (const { relPath } of targets) {
		if (!/\.(?:[cm]?js|d\.[cm]?ts)$/.test(relPath)) {
			// Not a recognized output file.
			continue;
		}
		const targetPath = path.resolve(packageDir, relPath);
		const isDeclaration = /\.d\.[cm]?ts$/.test(relPath);
		const outputDir = isDeclaration ? (declarationDir ?? outDir) : outDir;
		// Compute the target path related to TypeScript's output directory structure.
		const relativeTypeScriptOutput = path.relative(outputDir, targetPath);
		// Check is the path is within the TypeScript's output directory.
		if (!isWithinDirectory(relativeTypeScriptOutput)) {
			// Not emitted by TypeScript, skip this target.
			continue;
		}
		// Reverse the configured directory and extension transformations.
		// Generated sources use .ts, .mts, or .cts regardless of existing source files.
		const relativeTypeScriptSource = isDeclaration
			? relativeTypeScriptOutput.replace(/\.d\.([cm]?)ts$/, ".$1ts")
			: relativeTypeScriptOutput.replace(/\.([cm]?)js$/, ".$1ts");
		const absoluteSourcePath = path.resolve(rootDir, relativeTypeScriptSource);
		// Confirm that the derived source path is within the given source directory (effectively a filter).
		if (!isWithinDirectory(path.relative(sourceDir, absoluteSourcePath))) {
			// Not within the source directory. Not a target.
			continue;
		}
		// Confirm that the inferred source emits this exact target, including whether
		// declarations or JavaScript are enabled. Supplying the source name requires no file.
		if (
			!ts
				.getOutputFileNames(
					{ ...parsedConfig, fileNames: [absoluteSourcePath] },
					absoluteSourcePath,
					!ts.sys.useCaseSensitiveFileNames,
				)
				.some((outputPath) => path.resolve(outputPath) === targetPath)
		) {
			// Not emitted by TypeScript. Not a target.
			continue;
		}

		outputs.add(absoluteSourcePath);
	}
	return outputs;
}

/**
 * Generates rollups from source, preserving package documentation and API support levels.
 * @privateRemarks Exported for testing.
 */
export async function generateSourceEntrypoints(
	mainEntrypoint: string,
	outputs: ReadonlySet<string>,
	commandLine: string,
	log: CommandLogger,
	tsconfigPath?: string,
): Promise<void> {
	const mainPath = path.resolve(mainEntrypoint);
	// `outputs` file names are expected to composed of a set of tags.
	const outputsByLevel = new Map<ApiLevel, Set<string>>();
	const levelsByTags = new Map<string, ApiLevel>([
		["public", ApiLevel.public],
		["beta", ApiLevel.beta],
		["alpha", ApiLevel.alpha],
		["internal", ApiLevel.internal],
		["legacy.public", ApiLevel.legacyPublic],
		["beta.legacy", ApiLevel.legacyBeta],
		["alpha.legacy", ApiLevel.legacyAlpha],
		["legacy", ApiLevel.legacyBeta],
	]);
	for (const file of outputs) {
		if (path.resolve(file) === mainPath) {
			throw new Error(`Cannot overwrite the main entrypoint: ${mainPath}`);
		}
		const tags = path.basename(file, path.extname(file)).split(".").sort().join(".");
		const level = levelsByTags.get(tags);
		if (level === undefined) {
			throw new Error(`Unrecognized API tag combination in source entrypoint: ${file}`);
		}
		const paths = outputsByLevel.get(level) ?? new Set<string>();
		paths.add(file);
		outputsByLevel.set(level, paths);
	}
	const project = new Project({
		manipulationSettings: { indentationText: IndentationText.Tab },
		tsConfigFilePath: tsconfigPath,
		skipAddingFilesFromTsConfig: true,
		compilerOptions:
			tsconfigPath === undefined
				? {
						module: ModuleKind.Node20,
						jsx: 2 /* JsxEmit.React */,
					}
				: undefined,
	});
	const mainSourceFile = project.addSourceFileAtPath(mainPath);
	const exports = getApiExports(mainSourceFile, "throwForMissing", log);
	const declarations = mainSourceFile.getExportedDeclarations();
	function isTypeOnly(name: string): boolean {
		const exported = declarations.get(name);
		return (
			exported !== undefined &&
			exported.length > 0 &&
			exported.every(
				(declaration) =>
					Node.isInterfaceDeclaration(declaration) || Node.isTypeAliasDeclaration(declaration),
			)
		);
	}
	const header = `/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
 * Generated by "${commandLine}" in @fluid-tools/build-cli.
 */

${getPackageDocumentationText(mainSourceFile)}`;
	const common: Omit<ExportSpecifierStructure, "kind">[] = [];
	if (exports.unknown.size > 0) {
		log.errorLog(
			`Exports without recognized API tags: ${[...exports.unknown.keys()].join(", ")}`,
		);
		for (const name of [...exports.unknown.keys()].sort()) {
			common.push({ name, isTypeOnly: isTypeOnly(name), leadingTrivia: "\n\t" });
		}
	}
	const semVerExports = [...common];
	const legacyExports = [...common];
	const apiLevels = [
		ApiLevel.public,
		ApiLevel.legacyPublic,
		ApiLevel.beta,
		ApiLevel.legacyBeta,
		ApiLevel.alpha,
		ApiLevel.legacyAlpha,
		ApiLevel.internal,
	] as const;
	const saves: Promise<void>[] = [];
	for (const level of apiLevels) {
		// Build named exports for the current API level
		const additions = [...exports[level]]
			.sort((a, b) => (a.name > b.name ? 1 : -1))
			.map(
				(entry): Omit<ExportSpecifierStructure, "kind"> => ({
					...entry,
					isTypeOnly: entry.isTypeOnly || isTypeOnly(entry.name),
					leadingTrivia: "\n\t",
				}),
			);
		if (additions.length > 0) {
			additions[0].leadingTrivia = `\n\t// #region @${level} APIs\n\t`;
			additions[additions.length - 1].trailingTrivia = "\n\t// #endregion\n";
		}

		// Accumulate exports for the current API level to all past levels
		// Legacy exports accumulate all additions
		legacyExports.push(...additions);
		// SemVer exports only accumulate non-legacy additions
		if (!isLegacy(level)) {
			semVerExports.push(...additions);
		}

		// Emit source files for the current API level, if any
		const namedExports = isLegacy(level) ? legacyExports : semVerExports;
		for (const outFile of outputsByLevel.get(level) ?? []) {
			await mkdir(path.dirname(outFile), { recursive: true });
			const sourceFile = project.createSourceFile(outFile, "", { overwrite: true });
			let moduleSpecifier = path
				.relative(path.dirname(outFile), mainPath)
				.replace(/\\/g, "/")
				.replace(/\.(?:d\.)?([cm]?)tsx?$/, ".$1js");
			if (!moduleSpecifier.startsWith(".")) {
				moduleSpecifier = `./${moduleSpecifier}`;
			}
			if (level === ApiLevel.internal) {
				// There are no named exports here. Instead `export *` will be emitted.
				const mainFile = path.basename(mainEntrypoint);
				const mainJsFile = mainFile.replace(/\.(?:d\.)?([cm]?)tsx?$/, ".$1js");
				sourceFile.addExportDeclaration({
					moduleSpecifier,
					leadingTrivia: `// This file provides one module of indirection from ${mainFile} to control
// TypeScript import spec generation in consumer packages' .d.ts output. Importantly,
// if alpha / beta / public entrypoints need to search to import spec and those
// reference ${mainJsFile}, then package exports should not also reference ${mainJsFile},
// or that path will be chosen.

`,
				});
			} else if (namedExports.length === 0) {
				log.warning(`No exports for ${outFile} using API level ${level}`);
				sourceFile.addStatements("export {};");
			} else {
				const exportDeclaration = sourceFile.addExportDeclaration({
					moduleSpecifier,
					namedExports: [...namedExports],
				});
				// ts-morph does not apply trailing comma formatting to exports.
				// Apply that manually so results conform to expected formatting rules.
				const specifiers = exportDeclaration.getNamedExports();
				sourceFile.insertText(specifiers[specifiers.length - 1].getEnd(), ",");

				// Make sure leading spaces are tabs
				sourceFile.formatText();
			}

			// header is inserted after formatting so it isn't erroneously indented
			sourceFile.insertText(0, header);

			log.info(`Generating ${outFile}`);
			saves.push(sourceFile.save());
		}
	}
	await Promise.all(saves);
}

/**
 * Determines generated source files for build dependency inference.
 * Accepts both `--flag value` and `--flag=value`, including quoted paths.
 */
export function getGenerateSourceEntrypointsOutput(
	packageJson: PackageJson,
	commandLine: string,
	packageDir: string,
): string[] {
	const { values } = parseArgs({
		args: (commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((arg) =>
			arg.replace(/["']/g, ""),
		),
		options: {
			outDir: { type: "string", default: "src/entrypoints" },
			tsconfig: { type: "string" },
		},
		allowPositionals: true,
		strict: false,
	});
	const outputs = getOutputConfiguration(
		packageJson,
		{
			outDir: typeof values.outDir === "string" ? values.outDir : "src/entrypoints",
			tsconfig: typeof values.tsconfig === "string" ? values.tsconfig : undefined,
		},
		packageDir,
	);
	return [...outputs];
}
