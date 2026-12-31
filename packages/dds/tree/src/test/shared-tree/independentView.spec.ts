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

import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import { FluidClientVersion } from "../../codec/index.js";
import {
	CommitKind,
	DetachedFieldIndexFormatVersion,
	type RevertibleAlpha,
	RevertibleStatus,
} from "../../core/index.js";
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
import { createTestUndoRedoStacks, NumberArray, testIdCompressor } from "../utils.js";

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

	describe("maxRevertibles", () => {
		const sf = new SchemaFactory("maxRevertibles");
		class Strings extends sf.array("Strings", sf.string) {}
		const config = new TreeViewConfiguration({ schema: Strings });

		function createView(
			maxRevertibles: number | undefined,
			initialContent: readonly string[] = [],
		): {
			checkout: TreeCheckout;
			view: SchematizingSimpleTreeView<typeof Strings>;
		} {
			const checkout = createIndependentTreeCheckout({ maxRevertibles });
			const view = checkout.viewWith(config);
			view.initialize(new Strings(initialContent));
			return { checkout, view };
		}

		/**
		 * Collects a revertible for each commit except those made by transactions labeled `"load"`.
		 */
		function collectRevertibles(view: SchematizingSimpleTreeView<typeof Strings>): {
			revertibles: RevertibleAlpha[];
			disposed: RevertibleAlpha[];
		} {
			const revertibles: RevertibleAlpha[] = [];
			const disposed: RevertibleAlpha[] = [];
			view.events.on("changed", (data, getRevertible) => {
				if (getRevertible !== undefined && !data.labels.has("load")) {
					revertibles.push(getRevertible((revertible) => disposed.push(revertible)));
				}
			});
			return { revertibles, disposed };
		}

		function load(view: SchematizingSimpleTreeView<typeof Strings>, value: string): void {
			view.runTransaction(() => view.root.insertAtEnd(value), { label: "load" });
		}

		for (const invalid of [0, -1, 1.5, Number.NaN]) {
			it(`rejects ${invalid}`, () => {
				assert.throws(
					() => createIndependentTreeAlpha({ maxRevertibles: invalid }),
					validateUsageError(/"maxRevertibles" must be a positive integer/),
				);
			});
		}

		it("disposes the oldest revertible beyond the limit", () => {
			const { view } = createView(2);
			const { revertibles, disposed } = collectRevertibles(view);
			view.root.insertAtEnd("A");
			view.root.insertAtEnd("B");
			assert.deepEqual(disposed, []);
			view.root.insertAtEnd("C");
			assert.deepEqual(disposed, [revertibles[0]]);
			assert.equal(revertibles[0].status, RevertibleStatus.Disposed);
			assert.equal(revertibles[1].status, RevertibleStatus.Valid);
			assert.equal(revertibles[2].status, RevertibleStatus.Valid);
			assert.throws(
				() => revertibles[0].revert(),
				validateUsageError(/disposed because more than 2 revertibles were valid/),
			);
			revertibles[2].revert();
			revertibles[1].revert();
			assert.deepEqual([...view.root], ["A"]);
		});

		it("does not count a revertible being reverted toward the limit", () => {
			const { view } = createView(2);
			const { undoStack, redoStack } = createTestUndoRedoStacks(view.events);
			view.root.insertAtEnd("A");
			view.root.insertAtEnd("B");
			undoStack.pop()?.revert();
			undoStack.pop()?.revert();
			assert.deepEqual([...view.root], []);
			assert.equal(undoStack.length, 0);
			assert.equal(redoStack.length, 2);
			redoStack.pop()?.revert();
			redoStack.pop()?.revert();
			assert.deepEqual([...view.root], ["A", "B"]);
			assert.equal(undoStack.length, 2);
			assert.equal(redoStack.length, 0);
			undoStack.pop()?.revert();
			assert.deepEqual([...view.root], ["A"]);
		});

		it("does not limit revertibles or trim history by default", () => {
			const { checkout, view } = createView(undefined, ["a", "b", "c", "d"]);
			const { revertibles } = collectRevertibles(view);
			const commitsBefore = checkout.mainBranch.getCommitCount();
			for (let i = 0; i < 4; i++) {
				view.root.removeAt(0);
			}
			assert.equal(checkout.mainBranch.getCommitCount(), commitsBefore + 4);
			assert.equal(checkout.getRemovedRoots().length, 4);
			assert(revertibles.every((r) => r.status === RevertibleStatus.Valid));
		});

		it("retains only the latest commit when there are no revertibles", () => {
			const { checkout, view } = createView(3, ["a", "b", "c", "d"]);
			assert.equal(checkout.mainBranch.getCommitCount(), 1);
			for (let i = 0; i < 4; i++) {
				view.root.removeAt(0);
				assert.equal(checkout.mainBranch.getCommitCount(), 1);
				// Only the content removed by the latest commit is retained.
				assert.equal(checkout.getRemovedRoots().length, 1);
			}
			assert.deepEqual([...view.root], []);
		});

		it("retains the commits needed by valid revertibles", () => {
			const { checkout, view } = createView(2, ["a", "b", "c", "d", "e"]);
			const history = checkout.branchHistory;
			const { revertibles } = collectRevertibles(view);
			for (let i = 0; i < 4; i++) {
				view.root.removeAt(0);
				const expectedCommits = Math.min(i + 1, 2);
				assert.equal(checkout.mainBranch.getCommitCount(), expectedCommits);
				assert.equal(history.length, expectedCommits);
				assert.equal(checkout.getRemovedRoots().length, expectedCommits);
			}
			assert.equal(revertibles.length, 4);
			revertibles[3].revert();
			assert.deepEqual([...view.root], ["d", "e"]);
			revertibles[2].revert();
			assert.deepEqual([...view.root], ["c", "d", "e"]);
		});

		it("discards history once revertibles are disposed", () => {
			const { checkout, view } = createView(5);
			const { revertibles } = collectRevertibles(view);
			view.root.insertAtEnd("A");
			view.root.insertAtEnd("B");
			assert.equal(checkout.mainBranch.getCommitCount(), 2);
			for (const revertible of revertibles) {
				revertible.dispose();
			}
			// History is trimmed when the next commit is applied.
			assert.equal(checkout.mainBranch.getCommitCount(), 2);
			view.runTransaction(() => {
				view.root.insertAtEnd("C");
				view.root.insertAtEnd("D");
				assert.equal(checkout.mainBranch.getCommitCount(), 2);
			});
			assert.equal(revertibles.length, 3);
			assert.equal(checkout.mainBranch.getCommitCount(), 1);
			revertibles[2].revert();
			assert.deepEqual([...view.root], ["A", "B"]);
		});

		it("does not trim history while the view has forks", () => {
			const { checkout, view } = createView(1);
			view.root.insertAtEnd("A");
			assert.equal(checkout.mainBranch.getCommitCount(), 1);
			const fork = view.fork();
			view.root.insertAtEnd("B");
			view.root.insertAtEnd("C");
			assert.equal(checkout.mainBranch.getCommitCount(), 3);
			fork.root.insertAtEnd("F");
			view.merge(fork);
			assert.deepEqual([...view.root], ["A", "F", "B", "C"]);
			view.root.insertAtEnd("D");
			assert.equal(checkout.mainBranch.getCommitCount(), 1);
			assert.deepEqual([...view.root], ["A", "F", "B", "C", "D"]);
		});

		it("undo and redo produce the same trees as without trimming", () => {
			function run(maxRevertibles: number | undefined): string[][] {
				const { view } = createView(maxRevertibles);
				const undoStack: RevertibleAlpha[] = [];
				const redoStack: RevertibleAlpha[] = [];
				view.events.on("changed", (data, getRevertible) => {
					if (getRevertible !== undefined && !data.labels.has("load")) {
						const stack = data.kind === CommitKind.Undo ? redoStack : undoStack;
						stack.push(getRevertible());
					}
				});
				const snapshots: string[][] = [];
				const snapshot = (): void => {
					snapshots.push([...view.root]);
				};
				view.root.insertAtEnd("e1");
				load(view, "l1");
				view.root.insertAtEnd("e2");
				load(view, "l2");
				view.root.removeAt(0);
				load(view, "l3");
				view.root.insertAtEnd("e3");
				snapshot();
				for (let i = 0; i < 3; i++) {
					undoStack.pop()?.revert();
					snapshot();
				}
				redoStack.pop()?.revert();
				snapshot();
				load(view, "l4");
				redoStack.pop()?.revert();
				snapshot();
				undoStack.pop()?.revert();
				snapshot();
				return snapshots;
			}

			const expected = run(undefined);
			assert.deepEqual(expected.at(-1), ["e1", "l1", "e2", "l2", "l3", "l4"]);
			assert.deepEqual(run(3), expected);
			assert.deepEqual(run(Number.POSITIVE_INFINITY), expected);
		});

		it("reverts a revertible without disposing it when the revert's own revertible exceeds the limit", () => {
			const { view } = createView(1);
			const { revertibles } = collectRevertibles(view);
			view.root.insertAtEnd("A");
			load(view, "B");
			const original = revertibles[0] ?? assert.fail("missing revertible");
			// Obtaining the undo's revertible disposes the original, and the undo is followed by trimming.
			original.revert(false);
			assert.deepEqual([...view.root], ["B"]);
			assert.equal(original.status, RevertibleStatus.Disposed);
			const redo = revertibles[1] ?? assert.fail("missing revertible");
			assert.equal(redo.status, RevertibleStatus.Valid);
			redo.revert();
			assert.deepEqual([...view.root], ["A", "B"]);
		});

		it("releases the commit events of trimmed commits", async function () {
			const gc = (globalThis as { gc?: () => void }).gc;
			if (gc === undefined) {
				this.skip();
			}
			const { checkout, view } = createView(1);
			const settledListeners: WeakRef<() => void>[] = [];
			view.events.on("changed", (data) => {
				if (data.isLocal) {
					const listener = (): void => {};
					data.events.on("settled", listener);
					settledListeners.push(new WeakRef(listener));
				}
			});
			for (let i = 0; i < 10; i++) {
				view.root.insertAtEnd(`${i}`);
			}
			assert.equal(checkout.mainBranch.getCommitCount(), 1);
			// Objects observed through a WeakRef stay alive until the current job ends.
			await new Promise((resolve) => setTimeout(resolve, 0));
			gc();
			// Only the retained commit can still emit commit events, so only its listener is still referenced.
			assert.equal(
				settledListeners.filter((listener) => listener.deref() !== undefined).length,
				1,
			);
		});

		it("does not search retained history again after each commit", () => {
			const { checkout, view } = createView(1);
			const { revertibles } = collectRevertibles(view);
			view.root.insertAtEnd("A");
			load(view, "B");
			const commitB = checkout.mainBranch.getHead();
			const commitA = commitB.parent;
			assert(commitA !== undefined);
			let parentReads = 0;
			Reflect.defineProperty(commitB, "parent", {
				get: () => {
					parentReads++;
					return commitA;
				},
			});
			const commits = 50;
			for (let i = 0; i < commits; i++) {
				load(view, `${i}`);
			}
			assert.equal(checkout.mainBranch.getCommitCount(), commits + 2);
			// Searching from the head for the revertible's commit would read this parent once per commit.
			assert(parentReads < 5, `read the parent of a retained commit ${parentReads} times`);
			const undo = revertibles[0] ?? assert.fail("missing revertible");
			undo.revert();
			assert.equal(view.root[0], "B");
			assert.equal(view.root.length, commits + 1);
		});

		it("counts revertibles cloned into the tree toward the limit", () => {
			const { checkout, view } = createView(1);
			const fork = view.fork();
			const forkRevertibles: RevertibleAlpha[] = [];
			fork.events.on("changed", (_data, getRevertible) => {
				if (getRevertible !== undefined) {
					forkRevertibles.push(getRevertible());
				}
			});
			fork.root.insertAtEnd("A");
			fork.root.insertAtEnd("B");
			view.merge(fork, false);
			const clones = forkRevertibles.map((revertible) => revertible.clone(view));
			assert.deepEqual(
				clones.map((clone) => clone.status),
				[RevertibleStatus.Disposed, RevertibleStatus.Valid],
			);
			fork.dispose();
			view.root.insertAtEnd("C");
			// Only the commit of the valid clone and the commits after it are retained.
			assert.equal(checkout.mainBranch.getCommitCount(), 2);
			clones[1]?.revert();
			assert.deepEqual([...view.root], ["A", "C"]);
		});

		it("keeps the registration of a revertible cloned into its own tree", () => {
			const { view } = createView(1);
			const { revertibles, disposed } = collectRevertibles(view);
			view.root.insertAtEnd("A");
			const original = revertibles[0] ?? assert.fail("missing revertible");
			const clone = original.clone(view);
			assert.equal(original.status, RevertibleStatus.Valid);
			view.root.insertAtEnd("B");
			// The original and its clone share one registration, which the limit disposes through the original.
			assert.deepEqual(disposed, [original]);
			assert.equal(clone.status, RevertibleStatus.Disposed);
		});
	});
});
