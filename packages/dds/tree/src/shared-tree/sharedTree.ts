/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidLoadable } from "@fluidframework/core-interfaces/internal";
import { assert, fail } from "@fluidframework/core-utils/internal";
import type { IChannelStorageService } from "@fluidframework/datastore-definitions/internal";
import type { ISummaryTree } from "@fluidframework/driver-definitions";
import type { IIdCompressor, StableId } from "@fluidframework/id-compressor";
import type {
	IExperimentalIncrementalSummaryContext,
	OldestSupportedClientVersion,
} from "@fluidframework/runtime-definitions/internal";
import type {
	IChannelView,
	IFluidSerializer,
	SharedKernel,
} from "@fluidframework/shared-object-base/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";
import { lt } from "semver-ts";

import {
	type CodecTree,
	type CodecWriteOptions,
	type CodecWriteOptionsBeta,
	DependentFormatVersion,
	FluidClientVersion,
	FormatValidatorNoOp,
	type ICodecOptions,
} from "../codec/index.js";
import {
	type FieldKey,
	type GraphCommit,
	type JsonableTree,
	LeafNodeStoredSchema,
	MapNodeStoredSchema,
	ObjectNodeStoredSchema,
	RevisionTagCodec,
	type TreeFieldStoredSchema,
	type TreeNodeStoredSchema,
	type TreeStoredSchema,
	TreeStoredSchemaRepository,
	type TreeTypeSet,
	detachedFieldIndexCodecBuilder,
	buildDetachedFieldIndexSummaryCodec,
	supportsGroupedDetaches,
	makeDetachedFieldIndex,
	moveToDetachedField,
} from "../core/index.js";
import {
	DetachedFieldIndexSummarizer,
	FieldBatchDecodingContext,
	FieldKinds,
	ForestSummarizer,
	SchemaSummarizer,
	TreeCompressionStrategy,
	defaultIncrementalEncodingPolicy,
	defaultSchemaPolicy,
	fieldBatchCodecBuilder,
	forestCodecBuilder,
	jsonableTreeFromFieldCursor,
	makeMitigatedChangeFamily,
	type FieldBatchEncodingContext,
	type IncrementalEncodingPolicy,
} from "../feature-libraries/index.js";
import { schemaCodecBuilder } from "../feature-libraries/index.js";
import {
	type BranchId,
	type ClonableSchemaAndPolicy,
	getCodecTreeForEditManagerFormatWithChange,
	getCodecTreeForMessageFormatWithChange,
	makeMessageCodecBuilder,
	type SequencedSharedTreeMessage,
	type SharedTreeCoreOptionsInternal,
	MessageFormatVersion,
	SharedTreeCore,
	EditManagerFormatVersion,
	makeEditManagerCodecBuilder,
} from "../shared-tree-core/index.js";
import {
	type ImplicitFieldSchema,
	NodeKind,
	type ReadSchema,
	type SimpleFieldSchema,
	type SimpleTreeSchema,
	type TreeView,
	type TreeViewConfiguration,
	type UnsafeUnknownSchema,
	type VerboseTree,
	tryStoredSchemaAsArray,
	type SimpleNodeSchema,
	type TreeNodeSchema,
	generateSchemaDefinitions,
	FieldKind,
	type ITreeAlpha,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars -- This is referenced by doc comments.
	type ViewableTreeAlpha,
	type SimpleObjectFieldSchema,
	type SimpleAllowedTypeAttributes,
	type SchemaType,
} from "../simple-tree/index.js";
import {
	Breakable,
	breakingClass,
	type JsonCompatible,
	throwIfBroken,
} from "../util/index.js";

import type { SchematizingSimpleTreeView } from "./schematizingTreeView.js";
import { buildConfiguredForest, type ForestType } from "./forestType.js";
import { ForestTypeOptimized } from "./forestTypeOptimized.js";
import {
	getCodecTreeForChangeFormat,
	SharedTreeChangeFormatVersion,
} from "./sharedTreeChangeCodecs.js";
import type { SharedTreeChangeProcessingContext } from "./sharedTreeChangeFamily.js";
import { SharedTreeChangeFamily } from "./sharedTreeChangeFamily.js";
import type { SharedTreeChange } from "./sharedTreeChangeTypes.js";
import type { SharedTreeEditBuilder } from "./sharedTreeEditBuilder.js";
import { type TreeCheckout, createTreeCheckout } from "./treeCheckout.js";
import { createViewableTreeAlpha } from "./viewableTree.js";

/**
 * Copy of data from an {@link ITreePrivate} at some point in time.
 * @remarks
 * This is unrelated to Fluids concept of "snapshots".
 * @internal
 */
export interface SharedTreeContentSnapshot {
	/**
	 * The schema stored in the document.
	 *
	 * @remarks
	 * Edits to the schema can mutate the schema stored of the tree which took this snapshot (but this snapshot will remain the same)
	 * This is mainly useful for debugging cases where schematize reports an incompatible view schema.
	 */
	readonly schema: TreeStoredSchema;
	/**
	 * All {@link TreeStatus.InDocument} content.
	 */
	readonly tree: JsonableTree[];
	/**
	 * All {@link TreeStatus.Removed} content.
	 */
	readonly removed: [string | number | undefined, number, JsonableTree][];
}

