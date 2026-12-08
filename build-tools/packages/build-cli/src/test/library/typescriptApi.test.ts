/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "mocha";
import { Project } from "ts-morph";
import { getApiExports, getPackageDocumentationText } from "../../library/typescriptApi.js";
import type { CommandLogger } from "../../logging.js";

const logger: CommandLogger = {
	log: () => {},
	logHr: () => {},
	logIndent: () => {},
	info: () => {},
	verbose: () => {},
	warning: () => {},
	errorLog: () => {},
};

describe("getApiExports", () => {
	for (const tagged of [false, true]) {
		it(`classifies type-only and value exports ${tagged ? "with" : "without"} API tags`, () => {
			// Setup named, star, aliased, and intrinsic type-only exports.
			const project = new Project({ useInMemoryFileSystem: true });
			const tag = tagged ? "/** @public */" : "";
			project.createSourceFile("/types.ts", `${tag}\nexport class TypeOnlyClass {}`);
			project.createSourceFile("/values.ts", `${tag}\nexport class ValueClass {}`);
			const source = project.createSourceFile(
				"/index.ts",
				`export type * from "./types.js";
export { TypeOnlyClass as Alias } from "./types.js";
export * from "./values.js";
${tag}
export interface Shape {}
${tag}
export type Name = string;`,
			);

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify classification for both recognized and untagged APIs.
			const actual = tagged
				? new Map(records["@public"].map(({ name, isTypeOnly }) => [name, isTypeOnly]))
				: new Map([...records.unknown].map(([name, entry]) => [name, entry.isTypeOnly]));
			assert.deepEqual(
				actual,
				new Map([
					["TypeOnlyClass", true],
					["Alias", false],
					["ValueClass", false],
					["Shape", true],
					["Name", true],
				]),
			);
		});
	}

	for (const [description, mainSource, typeOnly, names] of [
		[
			"preserves type-only star re-exports through barrels and renamed exports",
			'export * from "./barrel.js";\nexport type { PublicClass as AliasedClass } from "./barrel.js";',
			true,
			["AliasedClass", "PublicClass"],
		],
		[
			"preserves type-only exports shared by star and named re-export paths",
			'export type * from "./value.js";\nexport * from "./named.js";',
			true,
			["PublicClass"],
		],
		[
			"ignores empty re-export clauses when identifying type-only star exports",
			'export type * from "./value.js";\nexport {} from "./value.js";',
			true,
			["PublicClass"],
		],
		[
			"preserves a named value export that shadows a type-only star export",
			'export type * from "./value.js";\nexport { PublicClass } from "./value.js";',
			false,
			["PublicClass"],
		],
		[
			"preserves a value star export alongside a type-only star export",
			'export type * from "./value.js";\nexport * from "./value.js";',
			false,
			["PublicClass"],
		],
	] as const) {
		it(description, () => {
			// Setup alternate re-export paths to the same class.
			const project = new Project({ useInMemoryFileSystem: true });
			project.createSourceFile("/value.ts", "/** @public */\nexport class PublicClass {}");
			project.createSourceFile("/types.ts", 'export type * from "./value.js";');
			project.createSourceFile("/barrel.ts", 'export * from "./types.js";');
			project.createSourceFile("/named.ts", 'export type { PublicClass } from "./value.js";');
			const source = project.createSourceFile("/index.ts", mainSource);

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify that contributing paths preserve the expected type-only status.
			assert.deepEqual(
				new Map(records["@public"].map(({ name, isTypeOnly }) => [name, isTypeOnly])),
				new Map(names.map((name) => [name, typeOnly] as const)),
			);
			assert.equal(records.unknown.size, 0);
		});
	}

	it("preserves type-only class re-exports, aliases, and re-export chains", () => {
		// Setup distinct aliases with different type-only export boundaries.
		const project = new Project({ useInMemoryFileSystem: true });
		project.createSourceFile("/value.ts", "/** @public */\nexport class PublicClass {}");
		project.createSourceFile(
			"/types.ts",
			'export type { PublicClass as ChainedAlias } from "./value.js";',
		);
		project.createSourceFile("/barrel.ts", 'export * from "./types.js";');
		const source = project.createSourceFile(
			"/index.ts",
			`export type { PublicClass } from "./value.js";
export type { PublicClass as DeclarationAlias } from "./value.js";
export { type PublicClass as SpecifierAlias, PublicClass as ValueAlias } from "./value.js";
export * from "./barrel.js";`,
		);

		// Act
		const records = getApiExports(source, "throwForMissing", logger);

		// Verify that each exported name retains its own classification.
		assert.deepEqual(
			new Map(records["@public"].map(({ name, isTypeOnly }) => [name, isTypeOnly])),
			new Map([
				["ChainedAlias", true],
				["DeclarationAlias", true],
				["PublicClass", true],
				["SpecifierAlias", true],
				["ValueAlias", false],
			]),
		);
		assert.equal(records.unknown.size, 0);
	});

	for (const exportKind of ["direct", "named", "star"] as const) {
		it(`distinguishes type-only, nested, value, and merged namespaces in ${exportKind} exports`, () => {
			// Setup namespaces with and without runtime values.
			const project = new Project({ useInMemoryFileSystem: true });
			const namespaces = project.createSourceFile(
				"/namespaces.ts",
				`/** @public */
export namespace TypeOnlyNamespace { export interface Shape {} }
/** @public */
export namespace NestedTypeOnlyNamespace {
	export namespace Nested { export interface Shape {} }
}
/** @public */
export namespace ValueNamespace { export const value = 1; }
/** @public */
export namespace MergedNamespace { export interface Shape {} }
/** @public */
export namespace MergedNamespace { export const value = 1; }`,
			);
			const source =
				exportKind === "direct"
					? namespaces
					: project.createSourceFile(
							"/index.ts",
							exportKind === "named"
								? `export {
	TypeOnlyNamespace as TypeOnlyAlias,
	NestedTypeOnlyNamespace,
	ValueNamespace,
	MergedNamespace,
} from "./namespaces.js";`
								: 'export * from "./namespaces.js";',
						);

			// Verify that the namespace fixture is valid TypeScript.
			assert.deepEqual(
				project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
				[],
			);

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify that nested types remain type-only and merged values remain available.
			assert.deepEqual(
				new Map(records["@public"].map(({ name, isTypeOnly }) => [name, isTypeOnly])),
				new Map([
					[exportKind === "named" ? "TypeOnlyAlias" : "TypeOnlyNamespace", true],
					["NestedTypeOnlyNamespace", true],
					["ValueNamespace", false],
					["MergedNamespace", false],
				]),
			);
			assert.equal(records.unknown.size, 0);
		});
	}

	it("reads release and legacy tags from declarations and variable statements", () => {
		// Setup all recognized tag sets and one unrecognized tag.
		const project = new Project({ useInMemoryFileSystem: true });
		const source = project.createSourceFile(
			"/index.ts",
			`/** @public */
export const publicValue = 1;
/** @beta */
export function betaFunction() {}
/** @alpha */
export interface AlphaType {}
/** @internal */
export class InternalClass {}
/** @legacy @public */
export type LegacyPublic = string;
/** @legacy @beta */
export type LegacyBeta = string;
/** @legacy @alpha */
export type LegacyAlpha = string;
/** @unknown */
export class Untagged {}`,
		);

		// Act
		const records = getApiExports(source, "throwForMissing", logger);

		// Verify tag grouping and type-only metadata.
		assert.deepEqual(records["@public"], [{ name: "publicValue", isTypeOnly: false }]);
		assert.deepEqual(records["@beta"], [{ name: "betaFunction", isTypeOnly: false }]);
		assert.deepEqual(records["@alpha"], [{ name: "AlphaType", isTypeOnly: true }]);
		assert.deepEqual(records["@internal"], [{ name: "InternalClass", isTypeOnly: false }]);
		assert.deepEqual(records["@legacy @public"], [{ name: "LegacyPublic", isTypeOnly: true }]);
		assert.deepEqual(records["@legacy @beta"], [{ name: "LegacyBeta", isTypeOnly: true }]);
		assert.deepEqual(records["@legacy @alpha"], [{ name: "LegacyAlpha", isTypeOnly: true }]);
		assert.deepEqual([...records.unknown.keys()], ["Untagged"]);
	});

	for (const [description, text, error] of [
		[
			"rejects multiple release tags on one declaration",
			"/** @public @beta */\nexport class Invalid {}",
			/Multiple release tags found in JSDoc/,
		],
		[
			"rejects legacy internal exports with source context",
			"/** @legacy @internal */\nexport class Invalid {}",
			/Error getting API tags.*\/index.ts:2.*@legacy \+ @internal is not supported/,
		],
		[
			"rejects conflicting tags on declarations sharing an export name",
			`/** @public */
export interface Shared {}
/** @beta */
export const Shared = 1;`,
			/Shared has been exported twice with different api tags/,
		],
	] as const) {
		it(description, () => {
			// Setup invalid or conflicting API tags.
			const project = new Project({ useInMemoryFileSystem: true });
			const source = project.createSourceFile("/index.ts", text);

			// Act and verify that the tag error is reported.
			assert.throws(() => getApiExports(source, "throwForMissing", logger), error);
		});
	}

	it("deduplicates overloads when only the first signature has an API tag", () => {
		// Setup an overload set whose first signature supplies the shared tag.
		const project = new Project({ useInMemoryFileSystem: true });
		const source = project.createSourceFile(
			"/index.ts",
			`/** @public */
export function overloaded(value: string): string;
export function overloaded(value: number): number;
export function overloaded(value: string | number): string | number { return value; }`,
		);

		// Act
		const records = getApiExports(source, "throwForMissing", logger);

		// Verify that untagged overloads do not create duplicate or unknown records.
		assert.deepEqual(records["@public"], [{ name: "overloaded", isTypeOnly: false }]);
		assert.equal(records.unknown.size, 0);
	});

	it("preserves a shared type and value name with matching API tags", () => {
		// Setup a type and runtime value sharing one exported name.
		const project = new Project({ useInMemoryFileSystem: true });
		const source = project.createSourceFile(
			"/index.ts",
			`/** @public */
export interface Shared {}
/** @public */
export const Shared = 1;`,
		);

		// Act
		const records = getApiExports(source, "throwForMissing", logger);

		// Verify that the shared name remains a single value-capable export.
		assert.deepEqual(records["@public"], [{ name: "Shared", isTypeOnly: false }]);
		assert.equal(records.unknown.size, 0);
	});

	for (const tagged of [false, true]) {
		it(`preserves a merged value export when its type-only specifier ${tagged ? "supplies an API tag" : "has no API tag"}`, () => {
			// Setup a runtime namespace merged with an explicitly type-only export.
			const project = new Project({ useInMemoryFileSystem: true });
			const source = project.createSourceFile(
				"/index.ts",
				`export namespace foo { export const value = false; }
interface foo { bar: boolean }
export type {
	${tagged ? "/** @public */" : ""}
	foo
};`,
			);

			// Verify that the merged fixture is valid TypeScript.
			assert.deepEqual(
				project.getPreEmitDiagnostics().map((diagnostic) => diagnostic.getMessageText()),
				[],
			);

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify that specifier tags do not remove the merged runtime value.
			if (tagged) {
				assert.deepEqual(records["@public"], [{ name: "foo", isTypeOnly: false }]);
				assert.equal(records.unknown.size, 0);
			} else {
				assert.equal(records.unknown.get("foo")?.isTypeOnly, false);
			}
		});
	}

	for (const typeOnly of [false, true]) {
		it(`reads specifier tags on ${typeOnly ? "type-only" : "value"} imported namespace exports`, () => {
			// Setup a namespace whose export specifier supplies its API tag.
			const project = new Project({ useInMemoryFileSystem: true });
			project.createSourceFile(
				"/values.ts",
				"/** @public */\nexport class Value {}\n/** @alpha */\nexport class Preview {}",
			);
			const source = project.createSourceFile(
				"/index.ts",
				`import * as foo from "./values.js";
export ${typeOnly ? "type " : ""}{
	/** @internal */
	foo
};`,
			);

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify that the namespace tag takes precedence over its members' tags.
			assert.deepEqual(records["@internal"], [{ name: "foo", isTypeOnly: typeOnly }]);
			assert.equal(records["@public"].length, 0);
			assert.equal(records["@alpha"].length, 0);
			assert.equal(records.unknown.size, 0);
		});
	}

	for (const typeOnly of [false, true]) {
		it(`classifies ${typeOnly ? "type-only" : "value"} namespace re-exports, warns, and retains untagged export context`, () => {
			// Setup tagged and untagged namespace re-exports with a warning collector.
			const project = new Project({ useInMemoryFileSystem: true });
			project.createSourceFile("/values.ts", "export class Value {}");
			const exportPrefix = typeOnly ? "export type" : "export";
			const source = project.createSourceFile(
				"/index.ts",
				`/** @beta */
${exportPrefix} * as Tagged from "./values.js";
${exportPrefix} * as Untagged from "./values.js";
export { Value } from "./values.js";`,
			);
			const warnings: string[] = [];

			// Act
			const records = getApiExports(source, "throwForMissing", {
				...logger,
				warning: (message) => {
					warnings.push(String(message));
				},
			});
			// Verify classification, speculative-support warnings, and source context.
			assert.deepEqual(records["@beta"], [{ name: "Tagged", isTypeOnly: typeOnly }]);
			assert.equal(records.unknown.get("Untagged")?.isTypeOnly, typeOnly);
			assert.equal(warnings.length, 2);
			assert(warnings.every((message) => message.includes("speculatively supported")));
			assert.equal(
				records.unknown.get("Untagged")?.exportDecl?.getText(),
				`${exportPrefix} * as Untagged from "./values.js";`,
			);
			assert.equal(
				records.unknown.get("Value")?.exportDecl?.getText(),
				'export { Value } from "./values.js";',
			);
			assert.equal(
				records.unknown.get("Value")?.exportedDecl.getSourceFile().getFilePath(),
				"/values.ts",
			);
		});
	}

	for (const treatment of ["throwForMissing", "warnForMissing"] as const) {
		it(`${treatment === "throwForMissing" ? "throws" : "warns"} when a re-export has no resolved declaration`, () => {
			// Setup an unresolved export and the selected missing-declaration treatment.
			const project = new Project({ useInMemoryFileSystem: true });
			project.createSourceFile("/empty.ts", "export {};");
			const source = project.createSourceFile(
				"/index.ts",
				'export { Missing } from "./empty.js";',
			);
			const warnings: string[] = [];
			const run = (): ReturnType<typeof getApiExports> =>
				getApiExports(source, treatment, {
					...logger,
					warning: (message) => {
						warnings.push(String(message));
					},
				});

			// Act and verify the configured error or warning behavior.
			if (treatment === "throwForMissing") {
				assert.throws(run, /No export declarations found for "Missing"/);
				assert.deepEqual(warnings, []);
			} else {
				assert.equal(run().unknown.size, 0);
				assert.deepEqual(warnings, ['No export declarations found for "Missing"']);
			}
		});
	}

	for (const typeOnly of [false, true]) {
		it(`terminates cyclic star traversal and retains a reachable ${typeOnly ? "type-only" : "value"} export`, () => {
			// Setup a cyclic barrel graph with one reachable class export.
			const project = new Project({ useInMemoryFileSystem: true });
			project.createSourceFile("/value.ts", "/** @public */\nexport class Value {}");
			project.createSourceFile(
				"/a.ts",
				`export * from "./b.js";\nexport ${typeOnly ? "type " : ""}* from "./value.js";`,
			);
			project.createSourceFile("/b.ts", 'export * from "./a.js";');
			const source = project.createSourceFile("/index.ts", 'export * from "./a.js";');

			// Act
			const records = getApiExports(source, "throwForMissing", logger);

			// Verify that traversal terminates and preserves the reachable export.
			assert.deepEqual(records["@public"], [{ name: "Value", isTypeOnly: typeOnly }]);
		});
	}
});

describe("getPackageDocumentationText", () => {
	it("returns the first package documentation comment without adjacent comments", () => {
		// Setup package documentation surrounded by unrelated comments.
		const project = new Project({ useInMemoryFileSystem: true });
		const documentation = "/** Package details.\n * @packageDocumentation\n */";
		const source = project.createSourceFile(
			"/index.ts",
			`/* License */\n${documentation}\n/** Declaration docs */\nexport class Value {}\n/** Later @packageDocumentation */\nexport {};`,
		);
		// Act and verify that only the first package documentation comment is returned.
		assert.equal(getPackageDocumentationText(source), `${documentation}\n`);
	});

	it("returns an empty string when no package documentation is present", () => {
		// Setup a declaration comment without a package documentation tag.
		const project = new Project({ useInMemoryFileSystem: true });
		const source = project.createSourceFile(
			"/index.ts",
			"/** API docs */\nexport class Value {}",
		);
		// Act and verify that ordinary declaration documentation is ignored.
		assert.equal(getPackageDocumentationText(source), "");
	});
});
