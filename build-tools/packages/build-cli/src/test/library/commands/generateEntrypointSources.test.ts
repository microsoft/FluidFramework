/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PackageJson } from "@fluidframework/build-tools";
import {
	getGenerateEntrypointSourcesOutput,
	getOutputConfiguration,
	Package,
} from "@fluidframework/build-tools";
import execa from "execa";
import { afterEach, beforeEach, describe, it } from "mocha";
import { Project } from "ts-morph";
import { generateEntrypointSources } from "../../../library/commands/generateEntrypointSources.js";
import { FluidBuildDatabase } from "../../../library/repoPolicyCheck/fluidBuildDatabase.js";
import type { CommandLogger } from "../../../logging.js";

const logger: CommandLogger = {
	log: () => {},
	logHr: () => {},
	logIndent: () => {},
	info: () => {},
	verbose: () => {},
	warning: () => {},
	errorLog: () => {},
};

describe("generate entrypoint sources", () => {
	let directory: string;
	let packageJson: PackageJson;
	beforeEach(async () => {
		// Setup shared package exports and inherited compiler configuration.
		directory = await mkdtemp(path.join(process.cwd(), ".entrypoint-sources-test-"));
		await mkdir(path.join(directory, "config"));
		await mkdir(path.join(directory, "source"));
		await writeFile(
			path.join(directory, "config/base.json"),
			`{
				// Paths are relative to the config that declares them.
				"compilerOptions": {
					"rootDir": "../source",
					"outDir": "../output",
					"declarationDir": "../declarations",
					"declaration": true,
				}
			}`,
		);
		await writeFile(
			path.join(directory, "tsconfig.json"),
			JSON.stringify({ extends: "./config/base.json", include: ["source/**/*.ts"] }),
		);
		packageJson = {
			name: "test-entrypoint-sources",
			version: "1.0.0",
			type: "module",
			scripts: {},
			exports: {
				".": {
					browser: {
						types: "./declarations/entrypoints/browser/public.d.ts",
						default: "./output/entrypoints/browser/public.js",
					},
					node: {
						types: "./declarations/entrypoints/public.d.ts",
						default: "./output/entrypoints/public.js",
					},
				},
				"./beta": { default: "./output/entrypoints/beta.js" },
				"./alpha": { types: "./declarations/entrypoints/alpha.d.ts" },
				"./internal": { default: "./output/index.js" },
				"./package.json": "./package.json",
			},
		};
		await writeFile(path.join(directory, "package.json"), JSON.stringify(packageJson));
	});
	afterEach(async () => {
		// Cleanup generated sources and configuration fixtures.
		await rm(directory, { recursive: true, force: true });
	});

	describe("@fluidframework/build-tools:getOutputConfiguration", () => {
		it("maps all custom conditions using inherited directories without requiring existing output", () => {
			// Act
			const outputs = getOutputConfiguration(
				packageJson,
				{ outDir: "source/entrypoints" },
				directory,
			);
			// Verify that every matching condition maps to an entrypoint source.
			assert.deepEqual(
				outputs,
				new Set([
					path.join(directory, "source/entrypoints/browser/public.ts"),
					path.join(directory, "source/entrypoints/public.ts"),
					path.join(directory, "source/entrypoints/beta.ts"),
					path.join(directory, "source/entrypoints/alpha.ts"),
				]),
			);
		});

		it("uses an explicit tsconfig and declaration-only output, including .mts and .cts", async () => {
			// Setup
			await writeFile(
				path.join(directory, "config/entrypoints.json"),
				JSON.stringify({
					extends: "./base.json",
					compilerOptions: { emitDeclarationOnly: true },
					include: ["../source/**/*.ts"],
				}),
			);
			packageJson.exports = {
				".": { types: "./declarations/entrypoints/public.d.mts" },
				"./legacy": { types: "./declarations/entrypoints/legacy.d.cts" },
				"./beta": { default: "./output/entrypoints/beta.js" },
			};
			// Act and verify that only enabled declaration outputs map to sources.
			assert.deepEqual(
				getGenerateEntrypointSourcesOutput(
					packageJson,
					`flub generate entrypointSources --outDir="source/entrypoints" --tsconfig config/entrypoints.json`,
					directory,
				),
				[
					path.join(directory, "source/entrypoints/public.mts"),
					path.join(directory, "source/entrypoints/legacy.cts"),
				],
			);
		});

		it("ignores exports outside the selected source directory", () => {
			// Setup exports outside the selected directory.
			packageJson.exports = {
				".": "./output/index.js",
				"./beta": "./output/entrypoints-other/beta.js",
				"./alpha": null,
			};
			// Act and verify that unrelated exports produce no entrypoint sources.
			assert.equal(
				getOutputConfiguration(packageJson, { outDir: "source/entrypoints" }, directory).size,
				0,
			);
		});

		it("deduplicates shared entrypoint source files", () => {
			// Setup multiple exports targeting the same generated source.
			packageJson.exports = {
				".": "./output/entrypoints/shared.js",
				"./beta": "./output/entrypoints/shared.js",
			};
			// Act and verify that the shared source appears only once.
			assert.deepEqual(
				getOutputConfiguration(packageJson, { outDir: "source/entrypoints" }, directory),
				new Set([path.join(directory, "source/entrypoints/shared.ts")]),
			);
		});

		it("ignores declaration targets when the TypeScript config does not emit declarations", async () => {
			// Setup
			await writeFile(
				path.join(directory, "tsconfig.json"),
				JSON.stringify({
					extends: "./config/base.json",
					compilerOptions: { declaration: false },
					include: ["source/**/*.ts"],
				}),
			);
			packageJson.exports = {
				".": { types: "./declarations/entrypoints/public.d.ts" },
				"./beta": { default: "./output/entrypoints/beta.js" },
			};
			// Act and verify that only runtime output contributes a source.
			assert.deepEqual(
				getOutputConfiguration(packageJson, { outDir: "source/entrypoints" }, directory),
				new Set([path.join(directory, "source/entrypoints/beta.ts")]),
			);
		});

		it("infers source paths independently of existing compiler inputs when using single tsc config+build", async () => {
			// Setup
			await writeFile(
				path.join(directory, "tsconfig.json"),
				JSON.stringify({
					extends: "./config/base.json",
					compilerOptions: { jsx: "react" },
					include: ["source/**/*"],
				}),
			);
			const options = { outDir: "source/entrypoints" };
			const before = getOutputConfiguration(packageJson, options, directory);

			// Act: add compiler inputs after discovering the expected sources.
			await mkdir(path.join(directory, "source/entrypoints"));
			await writeFile(path.join(directory, "source/entrypoints/public.tsx"), "export {};");
			await writeFile(path.join(directory, "source/entrypoints/beta.ts"), "export {};");
			// Verify that existing files do not affect source discovery.
			assert.deepEqual(getOutputConfiguration(packageJson, options, directory), before);
		});

		it("rejects bundled output without an individual source mapping", async () => {
			// Setup
			await writeFile(
				path.join(directory, "tsconfig.json"),
				JSON.stringify({
					extends: "./config/base.json",
					compilerOptions: { outFile: "./output/entrypoints/public.js", module: "amd" },
					include: ["source/**/*.ts"],
				}),
			);

			// Act and verify that bundled output is rejected with an actionable error.
			assert.throws(
				() => getOutputConfiguration(packageJson, { outDir: "source/entrypoints" }, directory),
				/must not specify outFile: bundled output cannot be mapped to individual entrypoint sources/,
			);
		});
	});

	describe("task and build database integration", () => {
		it("records source generation as a build predecessor independently of the working directory", async () => {
			// Setup
			packageJson.scripts = {
				"generate:entrypoints": "flub generate entrypointSources --outDir source/entrypoints",
			};
			const packageFile = path.join(directory, "package.json");
			await writeFile(packageFile, JSON.stringify(packageJson));
			const pkg = new Package(packageFile, "test");
			const database = new FluidBuildDatabase();

			// Act
			const predecessors = database.getPredecessorTasks(new Map([[pkg.name, pkg]]), pkg.name, [
				path.join(directory, "source/entrypoints/beta.ts"),
			]);
			// Verify that the generated source is associated with its package script.
			assert.deepEqual(
				[...predecessors].map((predecessor) => predecessor.script),
				["generate:entrypoints"],
			);
		});
	});

	describe("generateEntrypointSources", () => {
		it("runs the CLI using inherited source-resolution options", async () => {
			// Setup a re-export that requires the inherited path mapping.
			await writeFile(
				path.join(directory, "config/base.json"),
				JSON.stringify({
					compilerOptions: {
						rootDir: "../source",
						outDir: "../output",
						baseUrl: "../source",
						paths: { "test-value": ["value.ts"] },
						module: "Node16",
					},
				}),
			);
			await writeFile(
				path.join(directory, "source/value.ts"),
				"/** @public */\nexport const publicValue = 1;",
			);
			await writeFile(
				path.join(directory, "source/index.ts"),
				'export { publicValue } from "test-value";',
			);

			// Act
			await execa(
				process.execPath,
				[
					fileURLToPath(new URL("../../../../bin/run.js", import.meta.url)),
					"generate",
					"entrypointSources",
					"--mainEntrypoint",
					"source/index.ts",
					"--outDir",
					"source/entrypoints",
					"--tsconfig",
					"tsconfig.json",
				],
				{ cwd: directory },
			);

			// Verify that the CLI resolves and formats the exported API.
			const source = await readFile(
				path.join(directory, "source/entrypoints/public.ts"),
				"utf8",
			);
			assert.match(source, /publicValue/);
			assert.match(source, /\tpublicValue,\n\t\/\/ #endregion/);
			assert.match(source, / \*\/\n+export {/);
		});

		it("generates nested sources with cumulative API levels and relative imports", async () => {
			// Setup exports spanning the supported API tag sets.
			const main = path.join(directory, "source/index.ts");
			await writeFile(
				main,
				`/** Package documentation. @packageDocumentation */
/** @public */
export const publicValue = 1;
/** @public */
export interface PublicType { value: number; }
/** @beta */
export const betaValue = 2;
/** @alpha */
export const alphaValue = 3;
/** @beta @legacy */
export const legacyValue = 4;
/** @internal */
export const internalValue = 5;
`,
			);
			const outputs = getOutputConfiguration(
				packageJson,
				{ outDir: "source/entrypoints" },
				directory,
			);
			for (const name of [
				"legacy",
				"legacy.public",
				"legacy.beta",
				"legacy.alpha",
				"internal",
			]) {
				outputs.add(path.join(directory, `source/entrypoints/${name}.ts`));
			}

			// Act
			await generateEntrypointSources(
				main,
				outputs,
				"flub generate entrypointSources",
				logger,
			);

			// Verify API selection, cumulative ordering, documentation, and relative imports.
			const publicSource = await readFile(
				path.join(directory, "source/entrypoints/browser/public.ts"),
				"utf8",
			);
			assert.match(publicSource, /Package documentation/);
			assert.match(publicSource, /@packageDocumentation \*\/\n\nexport {/);
			assert.match(publicSource, /from "..\/..\/index.js"/);
			assert.match(publicSource, /publicValue/);
			assert.match(publicSource, /type PublicType/);
			assert.match(
				publicSource,
				/export {\n\t\/\/ #region @public APIs\n\ttype PublicType,\n\tpublicValue,\n\t\/\/ #endregion\n} from "..\/..\/index.js";\n$/,
			);
			assert.doesNotMatch(publicSource, /betaValue|alphaValue|legacyValue|internalValue/);
			const alphaSource = await readFile(
				path.join(directory, "source/entrypoints/alpha.ts"),
				"utf8",
			);
			assert.match(alphaSource, /publicValue/);
			assert.match(alphaSource, /betaValue/);
			assert.match(alphaSource, /alphaValue/);
			assert.doesNotMatch(alphaSource, /legacyValue|internalValue/);
			const legacySource = await readFile(
				path.join(directory, "source/entrypoints/legacy.ts"),
				"utf8",
			);
			assert.match(legacySource, /publicValue/);
			assert.match(legacySource, /betaValue/);
			assert.match(legacySource, /legacyValue/);
			assert.doesNotMatch(legacySource, /alphaValue|internalValue/);
			const legacyPublicSource = await readFile(
				path.join(directory, "source/entrypoints/legacy.public.ts"),
				"utf8",
			);
			assert.match(legacyPublicSource, /publicValue/);
			assert.doesNotMatch(
				legacyPublicSource,
				/betaValue|alphaValue|legacyValue|internalValue/,
			);
			assert.equal(
				await readFile(path.join(directory, "source/entrypoints/legacy.beta.ts"), "utf8"),
				legacySource,
			);
			const legacyAlphaSource = await readFile(
				path.join(directory, "source/entrypoints/legacy.alpha.ts"),
				"utf8",
			);
			assert.match(legacyAlphaSource, /alphaValue/);
			assert.match(legacyAlphaSource, /legacyValue/);
			assert.doesNotMatch(legacyAlphaSource, /internalValue/);
			const internalSource = await readFile(
				path.join(directory, "source/entrypoints/internal.ts"),
				"utf8",
			);
			assert.ok(
				internalSource.endsWith(`// This file provides one module of indirection from index.ts to control
// TypeScript import spec generation in consumer packages' .d.ts output. Importantly,
// if alpha / beta / public entrypoints need to search to import spec and those
// reference index.js, then package exports should not also reference index.js,
// or that path will be chosen.

export * from "../index.js";
`),
			);
			assert.doesNotMatch(internalSource, /#region|export {/);
			for (const [source, levels] of [
				[alphaSource, ["@public", "@beta", "@alpha"]],
				[legacySource, ["@public", "@beta", "@legacy @beta"]],
			] as const) {
				assert.deepEqual(
					[...source.matchAll(/\/\/ #region (.+) APIs/g)].map((match) => match[1]),
					levels,
				);
				assert.equal((source.match(/\/\/ #endregion/g) ?? []).length, levels.length);
				assert.match(source, /,\n\t\/\/ #endregion\n\n\t\/\/ #region/);
				assert.doesNotMatch(source, /[\t ]+\n/);
				assert.ok(source.endsWith('\t// #endregion\n} from "../index.js";\n'));
				assert.match(source, /,\n\t\/\/ #endregion\n} from/);
			}
			// Setup compilation of the generated entrypoints.
			const project = new Project({
				tsConfigFilePath: path.join(directory, "tsconfig.json"),
				compilerOptions: {
					module: 100,
					verbatimModuleSyntax: true,
					skipLibCheck: true,
					types: [],
				},
			});
			// Verify that the generated sources compile without diagnostics.
			assert.deepEqual(
				project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
				[],
			);
		});

		for (const [sourceExtension, jsx, outputExtension] of [
			["tsx", "preserve", "jsx"],
			["tsx", "react", "js"],
			["ts", "preserve", "js"],
		] as const) {
			it(`targets emitted main modules for .${sourceExtension} sources with jsx: ${jsx}`, async () => {
				// Setup the main module and its JSX emit configuration.
				const main = path.join(directory, `source/index.${sourceExtension}`);
				const tsconfigPath = path.join(directory, "tsconfig.json");
				await writeFile(main, "/** @public */\nexport const publicValue = 1;\n");
				await writeFile(
					tsconfigPath,
					JSON.stringify({
						extends: "./config/base.json",
						compilerOptions: {
							jsx,
							module: "NodeNext",
							types: [],
							skipLibCheck: true,
						},
						include: ["source/**/*"],
					}),
				);
				const entrypoints = ["public", "nested/internal"];

				// Act
				await generateEntrypointSources(
					main,
					new Set(
						entrypoints.map((entrypoint) =>
							path.join(directory, `source/entrypoints/${entrypoint}.ts`),
						),
					),
					"test",
					logger,
					tsconfigPath,
				);

				// Verify that generated imports resolve to files actually emitted by TypeScript.
				const project = new Project({ tsConfigFilePath: tsconfigPath });
				assert.deepEqual(
					project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
					[],
				);
				const emittedFiles = new Set<string>(
					project
						.emitToMemory()
						.getFiles()
						.map((file) => file.filePath),
				);
				for (const entrypoint of entrypoints) {
					const sourceFile = project.getSourceFileOrThrow(
						path.join(directory, `source/entrypoints/${entrypoint}.ts`),
					);
					const [exportDeclaration] = sourceFile.getExportDeclarations();
					assert(exportDeclaration !== undefined);
					const moduleSpecifier = exportDeclaration.getModuleSpecifierValue();
					assert(moduleSpecifier !== undefined);
					const emittedEntrypoint = path.join(
						directory,
						`output/entrypoints/${entrypoint}.js`,
					);
					assert(emittedFiles.has(emittedEntrypoint));
					const target = path.resolve(path.dirname(emittedEntrypoint), moduleSpecifier);
					assert.equal(target, path.join(directory, `output/index.${outputExtension}`));
					assert(emittedFiles.has(target), `Missing emitted module: ${target}`);
				}
			});
		}

		const typeOnlyReexport = `export type * from "./types.js";
/** @public */
export namespace TypeOnlyNamespace { export interface Shape {} }`;
		const valueReexport = 'export * from "./values.js";';
		for (const [exportKind, mainSource] of [
			["type-only", `${typeOnlyReexport}\nexport type { default } from "./types.js";`],
			["value-only", `${valueReexport}\nexport { default } from "./values.js";`],
			[
				"mixed",
				`${typeOnlyReexport}\n${valueReexport}\nexport type { default } from "./types.js";`,
			],
		] as const) {
			for (const verbatimModuleSyntax of [false, true]) {
				const expectation =
					exportKind === "type-only"
						? "export type { ... } for public and export type * for internal"
						: exportKind === "value-only"
							? "named value exports for public and export * for internal"
							: verbatimModuleSyntax
								? "expanded named type/value exports for public and internal"
								: "named type/value exports for public and export * for internal";
				it(`emits ${expectation}, retaining legacy APIs internally, from ${exportKind} re-exports with verbatimModuleSyntax=${verbatimModuleSyntax}`, async () => {
					// Setup type-only, value, default, and legacy exports for this compiler mode.
					const main = path.join(directory, "source/index.ts");
					const tsconfigPath = path.join(directory, "tsconfig.json");
					await writeFile(
						path.join(directory, "source/types.ts"),
						"/** @public */\nexport class TypeOnlyClass {}\n/** @public */\nexport default class DefaultClass {}\n/** @legacy @beta */\nexport class LegacyTypeOnlyClass {}\n",
					);
					await writeFile(
						path.join(directory, "source/values.ts"),
						"/** @public */\nexport class ValueClass {}\n/** @public */\nexport default class DefaultClass {}\n/** @legacy @beta */\nexport class LegacyValueClass {}\n",
					);
					await writeFile(main, mainSource);
					await writeFile(
						tsconfigPath,
						JSON.stringify({
							extends: "./config/base.json",
							compilerOptions: {
								module: "NodeNext",
								verbatimModuleSyntax,
								types: [],
								skipLibCheck: true,
							},
							include: ["source/**/*.ts"],
						}),
					);
					const entrypoints = ["public", "internal"];

					// Act
					await generateEntrypointSources(
						main,
						new Set(
							entrypoints.map((entrypoint) =>
								path.join(directory, `source/entrypoints/${entrypoint}.ts`),
							),
						),
						"test",
						logger,
						tsconfigPath,
					);

					// Verify
					// Setup a consumer to check availability through internal entrypoints.
					const consumerExports =
						exportKind === "type-only"
							? "type TypeOnlyClass, type TypeOnlyNamespace, type LegacyTypeOnlyClass"
							: exportKind === "value-only"
								? "ValueClass, LegacyValueClass"
								: "type TypeOnlyClass, type TypeOnlyNamespace, type LegacyTypeOnlyClass, ValueClass, LegacyValueClass";
					await writeFile(
						path.join(directory, "source/consumer.ts"),
						`export { ${exportKind === "value-only" ? "" : "type "}default, ${consumerExports} } from "./entrypoints/internal.js";\n`,
					);

					const project = new Project({ tsConfigFilePath: tsconfigPath });
					const expectedNamedExports =
						exportKind === "type-only"
							? [
									["TypeOnlyClass", false],
									["TypeOnlyNamespace", false],
									["default", false],
								]
							: exportKind === "value-only"
								? [
										["ValueClass", false],
										["default", false],
									]
								: [
										["TypeOnlyClass", true],
										["TypeOnlyNamespace", true],
										["ValueClass", false],
										["default", true],
									];
					// Verify export syntax, including explicit default exports beside wildcards.
					for (const entrypoint of entrypoints) {
						const sourceFile = project.getSourceFileOrThrow(
							path.join(directory, `source/entrypoints/${entrypoint}.ts`),
						);
						const declarations = sourceFile.getExportDeclarations();
						const [declaration] = declarations;
						assert(declaration !== undefined);
						assert.equal(declaration.getModuleSpecifierValue(), "../index.js", entrypoint);
						assert.equal(declaration.isTypeOnly(), exportKind === "type-only", entrypoint);
						if (
							entrypoint === "internal" &&
							(exportKind !== "mixed" || verbatimModuleSyntax !== true)
						) {
							assert.equal(declarations.length, 2, entrypoint);
							assert.equal(
								declaration.getText(),
								`export ${exportKind === "type-only" ? "type " : ""}* from "../index.js";`,
								entrypoint,
							);
							const defaultDeclaration = declarations[1];
							assert(defaultDeclaration !== undefined);
							assert.equal(defaultDeclaration.getModuleSpecifierValue(), "../index.js");
							assert.equal(defaultDeclaration.isTypeOnly(), exportKind !== "value-only");
							assert.deepEqual(
								defaultDeclaration
									.getNamedExports()
									.map((specifier) => [specifier.getName(), specifier.isTypeOnly()]),
								[["default", false]],
							);
						} else {
							assert.equal(declarations.length, 1, entrypoint);
							assert.deepEqual(
								declaration
									.getNamedExports()
									.map((specifier) => [specifier.getName(), specifier.isTypeOnly()]),
								entrypoint === "internal"
									? [
											...expectedNamedExports,
											["LegacyTypeOnlyClass", true],
											["LegacyValueClass", false],
										]
									: expectedNamedExports,
								entrypoint,
							);
						}
					}
					// Verify that the generated entrypoints and consumer compile together.
					assert.deepEqual(
						project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
						[],
					);
				});
			}
		}

		it("preserves both type and value exports with the same name", async () => {
			// Setup
			const main = path.join(directory, "source/index.ts");
			const output = path.join(directory, "source/entrypoints/public.ts");
			await writeFile(
				main,
				`/** @public */
export namespace foo {
	export const value = false;
}
/** @public */
type Foo = { bar: boolean };
export type { Foo as foo };
`,
			);

			// Act
			await generateEntrypointSources(main, new Set([output]), "test", logger);

			// Setup verification of usability of the generated entrypoint
			await writeFile(
				path.join(directory, "source/consumer.ts"),
				`import { foo } from "./entrypoints/public.js";
const record: foo = { bar: true };
const literal: false = foo.value;
`,
			);
			const project = new Project({
				tsConfigFilePath: path.join(directory, "tsconfig.json"),
				compilerOptions: {
					module: 100,
					// The merged symbol's type-only alias prevents value use in verbatim mode.
					verbatimModuleSyntax: false,
					skipLibCheck: true,
					types: [],
				},
			});

			// Verify that the generated entrypoint has the expected export declarations
			assert.deepEqual(
				project
					.getSourceFileOrThrow(output)
					.getExportDeclarations()
					.flatMap((declaration) =>
						declaration
							.getNamedExports()
							.map((specifier) => [specifier.getName(), specifier.isTypeOnly()]),
					),
				[["foo", false]],
			);

			// Verify that the generated entrypoint and consumer.ts example use have no TypeScript errors
			assert.deepEqual(
				project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
				[],
			);
		});

		it("emits an empty module and does not overwrite the input", async () => {
			// Setup a main module without public APIs.
			const main = path.join(directory, "source/index.ts");
			await writeFile(main, "/** @internal */\nexport const hidden = 1;\n");
			const output = path.join(directory, "source/entrypoints/public.ts");

			// Act
			await generateEntrypointSources(main, new Set([output]), "test", logger);

			// Verify that the empty public entrypoint remains a module.
			assert.match(await readFile(output, "utf8"), /export {};/);

			// Act and verify that generation cannot overwrite the main source.
			await assert.rejects(
				generateEntrypointSources(main, new Set([main]), "test", logger),
				/Cannot overwrite the main entrypoint/,
			);
		});

		it("re-exports an empty main module from nested internal entrypoints", async () => {
			// Setup
			const main = path.join(directory, "source/index.mts");
			await writeFile(main, "export {};");
			const output = path.join(directory, "source/entrypoints/nested/internal.ts");

			// Act
			await generateEntrypointSources(main, new Set([output]), "test", logger);

			// Verify that internal indirection targets the emitted .mjs module.
			const source = await readFile(output, "utf8");
			assert.match(source, /export type \* from "..\/..\/index.mjs";\n$/);
			assert.doesNotMatch(source, /#region|export {/);
		});

		it("rejects unrecognized filename tag combinations during generation, not discovery", async () => {
			for (const name of ["custom", "public.beta", "legacyAlpha", "public.public"]) {
				// Setup
				packageJson.exports = {
					".": `./output/entrypoints/${name}.js`,
				};
				// discover sources without interpreting their filename tags.
				const outputs = getOutputConfiguration(
					packageJson,
					{ outDir: "source/entrypoints" },
					directory,
				);
				// Self verify that discovery retains the target.
				assert.deepEqual(
					outputs,
					new Set([path.join(directory, `source/entrypoints/${name}.ts`)]),
				);

				// Act and verify that generation rejects the unrecognized tag combination.
				await assert.rejects(
					generateEntrypointSources(
						path.join(directory, "source/index.ts"),
						outputs,
						"test",
						logger,
					),
					/Unrecognized API tag combination/,
				);
			}
		});
	});
});
