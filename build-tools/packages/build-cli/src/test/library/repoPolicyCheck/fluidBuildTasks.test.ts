/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PackageJson } from "@fluidframework/build-tools";
import { assert } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import {
	handlers,
	shouldIgnoreBuildDependency,
} from "../../../library/repoPolicyCheck/fluidBuildTasks.js";

describe("fluid-build-tasks-entrypoint-sources", () => {
	const handler = handlers.find(({ name }) => name === "fluid-build-tasks-entrypoint-sources");
	if (handler === undefined) {
		throw new Error("Missing entrypoint sources policy handler");
	}
	const command = "flub generate entrypointSources";
	let directory: string;
	let packageJsonPath: string;

	beforeEach(async () => {
		// Setup a policy-enabled package with distinct main compiler configurations.
		directory = await mkdtemp(path.join(process.cwd(), ".entrypoint-policy-test-"));
		packageJsonPath = path.join(directory, "package.json");
		await mkdir(path.join(directory, "src"));
		await mkdir(path.join(directory, "config"));
		await writeFile(
			path.join(directory, "fluidBuild.config.cjs"),
			'module.exports = { version: 1, repoPackages: { test: "." } };\n',
		);
		await writeFile(path.join(directory, "tsconfig.json"), "{}");
		await writeFile(path.join(directory, "config/tsconfig.json"), "{}");
		await writeFile(path.join(directory, "src/index.ts"), "export {};");
		await writeFile(path.join(directory, "config/index.ts"), "export {};");
	});

	afterEach(async () => {
		// Cleanup package and compiler configuration fixtures.
		await rm(directory, { recursive: true, force: true });
	});

	for (const { description, scripts, tasks, valid } of [
		{
			description: "accepts a matching compiler immediately before generation",
			scripts: { generate: `tsc && ${command}` },
			tasks: {},
			valid: true,
		},
		{
			description: "accepts a matching named compiler prerequisite",
			scripts: { compile: "tsc", generate: command },
			tasks: { generate: ["compile"] },
			valid: true,
		},
		{
			description: "accepts a compiler exposed by a concurrent prerequisite",
			scripts: {
				"compile": 'concurrently "npm:compile:main"',
				"compile:main": "tsc",
				"generate": command,
			},
			tasks: { generate: ["compile"] },
			valid: true,
		},
		{
			description: "accepts compiler leaves through nested concurrent wildcard groups",
			scripts: {
				"compile": 'concurrently "npm:stage:*"',
				"stage:main": 'concurrently "npm:compile:main"',
				"compile:main": "tsc && echo ready",
				"generate": command,
			},
			tasks: { generate: ["compile"] },
			valid: true,
		},
		{
			description: "accepts a direct concurrent compiler immediately before generation",
			scripts: { generate: `concurrently tsc && ${command}` },
			tasks: {},
			valid: true,
		},
		{
			description: "rejects prerequisite-only compilers through concurrent scripts",
			scripts: {
				"compile": "tsc",
				"prepare": "echo ready",
				"generate": `concurrently "npm:prepare" && ${command}`,
			},
			tasks: { prepare: ["compile"] },
			valid: false,
		},
		{
			description: "rejects a concurrent compiler separated by another command",
			scripts: { generate: `concurrently tsc && echo ready && ${command}` },
			tasks: {},
			valid: false,
		},
		{
			description: "terminates cyclic concurrent groups without a compiler prerequisite",
			scripts: {
				first: 'concurrently "npm:second"',
				second: 'concurrently "npm:first"',
				generate: `npm run first && ${command}`,
			},
			tasks: {},
			valid: false,
		},
		{
			description: "accepts a transitive compiler prerequisite",
			scripts: { compile: "tsc", prepare: "echo ready", generate: command },
			tasks: { generate: ["prepare"], prepare: ["compile"] },
			valid: true,
		},
		{
			description: "accepts a compiler invoked through an earlier script alias",
			scripts: { compile: "tsc", generate: `npm run compile && ${command}` },
			tasks: {},
			valid: true,
		},
		{
			description: "rejects a compiler present only as an earlier alias prerequisite",
			scripts: {
				compile: "tsc",
				prepare: "echo ready",
				generate: `npm run prepare && ${command}`,
			},
			tasks: { prepare: ["compile"] },
			valid: false,
		},
		{
			description: "rejects a compiler separated from generation by another command",
			scripts: { generate: `tsc && echo ready && ${command}` },
			tasks: {},
			valid: false,
		},
		{
			description: "rejects a compiler alias separated from generation by another command",
			scripts: { compile: "tsc", generate: `npm run compile && echo ready && ${command}` },
			tasks: {},
			valid: false,
		},
		{
			description: "accepts a declared compiler dependency despite a sequential gap",
			scripts: { compile: "tsc", generate: `echo ready && ${command}` },
			tasks: { generate: ["compile"] },
			valid: true,
		},
		{
			description: "accepts compiler leaves within an immediately preceding grouped alias",
			scripts: {
				compile: "tsc && echo ready",
				generate: `npm run compile && ${command}`,
			},
			tasks: {},
			valid: true,
		},
		{
			description: "rejects prerequisite-only compilers through nested aliases",
			scripts: {
				compile: "tsc",
				prepare: "echo ready",
				alias: "npm run prepare",
				generate: `npm run alias && ${command}`,
			},
			tasks: { prepare: ["compile"] },
			valid: false,
		},
		{
			description: "normalizes an explicit main config and compiler project directory",
			scripts: {
				generate: `tsc -p config && ${command} --tsconfigMain="config/../config/tsconfig.json" --mainEntrypoint config/index.ts`,
			},
			tasks: {},
			valid: true,
		},
		{
			description: "finds the default main config from the main entrypoint directory",
			scripts: {
				generate: `tsc -p config && ${command} --mainEntrypoint config/index.ts`,
			},
			tasks: {},
			valid: true,
		},
		{
			description: "rejects a main config not used by the prerequisite compiler",
			scripts: {
				compile: "tsc",
				generate: `${command} --tsconfigMain config/tsconfig.json`,
			},
			tasks: { generate: ["compile"] },
			valid: false,
		},
		{
			description: "rejects a matching compiler without a dependency edge",
			scripts: { compile: "tsc", generate: command },
			tasks: {},
			valid: false,
		},
		{
			description: "rejects a compiler that runs after generation",
			scripts: { generate: `${command} && tsc` },
			tasks: {},
			valid: false,
		},
		{
			description: "rejects generation without a compiler",
			scripts: { generate: command },
			tasks: {},
			valid: false,
		},
		{
			description: "terminates cyclic aliases without inventing a compiler prerequisite",
			scripts: {
				first: "npm run second",
				second: "npm run first",
				generate: `npm run first && ${command}`,
			},
			tasks: {},
			valid: false,
		},
	]) {
		it(description, async () => {
			// Setup explicit task dependencies independently of script declaration order.
			const json: PackageJson = {
				name: "test-entrypoint-policy",
				version: "1.0.0",
				scripts,
				fluidBuild: { tasks },
			};
			await writeFile(packageJsonPath, JSON.stringify(json));

			// Act
			const result = await handler.handler(packageJsonPath, directory);

			// Verify that config matching also requires the compiler to precede generation.
			if (valid) {
				assert.isUndefined(result);
			} else {
				assert.match(result ?? "", /must depend on a same-package TypeScript compiler/);
			}
		});
	}

	for (const { description, config, compiler = "tsc", importMain, valid, error } of [
		{
			description: "accepts the main entrypoint through inherited include patterns",
			config: { extends: "./config/coverage.json" },
			importMain: false,
			valid: true,
		},
		{
			description: "rejects a main entrypoint excluded from the compiler project",
			config: {
				include: ["src/**/*.ts", "config/index.ts"],
				exclude: ["src/index.ts"],
			},
			importMain: false,
			valid: false,
		},
		{
			description: "rejects a main entrypoint omitted from an explicit files list",
			config: { files: ["config/index.ts"] },
			importMain: false,
			valid: false,
		},
		{
			description: "accepts an excluded main entrypoint reached through an import",
			config: { files: ["config/index.ts"], exclude: ["src/index.ts"] },
			importMain: true,
			valid: true,
		},
		{
			description: "rejects explicit compiler inputs that omit the main entrypoint",
			config: { files: ["src/index.ts"] },
			compiler: "tsc config/index.ts --incremental --tsBuildInfoFile compiler.tsbuildinfo",
			importMain: false,
			valid: false,
		},
		{
			description: "accepts an explicit main input omitted from the ignored config",
			config: { files: ["config/index.ts"] },
			compiler: "tsc src/index.ts",
			importMain: false,
			valid: true,
		},
		{
			description: "rejects explicit inputs that ignore main config resolution options",
			config: { files: ["config/index.ts"], compilerOptions: { noResolve: true } },
			compiler: "tsc config/index.ts --moduleResolution node10",
			importMain: true,
			valid: false,
			error: "module resolution options",
		},
		{
			description: "respects command-line noResolve when checking explicit inputs",
			config: { files: ["src/index.ts"] },
			compiler: "tsc config/index.ts --noResolve",
			importMain: true,
			valid: false,
		},
	]) {
		it(description, async () => {
			// Setup a matching prerequisite compiler with selective source coverage.
			await writeFile(
				packageJsonPath,
				JSON.stringify({
					name: "test-entrypoint-policy",
					version: "1.0.0",
					scripts: { generate: `${compiler} && ${command}` },
				}),
			);
			await writeFile(
				path.join(directory, "config/coverage.json"),
				JSON.stringify({ include: ["../src/**/*.ts"] }),
			);
			await writeFile(path.join(directory, "tsconfig.json"), JSON.stringify(config));
			if (importMain) {
				await writeFile(
					path.join(directory, "config/index.ts"),
					'export * from "../src/index.js";',
				);
			}

			// Act
			const result = await handler.handler(packageJsonPath, directory);

			// Verify actual compiler coverage rather than config-path equality alone.
			if (valid) {
				assert.isUndefined(result);
			} else if (error !== undefined) {
				assert.include(result ?? "", error);
			} else {
				assert.include(result ?? "", "does not include --mainEntrypoint '");
				assert.include(result ?? "", "src/index.ts");
			}
		});
	}

	for (const { description, compilerOptions, compiler, mismatchedOption } of [
		{
			description: "rejects module suffix overrides that change the generator's inputs",
			compilerOptions: {},
			compiler: "tsc --moduleSuffixes .native",
			mismatchedOption: "moduleSuffixes",
		},
		{
			description: "accepts matching inherited module suffix overrides",
			compilerOptions: { moduleSuffixes: [".native"] },
			compiler: "tsc --moduleSuffixes .native",
		},
		{
			description: "rejects different package export conditions",
			compilerOptions: {
				module: "ESNext",
				moduleResolution: "Bundler",
				customConditions: ["native"],
			},
			compiler: "tsc --customConditions web",
			mismatchedOption: "customConditions",
		},
		{
			description: "accepts matching inherited resolution paths after normalization",
			compilerOptions: { baseUrl: "..", typeRoots: ["../src"] },
			compiler: "tsc --baseUrl ./config/.. --typeRoots ./config/../src",
		},
		{
			description: "rejects a different module resolution base path",
			compilerOptions: { baseUrl: ".." },
			compiler: "tsc --baseUrl src",
			mismatchedOption: "baseUrl",
		},
		{
			description: "accepts emit-only overrides without changing resolution settings",
			compilerOptions: { moduleSuffixes: [".native"] },
			compiler: "tsc --declaration --emitDeclarationOnly --pretty false",
		},
		{
			description: "rejects explicit inputs that drop inherited resolution settings",
			compilerOptions: { moduleSuffixes: [".native"] },
			compiler: "tsc src/index.ts",
			mismatchedOption: "moduleSuffixes",
		},
	]) {
		it(description, async () => {
			await writeFile(
				packageJsonPath,
				JSON.stringify({
					name: "test-entrypoint-policy",
					version: "1.0.0",
					scripts: { generate: `${compiler} && ${command}` },
				}),
			);
			await writeFile(
				path.join(directory, "config/resolution.json"),
				JSON.stringify({ compilerOptions }),
			);
			await writeFile(
				path.join(directory, "tsconfig.json"),
				JSON.stringify({
					extends: "./config/resolution.json",
					files: ["src/index.ts"],
				}),
			);
			await writeFile(
				path.join(directory, "src/index.ts"),
				'export { Value } from "./value.js";',
			);
			await writeFile(
				path.join(directory, "src/value.ts"),
				"/** @public */\nexport interface Value {}",
			);
			await writeFile(
				path.join(directory, "src/value.native.ts"),
				"/** @beta */\nexport interface Value {}",
			);

			const result = await handler.handler(packageJsonPath, directory);
			if (mismatchedOption === undefined) {
				assert.isUndefined(result);
			} else {
				assert.include(result ?? "", "module resolution options");
				assert.include(result ?? "", mismatchedOption);
				assert.include(result ?? "", compiler);
			}
		});
	}

	it("accepts a matching compiler even when another prerequisite changes resolution", async () => {
		await writeFile(
			packageJsonPath,
			JSON.stringify({
				name: "test-entrypoint-policy",
				version: "1.0.0",
				scripts: {
					"compile:native": "tsc --moduleSuffixes .native",
					"compile": "tsc",
					"generate": command,
				},
				fluidBuild: { tasks: { generate: ["compile:native", "compile"] } },
			}),
		);
		assert.isUndefined(await handler.handler(packageJsonPath, directory));
	});

	for (const compiler of ["tsc -b config", "fluid-tsc module --build"]) {
		it(`rejects unsupported build-mode prerequisites: ${compiler}`, async () => {
			await writeFile(
				packageJsonPath,
				JSON.stringify({
					name: "test-entrypoint-policy",
					version: "1.0.0",
					scripts: { generate: `${compiler} && ${command}` },
				}),
			);
			const result = await handler.handler(packageJsonPath, directory);
			assert.match(result ?? "", /TypeScript build mode.*not supported.*--project/);
		});
	}

	it("reports unsupported build mode alongside other policy failures", async () => {
		await writeFile(
			packageJsonPath,
			JSON.stringify({
				name: "test-entrypoint-policy",
				version: "1.0.0",
				scripts: {
					buildMode: `tsc --build && ${command}`,
					missingCompiler: command,
				},
			}),
		);
		const result = await handler.handler(packageJsonPath, directory);
		assert.match(result ?? "", /TypeScript build mode.*not supported for script 'buildMode'/);
		assert.include(result ?? "", "'missingCompiler' entrypoint sources task must depend");
		assert.notInclude(result ?? "", "'buildMode' entrypoint sources task must depend");
	});
});

