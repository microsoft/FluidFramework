/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "mocha";

import { handlers } from "../../../library/repoPolicyCheck/npmPackages.js";

describe("npm-package-json-scripts-args", () => {
	const handler = handlers.find(({ name }) => name === "npm-package-json-scripts-args");
	assert(handler !== undefined);

	let testDir: string;
	let packageJsonPath: string;

	beforeEach(async () => {
		testDir = await mkdtemp(path.join(tmpdir(), "npm-package-json-scripts-args-test-"));
		packageJsonPath = path.join(testDir, "package.json");
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	it("reports the current and preferred script lines and the auto-fix command", async () => {
		// Setup
		await writeFile(
			packageJsonPath,
			JSON.stringify({
				scripts: {
					semicolon: "echo hello;",
					"single-quotes": "echo 'hello world'",
				},
			}),
		);

		// Act
		const result = await handler.handler(packageJsonPath, testDir);

		// Verify
		assert.equal(
			result,
			`${packageJsonPath} uses non-preferred argument quoting or escaping in the following scripts:
\tsemicolon:
\t\tCurrent:   echo hello;
\t\tPreferred: echo "hello;"
\tsingle-quotes:
\t\tCurrent:   echo 'hello world'
\t\tPreferred: echo "hello world"
Run \`pnpm flub check policy --fix --handler npm-package-json-scripts-args\` to fix these scripts automatically.`,
		);
	});
});

describe("npm-package-exports-apis-linted", () => {
	const handler = handlers.find(({ name }) => name === "npm-package-exports-apis-linted");
	assert(handler !== undefined);

	let testDir: string;
	let packageJsonPath: string;

	beforeEach(async () => {
		// Setup shared API-lint coverage for the package's main declaration bundle.
		testDir = await mkdtemp(path.join(tmpdir(), "npm-package-exports-apis-linted-test-"));
		packageJsonPath = path.join(testDir, "package.json");
		await mkdir(path.join(testDir, "api-extractor"));
		await writeFile(
			path.join(testDir, "api-extractor/api-extractor-lint-bundle.json"),
			JSON.stringify({ mainEntryPointFilePath: "<projectFolder>/lib/index.d.ts" }),
		);
	});

	afterEach(async () => {
		// Cleanup package and API-extractor configuration fixtures.
		await rm(testDir, { recursive: true, force: true });
	});

	for (const nested of [false, true]) {
		it(`ignores targets covered by ${nested ? "nested" : "top-level"} types conditions`, async () => {
			// Setup explicit types coverage with additional runtime and custom targets.
			const publicExport = {
				types: "./lib/entrypoints/public.d.ts",
				default: "./lib/index.js",
			};
			await writeFile(
				packageJsonPath,
				JSON.stringify({
					name: "@fluidframework/test-package",
					exports: {
						".": {
							...(nested ? { import: publicExport } : publicExport),
							"internal-entrypoint-generation": { types: "./dist/public.d.ts" },
						},
						"./beta": { default: "./lib/entrypoints/beta.js" },
						"./internal": { types: "./lib/index.d.ts", default: "./lib/index.js" },
					},
					scripts: {
						"check:exports": 'concurrently "npm:check:exports:*"',
						"check:exports:bundle-release-tags":
							"api-extractor run --config api-extractor/api-extractor-lint-bundle.json",
					},
					devDependencies: { concurrently: "*", "@microsoft/api-extractor": "*" },
				}),
			);

			// Act
			const result = await handler.handler(packageJsonPath, testDir);

			// Verify that only uncovered declaration targets require linting.
			assert.equal(
				result,
				`exports types files ./lib/entrypoints/public.d.ts, ${nested ? "./dist/public.d.ts, " : ""}./lib/entrypoints/beta.d.ts should be linted by check:exports:* script using api-extractor.`,
			);
		});
	}

	it("retains different and less-constrained conditions while ignoring covered types and runtime targets", async () => {
		// Setup overlapping conditional exports in package resolution order.
		await writeFile(
			packageJsonPath,
			JSON.stringify({
				name: "@fluidframework/test-package",
				exports: {
					".": {
						import: {
							node: {
								default: "./lib/node.js",
								browser: { types: "./lib/ignored-node.d.ts" },
							},
							types: "./lib/esm.d.ts",
							default: "./lib/ignored-esm.js",
						},
						require: {
							types: "./lib/cjs.d.cts",
							browser: { default: "./lib/ignored-cjs.cjs" },
						},
						browser: { default: "./lib/browser.js" },
						default: "./lib/fallback.js",
						custom: { types: "./lib/ignored-custom.d.ts" },
					},
					"./beta": { import: { node: { default: "./lib/beta.js" } } },
				},
				scripts: {
					"check:exports": 'concurrently "npm:check:exports:*"',
					"check:exports:bundle-release-tags":
						"api-extractor run --config api-extractor/api-extractor-lint-bundle.json",
				},
				devDependencies: { concurrently: "*", "@microsoft/api-extractor": "*" },
			}),
		);

		// Act
		const result = await handler.handler(packageJsonPath, testDir);

		// Verify that covered branches are for distinct and less-constrained branches.
		const targets = [
			"./lib/node.d.ts",
			"./lib/esm.d.ts",
			"./lib/cjs.d.cts",
			"./lib/browser.d.ts",
			"./lib/fallback.d.ts",
			"./lib/beta.d.ts",
		];
		assert.equal(
			result,
			`exports types files ${targets.join(", ")} should be linted by check:exports:* script using api-extractor.`,
		);
	});

	for (const [extension, declarationExtension] of [
		["js", "d.ts"],
		["mjs", "d.mts"],
		["cjs", "d.cts"],
	] as const) {
		for (const includeTypes of [false, true]) {
			it(`requires linting declarations inferred from .${extension} exports${includeTypes ? " without duplicating explicit types" : ""}`, async () => {
				// Setup a runtime export with optional explicit coverage of its declaration.
				await writeFile(
					packageJsonPath,
					JSON.stringify({
						name: "@fluidframework/test-package",
						exports: {
							".": { default: `./lib/entrypoints/public.${extension}` },
							"./beta": {
								browser: includeTypes
									? { types: `./lib/entrypoints/public.${declarationExtension}` }
									: {},
							},
						},
						scripts: {
							"check:exports": 'concurrently "npm:check:exports:*"',
							"check:exports:bundle-release-tags":
								"api-extractor run --config api-extractor/api-extractor-lint-bundle.json",
						},
						devDependencies: { concurrently: "*", "@microsoft/api-extractor": "*" },
					}),
				);

				// Act
				const result = await handler.handler(packageJsonPath, testDir);

				// Verify that the inferred declaration requires linting exactly once.
				assert.equal(
					result,
					`exports types files ./lib/entrypoints/public.${declarationExtension} should be linted by check:exports:* script using api-extractor.`,
				);
			});
		}
	}
});
