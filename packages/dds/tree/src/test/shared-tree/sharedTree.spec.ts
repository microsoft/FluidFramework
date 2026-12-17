/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { AttachState } from "@fluidframework/container-definitions";
import type { IContainer } from "@fluidframework/container-definitions/internal";
import { Deferred } from "@fluidframework/core-utils/internal";
import type {
	IChannelFactory,
	IChannel,
} from "@fluidframework/datastore-definitions/internal";
import { SummaryType } from "@fluidframework/driver-definitions";
import type { ISummaryBlob, ISummaryTree } from "@fluidframework/driver-definitions/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";
import { startEphemeralService } from "@fluidframework/local-driver/internal";
import type {
	ISharedObjectKind,
	SharedObjectKindAlpha,
} from "@fluidframework/shared-object-base/internal";
import {
	MockContainerRuntimeFactory,
	MockFluidDataStoreRuntime,
	MockStorage,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";
import {
	getRequiredPendingLocalState,
	type TestFluidObjectInternal,
	waitForContainerConnection,
} from "@fluidframework/test-utils/internal";

import { asAlpha } from "../../api.js";
import { FluidClientVersion } from "../../codec/index.js";
import {
	CommitKind,
	CommitOutcome,
	type Revertible,
	type UpPath,
	moveToDetachedField,
	rootFieldKey,
	storedEmptyFieldSchema,
	EmptyKey,
	RebaseValidation,
	type TreeChunk,
	DetachedFieldIndexFormatVersion,
	keyAsDetachedField,
} from "../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatRange } from "../../core/tree/detachedFieldIndexFormatRange.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV1 } from "../../core/tree/detachedFieldIndexFormatV1.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV2 } from "../../core/tree/detachedFieldIndexFormatV2.js";
import { FormatValidatorBasic } from "../../external-utilities/index.js";
// eslint-disable-next-line import-x/no-internal-modules -- Inspect chunk storage in integration tests.
import { BasicChunk } from "../../feature-libraries/chunked-forest/basicChunk.js";
import {
	ChunkedForest,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../feature-libraries/chunked-forest/chunkedForest.js";
// eslint-disable-next-line import-x/no-internal-modules -- Inspect chunk storage in integration tests.
import { SequenceChunk } from "../../feature-libraries/chunked-forest/sequenceChunk.js";
// eslint-disable-next-line import-x/no-internal-modules -- Inspect chunk storage in integration tests.
import { UniformChunk } from "../../feature-libraries/chunked-forest/uniformChunk.js";
import {
	ComparisonForest,
	flexTreeSlot,
	MockNodeIdentifierManager,
	TreeCompressionStrategy,
	TreeStatus,
} from "../../feature-libraries/index.js";
import {
	ObjectForest,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../feature-libraries/object-forest/objectForest.js";
import { JsonAsTree } from "../../jsonDomainSchema.js";
import {
	ForestTypeExpensiveDebug,
	ForestTypeOptimized,
	ForestTypeReference,
	type ITreePrivate,
	Tree,
	TreeBeta,
	TreeCheckout,
	type SharedTreeOptions,
} from "../../shared-tree/index.js";
import { SchematizingSimpleTreeView } from "../../shared-tree/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { stringKey } from "../../shared-tree-core/editManagerSummarizer.js";
// eslint-disable-next-line import-x/no-internal-modules
import { simpleTreeNodeSlot } from "../../simple-tree/core/treeNodeKernel.js";
import {
	SchemaFactory,
	identifySchema,
	type TreeFieldFromImplicitField,
	type TreeViewAlpha,
	TreeViewConfiguration,
	TreeViewConfigurationAlpha,
	StagedSchemaUpgradePolicy,
	type ValidateRecursiveSchema,
	SchemaFactoryAlpha,
	type ITree,
	toInitialSchema,
	FieldKind,
	type TreeBranchCommitMetadata,
	type ViewableTree,
} from "../../simple-tree/index.js";
import { handleSchema, numberSchema, stringSchema } from "../../simple-tree/index.js";
import {
	configuredSharedTree,
	resolveOptions,
	SharedTree as SharedTreeKind,
	type ISharedTree,
} from "../../treeFactory.js";
import { defineTreeDataStore } from "../../treeDataStore.js";
import { brand } from "../../util/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { TreeSimpleContent } from "../feature-libraries/flex-tree/utils.js";
import { TestAnchor } from "../testAnchor.js";
// eslint-disable-next-line import-x/no-internal-modules -- Reuse the formatted-text test domain.
import { FormattedTextTest } from "../text/formattedTextTest.js";
import {
	type ITestTreeProvider,
	SharedTreeTestFactory,
	SummarizeType,
	TestTreeProvider,
	TestTreeProviderLite,
	createTestUndoRedoStacks,
	expectSchemaEqual,
	validateTreeConsistency,
	validateTreeContent,
	StringArray,
	NumberArray,
	validateViewConsistency,
	chunkFromJsonableTrees,
	expectEqualPaths,
	type TreeMockContainerRuntime,
	type SharedTreeWithContainerRuntime,
	DefaultTestSharedTreeKind,
	getView,
	createSnapshotCompressor,
	StringAndNumberArray,
	StringAndBoolArray,
} from "../utils.js";

const enableSchemaValidation = true;

const DebugSharedTree = configuredSharedTree({
	jsonValidator: FormatValidatorBasic,
	forest: ForestTypeExpensiveDebug,
}) as SharedObjectKindAlpha<ISharedTree> & ISharedObjectKind<ISharedTree>;

class MockSharedTreeRuntime extends MockFluidDataStoreRuntime {
	public constructor() {
		super({
			registry: [DebugSharedTree.getFactory()],
		});
	}
}

/**
 * Simple non-factory based wrapper around `new SharedTree` with test appropriate defaults.
 *
 * See TestTreeProvider, TestTreeProviderLite and TreeFactory for other ways to build trees.
 *
 * If what is needed is a view, see {@link getView}.
 */
function treeTestFactory(): ISharedTree {
	return DebugSharedTree.getFactory().create(
		new MockFluidDataStoreRuntime({
			idCompressor: createSnapshotCompressor(),
			clientId: "test-client",
			id: "test",
		}),
		"test",
	);
}

describe("SharedTree", () => {
	it("rejects compatibility versions before SharedTree 2.0", () => {
		assert.throws(
			() =>
				new TestTreeProviderLite(
					1,
					configuredSharedTree({
						jsonValidator: FormatValidatorBasic,
						// @ts-expect-error Client 3.0 excludes 1.x values, but runtime validation must reject type-erased input.
						minVersionForCollab: "1.99.0",
					}).getFactory(),
				),
			validateUsageError("SharedTree requires minVersionForCollab of at least 2.0.0"),
		);
	});

	describe("detached-range format opt-in", () => {
		const config = new TreeViewConfiguration({ schema: StringArray });

		function assertDetachedFieldLengths(checkout: TreeCheckout, expected: number[]): void {
			const roots = new Set([...checkout.removedRoots.ranges()].map(({ root }) => root));
			const cursor = checkout.forest.allocateCursor();
			const lengths: number[] = [];
			for (const root of roots) {
				moveToDetachedField(
					checkout.forest,
					cursor,
					keyAsDetachedField(checkout.removedRoots.toFieldKey(root)),
				);
				lengths.push(cursor.getFieldLength());
				cursor.clear();
			}
			cursor.free();
			assert.deepEqual(
				lengths.sort((a, b) => a - b),
				expected,
			);
		}

		function getIndexBlob(summary: ISummaryTree): ISummaryBlob {
			const indexes = summary.tree.indexes;
			assert(indexes.type === SummaryType.Tree);
			const index = indexes.tree.DetachedFieldIndex;
			assert(index.type === SummaryType.Tree);
			const blob = index.tree.DetachedFieldIndexBlob;
			assert(blob.type === SummaryType.Blob);
			return blob;
		}

		async function summarizeIndex(
			tree: ISharedTree,
		): Promise<FormatV1 | FormatV2 | FormatRange> {
			const { summary } = await tree.summarize();
			const blob = getIndexBlob(summary);
			assert(typeof blob.content === "string");
			return JSON.parse(blob.content) as FormatV1 | FormatV2 | FormatRange;
		}

		const cases: readonly {
			name: string;
			options: SharedTreeOptions;
			version: number;
		}[] = [
			{ name: "default", options: {}, version: 1 },
			{
				name: "before release boundary",
				options: { minVersionForCollab: "3.17.0" },
				version: 2,
			},
			{
				name: "supported opt-in",
				options: { minVersionForCollab: FluidClientVersion.v3_18 },
				version: 3,
			},
			...[DetachedFieldIndexFormatVersion.v1, DetachedFieldIndexFormatVersion.v2].map(
				(version) => ({
					name: `legacy override ${version}`,
					options: {
						minVersionForCollab: FluidClientVersion.v3_18,
						writeVersionOverrides: new Map([["DetachedFieldIndex", version]] as const),
					},
					version,
				}),
			),
			{
				name: "acknowledged range override",
				options: {
					minVersionForCollab: FluidClientVersion.v2_52,
					writeVersionOverrides: new Map([
						["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
					]),
					allowPossiblyIncompatibleWriteVersionOverrides: true,
				},
				version: 3,
			},
		];
		for (const [forestName, forest] of [
			["reference", ForestTypeReference],
			["optimized", ForestTypeOptimized],
			["debug", ForestTypeExpensiveDebug],
		] as const) {
			for (const { name, options, version } of cases) {
				it(`${name} uses matching producers and writer (${forestName})`, async () => {
					const provider = new TestTreeProviderLite(
						2,
						configuredSharedTree({
							...options,
							forest,
							jsonValidator: FormatValidatorBasic,
						}).getFactory(),
					);
					const [source, peer] = provider.trees;
					const view = source.viewWith(config);
					view.initialize(["a", "b", "c", "d", "e", "f"]);
					provider.synchronizeMessages();
					const undo = createTestUndoRedoStacks(source.kernel.checkout.events);
					view.root.removeRange(0, 3);
					provider.synchronizeMessages();
					const lengths = version === 3 ? [3] : [1, 1, 1];
					for (const tree of [source, peer]) {
						assertDetachedFieldLengths(tree.kernel.checkout, lengths);
						const encoded = await summarizeIndex(tree);
						assert.equal(encoded.version, version);
					}
					const fork = asAlpha(view).fork();
					assert(fork instanceof SchematizingSimpleTreeView);
					assert(fork.checkout instanceof TreeCheckout);
					assertDetachedFieldLengths(fork.checkout, lengths);
					fork.root.removeRange(0, 2);
					assertDetachedFieldLengths(fork.checkout, version === 3 ? [2, 3] : [1, 1, 1, 1, 1]);
					fork.dispose();
					const revertible = undo.undoStack.pop();
					assert(revertible !== undefined);
					revertible.revert();
					provider.synchronizeMessages();
					assert.deepEqual([...view.root], ["a", "b", "c", "d", "e", "f"]);
					validateTreeConsistency(source, peer);
					undo.unsubscribe();
				});
			}
		}

		async function createGroupedSummary() {
			const sourceFactory = configuredSharedTree({
				minVersionForCollab: FluidClientVersion.v3_18,
				jsonValidator: FormatValidatorBasic,
				retainHistory: true,
			}).getFactory() as IChannelFactory<ISharedTree>;
			const runtime = new MockFluidDataStoreRuntime({ attachState: AttachState.Detached });
			new MockContainerRuntimeFactory().createContainerRuntime(runtime);
			const source = sourceFactory.create(runtime, "source");
			const sourceView = source.viewWith(config);
			sourceView.initialize(["a", "b", "c", "d", "e", "f"]);
			sourceView.root.removeRange(0, 3);
			assertDetachedFieldLengths(source.kernel.checkout, [3]);
			const { summary } = await source.summarize();
			return { source, runtime, summary };
		}

		for (const { name, options } of cases) {
			it(`loading grouped fields uses the range writer and producer (${name})`, async () => {
				const { source, runtime, summary } = await createGroupedSummary();
				const factory = configuredSharedTree({
					...options,
					jsonValidator: FormatValidatorBasic,
					retainHistory: true,
				}).getFactory() as IChannelFactory<ISharedTree>;
				const loaded = await factory.load(
					runtime,
					"loaded",
					{
						deltaConnection: runtime.createDeltaConnection(),
						objectStorage: MockStorage.createFromSummary(summary),
					},
					factory.attributes,
				);
				assertDetachedFieldLengths(loaded.kernel.checkout, [3]);
				assert.deepEqual(
					loaded.kernel.checkout.getRemovedRoots(),
					source.kernel.checkout.getRemovedRoots(),
				);
				assert.deepEqual(await summarizeIndex(loaded), await summarizeIndex(source));
				const view = loaded.viewWith(config);
				assert.deepEqual([...view.root], ["d", "e", "f"]);
				view.root.removeRange(0, 2);
				assertDetachedFieldLengths(loaded.kernel.checkout, [2, 3]);
				const encoded = await summarizeIndex(loaded);
				assert.equal(encoded.version, DetachedFieldIndexFormatVersion.v3);
			});
		}

		it("rejects an unsupported detached-index format during document load", async () => {
			const { runtime, summary } = await createGroupedSummary();
			const blob = getIndexBlob(summary);
			assert(typeof blob.content === "string");
			blob.content = JSON.stringify({
				...(JSON.parse(blob.content) as FormatRange),
				version: "unknown",
			});
			const factory = configuredSharedTree({}).getFactory();
			await assert.rejects(
				factory.load(
					runtime,
					"loaded",
					{
						deltaConnection: runtime.createDeltaConnection(),
						objectStorage: MockStorage.createFromSummary(summary),
					},
					factory.attributes,
				),
				/Unsupported version unknown encountered while decoding DetachedFieldIndex data/,
			);
		});

		it("rejects an incompatible range override without acknowledgment", () => {
			assert.throws(
				() =>
					new TestTreeProviderLite(
						1,
						configuredSharedTree({
							minVersionForCollab: FluidClientVersion.v2_52,
							writeVersionOverrides: new Map([
								["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
							]),
						}).getFactory(),
					),
				validateUsageError(/only compatible back to client version/),
			);
		});
	});

	describe("viewWith", () => {
		it("@Smoke initialize tree", () => {
			// Smoke tests run with debug assertions disabled, so rebase validation cannot be enabled.
			RebaseValidation.runWithLevel(RebaseValidation.Level.None, () => {
				const tree = treeTestFactory();
				assert.deepEqual(
					tree.contentSnapshot().schema.rootFieldSchema,
					storedEmptyFieldSchema,
				);

				const config = new TreeViewConfiguration({
					schema: numberSchema,
				});
				const view = tree.viewWith(config);
				view.initialize(10);
				assert.equal(view.root, 10);
			});
		});

		it("initialize-dispose-view with primitive schema", () => {
			const tree = treeTestFactory();
			assert.deepEqual(tree.contentSnapshot().schema.rootFieldSchema, storedEmptyFieldSchema);

			const config = new TreeViewConfiguration({
				schema: SchemaFactory.number,
			});

			const view1 = tree.viewWith(config);
			view1.initialize(10);
			assert.deepEqual(view1.root, 10);

			view1.dispose();

			const view2 = tree.viewWith(config);
			assert.deepEqual(view2.root, 10);
		});

		it("re-view after view disposal with TreeNodes", () => {
			const tree = treeTestFactory();

			/**
			 * Scan AnchorSet and check its slots for cached invalid data.
			 * @param allowNodes - if false, errors if there are any TreeNodes cached in the AnchorSet.
			 */
			function checkAnchors(allowNodes: boolean) {
				const anchors = tree.kernel.checkout.forest.anchors;
				for (const anchor of anchors) {
					const node = anchor.slots.get(flexTreeSlot);
					if (node !== undefined) {
						assert(node.context.isDisposed() === false);
						assert(allowNodes);
					}
					const treeNode = anchor.slots.get(simpleTreeNodeSlot);
					if (treeNode !== undefined) {
						assert.equal(Tree.status(treeNode), TreeStatus.InDocument);
						assert(allowNodes);
					}
				}
			}

			checkAnchors(false);

			assert.deepEqual(tree.contentSnapshot().schema.rootFieldSchema, storedEmptyFieldSchema);

			const factory = new SchemaFactory("my-factory");
			class MySchema extends factory.object("my-root", {
				number: factory.number,
			}) {}

			const config = new TreeViewConfiguration({
				schema: MySchema,
			});

			const expectedContents = new MySchema({
				number: 10,
			});

			const view1 = tree.viewWith(config);
			view1.initialize(new MySchema({ number: 10 }));
			assert.deepEqual(view1.root, expectedContents);

			const root1 = view1.root;

			assert(Tree.status(root1) === TreeStatus.InDocument);

			checkAnchors(true);

			view1.dispose();

			assert(Tree.status(root1) === TreeStatus.Deleted);
			assert.throws(() => root1.number, validateUsageError(/deleted/));

			checkAnchors(false);

			const view2 = tree.viewWith(config);

			checkAnchors(true);

			const root2 = view2.root;
			assert.notEqual(root1, root2);
			assert.equal(view2.root.number, 10);
			assert.deepEqual(view2.root, expectedContents);
		});

		it("concurrent initialize", () => {
			const provider = new TestTreeProviderLite(2);
			const config = new TreeViewConfiguration({
				schema: stringSchema,
			});
			const view1 = provider.trees[0].viewWith(config);
			const view2 = provider.trees[1].viewWith(config);
			view1.initialize("x");
			view2.initialize("x");

			provider.synchronizeMessages();
			assert.equal(view1.root, "x");
		});

		it("noop upgrade", () => {
			const tree = DebugSharedTree.create(new MockSharedTreeRuntime());

			const config = new TreeViewConfiguration({
				schema: numberSchema,
			});
			const view1 = tree.viewWith(config);
			view1.initialize(0);
			// Noop upgrade
			view1.upgradeSchema();
			view1.dispose();

			const view2 = tree.viewWith(config);
			// Noop upgrade on separate view.
			view2.upgradeSchema();
		});

		it("unhydrated optional tree input", () => {
			const tree = DebugSharedTree.create(new MockSharedTreeRuntime());
			const sb = new SchemaFactory("test-factory");
			class Foo extends sb.object("Foo", {}) {}

			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: SchemaFactory.optional(Foo) }),
			);
			const unhydratedInitialTree = new Foo({});
			view.initialize(unhydratedInitialTree);

			assert(view.root === unhydratedInitialTree);
		});

		it("unhydrated required tree input", () => {
			// Initializing to a schema with a required root goes through a three-phase initialization.
			// First an optional version of the schema is set, then the content is set, and finally the required schema is set.
			// This is more likely to break hydration than the optional case above.

			const tree = DebugSharedTree.create(new MockSharedTreeRuntime());
			const sb = new SchemaFactory("test-factory");
			class Foo extends sb.object("Foo", {}) {}

			const view = tree.viewWith(new TreeViewConfiguration({ schema: Foo }));
			const unhydratedInitialTree = new Foo({});
			view.initialize(unhydratedInitialTree);

			assert(view.root === unhydratedInitialTree);
		});
	});

	it("handle in op", async () => {
		const provider = await TestTreeProvider.create(
			2,
			SummarizeType.disabled,
			configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				treeEncodeType: TreeCompressionStrategy.Uncompressed,
			}).getFactory(),
		);
		assert(provider.trees[0].isAttached());
		assert(provider.trees[1].isAttached());
		provider.trees[0].kernel.checkout.updateSchema(
			toInitialSchema(SchemaFactory.optional(handleSchema)),
		);

		const field = provider.trees[0].kernel.getEditor().optionalField({
			parent: undefined,
			field: rootFieldKey,
		});
		field.set(
			chunkFromJsonableTrees([
				{
					type: brand(handleSchema.identifier),
					value: provider.trees[0].handle,
				},
			]),
			true,
		);
		await provider.ensureSynchronized();
	});

	it("end-to-end", () => {
		const sharedTree = treeTestFactory();
		const view = sharedTree.viewWith(
			new TreeViewConfiguration({
				schema: SchemaFactory.number,
				enableSchemaValidation,
			}),
		);
		view.initialize(1);
		assert.equal(view.root, 1);
		view.root = 2;
		assert.equal(view.root, 2);
	});

	it("contentSnapshot", () => {
		const sharedTree = treeTestFactory();
		{
			const snapshot = sharedTree.contentSnapshot();
			assert.deepEqual(snapshot.tree, []);
			expectSchemaEqual(snapshot.schema, {
				rootFieldSchema: storedEmptyFieldSchema,
				nodeSchema: new Map(),
			});
		}

		sharedTree
			.viewWith(new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }))
			.initialize(["x"]);

		{
			const snapshot = sharedTree.contentSnapshot();
			assert.deepEqual(snapshot.tree, [
				{
					type: `com.fluidframework.json.array`,
					fields: {
						[EmptyKey]: [{ type: "com.fluidframework.leaf.string", value: "x" }],
					},
				},
			]);
			expectSchemaEqual(snapshot.schema, toInitialSchema(StringArray));
		}
	});

	it("exposes stored schema versions", () => {
		const libraryId = "test";
		const tree = treeTestFactory();
		const view = tree.viewWith(
			new TreeViewConfigurationAlpha({
				schema: numberSchema,
				schemaIdentity: identifySchema({ schemaVersion: { [libraryId]: 1 } }),
			}),
		);

		assert.equal(tree.storedSchemaVersion, undefined);
		view.initialize(1);
		assert.deepEqual(tree.storedSchemaVersion, new Map([["test", 1]]));
	});

	it("can be connected to another tree", async () => {
		const provider = await TestTreeProvider.create(2);
		assert(provider.trees[0].isAttached());
		assert(provider.trees[1].isAttached());

		const value = "42";

		// Apply an edit to the first tree which inserts a node with a value
		const view = provider.trees[0].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view.initialize([value]);

		// Ensure that the first tree has the state we expect
		assert.deepEqual([...view.root], [value]);
		expectSchemaEqual(provider.trees[0].kernel.storedSchema, toInitialSchema(StringArray));
		// Ensure that the second tree receives the expected state from the first tree
		await provider.ensureSynchronized();
		validateTreeConsistency(provider.trees[0], provider.trees[1]);
		// Ensure that a tree which connects after the edit has already happened also catches up
		const joinedLaterTree = await provider.createTree();
		validateTreeConsistency(provider.trees[0], joinedLaterTree);
	});

	describe("formatted text chunk counts", () => {
		const text = "ab".repeat(500);
		const configuration = new TreeViewConfiguration({ schema: FormattedTextTest.Tree });
		const factory = configuredSharedTree({
			jsonValidator: FormatValidatorBasic,
			forest: ForestTypeOptimized,
		}).getFactory();

		function assertReasonableChunkCount(tree: ITree, description: string): void {
			const forest = (tree as ITreePrivate).kernel.checkout.forest;
			assert(forest instanceof ChunkedForest);
			const roots = forest.roots.fields.get(rootFieldKey);
			assert(roots !== undefined);
			const visited = new Set<TreeChunk>();
			const pending = [...roots];
			while (pending.length > 0) {
				const chunk = pending.pop();
				assert(chunk !== undefined);
				if (visited.has(chunk)) {
					continue;
				}
				visited.add(chunk);
				if (chunk instanceof BasicChunk) {
					for (const children of chunk.fields.values()) {
						pending.push(...children);
					}
				} else if (chunk instanceof SequenceChunk) {
					pending.push(...chunk.subChunks);
				} else {
					assert(chunk instanceof UniformChunk);
				}
			}
			const maximumChunkCount = text.length * 4;
			assert(
				visited.size <= maximumChunkCount,
				`${description}: expected at most ${maximumChunkCount} chunks for ${text.length} characters, found ${visited.size}`,
			);
		}

		it("loads formatted text into a compact chunked forest", async () => {
			const provider = await TestTreeProvider.create(1, SummarizeType.onDemand, factory);
			const view = provider.trees[0].viewWith(configuration);
			view.initialize(FormattedTextTest.Tree.fromString(text));
			await provider.ensureSynchronized();
			await provider.summarize();
			const loadedTree = await provider.createTree();
			const loadedView = loadedTree.viewWith(configuration);
			assert.equal(loadedView.root.fullString(), text);
			assertReasonableChunkCount(loadedTree, "Summary load");
		});

		it("loads formatted text when schema storage is delayed", async () => {
			const provider = new TestTreeProviderLite(1, factory);
			const tree = provider.trees[0];
			const view = tree.viewWith(configuration);
			view.initialize(FormattedTextTest.Tree.fromString(text));
			provider.synchronizeMessages();
			const { summary } = await tree.summarize();
			const storage = MockStorage.createFromSummary(summary);
			const readBlob = storage.readBlob.bind(storage);
			let delayedSchema = false;
			storage.readBlob = async (path) => {
				if (path.endsWith("/SchemaString")) {
					delayedSchema = true;
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
				return readBlob(path);
			};
			const runtime = new MockFluidDataStoreRuntime({
				idCompressor: provider.getCompressor(tree),
			});
			const loadedTree = await factory.load(
				runtime,
				"loaded",
				{
					deltaConnection: runtime.createDeltaConnection(),
					objectStorage: storage,
				},
				factory.attributes,
			);
			assert(delayedSchema);
			const loadedView = loadedTree.viewWith(configuration);
			assert.equal(loadedView.root.fullString(), text);
			assertReasonableChunkCount(loadedTree, "Delayed schema load");
		});

		it("inserts formatted text into compact local and remote chunked forests", () => {
			const provider = new TestTreeProviderLite(2, factory);
			const [sender, receiver] = provider.trees;
			const senderView = sender.viewWith(configuration);
			senderView.initialize(FormattedTextTest.Tree.fromString(""));
			provider.synchronizeMessages();
			const receiverView = receiver.viewWith(configuration);
			senderView.root.insertAt(0, text);
			provider.synchronizeMessages();
			assert.equal(senderView.root.fullString(), text);
			assert.equal(receiverView.root.fullString(), text);
			assertReasonableChunkCount(sender, "Local insertion");
			assertReasonableChunkCount(receiver, "Remote insertion");
		});
	});

	it("loads schema before reading forest storage", async () => {
		const factory = configuredSharedTree({ forest: ForestTypeOptimized }).getFactory();
		const provider = new TestTreeProviderLite(1, factory);
		const tree = provider.trees[0];
		const configuration = new TreeViewConfiguration({ schema: StringArray });
		tree.viewWith(configuration).initialize(["loaded"]);
		provider.synchronizeMessages();
		const { summary } = await tree.summarize();
		const storage = MockStorage.createFromSummary(summary);
		const readBlob = storage.readBlob.bind(storage);
		let schemaReadCompleted = false;
		let forestRead = false;
		storage.readBlob = async (path) => {
			if (path.endsWith("/SchemaString")) {
				await new Promise<void>((resolve) => setImmediate(resolve));
				const contents = await readBlob(path);
				schemaReadCompleted = true;
				return contents;
			}
			if (path.includes("/Forest/")) {
				assert(schemaReadCompleted, "Forest storage must not be read before schema loading");
				forestRead = true;
			}
			return readBlob(path);
		};
		const runtime = new MockFluidDataStoreRuntime({
			idCompressor: provider.getCompressor(tree),
		});
		const loadedTree = await factory.load(
			runtime,
			"loaded",
			{
				deltaConnection: runtime.createDeltaConnection(),
				objectStorage: storage,
			},
			factory.attributes,
		);
		assert(schemaReadCompleted);
		assert(forestRead);
		assert.deepEqual([...loadedTree.viewWith(configuration).root], ["loaded"]);
	});

	it("can summarize and load", async () => {
		const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
		const value = 42;
		provider.trees[0]
			.viewWith(
				new TreeViewConfiguration({
					schema: JsonAsTree.Array,
					enableSchemaValidation: false,
				}),
			)
			.initialize(new JsonAsTree.Array([value]));

		await provider.summarize();
		await provider.ensureSynchronized();
		const loadingTree = await provider.createTree();
		validateTreeContent(loadingTree.kernel.checkout, {
			schema: JsonAsTree.Array,
			initialTree: [value],
		});
	});

	/**
	 * Create a new summary, and assert that the SummaryType of the SchemaString is `summaryType`.
	 */
	async function validateSchemaStringType(
		provider: ITestTreeProvider,
		treeId: string,
		summaryType: SummaryType,
	) {
		const a = (await provider.containers[0].getEntryPoint()) as TestFluidObjectInternal;
		const id = a.runtime.id;

		const { summaryTree } = await provider.summarize();

		assert.equal(
			summaryTree.tree[".channels"].type,
			SummaryType.Tree,
			"Runtime summary tree not created for blob dds test",
		);
		const dataObjectTree = summaryTree.tree[".channels"].tree[id];
		assert.equal(
			dataObjectTree.type,
			SummaryType.Tree,
			"Data store summary tree not created for blob dds test",
		);
		const dataObjectChannelsTree = dataObjectTree.tree[".channels"];
		assert.equal(
			dataObjectChannelsTree.type,
			SummaryType.Tree,
			"Data store channels tree not created for blob dds test",
		);
		const ddsTree = dataObjectChannelsTree.tree[treeId];
		assert.equal(ddsTree.type, SummaryType.Tree, "Blob dds tree not created");
		const indexes = ddsTree.tree.indexes;
		assert.equal(indexes.type, SummaryType.Tree, "Blob Indexes tree not created");
		const schema = indexes.tree.Schema;
		assert.equal(schema.type, SummaryType.Tree, "Blob Schema tree not created");
		assert.equal(schema.tree.SchemaString.type, summaryType);
	}

	describe("schema index summarization", () => {
		describe("incrementally reuses previous blobs", () => {
			it("on a client which never uploaded a blob", async () => {
				const containerRuntimeFactory = new MockContainerRuntimeFactory();
				const dataStoreRuntime1 = new MockFluidDataStoreRuntime();
				const dataStoreRuntime2 = new MockFluidDataStoreRuntime();
				const factory = SharedTreeTestFactory.build(() => {});

				containerRuntimeFactory.createContainerRuntime(dataStoreRuntime1);
				containerRuntimeFactory.createContainerRuntime(dataStoreRuntime2);
				const tree1 = factory.create(dataStoreRuntime1, "A");
				tree1.connect({
					deltaConnection: dataStoreRuntime1.createDeltaConnection(),
					objectStorage: new MockStorage(),
				});

				const sf = new SchemaFactory("test");
				const node = sf.objectRecursive("test node", {
					child: sf.optionalRecursive([() => node, sf.number]),
				});
				{
					type _check = ValidateRecursiveSchema<typeof node>;
				}

				const view = tree1.viewWith(
					new TreeViewConfiguration({
						schema: sf.optional(node),
						enableSchemaValidation,
					}),
				);
				view.initialize(undefined);

				view.root = new node({ child: undefined });
				containerRuntimeFactory.processAllMessages();

				const tree1SummarizeResult = await tree1.summarize();
				const tree2 = await factory.load(
					dataStoreRuntime2,
					"B",
					{
						deltaConnection: dataStoreRuntime2.createDeltaConnection(),
						objectStorage: MockStorage.createFromSummary(tree1SummarizeResult.summary),
					},
					factory.attributes,
				);

				containerRuntimeFactory.processAllMessages();
				const incrementalSummaryContext = {
					summarySequenceNumber: dataStoreRuntime1.deltaManagerInternal.lastSequenceNumber,

					latestSummarySequenceNumber:
						dataStoreRuntime1.deltaManagerInternal.lastSequenceNumber,

					summaryPath: "test",
				};
				const summaryTree = await tree2.summarize(
					undefined,
					undefined,
					undefined,
					incrementalSummaryContext,
				);
				containerRuntimeFactory.processAllMessages();
				const indexes = summaryTree.summary.tree.indexes;
				assert.equal(indexes.type, SummaryType.Tree, "Indexes must be a tree");
				const schemaBlob = indexes.tree.Schema;
				assert.equal(schemaBlob.type, SummaryType.Tree, "Blob Schema tree not created");
				assert.equal(
					schemaBlob.tree.SchemaString.type,
					SummaryType.Handle,
					"schemaString should be a handle",
				);
			});

			it("on a client which uploaded a blob", async () => {
				const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
				await provider.ensureSynchronized();
				const tree = provider.trees[0];
				const view = tree.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				);
				view.initialize([]);
				await provider.ensureSynchronized();
				await provider.summarize();
				view.root.insertAt(0, "A");
				await provider.ensureSynchronized();
				await validateSchemaStringType(provider, provider.trees[0].id, SummaryType.Handle);
			});
		});

		describe("uploads new schema data", () => {
			it("without incremental summary context", async () => {
				const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
				await provider.ensureSynchronized();
				const summaryTree = await provider.trees[0].summarize();
				const indexes = summaryTree.summary.tree.indexes;
				assert.equal(indexes.type, SummaryType.Tree, "Indexes must be a tree");
				const schemaBlob = indexes.tree.Schema;
				assert(schemaBlob.type === SummaryType.Tree, "Blob Schema tree not created");
				assert.equal(
					schemaBlob.tree.SchemaString.type,
					SummaryType.Blob,
					"schemaString should be a Blob",
				);
			});

			it("when it has changed since the last summary", async () => {
				const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
				await provider.ensureSynchronized();
				const tree = provider.trees[0];
				const view = tree.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				);
				view.initialize([]);
				await provider.ensureSynchronized();
				await provider.summarize();
				view.root.insertAtStart("A");
				await provider.ensureSynchronized();
				await validateSchemaStringType(provider, provider.trees[0].id, SummaryType.Handle);
				view.dispose();
				const view2 = tree.viewWith(
					new TreeViewConfiguration({ schema: JsonAsTree.Array, enableSchemaValidation }),
				);
				view2.upgradeSchema();
				await provider.ensureSynchronized();
				await validateSchemaStringType(provider, provider.trees[0].id, SummaryType.Blob);
			});
		});
	});

	it("can load from summary", async () => {
		const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
		const [tree1] = provider.trees;

		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize(["A"]);
		await provider.ensureSynchronized();

		// Have tree1 make a summary
		await provider.summarize();

		// Ensure all trees are now caught up
		await provider.ensureSynchronized();

		// Load the last summary
		const loadedTree = await provider.createTree();
		const view2 = loadedTree.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);

		// Check schema loaded
		assert(view2.compatibility.canView);
		// Check content loaded
		assert.deepEqual([...view2.root], ["A"]);
	});

	it("preserves newer document content through older-client upgrades, summary, and reload", async () => {
		const factory = new SchemaFactoryAlpha("persistedTaskRollout");
		class Reminder extends factory.object("Reminder", {
			message: factory.string,
		}) {}
		const stagedPriority = factory.types([factory.number, factory.staged(factory.string)]);
		const stagedHours = factory.stagedOptional(factory.number);
		class Before extends factory.object("Task", {
			title: factory.string,
			priority: stagedPriority,
			estimatedHours: stagedHours,
			isApproved: factory.optional(factory.boolean),
		}) {}

		// Fully enable string priorities and optional effort estimates, retire approval, and add reminders in the later schema.
		class After extends factory.object("Task", {
			title: factory.string,
			reminder: factory.optional(Reminder),
			priority: [factory.number, factory.string],
			estimatedHours: factory.optional(factory.number),
		}) {}

		// The older view restores approval while retaining the newer document's reminder definition and enabled staged upgrades.
		class Expected extends factory.object("Task", {
			title: factory.string,
			reminder: factory.optional(Reminder),
			priority: [factory.number, factory.string],
			estimatedHours: factory.optional(factory.number),
			isApproved: factory.optional(factory.boolean),
		}) {}

		const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
		const [tree] = provider.trees;
		const creator = tree.viewWith(
			new TreeViewConfiguration({ schema: After, enableSchemaValidation }),
		);
		creator.initialize({
			title: "Prepare release",
			reminder: { message: "Ask the reviewer" },
			priority: "high",
		});
		await provider.ensureSynchronized();
		creator.dispose();

		// Load the newer document with the older staged schema, then persist its composed upgrade.
		const config = new TreeViewConfigurationAlpha({
			schema: Before,
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.restrictive,
			enableSchemaValidation,
		});
		const older = tree.viewWith(config);
		assert.equal(older.compatibility.canView, false);
		assert.equal(older.compatibility.canUpgrade, true);
		older.upgradeSchema();
		older.root.isApproved = true;
		await provider.ensureSynchronized();
		await provider.summarize();
		await provider.ensureSynchronized();

		// Load new clients from the summary, not merely new views on an existing checkout.
		const loadedTree = await provider.createTree();
		const loaded = loadedTree.viewWith(config);
		expectSchemaEqual(loadedTree.kernel.checkout.storedSchema, toInitialSchema(Expected));
		assert.equal(loaded.compatibility.canView, true);
		assert.equal(loaded.root.priority, "high");
		assert.equal(loaded.root.estimatedHours, undefined);
		assert.equal(loaded.root.isApproved, true);
		assert.equal("reminder" in loaded.root, false);
		loaded.dispose();

		// A view that declares reminders must recover the node and content that the older client's upgrade preserved.
		const inspectingTree = await provider.createTree();
		const inspecting = inspectingTree.viewWith(
			new TreeViewConfiguration({ schema: Expected, enableSchemaValidation }),
		);
		assert.equal(inspecting.root.reminder?.message, "Ask the reviewer");

		// Backport an optional `label` to the older client without changing its staged declarations.
		// Reloading the newer document must not prevent that client from composing another upgrade.
		class BeforeWithLabel extends factory.object("Task", {
			title: factory.string,
			priority: stagedPriority,
			estimatedHours: stagedHours,
			isApproved: factory.optional(factory.boolean),
			label: factory.optional(factory.string),
		}) {}

		// Only `label` is new; all fields and types retained in the previous summary must survive again.
		class ExpectedLater extends factory.object("Task", {
			title: factory.string,
			reminder: factory.optional(Reminder),
			priority: [factory.number, factory.string],
			estimatedHours: factory.optional(factory.number),
			isApproved: factory.optional(factory.boolean),
			label: factory.optional(factory.string),
		}) {}
		const patchedOlder = loadedTree.viewWith(
			new TreeViewConfigurationAlpha({
				schema: BeforeWithLabel,
				stagedUpgradePolicy: StagedSchemaUpgradePolicy.restrictive,
				enableSchemaValidation,
			}),
		);
		assert.equal(patchedOlder.compatibility.canView, false);
		assert.equal(patchedOlder.compatibility.canUpgrade, true);
		patchedOlder.upgradeSchema();
		patchedOlder.root.label = "Ready";
		patchedOlder.root.priority = "urgent";
		patchedOlder.root.estimatedHours = 4;
		patchedOlder.root.estimatedHours = undefined;
		await provider.ensureSynchronized();

		expectSchemaEqual(loadedTree.kernel.checkout.storedSchema, toInitialSchema(ExpectedLater));
		expectSchemaEqual(
			inspectingTree.kernel.checkout.storedSchema,
			toInitialSchema(ExpectedLater),
		);
		assert.equal(patchedOlder.compatibility.canView, true);
		assert.equal(patchedOlder.root.label, "Ready");
		assert.equal(inspecting.root.priority, "urgent");
		assert.equal(inspecting.root.estimatedHours, undefined);
		assert.equal(inspecting.root.reminder?.message, "Ask the reviewer");
	});

	it("can process ops after loading from summary", async () => {
		const provider = await TestTreeProvider.create(3, SummarizeType.onDemand);
		const [container1, container2, container3] = provider.containers;
		const [tree1, tree2, tree3] = provider.trees;

		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize(["Z", "A", "C"]);
		await provider.ensureSynchronized();

		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		const view3 = tree3.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);

		// Stop the processing of incoming changes on tree3 so that it does not learn about the deletion of Z
		await provider.opProcessingController.pauseProcessing(container3);

		// Remove Z
		view2.root.removeAt(0);

		// Ensure tree2 has a chance to send deletion of Z
		await provider.opProcessingController.processOutgoing(container2);

		// Ensure tree1 has a chance to receive the deletion of Z before putting out a summary
		await provider.opProcessingController.processIncoming(container1);
		assert.deepEqual([...view1.root], ["A", "C"]);

		// Have tree1 make a summary
		// Summarized state: A C
		await provider.summarize();

		// Insert B between A and C (without knowing of Z being removed)
		view3.root.insertAt(2, "B");

		// Ensure the insertion of B is sent for processing by tree3 before tree3 receives the deletion of Z
		await provider.opProcessingController.processOutgoing(container3);

		// Allow tree3 to receive further changes (i.e., the deletion of Z)
		provider.opProcessingController.resumeProcessing(container3);

		// Ensure all trees are now caught up
		await provider.ensureSynchronized();

		// Load the last summary (state: "AC") and process the deletion of Z and insertion of B
		const loadedTree = await provider.createTree();
		const view4 = loadedTree.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);

		// Ensure tree4 has a chance to process trailing ops.
		await provider.ensureSynchronized();

		// Trees 1 through 3 should get the correct end state (ABC) whether we include EditManager data
		// in summaries or not.
		const expectedValues = ["A", "B", "C"];
		assert.deepEqual([...view1.root], expectedValues);
		assert.deepEqual([...view2.root], expectedValues);
		assert.deepEqual([...view3.root], expectedValues);
		// tree4 should only get the correct end state if it was able to get the adequate
		// EditManager state from the summary. Specifically, in order to correctly rebase the insert
		// of B, tree4 needs to have a local copy of the edit that removed Z, so it can
		// rebase the insertion of  B over that edit.
		// Without that, it will interpret the insertion of B based on the current state, yielding
		// the order ACB.
		assert.deepEqual([...view4.root], expectedValues);
	});

	it("can load a summary from a tree and receive edits of the new state", async () => {
		const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
		const [summarizingTree] = provider.trees;
		const view = summarizingTree.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view.initialize(["a", "b", "c"]);
		await provider.ensureSynchronized();
		await provider.summarize();
		const loadingTree = await provider.createTree();
		view.root.removeAt(0);
		await provider.ensureSynchronized();
		validateTreeContent(loadingTree.kernel.checkout, {
			schema: StringArray,
			initialTree: ["b", "c"],
		});
	});

	for (const { attachState, lastToFinish } of [
		AttachState.Detached,
		AttachState.Attached,
	].flatMap((runtimeAttachState) =>
		["edit manager", "schema"].map((componentName) => ({
			attachState: runtimeAttachState,
			lastToFinish: componentName,
		})),
	)) {
		it(`restores sequencing while ${attachState} when ${lastToFinish} finishes last`, async () => {
			const factory = DefaultTestSharedTreeKind.getFactory();
			const runtime = new MockFluidDataStoreRuntime({ attachState: AttachState.Detached });
			const source = factory.create(runtime, "source");
			const configuration = new TreeViewConfiguration({ schema: StringArray });
			const sourceView = source.viewWith(configuration);
			sourceView.initialize(["a"]);
			asAlpha(sourceView).fork();
			sourceView.root.insertAtEnd("b");
			const { summary } = await source.summarize();
			const storage = MockStorage.createFromSummary(summary);
			const readBlob = storage.readBlob.bind(storage);
			const editManagerStarted = new Deferred<void>();
			const releaseEditManager = new Deferred<void>();
			const schemaStarted = new Deferred<void>();
			const releaseSchema = new Deferred<void>();
			storage.readBlob = async (path) => {
				if (path.endsWith(`/${stringKey}`)) {
					editManagerStarted.resolve();
					await releaseEditManager.promise;
				} else if (path.endsWith("/SchemaString")) {
					schemaStarted.resolve();
					await releaseSchema.promise;
				}
				return readBlob(path);
			};
			const targetRuntime = new MockFluidDataStoreRuntime({
				attachState,
				idCompressor: runtime.idCompressor,
			});
			new MockContainerRuntimeFactory().createContainerRuntime(targetRuntime);
			let loadFinished = false;
			const loading = factory
				.load(
					targetRuntime,
					"target",
					{
						deltaConnection: targetRuntime.createDeltaConnection(),
						objectStorage: storage,
					},
					factory.attributes,
				)
				.then((tree) => {
					loadFinished = true;
					return tree;
				});
			await Promise.all([editManagerStarted.promise, schemaStarted.promise]);
			const [first, last] =
				lastToFinish === "edit manager"
					? [releaseSchema, releaseEditManager]
					: [releaseEditManager, releaseSchema];
			first.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert(!loadFinished, "Loading must wait for every component");
			last.resolve();
			const target = await loading;
			const targetView = target.viewWith(configuration);
			assert.deepEqual([...targetView.root], ["a", "b"]);
			targetView.root.insertAtEnd("c");
			assert.deepEqual([...targetView.root], ["a", "b", "c"]);
		});
	}

	for (const failingBlob of [stringKey, "SchemaString"]) {
		it(`rejects a failed ${failingBlob} read while another summary component is pending`, async () => {
			const factory = DefaultTestSharedTreeKind.getFactory();
			const runtime = new MockFluidDataStoreRuntime({ attachState: AttachState.Detached });
			const source = factory.create(runtime, "source");
			source.viewWith(new TreeViewConfiguration({ schema: StringArray })).initialize(["a"]);
			const { summary } = await source.summarize();
			const storage = MockStorage.createFromSummary(summary);
			const readBlob = storage.readBlob.bind(storage);
			const otherBlob = failingBlob === stringKey ? "SchemaString" : stringKey;
			const failingReadStarted = new Deferred<void>();
			const otherReadStarted = new Deferred<void>();
			const failRead = new Deferred<void>();
			const releaseOtherRead = new Deferred<void>();
			storage.readBlob = async (path) => {
				if (path.endsWith(`/${failingBlob}`)) {
					failingReadStarted.resolve();
					await failRead.promise;
					throw new Error("Intentional summary read failure");
				}
				if (path.endsWith(`/${otherBlob}`)) {
					otherReadStarted.resolve();
					await releaseOtherRead.promise;
				}
				return readBlob(path);
			};
			const rejected = assert.rejects(
				factory.load(
					runtime,
					"target",
					{
						deltaConnection: runtime.createDeltaConnection(),
						objectStorage: storage,
					},
					factory.attributes,
				),
				/Intentional summary read failure/,
			);
			await Promise.all([failingReadStarted.promise, otherReadStarted.promise]);
			failRead.resolve();
			await rejected;
			releaseOtherRead.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
		});
	}

	it("can load a summary while detached", async () => {
		// This test exercises the case where a detached tree loads a summary from another detached tree.
		// Both trees in this test are detached for the whole duration of the test (because of the `attachState` argument passed to the mock runtime below).
		// Detached trees are not connected to the sequencing service, but they still "sequence" their edits as if they were totally ordered.
		// The second tree must take care to avoid sequencing its edits with sequence numbers that the first tree already used.
		// If it doesn't, the second tree will throw an error when trying to sequence a commit with sequence number that has "gone backwards" and this test will fail.
		const sharedTreeFactory = DefaultTestSharedTreeKind.getFactory();
		const runtime = new MockFluidDataStoreRuntime({
			attachState: AttachState.Detached,
		});
		const tree = sharedTreeFactory.create(runtime, "tree");
		const runtimeFactory = new MockContainerRuntimeFactory();
		runtimeFactory.createContainerRuntime(runtime);

		const view = tree.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view.initialize(["a"]);
		// Create a branch to prevent the EditManager from evicting all of its commits - otherwise, the summary won't have these edits in the trunk.
		asAlpha(view).fork();
		view.root.insertAtEnd("b");

		const treeSummarizeResult = await tree.summarize();
		const tree2 = await sharedTreeFactory.load(
			runtime,
			"tree2",
			{
				deltaConnection: runtime.createDeltaConnection(),
				objectStorage: MockStorage.createFromSummary(treeSummarizeResult.summary),
			},
			sharedTreeFactory.attributes,
		);

		const loadedView = tree2.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);

		loadedView.root.insertAtEnd("c");

		validateTreeContent(tree2.kernel.checkout, {
			schema: StringArray,
			initialTree: ["a", "b", "c"],
		});
	});

	it("can load a summary from a tree and receive edits that require detached tree refreshers", async () => {
		const provider = await TestTreeProvider.create(1, SummarizeType.onDemand);
		const [summarizingTree] = provider.trees;
		const view = summarizingTree.viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		view.initialize(["a", "b", "c"]);

		const { undoStack, unsubscribe } = createTestUndoRedoStacks(
			summarizingTree.kernel.checkout.events,
		);

		view.root.removeAt(0);

		validateTreeContent(summarizingTree.kernel.checkout, {
			schema: StringArray,
			initialTree: ["b", "c"],
		});

		await provider.ensureSynchronized();
		await provider.summarize();

		const loadingTree = await provider.createTree();

		const revertible = undoStack.pop();
		assert(revertible !== undefined, "expected undo stack to have an entry");
		revertible.revert();

		validateTreeContent(summarizingTree.kernel.checkout, {
			schema: StringArray,
			initialTree: ["a", "b", "c"],
		});

		await provider.ensureSynchronized();

		validateTreeContent(loadingTree.kernel.checkout, {
			schema: StringArray,
			initialTree: ["a", "b", "c"],
		});
		unsubscribe();
	});

	it("can summarize local edits in the attach summary", async () => {
		const onCreate = (tree: ITreePrivate) => {
			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view.initialize([]);
			view.root.insertAtStart("A");
			view.root.insertAtEnd("C");
			assert.deepEqual([...view.root], ["A", "C"]);
			view.dispose();
		};
		const provider = await TestTreeProvider.create(
			1,
			SummarizeType.onDemand,
			SharedTreeTestFactory.build(onCreate),
		);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		assert.deepEqual([...view1.root], ["A", "C"]);
		await provider.ensureSynchronized();
		const tree2 = await provider.createTree();
		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);

		// Check that the joining tree was initialized with data from the attach summary
		assert.deepEqual([...view2.root], ["A", "C"]);

		// Check that further edits are interpreted properly
		view1.root.insertAt(1, "B");
		await provider.ensureSynchronized();
		assert.deepEqual([...view1.root], ["A", "B", "C"]);
		assert.deepEqual([...view2.root], ["A", "B", "C"]);
	});

	it("can tolerate local edits submitted as part of a transaction in the attach summary", async () => {
		const onCreate = (tree: ITreePrivate) => {
			// Schematize uses a transaction as well
			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view.initialize([]);
			Tree.runTransaction(view, () => {
				view.root.insertAtStart("A");
				view.root.insertAt(1, "C");
			});
			assert.deepEqual([...view.root], ["A", "C"]);
			view.dispose();
		};
		const provider = await TestTreeProvider.create(
			1,
			SummarizeType.onDemand,
			SharedTreeTestFactory.build(onCreate),
		);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		assert.deepEqual([...view1.root], ["A", "C"]);
		const tree2 = await provider.createTree();
		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		// Check that the joining tree was initialized with data from the attach summary
		assert.deepEqual([...view2.root], ["A", "C"]);

		// Check that further edits are interpreted properly
		view1.root.insertAt(1, "B");
		await provider.ensureSynchronized();
		assert.deepEqual([...view1.root], ["A", "B", "C"]);
		assert.deepEqual([...view2.root], ["A", "B", "C"]);
	});

	// AB#5745: Enable this test once it passes.
	// TODO: above mentioned task is done, but this still fails. Fix it.
	it.skip("can tolerate incomplete transactions when attaching", async () => {
		const onCreate = (tree: ITreePrivate) => {
			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view.initialize([]);
			const viewUpgrade = tree.viewWith(
				new TreeViewConfiguration({ schema: JsonAsTree.Array, enableSchemaValidation }),
			);
			viewUpgrade.upgradeSchema();
			tree.kernel.checkout.transaction.start();
			viewUpgrade.root.insertAtStart("A");
			viewUpgrade.root.insertAt(1, "C");
			assert.deepEqual([...viewUpgrade.root], ["A", "C"]);
			viewUpgrade.dispose();
		};
		const provider = await TestTreeProvider.create(
			1,
			SummarizeType.onDemand,
			SharedTreeTestFactory.build(onCreate),
		);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize([]);
		assert.deepEqual([...view1.root], ["A", "C"]);
		const tree2 = await provider.createTree();
		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		tree1.kernel.checkout.transaction.commit();
		// Check that the joining tree was initialized with data from the attach summary
		assert.deepEqual(tree2, []);

		await provider.ensureSynchronized();
		assert.deepEqual([...view1.root], ["A", "C"]);
		assert.deepEqual([...view2.root], ["A", "C"]);

		// Check that further edits are interpreted properly
		view1.root.insertAt(1, "B");
		await provider.ensureSynchronized();
		assert.deepEqual([...view1.root], ["A", "B", "C"]);
		assert.deepEqual([...view2.root], ["A", "B", "C"]);
	});

	describe("Trunk Trimming", () => {
		it("does not trim merged commits during detached change events", () => {
			const tree = DefaultTestSharedTreeKind.getFactory().create(
				new MockFluidDataStoreRuntime({
					attachState: AttachState.Detached,
					idCompressor: createSnapshotCompressor(),
				}),
				"tree",
			);
			assert.equal(tree.isAttached(), false);
			const view = tree.kernel.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view.initialize([]);
			// eslint-disable-next-line @typescript-eslint/dot-notation -- The edit manager is private.
			tree.kernel["editManager"].setHistoryRetention(1);

			const fork = view.fork();
			fork.root.insertAtEnd("A");
			fork.root.insertAtEnd("B");
			fork.root.insertAtEnd("C");

			const branch = tree.kernel.checkout.mainBranch;
			let observedCommitCount = 0;
			branch.events.on("afterChange", (event) => {
				if (event.type === "append") {
					for (const commit of event.newCommits) {
						assert.equal(commit.wasTrimmed, undefined);
						observedCommitCount++;
					}
				}
			});

			view.merge(fork);

			assert.equal(observedCommitCount, 3);
			assert.deepEqual([...view.root], ["A", "B", "C"]);
		});

		it("has bounded memory growth in EditManager", () => {
			const provider = new TestTreeProviderLite(2);
			const viewInit = provider.trees[0].viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			viewInit.initialize([]);
			viewInit.dispose();
			provider.synchronizeMessages();

			const [view1, view2] = provider.trees.map((t) =>
				t.viewWith(new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation })),
			);

			// Make some arbitrary number of edits
			for (let i = 0; i < 10; ++i) {
				view1.root.insertAtStart("");
			}

			provider.synchronizeMessages();

			assert.equal(provider.trees[0].kernel.checkout.branchHistory.length, 10);
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, 10);

			// These two edits will have ref numbers that correspond to the last of the above edits
			view1.root.insertAtStart("");
			view2.root.insertAtStart("");

			// This synchronization point should ensure that both trees see the edits with the higher ref numbers.
			provider.synchronizeMessages();

			assert.equal(provider.trees[0].kernel.checkout.branchHistory.length, 2);
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, 2);
		});

		/**
		 * Gets all commits reachable from the given commit, including the commit itself.
		 * Order: most recent commit first.
		 */
		function getHistory(
			commit: TreeBranchCommitMetadata | undefined,
		): TreeBranchCommitMetadata[] {
			const history: TreeBranchCommitMetadata[] = [];
			let currentCommit = commit;
			while (currentCommit !== undefined) {
				history.push(currentCommit);
				currentCommit = currentCommit.getParent();
			}
			return history;
		}

		/**
		 * Checks that all properties of the given commit are safe to read.
		 * @remarks
		 * This function recursively checks all ancestor commits.
		 */
		function checkHistorySafety(commit: TreeBranchCommitMetadata): void {
			assert.doesNotThrow(() => commit.revision);
			assert.doesNotThrow(() => commit.custom);
			assert.doesNotThrow(() => commit.customTree);
			assert.doesNotThrow(() => commit.getParent());
			const parent = commit.getParent();
			if (parent !== undefined) {
				checkHistorySafety(parent);
			}
		}

		it("branch history remains safe to read after trunk trimming", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					enableSharedBranches: true,
				}).getFactory(),
			);
			const viewInit = provider.trees[0].viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			viewInit.initialize([]);
			viewInit.dispose();
			provider.synchronizeMessages();

			const [view1, view2] = provider.trees.map((t) =>
				asAlpha(
					t.viewWith(
						new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
					),
				),
			);

			// Make some arbitrary number of edits
			view1.root.insertAtStart("A");
			view1.root.insertAtStart("B");
			view1.root.insertAtStart("C");

			provider.synchronizeMessages();

			assert.equal(provider.trees[0].kernel.checkout.branchHistory.length, 3);
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, 3);

			// Capture all commit metadata objects reachable before trimming
			const view1HistoryBeforeTrimming = getHistory(view1.branchHistory.getHead());
			const view2HistoryBeforeTrimming = getHistory(view2.branchHistory.getHead());
			const trimmedCommit = view1HistoryBeforeTrimming.at(-1);
			assert(trimmedCommit !== undefined);
			const revertTo = trimmedCommit.revertTo;
			assert(revertTo !== undefined);
			const boundaryCommit = view1HistoryBeforeTrimming.at(-2);
			assert(boundaryCommit !== undefined);
			const head = provider.trees[0].kernel.checkout.mainBranch.getHead();

			// Branch creation advances the minimum sequence number without changing the main branch's head.
			provider.trees[0].createSharedBranch();
			provider.trees[1].createSharedBranch();
			provider.synchronizeMessages();
			// Test-check: trimming should have occurred
			assert.equal(provider.trees[0].kernel.checkout.branchHistory.length, 1);
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, 1);
			assert.equal(provider.trees[0].kernel.checkout.mainBranch.getHead(), head);

			// Check that the newly reachable history post-trimming is safe to read
			checkHistorySafety(
				view1.branchHistory.getHead() ?? assert.fail("Expected view1 to have a head commit"),
			);
			checkHistorySafety(
				view2.branchHistory.getHead() ?? assert.fail("Expected view2 to have a head commit"),
			);

			// For each commit metadata object that might have been produced prior to trimming, check that it is still safe to read.
			for (const commit of view1HistoryBeforeTrimming) {
				checkHistorySafety(commit);
			}
			for (const commit of view2HistoryBeforeTrimming) {
				checkHistorySafety(commit);
			}

			assert.equal(trimmedCommit.revertTo, undefined);
			assert.throws(() => revertTo(), validateUsageError(/branch has changed/));
			assert.deepEqual([...view1.root], ["C", "B", "A"]);

			assert(boundaryCommit.revertTo !== undefined);
			boundaryCommit.revertTo();
			assert.deepEqual([...view1.root], ["B", "A"]);
		});

		// This covers in-memory retention only. See the "History retention configuration" suite below for the
		// summary round-trip behavior.
		it("does not evict trunk commits when retainHistory is enabled", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					retainHistory: true,
				}).getFactory(),
			);
			const viewInit = provider.trees[0].viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			viewInit.initialize([]);
			viewInit.dispose();
			provider.synchronizeMessages();

			const priorEditCount = provider.trees[0].kernel.checkout.branchHistory.length;
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, priorEditCount);

			const [view1, view2] = provider.trees.map((t) =>
				t.viewWith(new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation })),
			);

			const sequencedEditCount = 10;
			for (let i = 0; i < sequencedEditCount; ++i) {
				view1.root.insertAtStart("");
			}

			provider.synchronizeMessages();

			// These two edits will have ref numbers that correspond to the last of the above edits
			view1.root.insertAtStart("");
			view2.root.insertAtStart("");

			// This synchronization point should ensure that both trees see the edits with the higher ref numbers,
			// and would normally cause the earlier commits to be evicted from the trunk.
			provider.synchronizeMessages();

			// All of the edits (plus the two additional ones) should still be present on the trunk since
			// retainHistory prevents trunk commits from ever being trimmed.
			const expectedCount = priorEditCount + sequencedEditCount + 2;
			assert.equal(provider.trees[0].kernel.checkout.branchHistory.length, expectedCount);
			assert.equal(provider.trees[1].kernel.checkout.branchHistory.length, expectedCount);
		});
	});

	describe("History retention configuration", () => {
		/**
		 * Creates two connected trees and sequences enough edits that the collaboration window advances
		 * past most of them.
		 * @returns the provider and the number of trunk commits the first tree still holds in memory.
		 */
		function generateHistory(factory: IChannelFactory<ITree>): {
			provider: TestTreeProviderLite;
			retainedCommitCount: number;
		} {
			const provider = new TestTreeProviderLite(2, factory);
			const viewInit = provider.trees[0].viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			viewInit.initialize([]);
			viewInit.dispose();
			provider.synchronizeMessages();

			const [view1, view2] = provider.trees.map((t) =>
				t.viewWith(new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation })),
			);

			for (let i = 0; i < 10; ++i) {
				view1.root.insertAtStart("");
			}
			provider.synchronizeMessages();

			// These two edits have ref numbers corresponding to the last of the above edits, which advances
			// the collaboration window past them.
			view1.root.insertAtStart("");
			view2.root.insertAtStart("");
			provider.synchronizeMessages();

			return {
				provider,
				retainedCommitCount: trunkCommitCount(provider.trees[0]),
			};
		}

		/**
		 * Summarizes `tree` and loads a fresh client from the resulting summary.
		 * @param idCompressor - must be able to decode the revision tags in the summary, so this reuses the
		 * summarizing client's compressor rather than creating an empty one.
		 */
		async function loadFreshClient(
			tree: ITree,
			factory: IChannelFactory<ITree>,
			idCompressor: IIdCompressor,
		): Promise<ISharedTree> {
			const { summary } = await (tree as unknown as IChannel).summarize();
			const runtime = new MockFluidDataStoreRuntime({ idCompressor });
			return (await factory.load(
				runtime,
				"loaded",
				{
					deltaConnection: runtime.createDeltaConnection(),
					objectStorage: MockStorage.createFromSummary(summary),
				},
				factory.attributes,
			)) as ISharedTree;
		}

		function trunkCommitCount(tree: ISharedTree): number {
			return tree.kernel.checkout.branchHistory.length;
		}

		// Example: `retainHistory: 3` on a tree that has sequenced more than 3 commits outside the collaboration window.
		// The client keeps commits in the collaboration window plus enough older commits to reach at least 3 commits in total,
		// and a client loaded from that tree's summary holds the same commits.
		// A limit smaller than the collaboration window (such as 0 or 1) does not trim below the window,
		// and a very large limit (such as Number.MAX_SAFE_INTEGER) keeps every available commit.
		describe("numeric limits", () => {
			for (const retainHistory of [0, 1, 3, 5, Number.MAX_SAFE_INTEGER] as const) {
				it(`retains and persists history for retainHistory: ${retainHistory}`, async () => {
					const { retainedCommitCount: collaborationWindowCount } = generateHistory(
						configuredSharedTree({ jsonValidator: FormatValidatorBasic }).getFactory(),
					);
					const { retainedCommitCount: availableCommitCount } = generateHistory(
						configuredSharedTree({
							jsonValidator: FormatValidatorBasic,
							retainHistory: true,
						}).getFactory(),
					);
					const expectedCount = Math.max(
						collaborationWindowCount,
						Math.min(retainHistory, availableCommitCount),
					);

					const factory = configuredSharedTree({
						jsonValidator: FormatValidatorBasic,
						retainHistory,
					}).getFactory();
					const { provider } = generateHistory(factory);
					for (const peerTree of provider.trees) {
						assert.equal(trunkCommitCount(peerTree), expectedCount);
					}

					const tree = provider.trees[0];
					const loaded = await loadFreshClient(tree, factory, provider.getCompressor(tree));
					assert.equal(trunkCommitCount(loaded), expectedCount);
					validateTreeConsistency(tree, loaded);
				});
			}
		});

		// Example: `configuredSharedTree({ retainHistory: -1 })` throws a UsageError when the tree is created,
		// as do 0.5, NaN, Infinity and values above Number.MAX_SAFE_INTEGER.
		// Values that TypeScript rejects but a JavaScript caller could pass, such as the string "3", null or {},
		// are rejected at runtime in the same way.
		describe("invalid limits", () => {
			for (const retainHistory of [
				-1,
				0.5,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				Number.MAX_SAFE_INTEGER + 1,
			]) {
				it(`rejects ${retainHistory}`, () => {
					assert.throws(
						() =>
							new TestTreeProviderLite(
								1,
								configuredSharedTree({ retainHistory }).getFactory(),
							),
						validateUsageError(
							"retainHistory must be a boolean or a nonnegative safe integer",
						),
					);
				});
			}

			for (const retainHistory of ["3", null, {}]) {
				it(`rejects type-erased input ${JSON.stringify(retainHistory)}`, () => {
					assert.throws(
						() =>
							new TestTreeProviderLite(
								1,
								configuredSharedTree({
									// @ts-expect-error Exercise runtime validation of type-erased application input.
									retainHistory,
								}).getFactory(),
							),
						validateUsageError(
							"retainHistory must be a boolean or a nonnegative safe integer",
						),
					);
				});
			}
		});

		it("persists the retained trunk when retainHistory is enabled", async () => {
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				retainHistory: true,
			}).getFactory();
			const { provider, retainedCommitCount } = generateHistory(factory);
			// Nothing was evicted, so the summarizing client holds every commit.
			assert(retainedCommitCount > 10);
			const tree = provider.trees[0];
			assert.equal(
				trunkCommitCount(await loadFreshClient(tree, factory, provider.getCompressor(tree))),
				retainedCommitCount,
				"A client loading from the summary should recover the full retained history",
			);
		});

		it("persists only the collaboration window by default", async () => {
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
			}).getFactory();
			const { provider, retainedCommitCount } = generateHistory(factory);
			assert(retainedCommitCount < 10);
			const tree = provider.trees[0];
			assert.equal(
				trunkCommitCount(await loadFreshClient(tree, factory, provider.getCompressor(tree))),
				retainedCommitCount,
				"The default path must persist exactly the collaboration window",
			);
		});

		// Example: a summary written with `retainHistory: true` holds every commit, say 12.
		// A client that loads it with `retainHistory: 3` starts with all of them, because it does not yet know the collaboration boundary.
		// When it receives its first message, which reports the boundary, it trims down to 3 commits without needing new edits.
		// The client that wrote the summary is unaffected and keeps all of its commits.
		it("applies a numeric policy to loaded history when the collaboration boundary advances", async () => {
			const { provider, retainedCommitCount } = generateHistory(
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					retainHistory: true,
				}).getFactory(),
			);
			const tree = provider.trees[0];
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				retainHistory: 3,
			}).getFactory();
			const loaded = await loadFreshClient(tree, factory, provider.getCompressor(tree));
			assert.equal(trunkCommitCount(loaded), retainedCommitCount);

			// Loading does not supply the collaboration boundary. Receiving it permits trimming without new edits.
			loaded.kernel.processMessagesCore({
				envelope: {
					type: "op",
					clientId: "test-client",
					timestamp: 0,
					sequenceNumber: provider.sequenceNumber + 1,
					referenceSequenceNumber: provider.sequenceNumber,
					minimumSequenceNumber: provider.minimumSequenceNumber,
				},
				local: false,
				messagesContent: [],
			});

			assert.equal(trunkCommitCount(loaded), 3);
			assert.equal(trunkCommitCount(tree), retainedCommitCount);
			validateTreeConsistency(tree, loaded);
		});
	});

	it("can process changes while detached", async () => {
		const onCreate = (t: ITree) => {
			const viewInit = t.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			viewInit.initialize([]);
			viewInit.root.insertAtStart("B");
			viewInit.root.insertAtStart("A");
			assert.deepEqual([...viewInit.root], ["A", "B"]);
			viewInit.dispose();
		};
		const provider = await TestTreeProvider.create(
			1,
			undefined,
			SharedTreeTestFactory.build(onCreate),
		);
		const view = provider.trees[0].viewWith(
			new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			}),
		);
		assert.deepEqual([...view.root], ["A", "B"]);
	});

	describe("Undo and redo", () => {
		it("the insert of a node in a sequence field using the commitApplied event", () => {
			const value = "42";
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize([]);

			const undoStack: Revertible[] = [];
			const redoStack: Revertible[] = [];

			function onDispose(disposed: Revertible): void {
				const redoIndex = redoStack.indexOf(disposed);
				if (redoIndex === -1) {
					const undoIndex = undoStack.indexOf(disposed);
					if (undoIndex !== -1) {
						undoStack.splice(undoIndex, 1);
					}
				} else {
					redoStack.splice(redoIndex, 1);
				}
			}

			const unsubscribeFromCommitAppliedEvent = view1.events.on(
				"commitApplied",
				(commit, getRevertible) => {
					if (getRevertible !== undefined) {
						const revertible = getRevertible(onDispose);
						if (commit.kind === CommitKind.Undo) {
							redoStack.push(revertible);
						} else {
							undoStack.push(revertible);
						}
					}
				},
			);
			const unsubscribe = (): void => {
				unsubscribeFromCommitAppliedEvent();
				for (const revertible of undoStack) {
					revertible.dispose();
				}
				for (const revertible of redoStack) {
					revertible.dispose();
				}
			};

			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			provider.synchronizeMessages();

			// Insert node
			view1.root.insertAtStart(value);
			provider.synchronizeMessages();

			// Validate insertion
			assert.deepEqual([...view2.root], [value]);

			// Undo node insertion
			undoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], []);
			assert.deepEqual([...view2.root], []);

			// Redo node insertion
			redoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], [value]);
			assert.deepEqual([...view2.root], [value]);
			unsubscribe();
		});

		it("the insert of a node in a sequence field", () => {
			const value = "42";
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize([]);
			const { undoStack, redoStack, unsubscribe } = createTestUndoRedoStacks(
				tree1.kernel.checkout.events,
			);
			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			provider.synchronizeMessages();

			// Insert node
			view1.root.insertAtStart(value);
			provider.synchronizeMessages();

			// Validate insertion
			assert.deepEqual([...view2.root], [value]);

			// Undo node insertion
			undoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], []);
			assert.deepEqual([...view2.root], []);

			// Redo node insertion
			redoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], [value]);
			assert.deepEqual([...view2.root], [value]);
			unsubscribe();
		});

		it("inserts of multiple nodes in a sequence field", () => {
			const value = "A";
			const value2 = "B";
			const value3 = "C";
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize([]);
			const { undoStack, redoStack, unsubscribe } = createTestUndoRedoStacks(
				tree1.kernel.checkout.events,
			);
			provider.synchronizeMessages();
			const view2 = provider.trees[1].viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			provider.synchronizeMessages();

			// Insert node
			view1.root.insertAtStart(value3);
			view1.root.insertAtStart(value2);
			view1.root.insertAtStart(value);
			provider.synchronizeMessages();

			// Validate insertion
			assert.deepEqual([...view1.root], [value, value2, value3]);
			assert.deepEqual([...view2.root], [value, value2, value3]);

			// Undo node insertion
			undoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], [value2, value3]);
			assert.deepEqual([...view2.root], [value2, value3]);

			// Undo node insertion
			undoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], [value3]);
			assert.deepEqual([...view2.root], [value3]);

			// Undo node insertion
			undoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], []);
			assert.deepEqual([...view2.root], []);

			// Redo node insertion
			redoStack.pop()?.revert();
			provider.synchronizeMessages();

			assert.deepEqual([...view1.root], [value3]);
			assert.deepEqual([...view2.root], [value3]);
			unsubscribe();
		});

		it("rebased edits", () => {
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize(["A", "B", "C", "D"]);

			const {
				undoStack: undoStack1,
				redoStack: redoStack1,
				unsubscribe: unsubscribe1,
			} = createTestUndoRedoStacks(tree1.kernel.checkout.events);

			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			const {
				undoStack: undoStack2,
				redoStack: redoStack2,
				unsubscribe: unsubscribe2,
			} = createTestUndoRedoStacks(tree2.kernel.checkout.events);

			const initialState: TreeSimpleContent = {
				schema: StringArray,
				initialTree: ["A", "B", "C", "D"],
			};

			// Validate insertion
			validateTreeContent(tree2.kernel.checkout, initialState);

			const root1 = view1.root;
			const root2 = view2.root;
			// Insert nodes on both trees
			root1.insertAt(1, "x");
			assert.deepEqual([...root1], ["A", "x", "B", "C", "D"]);

			root2.insertAt(3, "y");
			assert.deepEqual([...root2], ["A", "B", "C", "y", "D"]);

			// Syncing will cause both trees to rebase their local changes
			provider.synchronizeMessages();

			// Undo node insertion on both trees
			undoStack1.pop()?.revert();
			assert.deepEqual([...root1], ["A", "B", "C", "y", "D"]);

			undoStack2.pop()?.revert();
			assert.deepEqual([...root2], ["A", "x", "B", "C", "D"]);

			provider.synchronizeMessages();
			validateTreeContent(tree1.kernel.checkout, initialState);
			validateTreeContent(tree2.kernel.checkout, initialState);

			// Insert additional node at the beginning to require rebasing
			root1.insertAt(0, "0");
			assert.deepEqual([...root1], ["0", "A", "B", "C", "D"]);

			const expectedAfterRedo = ["0", "A", "x", "B", "C", "y", "D"];
			// Redo node insertion on both trees
			redoStack1.pop()?.revert();
			assert.deepEqual([...root1], ["0", "A", "x", "B", "C", "D"]);

			redoStack2.pop()?.revert();
			assert.deepEqual([...root2], ["A", "B", "C", "y", "D"]);

			provider.synchronizeMessages();
			assert.deepEqual([...view1.root], expectedAfterRedo);
			assert.deepEqual([...view2.root], expectedAfterRedo);
			unsubscribe1();
			unsubscribe2();
		});

		/**
		 * the collab window includes all sequenced edits after the minimum sequence number
		 * these tests test that undoing edits behind (i.e., with a seq# less than) the minimum sequence number works
		 */
		it("refresher for detached trees out of collab window", () => {
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize(["A", "B", "C", "D"]);

			const { undoStack, redoStack, unsubscribe } = createTestUndoRedoStacks(
				tree1.kernel.checkout.events,
			);

			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);

			const root1 = view1.root;
			const root2 = view2.root;

			// get an anchor to the node we're removing
			const anchorAOnTree2 = TestAnchor.fromValue(tree2.kernel.checkout.forest, "A");

			// remove in first treex
			root1.removeAt(0);

			provider.synchronizeMessages();
			const removeSequenceNumber = provider.sequenceNumber;
			assert.deepEqual([...root1], ["B", "C", "D"]);
			assert.deepEqual([...root2], ["B", "C", "D"]);

			// check the detached field on the peer
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Removed);

			// send edits to move the collab window up
			root2.insertAt(3, "y");
			provider.synchronizeMessages();
			root1.removeAt(3);
			provider.synchronizeMessages();
			root2.insertAt(3, "y");
			provider.synchronizeMessages();
			root1.removeAt(3);
			provider.synchronizeMessages();

			assert.deepEqual([...root1], ["B", "C", "D"]);
			assert.deepEqual([...root2], ["B", "C", "D"]);

			// ensure the remove is out of the collab window
			assert(removeSequenceNumber < provider.minimumSequenceNumber);
			// check that the repair data on the peer is destroyed
			assert.equal(anchorAOnTree2.treeStatus, TreeStatus.Deleted);

			undoStack[0]?.revert();

			provider.synchronizeMessages();
			assert.deepEqual([...root1], ["A", "B", "C", "D"]);
			assert.deepEqual([...root2], ["A", "B", "C", "D"]);

			assert.equal(redoStack.length, 1);
			redoStack.pop()?.revert();

			provider.synchronizeMessages();
			assert.deepEqual([...root1], ["B", "C", "D"]);
			assert.deepEqual([...root2], ["B", "C", "D"]);

			unsubscribe();
		});

		describe("can concurrently restore and edit removed tree", () => {
			const sf = new SchemaFactory(undefined);
			const innerSchema = sf.array(sf.string);
			const schema = sf.array(innerSchema);

			for (const scenario of ["restore then change", "change then restore"]) {
				it(`with the ${scenario} sequenced`, () => {
					const provider = new TestTreeProviderLite(2);
					const tree1 = provider.trees[0];
					const view1 = tree1.viewWith(
						new TreeViewConfiguration({ schema, enableSchemaValidation }),
					);
					view1.initialize([["a"]]);

					const { undoStack: undoStack1, unsubscribe: unsubscribe1 } =
						createTestUndoRedoStacks(tree1.kernel.checkout.events);

					// This test does not correctly handle views getting invalidated by schema changes, so avoid concurrent schematize
					// which causes view invalidation when resolving the merge.
					provider.synchronizeMessages();

					const tree2 = provider.trees[1];
					const view2 = tree2.viewWith(
						new TreeViewConfiguration({ schema, enableSchemaValidation }),
					);
					const { undoStack: undoStack2, unsubscribe: unsubscribe2 } =
						createTestUndoRedoStacks(tree2.kernel.checkout.events);

					provider.synchronizeMessages();

					// Validate insertion
					validateTreeContent(tree2.kernel.checkout, {
						schema,
						initialTree: [["a"]],
					});

					// edit subtree
					const outerList = view2.root;
					const innerList = outerList.at(0) ?? assert.fail();
					innerList.insertAtEnd("b");
					provider.synchronizeMessages();
					assert.deepEqual([...(view1.root.at(0) ?? assert.fail())], ["a", "b"]);
					assert.deepEqual([...innerList], ["a", "b"]);

					// remove subtree
					view1.root.removeAt(0);
					provider.synchronizeMessages();
					assert.deepEqual([...view1.root], []);
					assert.deepEqual([...view2.root], []);

					if (scenario === "restore then change") {
						undoStack1.pop()?.revert();
						undoStack2.pop()?.revert();
					} else {
						undoStack2.pop()?.revert();
						undoStack1.pop()?.revert();
					}

					provider.synchronizeMessages();
					// check the undo happened
					assert.deepEqual([...(view1.root.at(0) ?? assert.fail())], ["a"]);
					assert.deepEqual([...(view2.root.at(0) ?? assert.fail())], ["a"]);

					unsubscribe1();
					unsubscribe2();
				});
			}
		});

		describe("can rebase during resubmit", () => {
			const sf = new SchemaFactory("shared tree undo tests");
			const innerListSchema = sf.array(sf.string);
			const schema = sf.array(innerListSchema);

			interface Peer {
				readonly containerRuntime: TreeMockContainerRuntime;
				readonly checkout: TreeCheckout;
				readonly view: TreeViewAlpha<typeof schema>;
				readonly outerList: TreeFieldFromImplicitField<typeof schema>;
				readonly innerList: TreeFieldFromImplicitField<typeof innerListSchema>;
				assertOuterListEquals(expected: readonly (readonly string[])[]): void;
				assertInnerListEquals(expected: readonly string[]): void;
			}

			function makeUndoableEdit(peer: Peer, edit: () => void): Revertible {
				const undos: Revertible[] = [];
				const unsubscribe = peer.view.events.on("changed", ({ kind, getRevertible }) => {
					if (kind !== CommitKind.Undo) {
						const revertible = getRevertible?.();
						if (revertible !== undefined) {
							undos.push(revertible);
						}
					}
				});

				edit();
				unsubscribe();
				assert.equal(undos.length, 1);
				return undos[0];
			}

			function undoableInsertInInnerList(peer: Peer, value: string): Revertible {
				return makeUndoableEdit(peer, () => {
					peer.innerList.insertAtEnd(value);
				});
			}

			function undoableRemoveOfOuterList(peer: Peer): Revertible {
				return makeUndoableEdit(peer, () => {
					peer.outerList.removeAt(0);
				});
			}

			function peerFromSharedTree(tree: SharedTreeWithContainerRuntime): Peer {
				const view = tree.kernel.viewWith(
					new TreeViewConfiguration({ schema, enableSchemaValidation }),
				);
				if (view.compatibility.canInitialize) {
					view.initialize([["a"]]);
				}
				return {
					containerRuntime: tree.containerRuntime,
					checkout: tree.kernel.checkout,
					view,
					outerList: view.root,
					innerList: view.root.at(0) ?? assert.fail(),
					assertOuterListEquals(expected: readonly (readonly string[])[]) {
						const actual = [...this.outerList].map((inner) => [...inner]);
						assert.deepEqual(actual, expected);
					},
					assertInnerListEquals(expected: readonly string[]) {
						const actual = [...this.innerList];
						assert.deepEqual(actual, expected);
					},
				};
			}

			function setupResubmitTest(): {
				provider: TestTreeProviderLite;
				submitter: Peer;
				resubmitter: Peer;
			} {
				const provider = new TestTreeProviderLite(2);
				const submitter = peerFromSharedTree(provider.trees[0]);
				provider.synchronizeMessages();
				const resubmitter = peerFromSharedTree(provider.trees[1]);
				provider.synchronizeMessages();
				return { provider, submitter, resubmitter };
			}

			/**
			 * These tests follow a pattern:
			 * 1. Two peers are setup with a two-level tree of nested lists.
			 * 2. Edits are made to the inner list by both peers.
			 * One of the peers removes the inner list.
			 * 4. The "resubmitter" peer is disconnected and reverts its stage-2 edits.
			 * Concurrently, the "submitter" peer also reverts its stage-2 edits (while connected).
			 * 5. The "resubmitter" peer is reconnected, forcing its edits to go through a resubmit where they are rebased
			 * over the edits made by the "submitter" peer.
			 */
			for (const scenario of ["restore and edit", "edit and restore"] as const) {
				it(`${scenario} to the removed tree over two edits to the removed tree`, () => {
					const { provider, submitter, resubmitter } = setupResubmitTest();

					const rEdit = undoableInsertInInnerList(resubmitter, "r");
					const rRemove = undoableRemoveOfOuterList(resubmitter);
					const s1 = undoableInsertInInnerList(submitter, "s1");
					const s2 = undoableInsertInInnerList(submitter, "s2");

					provider.synchronizeMessages();

					submitter.assertOuterListEquals([]);
					resubmitter.assertOuterListEquals([]);
					const initialState = ["a", "s1", "s2", "r"];
					submitter.assertInnerListEquals(initialState);
					resubmitter.assertInnerListEquals(initialState);

					resubmitter.containerRuntime.connected = false;

					s2.revert();
					s1.revert();
					submitter.assertOuterListEquals([]);
					submitter.assertInnerListEquals(["a", "r"]);

					provider.synchronizeMessages();

					if (scenario === "restore and edit") {
						rRemove.revert();
						rEdit.revert();
					} else {
						rEdit.revert();
						rRemove.revert();
					}
					resubmitter.assertOuterListEquals([["a", "s1", "s2"]]);

					resubmitter.containerRuntime.connected = true;
					provider.synchronizeMessages();

					const finalState = [["a"]];
					submitter.assertOuterListEquals(finalState);
					resubmitter.assertOuterListEquals(finalState);
				});

				it(`two edits to the removed tree over ${scenario} to the removed tree`, () => {
					const { provider, submitter, resubmitter } = setupResubmitTest();

					const r1 = undoableInsertInInnerList(resubmitter, "r1");
					const r2 = undoableInsertInInnerList(resubmitter, "r2");
					const sEdit = undoableInsertInInnerList(submitter, "s");
					const sRemove = undoableRemoveOfOuterList(submitter);

					provider.synchronizeMessages();

					submitter.assertOuterListEquals([]);
					resubmitter.assertOuterListEquals([]);
					const initialState = ["a", "s", "r1", "r2"];
					submitter.assertInnerListEquals(initialState);
					resubmitter.assertInnerListEquals(initialState);

					resubmitter.containerRuntime.connected = false;

					if (scenario === "restore and edit") {
						sRemove.revert();
						sEdit.revert();
					} else {
						sEdit.revert();
						sRemove.revert();
					}
					submitter.assertOuterListEquals([["a", "r1", "r2"]]);

					provider.synchronizeMessages();

					r2.revert();
					r1.revert();
					resubmitter.assertOuterListEquals([]);
					resubmitter.assertInnerListEquals(["a", "s"]);

					resubmitter.containerRuntime.connected = true;
					provider.synchronizeMessages();

					const finalState = [["a"]];
					submitter.assertOuterListEquals(finalState);
					resubmitter.assertOuterListEquals(finalState);
				});
			}

			it("the restore of a tree edited on a branch", () => {
				const { provider, submitter, resubmitter } = setupResubmitTest();

				resubmitter.containerRuntime.connected = false;

				// This is the edit that will be rebased over during the re-submit phase
				undoableInsertInInnerList(submitter, "s");
				provider.synchronizeMessages();

				// fork the tree
				const branch = resubmitter.checkout.fork();

				// edit the removed tree on the fork
				const branchView = new SchematizingSimpleTreeView(
					branch,
					new TreeViewConfiguration({ schema, enableSchemaValidation }),
					new MockNodeIdentifierManager(),
				);
				const outerList = branchView.root;
				const innerList = outerList.at(0) ?? assert.fail();
				innerList.insertAtEnd("f");

				const rRemove = undoableRemoveOfOuterList(resubmitter);
				resubmitter.checkout.merge(branch);
				resubmitter.assertOuterListEquals([]);
				resubmitter.assertInnerListEquals(["a", "f"]);

				rRemove.revert();
				resubmitter.assertOuterListEquals([["a", "f"]]);

				resubmitter.containerRuntime.connected = true;
				provider.synchronizeMessages();

				const finalState = [["a", "f", "s"]];
				resubmitter.assertOuterListEquals(finalState);
				submitter.assertOuterListEquals(finalState);
			});

			// This tests a client resubmitting two commits,
			// the first of which is a merge of a commit which has concurrently been merged by another client.
			it("over merge of commit to be resubmitted", () => {
				const provider = new TestTreeProviderLite(
					2,
					configuredSharedTree({
						jsonValidator: FormatValidatorBasic,
						enableSharedBranches: true,
					}).getFactory(),
				);

				const config = new TreeViewConfiguration({ schema, enableSchemaValidation });
				const [tree1, tree2] = provider.trees;
				const mainView1 = asAlpha(tree1.viewWith(config));
				mainView1.initialize([["A"]]);
				const branchId = tree1.createSharedBranch();
				const branchView1 = asAlpha(tree1.viewSharedBranchWith(branchId, config));
				branchView1.root[0].insertAtEnd("B");
				provider.synchronizeMessages();

				tree1.containerRuntime.connected = false;
				mainView1.merge(branchView1, false);
				const mainView2 = asAlpha(tree2.viewWith(config));
				const branchView2 = asAlpha(tree2.viewSharedBranchWith(branchId, config));
				branchView2.root[0].insertAtEnd("C");
				mainView2.merge(branchView2, false);
				provider.synchronizeMessages();

				tree1.containerRuntime.connected = true;
				provider.synchronizeMessages();

				assert.deepEqual(mainView1.root[0], ["A", "B", "C"]);
				assert.deepEqual(mainView2.root[0], ["A", "B", "C"]);
			});
		});
	});

	describe("Constraints", () => {
		it("revert constraint", () => {
			// This test ensures that the feature works across peers as opposed to solely across branches.
			const provider = new TestTreeProviderLite(2);
			const config = new TreeViewConfiguration({ schema: JsonAsTree.JsonObject });
			const viewA = asAlpha(provider.trees[0].viewWith(config));
			const viewB = provider.trees[1].viewWith(config);
			viewA.initialize(
				new JsonAsTree.JsonObject({ child: new JsonAsTree.JsonObject({ id: "A" }) }),
			);
			provider.synchronizeMessages();

			const stack = createTestUndoRedoStacks(provider.trees[0].kernel.checkout.events);

			// Make transaction on a branch that does the following:
			// 1. Changes value of "foo" to a new child.
			// 2. Adds inverse constraint on existence of node "B" on field "foo".
			viewA.runTransaction(() => {
				viewA.root.child = new JsonAsTree.JsonObject({ id: "B" });
				return {
					preconditionsOnRevert: [{ type: "nodeInDocument", node: viewA.root.child }],
				};
			});
			provider.synchronizeMessages();

			assert.deepEqual(TreeBeta.exportConcise(viewA.root), { child: { id: "B" } });
			assert.deepEqual(TreeBeta.exportConcise(viewB.root), { child: { id: "B" } });

			const restoreChildA = stack.undoStack[0] ?? assert.fail("Missing undo");

			// This change should violate the inverse constraint because it changes the
			// child node from B to C
			viewB.root.child = new JsonAsTree.JsonObject({ id: "C" });
			provider.synchronizeMessages();

			assert.deepEqual(TreeBeta.exportConcise(viewA.root), { child: { id: "C" } });
			assert.deepEqual(TreeBeta.exportConcise(viewB.root), { child: { id: "C" } });

			// This revert should do nothing since its constraint on the undo has been violated.
			restoreChildA.revert();

			assert.deepEqual(TreeBeta.exportConcise(viewA.root), { child: { id: "C" } });
			assert.deepEqual(TreeBeta.exportConcise(viewB.root), { child: { id: "C" } });

			stack.unsubscribe();
		});

		it("throws a usage error when the version is too low", () => {
			const provider = new TestTreeProviderLite(
				1,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					minVersionForCollab: FluidClientVersion.v2_74,
				}).getFactory(),
			);
			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});
			const tree1 = provider.trees[0];
			const view1 = asAlpha(tree1.viewWith(config));
			view1.initialize(["A", "B"]);
			assert.throws(() => {
				view1.runTransaction(() => {}, {
					preconditions: [{ type: "noChange" }],
				});
			});

			// Same for on revert
			assert.throws(() => {
				view1.runTransaction(() => {
					return {
						preconditionsOnRevert: [{ type: "noChange" }],
					};
				});
			});
		});

		it("gets violated when a change is rebased", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					minVersionForCollab: FluidClientVersion.v2_80,
				}).getFactory(),
			);
			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});
			const tree1 = provider.trees[0];
			const view1 = asAlpha(tree1.viewWith(config));
			view1.initialize(["A", "B"]);
			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = asAlpha(tree2.viewWith(config));

			const fork = view1.fork();
			assert.deepEqual([...view1.root], ["A", "B"]);
			assert.deepEqual([...view1.root], [...view2.root]);
			assert.deepEqual([...view1.root], [...fork.root]);

			// Make a concurrent edit on the other tree
			view2.runTransaction(() => {
				view2.root.insertAt(0, "Y");
			});
			// And add "X" on the fork with a constraint
			fork.runTransaction(
				() => {
					fork.root.insertAt(1, "X");
					return;
				},
				{
					preconditions: [{ type: "noChange" }],
				},
			);
			assert.deepEqual([...view1.root], ["A", "B"]);
			assert.deepEqual([...view2.root], ["Y", "A", "B"]);
			assert.deepEqual([...fork.root], ["A", "X", "B"]);

			provider.synchronizeMessages();
			assert.deepEqual([...view1.root], ["Y", "A", "B"]);
			assert.deepEqual([...view2.root], ["Y", "A", "B"]);
			assert.deepEqual([...fork.root], ["A", "X", "B"]);

			// rebase the fork, which should violate the constraint
			fork.rebaseOnto(view1);
			assert.deepEqual([...view1.root], ["Y", "A", "B"]);
			assert.deepEqual([...view2.root], ["Y", "A", "B"]);
			assert.deepEqual([...fork.root], ["Y", "A", "B"]);
		});

		it("revert constraint gets violated when the revert is rebased", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					minVersionForCollab: FluidClientVersion.v2_80,
				}).getFactory(),
			);
			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});

			const view1 = asAlpha(provider.trees[0].viewWith(config));
			view1.initialize(["A", "B"]);
			provider.synchronizeMessages();

			const fork = view1.fork();
			const view2 = asAlpha(provider.trees[1].viewWith(config));
			assert.deepEqual([...view1.root], ["A", "B"]);
			assert.deepEqual([...view1.root], [...view2.root]);
			assert.deepEqual([...view1.root], [...fork.root]);

			const stackFork = createTestUndoRedoStacks(fork.events);
			fork.runTransaction(() => {
				fork.root.insertAt(1, "X");
				return {
					preconditionsOnRevert: [{ type: "noChange" }],
				};
			});
			provider.synchronizeMessages();
			assert.deepEqual([...view1.root], ["A", "B"]);
			assert.deepEqual([...view2.root], ["A", "B"]);
			assert.deepEqual([...fork.root], ["A", "X", "B"]);

			const revertible = stackFork.undoStack[0] ?? assert.fail("Missing undo");
			revertible.revert();
			// Revert should go through on the fork since the constraint shouldnt be violated yet
			assert.deepEqual([...fork.root], ["A", "B"]);

			// Make an edit on the second tree to force a rebase
			view2.runTransaction(() => {
				view2.root.insertAt(0, "Y");
			});
			provider.synchronizeMessages();
			assert.deepEqual([...view1.root], ["Y", "A", "B"]);
			assert.deepEqual([...view2.root], ["Y", "A", "B"]);
			assert.deepEqual([...fork.root], ["A", "B"]);

			// When rebasing, the No Change constraint should be violated
			// and the revert transaction should be dropped
			fork.rebaseOnto(view1);
			assert.deepEqual([...view1.root], ["Y", "A", "B"]);
			assert.deepEqual([...view2.root], ["Y", "A", "B"]);
			assert.deepEqual([...fork.root], ["Y", "A", "X", "B"]);
			stackFork.unsubscribe();
		});
	});

	describe("Events", () => {
		it("doesn't trigger a revertible event for rebases", () => {
			const provider = new TestTreeProviderLite(2);
			// Initialize the tree
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize(["A", "B", "C", "D"]);
			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);

			// Validate initialization
			validateViewConsistency(tree1.kernel.checkout, tree2.kernel.checkout);

			const { undoStack: undoStack1, unsubscribe: unsubscribe1 } = createTestUndoRedoStacks(
				tree1.kernel.checkout.events,
			);
			const { undoStack: undoStack2, unsubscribe: unsubscribe2 } = createTestUndoRedoStacks(
				tree2.kernel.checkout.events,
			);

			const root1 = view1.root;
			const root2 = view2.root;
			// Insert a node on tree 2
			root2.insertAt(4, "z");
			assert.deepEqual([...root2], ["A", "B", "C", "D", "z"]);

			// Insert nodes on both trees
			root1.insertAt(1, "x");
			assert.deepEqual([...root1], ["A", "x", "B", "C", "D"]);

			root2.insertAt(3, "y");
			assert.deepEqual([...root2], ["A", "B", "C", "y", "D", "z"]);

			// Syncing will cause both trees to rebase their local changes
			provider.synchronizeMessages();

			assert.equal(undoStack1.length, 1);
			assert.equal(undoStack2.length, 2);

			unsubscribe1();
			unsubscribe2();
		});

		it("emits a changed event for remote edits", () => {
			const value = "42";
			const provider = new TestTreeProviderLite(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.kernel.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize([]);
			provider.synchronizeMessages();
			const tree2 = provider.trees[1];
			const view2 = tree2.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);

			let remoteEdits = 0;

			const unsubscribe = view1.events.on("changed", (metadata) => {
				if (metadata.isLocal !== true) {
					remoteEdits++;
				}
			});

			// Insert node
			view2.root.insertAtStart(value);
			provider.synchronizeMessages();

			// Validate insertion
			assert.deepEqual([...view1.root], [value]);

			assert.equal(remoteEdits, 1);

			unsubscribe();
		});

		describe("emits settled event once a local commit is sequenced", () => {
			it("FullyApplied outcome ", () => {
				// Setup
				const provider = new TestTreeProviderLite(1);
				const treeA = provider.trees[0];
				const config = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const viewA = asAlpha(treeA.viewWith(config));
				viewA.initialize([]);
				provider.synchronizeMessages();

				const outcomes: CommitOutcome[] = [];
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					viewA.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									outcomes.push(outcome);
								}),
							);
						}
					}),
				);
				viewA.root.insertAtStart("Hello");
				assert.deepEqual(outcomes, []);

				// Act
				provider.synchronizeMessages();

				// Verify
				assert.deepEqual(outcomes, [CommitOutcome.FullyApplied]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
			it("NewContentOnly outcome ", () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const treeA = provider.trees[0];
				const treeB = provider.trees[1];
				const config = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const viewA = asAlpha(treeA.viewWith(config));
				viewA.initialize([]);
				provider.synchronizeMessages();

				const viewB = asAlpha(treeB.viewWith(config));

				const outcomesOnB: CommitOutcome[] = [];
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					viewB.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									outcomesOnB.push(outcome);
								}),
							);
						}
					}),
				);
				viewA.runTransaction(
					() => {
						viewA.root.insertAt(0, "A Won");
					},
					{ preconditions: [{ type: "noChange" }] },
				);
				viewB.runTransaction(
					() => {
						viewB.root.insertAt(0, "B Won");
					},
					{ preconditions: [{ type: "noChange" }] },
				);
				assert.deepEqual(outcomesOnB, []);

				// Act
				provider.synchronizeMessages();

				// Verify
				assert.deepEqual(outcomesOnB, [CommitOutcome.NewContentOnly]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
			it("FullyDropped outcome", () => {
				// Setup
				const provider = new TestTreeProviderLite(3);
				const treeA = provider.trees[0];
				const treeB = provider.trees[1];
				const treeC = provider.trees[2];
				const configA = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const configB = new TreeViewConfiguration({
					schema: StringAndBoolArray,
					enableSchemaValidation,
				});
				const configC = new TreeViewConfiguration({
					schema: StringAndNumberArray,
					enableSchemaValidation,
				});
				const viewA = treeA.viewWith(configA);
				viewA.initialize([]);
				provider.synchronizeMessages();

				const viewB = asAlpha(treeB.viewWith(configB));
				const viewC = asAlpha(treeC.viewWith(configC));

				const outcomesOnC: CommitOutcome[] = [];
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					viewC.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									outcomesOnC.push(outcome);
								}),
							);
						}
					}),
				);
				viewB.upgradeSchema();
				// This second schema upgrade will conflict with the first, causing the second to be dropped
				viewC.upgradeSchema();
				assert.deepEqual(outcomesOnC, []);

				// Act
				provider.synchronizeMessages();

				// Verify
				assert.deepEqual(outcomesOnC, [CommitOutcome.FullyDropped]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
			it("for a merged edit", () => {
				// Setup
				const provider = new TestTreeProviderLite(1);
				const tree = provider.trees[0];
				const view = tree.kernel.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				);
				view.initialize([]);
				provider.synchronizeMessages();

				const fork = view.fork();
				fork.root.insertAtStart("42");

				const outcomes: CommitOutcome[] = [];
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					view.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									outcomes.push(outcome);
								}),
							);
						}
					}),
				);

				view.merge(fork);
				assert.deepEqual(outcomes, []);

				// Act
				provider.synchronizeMessages();

				// Verify
				assert.deepEqual(outcomes, [CommitOutcome.FullyApplied]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
			it("a new edit cannot be submitted synchronously during the settled event callback", () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const treeA = provider.trees[0];
				const treeB = provider.trees[1];
				const config = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const viewA = asAlpha(treeA.viewWith(config));
				viewA.initialize([]);
				provider.synchronizeMessages();

				const viewB = asAlpha(treeB.viewWith(config));

				const outcomesOnB: CommitOutcome[] = [];
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					viewB.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									outcomesOnB.push(outcome);
									assert.throws(
										() => viewB.root.insertAtStart("B came second"),
										validateUsageError(
											"Editing the tree is forbidden during a commit settled event callback",
										),
									);
								}),
							);
						}
					}),
				);

				// Create conflicting transactions so B's local edit settles with NewContentOnly.
				viewA.runTransaction(() => {
					viewA.root.insertAt(0, "A Won");
				});
				viewB.runTransaction(
					() => {
						viewB.root.insertAt(0, "B Won");
					},
					{ preconditions: [{ type: "noChange" }] },
				);

				// Act
				provider.synchronizeMessages();

				// Verify
				assert.deepEqual(outcomesOnB, [CommitOutcome.NewContentOnly]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
			it("a new edit can be submitted asynchronously in response to the event", async () => {
				// Setup
				const provider = new TestTreeProviderLite(2);
				const treeA = provider.trees[0];
				const treeB = provider.trees[1];
				const config = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const viewA = asAlpha(treeA.viewWith(config));
				viewA.initialize([]);
				provider.synchronizeMessages();

				const viewB = asAlpha(treeB.viewWith(config));

				let promise: Promise<void>;
				const unsubscribeCallbacks = new Set<() => void>();
				unsubscribeCallbacks.add(
					viewB.events.on("changed", (metadata) => {
						if (metadata.isLocal) {
							unsubscribeCallbacks.add(
								metadata.events.on("settled", (outcome) => {
									if (outcome !== CommitOutcome.FullyApplied) {
										promise = new Promise<void>((resolve) => {
											setTimeout(() => {
												viewB.root.insertAtEnd("B came second");
												resolve();
											});
										});
									}
								}),
							);
						}
					}),
				);

				// Create conflicting transactions so B's local edit settles with NewContentOnly.
				viewA.runTransaction(() => {
					viewA.root.insertAt(0, "A Won");
				});
				viewB.runTransaction(
					() => {
						viewB.root.insertAt(0, "B Won");
					},
					{ preconditions: [{ type: "noChange" }] },
				);

				// Act
				provider.synchronizeMessages();

				// Verify
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- this a check to ensure that the promise is set
				assert(promise! !== undefined, "Expected promise to be set");
				await promise;
				assert.deepEqual([...viewB.root], ["A Won", "B came second"]);

				// Cleanup
				for (const unsubscribe of unsubscribeCallbacks) unsubscribe();
			});
		});
	});

	describe("Rebasing", () => {
		it("rebases stashed ops with prior state present", async () => {
			const provider = await TestTreeProvider.create(2);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize(["a"]);
			await provider.ensureSynchronized();

			const pausedContainer: IContainer = provider.containers[0];
			const url = (await pausedContainer.getAbsoluteUrl("")) ?? assert.fail("didn't get url");
			const pausedTree = view1;
			await provider.opProcessingController.pauseProcessing(pausedContainer);
			pausedTree.root.insertAt(1, "b");
			pausedTree.root.insertAt(2, "c");
			const pendingOps = await getRequiredPendingLocalState(pausedContainer);
			pausedContainer.close();
			provider.opProcessingController.resumeProcessing();

			const otherLoadedView = provider.trees[1].viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			otherLoadedView.root.insertAtStart("d");
			await provider.ensureSynchronized();

			const loadedContainer = await provider.loadTestContainer(
				undefined,
				undefined,
				pendingOps,
			);
			const dataStore = (await loadedContainer.getEntryPoint()) as TestFluidObjectInternal;
			const tree = await dataStore.getInitialSharedObject("TestSharedTree");
			assert(SharedTreeKind.is(tree));
			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			await waitForContainerConnection(loadedContainer, true);
			await provider.ensureSynchronized();
			assert.deepEqual([...view.root], ["d", "a", "b", "c"]);
			assert.deepEqual([...otherLoadedView.root], ["d", "a", "b", "c"]);
		});
	});

	describe("tolerates open async transactions in the face of inbound commits", () => {
		const config = new TreeViewConfiguration({
			schema: StringArray,
			enableSchemaValidation,
		});
		const testArrayTree = defineTreeDataStore({
			type: "testArrayTree",
			config,
			initializer: () => ["A", "C", "E"],
		});
		it("committed transaction", async () => {
			const client = startEphemeralService().defaultClient;
			const container1 = await client.createAttachedContainer(testArrayTree);
			const container2 = await client.loadContainer(container1.id, testArrayTree);
			const view1 = asAlpha(container1.data);
			const view2 = container2.data;

			await view1.runTransactionAsync(async () => {
				view1.root.insertAt(2, "D");
				assert.deepEqual([...view1.root], ["A", "C", "D", "E"]);

				// An edit on view2 while view1 is in an async open transaction
				view2.root.insertAt(1, "B");
				assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);
				await client.service.synchronize();

				assert.deepEqual([...view1.root], ["A", "C", "D", "E"]);
				assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);
			});
			assert.deepEqual([...view1.root], ["A", "B", "C", "D", "E"]);
			assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);

			await client.service.synchronize();
			assert.deepEqual([...view1.root], ["A", "B", "C", "D", "E"]);
			assert.deepEqual([...view2.root], ["A", "B", "C", "D", "E"]);
		});

		it("aborted transaction", async () => {
			const client = startEphemeralService().defaultClient;
			const container1 = await client.createAttachedContainer(testArrayTree);
			const container2 = await client.loadContainer(container1.id, testArrayTree);
			const view1 = asAlpha(container1.data);
			const view2 = container2.data;

			await view1.runTransactionAsync(async () => {
				view1.root.insertAt(2, "D");
				assert.deepEqual([...view1.root], ["A", "C", "D", "E"]);

				// An edit on view2 while view1 is in an async open transaction
				view2.root.insertAt(1, "B");
				assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);
				await client.service.synchronize();

				assert.deepEqual([...view1.root], ["A", "C", "D", "E"]);
				assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);
				return { rollback: true };
			});
			assert.deepEqual([...view1.root], ["A", "B", "C", "E"]);
			assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);

			await client.service.synchronize();
			assert.deepEqual([...view1.root], ["A", "B", "C", "E"]);
			assert.deepEqual([...view2.root], ["A", "B", "C", "E"]);
		});
	});

	describe("Anchors", () => {
		it("Anchors can be created and dereferenced", () => {
			const provider = new TestTreeProviderLite();
			provider.trees[0]
				.viewWith(new TreeViewConfiguration({ schema: NumberArray, enableSchemaValidation }))
				.initialize([0, 1, 2]);
			const checkout = provider.trees[0].kernel.checkout;
			const cursor = checkout.forest.allocateCursor();
			moveToDetachedField(checkout.forest, cursor);

			cursor.enterNode(0);
			cursor.enterField(EmptyKey);
			cursor.enterNode(0);
			cursor.seekNodes(1);
			const anchor = cursor.buildAnchor();
			cursor.free();
			const childPath = checkout.locate(anchor);
			const expected: UpPath = {
				parent: {
					parent: undefined,
					parentField: rootFieldKey,
					parentIndex: 0,
				},
				parentField: EmptyKey,
				parentIndex: 1,
			};
			expectEqualPaths(childPath, expected);
		});
		it("anchors to content created during a transaction survive the completion of the transaction", () => {
			const provider = new TestTreeProviderLite(1);
			const view = provider.trees[0].viewWith(
				new TreeViewConfiguration({ schema: JsonAsTree.Array }),
			);
			view.initialize(new JsonAsTree.Array([new JsonAsTree.JsonObject({ id: "prior" })]));

			let priorNode: JsonAsTree.Tree = null;
			let newNode1: JsonAsTree.Tree = null;
			let newNode3: JsonAsTree.Tree = null;
			Tree.runTransaction(view, (root) => {
				priorNode = root[0];
				newNode1 = new JsonAsTree.JsonObject({ child: "new1" });
				const newNode2 = new JsonAsTree.JsonObject({ child: "new2" });
				newNode3 = new JsonAsTree.JsonObject({ child: "new3" });
				root.insertAtEnd(newNode1, newNode2, newNode3);
			});
			assert(priorNode !== null);
			assert(newNode1 !== null);
			assert(newNode3 !== null);
			assert(Tree.status(priorNode) === TreeStatus.InDocument);
			assert(Tree.status(newNode1) === TreeStatus.InDocument);
			assert(Tree.status(newNode3) === TreeStatus.InDocument);
		});
	});

	it("don't send ops before committing", () => {
		const provider = new TestTreeProviderLite(2);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize([]);
		provider.synchronizeMessages();
		const tree2 = provider.trees[1];
		let opsReceived = 0;
		tree2.on("op", () => (opsReceived += 1));
		Tree.runTransaction(view1, () => {
			view1.root.insertAtStart("x");
			provider.synchronizeMessages();
			assert.equal(opsReceived, 0);
		});
		provider.synchronizeMessages();
		assert.equal(opsReceived, 1);
		assert.deepEqual(
			[
				...tree2.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				).root,
			],
			["x"],
		);
	});

	it("send only one op after committing", () => {
		const provider = new TestTreeProviderLite(2);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize([]);
		provider.synchronizeMessages();
		const tree2 = provider.trees[1];
		let opsReceived = 0;
		tree2.on("op", () => (opsReceived += 1));
		Tree.runTransaction(view1, () => {
			view1.root.insertAtStart("B");
			view1.root.insertAtStart("A");
		});
		provider.synchronizeMessages();
		assert.equal(opsReceived, 1);
		assert.deepEqual(
			[
				...tree2.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				).root,
			],
			["A", "B"],
		);
	});

	it("do not send an op after committing if nested", () => {
		const provider = new TestTreeProviderLite(2);
		const tree1 = provider.trees[0];
		const view1 = tree1.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		view1.initialize([]);
		provider.synchronizeMessages();
		const tree2 = provider.trees[1];
		let opsReceived = 0;
		tree2.on("op", () => (opsReceived += 1));
		const view2 = tree2.viewWith(
			new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
		);
		Tree.runTransaction(view1, () => {
			Tree.runTransaction(view1, () => {
				view1.root.insertAtStart("A");
			});
			provider.synchronizeMessages();
			assert.equal(opsReceived, 0);
			assert.deepEqual([...view2.root], []);
			view1.root.insertAtEnd("B");
		});
		provider.synchronizeMessages();
		assert.equal(opsReceived, 1);
		assert.deepEqual([...view2.root], ["A", "B"]);
	});

	it("process changes while detached", async () => {
		const onCreate = (parentTree: ISharedTree) => {
			const parentView = parentTree.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			parentView.initialize(["A"]);
			Tree.runTransaction(parentView, () => {
				parentView.root.insertAtStart("B");
			});
			const childCheckout = parentTree.kernel.checkout.fork();
			const childView = new SchematizingSimpleTreeView(
				childCheckout,
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
				new MockNodeIdentifierManager(),
			);
			Tree.runTransaction(childView, () => {
				childView.root.insertAtStart("C");
			});
			parentTree.kernel.checkout.merge(childCheckout);
			childView.dispose();
			assert.deepEqual([...parentView.root], ["C", "B", "A"]);
			parentView.dispose();
		};
		const provider = await TestTreeProvider.create(
			1,
			undefined,
			SharedTreeTestFactory.build(onCreate),
		);
		const [tree] = provider.trees;
		assert.deepEqual(
			[
				...tree.viewWith(
					new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
				).root,
			],
			["C", "B", "A"],
		);
	});

	it("doesn't submit an op for a change that crashes", () => {
		const provider = new TestTreeProviderLite(2);
		const [tree1, tree2] = provider.trees;

		tree2.on("pre-op", () => {
			assert.fail();
		});

		assert.throws(() =>
			// This change is a well-formed change object, but will attempt to do an operation that is illegal given the current (empty) state of the tree
			tree1.kernel
				.getEditor()
				.sequenceField({ parent: undefined, field: rootFieldKey })
				.remove(0, 99),
		);

		provider.synchronizeMessages();
	});

	describe("Schema changes", () => {
		it("handles two trees schematizing identically at the same time", async () => {
			const provider = await TestTreeProvider.create(2, SummarizeType.disabled);
			const [tree1, tree2] = provider.trees;
			const value1 = "42";
			const value2 = "42";

			const view1 = tree1.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			view1.initialize([value1]);

			tree2
				.viewWith(
					new TreeViewConfiguration({
						schema: StringArray,
						enableSchemaValidation,
					}),
				)
				.initialize([value2]);

			await provider.ensureSynchronized();
			assert.deepEqual([...view1.root], [value1]);
			expectSchemaEqual(tree2.kernel.storedSchema, toInitialSchema(StringArray));
			validateTreeConsistency(tree1, tree2);
		});

		it("do not break encoding for resubmitted data changes", () => {
			const provider = new TestTreeProviderLite(1);
			const tree1 = provider.trees[0];
			const view1 = tree1.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view1.initialize(["42"]);

			provider.synchronizeMessages();

			tree1.containerRuntime.connected = false;

			view1.root.insertAtEnd("43");
			view1.dispose();

			const view1Json = tree1.viewWith(
				new TreeViewConfiguration({ schema: JsonAsTree.Array, enableSchemaValidation }),
			);
			view1Json.upgradeSchema();
			// TODO:#8915: This should be able to insert the _number_ 44, not the string, but currently cannot - see bug #8915
			view1Json.root.insertAtEnd("44");

			tree1.containerRuntime.connected = true;

			provider.synchronizeMessages();

			assert.deepEqual([...view1Json.root].length, 3);
		});

		// Undoing schema changes is not supported because it may render some of the forest contents invalid.
		// This may be revisited in the future.
		it.skip("can be undone at the tip", async () => {
			const provider = await TestTreeProvider.create(2, SummarizeType.disabled);

			const tree = provider.trees[0];
			const { undoStack } = createTestUndoRedoStacks(tree.kernel.checkout.events);

			const view = tree.viewWith(
				new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }),
			);
			view.initialize([]);
			expectSchemaEqual(tree.kernel.storedSchema, toInitialSchema(StringArray));

			tree
				.viewWith(
					new TreeViewConfiguration({ schema: JsonAsTree.Array, enableSchemaValidation }),
				)
				.upgradeSchema();
			expectSchemaEqual(tree.kernel.storedSchema, toInitialSchema(JsonAsTree.Array));

			const revertible = undoStack.pop();
			revertible?.revert();

			expectSchemaEqual(tree.kernel.storedSchema, toInitialSchema(StringArray));
		});
	});

	describe("Stashed ops", () => {
		// Fails because 'ranges finalized out of order' in deltaQueue.ts on the ensureSynchronized call.
		// This doesn't bubble up b/c of issues using TestTreeProvider without proper listening to errors coming
		// from containers.
		it("can apply and resubmit stashed schema ops", async () => {
			const provider = await TestTreeProvider.create(2);

			const pausedContainer: IContainer = provider.containers[0];
			const url = (await pausedContainer.getAbsoluteUrl("")) ?? assert.fail("didn't get url");
			const pausedTree = provider.trees[0];
			await provider.opProcessingController.pauseProcessing(pausedContainer);
			const pausedView = pausedTree.viewWith(
				new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				}),
			);
			pausedView.initialize([]);
			const pendingOps = await getRequiredPendingLocalState(pausedContainer);
			pausedContainer.close();
			provider.opProcessingController.resumeProcessing();

			const loadedContainer = await provider.loadTestContainer(
				undefined,
				undefined,
				pendingOps,
			);
			const dataStore = (await loadedContainer.getEntryPoint()) as TestFluidObjectInternal;
			const tree = (await dataStore.getInitialSharedObject("TestSharedTree")) as IChannel &
				ITreePrivate;
			await waitForContainerConnection(loadedContainer, true);
			await provider.ensureSynchronized();

			const otherLoadedTree = provider.trees[1];
			expectSchemaEqual(tree.contentSnapshot().schema, toInitialSchema(StringArray));
			expectSchemaEqual(otherLoadedTree.kernel.storedSchema, toInitialSchema(StringArray));
		});
	});

	describe("Creates a SharedTree using specific ForestType", () => {
		it("unspecified ForestType uses ChunkedForest", () => {
			const { trees } = new TestTreeProviderLite(
				1,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
				}).getFactory(),
			);
			assert(trees[0].kernel.checkout.forest instanceof ChunkedForest);
		});

		it("ForestTypeReference uses ObjectForest with additionalAsserts flag set to false", () => {
			const { trees } = new TestTreeProviderLite(
				1,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					forest: ForestTypeReference,
				}).getFactory(),
			);
			const forest = trees[0].kernel.checkout.forest;
			assert(forest instanceof ObjectForest);
			assert.equal(forest.additionalAsserts, false);
		});

		it("ForestTypeOptimized uses ChunkedForest", () => {
			const { trees } = new TestTreeProviderLite(
				1,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					forest: ForestTypeOptimized,
				}).getFactory(),
			);
			const { checkout } = trees[0].kernel;
			assert(checkout.forest instanceof ChunkedForest);
			assert.equal(checkout.forest.breaker, checkout.breaker);
		});

		it("ForestTypeExpensive uses a ComparisonForest of ChunkedForest and ObjectForest with additionalAsserts set to true", () => {
			const { trees } = new TestTreeProviderLite(
				1,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					forest: ForestTypeExpensiveDebug,
				}).getFactory(),
			);
			const forest = trees[0].kernel.checkout.forest;
			assert(forest instanceof ComparisonForest);
			assert(forest.main instanceof ChunkedForest);
			assert(forest.reference instanceof ObjectForest);
			assert.equal(forest.main.breaker, trees[0].kernel.checkout.breaker);
			assert.equal(forest.reference.breaker, trees[0].kernel.checkout.breaker);
			assert.equal(forest.reference.additionalAsserts, true);
		});

		const referenceFactory = SharedTreeTestFactory.build(() => {}, undefined, {
			forest: ForestTypeReference,
		});
		const defaultFactory = SharedTreeTestFactory.build(() => {});
		for (const [name, sourceFactory, targetFactory] of [
			["reference to default", referenceFactory, defaultFactory],
			["default to reference", defaultFactory, referenceFactory],
		] as const) {
			it(`loads a summary and collaborates across forests (${name})`, async () => {
				const runtimeFactory = new MockContainerRuntimeFactory();
				const sourceRuntime = new MockFluidDataStoreRuntime();
				const targetRuntime = new MockFluidDataStoreRuntime();
				runtimeFactory.createContainerRuntime(sourceRuntime);
				runtimeFactory.createContainerRuntime(targetRuntime);
				const source = sourceFactory.create(sourceRuntime, "source");
				source.connect({
					deltaConnection: sourceRuntime.createDeltaConnection(),
					objectStorage: new MockStorage(),
				});
				const config = new TreeViewConfiguration({
					schema: StringArray,
					enableSchemaValidation,
				});
				const sourceView = source.viewWith(config);
				sourceView.initialize(["a", "b"]);
				runtimeFactory.processAllMessages();

				const { summary } = await source.summarize();
				const target = await targetFactory.load(
					targetRuntime,
					"target",
					{
						deltaConnection: targetRuntime.createDeltaConnection(),
						objectStorage: MockStorage.createFromSummary(summary),
					},
					targetFactory.attributes,
				);
				assert.notEqual(
					source.kernel.checkout.forest.constructor,
					target.kernel.checkout.forest.constructor,
				);
				const targetView = target.viewWith(config);
				assert.deepEqual([...targetView.root], ["a", "b"]);

				sourceView.root.insertAtEnd("source");
				targetView.root.insertAtStart("target");
				runtimeFactory.processAllMessages();
				assert.deepEqual([...sourceView.root], ["target", "a", "b", "source"]);
				assert.deepEqual([...targetView.root], ["target", "a", "b", "source"]);
				sourceView.dispose();
				targetView.dispose();
			});
		}
	});
	describe("Schema based op encoding", () => {
		// TODO:#8915: This test will fail until bug #8915 is fixed
		it.skip("uses the correct schema for subsequent edits after schema change.", async () => {
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				treeEncodeType: TreeCompressionStrategy.Compressed,
			}).getFactory();
			const provider = new TestTreeProviderLite(2, factory);
			const tree = provider.trees[0];

			// Initial schema which allows sequence of strings under field "foo".
			const sf = new SchemaFactory("op-encoding-test-schema");
			const schema = sf.object("Node", { foo: sf.array("array", sf.string) });

			// Updated schema which allows all primitives under field "foo".
			const sf2 = new SchemaFactory("op-encoding-test-schema");
			const schema2 = sf2.object("Node", {
				foo: sf.array("array", [sf.boolean, sf.number, sf.string]),
			});

			const view = tree.viewWith(
				new TreeViewConfiguration({ schema, enableSchemaValidation }),
			);
			Tree.runTransaction(view, () => {
				view.initialize({ foo: [] });
				view.root.foo.insertAtStart("a");
				view.root.foo.insertAtStart("b");

				// Update schema which now allows all primitives under field "foo".
				const view2 = tree.viewWith(
					new TreeViewConfiguration({ schema: schema2, enableSchemaValidation }),
				);
				view2.upgradeSchema();
				view2.root.foo.insertAtStart(1);
			});
			provider.synchronizeMessages();

			assert.deepEqual(
				tree.viewWith(new TreeViewConfiguration({ schema: schema2, enableSchemaValidation }))
					.root,
				{
					foo: [1, "b", "a"],
				},
			);
		});

		it("properly encodes ops using specified compression strategy", async () => {
			/** Shape of serialized edit manager summary for this test */
			interface ChangesSummaryFormat {
				trunk: { change: [unknown, { data: { builds: { trees: { data: unknown[][] } } } }] }[];
			}

			// Check that ops are using uncompressed encoding with "Uncompressed" treeEncodeType
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				treeEncodeType: TreeCompressionStrategy.Uncompressed,
			}).getFactory();
			const provider = await TestTreeProvider.create(1, SummarizeType.onDemand, factory);
			provider.trees[0]
				.viewWith(new TreeViewConfiguration({ schema: StringArray, enableSchemaValidation }))
				.initialize(["A", "B", "C"]);

			await provider.ensureSynchronized();
			const summarizeResult = await provider.trees[0].summarize();
			const summary = summarizeResult.summary;
			const indexesSummary = summary.tree.indexes;
			assert(indexesSummary.type === SummaryType.Tree);
			const editManagerSummary = indexesSummary.tree.EditManager;
			assert(editManagerSummary.type === SummaryType.Tree);
			const editManagerSummaryBlob = editManagerSummary.tree.String;
			assert(editManagerSummaryBlob.type === SummaryType.Blob);
			const changesSummary = JSON.parse(
				editManagerSummaryBlob.content as string,
			) as ChangesSummaryFormat;
			const encodedTreeData = changesSummary.trunk[0].change[1].data.builds.trees;
			const expectedUncompressedTreeData = [
				"com.fluidframework.json.array",
				false,
				[
					EmptyKey,
					[
						"com.fluidframework.leaf.string",
						true,
						"A",
						[],
						"com.fluidframework.leaf.string",
						true,
						"B",
						[],
						"com.fluidframework.leaf.string",
						true,
						"C",
						[],
					],
				],
			];
			assert.deepEqual(encodedTreeData.data[0][1], expectedUncompressedTreeData);

			// Check that ops are encoded using schema based compression with "Compressed" treeEncodeType
			const factory2 = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				treeEncodeType: TreeCompressionStrategy.Compressed,
			}).getFactory();
			const provider2 = await TestTreeProvider.create(1, SummarizeType.onDemand, factory2);

			provider2.trees[0]
				.viewWith(
					new TreeViewConfiguration({
						schema: StringArray,
						enableSchemaValidation,
					}),
				)
				.initialize(["A", "B", "C"]);

			await provider2.ensureSynchronized();
			const summarizeResult2 = await provider2.trees[0].summarize();
			const summary2 = summarizeResult2.summary;
			const indexesSummary2 = summary2.tree.indexes;
			assert(indexesSummary2.type === SummaryType.Tree);
			const editManagerSummary2 = indexesSummary2.tree.EditManager;
			assert(editManagerSummary2.type === SummaryType.Tree);
			const editManagerSummaryBlob2 = editManagerSummary2.tree.String;
			assert(editManagerSummaryBlob2.type === SummaryType.Blob);
			const changesSummary2 = JSON.parse(
				editManagerSummaryBlob2.content as string,
			) as ChangesSummaryFormat;
			const encodedTreeData2 = changesSummary2.trunk[0].change[1].data.builds.trees;
			const expectedCompressedTreeData = ["A", "B", "C"];
			assert.deepEqual(encodedTreeData2.data[0][1], expectedCompressedTreeData);
		});
	});

	describe("Schema v2 format enablement via `configuredSharedTree`", () => {
		it("can create a SharedTree with schema format v2 enabled", async () => {
			// Create and initialize the runtime factory
			const runtime = new MockSharedTreeRuntime();

			// Enable schema format v2
			const tree = configuredSharedTree({
				minVersionForCollab: FluidClientVersion.v2_43,
			}).create(runtime);
			const schemaFactory = new SchemaFactoryAlpha("com.example");

			// A schema with node and field persisted metadata
			class Foo extends schemaFactory.objectAlpha(
				"Foo",
				{
					bar: schemaFactory.required(schemaFactory.number, {
						persistedMetadata: { "fieldMetadata": 1 },
					}),
				},
				{ persistedMetadata: { "nodeMetadata": 2 } },
			) {}

			const treeView = tree.viewWith(
				new TreeViewConfiguration({
					schema: Foo,
				}),
			);

			const schema = treeView.schema;
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			assert.deepEqual(schema.fields.get("bar")!.persistedMetadata, { "fieldMetadata": 1 });
			assert.deepEqual(schema.persistedMetadata, { "nodeMetadata": 2 });
		});
	});

	describe("Identifiers", () => {
		it("Can use identifiers and the static Tree Apis", () => {
			const sf = new SchemaFactory("com.example");
			class Widget extends sf.object("Widget", { id: sf.identifier }) {}

			const view = getView(
				new TreeViewConfiguration({
					schema: sf.array(Widget),
					enableSchemaValidation,
				}),
			);
			const widget = new Widget({});
			const fidget = new Widget({ id: "fidget" });
			view.initialize([widget, fidget]);

			// Checks that the shortId returns the correct types and values.
			assert.equal(typeof Tree.shortId(widget), "number");
			assert.equal(Tree.shortId(fidget), "fidget");
		});
	});

	describe("Schema validation", () => {
		it("can create tree with schema validation enabled", () => {
			const provider = new TestTreeProviderLite(1);
			const [sharedTree] = provider.trees;
			const sf = new SchemaFactory("test");
			const schema = sf.string;
			assert.doesNotThrow(() => {
				const view = sharedTree.viewWith(
					new TreeViewConfiguration({ schema, enableSchemaValidation }),
				);
				view.initialize("42");
			});
		});
	});

	// Note: this is basically a more end-to-end version of some tests for `unhydratedFlexTreeFromInsertable`.
	it("throws when an invalid type is inserted at runtime", () => {
		const provider = new TestTreeProviderLite(1);
		const [sharedTree] = provider.trees;
		const sf = new SchemaFactory("test");

		const schema = sf.object("myObject", { foo: sf.array("foo", sf.string) });
		const view = sharedTree.viewWith(
			new TreeViewConfiguration({ schema, enableSchemaValidation }),
		);
		view.initialize({ foo: ["42"] });
		assert.throws(
			() => {
				// The cast here is necessary as the API provided by `insertAtEnd` is typesafe with respect
				// to the schema, so in order to insert invalid content we need to bypass the types.
				view.root.foo.insertAtEnd(3 as unknown as string);
			},
			validateUsageError(
				/The provided data is incompatible with all of the types allowed by the schema/,
			),
		);
	});

	it("throws an error if attaching during a transaction", () => {
		const runtime = new MockFluidDataStoreRuntime();
		const tree = DefaultTestSharedTreeKind.getFactory().create(runtime, "tree");
		const runtimeFactory = new MockContainerRuntimeFactory();
		runtimeFactory.createContainerRuntime(runtime);
		const view = asAlpha(tree.viewWith(new TreeViewConfiguration({ schema: StringArray })));
		view.initialize([]);
		assert.throws(
			() => {
				view.runTransaction(() => {
					tree.connect({
						deltaConnection: runtime.createDeltaConnection(),
						objectStorage: new MockStorage(),
					});
				});
			},
			validateUsageError(/^Cannot attach while a transaction is in progress/),
		);
	});

	it("summarize with pre-attach removed nodes", () => {
		const runtime = new MockFluidDataStoreRuntime({
			minVersionForCollab: FluidClientVersion.v2_52,
		});
		const sharedObject = configuredSharedTree({
			jsonValidator: FormatValidatorBasic,
			forest: ForestTypeExpensiveDebug,
		}) as SharedObjectKindAlpha<ISharedTree> & ISharedObjectKind<ISharedTree>;
		const tree = sharedObject.getFactory().create(runtime, "tree");
		const runtimeFactory = new MockContainerRuntimeFactory();
		runtimeFactory.createContainerRuntime(runtime);
		const view = asAlpha(tree.viewWith(new TreeViewConfiguration({ schema: StringArray })));
		view.initialize(["A"]);
		view.root.removeAt(0);
		// The fork prevents the trimming of the commit that removes "A"
		const f = view.fork();
		tree.getAttachSummary();
		f.dispose();
	});

	it("breaks when an exception escapes a view edit", () => {
		const tree = treeTestFactory();
		const sf = new SchemaFactory("test");
		const schema = sf.object("myObject", {});
		const config = new TreeViewConfiguration({ schema, enableSchemaValidation });
		const view = tree.viewWith(config);
		assert(view instanceof SchematizingSimpleTreeView);

		assert.equal(view.breaker, tree.kernel.breaker);

		// Fail during the edit, after initial content validation has succeeded.
		const failure = new Error("initial root notification failed");
		view.events.on("rootChanged", () => {
			throw failure;
		});
		assert.throws(
			() => view.initialize({}),
			(error) => error === failure,
		);

		// Access after exception should throw broken object error
		assert.throws(() => view.root, validateUsageError(/invalid state by another error/));
		// Methods should throw
		assert.throws(
			() => view.initialize({}),
			validateUsageError(/invalid state by another error/),
		);
		// Methods on tree should throw after view broke
		assert.throws(
			() => tree.viewWith(config),
			validateUsageError(/invalid state by another error/),
		);
		// Inherited methods on tree should throw after view broke
		assert.throws(
			() => tree.getAttachSummary(),
			validateUsageError(/invalid state by another error/),
		);
	});

	it("exposes ViewableTreeAlpha", () => {
		const stableTree: ViewableTree = treeTestFactory();
		const tree = asAlpha(stableTree);
		const config = new TreeViewConfiguration({
			schema: numberSchema,
		});
		const view = tree.viewWith(config);
		view.initialize(10);

		assert.equal(tree.exportVerbose(), 10);
		const schema = tree.exportSimpleSchema();
		assert.equal(schema.root.kind, FieldKind.Required);
		assert(schema.definitions.has(numberSchema.identifier));
	});

	describe("Shared Branches", () => {
		it("supports multiple shared branches", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					enableSharedBranches: true,
				}).getFactory(),
			);
			const tree1 = provider.trees[0];

			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});
			const mainView1 = tree1.viewWith(config);
			mainView1.initialize(["A"]);
			provider.synchronizeMessages();

			assert.deepEqual([...mainView1.root], ["A"]);
			const tree2 = provider.trees[1];
			provider.synchronizeMessages();

			const branchId = tree1.createSharedBranch();
			const branchView1 = tree1.viewSharedBranchWith(branchId, config);
			assert.deepEqual([...branchView1.root], ["A"]);

			mainView1.root.insertAtEnd("X");
			branchView1.root.insertAtEnd("B");
			assert.deepEqual([...branchView1.root], ["A", "B"]);
			assert.deepEqual([...mainView1.root], ["A", "X"]);
			provider.synchronizeMessages();

			const branchView2 = tree2.viewSharedBranchWith(branchId, config);
			assert.deepEqual([...branchView2.root], ["A", "B"]);

			branchView2.root.insertAtEnd("C");
			assert.deepEqual([...branchView2.root], ["A", "B", "C"]);
			provider.synchronizeMessages();

			assert.deepEqual([...branchView1.root], ["A", "B", "C"]);
			assert.deepEqual([...mainView1.root], ["A", "X"]);

			const mainView2 = tree2.viewWith(config);
			assert.deepEqual([...mainView2.root], ["A", "X"]);
		});

		it("shared branches can be named on creation", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					enableSharedBranches: true,
				}).getFactory(),
			);
			const tree1 = provider.trees[0];
			const tree2 = provider.trees[1];

			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});
			const mainView1 = tree1.viewWith(config);
			mainView1.initialize([]);
			provider.synchronizeMessages();

			/** A basic name */
			const name1 = "branch1";
			/** A name with special characters that need escaping */
			const name2 = '" \\ \b \f \n \r \t \u00E9';
			/** A name with special characters that do not need escaping */
			const name3 = "こんにちは 👋 café © ™ € £ ¥ < > & ' `";
			const branch1Id = tree1.createSharedBranch(name1);
			const branch2Id = tree1.createSharedBranch(name2);
			const branch3Id = tree1.createSharedBranch(name3);

			assert.equal(tree1.getSharedBranchName(branch1Id), name1);
			assert.equal(tree1.getSharedBranchName(branch2Id), name2);
			assert.equal(tree1.getSharedBranchName(branch3Id), name3);

			provider.synchronizeMessages();

			assert.equal(tree2.getSharedBranchName(branch1Id), name1);
			assert.equal(tree2.getSharedBranchName(branch2Id), name2);
			assert.equal(tree2.getSharedBranchName(branch3Id), name3);
		});

		it("shared branch names cannot exceed a length of 1024", () => {
			const provider = new TestTreeProviderLite(
				2,
				configuredSharedTree({
					jsonValidator: FormatValidatorBasic,
					enableSharedBranches: true,
				}).getFactory(),
			);
			const tree1 = provider.trees[0];
			const tree2 = provider.trees[1];

			const config = new TreeViewConfiguration({
				schema: StringArray,
				enableSchemaValidation,
			});
			const mainView1 = tree1.viewWith(config);
			mainView1.initialize([]);
			provider.synchronizeMessages();

			const validName = "v".repeat(1024);
			const branch1Id = tree1.createSharedBranch(validName);
			assert.equal(tree1.getSharedBranchName(branch1Id), validName);
			provider.synchronizeMessages();
			assert.equal(tree2.getSharedBranchName(branch1Id), validName);

			const invalidName = "i".repeat(1025);
			assert.throws(() => tree1.createSharedBranch(invalidName), /Branch name is too long/);
		});

		describe("can load a shared branch from summary", () => {
			for (const subCase of [
				"based on a commit in the collab window",
				"based on a commit outside the collab window",
			] as const) {
				it(subCase, async () => {
					const internalOption = resolveOptions({ enableSharedBranches: true });
					const provider = await TestTreeProvider.create(
						1,
						SummarizeType.onDemand,
						SharedTreeTestFactory.build(() => {}, undefined, internalOption),
					);
					const tree1 = provider.trees[0];
					const config = new TreeViewConfiguration({
						schema: StringArray,
						enableSchemaValidation,
					});
					const mainView1 = tree1.viewWith(config);
					mainView1.initialize([]);
					mainView1.root.insertAtEnd("A");
					const branchId = tree1.createSharedBranch("branch");
					mainView1.root.insertAtEnd("B");
					await provider.ensureSynchronized();

					const branchView1 = tree1.viewSharedBranchWith(branchId, config);
					branchView1.root.insertAtEnd("X");

					await provider.ensureSynchronized();

					if (subCase === "based on a commit outside the collab window") {
						const seqNumber = provider.containers[0].deltaManager.lastSequenceNumber;
						while (provider.containers[0].deltaManager.minimumSequenceNumber < seqNumber) {
							mainView1.root.insertAtEnd("C");
							await provider.ensureSynchronized();
						}
						mainView1.root.insertAtEnd("C");
						await provider.ensureSynchronized();
					}

					const lengthOnMainBranch = mainView1.root.length;

					// The summary created here should include the shared branch
					await provider.summarize();
					await provider.ensureSynchronized();
					const loadingTree = await provider.createTree();
					const loadingMainView = loadingTree.viewWith(config);
					assert.equal(loadingMainView.root.length, lengthOnMainBranch);
					const loadingBranchView = loadingTree.viewSharedBranchWith(branchId, config);
					assert.deepEqual([...loadingBranchView.root], ["A", "X"]);
					// Check that the branch name is preserved in the summary
					assert.equal(loadingTree.getSharedBranchName(branchId), "branch");
				});
			}
		});
	});

	it("Can process nested transactions from two different trees", () => {
		const schemaFactory = new SchemaFactory("test");
		class TestObject extends schemaFactory.object("TestObject", {
			content: schemaFactory.number,
		}) {}

		const provider = new TestTreeProviderLite(
			2,
			configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
			}).getFactory(),
		);
		const [tree1, tree2] = provider.trees;

		const config = new TreeViewConfiguration({ schema: TestObject, enableSchemaValidation });
		const view1 = tree1.viewWith(config);
		view1.initialize({ content: 0 });
		const view2 = tree2.viewWith(config);
		view2.initialize({ content: 0 });

		provider.synchronizeMessages();

		Tree.runTransaction(view1, () => {
			view1.root.content = 1;
			Tree.runTransaction(view2, () => {
				view2.root.content = 2;
			});
		});

		assert.equal(view1.root.content, 1);
		assert.equal(view2.root.content, 2);
	});
});