/**
 * {@link ITree} extended with some non-public APIs.
 * @internal
 */
export interface ITreeInternal extends IChannelView, ITreeAlpha {}

/**
 * {@link ITreeInternal} extended with some non-exported APIs.
 * @remarks
 * This allows access to the tree content using the internal data model used at the storage and "flex" layers,
 * and should only be needed for testing and debugging this package's internals.
 * @internal
 */
export interface ITreePrivate extends ITreeInternal {
	/**
	 * Provides a copy of the current content of the tree.
	 * This can be useful for inspecting the tree when no suitable view schema is available.
	 * This is only intended for use in testing and exceptional code paths: it is not performant.
	 *
	 * This does not include everything that is included in a tree summary, since information about how to merge future edits is omitted.
	 */
	contentSnapshot(): SharedTreeContentSnapshot;

	/**
	 * Access to internals for testing.
	 */
	readonly kernel: SharedTreeKernel;
}

/** Runtime-free lifecycle exposed by a direct SharedTree kernel. @internal */
export interface DirectSharedTreeKernel {
	/** Applies canonical messages, including acknowledgments of local commits. */
	processSequencedMessages(messages: readonly SequencedSharedTreeMessage[]): void;
	/**
	 * Captures acknowledged state, optionally reusing content from a confirmed summary.
	 * @param incrementalSummaryContext - Positions and root-relative path of the current and acknowledged summaries.
	 * @param fullTree - Disables handles while retaining incremental tracking. Defaults to true without a context.
	 * @returns The summary to upload; generating it does not acknowledge publication.
	 */
	getSummary(
		incrementalSummaryContext?: IExperimentalIncrementalSummaryContext,
		fullTree?: boolean,
	): ISummaryTree;
	/** Loads a summary into a fresh kernel before creating application views. */
	loadCore(services: IChannelStorageService): Promise<void>;
	/** Re-encodes a proven-unaccepted local message after applying intervening history. */
	reSubmitCore(content: unknown, localOpMetadata: unknown): void;
}

/**
 * The application-facing tree API and runtime-free kernel lifecycle.
 * @internal
 */
export type SharedTreeKernelView = Omit<
	ITreeInternal,
	keyof (IChannelView & IFluidLoadable)
> & {
	contentSnapshot(): unknown;
	readonly kernel: DirectSharedTreeKernel;
};

/**
 * SharedTreeCore, configured with a good set of indexes and field kinds which will maintain compatibility over time.
 *
 * TODO: detail compatibility requirements.
 * @internal
 */
