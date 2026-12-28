/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { TreeStoredSchema } from "../../../core/index.js";
import {
	exportSimpleSchema,
	getRuntimeSchemaDefinitions,
} from "../../../shared-tree/index.js";
import {
	generateSchemaFromSimpleSchema,
	getSimpleSchema,
	SchemaFactory,
	toInitialSchema,
	type ImplicitFieldSchema,
	type ValidateRecursiveSchema,
	type SimpleObjectNodeSchema,
	isObjectNodeSchema,
	SchemaFactoryAlpha,
	SchemaUpgrade,
	decodeSchemaCompatibilitySnapshot,
	encodeSchemaCompatibilitySnapshot,
	normalizeAllowedTypes,
	normalizeFieldSchema,
	isArrayNodeSchema,
	type TreeNodeSchema,
} from "../../../simple-tree/index.js";
import { testTreeSchema } from "../../cursorTestSuite.js";
import { AllowsUnknownOptionalFields, testSimpleTrees } from "../../testTrees.js";

describe("schemaFromSimple", () => {
	function roundtrip(root: ImplicitFieldSchema): void {
		const stored = toInitialSchema(root);
		const simpleFromStored = exportSimpleSchema(stored);
		// This can be lossy compared to root as metadata like property keys is lost.
		const roundTripped = generateSchemaFromSimpleSchema(simpleFromStored);
		// This should exactly match stored as it should have lost the exact same information.
		const stored2 = toInitialSchema(roundTripped.root);
		assert.deepEqual(stored2, stored);

		// This should not lose metadata like property keys as it doesn't go through the stored schema.
		const simpleFromView = getSimpleSchema(root);
		const roundTripped2 = generateSchemaFromSimpleSchema(simpleFromView);

		// Lossy extraction of stored schema should still be the same
		const stored3 = toInitialSchema(roundTripped2.root);
		assert.deepEqual(stored3, stored);

		// Simple schema should be the same after round trip from TreeSchema -> Simple -> TreeSchema -> Simple
		const simpleFromView2 = getSimpleSchema(roundTripped2.root);
		assert.deepEqual(simpleFromView, simpleFromView2);
	}

	describe("round trips", () => {
		it("empty", () => {
			roundtrip([]);
		});

		for (const schemaVersion of [
			undefined,
			new Map(),
			new Map([["com.example", 1]]),
			new Map([["__proto__", 2]]),
		] satisfies (ReadonlyMap<string, number> | undefined)[]) {
			it(`preserves schema versions ${JSON.stringify(schemaVersion === undefined ? undefined : [...schemaVersion])} through snapshots`, () => {
				const simple = {
					...getSimpleSchema([]),
					...(schemaVersion === undefined ? {} : { schemaVersion }),
				};
				const snapshot = encodeSchemaCompatibilitySnapshot(simple);
				const decoded = decodeSchemaCompatibilitySnapshot(snapshot);
				const generated = generateSchemaFromSimpleSchema(decoded);
				assert.deepEqual(generated.schemaVersion, schemaVersion);
				assert.equal(Object.hasOwn(generated, "schemaVersion"), schemaVersion !== undefined);
				assert.deepEqual(encodeSchemaCompatibilitySnapshot(generated), snapshot);
			});
		}

		it("recursive", () => {
			const schema = new SchemaFactory("com.example");
			class A extends schema.objectRecursive("A", {
				field: schema.optionalRecursive([() => A]),
			}) {}
			{
				type _check = ValidateRecursiveSchema<typeof A>;
			}
			roundtrip(A);
		});

		it("leaf", () => {
			roundtrip(SchemaFactory.number);
		});

		const stagedOptionalTestCases = new Set([
			"HasStagedOptionalFieldBeforeUpdate",
			"Staged optional in root",
			"NestedStagedOptional with no upgrades",
		]);

		for (const testSchema of testSimpleTrees) {
			// TODO: AB#82814: Fix simple schema conversion for staged optional fields and enable these cases.
			const test = stagedOptionalTestCases.has(testSchema.name) ? it.skip : it;
			test(testSchema.name, () => {
				roundtrip(testSchema.schema);
			});
		}
		it("test schema union", () => {
			roundtrip(testTreeSchema);
		});
	});

	describe("known types", () => {
		const factory = new SchemaFactory("schemaFromSimple.known");
		class Known extends factory.object("Known", { value: factory.number }) {}

		it("reuses exact schemas at the root and retains view-only definitions", () => {
			class ViewOnly extends factory.object("ViewOnly", {}) {}
			const known = new Map<string, TreeNodeSchema>([
				[Known.identifier, Known],
				[factory.number.identifier, factory.number],
				[ViewOnly.identifier, ViewOnly],
			]);
			const generated = generateSchemaFromSimpleSchema(getSimpleSchema(Known), known);
			assert.equal(generated.definitions.get(Known.identifier), Known);
			assert.equal(generated.definitions.get(ViewOnly.identifier), ViewOnly);
			assert.deepEqual(generated.root.allowedTypeSet, new Set([Known]));
			assert.equal(generated.definitions.get(factory.number.identifier), factory.number);
		});

		it("resolves generated recursive references and known children through one map", () => {
			class Recursive extends factory.arrayRecursive("Recursive", [() => Recursive, Known]) {}
			const generated = generateSchemaFromSimpleSchema(
				getSimpleSchema(Recursive),
				new Map<string, TreeNodeSchema>([
					[Known.identifier, Known],
					[factory.number.identifier, factory.number],
				]),
			);
			const recursive = generated.definitions.get(Recursive.identifier);
			assert(recursive !== undefined && isArrayNodeSchema(recursive));
			assert.deepEqual(generated.root.allowedTypeSet, new Set([recursive]));
			assert.deepEqual(
				normalizeAllowedTypes(recursive.info).evaluateSet(),
				new Set([recursive, Known]),
			);
		});

		it("does not widen the fields of a supplied schema", () => {
			const oldFactory = new SchemaFactory("schemaFromSimple.known");
			class OlderKnown extends oldFactory.object("Known", {
				value: oldFactory.number,
			}) {}
			class NewKnown extends factory.object("Known", {
				value: [factory.number, factory.string],
			}) {}
			const generated = generateSchemaFromSimpleSchema(
				getSimpleSchema(NewKnown),
				new Map([[OlderKnown.identifier, OlderKnown]]),
			);
			assert.equal(generated.definitions.get(Known.identifier), OlderKnown);
			assert.deepEqual(
				normalizeFieldSchema(OlderKnown.info.value).allowedTypeSet,
				new Set([oldFactory.number]),
			);
		});

		it("rejects known types keyed by a different identifier", () => {
			assert.throws(
				() =>
					generateSchemaFromSimpleSchema(getSimpleSchema(Known), new Map([["wrong", Known]])),
				/does not match its identifier/,
			);
		});

		describe("runtime definitions", () => {
			/**
			 * Fails if runtime generation reads the root or converts a known stored definition.
			 */
			function guardKnownDefinitions(
				stored: TreeStoredSchema,
				known: ReadonlyMap<string, TreeNodeSchema>,
			): TreeStoredSchema {
				return {
					get rootFieldSchema(): never {
						throw new Error("Runtime definitions must not read the root field.");
					},
					nodeSchema: new Map(
						[...stored.nodeSchema].map(([id, schema]) => [
							id,
							known.has(id)
								? new Proxy(schema, {
										get() {
											throw new Error(`Known stored definition ${id} was read.`);
										},
									})
								: schema,
						]),
					),
				};
			}

			it("reuses the application map when every stored definition is known", () => {
				const known = new Map<string, TreeNodeSchema>([
					[Known.identifier, Known],
					[factory.number.identifier, factory.number],
				]);
				const stored = guardKnownDefinitions(toInitialSchema(Known), known);
				assert.equal(getRuntimeSchemaDefinitions(stored, known), known);
			});

			it("converts only missing definitions and resolves recursive and known references", () => {
				class Recursive extends factory.arrayRecursive("RuntimeRecursive", [
					() => Recursive,
					Known,
				]) {}
				class ViewOnly extends factory.object("RuntimeViewOnly", {}) {}
				const known = new Map<string, TreeNodeSchema>([
					[Known.identifier, Known],
					[factory.number.identifier, factory.number],
					[ViewOnly.identifier, ViewOnly],
				]);
				const stored = guardKnownDefinitions(toInitialSchema(Recursive), known);
				const generated = getRuntimeSchemaDefinitions(stored, known);
				const recursive = generated.get(Recursive.identifier);
				assert(recursive !== undefined && isArrayNodeSchema(recursive));
				assert.deepEqual(
					normalizeAllowedTypes(recursive.info).evaluateSet(),
					new Set([recursive, Known]),
				);
				assert.equal(generated.get(Known.identifier), Known);
				assert.equal(generated.get(ViewOnly.identifier), ViewOnly);
				assert.equal(known.has(Recursive.identifier), false);
			});
		});
	});

	describe("compatibility fields", () => {
		it("handles allowUnknownOptionalFields = true", () => {
			const root = AllowsUnknownOptionalFields;
			const simpleSchema = getSimpleSchema(root);
			const simpleObjectSchema = simpleSchema.definitions.get(
				"test.hasUnknownOptionalFields",
			) as SimpleObjectNodeSchema;
			assert.equal(simpleObjectSchema.allowUnknownOptionalFields, true);

			const viewSchema = generateSchemaFromSimpleSchema(simpleSchema);
			const objectViewSchema = viewSchema.definitions.get("test.hasUnknownOptionalFields");
			assert(
				objectViewSchema !== undefined && isObjectNodeSchema(objectViewSchema),
				"expected object node schema",
			);
			assert.equal(objectViewSchema.allowUnknownOptionalFields, true);
		});

		it("handles allowUnknownOptionalFields = false", () => {
			const factory = new SchemaFactoryAlpha("test");
			class HasNoUnknownOptionalFields extends factory.objectAlpha(
				"hasNoUnknownOptionalFields",
				{},
				{
					allowUnknownOptionalFields: false,
				},
			) {}
			const root = HasNoUnknownOptionalFields;
			const simpleSchema = getSimpleSchema(root);
			const simpleObjectSchema = simpleSchema.definitions.get(
				"test.hasNoUnknownOptionalFields",
			) as SimpleObjectNodeSchema;
			assert.equal(simpleObjectSchema.allowUnknownOptionalFields, false);

			const viewSchema = generateSchemaFromSimpleSchema(simpleSchema);
			const objectViewSchema = viewSchema.definitions.get("test.hasNoUnknownOptionalFields");
			assert(
				objectViewSchema !== undefined && isObjectNodeSchema(objectViewSchema),
				"expected object node schema",
			);
			assert.equal(objectViewSchema.allowUnknownOptionalFields, false);
		});

		it("handles staged allowed types", () => {
			const root = SchemaFactoryAlpha.types([
				SchemaFactoryAlpha.number,
				SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
			]);
			const simpleSchema = getSimpleSchema(root);
			const rootField = simpleSchema.root;

			assert(
				rootField.simpleAllowedTypes.get("com.fluidframework.leaf.string")?.isStaged instanceof
					SchemaUpgrade,
			);

			assert.equal(
				rootField.simpleAllowedTypes.get("com.fluidframework.leaf.number")?.isStaged,
				false,
			);

			const viewSchema = generateSchemaFromSimpleSchema(simpleSchema);
			const rootFieldView = viewSchema.root;

			assert(
				rootFieldView.simpleAllowedTypes.get("com.fluidframework.leaf.string")
					?.isStaged instanceof SchemaUpgrade,
			);

			assert.equal(
				rootFieldView.simpleAllowedTypes.get("com.fluidframework.leaf.number")?.isStaged,
				false,
			);
		});
	});
});
