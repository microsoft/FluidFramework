/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";

import { getOutputConfiguration, TscUtils } from "@fluidframework/build-tools";
import { Flags } from "@oclif/core";
import type { ExportSpecifierStructure, Symbol } from "ts-morph";
import { IndentationText, ModuleKind, Node, Project, ts } from "ts-morph";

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
		`Generates TypeScript entrypoint sources defined by package.json "exports", with contents determined by API tags.`;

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
		tsconfig: Flags.file({
			description:
				"TypeScript configuration file for the given mainEntrypoint file. Defaults to searching from outDir up for tsconfig.json.",
			exists: true,
		}),
		...BaseCommand.flags,
	};

	public async run(): Promise<void> {
		const packageJson = await readPackageJson();
		const outputs = getOutputConfiguration(packageJson, this.flags);
		if (outputs.size === 0) {
			throw new Error(
				"There are no package exports matching the requested entrypoint sources",
			);
		}
		const ts = TscUtils.getTscUtils(process.cwd()).tsLib;
		await generateEntrypointSources(
			this.flags.mainEntrypoint,
			outputs,
			`flub generate entrypointSources${this.commandLineArgs()}`,
			this.logger,
			this.flags.tsconfig ??
				ts.findConfigFile(path.resolve(this.flags.outDir), ts.sys.fileExists),
		);
	}
}

/**
 * Generates rollups from source, preserving package documentation and API support levels.
 * @privateRemarks Exported for testing.
 */
export async function generateEntrypointSources(
	mainEntrypoint: string,
	outputs: ReadonlySet<string>,
	commandLine: string,
	log: CommandLogger,
	tsconfigPath?: string,
): Promise<void> {
	const mainPath = path.resolve(mainEntrypoint);
	// `outputs` file names are expected to composed of a set of tags.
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
		const tags = path.basename(file, path.extname(file)).split(".").sort().join(".");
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
		tsConfigFilePath: tsconfigPath,
		skipAddingFilesFromTsConfig: true,
		compilerOptions:
			tsconfigPath === undefined
				? {
						module: ModuleKind.Node20,
						jsx: ts.JsxEmit.React,
					}
				: undefined,
	});
	const mainSourceFile = project.addSourceFileAtPath(mainPath);
	const mainJsPath = mainPath.replace(
		/\.(?:d\.)?([cm]?)tsx?$/,
		mainPath.endsWith(".tsx") && project.getCompilerOptions().jsx === ts.JsxEmit.Preserve
			? ".jsx"
			: ".$1js",
	);
	const exports = getApiExports(mainSourceFile, "throwForMissing", log);
	const declarations = mainSourceFile.getExportedDeclarations();
	const exportSymbols = new Map(
		mainSourceFile.getExportSymbols().map((symbol) => [symbol.getName(), symbol]),
	);
	function isTypeOnly(name: string): boolean {
		// Resolved declarations lose type-only export modifiers, including those on classes.
		// Follow each alias separately so renamed and transitive re-exports retain them
		// without making other exports of the same declaration type-only.
		let symbol = exportSymbols.get(name);
		const visited = new Set<Symbol>();
		while (symbol !== undefined && !visited.has(symbol)) {
			visited.add(symbol);
			if (
				symbol
					.getDeclarations()
					.every(
						(declaration) =>
							Node.isExportSpecifier(declaration) &&
							(declaration.isTypeOnly() || declaration.getExportDeclaration().isTypeOnly()),
					)
			) {
				return true;
			}
			symbol = symbol.isAlias() ? symbol.getImmediatelyAliasedSymbol() : undefined;
		}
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
		for (const name of [...exports.unknown.keys()].sort()) {
			common.push({ name, isTypeOnly: isTypeOnly(name), leadingTrivia: "\n\t" });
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
					isTypeOnly: entry.isTypeOnly || isTypeOnly(entry.name),
					leadingTrivia: "\n\t",
				}),
			);
		if (additions.length > 0) {
			additions[0].leadingTrivia = `\n\t// #region ${tagSet} APIs\n\t`;
			additions[additions.length - 1].trailingTrivia = "\n\t// #endregion\n";
		}

		const isLegacyTagSet = tagSet.includes("@legacy");

		// Accumulate exports for the current API tag set to cummulative tag sets
		// Legacy exports accumulate all additions
		legacyExports.push(...additions);
		// SemVer exports only accumulate non-legacy additions
		if (!isLegacyTagSet) {
			semVerExports.push(...additions);
		}

		// Emit source files for the current API tag set, if any
		const namedExports = isLegacyTagSet ? legacyExports : semVerExports;
		for (const outFile of outputsByTagSet.get(tagSet) ?? []) {
			await mkdir(path.dirname(outFile), { recursive: true });
			const sourceFile = project.createSourceFile(outFile, "", { overwrite: true });
			let moduleSpecifier = path
				.relative(path.dirname(outFile), mainJsPath)
				.replace(/\\/g, "/");
			if (!moduleSpecifier.startsWith(".")) {
				moduleSpecifier = `./${moduleSpecifier}`;
			}
			if (tagSet === "@internal") {
				// There are no named exports here. Instead `export *` will be emitted.
				const mainFile = path.basename(mainEntrypoint);
				const mainJsFile = path.basename(mainJsPath);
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
				log.warning(
					`No exports for ${outFile} using API tag(s) ${tagSet} (or more stable tag sets)`,
				);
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