@breakingClass
export class SharedTreeKernel
	extends SharedTreeCore<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>
	implements SharedKernel
{
	public readonly checkout: TreeCheckout;
	public get storedSchema(): TreeStoredSchemaRepository {
		return this.checkout.storedSchema;
	}

	readonly #checkouts: Map<BranchId, TreeCheckout> = new Map();

	/**
	 * The app-facing API for SharedTree implemented by this Kernel.
	 * @remarks
	 * This is the API grafted onto the ISharedObject which apps can access.
	 * It includes both the APIs used for internal testing, and public facing APIs (both stable and unstable).
	 * Different users will have access to different subsets of this API, see {@link ITree}, {@link ITreeAlpha} and {@link ITreeInternal} which this {@link ITreePrivate} extends.
	 */
	public readonly view: SharedTreeKernelView;

	public constructor(
		breaker: Breakable,
		sharedObject: IChannelView & IFluidLoadable,
		serializer: IFluidSerializer,
		submitLocalMessage: (content: unknown, localOpMetadata?: unknown) => void,
		lastSequenceNumber: () => number | undefined,
		initialSequenceNumber: number,
		idCompressor: IIdCompressor,
		optionsParam: SharedTreeOptionsInternal,
	) {
		const retainHistory = optionsParam.retainHistory;
		if (
			retainHistory !== undefined &&
			typeof retainHistory !== "boolean" &&
			(!Number.isSafeInteger(retainHistory) || retainHistory < 0)
		) {
			throw new UsageError("retainHistory must be a boolean or a nonnegative safe integer");
		}
		const options: Required<SharedTreeOptionsInternal> = {
			...defaultSharedTreeOptions,
			...optionsParam,
			retainHistory: retainHistory ?? defaultSharedTreeOptions.retainHistory,
		};
		if (lt(options.minVersionForCollab, FluidClientVersion.v2_0)) {
			throw new UsageError("SharedTree requires minVersionForCollab of at least 2.0.0");
		}
		const schema = new TreeStoredSchemaRepository();
		const forest = buildConfiguredForest(
			breaker,
			options.forest,
			schema,
			idCompressor,
			options.shouldEncodeIncrementally,
		);
		const removedRoots = makeDetachedFieldIndex("repair");
		const schemaCodec = schemaCodecBuilder.build(options);
		const schemaSummarizer = new SchemaSummarizer(
			schema,
			{
				getCurrentSeq: lastSequenceNumber,
			},
			schemaCodec,
			options.minVersionForCollab,
		);
		const fieldBatchCodec = fieldBatchCodecBuilder.build(options);

		const encoderContext: FieldBatchEncodingContext = {
			schema: {
				schema,
				policy: defaultSchemaPolicy,
			},
			encodeType: options.treeEncodeType,
			idCompressor,
			// ForestSummarizer is the only consumer of this context, and it
			// only invokes the codec in summary encode / load paths.
			isSummary: true,
		};
		const decoderContext = FieldBatchDecodingContext.forSummary({
			idCompressor,
			healing:
				options.healUnresolvableIdentifiersOnDecode === true
					? { sharedObjectId: sharedObject.id, logger: breaker.logger }
					: undefined,
		});
		const forestSummarizer = new ForestSummarizer(
			forest,
			schemaSummarizer,
			encoderContext,
			decoderContext,
			options,
			idCompressor,
			initialSequenceNumber,
			options.shouldEncodeIncrementally,
		);
		const revisionTagCodec = new RevisionTagCodec(idCompressor);
		const detachedFieldIndexCodec = buildDetachedFieldIndexSummaryCodec({
			...options,
			revisionTagCodec,
			idCompressor,
		});
		const removedRootsSummarizer = new DetachedFieldIndexSummarizer(
			removedRoots,
			detachedFieldIndexCodec,
			options.minVersionForCollab,
		);
		const innerChangeFamily = new SharedTreeChangeFamily(
			revisionTagCodec,
			fieldBatchCodec,
			options,
			options.treeEncodeType,
			idCompressor,
		);
		const changeFamily = makeMitigatedChangeFamily(
			innerChangeFamily,
			SharedTreeChangeFamily.emptyChange,
			(error: unknown) => {
				// TODO:6344 Add telemetry for these errors.
				// Rethrowing the error has a different effect depending on the context in which the
				// ChangeFamily was invoked:
				// - If the ChangeFamily was invoked as part of incoming op processing, rethrowing the error
				// will cause the runtime to disconnect the client, log a severe error, and not reconnect.
				// This will not cause the host application to crash because it is not on the stack at that time.
				// TODO: let the host application know that the client is now disconnected.
				// - If the ChangeFamily was invoked as part of dealing with a local change, rethrowing the
				// error will cause the host application to crash. This is not ideal, but is better than
				// letting the application either send an invalid change to the server or allowing the
				// application to continue working when its local branches contain edits that cannot be
				// reflected in its views.
				// The best course of action for a host application in such a state is to restart.
				// TODO: let the host application know about this situation and provide a way to
				// programmatically reload the SharedTree container.
				throw error;
			},
		);
		super(
			breaker,
			sharedObject,
			serializer,
			submitLocalMessage,
			[schemaSummarizer, forestSummarizer, removedRootsSummarizer],
			changeFamily,
			options,
			changeFormatVersionForEditManager,
			changeFormatVersionForMessage,
			idCompressor,
			schema,
			defaultSchemaPolicy,
		);

		this.checkout = createTreeCheckout(idCompressor, this.mintRevisionTag, revisionTagCodec, {
			branch: this.getLocalBranch(),
			changeFamily,
			schema,
			forest,
			fieldBatchCodec,
			removedRoots,
			allowGroupedDetaches: () =>
				supportsGroupedDetaches(detachedFieldIndexCodec.writeVersion),
			chunkCompressionStrategy: options.treeEncodeType,
			codecOptions: options,
			getFinalizedCommit: () => this.getTrunkHead(),
		});

		this.registerSharedBranchForEditing("main", this.checkout);
		this.registerCheckout("main", this.checkout);

		this.view = {
			...createViewableTreeAlpha(this.checkout, () => this.exportSimpleSchema()),
			get storedSchemaVersion() {
				return schema.schemaVersion;
			},
			contentSnapshot: () => this.contentSnapshot(),
			viewSharedBranchWith: this.viewBranchWith.bind(this),
			createSharedBranch: this.createSharedBranch.bind(this),
			getSharedBranchName: this.getSharedBranchName.bind(this),
			getSharedBranchIds: this.getSharedBranchIds.bind(this),
			kernel: this,
		};
	}

	private registerCheckout(branchId: BranchId, checkout: TreeCheckout): void {
		if (branchId === "main") {
			checkout.setLocationRevisionSource(() => ({
				head: this.getTrunkHead(),
				isAttached: this.sharedObject.isAttached(),
			}));
		}
		this.#checkouts.set(branchId, checkout);
	}

	public exportVerbose(): VerboseTree | undefined {
		return this.checkout.exportVerbose();
	}

	public exportSimpleSchema(): SimpleTreeSchema {
		return exportSimpleSchema(this.storedSchema);
	}

	@throwIfBroken
	public contentSnapshot(): SharedTreeContentSnapshot {
		const cursor = this.checkout.forest.allocateCursor("contentSnapshot");
		try {
			moveToDetachedField(this.checkout.forest, cursor);
			return {
				schema: this.storedSchema.clone(),
				tree: jsonableTreeFromFieldCursor(cursor),
				removed: this.checkout.getRemovedRoots(),
			};
		} finally {
			cursor.free();
		}
	}

	// For the new TreeViewAlpha API
	public viewWith<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
	): SchematizingSimpleTreeView<TRoot> & TreeView<ReadSchema<TRoot>>;

	// For the old TreeView API
	public viewWith<TRoot extends ImplicitFieldSchema>(
		config: TreeViewConfiguration<TRoot>,
	): SchematizingSimpleTreeView<TRoot> & TreeView<TRoot>;

	public viewWith<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
	): SchematizingSimpleTreeView<TRoot> & TreeView<ReadSchema<TRoot>> {
		return this.checkout.viewWith(config) as SchematizingSimpleTreeView<TRoot> &
			TreeView<ReadSchema<TRoot>>;
	}

	public viewBranchWith<TRoot extends ImplicitFieldSchema>(
		branchId: string,
		config: TreeViewConfiguration<TRoot>,
	): TreeView<TRoot>;

	public viewBranchWith<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		branchId: string,
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
	): SchematizingSimpleTreeView<TRoot> & TreeView<ReadSchema<TRoot>> {
		const compressedId = this.idCompressor.tryRecompress(branchId as StableId);
		if (compressedId === undefined) {
			throw new UsageError(`No branch found with id: ${branchId}`);
		}
		return this.getCheckout(compressedId).viewWith(
			config,
		) as SchematizingSimpleTreeView<TRoot> & TreeView<ReadSchema<TRoot>>;
	}

	private getCheckout(branchId: BranchId): TreeCheckout {
		return this.#checkouts.get(branchId) ?? this.checkoutBranch(branchId);
	}

	private checkoutBranch(branchId: BranchId): TreeCheckout {
		const checkout = this.checkout.fork();
		checkout.switchBranch(this.getSharedBranch(branchId));
		this.registerSharedBranchForEditing(branchId, checkout);
		this.registerCheckout(branchId, checkout);
		return checkout;
	}

	public override async loadCore(services: IChannelStorageService): Promise<void> {
		await super.loadCore(services);
		this.checkout.load();
	}

	/** {@inheritDoc DirectSharedTreeKernel.getSummary} */
	public getSummary(
		incrementalSummaryContext?: IExperimentalIncrementalSummaryContext,
		fullTree = incrementalSummaryContext === undefined,
	): ISummaryTree {
		return this.summarizeCore(this.serializer, undefined, incrementalSummaryContext, fullTree)
			.summary;
	}

	public override didAttach(): void {
		for (const checkout of this.#checkouts.values()) {
			if (checkout.transaction.size > 0) {
				// Attaching during a transaction is not currently supported.
				// At least part of of the system is known to not handle this case correctly - commit enrichment - and there may be others.
				throw new UsageError(
					"Cannot attach while a transaction is in progress. Commit or abort the transaction before attaching.",
				);
			}
		}
		super.didAttach();
	}

	public override applyStashedOp(
		...args: Parameters<
			SharedTreeCore<
				SharedTreeEditBuilder,
				SharedTreeChange,
				SharedTreeChangeProcessingContext
			>["applyStashedOp"]
		>
	): void {
		for (const checkout of this.#checkouts.values()) {
			assert(
				checkout.transaction.size === 0,
				0x674 /* Unexpected transaction is open while applying stashed ops */,
			);
		}
		super.applyStashedOp(...args);
	}

	protected override submitCommit(
		branchId: BranchId,
		commit: GraphCommit<SharedTreeChange>,
		schemaAndPolicy: ClonableSchemaAndPolicy,
		isResubmit: boolean,
	): void {
		const checkout = this.getCheckout(branchId);
		assert(
			checkout.transaction.size === 0,
			0xaa6 /* Cannot submit a commit while a transaction is in progress */,
		);
		if (isResubmit) {
			return super.submitCommit(branchId, commit, schemaAndPolicy, isResubmit);
		}

		// Refrain from submitting new commits until they are validated by the checkout.
		// This is not a strict requirement for correctness in our system, but in the event that there is a bug when applying commits to the checkout
		// that causes a crash (e.g. in the forest), this will at least prevent this client from sending the problematic commit to any other clients.
		checkout.onCommitValid(commit, () =>
			super.submitCommit(branchId, commit, schemaAndPolicy, isResubmit),
		);
	}

	public onDisconnect(): void {}
}

