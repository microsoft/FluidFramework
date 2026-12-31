/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { IsoBuffer } from "@fluid-internal/client-utils";
import { makeRandom } from "@fluid-private/stochastic-test-utils";
import type { Client } from "@fluid-private/test-dds-utils";
import { LocalServerTestDriver } from "@fluid-private/test-drivers";
import { BenchmarkMode, currentBenchmarkMode } from "@fluid-tools/benchmark";
import type { IContainer } from "@fluidframework/container-definitions/internal";
import { Loader } from "@fluidframework/container-loader/internal";
import type { ISummarizer } from "@fluidframework/container-runtime/internal";
import type { ConfigTypes, IConfigProviderBase } from "@fluidframework/core-interfaces";
import type {
	HasListeners,
	IEmitter,
	Listenable,
} from "@fluidframework/core-interfaces/internal";
import { emulateProductionBuild, fail } from "@fluidframework/core-utils/internal";
import type {
	IChannelAttributes,
	IFluidDataStoreRuntime,
	IChannelServices,
	IChannelFactory,
} from "@fluidframework/datastore-definitions/internal";
import type {
	ISequencedDocumentMessage,
	ISummaryTree,
} from "@fluidframework/driver-definitions/internal";
import type { IIdCompressor, SessionId } from "@fluidframework/id-compressor";
import {
	assertIsStableId,
	createIdCompressor,
	type IIdCompressorCore,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import { createAlwaysFinalizedIdCompressor } from "@fluidframework/id-compressor/internal/test-utils";
import {
	FlushMode,
	type OldestSupportedClientVersion,
} from "@fluidframework/runtime-definitions/internal";
import { isFluidHandle, toFluidHandleInternal } from "@fluidframework/runtime-utils/internal";
import type {
	ISharedObjectKind,
	SharedObjectKindAlpha,
} from "@fluidframework/shared-object-base/internal";
import {
	createMockLoggerExt,
	type IMockLoggerExt,
} from "@fluidframework/telemetry-utils/internal";
import {
	MockFluidDataStoreRuntime,
	MockStorage,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";
import {
	type ChannelFactoryRegistry,
	type ITestObjectProvider,
	type SummaryInfo,
	TestContainerRuntimeFactory,
	TestFluidObjectFactory,
	TestFluidObjectInternal,
	TestObjectProvider,
	createSummarizer,
	summarizeNow,
} from "@fluidframework/test-utils/internal";

import {
	currentVersion,
	type CodecWriteOptions,
	FluidClientVersion,
	type FormatVersion,
	type ICodecFamily,
	type IJsonCodec,
	withSchemaValidation,
} from "../codec/index.js";
import {
	type ChangeFamily,
	type ChangeFamilyEditor,
	CommitKind,
	type CommitMetadata,
	type DeltaDetachedNodeBuild,
	type DeltaDetachedNodeDestruction,
	type DeltaFieldChanges,
	type DeltaFieldMap,
	type DeltaMark,
	type DeltaRoot,
	type DeltaVisitor,
	type DetachedFieldIndex,
	type FieldUpPath,
	type IEditableForest,
	type IForestSubscription,
	type JsonableTree,
	type RevisionInfo,
	type RevisionMetadataSource,
	type RevisionTag,
	RevisionTagCodec,
	type TaggedChange,
	type TreeStoredSchema,
	TreeStoredSchemaRepository,
	type UpPath,
	applyDelta,
	clonePath,
	compareUpPaths,
	makeDetachedFieldIndex,
	mapCursorField,
	moveToDetachedField,
	revisionMetadataSourceFromInfo,
	type Anchor,
	type AnchorNode,
	type AnchorSetRootEvents,
	type TreeStoredSchemaSubscription,
	type ITreeCursorSynchronous,
	CursorLocationType,
	type RevertibleAlpha,
	type RevertibleAlphaFactory,
	type DeltaDetachedNodeChanges,
	type DeltaDetachedNodeRename,
	type NormalizedFieldUpPath,
	type ExclusiveMapTree,
	type MapTree,
	type FieldKindIdentifier,
	type TreeNodeSchemaIdentifier,
	type TreeFieldStoredSchema,
	type SchemaAndPolicy,
	RevertibleStatus,
} from "../core/index.js";
import { FormatValidatorBasic } from "../external-utilities/index.js";
import {
	Context,
	type NodeIdentifierManager,
	defaultSchemaPolicy,
	jsonableTreeFromFieldCursor,
	jsonableTreeFromForest,
	mapRootChanges,
	mapTreeFromCursor,
	MockNodeIdentifierManager,
	cursorForMapTreeField,
	type IDefaultEditBuilder,
	type TreeChunk,
	mapTreeFieldFromCursor,
	defaultChunkPolicy,
	cursorForJsonableTreeField,
	chunkFieldSingle,
	schemaCodecBuilder,
	mapTreeWithField,
	type MinimalMapTreeNodeView,
	jsonableTreeFromCursor,
	cursorForMapTreeNode,
	type FullSchemaPolicy,
	type IncrementalEncodingPolicy,
	defaultIncrementalEncodingPolicy,
	FieldBatchDecodingContext,
	type FieldBatchEncodingContext,
	type IncrementalEncoder,
	type IncrementalDecoder,
	TreeCompressionStrategy,
} from "../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import {
	allowsFieldSuperset,
	allowsTreeSuperset,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../feature-libraries/modular-schema/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ObjectForest } from "../feature-libraries/object-forest/objectForest.js";
import { JsonAsTree } from "../jsonDomainSchema.js";
import {
	type CheckoutEvents,
	type ITreePrivate,
	type ITreeCheckout,
	type SharedTreeContentSnapshot,
	type TreeCheckout,
	type CheckoutBase,
	createTreeCheckout,
	type ISharedTreeEditor,
	createIndependentTreeViewAlpha,
	SchematizingSimpleTreeView,
	type ForestOptions,
	buildConfiguredForest,
	type ForestType,
	defaultSharedTreeOptions,
	type SharedTreeOptionsInternal,
	type TreeTransactor,
} from "../shared-tree/index.js";
import {
	type ImplicitFieldSchema,
	type TreeViewConfiguration,
	SchemaFactory,
	type TreeView,
	type TreeBranchHistory,
	type UntypedTreeViewAlpha,
	type TreeBranchEvents,
	type ITree,
	type UnsafeUnknownSchema,
	type InsertableField,
	unhydratedFlexTreeFromInsertable,
	type SimpleNodeSchema,
	type TreeNodeSchema,
	StagedSchemaUpgradePolicy,
	toInitialSchema,
	toStoredSchema,
	type SnapshotFileSystem,
	type TreeViewAlpha,
} from "../simple-tree/index.js";
import {
	configuredSharedTree,
	configuredSharedTreeInternal,
	type ISharedTree,
} from "../treeFactory.js";
import {
	Breakable,
	type JsonCompatible,
	type Mutable,
	nestedMapFromFlatList,
	forEachInNestedMap,
	tryGetFromNestedMap,
	isReadonlyArray,
	brand,
	merge,
	hasConflict,
	type ObjectTransform,
} from "../util/index.js";

// eslint-disable-next-line import-x/no-internal-modules
import type { TreeSimpleContent } from "./feature-libraries/flex-tree/utils.js";
import { initializeForest } from "./feature-libraries/index.js";
import { cursorToJsonObject, fieldJsonCursor, singleJsonCursor } from "./json/index.js";
import {
	MockContainerRuntimeFactoryWithOpBunching,
	type MockContainerRuntimeWithOpBunching,
} from "./mocksForOpBunching.js";

// Testing utilities

/**
 * A SharedObjectKind typed to return `ISharedTree` and configured with a `jsonValidator`.
 */
export const DefaultTestSharedTreeKind = configuredSharedTree({
	jsonValidator: FormatValidatorBasic,
	// Default to v2_80 to support noChange constraints in table operations
	minVersionForCollab: FluidClientVersion.v2_80,
}) as SharedObjectKindAlpha<ISharedTree> & ISharedObjectKind<ISharedTree>;

/**
 * A {@link IJsonCodec} implementation which fails on encode and decode.
 *
 * Useful for testing codecs which compose over other codecs (in cases where the "inner" codec should never be called)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const failCodec: IJsonCodec<any, any, any, any> = {
	encode: () => assert.fail("Unexpected encode"),
	decode: () => assert.fail("Unexpected decode"),
};

/**
 * A {@link ICodecFamily} implementation which fails to resolve any codec.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const failCodecFamily: ICodecFamily<any, any> = {
	resolve: () => assert.fail("Unexpected resolve"),
	getSupportedFormats: () => [],
};

/**
 * Manages the creation, connection, and retrieval of SharedTrees and related components for ease of testing.
 * Satisfies the {@link ITestObjectProvider} interface.
 */
export type ITestTreeProvider = TestTreeProvider & ITestObjectProvider;

export enum SummarizeType {
	onDemand = 0,
	automatic = 1,
	disabled = 2,
}

/**
 * A test helper class that manages the creation, connection and retrieval of SharedTrees. Instances of this
 * class are created via {@link TestTreeProvider.create} and satisfy the {@link ITestObjectProvider} interface.
 * @remarks
 * When possible, prefer {@link TestTreeProviderLite} which is simpler and has lower overhead.
 */
export class TestTreeProvider {
	private static readonly treeId = "TestSharedTree";
	private static readonly cleanups: (() => Promise<void>)[] = [];

	/**
	 * Release the containers and local servers created by the current test.
	 */
	public static async cleanUp(): Promise<void> {
		await Promise.all(TestTreeProvider.cleanups.splice(0).map(async (cleanup) => cleanup()));
	}

	private readonly provider: ITestObjectProvider;
	private readonly _trees: ISharedTree[] = [];
	private readonly _containers: IContainer[] = [];
	private readonly summarizer?: ISummarizer;

	public get trees(): readonly ISharedTree[] {
		return this._trees;
	}

	public get containers(): readonly IContainer[] {
		return this._containers;
	}

	/**
	 * Create a new {@link TestTreeProvider} with a number of trees pre-initialized.
	 * The package's test hooks release the provider's containers and server after each test.
	 * @param trees - the number of trees to initialize this provider with. This is the same as calling
	 * {@link create} followed by {@link createTree} _trees_ times.
	 * @param summarizeType - enum to manually, automatically, or disable summarization
	 * @param factory - The factory to use for creating and loading trees. See {@link SharedTreeTestFactory}.
	 *
	 * @example
	 *
	 * ```typescript
	 * const provider = await TestTreeProvider.create(2);
	 * assert(provider.trees[0].isAttached());
	 * assert(provider.trees[1].isAttached());
	 * await trees.ensureSynchronized();
	 * ```
	 */
	public static async create(
		trees = 0,
		summarizeType: SummarizeType = SummarizeType.disabled,
		factory: IChannelFactory<ITree> = DefaultTestSharedTreeKind.getFactory(),
	): Promise<ITestTreeProvider> {
		// The summarizer client must load the document created by the first tree.
		assert(
			!(trees === 0 && summarizeType === SummarizeType.onDemand),
			"trees must be >= 1 to allow summarization on demand",
		);

		const registry: ChannelFactoryRegistry = [[TestTreeProvider.treeId, factory]];
		const driver = new LocalServerTestDriver();
		const containerRuntimeFactory = () =>
			new TestContainerRuntimeFactory(
				"@fluid-example/test-dataStore",
				new TestFluidObjectFactory(
					registry,
					"TestFluidObjectFactory",
					TestFluidObjectInternal,
				),
				{
					summaryOptions: {
						summaryConfigOverrides:
							summarizeType === SummarizeType.disabled
								? { state: "disabled" }
								: summarizeType === SummarizeType.onDemand
									? {
											state: "disableHeuristics",
											initialSummarizerDelayMs: 0,
											maxAckWaitTime: 20000,
											maxOpsSinceLastSummary: 7000,
										}
									: undefined,
					},
					enableRuntimeIdCompressor: "on",
				},
			);

		const objProvider = new TestObjectProvider(Loader, driver, containerRuntimeFactory);
		let summarizerContainer: IContainer | undefined;
		// Register before opening containers so teardown also runs if setup fails.
		TestTreeProvider.cleanups.push(async () => {
			try {
				// The provider's loader tracker excludes non-interactive clients.
				summarizerContainer?.dispose();
				objProvider.resetLoaderContainerTracker();
			} finally {
				await driver.server.close();
			}
		});

		if (summarizeType === SummarizeType.onDemand) {
			const container = await objProvider.makeTestContainer();
			const firstTree = await this.getTree(container);
			const { summarizer, container: summaryClient } = await createSummarizer(
				objProvider,
				container,
			);
			summarizerContainer = summaryClient;
			const provider = new TestTreeProvider(objProvider, [
				container,
				firstTree,
				summarizer,
			]) as ITestTreeProvider;
			for (let i = 1; i < trees; i++) {
				await provider.createTree();
			}
			return provider;
		} else {
			const provider = new TestTreeProvider(objProvider) as ITestTreeProvider;
			for (let i = 0; i < trees; i++) {
				await provider.createTree();
			}
			return provider;
		}
	}

	private static async getTree(container: IContainer): Promise<ISharedTree> {
		const dataObject = await container.getEntryPoint();
		assert(dataObject instanceof TestFluidObjectInternal);
		const tree = await dataObject.getInitialSharedObjectTyped(
			DefaultTestSharedTreeKind,
			TestTreeProvider.treeId,
		);
		return tree;
	}

	/**
	 * Create and initialize a new {@link ITreePrivate} that is connected to all other trees from this provider.
	 * @returns the tree that was created. For convenience, the tree can also be accessed via `this[i]` where
	 * _i_ is the index of the tree in order of creation.
	 */
	public async createTree(): Promise<ISharedTree> {
		const configProvider = (settings: Record<string, ConfigTypes>): IConfigProviderBase => ({
			getRawConfig: (name: string): ConfigTypes => settings[name],
		});
		const container =
			this.trees.length === 0
				? await this.provider.makeTestContainer()
				: await this.provider.loadTestContainer();

		this._containers.push(container);
		const tree = await TestTreeProvider.getTree(container);
		this._trees[this.trees.length] = tree;
		return tree;
	}

	/**
	 * Generates a summary using the on-demand summarizer created by {@link TestTreeProvider.create}.
	 * May be called multiple times.
	 * @param fullTree - Whether to generate a full summary rather than reuse incremental summary handles.
	 * Defaults to false.
	 * @returns The summary tree, version, and reference sequence number after acknowledgement.
	 */
	public async summarize(fullTree = false): Promise<SummaryInfo> {
		assert(
			this.summarizer !== undefined,
			"can't summarize because summarizeOnDemand was not set to true.",
		);
		return summarizeNow(
			this.summarizer,
			fullTree ? { reason: "TestTreeProvider", fullTree: true } : "TestTreeProvider",
		);
	}

	public [Symbol.iterator](): IterableIterator<ITreePrivate> {
		return this.trees[Symbol.iterator]();
	}

	private constructor(
		provider: ITestObjectProvider,
		firstTreeParams?: [IContainer, ISharedTree, ISummarizer],
	) {
		this.provider = provider;
		if (firstTreeParams !== undefined) {
			const [container, firstTree, summarizer] = firstTreeParams;
			this._containers.push(container);
			this._trees.push(firstTree);
			this.summarizer = summarizer;
		}
		return new Proxy(this, {
			get: (target, prop, receiver) => {
				// Route all properties that are on the `TestTreeProvider` itself
				if ((target as never)[prop] !== undefined) {
					return Reflect.get(target, prop, receiver) as unknown;
				}

				// Route all other properties to the `TestObjectProvider`
				return Reflect.get(this.provider, prop, receiver) as unknown;
			},
		});
	}
}

/**
 * A type with subset of functionalities of mock container runtime that can help tests control
 * the processing of messages and the connection state of the runtime.
 */
export type TreeMockContainerRuntime = Pick<
	MockContainerRuntimeWithOpBunching,
	"connected" | "pauseInboundProcessing" | "resumeInboundProcessing" | "flush"
>;
export type SharedTreeWithContainerRuntime = ISharedTree & {
	readonly containerRuntime: TreeMockContainerRuntime;
};

/**
 * A test helper class that creates one or more SharedTrees connected to mock services.
 */
export class TestTreeProviderLite {
	private readonly runtimeFactory: MockContainerRuntimeFactoryWithOpBunching;
	public readonly trees: readonly SharedTreeWithContainerRuntime[];
	public readonly logger: IMockLoggerExt = createMockLoggerExt();
	/**
	 * Map from clientId to container runtime.
	 */
	private readonly containerRuntimeMap: Map<string, MockContainerRuntimeWithOpBunching> =
		new Map();
	/**
	 * Map from clientId to IIdCompressor.
	 */
	private readonly compressorMap: Map<string, IIdCompressor> = new Map();

	/**
	 * Create a new {@link TestTreeProviderLite} with a number of trees pre-initialized.
	 * @param trees - the number of trees created by this provider.
	 * @param factory - an optional factory to use for creating and loading trees. See {@link SharedTreeTestFactory}.
	 * @param useDeterministicSessionIds - Whether or not to deterministically generate session ids
	 * @param flushMode - The flush mode to use for the container runtime. This is FlushMode.Immediate by default. Tests
	 * that need ops to be processed in a batch or bunch should use FlushMode.TurnBased.
	 * @example
	 *
	 * ```typescript
	 * const provider = new TestTreeProviderLite(2);
	 * assert(provider.trees[0].isAttached());
	 * assert(provider.trees[1].isAttached());
	 * provider.processMessages();
	 * ```
	 */
	public constructor(
		trees = 1,
		private readonly factory: IChannelFactory<ITree> = DefaultTestSharedTreeKind.getFactory(),
		useDeterministicSessionIds = true,
		private readonly flushMode: FlushMode = FlushMode.Immediate,
	) {
		this.runtimeFactory = new MockContainerRuntimeFactoryWithOpBunching({
			flushMode,
		});
		assert(trees >= 1, "Must initialize provider with at least one tree");
		const t: SharedTreeWithContainerRuntime[] = [];
		const random = useDeterministicSessionIds ? makeRandom(0xdeadbeef) : makeRandom();
		for (let i = 0; i < trees; i++) {
			const sessionId = random.uuid4() as SessionId;
			const idCompressor = createIdCompressor(sessionId, SerializationVersion.V3);
			this.compressorMap.set(`tree-${i}`, idCompressor);
			const clientId = `test-client-${i}`;
			const runtime = new MockFluidDataStoreRuntime({
				clientId,
				id: "test",
				idCompressor,
				logger: this.logger,
			});
			const tree = this.factory.create(runtime, `tree-${i}`);
			const containerRuntime = this.runtimeFactory.createContainerRuntime(runtime);
			this.containerRuntimeMap.set(tree.id, containerRuntime);
			tree.connect({
				deltaConnection: runtime.createDeltaConnection(),
				objectStorage: new MockStorage(),
			});
			(tree as Mutable<SharedTreeWithContainerRuntime>).containerRuntime = containerRuntime;
			t.push(tree as SharedTreeWithContainerRuntime);
		}
		this.trees = t;
	}

	public getCompressor(tree: ISharedTree): IIdCompressor {
		return this.compressorMap.get(tree.id) ?? fail("Tree not found");
	}

	/**
	 * Synchronize messages across all trees. This involves optionally flushing any messages sent by the trees so
	 * that they are sequenced. Then, the runtime processes the messages. Flushing is needed in TurnBased mode only
	 * where messages are not automatically flushed. In Immediate mode, each message is flushed immediately.
	 * @param options - The options to use when synchronizing messages.
	 * - count: The number of messages to synchronize. If not provided, all messages are synchronized.
	 * - flush: Whether or not to flush the messages before processing them. Defaults to true. In TurnBased mode,
	 * messages are not automatically flushed so this should either be set to true or the test should manually
	 * flush the messages before calling this method.
	 * @remarks
	 * - Trees that are not connected will not flush outbound messages or process inbound messages. They will be queued
	 * and will be processed when they are reconnected (unless their inbound processing is paused. See below).
	 * - Trees whose inbound processing is paused will not process inbound messages but will queue them. Any queued
	 * messages will be processed when inbound processing is resumed (unless they are not connected. See above).
	 * - Flushing does not preserve the order in which the messages were sent. To do so, tests should flush the messages
	 * from the trees in the order they were sent.
	 */
	public synchronizeMessages(options?: { count?: number; flush?: boolean }): void {
		const flush = options?.flush ?? true;
		if (flush) {
			for (const containerRuntime of this.containerRuntimeMap.values()) {
				containerRuntime.flush();
			}
		}

		const count = options?.count;
		if (count === undefined) {
			this.runtimeFactory.processAllMessages();
		} else {
			this.runtimeFactory.processSomeMessages(count);
		}
	}

	public peekNextMessage(): ISequencedDocumentMessage | undefined {
		return this.runtimeFactory.peekNextMessage();
	}

	public get minimumSequenceNumber(): number {
		return this.runtimeFactory.getMinSeq();
	}

	public get sequenceNumber(): number {
		return this.runtimeFactory.sequenceNumber;
	}
}

/**
 * Run a custom "spy function" every time the given method is invoked.
 * @param methodClass - the class that has the method
 * @param methodName - the name of the method
 * @param spy - the spy function to run alongside the method
 * @returns a function which will remove the spy function when invoked. Should be called exactly once
 * after the spy is no longer needed.
 */
export function spyOnMethod(
	// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
	methodClass: Function,
	methodName: string,
	spy: () => void,
): () => void {
	const prototype = methodClass.prototype as Record<
		string,
		(this: unknown, ...args: unknown[]) => unknown
	>;
	const method = prototype[methodName];
	assert(typeof method === "function", `Method does not exist: ${methodName}`);

	const methodSpy = function (this: unknown, ...args: unknown[]): unknown {
		spy();
		return (method as (...args: unknown[]) => unknown).call(this, ...args);
	};
	prototype[methodName] = methodSpy;

	return () => {
		prototype[methodName] = method;
	};
}

/**
 * Determines whether or not the given delta has a visible impact on the document tree.
 */
export function isDeltaVisible(fieldChanges: DeltaFieldChanges | undefined): boolean {
	for (const mark of fieldChanges?.marks ?? []) {
		if (mark.attach !== undefined || mark.detach !== undefined) {
			return true;
		}
		if (mark.fields !== undefined) {
			for (const field of mark.fields.values()) {
				if (isDeltaVisible(field)) {
					return true;
				}
			}
		}
	}
	return false;
}

/**
 * Asserts that the array contains no duplicate items, using `Set` equality.
 * @throws An `Error` with `errorMessage` if a duplicate item is found.
 */
export function assertUnique<T>(items: readonly T[], errorMessage: string): void {
	if (new Set(items).size !== items.length) {
		throw new Error(errorMessage);
	}
}

/**
 * Assert two MarkList are equal, handling cursors.
 */
export function assertFieldChangesEqual(a: DeltaFieldChanges, b: DeltaFieldChanges): void {
	assert.deepStrictEqual(a, b);
}

/**
 * Assert two MarkList are equal, handling cursors.
 */
export function assertMarkListEqual(a: readonly DeltaMark[], b: readonly DeltaMark[]): void {
	assert.deepStrictEqual(a, b);
}

/**
 * Assert two Delta are equal, handling cursors.
 */
export function assertDeltaFieldMapEqual(a: DeltaFieldMap, b: DeltaFieldMap): void {
	assert.deepStrictEqual(a, b);
}

/**
 * Assert two Delta are equal, handling cursors.
 */
export function assertDeltaEqual(a: DeltaRoot, b: DeltaRoot): void {
	const aTree = mapRootChanges(a, chunkToMapTreeField);
	const bTree = mapRootChanges(b, chunkToMapTreeField);
	assert.deepStrictEqual(aTree, bTree);
}

/**
 * A test helper that allows custom code to be injected when a tree is created/loaded.
 */
export class SharedTreeTestFactory implements IChannelFactory<ISharedTree> {
	private readonly inner: IChannelFactory<ISharedTree>;

	/**
	 * @param onCreate - Called once for each created tree (not called for trees loaded from summaries).
	 * @param onLoad - Called once for each tree that is loaded from a summary.
	 */
	public constructor(
		factory: IChannelFactory<ISharedTree>,
		protected readonly onCreate: (tree: ISharedTree) => void,
		protected readonly onLoad?: (tree: ISharedTree) => void,
	) {
		this.inner = factory;
	}

	public static build(
		onCreate: (tree: ISharedTree) => void,
		onLoad?: (tree: ISharedTree) => void,
		options: SharedTreeOptionsInternal = {},
	): SharedTreeTestFactory {
		const optionsUpdated: SharedTreeOptionsInternal = {
			...options,
			jsonValidator: FormatValidatorBasic,
		};

		const factory = configuredSharedTreeInternal(
			optionsUpdated,
		).getFactory() as IChannelFactory<ISharedTree>;

		return new SharedTreeTestFactory(factory, onCreate, onLoad);
	}

	public get type(): string {
		return this.inner.type;
	}
	public get attributes(): IChannelAttributes {
		return this.inner.attributes;
	}

	public async load(
		runtime: IFluidDataStoreRuntime,
		id: string,
		services: IChannelServices,
		channelAttributes: Readonly<IChannelAttributes>,
	): Promise<ISharedTree> {
		const tree = await this.inner.load(runtime, id, services, channelAttributes);
		this.onLoad?.(tree);
		return tree;
	}

	public create(runtime: IFluidDataStoreRuntime, id: string): ISharedTree {
		const tree = this.inner.create(runtime, id);
		this.onCreate(tree);
		return tree;
	}
}

export function validateTree(tree: ITreeCheckout, expected: JsonableTree[]): void {
	const actual = toJsonableTree(tree);
	assert.deepEqual(actual, expected);
}

// If you are adding a new schema format, consider changing the encoding format used for this codec, given
// that equality of two schemas in tests is achieved by deep-comparing their persisted representations.
// If the newer format is a superset of the previous format, it can be safely used for comparisons. This is the
// case with schema format v2.
const schemaCodec = schemaCodecBuilder.build({
	jsonValidator: FormatValidatorBasic,
	minVersionForCollab: currentVersion,
});

export function checkRemovedRootsAreSynchronized(trees: readonly ITreeCheckout[]): void {
	if (trees.length > 1) {
		const baseline = nestedMapFromFlatList(trees[0].getRemovedRoots());
		for (const tree of trees.slice(1)) {
			const actual = nestedMapFromFlatList(tree.getRemovedRoots());
			assert.deepEqual(actual, baseline);
		}
	}
}

/**
 * This does NOT check that the trees have the same edits, same edit manager state or anything like that.
 * This ONLY checks if the content of the forest of the main branch of the trees match.
 */
export function validateTreeConsistency(treeA: ITreePrivate, treeB: ITreePrivate): void {
	// TODO: validate other aspects of these trees are consistent, for example their collaboration window information.
	validateSnapshotConsistency(
		treeA.contentSnapshot(),
		treeB.contentSnapshot(),
		`id: ${treeA.id} vs id: ${treeB.id}`,
	);
}

export function validateFuzzTreeConsistency(
	treeA: Client<IChannelFactory<ISharedTree>>,
	treeB: Client<IChannelFactory<ISharedTree>>,
): void {
	validateSnapshotConsistency(
		treeA.channel.contentSnapshot(),
		treeB.channel.contentSnapshot(),
		`id: ${treeA.channel.id} vs id: ${treeB.channel.id}`,
	);
}

export function validateTreeContent(tree: ITreeCheckout, content: TreeSimpleContent): void {
	const contentReference = jsonableTreeFromFieldCursor(
		fieldCursorFromInsertable<UnsafeUnknownSchema>(content.schema, content.initialTree),
	);
	assert.deepEqual(toJsonableTree(tree), contentReference);
	expectSchemaEqual(tree.storedSchema, toInitialSchema(content.schema));
}

export function expectSchemaEqual(
	a: TreeStoredSchema,
	b: TreeStoredSchema,
	idDifferentiator: string | undefined = undefined,
): void {
	assert.deepEqual(
		schemaCodec.encode(a),
		schemaCodec.encode(b),
		`Inconsistent schema: ${idDifferentiator}`,
	);
}

/**
 * Compares the visible content, stored schema, and retained detached content of two checkouts.
 */
export function validateViewConsistency(
	treeA: ITreeCheckout,
	treeB: ITreeCheckout,
	idDifferentiator: string | undefined = undefined,
): void {
	validateSnapshotConsistency(
		{
			tree: toJsonableTree(treeA),
			schema: treeA.storedSchema,
			removed: treeA.getRemovedRoots(),
		},
		{
			tree: toJsonableTree(treeB),
			schema: treeB.storedSchema,
			removed: treeB.getRemovedRoots(),
		},
		idDifferentiator,
	);
}

export function assertStructuralEquality<T>(
	actual: T,
	expected: T,
	options: {
		readonly message?: string;
		readonly transform?: ObjectTransform;
	} = {},
): void {
	const diff = merge(actual, expected, options.transform);
	assert(!hasConflict(diff), options.message ?? "Objects are not structurally equal");
}

export function validateSnapshotConsistency(
	treeA: SharedTreeContentSnapshot,
	treeB: SharedTreeContentSnapshot,
	idDifferentiator: string | undefined = undefined,
): void {
	assertStructuralEquality(
		prepareTreeForCompare(treeA.tree),
		prepareTreeForCompare(treeB.tree),
		{ message: `Inconsistent document tree json representation: ${idDifferentiator}` },
	);

	// Removed trees are garbage collected so we only enforce that whenever two
	// clients both have data for the same removed tree (as identified by the first two tuple entries), then they
	// should be consistent about the content being stored (the third tuple entry).
	const mapA = nestedMapFromFlatList(
		treeA.removed.map(([key, num, children]) => [
			key,
			num,
			prepareTreeForCompare([children])[0],
		]),
	);
	const mapB = nestedMapFromFlatList(
		treeB.removed.map(([key, num, children]) => [
			key,
			num,
			prepareTreeForCompare([children])[0],
		]),
	);
	forEachInNestedMap(mapA, (content, major, minor) => {
		const mapBContent = tryGetFromNestedMap(mapB, major, minor);
		if (mapBContent !== undefined) {
			assertStructuralEquality(content, mapBContent, {
				message: `Inconsistent removed trees json representation: ${idDifferentiator}`,
			});
		}
	});
	expectSchemaEqual(treeA.schema, treeB.schema, idDifferentiator);
}

/**
 * Make a copy of a {@link JsonableTree} array adjusted for compatibility with `assert.deepEqual`.
 * @remarks
 * This replaces handles replaced with `{ Handle: absolutePath }`, and normalizes optional fields to be omitted.
 */
export function prepareTreeForCompare(tree: JsonableTree[]): object[] {
	return tree.map((node): object => {
		const fields: Record<string, object> = {};
		for (const [key, children] of Object.entries(node.fields ?? {})) {
			fields[key] = prepareTreeForCompare(children);
		}
		const inputValue = node.value;
		const value = isFluidHandle(inputValue)
			? { Handle: toFluidHandleInternal(inputValue).absolutePath }
			: inputValue;

		const output: Record<string, unknown> = { ...node, value, fields };

		// Normalize optional values to be omitted for cleaner diffs:
		if (output.value === undefined) delete output.value;
		if (Reflect.ownKeys(output.fields as object).length === 0) delete output.fields;

		return output as object;
	});
}

/**
 * Options for a test checkout with initialized content.
 */
interface CheckoutWithContentOptions {
	/**
	 * The compressor used by the forest, revision codec, and checkout to create new revisions.
	 * Supply a separate compressor for tests that need their own ID session or an ID space shard.
	 * @defaultValue {@link testIdCompressor}.
	 */
	idCompressor?: IIdCompressor;
	/** Events supplied to the checkout's branch. */
	events?: Listenable<CheckoutEvents> &
		IEmitter<CheckoutEvents> &
		HasListeners<CheckoutEvents>;
	/**
	 * The forest implementation to use.
	 * @defaultValue The default configured by {@link defaultSharedTreeOptions}.
	 */
	forestType?: ForestType;
	/**
	 * The policy for incremental encoding.
	 * @defaultValue {@link defaultIncrementalEncodingPolicy}.
	 */
	shouldEncodeIncrementally?: IncrementalEncodingPolicy;
	/** Options for encoding and decoding tree changes. */
	codecOptions?: Partial<CodecWriteOptions>;
}

/**
 * Creates a test checkout with the given stored schema and initial tree content.
 *
 * @param content - The stored schema and initial tree content.
 * @param args - Options for the checkout.
 * @returns A checkout initialized with `content`.
 */
export function checkoutWithContent(
	content: TreeStoredContent,
	args?: CheckoutWithContentOptions,
): TreeCheckout {
	const { checkout } = createCheckoutWithContent(content, args);
	return checkout;
}

function createCheckoutWithContent(
	content: TreeStoredContent,
	args?: CheckoutWithContentOptions,
): { checkout: TreeCheckout; logger: IMockLoggerExt } {
	const fieldCursor = normalizeNewFieldContent(content.initialTree);
	const schema = new TreeStoredSchemaRepository(content.schema);
	const { idCompressor = testIdCompressor, ...checkoutArgs } = args ?? {};

	const logger = createMockLoggerExt();
	const breaker = new Breakable("createCheckoutWithContent", logger);
	const forest = buildConfiguredForest(
		breaker,
		args?.forestType ?? defaultSharedTreeOptions.forest,
		schema,
		idCompressor,
		args?.shouldEncodeIncrementally ?? defaultIncrementalEncodingPolicy,
	);
	initializeForest(forest, fieldCursor);

	const checkout = createTreeCheckout(
		idCompressor,
		idCompressor === testIdCompressor
			? mintRevisionTag
			: () => idCompressor.generateCompressedId(),
		idCompressor === testIdCompressor
			? testRevisionTagCodec
			: new RevisionTagCodec(idCompressor),
		{
			...checkoutArgs,
			forest,
			schema,
		},
	);
	return { checkout, logger };
}

export function flexTreeViewWithContent(
	content: TreeSimpleContent,
	args?: {
		events?: Listenable<CheckoutEvents> &
			IEmitter<CheckoutEvents> &
			HasListeners<CheckoutEvents>;
		nodeKeyManager?: NodeIdentifierManager;
	},
): Context {
	const view = checkoutWithContent(
		{
			initialTree: fieldCursorFromInsertable<UnsafeUnknownSchema>(
				content.schema,
				content.initialTree,
			),
			schema: toInitialSchema(content.schema),
		},
		args,
	);
	return new Context(
		defaultSchemaPolicy,
		view,
		args?.nodeKeyManager ?? new MockNodeIdentifierManager(),
	);
}

/**
 * Builds a reference forest.
 */
export function buildTestForest(options: {
	schema?: TreeStoredSchemaRepository;
	additionalAsserts: boolean;
	roots?: MapTree;
	breaker?: Breakable;
}): IEditableForest {
	return new ObjectForest(
		options.breaker ?? new Breakable("buildTestForest"),
		options.schema,
		undefined,
		options.additionalAsserts,
		options.roots,
	);
}

export function forestWithContent(content: TreeStoredContent): IEditableForest {
	const fieldCursor = normalizeNewFieldContent(content.initialTree);
	const roots: MapTree = mapTreeWithField(mapTreeFieldFromCursor(fieldCursor));
	const forest = buildTestForest({
		additionalAsserts: true,
		schema: new TreeStoredSchemaRepository(content.schema),
		roots,
	});

	return forest;
}

const sf = new SchemaFactory("com.fluidframework.json");

export const NumberArray = sf.array("array", sf.number);
export const StringArray = sf.array("array", sf.string);
export const StringAndNumberArray = sf.array("array", [sf.string, sf.number]);
export const StringAndBoolArray = sf.array("array", [sf.string, sf.boolean]);

export const IdentifierSchema = sf.object("identifier-object", {
	identifier: sf.identifier,
});

/**
 * Creates a tree using the Json domain.
 *
 * @param json - The JSON-compatible object to initialize the tree with.
 * @param optionalRoot - If `true`, the root field is optional; otherwise, it is required. Defaults to `false`.
 */
export function makeTreeFromJson(
	json: JsonCompatible,
	optionalRoot = false,
	minVersionForCollab: OldestSupportedClientVersion = FluidClientVersion.v2_0,
): ITreeCheckout {
	return checkoutWithContent(
		{
			schema: toInitialSchema(
				optionalRoot ? SchemaFactory.optional(JsonAsTree.Tree) : JsonAsTree.Tree,
			),
			initialTree: singleJsonCursor(json),
		},
		{ codecOptions: { minVersionForCollab } },
	);
}

export function toJsonableTree(tree: ITreeCheckout): JsonableTree[] {
	return jsonableTreeFromForest(tree.forest);
}

/**
 * Assumes `tree` is in the json domain and returns its content as a json compatible object.
 */
export function jsonTreeFromCheckout(tree: ITreeCheckout): JsonCompatible[] {
	return jsonTreeFromForest(tree.forest);
}

export function jsonTreeFromForest(forest: IForestSubscription): JsonCompatible[] {
	const readCursor = forest.allocateCursor();
	moveToDetachedField(forest, readCursor);
	const copy = mapCursorField(readCursor, cursorToJsonObject);
	readCursor.free();
	return copy;
}

export function expectJsonTree(
	actual: ITreeCheckout | ITreeCheckout[],
	expected: JsonCompatible[],
	expectRemovedRootsAreSynchronized = true,
): void {
	const trees = Array.isArray(actual) ? actual : [actual];
	for (const tree of trees) {
		const roots = jsonTreeFromCheckout(tree);
		assert.deepEqual(roots, expected);
	}
	if (expectRemovedRootsAreSynchronized) {
		checkRemovedRootsAreSynchronized(trees);
	}
}

export function expectEqualMapTreeViews(
	actual: MinimalMapTreeNodeView,
	expected: MinimalMapTreeNodeView,
): void {
	expectEqualCursors(cursorForMapTreeNode(actual), cursorForMapTreeNode(expected));
}

export function expectEqualCursors(
	actual: ITreeCursorSynchronous | undefined,
	expected: ITreeCursorSynchronous,
): void {
	assert(actual !== undefined);
	const actualJson = jsonableTreeFromCursor(actual);
	const expectedJson = jsonableTreeFromCursor(expected);
	assert.deepEqual(actualJson, expectedJson);
}

export function expectNoRemovedRoots(tree: ITreeCheckout): void {
	assert(tree.getRemovedRoots().length === 0);
}

export function expectEqualPaths(
	path: UpPath | undefined,
	expectedPath: UpPath | undefined,
): void {
	if (!compareUpPaths(path, expectedPath)) {
		// This is slower than above compare, so only do it in the error case.
		// Make a nice error message:
		assert.deepEqual(clonePath(path), clonePath(expectedPath));
		assert.fail("unequal paths, but clones compared equal");
	}
}

export function expectEqualFieldPaths(path: FieldUpPath, expectedPath: FieldUpPath): void {
	expectEqualPaths(path.parent, expectedPath.parent);
	assert.equal(path.field, expectedPath.field);
}

export const mockIntoDelta = (delta: DeltaRoot): DeltaRoot => delta;

export interface EncodingTestData<TDecoded, TEncoded, TContext = void> {
	/**
	 * Contains test cases which should round-trip successfully through all persisted formats.
	 */
	successes: TContext extends void
		? [name: string, data: TDecoded][]
		: [name: string, data: TDecoded, context: TContext][];
	/**
	 * Names of round-trip cases to skip without removing them from the suite.
	 */
	skippedNames?: readonly string[];
	/**
	 * Contains malformed encoded data which a particular version's codec should fail to decode.
	 */
	failures?: {
		[version: string]: TContext extends void
			? [name: string, data: TEncoded][]
			: [name: string, data: TEncoded, context: TContext][];
	};
}

const assertDeepEqual = (a: unknown, b: unknown): void => assert.deepEqual(a, b);

const testedVersionsByFamily = new WeakMap<
	ICodecFamily<unknown, unknown>,
	Set<FormatVersion>
>();
const testedFamilies = new WeakSet<ICodecFamily<unknown, unknown>>();
/**
 * Tracks tested versions and registers an after hook to validate that all supported
 * versions in the codec family have corresponding tests.
 */
function registerValidationHook<TDecoded, TEncodeContext, TDecodeContext>(
	family: ICodecFamily<TDecoded, TEncodeContext, TDecodeContext>,
	versions: readonly FormatVersion[],
): void {
	let tested = testedVersionsByFamily.get(family);
	if (tested === undefined) {
		tested = new Set<FormatVersion>();
		testedVersionsByFamily.set(family, tested);
	}
	for (const version of versions) {
		tested.add(version);
	}
	if (!testedFamilies.has(family)) {
		testedFamilies.add(family);
		after("validate all versions tested", () => {
			const supportedVersions = [...family.getSupportedFormats()];
			const missingVersions = supportedVersions.filter((version) => !tested.has(version));
			if (missingVersions.length > 0) {
				throw new Error(`Missing codec versions in test: ${missingVersions.join(", ")}`);
			}
		});
	}
}

/**
 * Constructs a basic suite of round-trip tests for supported versions of a codec family.
 * This helper should generally be wrapped in a `describe` block.
 *
 * Encoded data for JSON codecs within `family` will be validated using `FormatValidatorBasic`.
 *
 * @remarks
 * This function tests actively supported codec versions. For discontinued versions,
 * use `makeDiscontinuedEncodingTestSuite` separately. Both functions register validation
 * hooks that ensure all supported versions from `family.getSupportedFormats()` are tested.
 *
 * @privateRemarks It is generally not valid to compare the decoded formats with assert.deepEqual,
 * but since these round trip tests start with the decoded format (not the encoded format),
 * they require assert.deepEqual to be a valid comparison.
 * This can be problematic for some cases (for example edits containing cursors).
 *
 * TODO:
 * - Consider extending this to allow testing in a way where encoded formats (which can safely use deepEqual) are compared.
 * - Consider adding a custom comparison function for non-encoded data.
 * - Consider adding a way to test that specific values have specific encodings.
 * Maybe generalize test cases to each have an optional encoded and optional decoded form (require at least one), for example via:
 * `{name: string, encoded?: JsonCompatibleReadOnly, decoded?: TDecoded}`.
 */
export function makeEncodingTestSuite<
	TDecoded,
	TEncoded,
	TEncodeContext,
	TDecodeContext = TEncodeContext,
>(
	family: ICodecFamily<TDecoded, TEncodeContext, TDecodeContext>,
	encodingTestData: EncodingTestData<TDecoded, TEncoded, TEncodeContext & TDecodeContext>,
	assertEquivalent: (a: TDecoded, b: TDecoded) => void = assertDeepEqual,
	supportedVersions?: FormatVersion[],
): void {
	// Type cast away the conditional type: if the context is void, indexing off the end of this will get undefined which works, making this safe.
	const successes = encodingTestData.successes as [
		name: string,
		data: TDecoded,
		context: TEncodeContext & TDecodeContext,
	][];
	const supportedVersionsToTest = supportedVersions ?? [...family.getSupportedFormats()];
	registerValidationHook(family, supportedVersionsToTest);

	for (const version of supportedVersionsToTest) {
		describe(`version ${version}`, () => {
			const codec = family.resolve(version);
			// A common pattern to avoid validating the same portion of encoded data multiple times
			// is for a codec to either validate its data is in schema itself and not return `encodedSchema`,
			// or for it to not validate its own data but return an `encodedSchema` and let the caller use that.
			// This block makes sure we still validate the encoded data schema for codecs following the latter
			// pattern.
			const jsonCodec =
				codec.encodedSchema === undefined
					? codec
					: withSchemaValidation(codec.encodedSchema, codec, FormatValidatorBasic);
			describe("can json roundtrip", () => {
				for (const includeStringification of [false, true]) {
					describe(
						includeStringification ? "with stringification" : "without stringification",
						() => {
							for (const [name, data, context] of successes) {
								const itFn =
									encodingTestData.skippedNames?.includes(name) === true ? it.skip : it;
								itFn(name, () => {
									let encoded = jsonCodec.encode(data, context);
									if (includeStringification) {
										encoded = JSON.parse(JSON.stringify(encoded));
									}
									const decoded = jsonCodec.decode(encoded, context);
									assertEquivalent(decoded, data);
								});
							}
						},
					);
				}
			});

			const failureCases = encodingTestData.failures?.[version ?? "undefined"] ?? [];
			if (failureCases.length > 0) {
				describe("rejects malformed data", () => {
					for (const [name, encodedData, context] of failureCases) {
						it(name, () => {
							assert(context !== undefined);
							assert.throws(() => jsonCodec.decode(encodedData as JsonCompatible, context));
						});
					}
				});
			}
		});
	}
}

/**
 * Creates test suites for discontinued codec versions that verify they properly reject encode/decode operations.
 *
 * @param family - The codec family containing the discontinued versions
 * @param discontinuedVersions - Array of format versions that are no longer supported
 *
 * Use this alongside `makeEncodingTestSuite` for codec families that have deprecated older versions.
 * This ensures discontinued versions are tracked in validation but don't require full round-trip tests.
 */
export function makeDiscontinuedEncodingTestSuite(
	family: ICodecFamily<unknown, unknown>,
	discontinuedVersions: FormatVersion[],
): void {
	registerValidationHook(family, discontinuedVersions);

	for (const version of discontinuedVersions) {
		describe(`${version} (discontinued)`, () => {
			const codec = family.resolve(version);
			const jsonCodec =
				codec.encodedSchema === undefined
					? codec
					: withSchemaValidation(codec.encodedSchema, codec, FormatValidatorBasic);
			it("throws when encoding", () => {
				assert.throws(
					() => jsonCodec.encode({}, {}),
					validateUsageError(/Cannot encode data to format/),
				);
			});
			it("throws when decoding", () => {
				assert.throws(
					() => jsonCodec.decode({ version }, {}),
					validateUsageError(/Cannot decode data in format/),
				);
			});
		});
	}
}

/**
 * Creates a change receiver function for passing to an `EditBuilder` which records the changes
 * applied via that editor and allows them to be queried via a function.
 * @param _changeFamily - this optional change family allows for type inference of `TChange` for
 * convenience, but is otherwise unused.
 * @returns a change receiver function and a function that will return all changes received
 */
export function testChangeReceiver<TChange, TChangeProcessingContext>(
	_changeFamily?: ChangeFamily<ChangeFamilyEditor, TChange, TChangeProcessingContext>,
): [
	changeReceiver: Parameters<
		ChangeFamily<ChangeFamilyEditor, TChange, TChangeProcessingContext>["buildEditor"]
	>[1],
	getChanges: () => readonly TChange[],
] {
	const changes: TChange[] = [];
	const changeReceiver = (taggedChange: TaggedChange<TChange>): number =>
		changes.push(taggedChange.change);
	return [changeReceiver, () => [...changes]];
}

export function defaultRevisionMetadataFromChanges(
	changes: readonly TaggedChange<unknown>[],
): RevisionMetadataSource {
	return revisionMetadataSourceFromInfo(defaultRevInfosFromChanges(changes));
}

export function defaultRevInfosFromChanges(
	changes: readonly TaggedChange<unknown>[],
): RevisionInfo[] {
	const revInfos: RevisionInfo[] = [];
	const revisions = new Set<RevisionTag>();
	const rolledBackRevisions: RevisionTag[] = [];
	for (const change of changes) {
		// TODO: ADO#7366 assert to check if either all the changes have revision,
		// or that all of the changes have undefined revision.
		if (change.revision !== undefined) {
			revInfos.push({
				revision: change.revision,
				rollbackOf: change.rollbackOf,
			});

			revisions.add(change.revision);
			if (change.rollbackOf !== undefined) {
				rolledBackRevisions.push(change.rollbackOf);
			}
		}
	}

	rolledBackRevisions.reverse();
	for (const revision of rolledBackRevisions) {
		if (!revisions.has(revision)) {
			revInfos.push({ revision });
		}
	}

	return revInfos;
}

export interface DeltaParams {
	detachedFieldIndex?: DetachedFieldIndex;
	revision?: RevisionTag;
	global?: readonly DeltaDetachedNodeChanges[];
	rename?: readonly DeltaDetachedNodeRename[];
	build?: readonly DeltaDetachedNodeBuild[];
	destroy?: readonly DeltaDetachedNodeDestruction[];
}

export function applyTestDelta(
	delta: DeltaFieldMap,
	deltaProcessor: { acquireVisitor: () => DeltaVisitor },
	params?: DeltaParams,
): void {
	const { detachedFieldIndex, revision, global, rename, build, destroy } = params ?? {};
	const rootDelta = rootFromDeltaFieldMap(delta, global, rename, build, destroy);
	applyDelta(
		rootDelta,
		revision,
		deltaProcessor,
		detachedFieldIndex ?? makeDetachedFieldIndex(),
	);
}

export function rootFromDeltaFieldMap(
	delta: DeltaFieldMap,
	global?: readonly DeltaDetachedNodeChanges[],
	rename?: readonly DeltaDetachedNodeRename[],
	build?: readonly DeltaDetachedNodeBuild[],
	destroy?: readonly DeltaDetachedNodeDestruction[],
): Mutable<DeltaRoot> {
	const rootDelta: Mutable<DeltaRoot> = { fields: delta };
	if (global !== undefined) {
		rootDelta.global = global;
	}
	if (rename !== undefined) {
		rootDelta.rename = rename;
	}
	if (build !== undefined) {
		rootDelta.build = build;
	}
	if (destroy !== undefined) {
		rootDelta.destroy = destroy;
	}
	return rootDelta;
}

export function createTestUndoRedoStacks(
	events: Listenable<TreeBranchEvents | CheckoutEvents>,
): {
	undoStack: RevertibleAlpha[];
	redoStack: RevertibleAlpha[];
	unsubscribe: () => void;
} {
	const undoStack: RevertibleAlpha[] = [];
	const redoStack: RevertibleAlpha[] = [];

	function onDispose(disposed: RevertibleAlpha): void {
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

	function onNewCommit(commit: CommitMetadata, getRevertible?: RevertibleAlphaFactory): void {
		if (getRevertible !== undefined) {
			const revertible = getRevertible(onDispose);
			if (commit.kind === CommitKind.Undo) {
				redoStack.push(revertible);
			} else {
				undoStack.push(revertible);
			}
		}
	}

	const unsubscribeFromChangedEvent = events.on("changed", onNewCommit);
	const unsubscribe = (): void => {
		unsubscribeFromChangedEvent();
		for (const revertible of undoStack) {
			if (revertible.status !== RevertibleStatus.Disposed) {
				revertible.dispose();
			}
		}
		for (const revertible of redoStack) {
			if (revertible.status !== RevertibleStatus.Disposed) {
				revertible.dispose();
			}
		}
	};
	return { undoStack, redoStack, unsubscribe };
}

export function assertIsSessionId(sessionId: string): SessionId {
	assertIsStableId(sessionId);
	return sessionId as SessionId;
}

export const testIdCompressor = createAlwaysFinalizedIdCompressor(
	assertIsSessionId("00000000-0000-4000-b000-000000000000"),
);
export function mintRevisionTag(): RevisionTag {
	return testIdCompressor.generateCompressedId();
}

export const testRevisionTagCodec = new RevisionTagCodec(testIdCompressor);

/**
 * Constructs a matched encode/decode context pair for {@link FieldBatchCodec}
 * tests. When `isSummary` is true the decode side is built with
 * {@link FieldBatchDecodingContext.forSummary} (heal-aware, originatorless);
 * otherwise it uses {@link FieldBatchDecodingContext.forOp}.
 */
export function makeTestFieldBatchContexts(opts: {
	readonly encodeType: TreeCompressionStrategy;
	readonly isSummary?: boolean;
	readonly idCompressor?: IIdCompressor;
	readonly originatorId?: SessionId;
	readonly schema?: SchemaAndPolicy;
	readonly healUnresolvableIdentifiersOnDecode?: boolean;
	readonly sharedObjectId?: string;
	readonly incrementalEncoder?: IncrementalEncoder;
	readonly incrementalDecoder?: IncrementalDecoder;
}): {
	readonly encode: FieldBatchEncodingContext;
	readonly decode: FieldBatchDecodingContext;
} {
	const idCompressor = opts.idCompressor ?? testIdCompressor;
	const isSummary = opts.isSummary ?? false;
	return {
		encode: {
			encodeType: opts.encodeType,
			idCompressor,
			isSummary,
			schema: opts.schema,
			incrementalEncoder: opts.incrementalEncoder,
		},
		decode: isSummary
			? (() => {
					const summary = FieldBatchDecodingContext.forSummary({
						idCompressor,
						healing:
							opts.healUnresolvableIdentifiersOnDecode === true &&
							opts.sharedObjectId !== undefined
								? { sharedObjectId: opts.sharedObjectId }
								: undefined,
					});
					return opts.incrementalDecoder === undefined
						? summary
						: summary.withIncrementalDecoder(opts.incrementalDecoder);
				})()
			: FieldBatchDecodingContext.forOp({
					idCompressor,
					originatorId: opts.originatorId ?? idCompressor.localSessionId,
				}),
	};
}

/**
 * Given the TreeViewConfiguration, returns an uninitialized view.
 *
 * This works a much like the actual package public API as possible, while avoiding the actual SharedTree object.
 * This should allow realistic (app like testing) of all the simple-tree APIs.
 *
 * Typically, users will want to initialize the returned view with some content (thereby setting its schema) using `TreeView.initialize`.
 *
 * Like `SchematizingSimpleTreeView` but using internal types and uses {@link createSnapshotCompressor}.
 */
export function getView<const TSchema extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TSchema>,
	options: ForestOptions &
		Partial<CodecWriteOptions> & {
			idCompressor?: IIdCompressor | undefined;
		} = {},
): SchematizingSimpleTreeView<TSchema> {
	// Default to v2_80 to support noChange constraints in table operations
	const minVersionForCollab = options.minVersionForCollab ?? FluidClientVersion.v2_80;
	const view = createIndependentTreeViewAlpha(config, {
		...options,
		idCompressor: options.idCompressor ?? createSnapshotCompressor(),
		minVersionForCollab,
	});
	assert(view instanceof SchematizingSimpleTreeView);
	return view;
}

/**
 * Session ids used for the created trees' IdCompressors must be deterministic.
 * TestTreeProviderLite does this by default.
 * Test trees which manually create their data store runtime must set up their trees'
 * session ids explicitly.
 */
export const snapshotSessionId = assertIsSessionId("beefbeef-beef-4000-8000-000000000001");

export function createSnapshotCompressor(seed?: number): IIdCompressor & IIdCompressorCore {
	return createAlwaysFinalizedIdCompressor(snapshotSessionId, undefined, seed);
}

/**
 * Views the supplied checkout with the given schema.
 */
export function viewCheckout<const TSchema extends ImplicitFieldSchema>(
	checkout: CheckoutBase,
	config: TreeViewConfiguration<TSchema>,
): SchematizingSimpleTreeView<TSchema> {
	return new SchematizingSimpleTreeView<TSchema>(
		checkout,
		config,
		new MockNodeIdentifierManager(),
	);
}

/**
 * A mock implementation of `ITreeCheckout` that provides read access to the forest, and nothing else.
 */
export class MockTreeCheckout implements ITreeCheckout {
	public readonly breaker: Breakable = new Breakable("MockTreeCheckout");
	public constructor(
		public readonly forest: IForestSubscription,
		private readonly options?: {
			schema?: TreeStoredSchemaSubscription;
			editor?: ISharedTreeEditor;
		},
	) {}

	public rewindTo(): void {
		throw new Error("'rewindTo' not implemented.");
	}

	public revertTo(): void {
		throw new Error("'revertTo' not implemented.");
	}

	public viewWith<TRoot extends ImplicitFieldSchema>(
		config: TreeViewConfiguration<TRoot>,
	): TreeView<TRoot> {
		throw new Error("'viewWith' not implemented in MockTreeCheckout.");
	}

	public get storedSchema(): TreeStoredSchemaSubscription {
		if (this.options?.schema === undefined) {
			throw new Error("No schema provided to MockTreeCheckout.");
		}
		return this.options.schema;
	}
	public get editor(): ISharedTreeEditor {
		if (this.options?.editor === undefined) {
			throw new Error("No editor provided to MockTreeCheckout.");
		}
		return this.options.editor;
	}
	public get transaction(): TreeTransactor {
		throw new Error("'transaction' property not implemented in MockTreeCheckout.");
	}
	public get events(): Listenable<CheckoutEvents> {
		throw new Error("'events' property not implemented in MockTreeCheckout.");
	}
	public get rootEvents(): Listenable<AnchorSetRootEvents> {
		throw new Error("'rootEvents' property not implemented in MockTreeCheckout.");
	}

	public disposed = false;
	public fork(): ITreeCheckout {
		throw new Error("Method 'branch' not implemented in MockTreeCheckout.");
	}
	public isBranch(): this is UntypedTreeViewAlpha {
		throw new Error("Method 'isBranch' not implemented in MockTreeCheckout.");
	}
	public isView(): this is UntypedTreeViewAlpha {
		throw new Error("Method 'isView' not implemented in MockTreeCheckout.");
	}
	public hasRootSchema<TSchema extends ImplicitFieldSchema>(): this is TreeViewAlpha<TSchema> {
		throw new Error("Method 'hasRootSchema' not implemented in MockTreeCheckout.");
	}
	public get unknownFieldSchemas(): never {
		throw new Error("Property 'unknownFieldSchemas' not implemented in MockTreeCheckout.");
	}
	public runTransaction(): never {
		throw new Error("Method 'runTransaction' not implemented in MockTreeCheckout.");
	}
	public runTransactionAsync(): never {
		throw new Error("Method 'runTransactionAsync' not implemented in MockTreeCheckout.");
	}
	public applyChange(): void {
		throw new Error("Method 'applyChange' not implemented in MockTreeCheckout.");
	}
	public merge(view: unknown, disposeView?: unknown): void {
		throw new Error("Method 'merge' not implemented in MockTreeCheckout.");
	}
	public rebaseOnto(branch: unknown): void {
		throw new Error("Method 'rebaseOnto' not implemented in MockTreeCheckout.");
	}
	public computeNetChangeIfRebasedOnto(branch: unknown): never {
		throw new Error("Method 'getRebaseChanges' not implemented in MockTreeCheckout.");
	}
	public isMissingEditsFrom(branch: unknown): never {
		throw new Error("Method 'isMissingEditsFrom' not implemented in MockTreeCheckout.");
	}
	public get branchHistory(): TreeBranchHistory {
		throw new Error("'history' property not implemented in MockTreeCheckout.");
	}
	public get locations(): never {
		throw new Error("'locations' property not implemented in MockTreeCheckout.");
	}
	public dispose(): void {
		throw new Error("Method 'dispose' not implemented in MockTreeCheckout.");
	}
	public updateSchema(newSchema: TreeStoredSchema): void {
		throw new Error("Method 'updateSchema' not implemented in MockTreeCheckout.");
	}
	public getRemovedRoots(): [string | number | undefined, number, JsonableTree][] {
		throw new Error("Method 'getRemovedRoots' not implemented in MockTreeCheckout.");
	}
	public locate(anchor: Anchor): AnchorNode | undefined {
		throw new Error("Method 'locate' not implemented in MockTreeCheckout.");
	}
}

function normalizeNewFieldContent(
	content: readonly ITreeCursorSynchronous[] | ITreeCursorSynchronous | undefined,
): ITreeCursorSynchronous {
	if (content === undefined) {
		return cursorForMapTreeField([]);
	}

	if (isReadonlyArray(content)) {
		return cursorForMapTreeField(content.map((c) => mapTreeFromCursor(c)));
	}

	if (content.mode === CursorLocationType.Fields) {
		return content;
	}

	return cursorForMapTreeField([mapTreeFromCursor(content)]);
}

/**
 * Convenience helper for performing a "move" edit where the source and destination field are the same.
 */
export function moveWithin(
	editor: IDefaultEditBuilder,
	field: NormalizedFieldUpPath,
	sourceIndex: number,
	count: number,
	destIndex: number,
): void {
	editor.move(field, sourceIndex, count, field, destIndex);
}

/**
 * Returns the byte size of `JSON.stringify(summary)` encoded as UTF-8.
 *
 * @remarks
 * Counts the whole JSON output, including keys and escaped text.
 * Binary blobs are measured as JSON too; handles are not followed.
 * This is not a measure of heap memory or actual service storage.
 */
export function serializedSummarySize(summary: ISummaryTree): number {
	return IsoBuffer.from(JSON.stringify(summary)).byteLength;
}

/**
 * Invoke inside a describe block for benchmarks to add hooks that configure things for maximum performance in performance testing mode,
 * and enable debug asserts otherwise.
 */
export function configureBenchmarkHooks(): void {
	emulateProductionBuildHooks(currentBenchmarkMode === BenchmarkMode.Performance);
}

function emulateProductionBuildHooks(enable = true): void {
	if (enable) {
		before(() => {
			emulateProductionBuild();
		});
		after(() => {
			emulateProductionBuild(false);
		});
	}
}

/**
 * Creates two describe blocks, one with production build emulation enabled and one without,
 * and places the test suite in both contexts.
 *
 * Use this for testing code which has debugAsserts to confirm they don't break the desired behavior.
 */
export function suitesWithAndWithoutProduction(fn: (emulateProduction: boolean) => void) {
	for (const emulateProduction of [true, false]) {
		describe(`emulateProductionBuild: ${emulateProduction}`, () => {
			emulateProductionBuildHooks(emulateProduction);
			fn(emulateProduction);
		});
	}
}

export function chunkFromJsonTrees(field: JsonCompatible[]): TreeChunk {
	const cursor = fieldJsonCursor(field);
	return chunkFieldSingle(cursor, {
		idCompressor: testIdCompressor,
		policy: defaultChunkPolicy,
	});
}

export function chunkFromJsonableTrees(field: JsonableTree[]): TreeChunk {
	const cursor = cursorForJsonableTreeField(field);
	return chunkFieldSingle(cursor, {
		idCompressor: testIdCompressor,
		policy: defaultChunkPolicy,
	});
}

export function chunkToMapTreeField(chunk: TreeChunk): ExclusiveMapTree[] {
	return mapTreeFieldFromCursor(chunk.cursor());
}

export function nodeCursorsFromChunk(trees: TreeChunk): ITreeCursorSynchronous[] {
	return mapCursorField(trees.cursor(), (c) => c.fork());
}

/**
 * Construct field cursor from content that is compatible with the field defined by the provided `schema`.
 * @param schema - The schema for what to construct.
 * @param data - The data used to construct the field content.
 * @remarks
 * When providing a {@link TreeNodeSchemaClass},
 * this is the same as invoking its constructor except that an unhydrated node can also be provided and the returned value is a cursor.
 * When `undefined` is provided (for an optional field), `undefined` is returned.
 */
export function fieldCursorFromInsertable<
	TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema,
>(
	schema: UnsafeUnknownSchema extends TSchema
		? ImplicitFieldSchema
		: TSchema & ImplicitFieldSchema,
	data: InsertableField<TSchema>,
): ITreeCursorSynchronous {
	const mapTree = unhydratedFlexTreeFromInsertable(
		data as InsertableField<UnsafeUnknownSchema>,
		schema,
	);
	return cursorForMapTreeField(mapTree === undefined ? [] : [mapTree]);
}

/**
 * Helper for building {@link TreeFieldStoredSchema}.
 */
export function fieldSchema(
	kind: { identifier: FieldKindIdentifier },
	types: Iterable<TreeNodeSchemaIdentifier>,
): TreeFieldStoredSchema {
	return {
		kind: kind.identifier,
		types: new Set(types),
		persistedMetadata: undefined,
	};
}

export class TestSchemaRepository extends TreeStoredSchemaRepository {
	public constructor(
		public readonly policy: FullSchemaPolicy,
		data?: TreeStoredSchema,
	) {
		super(data);
	}

	/**
	 * Updates the specified schema iff all possible in schema data would remain in schema after the change.
	 * @returns true iff update was performed.
	 */
	public tryUpdateRootFieldSchema(schema: TreeFieldStoredSchema): boolean {
		if (allowsFieldSuperset(this.policy, this, this.rootFieldSchema, schema)) {
			this.rootFieldSchemaData = schema;
			this._events.emit("afterSchemaChange", this);
			return true;
		}
		return false;
	}
	/**
	 * Updates the specified schema iff all possible in schema data would remain in schema after the change.
	 * @returns true iff update was performed.
	 */
	public tryUpdateTreeSchema(schema: SimpleNodeSchema & TreeNodeSchema): boolean {
		const name: TreeNodeSchemaIdentifier = brand(schema.identifier);
		const storedSchema =
			toStoredSchema(schema, StagedSchemaUpgradePolicy.restrictive).nodeSchema.get(name) ??
			assert.fail();
		const original = this.nodeSchema.get(name);
		if (allowsTreeSuperset(this.policy, this, original, storedSchema)) {
			this.nodeSchemaData.set(name, storedSchema);
			this._events.emit("afterSchemaChange", this);
			return true;
		}
		return false;
	}
}

/**
 * Content that can populate a `SharedTree`.
 * @remarks
 * Consider using TreeStoredContentStrict instead which has more specific typing.
 */
interface TreeStoredContent {
	readonly schema: TreeStoredSchema;

	/**
	 * Default tree content to initialize the tree with iff the tree is uninitialized
	 * (meaning it does not even have any schema set at all).
	 *
	 * Can be a single field cursor, array of nodes cursors, or undefined, or a single node cursor (in which case the root is assumed to have a single child).
	 *
	 * This cannot encode the dummy "above root" node and thus can not specify additional detached fields.
	 */
	readonly initialTree: readonly ITreeCursorSynchronous[] | ITreeCursorSynchronous | undefined;
}

/**
 * Content that can populate a `SharedTree`.
 */
export interface TreeStoredContentStrict {
	/**
	 * The stored schema.
	 */
	readonly schema: TreeStoredSchema;

	/**
	 * Field cursor with the initial tree content for the {@link rootField}.
	 */
	readonly initialTree: ITreeCursorSynchronous;
}

export function treeChunkFromCursor(fieldCursor: ITreeCursorSynchronous): TreeChunk {
	return chunkFieldSingle(fieldCursor, {
		policy: defaultChunkPolicy,
		idCompressor: testIdCompressor,
	});
}

/**
 * Create a trivial in-memory {@link SnapshotFileSystem} for testing.
 * Ignores the directory and stores files by filename in a map.
 * @remarks
 * This is useful for testing how schema compatibility changes over time (using {@link testSchemaCompatibilitySnapshots} when making specific schema changes.
 */
export function inMemorySnapshotFileSystem(): [SnapshotFileSystem, Map<string, string>] {
	const snapshots = new Map<string, string>();

	const fileSystem: SnapshotFileSystem = {
		writeFileSync(file: string, data: string, options: { encoding: "utf8" }): void {
			snapshots.set(file, data);
		},
		readFileSync(file: string, encoding: "utf8"): string {
			return snapshots.get(file) ?? assert.fail(`File not found: ${file}`);
		},
		mkdirSync(dir: string, options: { recursive: true }): void {},
		readdirSync(dir: string): readonly string[] {
			return [...snapshots.keys()];
		},
		join(parentPath: string, childPath: string): string {
			return childPath;
		},
	};
	return [fileSystem, snapshots];
}
