/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert, fail } from "node:assert";

import {
	createMockLoggerExt,
	TelemetryDataTag,
	UsageError,
} from "@fluidframework/telemetry-utils/internal";
import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import { asAlpha, asBeta } from "../../api.js";
import {
	CommitKind,
	TreeStoredSchemaRepository,
	type RevertibleAlpha,
	type SchemaVersionMap,
	type TransactionLabels,
} from "../../core/index.js";
import {
	jsonableTreeFromFieldCursor,
	MockNodeIdentifierManager,
	TreeStatus,
} from "../../feature-libraries/index.js";
import {
	ForestTypeExpensiveDebug,
	ForestTypeReference,
	Tree,
	TreeAlpha,
	createIndependentTreeAlpha,
	type TreeCheckout,
} from "../../shared-tree/index.js";
import {
	SchematizingSimpleTreeView,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/schematizingTreeView.js";
// eslint-disable-next-line import-x/no-internal-modules -- Verify that hydration reuses completed analysis.
import { getTreeNodeSchemaPrivateData } from "../../simple-tree/core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { UnhydratedFlexTreeNode } from "../../simple-tree/core/unhydratedFlexTree.js";
import {
	SchemaFactory,
	SchemaFactoryAlpha,
	TreeViewConfiguration,
	type ImplicitFieldSchema,
	type InsertableField,
	type InsertableTypedNode,
	type UnsafeUnknownSchema,
	type TransactionVoidResult,
	type TransactionValueResult,
	getKernel,
	toInitialSchema,
	toUpgradeSchema,
	SchemaFactoryBeta,
	TreeViewConfigurationAlpha,
	StagedSchemaUpgradePolicy,
	computeSchemaHash,
	identifySchemaWithHash,
	identifySchema,
	FieldKind,
	isTreeNode,
} from "../../simple-tree/index.js";
import type { Mutable } from "../../util/index.js";
import { brand } from "../../util/index.js";
import { fieldJsonCursor } from "../json/index.js";
import { insert, makeTreeFromJsonSequence } from "../sequenceRootUtils.js";
import { testDocumentIndependentView, testDocuments } from "../testTrees.js";
import {
	checkoutWithContent,
	createTestUndoRedoStacks,
	fieldCursorFromInsertable,
	getView,
	jsonTreeFromCheckout,
	SharedTreeTestFactory,
	TestTreeProviderLite,
	validateViewConsistency,
	type TreeStoredContentStrict,
} from "../utils.js";

const schema = new SchemaFactoryAlpha("com.example");
const config = new TreeViewConfiguration({ schema: schema.number });
const configGeneralized = new TreeViewConfiguration({
	schema: [schema.number, schema.string],
});
const configGeneralized2 = new TreeViewConfiguration({
	schema: [schema.number, schema.boolean],
});

function checkoutWithInitialTree(
	viewConfig: TreeViewConfiguration,
	unhydratedInitialTree: InsertableField<UnsafeUnknownSchema>,
): TreeCheckout {
	const initialTree = fieldCursorFromInsertable<UnsafeUnknownSchema>(
		viewConfig.schema,
		unhydratedInitialTree,
	);
	const treeContent: TreeStoredContentStrict = {
		schema: toInitialSchema(viewConfig.schema),
		initialTree,
	};
	return checkoutWithContent(treeContent);
}

// Schema for tree that must always be empty.
const emptySchema = toInitialSchema(schema.optional([]));

describe("SchematizingSimpleTreeView", () => {
	describe("construction", () => {
		it("shares lookup definitions without sharing hydrated contexts or walking schema", () => {
			const sf = new SchemaFactoryAlpha("hydratedLookupReuse");
			class Child extends sf.object("Child", { value: sf.number }) {}
			class Root extends sf.object("Root", { child: Child }) {}
			const viewConfig = new TreeViewConfigurationAlpha({ schema: Root });
			const firstRoot = new Root({ child: new Child({ value: 1 }) });
			const secondRoot = new Root({ child: new Child({ value: 2 }) });
			const unhydrated = getKernel(firstRoot.child).context;
			assert.notStrictEqual(unhydrated.schema, viewConfig.definitions);
			let reads = 0;
			for (const node of [Root, Child]) {
				const data = getTreeNodeSchemaPrivateData(node);
				const types = data.childAllowedTypes;
				Object.defineProperty(data, "childAllowedTypes", {
					get() {
						reads++;
						return types;
					},
				});
			}
			const first = getView(viewConfig);
			const second = getView(viewConfig);
			try {
				first.initialize(firstRoot);
				second.initialize(secondRoot);
				const firstContext = getKernel(first.root).context;
				const secondContext = getKernel(second.root).context;
				assert(firstContext.flexContext.isHydrated());
				assert(secondContext.flexContext.isHydrated());
				assert.notStrictEqual(firstContext, secondContext);
				assert.strictEqual(firstContext.schema, viewConfig.definitions);
				assert.strictEqual(secondContext.schema, viewConfig.definitions);
				assert.strictEqual(getKernel(first.root.child).context, firstContext);
				assert.equal(reads, 0);
			} finally {
				first.dispose();
				second.dispose();
			}
		});

		describe("schema hash", () => {
			const root = schema.required(schema.number, {
				persistedMetadata: { description: "view schema" },
			});
			it("allows a matching hash", () => {
				const view = getView(
					new TreeViewConfigurationAlpha({
						schema: root,
						schemaIdentity: identifySchemaWithHash({
							expectedHash: computeSchemaHash(root),
						}),
					}),
				);

				assert.equal(view.compatibility.canInitialize, true);
				view.dispose();
			});

			it("rejects an incorrect hash when constructing the view", () => {
				const viewConfig = new TreeViewConfigurationAlpha({
					schema: root,
					schemaIdentity: identifySchemaWithHash({
						expectedHash: computeSchemaHash(schema.string),
					}),
				});
				const checkout = checkoutWithInitialTree(config, 5);
				const beforeSchema = checkout.storedSchema.clone();
				const beforeContent = jsonTreeFromCheckout(checkout);
				assert.throws(
					() =>
						new SchematizingSimpleTreeView(
							checkout,
							viewConfig,
							new MockNodeIdentifierManager(),
						),
					validateUsageError(
						`Expected schema hash does not match the configured schema. Expected "${computeSchemaHash(schema.string)}", got "${computeSchemaHash(root)}".`,
					),
				);
				assert.deepEqual(checkout.storedSchema.clone(), beforeSchema);
				assert.deepEqual(jsonTreeFromCheckout(checkout), beforeContent);
			});

			it("suggests increasing a version on hash mismatch without hashing versions", () => {
				const libraryId = "test";
				const previousHash = computeSchemaHash(schema.number);
				const actualHash = computeSchemaHash(root);
				const checkout = checkoutWithInitialTree(config, 5);
				const beforeSchema = checkout.storedSchema.clone();
				const beforeContent = jsonTreeFromCheckout(checkout);
				for (const version of [1, 2]) {
					const schemaVersion = { [libraryId]: version };
					const viewConfig = new TreeViewConfigurationAlpha({
						schema: root,
						schemaIdentity: identifySchemaWithHash({
							expectedHash: previousHash,
							schemaVersion,
						}),
					});
					assert.throws(
						() =>
							new SchematizingSimpleTreeView(
								checkout,
								viewConfig,
								new MockNodeIdentifierManager(),
							),
						validateUsageError(
							`Expected schema hash does not match the configured schema. Expected "${previousHash}", got "${actualHash}". For an intentional schema change, consider increasing the relevant application-defined schema version.`,
						),
					);
					assert.deepEqual(checkout.storedSchema.clone(), beforeSchema);
					assert.deepEqual(jsonTreeFromCheckout(checkout), beforeContent);
					const updatedViewConfig = new TreeViewConfigurationAlpha({
						schema: root,
						schemaIdentity: identifySchemaWithHash({
							expectedHash: actualHash,
							schemaVersion,
						}),
					});
					const view = new SchematizingSimpleTreeView(
						checkout,
						updatedViewConfig,
						new MockNodeIdentifierManager(),
					);
					assert.deepEqual(
						updatedViewConfig.schemaVersion,
						new Map(Object.entries(schemaVersion)),
					);
					assert.equal(view.compatibility.canView, true);
					view.dispose();
				}
			});

			it("skips the construction check when no expected hash is provided", () => {
				const view = getView(
					new TreeViewConfigurationAlpha({
						schema: root,
						schemaIdentity: identifySchemaWithHash(),
					}),
				);
				view.dispose();
			});

			it("requires schema identity to be created with identifySchema", () => {
				assert.throws(
					() =>
						new TreeViewConfigurationAlpha({
							schema: root,
							// @ts-expect-error Schema identity is opaque.
							schemaIdentity: {},
						}),
					validateUsageError(/schemaIdentity must be created with identifySchema/),
				);
			});
		});
	});

	describe("schema version composition", () => {
		for (const requested of [1, 2, 3]) {
			it(`requires another version increase to restore a version-ordered field kind: ${requested}`, () => {
				// Both field kinds accept this string, so only version ordering should prevent restoring the old kind.
				const value = "00000000-0000-4000-8000-000000000001";
				const checkout = checkoutWithContent({
					schema: toInitialSchema(schema.string, undefined, new Map([["schemaVersion", 1]])),
					initialTree: fieldCursorFromInsertable(schema.string, value),
				});
				const currentConfig = new TreeViewConfigurationAlpha({
					schema: schema.identifier,
					schemaIdentity: identifySchema({ schemaVersion: 2 }),
				});
				const current = new SchematizingSimpleTreeView(
					checkout,
					currentConfig,
					new MockNodeIdentifierManager(),
				);
				assert.equal(current.compatibility.canUpgrade, true);
				current.upgradeSchema();
				assert.equal(current.root, value);
				const upgradedSchema = checkout.storedSchema.clone();
				current.dispose();

				let changes = 0;
				const unsubscribe = checkout.events.on("changed", () => changes++);
				const reopened = new SchematizingSimpleTreeView(
					checkout,
					currentConfig,
					new MockNodeIdentifierManager(),
				);
				assert.equal(reopened.root, value);
				reopened.upgradeSchema();
				assert.equal(changes, 0);
				reopened.dispose();

				// Restoring the old field kind requires advancing past the version-2 upgrade.
				const restored = new SchematizingSimpleTreeView(
					checkout,
					new TreeViewConfigurationAlpha({
						schema: schema.string,
						schemaIdentity: identifySchema({ schemaVersion: requested }),
					}),
					new MockNodeIdentifierManager(),
				);
				assert.equal(restored.compatibility.canUpgrade, requested > 2);
				if (requested > 2) {
					restored.upgradeSchema();
					assert.equal(restored.root, value);
					assert.equal(changes, 1);
					assert.deepEqual(restored.schemaVersion.stored, new Map([["schemaVersion", 3]]));
					restored.upgradeSchema();
					assert.equal(changes, 1);
					restored.dispose();
				} else {
					assert.throws(() => restored.upgradeSchema(), /cannot be upgraded/);
					assert.equal(changes, 0);
					assert.deepEqual(
						checkout.storedSchema.rootFieldSchema,
						upgradedSchema.rootFieldSchema,
					);
					assert.deepEqual(
						checkout.storedSchema.schemaVersion,
						new Map([["schemaVersion", 2]]),
					);
				}
				unsubscribe();
			});
		}

		it("synchronizes composed versions without submitting repeated rollback upgrades", () => {
			// Exercise schema-version encoding over operations, not just local checkout state.
			const provider = new TestTreeProviderLite(
				2,
				SharedTreeTestFactory.build(() => {}, undefined, {
					allowPossiblyIncompatibleWriteVersionOverrides: true,
					writeVersionOverrides: new Map([["Schema", "schemaVersion"]]),
				}),
			);
			const [currentTree, rollbackTree] = provider.trees;
			const current = currentTree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: schema.optional(schema.types([schema.number, schema.staged(schema.string)])),
					schemaIdentity: identifySchema({ schemaVersion: { A: 2, B: 1 } }),
				}),
			);
			current.initialize(1);
			provider.synchronizeMessages();
			// The rollback enables strings while lowering A, omitting B, and adding C.
			// Its additive change must synchronize together with the retained and newly added versions.
			const rollback = rollbackTree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: schema.optional([schema.number, schema.string]),
					schemaIdentity: identifySchema({ schemaVersion: { A: 1, C: 0 } }),
				}),
			);
			assert.equal(rollback.compatibility.canUpgrade, true);
			rollback.upgradeSchema();
			provider.synchronizeMessages();
			const expected = new Map([
				["A", 2],
				["B", 1],
				["C", 0],
			]);
			assert.deepEqual(asAlpha(current).schemaVersion.stored, expected);
			assert.deepEqual(asAlpha(rollback).schemaVersion.stored, expected);
			assert.equal(current.root, 1);
			assert.equal(rollback.root, 1);
			// Neither client should submit operations just to reconcile configured and retained versions.
			const sequenceNumber = provider.sequenceNumber;
			rollback.upgradeSchema();
			current.upgradeSchema();
			provider.synchronizeMessages();
			assert.equal(provider.sequenceNumber, sequenceNumber);
			current.root = "enabled by rollback upgrade";
			provider.synchronizeMessages();
			assert.equal(rollback.root, "enabled by rollback upgrade");
			current.dispose();
			rollback.dispose();
		});

		const versionCases: {
			name: string;
			stored: number | SchemaVersionMap | undefined;
			requested: number | SchemaVersionMap | undefined;
			expected: ReadonlyMap<string, number> | undefined;
		}[] = [
			{
				name: "numeric rollback",
				stored: 2,
				requested: 1,
				expected: new Map([["schemaVersion", 2]]),
			},
			{
				name: "independent named version changes",
				stored: { A: 2, B: 1 },
				requested: { A: 1, B: 2 },
				expected: new Map([
					["A", 2],
					["B", 2],
				]),
			},
			{
				name: "omitted identifier",
				stored: { A: 2, B: 1 },
				requested: { A: 2 },
				expected: new Map([
					["A", 2],
					["B", 1],
				]),
			},
			{
				name: "reused version for distinct additive schemas",
				stored: 1,
				requested: 1,
				expected: new Map([["schemaVersion", 1]]),
			},
			{
				name: "numeric to named versions",
				stored: 2,
				requested: { feature: 0 },
				expected: new Map([
					["schemaVersion", 2],
					["feature", 0],
				]),
			},
			// Include absent and empty maps: composition must preserve their distinction.
			{
				name: "unversioned schemas",
				stored: undefined,
				requested: undefined,
				expected: undefined,
			},
			{
				name: "new empty version map",
				stored: undefined,
				requested: {},
				expected: new Map(),
			},
			{
				name: "omitted empty version map",
				stored: {},
				requested: undefined,
				expected: new Map(),
			},
			{
				name: "empty requested map",
				stored: { A: 2 },
				requested: {},
				expected: new Map([["A", 2]]),
			},
			{
				name: "omitted version map",
				stored: { A: 2 },
				requested: undefined,
				expected: new Map([["A", 2]]),
			},
		];

		for (const { name, stored, requested, expected } of versionCases) {
			it(`composes additive upgrades after ${name}`, () => {
				// Strings are already enabled. The rollback stages strings again but also makes the root optional.
				// This real additive upgrade must keep the existing string and compose versions in every case.
				const storedConfig = new TreeViewConfigurationAlpha({
					schema: [schema.number, schema.string],
					schemaIdentity: identifySchema({ schemaVersion: stored }),
				});
				const checkout = checkoutWithContent({
					schema: toInitialSchema(storedConfig.schema, undefined, storedConfig.schemaVersion),
					initialTree: fieldCursorFromInsertable(storedConfig.schema, "retained string"),
				});
				const rollbackConfig = new TreeViewConfigurationAlpha({
					schema: schema.optional(schema.types([schema.number, schema.staged(schema.string)])),
					schemaIdentity: identifySchema({ schemaVersion: requested }),
				});
				const view = new SchematizingSimpleTreeView(
					checkout,
					rollbackConfig,
					new MockNodeIdentifierManager(),
				);
				let changes = 0;
				const unsubscribe = checkout.events.on("changed", () => {
					changes++;
				});
				assert.equal(view.compatibility.canUpgrade, true);
				view.upgradeSchema();
				assert.equal(changes, 1);
				assert.equal(view.root, "retained string");
				assert.deepEqual(view.schemaVersion.stored, expected);
				assert.deepEqual(view.schemaVersion.view, rollbackConfig.schemaVersion);
				view.upgradeSchema();
				assert.equal(changes, 1);
				view.dispose();

				// A later additive upgrade can enable booleans without increasing versions or losing retained strings.
				const next = new SchematizingSimpleTreeView(
					checkout,
					new TreeViewConfigurationAlpha({
						schema: schema.optional(
							schema.types([schema.number, schema.staged(schema.string), schema.boolean]),
						),
						schemaIdentity: rollbackConfig.schemaIdentity,
					}),
					new MockNodeIdentifierManager(),
				);
				assert.equal(next.compatibility.canUpgrade, true);
				next.upgradeSchema();
				assert.equal(next.root, "retained string");
				assert.deepEqual(next.schemaVersion.stored, expected);
				assert.equal(changes, 2);
				next.upgradeSchema();
				assert.equal(changes, 2);
				next.root = true;
				assert.equal(next.root, true);
				unsubscribe();
				next.dispose();

				// Reusing the rollback configuration for a new document must not inherit another document's history.
				// Only its configured versions and unstaged number type are initialized.
				const fresh = getView(rollbackConfig);
				fresh.initialize(1);
				assert.deepEqual(fresh.schemaVersion.stored, rollbackConfig.schemaVersion);
				assert.throws(() => {
					fresh.root = "not enabled in new documents";
				});
				fresh.dispose();
			});
		}

		for (const requested of [2, { schemaVersion: 1, feature: 0 }]) {
			it(`applies version-only changes once: ${JSON.stringify(requested)}`, () => {
				const checkout = checkoutWithContent({
					schema: toInitialSchema(schema.number, undefined, new Map([["schemaVersion", 1]])),
					initialTree: fieldCursorFromInsertable(schema.number, 5),
				});
				const viewConfig = new TreeViewConfigurationAlpha({
					schema: schema.number,
					schemaIdentity: identifySchema({ schemaVersion: requested }),
				});
				const view = new SchematizingSimpleTreeView(
					checkout,
					viewConfig,
					new MockNodeIdentifierManager(),
				);
				let changes = 0;
				const unsubscribe = checkout.events.on("changed", () => {
					changes++;
				});
				view.upgradeSchema();
				assert.deepEqual(view.schemaVersion.stored, viewConfig.schemaVersion);
				assert.equal(view.root, 5);
				assert.equal(changes, 1);
				view.upgradeSchema();
				assert.equal(changes, 1);
				unsubscribe();
				view.dispose();
			});
		}
	});

	describe("schema hash telemetry", () => {
		it("logs the initialization hash without an expected hash", () => {
			const logger = createMockLoggerExt();
			const tree = createIndependentTreeAlpha({ logger });
			const view = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: schema.number,
					schemaIdentity: identifySchemaWithHash(),
				}),
			);

			view.initialize(5);

			const events = logger
				.events()
				.filter((event) => event.eventName.endsWith("SchemaInitialized"));
			assert.equal(events.length, 1);
			assert.deepEqual(events[0]?.schemaHash, {
				value: computeSchemaHash(schema.number),
				tag: TelemetryDataTag.SchemaArtifact,
			});
			view.dispose();
		});

		it("logs the upgrade target hash but not no-op upgrades", () => {
			const logger = createMockLoggerExt();
			const tree = createIndependentTreeAlpha({ logger });
			const initialView = tree.viewWith(config);
			initialView.initialize(5);
			initialView.dispose();
			const upgradedSchema = [schema.number, schema.string];
			const view = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: upgradedSchema,
					schemaIdentity: identifySchemaWithHash(),
				}),
			);

			view.upgradeSchema();
			view.upgradeSchema();

			const events = logger
				.events()
				.filter((event) => event.eventName.endsWith("SchemaUpgraded"));
			assert.equal(events.length, 1);
			assert.deepEqual(events[0]?.schemaHash, {
				value: computeSchemaHash(upgradedSchema),
				tag: TelemetryDataTag.SchemaArtifact,
			});
			view.dispose();
		});

		/**
		 * V1 enables strings; V2 stages strings and null but selects only null for its upgrade.
		 * V2's construction check must use its view and policy, while upgrade telemetry must include the retained strings.
		 * A repeated upgrade must not emit another event.
		 */
		it("logs retained staged types in the upgrade target hash", () => {
			const logger = createMockLoggerExt();
			const tree = createIndependentTreeAlpha({ logger });
			const schemaV1 = schema.required([schema.number, schema.string]);
			const viewV1 = tree.viewWith(new TreeViewConfiguration({ schema: schemaV1 }));
			viewV1.initialize("retained string");
			viewV1.dispose();

			const stagedString = schema.staged(schema.string);
			const stagedNull = schema.staged(schema.null);
			const schemaV2 = schema.required(
				schema.types([schema.number, stagedString, stagedNull]),
			);
			const nullUpgrade = stagedNull.metadata.stagedSchemaUpgrade;
			assert(nullUpgrade !== undefined);
			const policy = StagedSchemaUpgradePolicy.enabledStagedUpgrades(nullUpgrade);
			const configuredHash = computeSchemaHash(schemaV2, policy);
			const targetHash = computeSchemaHash([schema.number, schema.string, schema.null]);
			assert.notEqual(configuredHash, targetHash);

			// The expected hash describes newly initialized V2 documents, not this document's stored history.
			const viewV2 = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: schemaV2,
					stagedUpgradePolicy: policy,
					schemaIdentity: identifySchemaWithHash({ expectedHash: configuredHash }),
				}),
			);
			viewV2.upgradeSchema();
			assert.equal(viewV2.root, "retained string");
			viewV2.root = null;
			viewV2.upgradeSchema();

			const events = logger
				.events()
				.filter((event) => event.eventName.endsWith("SchemaUpgraded"));
			assert.equal(events.length, 1);
			assert.deepEqual(events[0]?.schemaHash, {
				value: targetHash,
				tag: TelemetryDataTag.SchemaArtifact,
			});
			viewV2.dispose();
		});

		it("does not log hashes without schema identity", () => {
			const logger = createMockLoggerExt();
			const tree = createIndependentTreeAlpha({ logger });
			const initialView = tree.viewWith(config);
			initialView.initialize(5);
			initialView.dispose();
			const view = tree.viewWith(configGeneralized);
			view.upgradeSchema();

			assert.equal(
				logger
					.events()
					.filter(
						(event) =>
							event.eventName.endsWith("SchemaInitialized") ||
							event.eventName.endsWith("SchemaUpgraded"),
					).length,
				0,
			);
			view.dispose();
		});

		it("increases versions while retaining staged types and skips repeated upgrades", () => {
			const logger = createMockLoggerExt();
			const tree = createIndependentTreeAlpha({ logger });
			const original = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: [schema.number, schema.string],
					schemaIdentity: identifySchemaWithHash({ schemaVersion: 1 }),
				}),
			);
			original.initialize("retained string");
			original.dispose();

			const stagedSchema = schema.types([schema.number, schema.staged(schema.string)]);
			const view = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: stagedSchema,
					schemaIdentity: identifySchemaWithHash({
						expectedHash: computeSchemaHash(schema.number),
						schemaVersion: 2,
					}),
				}),
			);
			assert.equal(view.compatibility.canUpgrade, true);
			view.upgradeSchema();
			assert.equal(view.root, "retained string");
			assert.deepEqual(asAlpha(view).schemaVersion.stored, new Map([["schemaVersion", 2]]));
			view.upgradeSchema();

			const events = logger
				.events()
				.filter((event) => event.eventName.endsWith("SchemaUpgraded"));
			assert.equal(events.length, 1);
			assert.deepEqual(events[0]?.schemaHash, {
				value: computeSchemaHash([schema.number, schema.string]),
				tag: TelemetryDataTag.SchemaArtifact,
			});
			view.dispose();
		});
	});

	describe("initialize", () => {
		it("does not offer initialization after reopening an empty optional root", () => {
			const tree = createIndependentTreeAlpha();
			const emptyConfig = new TreeViewConfiguration({ schema: schema.optional([]) });
			const initial = tree.viewWith(emptyConfig);
			initial.initialize(undefined);
			initial.dispose();

			// There are no nodes, but the optional root field is stored schema.
			const reopened = tree.viewWith(emptyConfig);
			assert.equal(reopened.compatibility.canView, true);
			assert.equal(reopened.compatibility.canInitialize, false);
			assert.equal(reopened.root, undefined);
			reopened.dispose();
		});

		it("rejects replacing an initialized empty root through a different view schema", () => {
			const tree = createIndependentTreeAlpha();
			const initial = tree.viewWith(
				new TreeViewConfiguration({ schema: schema.optional([]) }),
			);
			initial.initialize(undefined);
			initial.dispose();

			// The absence of node definitions does not permit a second view to replace the document.
			const replacement = tree.viewWith(config);
			assert.throws(
				() => replacement.initialize(5),
				validateUsageError(/initialized more than once/),
			);
		});

		it("Initialize document", () => {
			const emptyContent = {
				schema: new TreeStoredSchemaRepository(),
				initialTree: undefined,
			};
			const checkout = checkoutWithContent(emptyContent);
			const view = new SchematizingSimpleTreeView(
				checkout,
				config,
				new MockNodeIdentifierManager(),
			);

			assert.equal(view.compatibility.canView, false);
			assert.equal(view.compatibility.canUpgrade, false);
			assert.equal(view.compatibility.canInitialize, true);

			view.initialize(5);
			assert.equal(view.root, 5);
		});

		it("allows retry on the same view after initial content fails validation", () => {
			const view = new TestTreeProviderLite().trees[0].viewWith(config);
			assert.throws(
				// @ts-expect-error -- A JavaScript caller can supply a string for a number root.
				() => view.initialize("not a number"),
				validateUsageError(/./),
			);
			assert.equal(view.compatibility.canInitialize, true);
			view.initialize(5);
			assert.equal(view.root, 5);
			view.dispose();
		});

		it("keeps the existing content and view usable after a second initialization attempt", () => {
			const view = new TestTreeProviderLite().trees[0].viewWith(config);
			view.initialize(5);

			assert.throws(
				() => view.initialize(10),
				validateUsageError(/initialized more than once/),
			);
			assert.equal(view.root, 5);
			view.root = 6;
			assert.equal(view.root, 6);
			view.dispose();
		});

		it("still breaks the checkout if an error escapes the initialization edit", () => {
			const view = new TestTreeProviderLite().trees[0].viewWith(config);
			const failure = new Error("initial root notification failed");

			// rootChanged fires inside the schema edit, after validation has succeeded.
			view.events.on("rootChanged", () => {
				throw failure;
			});
			assert.throws(
				() => view.initialize(5),
				(error) => error === failure,
			);
			assert.throws(() => view.root, validateUsageError(/invalid state by another error/));
		});

		{
			const emptyContent = {
				schema: new TreeStoredSchemaRepository(),
				initialTree: undefined,
			};
			class SimpleTestObject extends schema.object("TestObject", {
				content: schema.number,
			}) {}
			const configNode = new TreeViewConfiguration({ schema: SimpleTestObject });
			it("Initialize node", () => {
				const checkout = checkoutWithContent(emptyContent);
				const view = new SchematizingSimpleTreeView(
					checkout,
					configNode,
					new MockNodeIdentifierManager(),
				);

				assert.equal(view.compatibility.canView, false);
				assert.equal(view.compatibility.canUpgrade, false);
				assert.equal(view.compatibility.canInitialize, true);

				view.initialize({ content: 5 });
				assert.equal(view.root.content, 5);
			});
			it("Initialize node with hydration", () => {
				const checkout = checkoutWithContent(emptyContent);
				const view = new SchematizingSimpleTreeView(
					checkout,
					configNode,
					new MockNodeIdentifierManager(),
				);

				assert.equal(view.compatibility.canView, false);
				assert.equal(view.compatibility.canUpgrade, false);
				assert.equal(view.compatibility.canInitialize, true);

				const node = new SimpleTestObject({ content: 5 });
				assert.equal(Tree.status(node), TreeStatus.New);
				view.initialize(node);
				assert.equal(view.root, node);
				assert.equal(Tree.status(node), TreeStatus.InDocument);
			});
		}

		for (const additionalAsserts of [true, false]) {
			for (const enableSchemaValidation of [true, false]) {
				it(`Initialize invalid content: enableSchemaValidation: ${enableSchemaValidation}, additionalAsserts: ${additionalAsserts}`, () => {
					class Root extends schema.object("Root", {
						content: schema.number,
					}) {}

					const config2 = new TreeViewConfiguration({
						schema: Root,
						enableSchemaValidation,
					});

					const view = getView(config2, {
						forest: additionalAsserts ? ForestTypeExpensiveDebug : ForestTypeReference,
					});

					const root = new Root({ content: 5 });

					const inner = getKernel(root).getInnerNode();
					const field = inner.getBoxed(brand("content"));
					const child = field.boxedAt(0) ?? assert.fail("Expected child");
					assert(child instanceof UnhydratedFlexTreeNode);

					// Modify the tree so that it is out of schema.
					// The public API is supposed to prevent out of schema trees (other than staged allowed types),
					// so this hack using internal APIs is needed a workaround to test the additional schema validation layer.
					// In production cases this extra validation exists to help prevent corruption when bugs
					// allow invalid data through the public API.
					(child.data as Mutable<typeof child.data>).value = "invalid value";

					// Attempt to initialize with invalid content.
					// Currently src/simple-tree/prepareForInsertion.ts has `validateSchema` unconditionally enabled, so this is detected regardless of the value of `enableSchemaValidation`.
					assert.throws(
						() => view.initialize(root),
						validateUsageError(/Tree does not conform to schema./),
					);

					assert.equal(view.compatibility.canInitialize, true);
					view.initialize({ content: 5 });
					assert.equal(view.root.content, 5);
				});

				it(`Initialize invalid content: staged allowed type with enableSchemaValidation: ${enableSchemaValidation}, additionalAsserts: ${additionalAsserts}`, () => {
					class StagedSchema extends schema.arrayAlpha(
						"TestArray",
						SchemaFactoryAlpha.types([
							SchemaFactoryAlpha.number,
							SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
						]),
					) {}

					const emptyContent = {
						schema: new TreeStoredSchemaRepository(),
						initialTree: undefined,
					};
					const checkout = checkoutWithContent(emptyContent);
					const view = new SchematizingSimpleTreeView(
						checkout,
						new TreeViewConfiguration({ schema: StagedSchema }),
						new MockNodeIdentifierManager(),
					);

					const { compatibility } = view;
					assert.equal(compatibility.canView, false);
					assert.equal(compatibility.canUpgrade, false);
					assert.equal(compatibility.canInitialize, true);

					assert.throws(
						() => view.initialize([5, "test"]),
						validateUsageError(/Tree does not conform to schema./),
					);
				});
			}
		}
	});

	it("Broken state", () => {
		const emptyContent = {
			schema: emptySchema,
			initialTree: undefined,
		};
		const checkout = checkoutWithContent(emptyContent);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);

		// Put into broken state by trying incompatible upgrade
		assert.throws(() => view.upgradeSchema(), validateUsageError(/cannot be upgraded/));

		assert.throws(
			() => view.initialize(5),
			validateUsageError(/invalid state by another error/),
		);
		assert.throws(
			() => view.upgradeSchema(),
			validateUsageError(/invalid state by another error/),
		);
		assert.throws(() => view.root, validateUsageError(/invalid state by another error/));
	});

	const getChangeData = <T extends ImplicitFieldSchema>(
		view: SchematizingSimpleTreeView<T>,
	) => {
		return view.compatibility.canView
			? view.root
			: `SchemaCompatibilityStatus canView: ${view.compatibility.canView} canUpgrade: ${view.compatibility.canUpgrade}`;
	};

	it("Open and close existing document", () => {
		const checkout = checkoutWithInitialTree(config, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);

		// The stored schema already matches this view, so its root is available.
		assert.equal(view.compatibility.canView, true);
		const root = view.root;
		assert.equal(root, 5);
		const log: [string, unknown][] = [];
		const unsubscribe = view.events.on("schemaChanged", () =>
			log.push(["schemaChanged", getChangeData(view)]),
		);
		const unsubscribe2 = view.events.on("rootChanged", () =>
			log.push(["rootChanged", view.root]),
		);

		// Should be a no op since not in an error state;
		view.upgradeSchema();

		view.dispose();
		assert.throws(
			() => view.root,
			(e) => e instanceof UsageError,
		);

		unsubscribe();
		unsubscribe2();

		assert.deepEqual(log, []);
	});

	it("Modify root", () => {
		const checkout = checkoutWithInitialTree(config, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);
		view.events.on("schemaChanged", () => log.push(["schemaChanged", getChangeData(view)]));
		view.events.on("rootChanged", () => log.push(["rootChanged", getChangeData(view)]));
		assert.equal(view.root, 5);
		const log: [string, unknown][] = [];

		view.root = 6;

		assert.deepEqual(log, [["rootChanged", 6]]);
	});

	it("Modify root to undefined", () => {
		const config2 = new TreeViewConfiguration({
			schema: SchemaFactory.optional(schema.number),
		});
		const checkout = checkoutWithInitialTree(config2, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config2,
			new MockNodeIdentifierManager(),
		);
		view.events.on("schemaChanged", () => log.push(["schemaChanged", getChangeData(view)]));
		view.events.on("rootChanged", () => log.push(["rootChanged", getChangeData(view)]));
		assert.equal(view.root, 5);
		const log: [string, unknown][] = [];

		view.root = undefined;

		assert.deepEqual(log, [["rootChanged", undefined]]);
	});

	it("Schema becomes un-upgradeable then exact match again", () => {
		const checkout = checkoutWithInitialTree(config, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);
		assert.equal(view.root, 5);
		const log: [string, unknown][] = [];
		view.events.on("schemaChanged", () => log.push(["schemaChanged", getChangeData(view)]));

		// Modify schema to invalidate view
		checkout.updateSchema(toUpgradeSchema([schema.number, schema.string]));

		assert.deepEqual(log, [
			["schemaChanged", "SchemaCompatibilityStatus canView: false canUpgrade: false"],
		]);
		log.length = 0;

		// The number-only view cannot read stored strings, and an upgrade cannot remove that allowed type.
		assert.equal(view.compatibility.canUpgrade, false);
		assert.equal(view.compatibility.canView, false);

		assert.throws(
			() => view.upgradeSchema(),
			(e) => e instanceof UsageError,
		);
		view.breaker.clearError();
		// Modify schema to be compatible again
		checkout.updateSchema(toUpgradeSchema([schema.number]), true);

		// Restoring the number-only schema permits viewing and upgrading again.
		assert.equal(view.compatibility.canUpgrade, true);
		assert.equal(view.compatibility.canView, true);

		assert.deepEqual(log, [["schemaChanged", 5]]);
		assert.equal(view.root, 5);
		view.dispose();
	});

	it("Open document whose stored schema has additional optional fields", () => {
		// This sort of scenario might be reasonably encountered when an "older" version of an application opens
		// up a document that has been created and/or edited by a "newer" version of an application (which has
		// expanded the schema to include more information).
		const factory = new SchemaFactoryBeta(undefined);
		class PersonGeneralized extends factory.object("Person", {
			name: factory.string,
			age: factory.number,
			address: factory.optional(factory.string),
		}) {}
		class PersonSpecific extends factory.object(
			"Person",
			{
				name: factory.string,
				age: factory.number,
			},
			{ allowUnknownOptionalFields: true },
		) {}

		const personConfig = new TreeViewConfiguration({
			schema: PersonSpecific,
		});
		const personConfigGeneralied = new TreeViewConfiguration({
			schema: PersonGeneralized,
		});
		const checkout = checkoutWithInitialTree(
			personConfigGeneralied,
			new PersonGeneralized({ name: "Alice", age: 42, address: "123 Main St" }),
		);
		const viewSpecific = new SchematizingSimpleTreeView(
			checkout,
			personConfig,
			new MockNodeIdentifierManager(),
		);

		// The unknown optional address field permits viewing and is retained by upgrades.
		assert.equal(viewSpecific.compatibility.canView, true);
		assert.equal(viewSpecific.compatibility.canUpgrade, true);

		// The document is already initialized, and the unknown address field does not prevent viewing.
		assert.equal(viewSpecific.compatibility.canInitialize, false);
		assert.equal(viewSpecific.compatibility.discrepancies, undefined);
		assert.deepEqual(viewSpecific.compatibility.toleratedDiscrepancies, [
			{
				mismatch: "fieldKind",
				location: { nodeType: "Person", fieldKey: "address" },
				view: "Forbidden",
				stored: "Optional",
				reason:
					'Can view field "address" of node type "Person": the view permits no children, but the stored schema permits zero or one child.',
			},
		]);

		assert.equal(Object.keys(viewSpecific.root).length, 2);
		assert.equal(Object.entries(viewSpecific.root).length, 2);
		assert.equal(viewSpecific.root.name, "Alice");
		assert.equal(viewSpecific.root.age, 42);

		viewSpecific.dispose();
		const viewGeneralized = new SchematizingSimpleTreeView(
			checkout,
			personConfigGeneralied,
			new MockNodeIdentifierManager(),
		);

		// This view includes address, so it can read and upgrade without changing the stored schema.
		assert.equal(viewGeneralized.compatibility.canView, true);
		assert.equal(viewGeneralized.compatibility.canUpgrade, true);

		// Reopening the document does not permit initialization or introduce viewing discrepancies.
		assert.equal(viewGeneralized.compatibility.canInitialize, false);
		assert.equal(viewGeneralized.compatibility.discrepancies, undefined);
		assert.equal(Object.keys(viewGeneralized.root).length, 3);
		assert.equal(Object.entries(viewGeneralized.root).length, 3);
		assert.equal(viewGeneralized.root.name, "Alice");
		assert.equal(viewGeneralized.root.age, 42);
		assert.equal(viewGeneralized.root.address, "123 Main St");
	});

	it("Calling moveToEnd on a more specific schema preserves a node's optional fields that were unknown to that schema", () => {
		const factorySpecific = new SchemaFactoryBeta(undefined);
		const factoryGeneral = new SchemaFactoryBeta(undefined);
		class PersonGeneralized extends factorySpecific.object("Person", {
			name: factoryGeneral.string,
			age: factoryGeneral.number,
			address: factoryGeneral.optional(factoryGeneral.string),
		}) {}
		class PersonSpecific extends factorySpecific.object(
			"Person",
			{
				name: factorySpecific.string,
				age: factorySpecific.number,
			},
			{ allowUnknownOptionalFields: true },
		) {}

		const peopleConfig = new TreeViewConfiguration({
			schema: factorySpecific.array(PersonSpecific),
		});
		const peopleGeneralizedConfig = new TreeViewConfiguration({
			schema: factoryGeneral.array(PersonGeneralized),
		});
		const checkout = checkoutWithInitialTree(peopleGeneralizedConfig, [
			new PersonGeneralized({ name: "Alice", age: 42, address: "123 Main St" }),
			new PersonGeneralized({ name: "Bob", age: 24 }),
		]);
		const viewSpecific = new SchematizingSimpleTreeView(
			checkout,
			peopleConfig,
			new MockNodeIdentifierManager(),
		);

		// Unknown optional fields permit viewing and moving people, and upgrades retain address.
		assert.equal(viewSpecific.compatibility.canView, true);
		assert.equal(viewSpecific.compatibility.canUpgrade, true);

		// The document is already initialized, and the unknown field does not prevent viewing.
		assert.equal(viewSpecific.compatibility.canInitialize, false);
		assert.equal(viewSpecific.compatibility.discrepancies, undefined);
		assert.deepEqual(viewSpecific.compatibility.toleratedDiscrepancies, [
			{
				mismatch: "fieldKind",
				location: { nodeType: "Person", fieldKey: "address" },
				view: "Forbidden",
				stored: "Optional",
				reason:
					'Can view field "address" of node type "Person": the view permits no children, but the stored schema permits zero or one child.',
			},
		]);

		viewSpecific.root.moveRangeToEnd(0, 1);

		// To the view that doesn't have "address" in its schema, the node appears as if it doesn't
		// have an address...
		assert.equal(Object.keys(viewSpecific.root[1]).length, 2);
		assert.equal(viewSpecific.root[1].name, "Alice");
		assert.equal(viewSpecific.root[1].age, 42);
		viewSpecific.dispose();

		const viewGeneralized = new SchematizingSimpleTreeView(
			checkout,
			peopleGeneralizedConfig,
			new MockNodeIdentifierManager(),
		);

		// The full schema still matches after the move, so viewing and upgrading remain permitted.
		assert.equal(viewGeneralized.compatibility.canView, true);
		assert.equal(viewGeneralized.compatibility.canUpgrade, true);

		// The move neither resets initialization nor introduces viewing discrepancies.
		assert.equal(viewGeneralized.compatibility.canInitialize, false);
		assert.equal(viewGeneralized.compatibility.discrepancies, undefined);

		// ...however, despite that client making an edit to Alice, the field is preserved via the move APIs.
		assert.equal(Object.keys(viewGeneralized.root[1]).length, 3);
		assert.equal(viewGeneralized.root[1].name, "Alice");
		assert.equal(viewGeneralized.root[1].age, 42);
		assert.equal(viewGeneralized.root[1].address, "123 Main St");
	});

	describe("unknownFieldSchemas", () => {
		const factoryNew = new SchemaFactoryAlpha("unknownFieldSchemas");
		class ChildNew extends factoryNew.object("Child", { x: factoryNew.number }) {}
		class ExtraNew extends factoryNew.object("Extra", { y: factoryNew.number }) {}
		class ParentNew extends factoryNew.object("Parent", {
			child: ChildNew,
			known: factoryNew.optional(factoryNew.string, { key: "knownKey" }),
			// The stored key of this unknown field matches the property key of a known field.
			unknownLeaf: factoryNew.optional(factoryNew.string, { key: "known" }),
			unknownTypeNode: factoryNew.optional(ExtraNew),
		}) {}

		const factoryOld = new SchemaFactoryAlpha("unknownFieldSchemas");
		class ChildOld extends factoryOld.object("Child", { x: factoryOld.number }) {}
		class ParentOld extends factoryOld.object(
			"Parent",
			{ child: ChildOld, known: factoryOld.optional(factoryOld.string, { key: "knownKey" }) },
			{ allowUnknownOptionalFields: true },
		) {}

		const configNew = new TreeViewConfiguration({ schema: ParentNew });
		const configOld = new TreeViewConfiguration({ schema: ParentOld });

		/**
		 * Gets the expected simple schema of an unknown optional field with `storedKey` that allows `types`.
		 */
		function optionalField(storedKey: string, ...types: string[]): unknown {
			return {
				kind: FieldKind.Optional,
				storedKey,
				simpleAllowedTypes: new Map(types.map((type) => [type, { isStaged: undefined }])),
				metadata: {},
				persistedMetadata: undefined,
			};
		}

		/**
		 * Gets a view of a document with `ParentNew` content, using the older schema.
		 */
		function viewWithUnknownOptionalFields() {
			const view = testDocumentIndependentView({
				ambiguous: false,
				schema: ParentOld,
				schemaData: toInitialSchema(ParentNew),
				treeFactory: () =>
					jsonableTreeFromFieldCursor(
						fieldCursorFromInsertable(
							ParentNew,
							new ParentNew({ child: new ChildNew({ x: 1 }), unknownLeaf: "unknown" }),
						),
					),
			});
			assert.equal(view.compatibility.canView, true);
			return view;
		}

		it("is not empty only for test documents with unknown optional field schema", () => {
			for (const testCase of testDocuments) {
				const view = testDocumentIndependentView(testCase);
				assert.equal(
					(view.unknownFieldSchemas?.size ?? 0) > 0,
					testCase.hasUnknownOptionalFieldSchema === true,
					testCase.name,
				);
			}
		});

		it("includes the unknown fields of each object schema, keyed by stored key", () => {
			// `unknownTypeNode` is included even though it has no content.
			assert.deepEqual(
				viewWithUnknownOptionalFields().unknownFieldSchemas,
				new Map([
					[
						ParentOld,
						new Map([
							["known", optionalField("known", "com.fluidframework.leaf.string")],
							[
								"unknownTypeNode",
								optionalField("unknownTypeNode", "unknownFieldSchemas.Extra"),
							],
						]),
					],
				]),
			);
		});

		it("is available from the context of a hydrated node", () => {
			const view = viewWithUnknownOptionalFields();
			assert(isTreeNode(view.root));
			const context = TreeAlpha.context(view.root);
			assert.deepEqual([...(context.unknownFieldSchemas?.keys() ?? [])], [ParentOld]);
		});

		it("is undefined for unhydrated nodes", () => {
			const node = new ParentOld({ child: new ChildOld({ x: 1 }) });
			assert.equal(TreeAlpha.context(node).unknownFieldSchemas, undefined);
		});

		it("updates when another client adds an optional field", () => {
			const provider = new TestTreeProviderLite(2);
			const viewOld = provider.trees[0].viewWith(configOld);
			viewOld.initialize(new ParentOld({ child: new ChildOld({ x: 1 }) }));
			provider.synchronizeMessages();
			const before = asAlpha(viewOld).unknownFieldSchemas;
			assert.deepEqual(before, new Map());
			// The value is reused until the stored schema changes.
			assert.equal(asAlpha(viewOld).unknownFieldSchemas, before);

			const viewNew = provider.trees[1].viewWith(configNew);
			assert.equal(viewNew.compatibility.canUpgrade, true);
			viewNew.upgradeSchema();
			provider.synchronizeMessages();

			assert.equal(viewOld.compatibility.canView, true);
			const after = asAlpha(viewOld).unknownFieldSchemas;
			assert.notEqual(after, before);
			assert.deepEqual(
				[...(after?.get(ParentOld)?.keys() ?? [])],
				["known", "unknownTypeNode"],
			);
		});
	});

	describe("upgradeSchema", () => {
		const builder = new SchemaFactory("test");
		const root = builder.number;

		const schemaGeneralized = builder.optional([root, builder.string]);
		const schemaValueRoot = [root, builder.string];

		// Schema for tree that must always be empty.
		const emptyViewSchema = builder.optional([]);

		it("upgrades a V1 tree for a V2 client even when both schemas allow the same content", () => {
			// V1 declares Pending, but its required reason has no enabled type.
			// A V1 tree can therefore store a number, but not a Pending node.
			class PendingV1 extends schema.objectAlpha("Pending", {
				reason: schema.required(schema.types([schema.staged(schema.string)])),
			}) {}
			const tree = createIndependentTreeAlpha();
			const v1View = tree.viewWith(
				new TreeViewConfiguration({ schema: [schema.number, PendingV1] }),
			);
			v1View.initialize(42);
			v1View.dispose();

			// V2 adds retryCount to the same Pending type without enabling strings for reason.
			class PendingV2 extends schema.objectAlpha("Pending", {
				reason: schema.required(schema.types([schema.staged(schema.string)])),
				retryCount: schema.optional(schema.number),
			}) {}

			// A V2 client opens the existing V1 tree. Its view expects the stored schema to declare
			// retryCount even though the tree contains only the number 42.
			const v2View = tree.viewWith(
				new TreeViewConfiguration({ schema: [schema.number, PendingV2] }),
			);
			assert.equal(v2View.compatibility.canView, false);
			assert.equal(v2View.compatibility.canUpgrade, true);

			// The upgrade must make the view usable without changing the stored value.
			v2View.upgradeSchema();
			assert.equal(v2View.compatibility.canView, true);
			assert.equal(v2View.root, 42);
			v2View.dispose();
		});

		it("compatible empty schema", () => {
			const view = testDocumentIndependentView({
				ambiguous: false,
				schema: emptyViewSchema,
				schemaData: emptySchema,
				treeFactory: () => [],
			});

			view.events.on("rootChanged", () => assert.fail());
			view.events.on("schemaChanged", () => assert.fail());

			// Both schemas permit only an empty root, so viewing is safe and upgrading is a no-op.
			assert(view.compatibility.canView);
			assert(view.compatibility.canUpgrade);
			view.upgradeSchema();
		});

		it("compatible: upgrade optional root", () => {
			const view = testDocumentIndependentView({
				ambiguous: false,
				schema: schemaGeneralized,
				schemaData: emptySchema,
				treeFactory: () => [],
			});

			view.upgradeSchema();
			const reference = checkoutWithContent({
				schema: toInitialSchema(schemaGeneralized),
				initialTree: fieldJsonCursor([]),
			});
			validateViewConsistency(reference, view.checkout);
		});

		it("incompatible: empty to required root", () => {
			const view = testDocumentIndependentView({
				ambiguous: false,
				schema: schemaValueRoot,
				schemaData: emptySchema,
				treeFactory: () => [],
			});

			// An empty document cannot satisfy a required root, and a schema-only upgrade cannot create one.
			assert(!view.compatibility.canView);
			assert(!view.compatibility.canUpgrade);

			// Case which doesn't update due to root being required
			assert.throws(() => view.upgradeSchema(), validateUsageError(/cannot be upgraded/));
			assert.throws(() => view.root, validateUsageError(/invalid state by another error/));
		});

		it("update non-empty", () => {
			const view = testDocumentIndependentView({
				ambiguous: false,
				schema: schemaGeneralized,
				schemaData: toInitialSchema(builder.number),
				treeFactory: () => [
					{ type: brand(SchemaFactory.number.identifier), value: 5, fields: {} },
				],
			});

			const updatedCheckout = checkoutWithContent({
				schema: toInitialSchema(schemaGeneralized),
				initialTree: fieldJsonCursor([5]),
			});

			// The view permits strings and an empty root, so the number-only stored schema must first be relaxed.
			assert(!view.compatibility.canView);
			assert(view.compatibility.canUpgrade);

			view.upgradeSchema();
			validateViewConsistency(view.checkout, updatedCheckout);
		});
	});

	it("Open upgradable document, then upgrade schema", () => {
		const checkout = checkoutWithInitialTree(config, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			configGeneralized,
			new MockNodeIdentifierManager(),
		);
		const log: [string, unknown][] = [];
		view.events.on("rootChanged", () => log.push(["rootChanged", getChangeData(view)]));

		// The view adds strings to the allowed root types, requiring a schema upgrade before viewing.
		assert.equal(view.compatibility.canView, false);
		assert.equal(view.compatibility.canUpgrade, true);
		assert.deepEqual(view.compatibility.upgrade, { isCompatible: true });
		assert.deepEqual(view.compatibility.discrepancies, [
			{
				mismatch: "allowedTypes",
				location: "root",
				view: ["com.fluidframework.leaf.string"],
				stored: [],
				reason:
					'Cannot view the root field: the view allows node types ["com.fluidframework.leaf.string"] that the stored schema does not allow.',
			},
		]);
		assert.throws(
			() => view.root,
			(error) => {
				assert(error instanceof UsageError);
				assert.equal(
					error.message,
					"TreeView.root is unavailable because the view schema is incompatible with the stored schema. The stored schema can be upgraded; call TreeView.upgradeSchema() before reading or writing TreeView.root.",
				);
				assert.deepEqual(error.getTelemetryProperties().schemaViewIncompatibilityDetails, {
					tag: TelemetryDataTag.SchemaArtifact,
					value: JSON.stringify([
						{
							mismatch: "allowedTypes",
							location: "root",
							view: ["com.fluidframework.leaf.string"],
							stored: [],
							reason:
								'Cannot view the root field: the view allows node types ["com.fluidframework.leaf.string"] that the stored schema does not allow.',
						},
					]),
				});
				return true;
			},
		);

		view.upgradeSchema();

		assert.deepEqual(log, [["rootChanged", 5]]);

		// The upgrade enables strings, making the root available and clearing the viewing discrepancies.
		assert.equal(view.compatibility.canView, true);
		assert.equal(view.compatibility.discrepancies, undefined);
		assert.deepEqual(view.compatibility.upgrade, { isCompatible: true });
		assert.equal(view.root, 5);
	});

	it("Attempt to open document using view schema that is incompatible due to being too strict compared to the stored schema", () => {
		const checkout = checkoutWithInitialTree(configGeneralized, 6);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);

		// The stored schema allows strings that this view cannot read, and upgrading cannot remove that type.
		assert.equal(view.compatibility.canView, false);
		assert.equal(view.compatibility.canUpgrade, false);
		assert.deepEqual(view.compatibility.discrepancies, [
			{
				mismatch: "allowedTypes",
				location: "root",
				view: [],
				stored: ["com.fluidframework.leaf.string"],
				reason:
					'Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.',
			},
		]);
		assert.throws(
			() => view.root,
			(error) => {
				assert(error instanceof UsageError);
				assert.equal(
					error.message,
					"TreeView.root is unavailable because the view schema is incompatible with the stored schema. The schemas cannot be upgraded automatically. Use a compatible view schema or explicitly migrate the document schema and data.",
				);
				assert.deepEqual(error.getTelemetryProperties().schemaViewIncompatibilityDetails, {
					tag: TelemetryDataTag.SchemaArtifact,
					value: JSON.stringify([
						{
							mismatch: "allowedTypes",
							location: "root",
							view: [],
							stored: ["com.fluidframework.leaf.string"],
							reason:
								'Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.',
						},
					]),
				});
				return true;
			},
		);

		assert.throws(
			() => view.upgradeSchema(),
			(error) => {
				assert(error instanceof UsageError);
				assert(!view.compatibility.upgrade.isCompatible);
				assert.deepEqual(error.getTelemetryProperties().schemaUpgradeIncompatibilityDetails, {
					tag: TelemetryDataTag.SchemaArtifact,
					value: JSON.stringify(view.compatibility.upgrade.incompatibilities),
				});
				return true;
			},
		);
	});

	it("reports upgrade blockers on request when detached content needs an omitted definition", () => {
		class Stored extends schema.object("OnDemand", {
			x: schema.number,
			hidden: schema.optional(schema.number),
		}) {}
		class Viewed extends schema.object(
			"OnDemand",
			{ x: schema.number },
			{ allowUnknownOptionalFields: true },
		) {}
		const checkout = checkoutWithInitialTree(new TreeViewConfiguration({ schema: Stored }), {
			x: 1,
		});
		const initial = toUpgradeSchema(Stored);
		checkout.updateSchema({
			rootFieldSchema: initial.rootFieldSchema,
			nodeSchema: new Map([
				...initial.nodeSchema,
				...toUpgradeSchema(schema.string).nodeSchema,
			]),
		});
		const view = asBeta(
			new SchematizingSimpleTreeView(
				checkout,
				new TreeViewConfiguration({ schema: Viewed }),
				new MockNodeIdentifierManager(),
			),
		);
		const compatibility = view.compatibility;
		assert.equal(compatibility.canView, true);
		assert.equal(compatibility.canUpgrade, false);
		assert.equal(compatibility.view.isCompatible, true);
		assert(!compatibility.upgrade.isCompatible);
		const expected = [
			{
				mismatch: "missingNodeSchema",
				nodeType: schema.string.identifier,
				reason:
					'Cannot upgrade node type "com.fluidframework.leaf.string": its stored definition is missing from the proposed schema.',
			},
		];
		const incompatibilities = compatibility.upgrade.incompatibilities;
		assert.deepEqual(incompatibilities, expected);
		assert.equal(view.compatibility, compatibility);
		assert.equal(view.root.x, 1);
		assert.throws(
			() => view.upgradeSchema(),
			(error) => {
				assert(error instanceof UsageError);
				assert.deepEqual(error.getTelemetryProperties().schemaUpgradeIncompatibilityDetails, {
					tag: TelemetryDataTag.SchemaArtifact,
					value: JSON.stringify(expected),
				});
				return true;
			},
		);
	});

	it("updates upgrade diagnostics when a stored schema change prevents both viewing and upgrading", () => {
		const checkout = checkoutWithInitialTree(config, 5);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);
		const originalCompatibility = view.compatibility;
		assert.equal(originalCompatibility.canView, true);
		assert.equal(originalCompatibility.canUpgrade, true);
		let schemaChanged = false;
		view.events.on("schemaChanged", () => {
			schemaChanged = true;
		});

		checkout.updateSchema(toUpgradeSchema(configGeneralized.schema));

		assert.equal(schemaChanged, true);
		assert.equal(view.compatibility.canView, false);
		assert.equal(view.compatibility.canUpgrade, false);
		assert.notEqual(view.compatibility, originalCompatibility);
		assert(!view.compatibility.upgrade.isCompatible);
		assert.deepEqual(view.compatibility.upgrade.incompatibilities, [
			{
				mismatch: "viewIncompatibleAfterUpgrade",
				reason:
					"Cannot upgrade: the resulting stored schema would still prevent the view from reading or writing the document.",
				incompatibilities: [
					{
						mismatch: "allowedTypes",
						location: "root",
						view: [],
						stored: [schema.string.identifier],
						reason:
							'Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.',
					},
				],
			},
		]);
		assert.equal(originalCompatibility.canView, true);
		assert.equal(originalCompatibility.canUpgrade, true);
		assert.deepEqual(originalCompatibility.upgrade, { isCompatible: true });
	});

	it("computes upgrade incompatibilities from the original schema after schema changes and disposal", () => {
		class Stored extends schema.object("DeferredDisposal", {
			x: schema.number,
			hidden: schema.optional(schema.number),
		}) {}
		class Viewed extends schema.object(
			"DeferredDisposal",
			{ x: schema.number },
			{ allowUnknownOptionalFields: true },
		) {}
		const checkout = checkoutWithInitialTree(new TreeViewConfiguration({ schema: Stored }), {
			x: 5,
		});
		const initial = toUpgradeSchema(Stored);
		checkout.updateSchema({
			rootFieldSchema: initial.rootFieldSchema,
			nodeSchema: new Map([
				...initial.nodeSchema,
				...toUpgradeSchema(schema.string).nodeSchema,
			]),
		});
		const view = new SchematizingSimpleTreeView(
			checkout,
			new TreeViewConfiguration({ schema: Viewed }),
			new MockNodeIdentifierManager(),
		);
		const previous = view.compatibility;
		assert(previous.view.isCompatible);
		assert(!previous.upgrade.isCompatible);

		checkout.updateSchema(toUpgradeSchema([Stored, schema.string]));
		assert.equal(view.compatibility.view.isCompatible, false);
		assert.equal(view.compatibility.upgrade.isCompatible, false);
		assert.notStrictEqual(view.compatibility, previous);
		view.dispose();

		assert.deepEqual(previous.upgrade.incompatibilities, [
			{
				mismatch: "missingNodeSchema",
				nodeType: schema.string.identifier,
				reason:
					'Cannot upgrade node type "com.fluidframework.leaf.string": its stored definition is missing from the proposed schema.',
			},
		]);
	});

	it("Open incompatible document", () => {
		const checkout = checkoutWithInitialTree(configGeneralized, 6);
		const view = new SchematizingSimpleTreeView(
			checkout,
			configGeneralized2,
			new MockNodeIdentifierManager(),
		);

		// The view replaces strings with booleans, so neither viewing nor a non-narrowing upgrade is possible.
		assert.equal(view.compatibility.canView, false);
		assert.equal(view.compatibility.canUpgrade, false);
		const validateIncompatibleSchemaError = (error: unknown): boolean => {
			assert(error instanceof UsageError);
			assert.equal(
				error.message,
				"TreeView.root is unavailable because the view schema is incompatible with the stored schema. The schemas cannot be upgraded automatically. Use a compatible view schema or explicitly migrate the document schema and data.",
			);
			assert.deepEqual(error.getTelemetryProperties().schemaViewIncompatibilityDetails, {
				tag: TelemetryDataTag.SchemaArtifact,
				value: JSON.stringify([
					{
						mismatch: "allowedTypes",
						location: "root",
						view: ["com.fluidframework.leaf.boolean"],
						stored: ["com.fluidframework.leaf.string"],
						reason:
							'Cannot view the root field: the view allows node types ["com.fluidframework.leaf.boolean"] that the stored schema does not allow; the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.',
					},
				]),
			});
			return true;
		};
		assert.throws(() => view.root, validateIncompatibleSchemaError);
		assert.throws(() => {
			view.root = 7;
		}, validateIncompatibleSchemaError);

		assert.throws(
			() => view.upgradeSchema(),
			(e) => e instanceof UsageError,
		);
	});

	it("supports revertibles", () => {
		const checkout = makeTreeFromJsonSequence([]);
		const view = new SchematizingSimpleTreeView(
			checkout,
			config,
			new MockNodeIdentifierManager(),
		);

		const { undoStack, redoStack } = createTestUndoRedoStacks(view.events);

		insert(checkout, 0, "a");
		assert.equal(undoStack.length, 1);
		assert.equal(redoStack.length, 0);

		undoStack.pop()?.revert();
		assert.equal(undoStack.length, 0);
		assert.equal(redoStack.length, 1);
	});

	const schemaFactory = new SchemaFactory(undefined);
	class ChildObject extends schemaFactory.object("ChildObject", {
		content: schemaFactory.number,
	}) {}
	class TestObject extends schemaFactory.object("TestObject", {
		content: schemaFactory.number,
		child: schemaFactory.optional(ChildObject),
	}) {}

	function getTestObjectView(child?: InsertableTypedNode<typeof ChildObject>) {
		const view = getView(new TreeViewConfiguration({ schema: TestObject }));
		view.initialize({
			content: 42,
			child,
		});
		return view;
	}

	it("breaks on error", () => {
		const view = getTestObjectView();
		const node = view.root;
		assert.throws(() => view.breaker.break(new Error("Oh no")));

		assert.throws(() => view.root, validateUsageError(/Oh no/));

		// Ideally this would error, but thats not too important: reads are less dangerous.
		// assert.throws(() => node.content, validateUsageError(/Oh no/));

		// Its important that editing errors when we might be in an invalid state.
		assert.throws(() => {
			node.content = 5;
		}, validateUsageError(/Oh no/));
	});

	describe("events", () => {
		it("schemaChanged", () => {
			const content = {
				schema: toInitialSchema(SchemaFactory.optional([])),
				initialTree: undefined,
			};
			const checkout = checkoutWithContent(content);
			const view = new SchematizingSimpleTreeView(
				checkout,
				new TreeViewConfiguration({ schema: SchemaFactory.optional(SchemaFactory.number) }),
				new MockNodeIdentifierManager(),
			);
			const log: string[] = [];
			view.events.on("schemaChanged", () => log.push("changed"));
			assert.deepEqual(log, []);
			view.upgradeSchema();
			assert.deepEqual(log, ["changed"]);
		});

		it("emits changed events for local edits", () => {
			const view = getView(config);
			view.initialize(1);

			let localChanges = 0;

			const unsubscribe = view.events.on("changed", (data) => {
				if (data.isLocal) {
					localChanges++;
				}
			});

			view.root = 2;
			assert.equal(localChanges, 1);
			unsubscribe();
		});

		it("does not emit changed events for rebases", () => {
			const stringArraySchema = schema.array([schema.string]);
			const stringArrayStoredSchema = toInitialSchema(stringArraySchema);
			const stringArrayContent = {
				schema: stringArrayStoredSchema,
				initialTree: fieldCursorFromInsertable(stringArraySchema, ["a", "b", "c"]),
			};
			const checkout = checkoutWithContent(stringArrayContent);
			const main = new SchematizingSimpleTreeView(
				checkout,
				new TreeViewConfiguration({ schema: stringArraySchema }),
				new MockNodeIdentifierManager(),
			);
			const branch = main.fork();
			const mainRoot = main.root;
			const branchRoot = branch.root;

			mainRoot.insertAt(0, "a");
			assert.deepEqual([...mainRoot], ["a", "a", "b", "c"]);

			let changes = 0;
			branch.events.on("changed", (data) => {
				changes++;
			});

			branch.rebaseOnto(main);
			assert.deepEqual([...branchRoot], ["a", "a", "b", "c"]);
			assert.equal(changes, 0);
		});
	});

	describe("runTransaction", () => {
		it("rejects a fork during a transaction without breaking the view", () => {
			const view = getTestObjectView();
			view.runTransaction(() => {
				view.root.content = 43;
				assert.throws(() => view.fork(), validateUsageError(/pending transaction/));
				view.root.content = 44;
			});
			assert.equal(view.root.content, 44);
			view.fork().dispose();
		});

		describe("transaction callback return values", () => {
			it("implicit success", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
				});
				assert.equal(view.root.content, 43, "The transaction did not commit");
				const expectedResult: TransactionVoidResult = { success: true };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("explicit success", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return { rollback: false };
				});
				assert.equal(view.root.content, 43, "The transaction did not commit");
				const expectedResult: TransactionVoidResult = { success: true };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("rollback", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return { rollback: true };
				});
				assert.equal(view.root.content, 42, "The transaction did not rollback");
				const expectedResult: TransactionVoidResult = { success: false };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("success + user defined value", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return { value: view.root.content };
				});
				assert.equal(view.root.content, 43, "The transaction did not commit");
				const expectedResult: TransactionValueResult<number, undefined> = {
					success: true,
					value: 43,
				};
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("rollback + user defined value", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return { rollback: true, value: view.root.content };
				});
				// The transaction is rolled back. So, the content is reverted to the original value.
				assert.equal(view.root.content, 42, "The transaction did not rollback");
				const expectedResult: TransactionValueResult<undefined, number> = {
					success: false,
					// Note that this is the value that was returned before the transaction was rolled back.
					value: 43,
				};
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("success + preconditions on revert", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return {
						preconditionsOnRevert: [{ type: "nodeInDocument", node: view.root }],
					};
				});
				assert.equal(view.root.content, 43, "The transaction did not commit");
				const expectedResult: TransactionVoidResult = {
					success: true,
				};
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("rollback + preconditions on revert", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return {
						rollback: true,
						preconditionsOnRevert: [{ type: "nodeInDocument", node: view.root }],
					};
				});
				assert.equal(view.root.content, 42, "The transaction did not rollback");
				const expectedResult: TransactionVoidResult = {
					success: false,
				};
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});
		});

		describe("transactions", () => {
			it("runs transactions", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
				});
				assert.equal(view.root.content, 43);
				const expectedResult: TransactionVoidResult = { success: true };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("can be rolled back", () => {
				const view = getTestObjectView();
				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return { rollback: true };
				});
				assert.equal(view.root.content, 42);
				const expectedResult: TransactionVoidResult = { success: false };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);
			});

			it("breaks the view on error", () => {
				const view = getTestObjectView();
				const node = view.root;
				assert.throws(
					() =>
						view.runTransaction(() => {
							view.root.content = 43;
							throw new Error("Oh no");
						}),
					(e) => {
						return e instanceof Error && e.message === "Oh no";
					},
				);
				assert.throws(() => view.root, validateUsageError(/Oh no/));
			});

			it("undoes and redoes entire transaction", () => {
				const view = getTestObjectView();
				const { undoStack, redoStack } = createTestUndoRedoStacks(view.checkout.events);

				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					view.root.content = 44;
				});
				const expectedResult: TransactionVoidResult = { success: true };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);

				assert.equal(view.root.content, 44);
				assert.equal(undoStack.length, 1);
				undoStack[0].revert();
				assert.equal(view.root.content, 42);
				assert.equal(redoStack.length, 1);
				redoStack[0].revert();
				assert.equal(view.root.content, 44);
			});

			it("fails if node existence constraint is already violated", () => {
				const view = getTestObjectView({ content: 42 });
				const childB = view.root.child;
				assert(childB !== undefined);
				// The node given to the constraint is deleted from the document, so the transaction can't possibly succeed even locally/optimistically
				view.root.child = undefined;
				assert.throws(
					() =>
						view.runTransaction(
							() => {
								view.root.content = 43;
							},
							{
								preconditions: [{ type: "nodeInDocument", node: childB }],
							},
						),
					(e) => {
						return (
							e instanceof UsageError &&
							e.message.startsWith(
								`Attempted to add a "nodeInDocument" constraint, but the node is not currently in the document`,
							)
						);
					},
				);
				assert.throws(() => view.root.content, "View should be broken");
			});

			it("respects a violated node existence constraint after sequencing", () => {
				// Create two connected trees with child nodes
				const viewConfig = new TreeViewConfiguration({ schema: TestObject });
				const provider = new TestTreeProviderLite(2);
				const [treeA, treeB] = provider.trees;
				const viewA = treeA.viewWith(viewConfig);
				const viewB = treeB.kernel.viewWith(viewConfig);
				viewA.initialize({
					content: 42,
					child: { content: 42 },
				});
				provider.synchronizeMessages();

				// Tree A removes the child node (this will be sequenced before anything else because the provider sequences ops in the order of submission).
				viewA.root.child = undefined;
				// Tree B runs a transaction to change the root content to 43, but it should only succeed if the child node exists.
				const childB = viewB.root.child;
				assert(childB !== undefined);
				const runTransactionResult = viewB.runTransaction(
					() => {
						viewB.root.content = 43;
					},
					{
						preconditions: [{ type: "nodeInDocument", node: childB }],
					},
				);
				const expectedResult: TransactionVoidResult = { success: true };
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);

				// The transaction does apply optimistically...
				assert.equal(viewA.root.content, 42);
				assert.equal(viewB.root.content, 43);
				// ...but then is rolled back after sequencing because the child node was removed by Tree A.
				provider.synchronizeMessages();
				assert.equal(viewB.root.content, 42);
			});

			/**
			 * This test exercises the precondition on revert constraints API with a representative scenario.
			 * For more in-depth testing of undo precondition constraints, see editing.spec.ts.
			 */
			it("constraint on revert violated by transaction body", () => {
				const view = getTestObjectView({ content: 42 });
				const child = view.root.child;
				assert(child !== undefined);

				// Called by the transaction body. This violates the constraint on revert but the transaction
				// body doesn't know about it.
				const doSomething = () => {
					view.root.child = undefined;
				};
				assert.throws(
					() =>
						view.runTransaction(() => {
							child.content = 43;
							// Simulates a side effect where a code that the transaction calls ends up violating the
							// constraint on revert.
							doSomething();
							return {
								preconditionsOnRevert: [{ type: "nodeInDocument", node: child }],
							};
						}),
					(e) => {
						return (
							e instanceof UsageError &&
							e.message.startsWith(
								`Attempted to add a "nodeInDocument" constraint on revert, but the node is not currently in the document`,
							)
						);
					},
				);
				assert.throws(() => view.root.content, "View should be broken");
			});

			/**
			 * This test exercises the precondition on revert constraints API with a representative scenario.
			 * For more in-depth testing of undo precondition constraints, see editing.spec.ts.
			 */
			it("constraint on revert violated by interim change", () => {
				const view = getTestObjectView({ content: 42 });
				const child = view.root.child;
				assert(child !== undefined);

				const stack = createTestUndoRedoStacks(view.events);

				const runTransactionResult = view.runTransaction(() => {
					view.root.content = 43;
					return {
						preconditionsOnRevert: [{ type: "nodeInDocument", node: child }],
					};
				});
				assert.equal(view.root.content, 43, "The transaction did not succeed");
				const expectedResult: TransactionVoidResult = {
					success: true,
				};
				assert.deepStrictEqual(
					runTransactionResult,
					expectedResult,
					"The runTransaction result is incorrect",
				);

				const changed42To43 = stack.undoStack[0] ?? fail("Missing undo");

				// This change should violate the constraint in the revert
				view.root.child = undefined;

				// This revert should do nothing since its constraint has been violated
				changed42To43.revert();
				assert.equal(view.root.content, 43, "The revert should have been ignored");

				stack.unsubscribe();
			});
		});
	});

	describe("transaction labels", () => {
		it("exposes label via CommitMetadataAlpha during commitApplied", () => {
			const view = getTestObjectView();

			const labels: unknown[] = [];

			view.checkout.events.on("changed", (meta) => {
				labels.push(meta.label);
			});

			const testLabel = "testLabel";
			const runTransactionResult = view.runTransaction(
				() => {
					view.root.content = 0;
				},
				{ label: testLabel },
			);

			// Check that transaction was applied.
			assert.equal(runTransactionResult.success, true);

			// Check that correct label was exposed.
			assert.deepEqual(labels, [testLabel]);
		});

		it("CommitMetadataAlpha.label is undefined for unlabeled transactions", () => {
			const view = getTestObjectView();

			const labels: unknown[] = [];

			view.checkout.events.on("changed", (meta) => {
				labels.push(meta.label);
			});

			const runTransactionResult = view.runTransaction(() => {
				view.root.content = 0;
			});

			// Check that transaction was applied.
			assert.equal(runTransactionResult.success, true);
			assert.equal(view.root.content, 0);

			// Check that correct label was exposed.
			assert.deepEqual(labels, [undefined]);
		});

		it("exposes the correct labels for multiple transactions", () => {
			const view = getTestObjectView();

			const labels: unknown[] = [];

			view.checkout.events.on("changed", (meta) => {
				labels.push(meta.label);
			});

			const testLabel1 = "testLabel1";
			const runTransactionResult1 = view.runTransaction(
				() => {
					view.root.content = 0;
				},
				{ label: testLabel1 },
			);

			// run second transaction with no label
			const runTransactionResult2 = view.runTransaction(() => {
				view.root.content = 1;
			});

			const testLabel3 = "testLabel3";
			const runTransactionResult3 = view.runTransaction(
				() => {
					view.root.content = 2;
				},
				{ label: testLabel3 },
			);
			// Check that transactions were applied.
			assert.equal(runTransactionResult1.success, true);
			assert.equal(runTransactionResult2.success, true);
			assert.equal(runTransactionResult3.success, true);

			// Check that correct label was exposed.
			assert.deepEqual(labels, [testLabel1, undefined, testLabel3]);
		});

		it("nested transactions only expose outer label", () => {
			const view = getTestObjectView();

			const labels: unknown[] = [];

			view.checkout.events.on("changed", (meta) => {
				labels.push(meta.label);
			});

			const outerLabel = "outerLabel";
			const innerLabel1 = "innerLabel1";
			const innerLabel2 = "innerLabel2";

			const runTransactionResult = view.runTransaction(
				() => {
					view.root.content = 1;

					// Nested transaction with different label
					view.runTransaction(
						() => {
							view.root.content = 2;
						},
						{ label: innerLabel1 },
					);

					view.root.content = 3;

					// Another nested transaction with different label
					view.runTransaction(
						() => {
							view.root.content = 4;
						},
						{ label: innerLabel2 },
					);
				},
				{ label: outerLabel },
			);

			// Check that transaction was applied.
			assert.equal(runTransactionResult.success, true);
			assert.equal(view.root.content, 4);

			// Check that only the outer label was exposed, not the inner labels
			assert.deepEqual(labels, [outerLabel]);
		});

		it("separate views maintain independent transaction labels", () => {
			const view1 = getTestObjectView();
			const view2 = getTestObjectView();

			const labels1: unknown[] = [];
			const labels2: unknown[] = [];

			view1.checkout.events.on("changed", (meta) => {
				labels1.push(meta.label);
			});

			view2.checkout.events.on("changed", (meta) => {
				labels2.push(meta.label);
			});

			const label1 = "view1Label";
			const label2 = "view2Label";

			// Start a transaction in view1 with label1
			view1.runTransaction(
				() => {
					view1.root.content = 1;

					// Nested transaction in view2 with label2 (within view1's transaction)
					view2.runTransaction(
						() => {
							view2.root.content = 100;
						},
						{ label: label2 },
					);

					view1.root.content = 2;
				},
				{ label: label1 },
			);

			// Check that view1 only shows its label
			assert.deepEqual(labels1, [label1]);

			// Check that view2 shows its own label (not view1's label)
			assert.deepEqual(labels2, [label2]);
		});

		it("composes a LabelTree from nested transaction labels", () => {
			const view = getTestObjectView();

			let receivedLabels: TransactionLabels | undefined;
			view.checkout.events.on("changed", (meta) => {
				if (meta.isLocal) {
					receivedLabels = meta.labels;
				}
			});

			view.runTransaction(
				() => {
					view.runTransaction(
						() => {
							view.runTransaction(
								() => {
									view.root.content = 1;
								},
								{ label: "deep" },
							);
						},
						{ label: "middle1" },
					);
					view.runTransaction(
						() => {
							view.root.content = 2;
						},
						{ label: "middle2" },
					);
				},
				{ label: "outer" },
			);

			assert(receivedLabels !== undefined, "labels should be captured");
			// Set-based lookups
			assert.equal(receivedLabels.has("outer"), true);
			assert.equal(receivedLabels.has("middle1"), true);
			assert.equal(receivedLabels.has("deep"), true);
			assert.equal(receivedLabels.has("middle2"), true);
			assert.equal(receivedLabels.size, 4);
			// Tree structure
			assert(receivedLabels.tree !== undefined, "tree should be defined");
			assert.equal(receivedLabels.tree.label, "outer");
			assert.equal(receivedLabels.tree.sublabels.length, 2);
			assert.equal(receivedLabels.tree.sublabels[0]?.label, "middle1");
			assert.equal(receivedLabels.tree.sublabels[0]?.sublabels.length, 1);
			assert.equal(receivedLabels.tree.sublabels[0]?.sublabels[0]?.label, "deep");
			assert.equal(receivedLabels.tree.sublabels[1]?.label, "middle2");
			assert.equal(receivedLabels.tree.sublabels[1]?.sublabels.length, 0);
		});

		it("direct (non-transaction) edit from a changed listener throws", () => {
			// Exercises the internal `changed` event. The equivalent guarantee through the public
			// `nodeChanged`/`treeChanged` API is covered in the treeNodeApi tests.
			const view = getTestObjectView();

			view.checkout.events.on("changed", () => {
				view.root.content = view.root.content + 1;
			});

			assert.throws(
				() => (view.root.content = 1),
				validateUsageError("Editing the tree is forbidden during a change event callback"),
			);
		});

		it("creates a single-node LabelTree for a non-nested labeled transaction", () => {
			const view = getTestObjectView();

			let receivedLabels: TransactionLabels | undefined;
			view.checkout.events.on("changed", (meta) => {
				if (meta.isLocal) {
					receivedLabels = meta.labels;
				}
			});

			view.runTransaction(
				() => {
					view.root.content = 42;
				},
				{ label: "single" },
			);

			assert(receivedLabels !== undefined, "labels should be captured");
			assert.equal(receivedLabels.has("single"), true);
			assert.equal(receivedLabels.size, 1);
			assert(receivedLabels.tree !== undefined, "tree should be defined");
			assert.equal(receivedLabels.tree.label, "single");
			assert.equal(receivedLabels.tree.sublabels.length, 0);
		});

		it("labels is an empty set with no tree when no labels are provided", () => {
			const view = getTestObjectView();

			let receivedLabels: TransactionLabels | undefined;
			view.checkout.events.on("changed", (meta) => {
				if (meta.isLocal) {
					receivedLabels = meta.labels;
				}
			});

			view.runTransaction(() => {
				view.runTransaction(() => {
					view.root.content = 99;
				});
			});

			assert(receivedLabels !== undefined, "labels should be captured");
			assert.equal(receivedLabels.size, 0);
			assert.equal(receivedLabels.tree, undefined);
		});

		it("aborted transaction labels are excluded and subsequent siblings are correctly placed", () => {
			const view = getTestObjectView();

			let receivedLabels: TransactionLabels | undefined;
			view.checkout.events.on("changed", (meta) => {
				if (meta.isLocal) {
					receivedLabels = meta.labels;
				}
			});

			view.runTransaction(
				() => {
					// Committed nested transactions — closes happen at multiple levels.
					view.runTransaction(
						() => {
							view.runTransaction(
								() => {
									view.root.content = 1;
								},
								{ label: "deep" },
							);
						},
						{ label: "middle" },
					);
					// Aborted subtree with its own nested commits.
					// After abort, the previously-closed "middle" node is re-exposed on the right spine.
					view.runTransaction(
						() => {
							view.runTransaction(
								() => {
									view.root.content = 2;
								},
								{ label: "abortedInner" },
							);
							return { rollback: true };
						},
						{ label: "abortedOuter" },
					);
					// This transaction runs after the abort. It should be a sibling of "middle"
					// under "outer", not a descendant of "deep".
					view.runTransaction(
						() => {
							view.root.content = 3;
						},
						{ label: "after" },
					);
				},
				{ label: "outer" },
			);

			assert(receivedLabels !== undefined, "labels should be captured");
			// Set-based lookups
			assert.equal(receivedLabels.has("middle"), true);
			assert.equal(receivedLabels.has("deep"), true);
			assert.equal(receivedLabels.has("after"), true);
			assert.equal(receivedLabels.has("abortedOuter"), false);
			assert.equal(receivedLabels.has("abortedInner"), false);
			// Tree structure
			assert(receivedLabels.tree !== undefined, "tree should be defined");
			assert.equal(receivedLabels.tree.label, "outer");
			assert.equal(receivedLabels.tree.sublabels.length, 2);
			assert.equal(receivedLabels.tree.sublabels[0]?.label, "middle");
			assert.equal(receivedLabels.tree.sublabels[0]?.sublabels.length, 1);
			assert.equal(receivedLabels.tree.sublabels[0]?.sublabels[0]?.label, "deep");
			assert.equal(receivedLabels.tree.sublabels[1]?.label, "after");
		});

		it("revert commit inherits the original commit's label", () => {
			const view = getTestObjectView();

			const events: { kind: CommitKind; label: unknown; labels: TransactionLabels }[] = [];
			let revertible: RevertibleAlpha | undefined;
			view.checkout.events.on("changed", (meta, getRevertible) => {
				if (meta.isLocal) {
					events.push({ kind: meta.kind, label: meta.label, labels: meta.labels });
					if (meta.kind === CommitKind.Default) {
						revertible = getRevertible?.();
					}
				}
			});

			const testLabel = "testLabel";
			view.runTransaction(
				() => {
					view.root.content = 1;
				},
				{ label: testLabel },
			);

			assert(revertible !== undefined);
			revertible.revert();

			assert.equal(events.length, 2);
			assert.equal(events[1]?.kind, CommitKind.Undo);
			assert.equal(events[1]?.label, testLabel);
			assert.deepEqual(events[1]?.labels.tree, { label: testLabel, sublabels: [] });
		});

		it("revert of revert reuses the original label tree", () => {
			const view = getTestObjectView();

			const events: { kind: CommitKind; labels: TransactionLabels }[] = [];
			const revertibles: RevertibleAlpha[] = [];
			view.checkout.events.on("changed", (meta, getRevertible) => {
				if (meta.isLocal) {
					events.push({ kind: meta.kind, labels: meta.labels });
					const r = getRevertible?.();
					if (r !== undefined) {
						revertibles.push(r);
					}
				}
			});

			const testLabel = "testLabel";
			view.runTransaction(
				() => {
					view.root.content = 1;
				},
				{ label: testLabel },
			);

			revertibles[0]?.revert(); // undo
			revertibles[1]?.revert(); // redo

			assert.deepEqual(
				events.map((e) => e.kind),
				[CommitKind.Default, CommitKind.Undo, CommitKind.Redo],
			);

			// All three commits share the same label tree — revert-of-revert does not introduce new nesting.
			const expectedTree = { label: testLabel, sublabels: [] };
			assert.deepEqual(events[0]?.labels.tree, expectedTree);
			assert.deepEqual(events[1]?.labels.tree, expectedTree);
			assert.deepEqual(events[2]?.labels.tree, expectedTree);
		});

		it("revert of an unlabeled edit produces empty labels", () => {
			const view = getTestObjectView();

			const events: { kind: CommitKind; label: unknown; labels: TransactionLabels }[] = [];
			let revertible: RevertibleAlpha | undefined;
			view.checkout.events.on("changed", (meta, getRevertible) => {
				if (meta.isLocal) {
					events.push({ kind: meta.kind, label: meta.label, labels: meta.labels });
					if (meta.kind === CommitKind.Default) {
						revertible = getRevertible?.();
					}
				}
			});

			view.runTransaction(() => {
				view.root.content = 1;
			});

			assert(revertible !== undefined);
			revertible.revert();

			assert.equal(events.length, 2);
			assert.equal(events[1]?.kind, CommitKind.Undo);
			assert.equal(events[1]?.label, undefined);
			assert.equal(events[1]?.labels.size, 0);
		});

		it("labelTreeNode is restored if revert apply throws", () => {
			// Verify the finally in `revertRevertible` runs even when `apply` throws.
			// If `labelTreeNode` weren't restored, the next labeled transaction would
			// nest under the leftover state.
			const view = getTestObjectView();

			let revertible: RevertibleAlpha | undefined;
			let lastLabel: unknown;
			view.checkout.events.on("changed", (meta, getRevertible) => {
				if (!meta.isLocal) return;
				if (meta.kind === CommitKind.Default) {
					revertible ??= getRevertible?.();
					lastLabel = meta.label;
				}
				if (meta.kind === CommitKind.Undo) {
					throw new Error("simulated revert failure");
				}
			});

			view.runTransaction(
				() => {
					view.root.content = 1;
				},
				{ label: "first" },
			);
			assert(revertible !== undefined);
			assert.throws(() => revertible?.revert());

			view.runTransaction(
				() => {
					view.root.content = 2;
				},
				{ label: "second" },
			);
			assert.equal(lastLabel, "second");
		});

		it("cloned revertible inherits the original commit's labels", () => {
			const sourceView = getTestObjectView();

			let sourceRevertible: RevertibleAlpha | undefined;
			sourceView.checkout.events.on("changed", (meta, getRevertible) => {
				if (meta.isLocal && meta.kind === CommitKind.Default) {
					sourceRevertible = getRevertible?.();
				}
			});

			const testLabel = "testLabel";
			sourceView.runTransaction(
				() => {
					sourceView.root.content = 1;
				},
				{ label: testLabel },
			);

			// Fork after the labeled commit so the cloned revertible's source commit is reachable on the target.
			const targetView = sourceView.fork();
			let undoLabels: TransactionLabels | undefined;
			targetView.checkout.events.on("changed", (meta) => {
				if (meta.isLocal && meta.kind === CommitKind.Undo) {
					undoLabels = meta.labels;
				}
			});

			assert(sourceRevertible !== undefined);
			sourceRevertible.clone(targetView).revert();

			assert.deepEqual(undoLabels?.tree, { label: testLabel, sublabels: [] });
		});

		it("revert of a nested transaction preserves the nested label structure", () => {
			const view = getTestObjectView();

			const events: { kind: CommitKind; label: unknown; labels: TransactionLabels }[] = [];
			let revertible: RevertibleAlpha | undefined;
			view.checkout.events.on("changed", (meta, getRevertible) => {
				if (meta.isLocal) {
					events.push({ kind: meta.kind, label: meta.label, labels: meta.labels });
					if (meta.kind === CommitKind.Default) {
						revertible = getRevertible?.();
					}
				}
			});

			view.runTransaction(
				() => {
					view.runTransaction(
						() => {
							view.root.content = 1;
						},
						{ label: "inner" },
					);
				},
				{ label: "outer" },
			);

			assert(revertible !== undefined);
			revertible.revert();

			assert.equal(events.length, 2);
			assert.equal(events[1]?.kind, CommitKind.Undo);
			// metadata.label is the outermost label; labels.tree captures the full nesting.
			assert.equal(events[1]?.label, "outer");
			assert.deepEqual(events[1]?.labels.tree, {
				label: "outer",
				sublabels: [{ label: "inner", sublabels: [] }],
			});
		});

		it("inner labels are surfaced with undefined root when outer transaction has no label", () => {
			const view = getTestObjectView();

			let receivedLabels: TransactionLabels | undefined;
			view.checkout.events.on("changed", (meta) => {
				if (meta.isLocal) {
					receivedLabels = meta.labels;
				}
			});

			view.runTransaction(() => {
				view.runTransaction(
					() => {
						view.root.content = 1;
					},
					{ label: "inner" },
				);
			});

			// When outer has no label but inner labels exist, the tree is present
			// with an undefined root to surface the inner labels.
			assert(receivedLabels !== undefined, "labels should be captured");
			assert.equal(receivedLabels.has("inner"), true);
			assert(receivedLabels.tree !== undefined, "tree should be defined");
			assert.equal(receivedLabels.tree.label, undefined);
			assert.equal(receivedLabels.tree.sublabels.length, 1);
			assert.equal(receivedLabels.tree.sublabels[0]?.label, "inner");
		});
	});
});
