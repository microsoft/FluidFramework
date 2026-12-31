/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PackageJson } from "../../../common/npmPackage.js";
import { getGenerateEntrypointSourcesOutput } from "../../../common/packageEntrypoints.js";
import { sha256 } from "../../hash.js";
import { getInstalledPackageVersion } from "../taskUtils.js";
import { TscDependentTask } from "./tscTask.js";

/**
 * Captures package exports, generator configurations, and exact generated outputs.
 * Prerequisite compiler build info tracks source inputs through TscDependentTask.
 */
export async function getEntrypointSourcesFileState(
	packageDir: string,
	command: string,
): Promise<[string, string | undefined][]> {
	const packageJson = JSON.parse(
		await readFile(path.join(packageDir, "package.json"), "utf8"),
	) as PackageJson;
	// Derive expected outputs from package exports, including files not yet generated.
	// Other files under outDir are not task outputs and must not affect this state.
	const outputConfig = getGenerateEntrypointSourcesOutput(packageJson, command, packageDir);
	const outputs = new Set(outputConfig.paths);
	// Sort paths so filesystem enumeration order cannot change the serialized state.
	const files = await Promise.all(
		[...new Set([...outputs])]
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
	return [
		// package "export" is only property that affects entrypoint generation.
		["package.json:exports", JSON.stringify(packageJson.exports)],
		// from tsconfig only verbatimModuleSyntax can affect entrypoint generation.
		["verbatimModuleSyntax", String(outputConfig.verbatimModuleSyntax)],
		...files,
	];
}

export class GenerateEntrypointSourcesTask extends TscDependentTask {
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
		const files = await getEntrypointSourcesFileState(this.node.pkg.directory, this.command);
		return JSON.stringify({ dependencies, files });
	}
}