describe("shouldIgnoreBuildDependency", () => {
	// Two packages in groupA, one in groupB
	const packageMap = new Map([
		["pkg-a", { group: "groupA", version: "1.0.0" }],
		["pkg-b", { group: "groupA", version: "2.0.0" }],
		["pkg-c", { group: "groupB", version: "3.0.0" }],
	]);
	const curGroup = "groupA";

	it("does not ignore workspace: deps", () => {
		assert.isFalse(
			shouldIgnoreBuildDependency(
				{ name: "pkg-a", version: "workspace:~" },
				packageMap,
				curGroup,
			),
		);
	});

	it("ignores catalog: deps in the same group", () => {
		// catalog: is used for external/cross-workspace version pins; same-group packages
		// always use workspace:. Without this guard, semver.satisfies("2.0.0", "catalog:default")
		// would throw "Invalid comparator: catalog:default".
		assert.isTrue(
			shouldIgnoreBuildDependency(
				{ name: "pkg-b", version: "catalog:default" },
				packageMap,
				curGroup,
			),
		);
	});

	it("ignores catalog: (bare) deps in the same group", () => {
		assert.isTrue(
			shouldIgnoreBuildDependency(
				{ name: "pkg-a", version: "catalog:" },
				packageMap,
				curGroup,
			),
		);
	});

	it("ignores unknown packages", () => {
		assert.isTrue(
			shouldIgnoreBuildDependency(
				{ name: "external-pkg", version: "^1.0.0" },
				packageMap,
				curGroup,
			),
		);
	});

	it("ignores semver deps in a different group", () => {
		assert.isTrue(
			shouldIgnoreBuildDependency({ name: "pkg-c", version: "^3.0.0" }, packageMap, curGroup),
		);
	});

	it("ignores catalog: deps in a different group", () => {
		// Cross-group deps are excluded from build ordering even when referenced via catalog:.
		assert.isTrue(
			shouldIgnoreBuildDependency(
				{ name: "pkg-c", version: "catalog:default" },
				packageMap,
				curGroup,
			),
		);
	});

	it("does not ignore satisfied semver deps in the same group", () => {
		// pkg-a version "1.0.0" satisfies "^1.0.0" → !satisfied = false → include
		assert.isFalse(
			shouldIgnoreBuildDependency({ name: "pkg-a", version: "^1.0.0" }, packageMap, curGroup),
		);
	});

	it("ignores unsatisfied semver deps in the same group", () => {
		// pkg-a version "1.0.0" does not satisfy "^2.0.0" → !satisfied = true → ignore
		assert.isTrue(
			shouldIgnoreBuildDependency({ name: "pkg-a", version: "^2.0.0" }, packageMap, curGroup),
		);
	});
});
