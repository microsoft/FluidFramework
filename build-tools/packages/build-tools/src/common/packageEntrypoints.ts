/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import path from "node:path";
import { parseArgs } from "node:util";

import { getTscUtils } from "../fluidBuild/tscUtils.js";
import type { PackageJson } from "./npmPackage.js";
import { queryResolutionPathsFromPackageExports } from "./packageExports.js";

function isWithinDirectory(relativePath: string): boolean {
	return (
		relativePath !== ".." &&
		!relativePath.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relativePath)
	);
}

/**
 * Resolves entrypoint sources from every matching package export condition.
 *
 * @remarks
 * Only sources under `outDir` are generated. Export targets outside the selected
 * TypeScript project's output directories are ignored, as are unrelated subpaths.
 * Both JavaScript and declaration targets are mapped back through the project's
 * effective rootDir, outDir, and declarationDir, including inherited settings.
 * Source paths are inferred without requiring existing files, then checked against
 * TypeScript's emit paths.
 */
export function getEntrypointSourcesOutputConfiguration(
	packageJson: Pick<PackageJson, "exports">,
	options: { outDir: string; tsconfigEntrypoints: string | undefined },
	packageDir = process.cwd(),
): { paths: Set<string>; verbatimModuleSyntax: boolean | undefined } {
	const sourceDir = path.resolve(packageDir, options.outDir);
	const tscUtils = getTscUtils(packageDir);
	const ts = tscUtils.baseTs(tscUtils.tsLib);
	function getEntrypointsTsConfig(): string | undefined {
		const inSourceDir = path.join(sourceDir, "tsconfig.json");
		if (ts.sys.fileExists(inSourceDir)) {
			return inSourceDir;
		}
		const inPackageDir = path.join(packageDir, "tsconfig.entrypoints.json");
		if (ts.sys.fileExists(inPackageDir)) {
			return inPackageDir;
		}
		return ts.findConfigFile(sourceDir, ts.sys.fileExists);
	}

	const tsconfigPath =
		options.tsconfigEntrypoints === undefined
			? getEntrypointsTsConfig()
			: path.resolve(packageDir, options.tsconfigEntrypoints);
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
			`${tsconfigPath} must not specify outFile: bundled output cannot be mapped to individual entrypoint sources`,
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
	return { paths: outputs, verbatimModuleSyntax: compilerOptions.verbatimModuleSyntax };
}

/**
 * Determines generated source files for build dependency inference.
 * Accepts both `--flag value` and `--flag=value`, including quoted paths.
 */
export function getGenerateEntrypointSourcesOutput(
	packageJson: Pick<PackageJson, "exports">,
	commandLine: string,
	packageDir: string,
): { paths: Set<string>; verbatimModuleSyntax: boolean | undefined } {
	const { values } = parseArgs({
		args: (commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((arg: string) =>
			arg.replace(/["']/g, ""),
		),
		options: {
			outDir: { type: "string", default: "./src/entrypoints" },
			tsconfigEntrypoints: { type: "string" },
		},
		allowPositionals: true,
		strict: false,
	});
	const outDir = typeof values.outDir === "string" ? values.outDir : "./src/entrypoints";
	const tsconfigEntrypoints =
		typeof values.tsconfigEntrypoints === "string" ? values.tsconfigEntrypoints : undefined;
	return getEntrypointSourcesOutputConfiguration(
		packageJson,
		{
			outDir,
			tsconfigEntrypoints,
		},
		packageDir,
	);
}