/**
 * Options for constructing a runtime-free collaborative SharedTree kernel.
 * @internal
 */
export interface DirectSharedTreeOptions extends SharedTreeOptionsInternal {
	/** ID compressor whose session identifies locally authored commits. */
	readonly idCompressor: IIdCompressor;
	/** Receives each encoded SharedTree message for sequencing by the host. */
	readonly submitLocalMessage: (content: unknown, localOpMetadata?: unknown) => void;
	/** Stable local identifier used for diagnostics. */
	readonly id?: string;
	/** Last canonical sequence number already applied by the host. */
	readonly lastSequenceNumber?: () => number | undefined;
	/** Host-owned serialization and resolution of application handles. */
	readonly serializer?: IFluidSerializer;
}

/**
 * Creates a production SharedTree kernel whose sequencing lifecycle is owned by its host.
 *
 * @remarks
 * This internal integration surface does not create a Fluid SharedObject or runtime. The host is
 * responsible for durably sequencing submitted messages, carrying ID creation ranges, replaying
 * sequenced messages through the kernel's `processSequencedMessages` method, and persistence.
 *
 * @internal
 */
export function createDirectSharedTree(
	options: DirectSharedTreeOptions,
): SharedTreeKernelView {
	const {
		idCompressor,
		submitLocalMessage,
		id = "direct-shared-tree",
		lastSequenceNumber = () => undefined,
		serializer: suppliedSerializer,
		...treeOptions
	} = options;
	const sharedObject = {
		attributes: {
			packageVersion: "direct",
			snapshotFormatVersion: "direct",
			type: "DirectSharedTree",
		},
		handle: undefined as never,
		id,
		isAttached: () => true,
		get IFluidLoadable() {
			return this;
		},
	} satisfies IChannelView & IFluidLoadable;
	const serializer: IFluidSerializer = suppliedSerializer ?? {
		decode: (input) => input,
		encode: (input) => input,
		parse: (input) => JSON.parse(input) as unknown,
		stringify: (input) => JSON.stringify(input),
	};
	const kernel = new SharedTreeKernel(
		new Breakable("DirectSharedTree"),
		sharedObject,
		serializer,
		submitLocalMessage,
		lastSequenceNumber,
		lastSequenceNumber() ?? 0,
		idCompressor,
		treeOptions,
	);
	kernel.didAttach();
	return kernel.view;
}

