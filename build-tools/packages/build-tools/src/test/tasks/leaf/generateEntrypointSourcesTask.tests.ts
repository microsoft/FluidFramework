/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { PackageJson } from "../../../common/npmPackage.js";
import { getEntrypointSourcesFileState } from "../../../fluidBuild/tasks/leaf/generateEntrypointSourcesTask.js";

describe("GenerateEntrypointSourcesTask", () => {
	let directory: string;
	let outDir: string;
	let baseConfig: string;
	let output: string;
	let packageJson: PackageJson;
	const initialConfig =
		'{"compilerOptions":{"rootDir":"src","outDir":"lib","noLib":true,"types":[]}}';
	const command = "flub generate entrypointSources";

	beforeEach(async () => {
		// Setup: create source, inherited configuration, and generated output fixtures.
		directory = await mkdtemp(path.join(process.cwd(), ".entrypoint-sources-task-"));
		outDir = path.join(directory, "src/entrypoints");
		await mkdir(outDir, { recursive: true });
		baseConfig = path.join(directory, "base.json");
		await writeFile(baseConfig, initialConfig);
		await writeFile(path.join(directory, "tsconfig.json"), '{"extends":"./base.json"}');
		await writeFile(path.join(directory, "src/index.ts"), "export const value = 1;");
		output = path.join(outDir, "public.ts");
		await writeFile(output, 'export { value } from "../index.js";');
		packageJson = {
			name: "test-entrypoint-sources",
			version: "1.0.0",
			scripts: {},
			exports: {
				".": "./lib/entrypoints/public.js",
				"./beta": "./lib/entrypoints/nested/beta.js",
				"./internal": "./lib/index.js",
			},
		};
		await writeFile(path.join(directory, "package.json"), JSON.stringify(packageJson));
	});

	afterEach(async () => {
		// Cleanup: remove all temporary fixtures, including when an assertion fails.
		await rm(directory, { recursive: true, force: true });
	});

	it("tracks only exports, effective compiler options, and exact outputs, including missing entrypoints", async () => {
		// Act: capture state before all generated entrypoints exist.
		const state = await getEntrypointSourcesFileState(directory, command);

		// Verify: unrelated compiler inputs and output-directory files are not tracked.
		assert.deepEqual(
			state.map(([file]) => file),
			[
				"package.json:exports",
				"verbatimModuleSyntax",
				...[output, path.join(outDir, "nested/beta.ts")].sort(),
			],
		);
		assert.deepEqual(
			state.find(([file]) => file === path.join(outDir, "nested/beta.ts")),
			[path.join(outDir, "nested/beta.ts"), undefined],
		);

		// Act: change a real input, which the prerequisite compiler tracks separately.
		const main = path.join(directory, "src/index.ts");
		await writeFile(main, "export const value = 2;");
		// Verify: this helper does not duplicate compiler input tracking.
		assert.deepEqual(await getEntrypointSourcesFileState(directory, command), state);

		// Act: create, edit, and remove unrelated files under the output directory.
		const unrelated = path.join(outDir, "manual.ts");
		for (const content of ["export {};", "export const unrelated = 1;"]) {
			await writeFile(unrelated, content);
			// Verify: unrelated generated-directory contents do not invalidate the state.
			assert.deepEqual(await getEntrypointSourcesFileState(directory, command), state);
		}
		await rm(unrelated);
		assert.deepEqual(await getEntrypointSourcesFileState(directory, command), state);
	});

	it("tracks export changes with unchanged output paths but ignores other package metadata", async () => {
		// Setup: capture the state before changing package metadata.
		const initial = await getEntrypointSourcesFileState(directory, command);
		assert.deepEqual(initial[0], [
			"package.json:exports",
			JSON.stringify(packageJson.exports),
		]);

		// Act: change metadata that does not affect entrypoint generation.
		packageJson.version = "2.0.0";
		await writeFile(path.join(directory, "package.json"), JSON.stringify(packageJson));
		// Verify: unrelated package metadata does not invalidate the state.
		assert.deepEqual(await getEntrypointSourcesFileState(directory, command), initial);

		// Act: change export conditions without changing the generated source paths.
		packageJson.exports = {
			".": { import: "./lib/entrypoints/public.js" },
			"./beta": "./lib/entrypoints/nested/beta.js",
			"./internal": "./lib/index.js",
		};
		await writeFile(path.join(directory, "package.json"), JSON.stringify(packageJson));
		const updated = await getEntrypointSourcesFileState(directory, command);
		// Verify: the exports block invalidates state even when all file hashes match.
		assert.notDeepEqual(updated, initial);
		assert.deepEqual(updated.slice(1), initial.slice(1));
		assert.deepEqual(updated[0], [
			"package.json:exports",
			JSON.stringify(packageJson.exports),
		]);
	});

	it("invalidates state for inherited configs, edited outputs, and deleted outputs", async () => {
		// Setup: capture the state before changing configuration or generated outputs.
		const initial = await getEntrypointSourcesFileState(directory, command);

		// Act: change the inherited output directory configuration.
		await writeFile(baseConfig, initialConfig.replace('"lib"', '"dist"'));
		// Verify: an inherited configuration change invalidates the initial state.
		assert.notDeepEqual(await getEntrypointSourcesFileState(directory, command), initial);

		// Act: change the effective compiler option without changing output paths.
		await writeFile(
			baseConfig,
			initialConfig.replace('"noLib":true', '"noLib":true,"verbatimModuleSyntax":true'),
		);
		// Verify: inherited verbatim module syntax invalidates the initial state.
		assert.notDeepEqual(await getEntrypointSourcesFileState(directory, command), initial);

		// Act: restore the configuration and edit the generated output.
		await writeFile(baseConfig, initialConfig);
		await writeFile(output, "export {};");
		// Verify: an output edit invalidates the initial state.
		assert.notDeepEqual(await getEntrypointSourcesFileState(directory, command), initial);

		// Act: delete the generated output.
		await rm(output);
		const missing = await getEntrypointSourcesFileState(directory, command);
		// Verify: missing outputs stay listed and invalidate the initial state.
		assert.notDeepEqual(missing, initial);
		assert.deepEqual(
			missing.find(([file]) => file === output),
			[output, undefined],
		);

		// Act: regenerate the original output.
		await writeFile(output, 'export { value } from "../index.js";');
		// Verify: regeneration restores the original state.
		assert.deepEqual(await getEntrypointSourcesFileState(directory, command), initial);
	});

	it("updates tracked output paths when package exports change", async () => {
		// Act: redirect the public export to a different entrypoint source.
		packageJson.exports = { ".": "./lib/entrypoints/alpha.js" };
		await writeFile(path.join(directory, "package.json"), JSON.stringify(packageJson));
		const state = await getEntrypointSourcesFileState(directory, command);

		// Verify: the old file still exists but is no longer an output of the task.
		assert.deepEqual(
			state.map(([file]) => file),
			["package.json:exports", "verbatimModuleSyntax", path.join(outDir, "alpha.ts")],
		);
	});
});
