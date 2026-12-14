/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";

import {
	getEntrypointSourcesOutputConfiguration,
	TscUtils,
} from "@fluidframework/build-tools";
import { Flags } from "@oclif/core";
import type { ExportSpecifierStructure } from "ts-morph";
import { IndentationText, ModuleKind, Project, ts } from "ts-morph";

import type { CommandLogger } from "../../logging.js";
import { readPackageJson } from "../package.js";
import type { RecognizedApiTagSets } from "../typescriptApi.js";
import { getApiExports, getPackageDocumentationText } from "../typescriptApi.js";
import { BaseCommand } from "./base.js";

/**
 * Generates entrypoint sources whose contents are selected by API tags.
 */
export class GenerateEntrypointSourcesCommand extends BaseCommand<
	typeof GenerateEntrypointSourcesCommand
> {
	static readonly description =
		`Generates TypeScript entrypoint sources defined by package.json "exports", with contents determined by API tags.

		Exports for any given entrypoint source is determined by the API tags present in its file name, separated by dots, hyphens, or underscores. For example "legacy.beta.js" would correspond to the "@legacy @beta" tag set.
`;

	static readonly flags = {
		mainEntrypoint: Flags.file({
			description: "Main source file containing all untrimmed exports.",
			default: "./src/index.ts",
			exists: true,
		}),
		outDir: Flags.string({
			description: "Directory to contain the generated entrypoint sources.",
			default: "./src/entrypoints",
		}),
		tsconfigMain: Flags.file({
			description:
				"TypeScript configuration file for the given mainEntrypoint file. Defaults to searching from mainEntrypoint directory up for tsconfig.json.",
			exists: true,
		}),
		tsconfigEntrypoints: Flags.file({
			description:
				'TypeScript configuration file for output sources. Defaults to searching for "<outDir>/tsconfig.json", "./tsconfig.entrypoints.json", then a "tsconfig.json" from outDir up.',
			exists: true,
		}),
		...BaseCommand.flags,
	};

	public async run(): Promise<void> {
		const packageJson = await readPackageJson();
		const { paths: outputs, verbatimModuleSyntax } = getEntrypointSourcesOutputConfiguration(
			packageJson,
			this.flags,
		);
		if (outputs.size === 0) {
			throw new Error(
				"There are no package exports matching the requested entrypoint sources",
			);
		}
		const ts = TscUtils.getTscUtils(process.cwd()).tsLib;
		const tsconfigMainPath =
			this.flags.tsconfigMain ??
			ts.findConfigFile(
				path.dirname(path.resolve(this.flags.mainEntrypoint)),
				ts.sys.fileExists,
			);
		await generateEntrypointSources({
			mainEntrypoint: this.flags.mainEntrypoint,
			tsconfigMainPath: tsconfigMainPath,
			verbatimModuleSyntax,
			outputs,
			commandLine: `flub generate entrypointSources${this.commandLineArgs()}`,
			log: this.logger,
		});
	}
}

/**
 * Generates rollups from source, preserving package documentation and API support levels.
 * @privateRemarks Exported for testing.
 */