export function exportSimpleSchema(
	storedSchema: TreeStoredSchema,
): SimpleTreeSchema<SchemaType.Stored> {
	return {
		...(storedSchema.schemaVersion === undefined
			? {}
			: { schemaVersion: storedSchema.schemaVersion }),
		root: exportSimpleFieldSchemaStored(storedSchema.rootFieldSchema),
		definitions: new Map(
			[...storedSchema.nodeSchema].map(([key, schema]) => {
				return [key, exportSimpleNodeSchemaStored(schema)];
			}),
		),
	};
}

/**
 * Reuses application schemas and generates runtime schemas for missing stored types.
 *
 * @param storedSchema - The document's stored schema.
 * @param knownTypes - Validated application definitions, keyed by their schema identifiers.
 * @returns `knownTypes` if it covers all stored types; otherwise a map containing reused and generated schemas.
 * @internal
 */
export function getRuntimeSchemaDefinitions(
	storedSchema: TreeStoredSchema,
	knownTypes: ReadonlyMap<string, TreeNodeSchema>,
): ReadonlyMap<string, TreeNodeSchema> {
	let missingDefinitions: Map<string, SimpleNodeSchema<SchemaType.Stored>> | undefined;
	for (const [id, schema] of storedSchema.nodeSchema) {
		if (!knownTypes.has(id)) {
			(missingDefinitions ??= new Map()).set(id, exportSimpleNodeSchemaStored(schema));
		}
	}
	return missingDefinitions === undefined
		? knownTypes
		: generateSchemaDefinitions(missingDefinitions, knownTypes);
}

/**
 * A way to parse schema in the persisted format from {@link extractPersistedSchema}.
 * @remarks
 * This behaves identically to {@link ViewableTreeAlpha.exportSimpleSchema},
 * except that it gets the schema from the caller instead of from an existing tree.
 *
 * This can be useful for inspecting the contents of persisted schema,
 * such as those generated by {@link extractPersistedSchema} for use in testing.
 * Since that data format is otherwise unspecified,
 * this provides a way to inspect its contents with documented semantics.
 * @alpha
 */
export function persistedToSimpleSchema(
	persisted: JsonCompatible,
	options: ICodecOptions,
): SimpleTreeSchema {
	const schemaCodec = schemaCodecBuilder.buildDecoder(options);
	const stored = schemaCodec.decode(persisted);
	return exportSimpleSchema(stored);
}

/**
 * Defines for each EditManagerFormatVersion the SharedTreeChangeFormatVersion to use.
 * This is an arbitrary mapping that is injected in the EditManger codec.
 * Once an entry is defined and used in production, it cannot be changed.
 * This is because the format for SharedTree changes are not explicitly versioned.
 */
export const changeFormatVersionForEditManager = DependentFormatVersion.fromPairs<
	EditManagerFormatVersion,
	SharedTreeChangeFormatVersion
