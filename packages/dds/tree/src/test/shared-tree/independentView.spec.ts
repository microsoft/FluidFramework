/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	createIdCompressor,
	createSessionId,
	isFinalId,
	deserializeIdCompressor,
	SerializationVersion,
	serializeIdCompressor,
	toIdCompressorWithCore,
} from "@fluidframework/id-compressor/internal";

import { FluidClientVersion } from "../../codec/index.js";
import { DetachedFieldIndexFormatVersion } from "../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ChunkedForest } from "../../feature-libraries/chunked-forest/chunkedForest.js";
import {
	independentInitializedView,
	createIndependentTreeAlpha,
	createIndependentTreeBeta,
	createIndependentTreeCheckout,
	createIndependentTreeView,
	createIndependentTreeViewAlpha,
	independentView,
	type IndependentViewOptions,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/independentView.js";
import {
	ForestTypeExpensiveDebug,
	SchematizingSimpleTreeView,
	TreeAlpha,
	TreeCheckout,
} from "../../shared-tree/index.js";
import {
	extractPersistedSchema,
	FieldKind,
	SchemaFactory,
	SchemaFactoryAlpha,
	type SchemaVersionMap,
	type TreeViewBeta,
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
	asTreeViewAlpha,
	identifySchema,
	exportCompatibilitySchemaSnapshot,
	importCompatibilitySchemaSnapshot,
} from "../../simple-tree/index.js";
import { ajvValidator } from "../codec/index.js";
import { NumberArray, testIdCompressor } from "../utils.js";

describe("independentView", () => {
	it("uses ChunkedForest by default", () => {
		const checkout = createIndependentTreeCheckout();
		assert(checkout.forest instanceof ChunkedForest);
		const view = checkout.viewWith(
			new TreeViewConfiguration({ schema: SchemaFactory.number }),
		);
		view.initialize(1);
		view.root = 2;
		assert.equal(view.root, 2);
		view.dispose();
		checkout.dispose();
	});

	describe("detached-range format opt-in", () => {
		const config = new TreeViewConfiguration({ schema: NumberArray });
		const cases: readonly {
			name: string;
			options: IndependentViewOptions;
			grouped: boolean;
		}[] = [
			{ name: "default", options: {}, grouped: false },
			{
				name: "supported opt-in",
				options: { minVersionForCollab: FluidClientVersion.v3_18 },
				grouped: true,
			},
			{
				name: "legacy override",
				options: {
					minVersionForCollab: FluidClientVersion.v3_18,
					writeVersionOverrides: new Map([
						["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v2],
					]),
				},
				grouped: false,
			},
			{
				name: "acknowledged range override",
				options: {
					writeVersionOverrides: new Map([
						["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
					]),
					allowPossiblyIncompatibleWriteVersionOverrides: true,
				},
				grouped: true,
			},
		];
		for (const { name, options, grouped } of cases) {
			it(`${name} uses the selected writer policy`, () => {
				const view = createIndependentTreeViewAlpha(config, options);
				view.initialize([1, 2, 3, 4]);
				view.root.removeRange(0, 3);
				assert(view instanceof SchematizingSimpleTreeView);
				assert(view.checkout instanceof TreeCheckout);
				assert.deepEqual(
					[...view.checkout.removedRoots.ranges()].map(({ count }) => count),
					grouped ? [3] : [1, 1, 1],
				);
				assert.deepEqual([...view.root], [4]);
				view.dispose();
			});
		}

		it("rejects an incompatible range override without acknowledgment", () => {
			assert.throws(
				() =>
					createIndependentTreeViewAlpha(config, {
						writeVersionOverrides: new Map([
							["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
						]),
					}),
				/only compatible back to client version/,
			);
		});

		it("loading compressed content preserves the default producer policy", () => {
			const view = independentInitializedView(
				config,
				{ jsonValidator: ajvValidator },
				{
					schema: extractPersistedSchema(NumberArray, FluidClientVersion.v3_18, () => true),
					tree: TreeAlpha.exportCompressed(new NumberArray([1, 2, 3, 4]), {
						minVersionForCollab: FluidClientVersion.v3_18,
					}),
					idCompressor: testIdCompressor,
				},
			);
			view.root.removeRange(0, 3);
			assert(view instanceof SchematizingSimpleTreeView);
			assert(view.checkout instanceof TreeCheckout);
			assert.deepEqual(
				[...view.checkout.removedRoots.ranges()].map(({ count }) => count),
				[1, 1, 1],
			);
			view.dispose();
		});
	});

	it("createIndependentTreeViewAlpha", () => {
		const config = new TreeViewConfiguration({ schema: SchemaFactory.number });
		// Keep this deprecated call to verify compatibility with the previous API name.
		const view = independentView(config);
		view.initialize(42);
		assert.equal(view.root, 42);
		view.dispose();

		const renamedView = createIndependentTreeViewAlpha(config);
		assert(renamedView.compatibility.canInitialize);
		renamedView.dispose();
	});

	describe("independentInitializedView", () => {
		// Regression test for debug forest erroring during initialization due to being out of schema.
		it("debug forest", () => {
			const config = new TreeViewConfigurationAlpha({ schema: SchemaFactory.number });
			const view = independentInitializedView(
				config,
				{
					forest: ForestTypeExpensiveDebug,
					jsonValidator: ajvValidator,
				},
				{
					schema: extractPersistedSchema(config.schema, FluidClientVersion.v2_0, () => true),
					tree: TreeAlpha.exportCompressed(1, {
						minVersionForCollab: FluidClientVersion.v2_0,
					}),
					idCompressor: testIdCompressor,
				},
			);
			assert.equal(view.root, 1);
		});
	});

	describe("createIndependentTreeAlpha", () => {
		it("uninitialized: minimal", () => {
			const tree = createIndependentTreeAlpha({
				forest: ForestTypeExpensiveDebug,
				idCompressor: testIdCompressor,
			});

			const emptySchema = tree.exportSimpleSchema();
			assert.deepEqual(emptySchema.definitions, new Map());
			assert.equal(emptySchema.root.kind, FieldKind.Optional);
			assert.deepEqual(emptySchema.root.simpleAllowedTypes, new Map());
			assert.equal(tree.exportVerbose(), undefined);

			const config = new TreeViewConfigurationAlpha({ schema: SchemaFactory.number });
			const view = tree.viewWith(config);
			assert(view.compatibility.canInitialize);
			view.initialize(1);
			assert.equal(view.root, 1);

			assert.equal(tree.exportVerbose(), 1);
			const filledSchema = tree.exportSimpleSchema();
			assert.equal(filledSchema.root.kind, FieldKind.Required);
			assert.deepEqual(
				filledSchema.root.simpleAllowedTypes,
				new Map([[SchemaFactory.number.identifier, { isStaged: undefined }]]),
			);

			view.dispose();
		});

		it("exposes view and stored schema versions", () => {
			const testLibraryId = "test";
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			const config = new TreeViewConfigurationAlpha({
				schema: SchemaFactory.number,
				schemaIdentity: identifySchema({ schemaVersion: { [testLibraryId]: 1 } }),
			});
			const view = asTreeViewAlpha(tree.viewWith(config));

			assert.deepEqual(view.schemaVersion, {
				view: new Map([["test", 1]]),
				stored: undefined,
			});

			view.initialize(1);
			assert.deepEqual(view.schemaVersion, {
				view: new Map([["test", 1]]),
				stored: new Map([["test", 1]]),
			});
			assert.equal("storedSchemaVersion" in view, false);
		});

		for (const versionState of ["absent", "empty"] as const) {
			it(`preserves ${versionState} maps in the combined version accessor`, () => {
				const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
				const config = new TreeViewConfigurationAlpha({
					schema: SchemaFactory.number,
					schemaIdentity: identifySchema({
						schemaVersion: versionState === "empty" ? {} : undefined,
					}),
				});
				const view = asTreeViewAlpha(tree.viewWith(config));
				const versions = versionState === "empty" ? new Map() : undefined;
				assert.deepEqual(view.schemaVersion, { view: versions, stored: undefined });
				view.initialize(1);
				assert.deepEqual(view.schemaVersion, { view: versions, stored: versions });
				view.dispose();
			});
		}

		it("reports merged stored versions without changing the configured versions", () => {
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			const config = (version: number) =>
				new TreeViewConfigurationAlpha({
					schema: SchemaFactory.number,
					schemaIdentity: identifySchema({ schemaVersion: { test: version } }),
				});
			const view = asTreeViewAlpha(tree.viewWith(config(1)));
			view.initialize(1);
			const branch = tree.forkBranch();
			try {
				const branchView = branch.viewWith(config(2));
				branchView.upgradeSchema();
				let observedVersion: number | undefined;
				view.events.on("schemaChanged", () => {
					observedVersion = view.schemaVersion.stored?.get("test");
				});
				view.merge(branchView);
				assert.equal(observedVersion, 2);
				assert.deepEqual(view.schemaVersion, {
					view: new Map([["test", 1]]),
					stored: new Map([["test", 2]]),
				});
				assert.equal(view.compatibility.canUpgrade, true);
				view.upgradeSchema();
				assert.deepEqual(tree.storedSchemaVersion, new Map([["test", 2]]));
			} finally {
				if (!branch.disposed) {
					branch.dispose();
				}
				view.dispose();
			}
		});

		it("upgrades stored application versions without hashing", () => {
			const testLibraryId = "test";
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			for (const version of [1, 2]) {
				const identity = identifySchema({
					schemaVersion: { [testLibraryId]: version },
				});
				const view = asTreeViewAlpha(
					tree.viewWith(
						new TreeViewConfigurationAlpha({
							schema: SchemaFactory.number,
							schemaIdentity: identity,
						}),
					),
				);
				assert.equal(view.schemaVersion.view, identity.schemaVersion);
				if (version === 1) {
					assert.equal(view.schemaVersion.stored, undefined);
					view.initialize(1);
				} else {
					assert.deepEqual(view.schemaVersion.stored, new Map([["test", 1]]));
					assert.equal(view.compatibility.isEquivalent, false);
					view.upgradeSchema();
				}
				assert.deepEqual(view.schemaVersion.stored, new Map([["test", version]]));
				assert.deepEqual(tree.storedSchemaVersion, new Map([["test", version]]));
				assert.deepEqual(Object.keys(tree.exportSimpleSchema()).sort(), [
					"definitions",
					"root",
					"schemaVersion",
				]);
				assert.equal(view.root, 1);
				view.dispose();
			}
			assert.deepEqual(tree.storedSchemaVersion, new Map([["test", 2]]));
		});

		it("can initialize with application versions restored from a compatibility snapshot", () => {
			const original = new TreeViewConfigurationAlpha({
				schema: SchemaFactory.number,
				schemaIdentity: identifySchema({
					schemaVersion: { ["test"]: 1 },
				}),
			});
			const restored = importCompatibilitySchemaSnapshot(
				exportCompatibilitySchemaSnapshot(original),
			);
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			const view = asTreeViewAlpha(tree.viewWith(restored));
			assert(view.hasRootSchema(SchemaFactory.number));
			view.initialize(1);
			assert.deepEqual(tree.storedSchemaVersion, new Map([["test", 1]]));
			assert.equal(view.root, 1);
			view.dispose();
		});

		it("applies a versioned non-monotonic schema upgrade", () => {
			const testLibraryId = "test";
			const factory = new SchemaFactory("versioned-upgrade");
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			const originalView = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: factory.string,
					schemaIdentity: identifySchema({ schemaVersion: { [testLibraryId]: 1 } }),
				}),
			);
			originalView.initialize("id");
			originalView.dispose();

			const upgradedView = asTreeViewAlpha(
				tree.viewWith(
					new TreeViewConfigurationAlpha({
						schema: factory.identifier,
						schemaIdentity: identifySchema({ schemaVersion: { [testLibraryId]: 2 } }),
					}),
				),
			);
			assert.equal(upgradedView.compatibility.canUpgrade, true);

			upgradedView.upgradeSchema();
			assert.deepEqual(upgradedView.schemaVersion.stored, new Map([["test", 2]]));
		});

		const schemaVersions: readonly (SchemaVersionMap | undefined)[] = [
			undefined,
			{},
			{ test: 1 },
		];
		for (const schemaVersion of schemaVersions) {
			it(`does not alternate metadata-only updates at equal versions (${JSON.stringify(schemaVersion)})`, () => {
				const factory = new SchemaFactoryAlpha("metadata-upgrade");
				const a = factory.required(factory.number, { persistedMetadata: { app: "A" } });
				const b = factory.required(factory.number, { persistedMetadata: { app: "B" } });
				const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
				const initial = tree.viewWith(
					new TreeViewConfigurationAlpha({
						schema: a,
						schemaIdentity: identifySchema({ schemaVersion }),
					}),
				);
				initial.initialize(1);
				initial.dispose();

				// Metadata alone must not make equal-version clients repeatedly overwrite each other's schema.
				for (const schema of [b, a, b]) {
					const view = tree.viewWith(
						new TreeViewConfigurationAlpha({
							schema,
							schemaIdentity: identifySchema({ schemaVersion }),
						}),
					);
					let changes = 0;
					view.events.on("schemaChanged", () => changes++);
					assert.equal(view.compatibility.isEquivalent, true);
					view.upgradeSchema();
					assert.equal(changes, 0);
					assert.deepEqual(tree.exportSimpleSchema().root.persistedMetadata, { app: "A" });
					view.dispose();
				}

				// Advancing the version permits one metadata update even though allowed content is unchanged.
				const advanced = tree.viewWith(
					new TreeViewConfigurationAlpha({
						schema: b,
						schemaIdentity: identifySchema({
							schemaVersion: { ["test"]: 2 },
						}),
					}),
				);
				assert.equal(advanced.compatibility.isEquivalent, false);
				assert.equal(advanced.compatibility.canUpgrade, true);
				advanced.upgradeSchema();
				assert.deepEqual(tree.exportSimpleSchema().root.persistedMetadata, { app: "B" });
				assert.deepEqual(tree.storedSchemaVersion, new Map([["test", 2]]));
				advanced.dispose();

				// The older configuration retains the newer metadata and version instead of undoing that update.
				const older = tree.viewWith(
					new TreeViewConfigurationAlpha({
						schema: a,
						schemaIdentity: identifySchema({ schemaVersion }),
					}),
				);
				let olderChanges = 0;
				older.events.on("schemaChanged", () => olderChanges++);
				assert.equal(older.compatibility.canUpgrade, true);
				older.upgradeSchema();
				assert.equal(olderChanges, 0);
				assert.deepEqual(tree.exportSimpleSchema().root.persistedMetadata, { app: "B" });
				older.dispose();
			});
		}

		it("allows metadata changes alongside an additive schema upgrade without increasing versions", () => {
			// Unlike a metadata-only update, adding strings changes allowed content and can carry new metadata.
			const factory = new SchemaFactoryAlpha("additive-metadata-upgrade");
			const a = factory.required(factory.number, { persistedMetadata: { app: "A" } });
			const b = factory.required([factory.number, factory.string], {
				persistedMetadata: { app: "B" },
			});
			const schemaVersion = { ["test"]: 1 };
			const tree = createIndependentTreeAlpha({ idCompressor: testIdCompressor });
			const initial = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: a,
					schemaIdentity: identifySchema({ schemaVersion }),
				}),
			);
			initial.initialize(1);
			initial.dispose();
			const upgraded = tree.viewWith(
				new TreeViewConfigurationAlpha({
					schema: b,
					schemaIdentity: identifySchema({ schemaVersion }),
				}),
			);
			assert.equal(upgraded.compatibility.canUpgrade, true);
			upgraded.upgradeSchema();
			assert.deepEqual(tree.exportSimpleSchema().root.persistedMetadata, { app: "B" });
			assert.deepEqual(tree.storedSchemaVersion, new Map(Object.entries(schemaVersion)));
			assert.equal(upgraded.root, 1);
		});

		it("uninitialized: staged schema upgrade", () => {
			const tree = createIndependentTreeAlpha({
				forest: ForestTypeExpensiveDebug,
				idCompressor: testIdCompressor,
			});

			const beforeConfig = new TreeViewConfigurationAlpha({ schema: SchemaFactory.number });
			const stagedConfig = new TreeViewConfigurationAlpha({
				schema: SchemaFactoryAlpha.types([
					SchemaFactory.number,
					SchemaFactoryAlpha.staged(SchemaFactory.string),
				]),
			});
			const afterConfig = new TreeViewConfigurationAlpha({
				schema: [SchemaFactory.number, SchemaFactory.string],
			});

			// Initialize tree
			{
				const view = tree.viewWith(beforeConfig);
				assert(view.compatibility.canInitialize);
				view.initialize(1);
				assert.equal(tree.exportVerbose(), 1);
				const filledSchema = tree.exportSimpleSchema();
				assert.equal(filledSchema.root.kind, FieldKind.Required);
				assert.deepEqual(
					filledSchema.root.simpleAllowedTypes,
					new Map([[SchemaFactory.number.identifier, { isStaged: undefined }]]),
				);

				view.dispose();
			}

			// Open with schema that has change staged
			{
				const view = tree.viewWith(stagedConfig);
				assert.equal(view.root, 1);
				assert.throws(() => {
					view.root = "x";
				}, /does not conform to schema/);
				view.dispose();

				const filledSchema = tree.exportSimpleSchema();
				assert.deepEqual(
					filledSchema.root.simpleAllowedTypes,
					// This is stored schema, so it does not include the staged type.
					new Map([[SchemaFactory.number.identifier, { isStaged: undefined }]]),
				);
			}

			// Do schema upgrade
			{
				const view = tree.viewWith(afterConfig);
				assert.equal(view.compatibility.canView, false);
				assert(view.compatibility.canUpgrade);
				view.upgradeSchema();
				view.root = "y";

				assert.equal(tree.exportVerbose(), "y");
				const filledSchema = tree.exportSimpleSchema();
				assert.deepEqual(
					filledSchema.root.simpleAllowedTypes,
					new Map([
						[SchemaFactory.number.identifier, { isStaged: undefined }],
						[SchemaFactory.string.identifier, { isStaged: undefined }],
					]),
				);

				view.dispose();
			}

			// Confirm tree is still readable with version that had staged schema.
			{
				const view = tree.viewWith(stagedConfig);
				assert.equal(view.root, "y");
				view.dispose();
			}

			// Tree cannot be read with original version.
			{
				const view = tree.viewWith(beforeConfig);
				assert.equal(view.compatibility.canView, false);
				assert.equal(view.compatibility.canUpgrade, false);
				view.dispose();
			}
		});

		it("initialized", () => {
			const minVersionForCollab = FluidClientVersion.v2_0;
			const config = new TreeViewConfigurationAlpha({ schema: SchemaFactory.number });
			const tree = createIndependentTreeAlpha({
				forest: ForestTypeExpensiveDebug,
				jsonValidator: ajvValidator,
				content: {
					schema: extractPersistedSchema(config.schema, minVersionForCollab, () => true),
					tree: TreeAlpha.exportCompressed(1, {
						minVersionForCollab,
					}),
					idCompressor: testIdCompressor,
				},
			});

			const view = tree.viewWith(config);
			assert.equal(view.root, 1);
		});

		for (const finalize of [true, false]) {
			it(`initialized with compressed identifiers from another compressor ${finalize ? "with finalize" : "without finalize"}`, () => {
				const minVersionForCollab = FluidClientVersion.v2_0;
				const schemaFactory = new SchemaFactory("test");
				class HasIdentifier extends schemaFactory.object("HasIdentifier", {
					id: schemaFactory.identifier,
				}) {}

				const sourceCompressor = createIdCompressor(
					createSessionId(),
					SerializationVersion.V3,
				);
				const localId = sourceCompressor.generateCompressedId();
				const identifier = sourceCompressor.decompress(localId);
				const sourceTree = TreeAlpha.create(HasIdentifier, { id: identifier });

				if (finalize) {
					const sourceCore = toIdCompressorWithCore(sourceCompressor);
					const range = sourceCore.takeNextCreationRange();
					if (range.ids !== undefined) {
						sourceCore.finalizeCreationRange(range);
					}
				}

				// Session space id should be stable over time, and not change after they become final.
				assert.equal(sourceCompressor.tryRecompress(identifier), localId);

				const opSpace = sourceCompressor.normalizeToOpSpace(localId);
				assert.equal(isFinalId(opSpace), finalize);

				const compressed = TreeAlpha.exportCompressed(sourceTree, {
					minVersionForCollab,
					idCompressor: sourceCompressor,
				});

				const found = JSON.stringify(compressed).includes(identifier);
				assert.equal(found, !finalize);

				// Rehydrate a separate compressor from summary-style state (no local session data)
				// so this mirrors cross-client/import behavior. A different session id ensures
				// the target compressor is not acting as the source session.
				const targetCompressor = deserializeIdCompressor(
					serializeIdCompressor(sourceCompressor, false),
					createSessionId(),
					SerializationVersion.V3,
				);
				assert(targetCompressor.localSessionId !== sourceCompressor.localSessionId);

				const decoded = targetCompressor.tryNormalizeToSessionSpaceWithoutSession(opSpace);
				assert.equal(
					decoded,
					finalize ? (targetCompressor.tryRecompress(identifier) ?? assert.fail()) : undefined,
				);

				const config = new TreeViewConfigurationAlpha({ schema: HasIdentifier });
				const tree = createIndependentTreeAlpha({
					forest: ForestTypeExpensiveDebug,
					jsonValidator: ajvValidator,
					content: {
						schema: extractPersistedSchema(config.schema, minVersionForCollab, () => true),
						tree: compressed,
						idCompressor: targetCompressor,
					},
				});

				const view = tree.viewWith(config);
				assert.equal(view.root.id, identifier);
			});
		}

		it("oddly allowed jsonValidator", () => {
			const config = new TreeViewConfigurationAlpha({ schema: SchemaFactory.number });
			const tree = createIndependentTreeAlpha({
				forest: ForestTypeExpensiveDebug,
				// This does nothing, and is not part of the allowed input type.
				// Usually this would fail with "Object literal may only specify known properties"
				// but in this case there is no error.
				// This is fine as it works, and the jsonValidator is simply unnecessary and unused when not providing content, but seems odd.
				jsonValidator: ajvValidator,
			});

			const view = tree.viewWith(config);
			assert.equal(view.compatibility.canInitialize, true);
		});
	});

	it("createIndependentTreeBeta", () => {
		const tree = createIndependentTreeBeta();
		const view = tree.viewWith(
			new TreeViewConfigurationAlpha({ schema: SchemaFactory.number }),
		);
		view.initialize(42);
		assert.equal(view.root, 42);
		view.dispose();
	});

	it("createIndependentTreeView", () => {
		const view: TreeViewBeta<typeof SchemaFactory.number> = createIndependentTreeView(
			new TreeViewConfiguration({ schema: SchemaFactory.number }),
		);
		assert(view.compatibility.canInitialize);
		view.initialize(42);
		assert.equal(view.root, 42);
		view.dispose();
	});

	it("staged schema example", () => {
		const tree = createIndependentTreeBeta();

		const stagedConfig = new TreeViewConfiguration({
			schema: SchemaFactoryAlpha.types([
				SchemaFactory.number,
				SchemaFactoryAlpha.staged(SchemaFactory.string),
			]),
		});
		const afterConfig = new TreeViewConfigurationAlpha({
			schema: [SchemaFactory.number, SchemaFactory.string],
		});

		// Initialize tree
		{
			const view = tree.viewWith(stagedConfig);
			view.initialize(1);
			view.dispose();
		}

		// Do schema upgrade
		{
			const view = tree.viewWith(afterConfig);
			view.upgradeSchema();
			view.root = "A";
			view.dispose();
		}

		// Can still view tree with staged schema
		{
			const view = tree.viewWith(stagedConfig);
			assert.equal(view.root, "A");
			view.dispose();
		}
	});
});