export async function generateEntrypointSources({
	mainEntrypoint,
	tsconfigMainPath,
	verbatimModuleSyntax,
	outputs,
	commandLine,
	log,
}: {
	mainEntrypoint: string;
	tsconfigMainPath: string | undefined;
	verbatimModuleSyntax: boolean | undefined;
	outputs: ReadonlySet<string>;
	commandLine: string;
	log: CommandLogger;
}): Promise<void> {
	const mainPath = path.resolve(mainEntrypoint);
	// `outputs` file names are expected to composed of a set of tags separated
	// by dots, hyphens, or underscores (since these are common separators in
	// file names and are not supported in tags that must be ASCII.)
	const outputsByTagSet = new Map<RecognizedApiTagSets, Set<string>>();
	const tagSetsBySortedTagNames = new Map<string, RecognizedApiTagSets>([
		["public", "@public"],
		["beta", "@beta"],
		["alpha", "@alpha"],
		["internal", "@internal"],
		["legacy.public", "@legacy @public"],
		["beta.legacy", "@legacy @beta"],
		["alpha.legacy", "@legacy @alpha"],
		// Just "legacy" in path implies beta
		["legacy", "@legacy @beta"],
	]);
	for (const file of outputs) {
		if (path.resolve(file) === mainPath) {
			throw new Error(`Cannot overwrite the main entrypoint: ${mainPath}`);
		}
		const tags = path.basename(file, path.extname(file)).split(/[._-]/).sort().join(".");
		const tagSet = tagSetsBySortedTagNames.get(tags);
		if (tagSet === undefined) {
			throw new Error(
				`Unrecognized API tag combination "${tags}" for entrypoint source: ${file}`,
			);
		}
		const paths = outputsByTagSet.get(tagSet) ?? new Set<string>();
		paths.add(file);
		outputsByTagSet.set(tagSet, paths);
	}
	const project = new Project({
		manipulationSettings: { indentationText: IndentationText.Tab },
		tsConfigFilePath: tsconfigMainPath,
		compilerOptions:
			tsconfigMainPath === undefined
				? {
						module: ModuleKind.Node20,
						jsx: ts.JsxEmit.React,
					}
				: undefined,
	});
	// `add` is used instead of `get` here in case that tsconfig is not provided/found.
	const mainSourceFile = project.addSourceFileAtPath(mainPath);
	const mainJsPath = mainPath.replace(
		/\.(?:d\.)?([cm]?)tsx?$/,
		mainPath.endsWith(".tsx") && project.getCompilerOptions().jsx === ts.JsxEmit.Preserve
			? ".jsx"
			: ".$1js",
	);
	const exports = getApiExports(mainSourceFile, "throwForMissing", log);
	const packageDocumentation = getPackageDocumentationText(mainSourceFile);
	const header = `/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
 * Generated by "${commandLine}" in @fluid-tools/build-cli.
 */
${packageDocumentation === "" ? "" : `\n${packageDocumentation}`}
`;
	const common: Omit<ExportSpecifierStructure, "kind">[] = [];
	if (exports.unknown.size > 0) {
		log.errorLog(
			`Exports without recognized API tags: ${[...exports.unknown.keys()].join(", ")}`,
		);
		for (const [name, entry] of [...exports.unknown].sort(([a], [b]) => (a > b ? 1 : -1))) {
			common.push({ name, isTypeOnly: entry.isTypeOnly, leadingTrivia: "\n\t" });
		}
	}
	const semVerExports = [...common];
	const legacyExports = [...common];
	const tagSets = [
		"@public",
		"@legacy @public",
		"@beta",
		"@legacy @beta",
		"@alpha",
		"@legacy @alpha",
		"@internal",
	] as const;
	const saves: Promise<void>[] = [];
	for (const tagSet of tagSets) {
		// Build named exports for the current API tag set
		const additions = [...exports[tagSet]]
			.sort((a, b) => (a.name > b.name ? 1 : -1))
			.map(
				(entry): Omit<ExportSpecifierStructure, "kind"> => ({
					...entry,
					leadingTrivia: "\n\t",
				}),
			);
		if (additions.length > 0) {
			additions[0].leadingTrivia = `\n\t// #region ${tagSet} APIs\n\t`;
			additions[additions.length - 1].trailingTrivia = "\n\t// #endregion\n";
		}

		const isLegacyTagSet = tagSet.includes("@legacy");
		const isInternalTagSet = tagSet === "@internal";

		// Accumulate exports for the current API tag set to cummulative tag sets
		// Legacy exports accumulate all additions
		legacyExports.push(...additions);
		// SemVer exports only accumulate non-legacy additions
		if (!isLegacyTagSet) {
			semVerExports.push(...additions);
		}

		// Emit source files for the current API tag set, if any
		const setExports = isLegacyTagSet || isInternalTagSet ? legacyExports : semVerExports;
		const allAreTypeOnly = setExports.every((e) => e.isTypeOnly);
		const namedExports = allAreTypeOnly
			? // When using type-only export block, remove type-only from individual specifiers
				setExports.map((e) => ({ ...e, isTypeOnly: false }))
			: // Clone array per loop of async usages with mutated source
				[...setExports];
		for (const outFile of outputsByTagSet.get(tagSet) ?? []) {
			await mkdir(path.dirname(outFile), { recursive: true });
			const sourceFile = project.createSourceFile(outFile, "", { overwrite: true });
			let moduleSpecifier = path
				.relative(path.dirname(outFile), mainJsPath)
				.replace(/\\/g, "/");
			if (!moduleSpecifier.startsWith(".")) {
				moduleSpecifier = `./${moduleSpecifier}`;
			}
			const leadingTrivia = isInternalTagSet
				? `// This file provides one module of indirection from ${path.basename(mainEntrypoint)} to control
// TypeScript import spec generation in consumer packages' .d.ts output. Importantly,
// if alpha / beta / public entrypoints need to search to import spec and those
// reference ${path.basename(mainJsPath)}, then package exports should not also reference ${path.basename(mainJsPath)},
// or that path will be chosen.

`
				: undefined;
			// Use a short-hand re-export all for `@internal` indirection file when possible.
			// If verbatimModuleSyntax is enabled then `*` export is only viable if all exports
			// are type-only or none are. Otherwise, named exports must be used.
			if (
				isInternalTagSet &&
				(allAreTypeOnly /* Okay if all exports are type-only */ ||
					// Okay if not using verbatimModuleSyntax
					verbatimModuleSyntax !== true ||
					// Okay if there are no type-only exports
					!setExports.some((e) => e.isTypeOnly))
			) {
				// There are no named exports here. Instead `export *` will be emitted.
				sourceFile.addExportDeclaration({
					isTypeOnly: allAreTypeOnly,
					moduleSpecifier,
					leadingTrivia,
				});
				// Star exports omit default, so re-export it explicitly when present.
				const defaultExport = setExports.find((entry) => entry.name === "default");
				if (defaultExport !== undefined) {
					sourceFile.addExportDeclaration({
						isTypeOnly: defaultExport.isTypeOnly,
						moduleSpecifier,
						namedExports: ["default"],
					});
				}
			} else if (namedExports.length === 0) {
				log.warning(
					`No exports for ${outFile} using API tag(s) ${tagSet} (or more stable tag sets)`,
				);
				sourceFile.addStatements("export {};");
			} else {
				const exportDeclaration = sourceFile.addExportDeclaration({
					isTypeOnly: allAreTypeOnly,
					moduleSpecifier,
					namedExports,
					leadingTrivia,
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