>([
	[EditManagerFormatVersion.v3, SharedTreeChangeFormatVersion.v3],
	[EditManagerFormatVersion.v4, SharedTreeChangeFormatVersion.v4],
	[EditManagerFormatVersion.vSharedBranches, SharedTreeChangeFormatVersion.v4],
	[EditManagerFormatVersion.v6, SharedTreeChangeFormatVersion.v5],
	[EditManagerFormatVersion.v7, SharedTreeChangeFormatVersion.v5],
	[EditManagerFormatVersion.vDetachedRoots, SharedTreeChangeFormatVersion.vDetachedRoots],
]);

/**
 * Defines for each MessageFormatVersion the SharedTreeChangeFormatVersion to use.
 * This is an arbitrary mapping that is injected in the message codec.
 * Once an entry is defined and used in production, it cannot be changed.
 * This is because the format for SharedTree changes are not explicitly versioned.
 */
export const changeFormatVersionForMessage = DependentFormatVersion.fromPairs<
	MessageFormatVersion,
	SharedTreeChangeFormatVersion
>([
	[MessageFormatVersion.v3, SharedTreeChangeFormatVersion.v3],
	[MessageFormatVersion.v4, SharedTreeChangeFormatVersion.v4],
	[MessageFormatVersion.vSharedBranches, SharedTreeChangeFormatVersion.v4],
	[MessageFormatVersion.v6, SharedTreeChangeFormatVersion.v5],
	[MessageFormatVersion.v7, SharedTreeChangeFormatVersion.v5],
	[MessageFormatVersion.vDetachedRoots, SharedTreeChangeFormatVersion.vDetachedRoots],
]);

function getCodecTreeForEditManagerFormat(
	clientVersion: OldestSupportedClientVersion,
): CodecTree {
	const editManagerVersion = makeEditManagerCodecBuilder().getCodecTree(clientVersion).version;
	const change = changeFormatVersionForEditManager.lookup(editManagerVersion);
	const changeCodecTree = getCodecTreeForChangeFormat(change, clientVersion);
	return getCodecTreeForEditManagerFormatWithChange(clientVersion, changeCodecTree);
}

function getCodecTreeForMessageFormat(clientVersion: OldestSupportedClientVersion): CodecTree {
	const messageVersion = makeMessageCodecBuilder().getCodecTree(clientVersion).version;
	assert(
		messageVersion !== undefined,
		0xce3 /* Deprecated 'undefined' version shouldn't be selected */,
	);
	const change = changeFormatVersionForMessage.lookup(messageVersion);
	const changeCodecTree = getCodecTreeForChangeFormat(change, clientVersion);
	return getCodecTreeForMessageFormatWithChange(clientVersion, changeCodecTree);
}

export function getCodecTreeForSharedTreeFormat(
	clientVersion: OldestSupportedClientVersion,
): CodecTree {
	const children: CodecTree[] = [];
	children.push(forestCodecBuilder.getCodecTree(clientVersion));
	children.push(schemaCodecBuilder.getCodecTree(clientVersion));
	children.push(detachedFieldIndexCodecBuilder.getCodecTree(clientVersion));
	children.push(getCodecTreeForEditManagerFormat(clientVersion));
	children.push(getCodecTreeForMessageFormat(clientVersion));
	children.push(fieldBatchCodecBuilder.getCodecTree(clientVersion));
	return {
		name: "SharedTree",
		version: undefined, // SharedTree does not have a version of its own.
		children,
	};
}

/**
 * Configuration options for SharedTree.
 * @beta @input
 */
export interface SharedTreeOptionsBeta extends ForestOptions, Partial<CodecWriteOptionsBeta> {
	/**
	 * When `true`, when an improperly encoded identifier is encountered in a summary,
	 * a new identifier will be generated instead of throwing an error.
	 *
	 * @defaultValue `false`
	 *
	 * @remarks
	 * The intended use is recovering documents whose attach summary was persisted
	 * with unresolvable node identifiers (a SharedTree-attaches-to-already-attached-container
	 * scenario). Without this flag enabled, a client opening such a document will throw at summary load time.
	 * With this flag enabled, unresolvable identifiers are replaced at decode time with stable UUIDs
	 * derived deterministically from the data store id and the unresolvable op-space integer,
	 * so every reader of the same blob (other than the originator) agrees on the resulting in-memory id.
	 * Healed identifiers are written back out at the next summary in their stable UUID form,
	 * so the inconsistency does not need to be re-healed on every load.
	 *
	 * When this flag is enabled, each time an unresolvable identifier is healed a
	 * `HealUnresolvableIdentifierOnDecode` telemetry event is emitted (at
	 * {@link @fluidframework/core-interfaces#LogLevelConst.info | LogLevel.info}) through the shared
	 * object's logger, allowing applications to detect which documents actually required healing.
	 *
	 * Off by default because enabling it for documents that are not actually corrupt
	 * would mask genuine bugs that otherwise surface as decode failures.
	 *
	 * This mitigation is also not perfect as the client that originated the non-finalized
	 * will not apply the same "healing" and will continue to use the original identifier.
	 * The difference in identifiers between the originating client and subsequent clients that load
	 * the document is not ideal but generally benign to Fluid. However, it may have application-level
	 * consequences (e.g. if the application stores the identifiers elsewhere, either in other parts of
	 * Fluid data or externally). Applications should consider whether this risk is acceptable before
	 * enabling this option.
	 *
	 * @privateRemarks
	 * "Unresolvable" in the public-facing remarks corresponds to non-finalized short IDs persisted without
	 * any corresponding context for their originating session. See id-compressor internal documentation
	 * for more details.
	 *
	 * Internally this boolean is translated into {@link IdentifierHealingConfig} once the shared-object
	 * id is known (in `SharedTreeCore`'s constructor) and threaded through the codec contexts as a
	 * single `healing?` field from there on. The presence/absence of that config is the heal-on/heal-off
	 * discriminator inside the codec layer.
	 */
	readonly healUnresolvableIdentifiersOnDecode?: boolean;
}

