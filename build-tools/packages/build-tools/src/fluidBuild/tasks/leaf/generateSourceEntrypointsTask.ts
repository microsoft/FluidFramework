/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PackageJson } from "../../../common/npmPackage.js";
import { getGenerateSourceEntrypointsOutput } from "../../../common/packageEntrypoints.js";
import { sha256 } from "../../hash.js";
import { getTscUtils } from "../../tscUtils.js";
import { getInstalledPackageVersion } from "../taskUtils.js";
import { TscDependentTask } from "./tscTask.js";

/**
 * Captures package exports, generator configurations, and exact generated outputs.
 * Prerequisite compiler build info tracks source inputs through TscDependentTask.
 */
export async function getSourceEntrypointsFileState(
	packageDir: string,
	command: string,
): Promise<[string, string | undefined][]> {
	function option(name: string): string | undefined {
		const match = new RegExp(
			`(?:^|\\s)--${name}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|(\\S+))`,
		).exec(command);
		return match?.[1] ?? match?.[2] ?? match?.[3];
	}
	const outDir = path.resolve(packageDir, option("outDir") ?? "src/entrypoints");
	const tscUtils = getTscUtils(packageDir);
	const ts = tscUtils.baseTs(tscUtils.tsLib);
	const tsconfigOption = option("tsconfig");
	// Match the generator's config selection, not the prerequisite compiler's config.
	const configPath =
		tsconfigOption === undefined
			? ts.findConfigFile(outDir, ts.sys.fileExists)
			: path.resolve(packageDir, tsconfigOption);
	if (configPath === undefined) {
		throw new Error(`Could not find tsconfig.json from ${outDir}`);
	}
	const inputs = new Set([configPath]);
	const readConfig = (file: string): string | undefined => {
		inputs.add(file);
		return ts.sys.readFile(file);
	};
	const config = ts.readConfigFile(configPath, readConfig);
	if (config.error !== undefined) {
		throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
	}
	// Follow the extends chain so readConfig records inherited configs for hashing.
	// Only those reads are needed here; output discovery resolves compiler options separately.
	ts.parseJsonConfigFileContent(
		config.config,
		{ ...ts.sys, readFile: readConfig },
		path.dirname(configPath),
		undefined,
		configPath,
	);
	const packageJson = JSON.parse(
		await readFile(path.join(packageDir, "package.json"), "utf8"),
	) as PackageJson;
	// Derive expected outputs from package exports, including files not yet generated.
	// Other files under outDir are not task outputs and must not affect this state.
	const outputs = new Set(
		getGenerateSourceEntrypointsOutput(packageJson, command, packageDir),
	);
	// Sort paths so filesystem enumeration order cannot change the serialized state.
	const files = await Promise.all(
		[...new Set([...inputs, ...outputs])]
			.sort()
			.map(async (file): Promise<[string, string | undefined]> => {
				try {
					return [file, sha256(await readFile(file))];
				} catch (error) {
					// Keep absent outputs in the state so creation and deletion invalidate it.
					if (outputs.has(file) && (error as NodeJS.ErrnoException).code === "ENOENT") {
						return [file, undefined];
					}
					throw error;
				}
			}),
	);
	// package "export" is only property that affects entrypoint generation.
	return [["package.json:exports", JSON.stringify(packageJson.exports)], ...files];
}

export class GenerateSourceEntrypointsTask extends TscDependentTask {
	protected get taskSpecificConfigFiles(): string[] {
		return [];
	}

	protected async getToolVersion(): Promise<string> {
		return getInstalledPackageVersion("@fluid-tools/build-cli", this.node.pkg.directory);
	}

	protected async getDoneFileContent(): Promise<string | undefined> {
		const dependencies = await super.getDoneFileContent();
		if (dependencies === undefined) {
			return undefined;
		}
		const files = await getSourceEntrypointsFileState(this.node.pkg.directory, this.command);
		return JSON.stringify({ dependencies, files });
	}
}