/**
 * Configuration options for SharedTree with alpha features.
 * @alpha @input
 */
export interface SharedTreeOptions
	extends SharedTreeOptionsBeta,
		Partial<CodecWriteOptions>,
		Partial<SharedTreeFormatOptions> {
	/**
	 * Experimental feature flag to enable shared branches.
	 * This feature is not yet complete and should not be used in production.
	 * Defaults to false.
	 */
	readonly enableSharedBranches?: boolean;
	/**
	 * Experimental feature flag to enable the ability to edit detached roots.
	 * @remarks This feature is not yet complete and should not be used in production.
	 * @defaultValue `false`
	 */
	readonly enableDetachedRootEditing?: boolean;
	/**
	 * Returns whether a node / field should be incrementally encoded.
	 * @remarks
	 * See {@link IncrementalEncodingPolicy}.
	 */
	shouldEncodeIncrementally?: IncrementalEncodingPolicy;

	/**
	 * Configures the minimum amount of available sequenced edit history this SharedTree instance retains.
	 *
	 * @defaultValue `false`
	 *
	 * @remarks
	 * A positive safe integer retains the newest specified number of available main-branch commits.
	 * Each sequenced commit counts separately, including commits in the same batch.
	 * Set to `true` to retain all available history, or `false` or `0` to disable extra retention.
	 * Collaboration and existing branches can require retaining additional commits, so the policy is not a hard cap. There are two other situations that can cause the number of retained commits to temporarily exceed the limit set by the policy:
	 * - While the container is detached, commits are only trimmed when a summary is generated.
	 * - When a summary is loaded, no trimming is performed until the client receives information about the current collaboration window from the service.
	 *
	 * This policy is local to each SharedTree instance; it is not stored in the document or propagated to other clients.
	 * Increasing retention cannot recover history that has already been removed.
	 * By default, SharedTree evicts trunk commits once all peers have acknowledged them (i.e. once they
	 * are outside the collaboration window), and they are not otherwise retained (e.g. by revertibles or
	 * local branches), to bound memory usage and document size.
	 * Setting this option to `true` retains all available trunk commits - this increases memory usage and document size
	 * over time and should be used with care.
	 */
	readonly retainHistory?: boolean | number;

	/**
	 * When `true`, validates that commits being submitted for the first time can be applied without errors to a view.
	 * In the event that a commit cannot be applied, SharedTree will throw an error and will enter a "broken" state, preventing the offending commit (and any further commits) from being submitted.
	 *
	 * This can be enabled (at the cost of performance) to improve safety against document corruption in the event of a bug in the SharedTree code:
	 * when the additional validation is enabled, a client will error instead of potentially corrupting the document.
	 *
	 * @defaultValue `false`
	 *
	 * @remarks
	 * This validation is more expensive than {@link SharedTreeOptions.validateRebasedCommitsBeforeResubmission} because it is likely to be performed more often.
	 * We recommend using the default {@link ForestTypeOptimized|optimized forest implementation} to reduce its performance impact.
	 */
	readonly validateCommitsOnFirstSubmission?: boolean;

	/**
	 * When `true`, validates that the commits being resubmitted can be applied without errors to a view.
	 * In the event that a commit cannot be applied, SharedTree will throw an error and will enter a "broken" state, preventing the offending commit (and any further commits) from being submitted.
	 *
	 * This can be enabled (at the cost of performance) to improve safety against document corruption in the event of a bug in the SharedTree code:
	 * when the additional validation is enabled, a client will error instead of potentially corrupting the document.
	 *
	 * @defaultValue `false`
	 *
	 * @remarks
	 * We recommend using the default {@link ForestTypeOptimized|optimized forest implementation} to reduce the performance impact of this validation.
	 */
	readonly validateRebasedCommitsBeforeResubmission?: boolean;
}

/** @internal */
export interface SharedTreeOptionsInternal
	extends SharedTreeOptions,
		Partial<SharedTreeCoreOptionsInternal> {}

/**
 * Configuration options for SharedTree's internal tree storage.
 * @beta @input
 */
export interface ForestOptions {
	/**
	 * The {@link ForestType} indicating which forest type should be created for the SharedTree.
	 * @defaultValue {@link ForestTypeOptimized}
	 */
	readonly forest?: ForestType;
}

/**
 * Options for configuring the persisted format SharedTree uses.
 * @alpha @input
 */
export interface SharedTreeFormatOptions {
	/**
	 * See {@link TreeCompressionStrategy}.
	 * default: TreeCompressionStrategy.Compressed
	 */
	treeEncodeType: TreeCompressionStrategy;
}

export const defaultSharedTreeOptions: Required<SharedTreeOptionsInternal> = {
	jsonValidator: FormatValidatorNoOp,
	minVersionForCollab: FluidClientVersion.v2_0,
	forest: ForestTypeOptimized,
	treeEncodeType: TreeCompressionStrategy.Compressed,
	shouldEncodeIncrementally: defaultIncrementalEncodingPolicy,
	enableSharedBranches: false,
	healUnresolvableIdentifiersOnDecode: false,
	writeVersionOverrides: new Map(),
	allowPossiblyIncompatibleWriteVersionOverrides: false,
	retainHistory: false,
	validateCommitsOnFirstSubmission: false,
	validateRebasedCommitsBeforeResubmission: false,
	enableDetachedRootEditing: false,
};

/**
 * Build the allowed types for a Stored Schema.
 *
 * @remarks Staged upgrades do not apply to stored schemas, so we omit the {@link SimpleAllowedTypeAttributes.isStaged | staging flag } when building {@link SimpleAllowedTypeAttributes}.
 * @param types - The types to create allowed types for.
 * @returns The allowed types.
 */
function buildSimpleAllowedTypeAttributesForStoredSchema(
	types: TreeTypeSet,
): ReadonlyMap<string, SimpleAllowedTypeAttributes<SchemaType.Stored>> {
	const allowedTypesInfo = new Map<string, SimpleAllowedTypeAttributes<SchemaType.Stored>>();
	for (const type of types) {
		// Stored schemas do not have staged upgrades
		allowedTypesInfo.set(type, { isStaged: undefined });
	}
	return allowedTypesInfo;
}

function exportSimpleFieldSchemaStored(
	schema: TreeFieldStoredSchema,
): SimpleFieldSchema<SchemaType.Stored> {
	let kind: FieldKind;
	switch (schema.kind) {
		case FieldKinds.identifier.identifier: {
			kind = FieldKind.Identifier;
			break;
		}
		case FieldKinds.optional.identifier: {
			kind = FieldKind.Optional;
			break;
		}
		case FieldKinds.required.identifier: {
			kind = FieldKind.Required;
			break;
		}
		case FieldKinds.forbidden.identifier: {
			kind = FieldKind.Optional;
			assert(schema.types.size === 0, 0xa94 /* invalid forbidden field */);
			break;
		}
		default: {
			fail(0xaca /* invalid field kind */);
		}
	}
	return {
		kind,
		simpleAllowedTypes: buildSimpleAllowedTypeAttributesForStoredSchema(schema.types),
		metadata: {},
		persistedMetadata: schema.persistedMetadata,
	};
}

/**
 * Export a {@link SimpleNodeSchema} from a {@link TreeNodeStoredSchema}.
 * @privateRemarks
 * TODO: Persist node metadata once schema FormatV2 is supported.
 * Note on SimpleNodeSchema construction: In the persisted format `persistedMetadata` is just called `metadata` whereas the `metadata`
 * field on SimpleNodeSchema is not persisted.
 */
function exportSimpleNodeSchemaStored(
	schema: TreeNodeStoredSchema,
): SimpleNodeSchema<SchemaType.Stored> {
	const arrayTypes = tryStoredSchemaAsArray(schema);
	if (arrayTypes !== undefined) {
		return {
			kind: NodeKind.Array,
			simpleAllowedTypes: buildSimpleAllowedTypeAttributesForStoredSchema(arrayTypes),
			metadata: {},
			persistedMetadata: schema.metadata,
		};
	}
	if (schema instanceof ObjectNodeStoredSchema) {
		const fields = new Map<FieldKey, SimpleObjectFieldSchema<SchemaType.Stored>>();
		for (const [storedKey, field] of schema.objectNodeFields) {
			fields.set(storedKey, { ...exportSimpleFieldSchemaStored(field), storedKey });
		}
		return {
			kind: NodeKind.Object,
			fields,
			allowUnknownOptionalFields: undefined,
			metadata: {},
			persistedMetadata: schema.metadata,
		};
	}
	if (schema instanceof MapNodeStoredSchema) {
		assert(
			schema.mapFields.kind === FieldKinds.optional.identifier,
			0xa95 /* Invalid map schema */,
		);
		return {
			kind: NodeKind.Map,
			simpleAllowedTypes: buildSimpleAllowedTypeAttributesForStoredSchema(
				schema.mapFields.types,
			),
			metadata: {},
			persistedMetadata: schema.metadata,
		};
	}
	if (schema instanceof LeafNodeStoredSchema) {
		return {
			kind: NodeKind.Leaf,
			leafKind: schema.leafValue,
			metadata: {},
			persistedMetadata: schema.metadata,
		};
	}
	fail(0xacb /* invalid schema kind */);
}
