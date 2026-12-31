/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { createEmitter } from "@fluid-internal/client-utils";
import type {
	IEmitter,
	IFluidHandle,
	Listenable,
} from "@fluidframework/core-interfaces/internal";
import { assert, unreachableCase, fail } from "@fluidframework/core-utils/internal";
import type { IIdCompressor, StableId } from "@fluidframework/id-compressor";
import {
	type TelemetryLoggerExt,
	UsageError,
	tagCodeArtifacts,
} from "@fluidframework/telemetry-utils/internal";

import {
	FluidClientVersion,
	FormatValidatorNoOp,
	type CodecWriteOptions,
	type DecodeErrorHandler,
	type FormatValidator,
} from "../codec/index.js";
import {
	type Anchor,
	type AnchorLocator,
	type AnchorNode,
	type AnchorSetRootEvents,
	type ChangeFamily,
	CommitKind,
	CommitOutcome,
	type DeltaVisitor,
	type DetachedFieldIndex,
	type IEditableForest,
	type IForestSubscription,
	type JsonableTree,
	RevertibleStatus,
	type RevisionTag,
	type RevisionTagCodec,
	type TreeStoredSchema,
	TreeStoredSchemaRepository,
	type TreeStoredSchemaSubscription,
	combineVisitors,
	expandDetachedFieldRanges,
	makeDetachedFieldIndex,
	destroyDetachedRange,
	rebaseChange,
	rootFieldKey,
	tagChange,
	visitDelta,
	type RevertibleAlphaFactory,
	type RevertibleAlpha,
	type RevertOptionsAlpha,
	type RevertToOptionsAlpha,
	type CustomMetadataTree,
	type GraphCommit,
	isAncestor,
	moveToDetachedField,
	type ITreeCursor,
	type TreeNodeSchemaIdentifier,
	type TreeNodeStoredSchema,
	LeafNodeStoredSchema,
	schemaDataIsEmpty,
	diffHistories,
	type ChangeMetadata,
	type LabelTree,
	type TransactionLabels,
	type ReadOnlyDetachedFieldIndex,
	makeAnonChange,
	type TaggedChange,
	findCommonAncestor,
	rebaseBranch,
	type LocalCommitEvents,
	getDeltaChangeProfile,
	findAncestor,
} from "../core/index.js";
import {
	type FieldBatchCodec,
	type TreeCompressionStrategy,
	allowsRepoSuperset,
	createNodeIdentifierManager,
	defaultIncrementalEncodingPolicy,
	defaultSchemaPolicy,
	fieldBatchCodecBuilder,
	TreeStatus,
	intoDelta,
	jsonableTreeFromCursor,
} from "../feature-libraries/index.js";
import {
	SquashingTransactionStack,
	SharedTreeBranch,
	TransactionResult as InternalTransactionResult,
	type BranchTrimmingEvents,
	type BranchTrimState,
	type SharedTreeBranchChange,
	type SquashingTransactionOptions,
	type Transactor,
} from "../shared-tree-core/index.js";
import {
	type ImplicitFieldSchema,
	type ReadSchema,
	type TreeView,
	type TreeViewConfiguration,
	type UnsafeUnknownSchema,
	type ViewableTree,
	type UntypedTreeView,
	type UntypedTreeViewAlpha,
	type VerboseTree,
	type VoidTransactionCallbackStatusAlpha,
	type TransactionCallbackStatusAlpha,
	type TransactionVoidResult,
	type TransactionValueResult,
	type RunTransactionParamsAlpha,
	type TransactionConstraintAlpha,
	type TreeViewAlpha,
	getInnerNode,
	getKernel,
	customFromCursorStored,
	type CustomTreeValue,
	type CustomTreeNode,
} from "../simple-tree/index.js";
import {
	Breakable,
	breakingMethod,
	disposeSymbol,
	getOrCreate,
	hasSome,
	throwIfBroken,
	type JsonCompatibleReadOnly,
	type JsonCompatibleReadOnlyObject,
	type Mutable,
	type WithBreakable,
} from "../util/index.js";

import { SchematizingSimpleTreeView } from "./schematizingTreeView.js";
import { buildConfiguredForest } from "./forestType.js";
import { ForestTypeOptimized } from "./forestTypeOptimized.js";
import { DefaultTreeBranchHistory } from "./history.js";
import { DefaultTreeLocationResolver, type LocationRevisionSource } from "./locations.js";
import { SharedTreeChangeEnricher } from "./sharedTreeChangeEnricher.js";
import type { SharedTreeChangeProcessingContext } from "./sharedTreeChangeFamily.js";
import {
	ConstraintStatus,
	SharedTreeChangeFamily,
	getConstraintStatus,
	hasSchemaChange,
} from "./sharedTreeChangeFamily.js";
import type { SharedTreeChange } from "./sharedTreeChangeTypes.js";
import type { ISharedTreeEditor, SharedTreeEditBuilder } from "./sharedTreeEditBuilder.js";
import { extractTransactionChangeProcessor } from "./transactionPostProcessor.js";
import { makeSerializedChangeCodec, type SerializedChangeCodec } from "./serializedChange.js";

/**
 * Returns a defensive copy of the given metadata, validating that it can be persisted.
 * @remarks
 * The round-trip through JSON ensures that the value read back locally is exactly the value that peers and
 * future summaries will see, and that later mutation of the caller's object cannot affect an existing commit.
 * @throws A `UsageError` if the value cannot be represented as a JSON object.
 */
function snapshotCustomMetadata(
	customMetadata: JsonCompatibleReadOnlyObject | undefined,
): JsonCompatibleReadOnlyObject | undefined {
	if (customMetadata === undefined) {
		return undefined;
	}
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(customMetadata);
	} catch (error: unknown) {
		throw new UsageError(
			`"customMetadata" must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (serialized === undefined) {
		throw new UsageError(`"customMetadata" must be JSON-serializable.`);
	}
	const snapshot: unknown = JSON.parse(serialized);
	if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
		throw new UsageError(`"customMetadata" must be a JSON object.`);
	}
	return snapshot as JsonCompatibleReadOnlyObject;
}

/**
 * Wraps metadata for an operation which produces a single commit.
 */
function toMetadataTree(
	customMetadata: JsonCompatibleReadOnlyObject | undefined,
): CustomMetadataTree | undefined {
	return customMetadata === undefined ? undefined : { metadata: customMetadata, children: [] };
}

/**
 * Yields all defined (non-`undefined`) labels from a {@link LabelTree}, depth-first.
 */
function* collectTreeLabels(node: LabelTree): IterableIterator<unknown> {
	if (node.label !== undefined) {
		yield node.label;
	}
	for (const child of node.sublabels) {
		yield* collectTreeLabels(child);
	}
}

/**
 * Deep-clones a {@link LabelTree} so the result is independent of the source.
 * @remarks
 * Used when capturing the label tree on a revertible so that subsequent mutations
 * (by the framework or by external listeners reading {@link TransactionLabels.tree})
 * cannot affect the labels the revertible will emit.
 */
function cloneLabelTree(tree: LabelTree): LabelTree {
	return {
		label: tree.label,
		sublabels: tree.sublabels.map(cloneLabelTree),
	};
}

/**
 * Builds the labels set for a change event from the label tree.
 * If the tree exists and contains at least one defined label, returns a set of all
 * values with the tree attached. Otherwise returns an empty set.
 */
function buildLabelsSet(labelTreeNode: LabelTree | undefined): TransactionLabels {
	const set: Set<unknown> & { tree?: LabelTree } = new Set<unknown>();
	if (labelTreeNode !== undefined) {
		for (const value of collectTreeLabels(labelTreeNode)) {
			set.add(value);
		}
		if (set.size > 0) {
			set.tree = labelTreeNode;
		}
	}
	return set;
}

/**
 * Events for {@link ITreeCheckout}.
 */
export interface CheckoutEvents {
	/**
	 * The view is currently in a consistent state, but a batch of changes is about to be processed.
	 * @remarks Once this event fires, it is not safe to access the FlexTree, Forest and AnchorSet again until the corresponding {@link CheckoutEvents.afterBatch} fires.
	 * Every call to `beforeBatch` will be followed by a corresponding call to `afterBatch` (before any more calls to `beforeBatch`).
	 * @param change - The {@link SharedTreeBranchChange | change} to the checkout's active branch that is about to be processed.
	 * May be empty if the changes were produced by e.g. a rebase or the initial loading of the document.
	 */
	beforeBatch(change: SharedTreeBranchChange<SharedTreeChange>): void;

	/**
	 * A batch of changes has finished processing and the view is in a consistent state.
	 * @remarks It is once again safe to access the FlexTree, Forest and AnchorSet.
	 *
	 * While every call to `beforeBatch` will be followed by a corresponding call to `afterBatch`, the converse is not true.
	 * This event may be fired without a preceding `beforeBatch` event if the checkout's branch and forest were directly updated via e.g. a summary load rather than via normal application of changes.
	 * @remarks
	 * This is mainly useful for knowing when to do followup work scheduled during events from Anchors.
	 */
	afterBatch(): void;

	/**
	 * Fired when a change is made to the branch. Includes data about the change that is made which listeners
	 * can use to filter on changes they care about e.g. local vs remote changes.
	 *
	 * @param data - information about the change
	 */
	changed(data: ChangeMetadata, getRevertible?: RevertibleAlphaFactory): void;

	/**
	 * Fired when a new branch is created from this checkout.
	 */
	fork(branch: ITreeCheckout): void;

	/**
	 * Fired when the checkout is disposed.
	 */
	dispose(): void;
}

/**
 * A collection of functions for managing transactions on a {@link ITreeCheckout}.
 */
export type TreeTransactor = Transactor<
	SquashingTransactionOptions<SharedTreeChange, SharedTreeChangeProcessingContext>
>;

/**
 * Provides a means for interacting with a SharedTree.
 * This includes reading data from the tree and running transactions to mutate the tree.
 * @remarks This interface should not have any implementations other than those provided by the SharedTree package libraries.
 * @privateRemarks
 * API for interacting with a {@link SharedTreeBranch}.
 * Does not require branch retargeting: {@link TreeCheckout} supports rewind, while retained checkouts do not.
 * Implementations of this interface must implement the {@link branchKey} property.
 */
export interface ITreeCheckout
	extends Omit<UntypedTreeViewAlpha, "rewindTo" | "fork">,
		AnchorLocator,
		ViewableTree,
		WithBreakable {
	/**
	 * Read and Write access for schema stored in the document.
	 *
	 * These APIs are temporary and will be replaced with different abstractions (View Schema based) in a different place later.
	 *
	 * TODO:
	 * Editing of this should be moved into transactions with the rest of tree editing to they can be intermixed.
	 * This will be done after the relations between views, branches and Indexes are figured out.
	 *
	 * TODO:
	 * Public APIs for dealing with schema should be in terms of View Schema, and schema update policies.
	 * The actual stored schema should be hidden (or ar least not be the most prominent way to interact with schema).
	 *
	 * TODO:
	 * Something should ensure the document contents are always in schema.
	 */
	readonly storedSchema: TreeStoredSchemaSubscription;
	/**
	 * Current contents.
	 * Updated by edits (local and remote).
	 * Use `editor` to create a local edit.
	 */
	readonly forest: IForestSubscription;

	/**
	 * Used to edit the state of the tree. Edits will be immediately applied locally to the tree.
	 * If there is no transaction currently ongoing, then the edits will be submitted to Fluid immediately as well.
	 */
	readonly editor: ISharedTreeEditor;

	/**
	 * A collection of functions for managing transactions.
	 */
	readonly transaction: TreeTransactor;

	fork(): ITreeCheckout;

	/**
	 * Replaces all schemas with the provided schema.
	 * Can overwrite preexisting schemas, and removes unmentioned schemas.
	 *
	 * @param newSchema - The new schema to replace the existing schema.
	 * @param allowNonSupersetSchema - Whether to allow non-superset schemas.
	 * Defaults to false.
	 * If false, an assert will be thrown if the new schema does not permit all possible documents which were permitted under the old schema.
	 */
	updateSchema(newSchema: TreeStoredSchema, allowNonSupersetSchema?: true): void;

	/**
	 * Events about this view.
	 */
	readonly events: Listenable<CheckoutEvents>;

	/**
	 * Events about the root of the tree in this view.
	 */
	readonly rootEvents: Listenable<AnchorSetRootEvents>;

	/**
	 * Returns a JsonableTree for each tree that was removed from (and not restored to) the document.
	 * This list is guaranteed to contain all nodes that are recoverable through undo/redo on this checkout.
	 * The list may also contain additional nodes.
	 *
	 * This is only intended for use in testing and exceptional code paths: it is not performant.
	 */
	getRemovedRoots(): [string | number | undefined, number, JsonableTree][];
}

/**
 * Creates a {@link TreeCheckout}.
 * @param args - an object containing optional components that will be used to build the view.
 * Any components not provided will be created by default.
 * @remarks This does not create a {@link SharedTree}, but rather a view with the minimal state
 * and functionality required to implement {@link ITreeCheckout}.
 */
export function createTreeCheckout(
	idCompressor: IIdCompressor,
	mintRevisionTag: () => RevisionTag,
	revisionTagCodec: RevisionTagCodec,
	args?: {
		branch?: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>;
		changeFamily?: ChangeFamily<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>;
		schema?: TreeStoredSchemaRepository;
		forest?: IEditableForest;
		fieldBatchCodec?: FieldBatchCodec;
		removedRoots?: DetachedFieldIndex;
		/**
		 * {@inheritDoc TreeCheckoutOptions.allowGroupedDetaches}
		 */
		allowGroupedDetaches?: () => boolean;
		chunkCompressionStrategy?: TreeCompressionStrategy;
		codecOptions?: Partial<CodecWriteOptions>;
		/**
		 * Supplies the finalized-history boundary returned by {@link TreeCheckout.getFinalizedCommit}.
		 * Defaults to the current root of the checkout's commit graph.
		 * Providing a newer finalized ancestor can enable optimizations that depend on finalized history.
		 */
		getFinalizedCommit?: () => GraphCommit<SharedTreeChange>;
		/**
		 * See {@link CheckoutHistoryBound.maxRevertibles}.
		 * Must not be provided with `branch`: the checkout trims the history of the branch it creates.
		 */
		maxRevertibles?: number;
	},
): TreeCheckout {
	assert(
		args?.maxRevertibles === undefined || args.branch === undefined,
		"History trimming requires the checkout to create its own branch",
	);
	const schema = args?.schema ?? new TreeStoredSchemaRepository();
	const forest =
		args?.forest ??
		buildConfiguredForest(
			new Breakable("TreeCheckout"),
			ForestTypeOptimized,
			schema,
			idCompressor,
			defaultIncrementalEncodingPolicy,
		);
	const defaultCodecOptions: CodecWriteOptions = {
		jsonValidator: FormatValidatorNoOp,
		minVersionForCollab: FluidClientVersion.v2_0,
	};
	const codecOptions: CodecWriteOptions = { ...defaultCodecOptions, ...args?.codecOptions };
	const changeFamily =
		args?.changeFamily ??
		new SharedTreeChangeFamily(
			revisionTagCodec,
			args?.fieldBatchCodec ?? fieldBatchCodecBuilder.build(codecOptions),
			codecOptions,
			args?.chunkCompressionStrategy,
			idCompressor,
		);

	const trimState: Mutable<BranchTrimState> = { trimmedCommitCount: 0 };
	// TODO: If a branch is passed in, is it supposed to be local main?
	// Otherwise shouldn't we set `isSharedBranch` to false?
	const branch =
		args?.branch ??
		new SharedTreeBranch(
			{
				change: changeFamily.rebaser.compose([]),
				revision: "root",
				customMetadata: undefined,
				wasTrimmed: true,
			},
			changeFamily,
			() => idCompressor.generateCompressedId(),
			trimState,
		);

	return new TreeCheckout({
		branch,
		isSharedBranch: true,
		changeFamily,
		storedSchema: schema,
		forest,
		mintRevisionTag,
		revisionTagCodec,
		idCompressor,
		jsonValidator: codecOptions.jsonValidator,
		removedRoots: args?.removedRoots,
		allowGroupedDetaches: args?.allowGroupedDetaches,
		disposeForksAfterTransaction: true,
		getFinalizedCommit: args?.getFinalizedCommit,
		historyBound:
			args?.maxRevertibles === undefined
				? undefined
				: { maxRevertibles: args.maxRevertibles, trimState },
	});
}

/**
 * Metrics derived from a revert operation.
 *
 * @see `CheckoutBase.#revertRevertible`.
 */
export interface RevertMetrics {
	/**
	 * The age of the revertible commit relative to the head of the branch to which the reversion will be applied.
	 */
	readonly age: number;

	// TODO: add other stats as needed for telemetry, etc.
}

/**
 * Get the {@link CheckoutBase} associated with a given {@link UntypedTreeView}.
 */
function getCheckout(context: UntypedTreeView): CheckoutBase {
	if (context instanceof CheckoutBase) {
		return context;
	}
	if (context instanceof SchematizingSimpleTreeView) {
		return context.checkout;
	}
	throw new UsageError("Unsupported context implementation");
}

/**
 * Adds constraints to a `checkout`'s pending transaction.
 *
 * @param checkout - The checkout whose transaction will have the constraints added to it.
 * @param constraintsOnRevert - If true, use {@link ISharedTreeEditor.addNodeExistsConstraintOnRevert}.
 * @param constraints - The constraints to add to the transaction.
 *
 * @see {@link RunTransactionParamsBeta.preconditions}.
 */
export function addConstraintsToTransaction(
	checkout: ITreeCheckout,
	constraintsOnRevert: boolean,
	constraints: readonly TransactionConstraintAlpha[] = [],
): void {
	for (const constraint of constraints) {
		assertValidConstraint(constraint, constraintsOnRevert);
		const constraintType = constraint.type;
		switch (constraintType) {
			case "nodeInDocument": {
				const node = getInnerNode(constraint.node);
				assert(node.isHydrated(), 0xbc2 /* In document node must be hydrated. */);
				if (constraintsOnRevert) {
					checkout.editor.addNodeExistsConstraintOnRevert(node.anchorNode);
				} else {
					checkout.editor.addNodeExistsConstraint(node.anchorNode);
				}
				break;
			}
			case "noChange": {
				if (constraintsOnRevert) {
					checkout.editor.addNoChangeConstraintOnRevert();
				} else {
					checkout.editor.addNoChangeConstraint();
				}
				break;
			}
			default: {
				unreachableCase(constraintType);
			}
		}
	}
}

/**
 * Throws if the given {@link TransactionConstraintAlpha | transaction constraint} is not currently satisfied.
 */
export function assertValidConstraint(
	constraint: TransactionConstraintAlpha,
	onRevert: boolean,
): void {
	switch (constraint.type) {
		case "nodeInDocument": {
			const nodeStatus = getKernel(constraint.node).getStatus();
			if (nodeStatus !== TreeStatus.InDocument) {
				const revertText = onRevert ? " on revert" : "";
				throw new UsageError(
					`Attempted to add a "nodeInDocument" constraint${revertText}, but the node is not currently in the document. Node status: ${nodeStatus}`,
				);
			}
			break;
		}
		case "noChange": {
			// This constraint is always satisfied at the time of checking, since it just requires that no changes have been made since the transaction callback returned.
			break;
		}
		default: {
			unreachableCase(constraint);
		}
	}
}

/**
 * Components and policies used to construct a {@link CheckoutBase}.
 * Also supplied to factories passed to {@link CheckoutBase.forkWith}.
 */
export interface TreeCheckoutOptions {
	/**
	 * The branch whose changes are applied to the checkout's stored schema and forest.
	 */
	readonly branch: SharedTreeBranch<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>;

	/**
	 * Whether the branch is persisted in the document and shared with other clients.
	 */
	readonly isSharedBranch: boolean;

	/**
	 * The change family used to compose, invert, and rebase edits to the checkout.
	 */
	readonly changeFamily: ChangeFamily<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>;

	/**
	 * The stored schema for the checkout's current contents.
	 */
	readonly storedSchema: TreeStoredSchemaRepository;

	/**
	 * The editable forest containing the checkout's current contents.
	 * Its breaker is also used by the checkout.
	 */
	readonly forest: IEditableForest;

	/**
	 * Generates revision tags for new commits.
	 */
	readonly mintRevisionTag: () => RevisionTag;

	/**
	 * Encodes and decodes revision tags.
	 */
	readonly revisionTagCodec: RevisionTagCodec;

	/**
	 * The ID compressor used for node identifiers and serialized changes.
	 */
	readonly idCompressor: IIdCompressor;

	/**
	 * The JSON validator used by the serialized change codec.
	 */
	readonly jsonValidator: FormatValidator;

	/**
	 * The index of removed subtrees retained for repair and undo.
	 * Defaults to a new index with the prefix `"repair"`.
	 */
	readonly removedRoots?: DetachedFieldIndex;

	/**
	 * Policy for creating detached fields with multiple nodes.
	 * The owner must ensure its summary writer supports those fields.
	 * This policy does not restrict reading existing grouped content.
	 * @defaultValue A policy that returns false.
	 */
	readonly allowGroupedDetaches?: () => boolean;

	/**
	 * Whether to dispose forks created during a transaction when that transaction ends.
	 * Defaults to true.
	 */
	readonly disposeForksAfterTransaction?: boolean;

	/**
	 * Supplies the finalized-history boundary returned by {@link TreeCheckout.getFinalizedCommit}.
	 * Defaults to the current root of the checkout's commit graph.
	 */
	readonly getFinalizedCommit?: () => GraphCommit<SharedTreeChange>;

	/**
	 * Bounds the number of revertibles created by this checkout that are valid at once, and the history the checkout retains.
	 * @remarks
	 * When defined, creating a revertible beyond {@link CheckoutHistoryBound.maxRevertibles} disposes the oldest valid revertible,
	 * and after each commit is applied, the checkout trims the history of its branch to the commits that its valid revertibles need.
	 * Trimming is skipped while a transaction is in progress, during change events, and while the branch has undisposed forks
	 * (other than the branches held by revertibles).
	 *
	 * Must only be defined for a checkout that owns its branch and cannot switch it to another branch.
	 * Forks of the checkout do not inherit this option.
	 */
	readonly historyBound?: CheckoutHistoryBound;
}

/**
 * See {@link TreeCheckoutOptions.historyBound}.
 */
export interface CheckoutHistoryBound {
	/**
	 * The maximum number of revertibles created by the checkout that are valid at once.
	 * Must be a positive integer or `Number.POSITIVE_INFINITY`.
	 */
	readonly maxRevertibles: number;
	/**
	 * The trim state shared by the checkout's branch and its forks, which the checkout updates when it trims the branch's history.
	 */
	readonly trimState: Mutable<BranchTrimState>;
}

/**
 * Shared implementation of the internal tree checkouts, {@link TreeCheckout} and `BranchCheckout`.
 *
 * @remarks
 * Provides common editing, schema, history, and view-creation behavior.
 * Concrete subclasses determine whether the underlying branch can be replaced
 * and whether disposing a view also disposes its checkout.
 */
export abstract class CheckoutBase implements ITreeCheckout {
	public disposed = false;

	/**
	 * Logger for telemetry events related to this checkout.
	 * @remarks
	 * This logger is provided by the {@link Breakable} passed to the constructor, and may be `undefined` if no logger was provided.
	 * See the explanation on {@link Breakable.logger} for why this pattern makes sense.
	 */
	get #logger(): TelemetryLoggerExt | undefined {
		return this.breaker.logger;
	}

	/**
	 * The breaker for this checkout.
	 * @remarks
	 * As the forest is part of the mutable state of the checkout,
	 * we want to be broken if it is broken, so we use the forest's breaker as our own.
	 *
	 * This does mean that if something goes wrong in the checkout, we break the forest,
	 * which is not strictly necessary, but may be desirable as if something is wrong with the checkout,
	 * while the forest might be internally consistent, it likely doesn't contain the correct content
	 * (since the checkout is keeping it up to date properly anymore).
	 */
	public get breaker(): Breakable {
		return this.forest.breaker;
	}

	#editLock: EditLock;

	/**
	 * Root of the mutable label tree tracking transaction nesting.
	 *
	 * @remarks
	 * The label tree is always isomorphic to the actual transaction tree — every transaction
	 * (whether labeled or not) gets its own node. To find the "current" (deepest open) node,
	 * walk down the right side of the tree, stopping at `CheckoutBase.#mostRecentlyClosedLabelNode`.
	 *
	 * Cleared by {@link CheckoutBase.runWithTransactionLabel} after the commit event is emitted.
	 */
	#labelTreeNode: LabelTree | undefined;

	/**
	 * Points to the most recently closed (committed) label node.
	 * Used by `CheckoutBase.#currentLabelNode` to stop descending past committed nodes.
	 */
	#mostRecentlyClosedLabelNode: LabelTree | undefined;

	readonly #views = new Set<TreeView<ImplicitFieldSchema>>();
	readonly #serializedChangeCodec: SerializedChangeCodec;

	/**
	 * Event emitters for local commits.
	 */
	readonly #localCommitEventEmitters = new Map<RevisionTag, IEmitter<LocalCommitEvents>>();

	/**
	 * Revertibles maintained for automatic disposal
	 */
	readonly #revertibles = new Map<RevisionTag, RevertibleAlpha>();

	/**
	 * Each branch's head commit corresponds to a revertible commit.
	 * Maintaining a whole branch ensures the commit graph is not pruned in a way that would prevent the commit from
	 * being reverted.
	 */
	readonly #revertibleCommitBranches = new Map<
		RevisionTag,
		SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>
	>();

	/**
	 * {@inheritDoc TreeCheckoutOptions.historyBound}
	 */
	readonly #historyBound: CheckoutHistoryBound | undefined;

	/**
	 * Notifies this checkout's branch (and its forks) when `CheckoutBase.#trimHistory` trims the branch's history.
	 * @remarks Defined if and only if `CheckoutBase.#historyBound` is defined.
	 */
	readonly #historyTrimmer: ReturnType<typeof createEmitter<BranchTrimmingEvents>> | undefined;

	/**
	 * Undisposed branches forked (directly or transitively) from this checkout's branch, excluding the branches held by this checkout's revertibles.
	 * Each is mapped to a function which stops tracking its forks.
	 * @remarks
	 * Such a branch may share history with this checkout's branch, so history is not trimmed while any exist.
	 * Only tracked when `CheckoutBase.#historyBound` is defined.
	 */
	readonly #liveForks = new Map<
		SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
		() => void
	>();

	/**
	 * Revertibles which were disposed because more than {@link CheckoutHistoryBound.maxRevertibles} revertibles were valid.
	 */
	readonly #revertiblesDisposedByLimit = new WeakSet<RevertibleAlpha>();

	/**
	 * The revision of the commit being reverted by a revertible which will be disposed once the revert completes.
	 * @remarks
	 * Such a revertible does not count toward {@link CheckoutHistoryBound.maxRevertibles} while the revert creates new revertibles.
	 */
	#revisionBeingReverted: RevisionTag | undefined;

	/**
	 * Incremented whenever an entry of `CheckoutBase.#revertibleCommitBranches` is added or removed.
	 */
	#revertibleCommitBranchesVersion = 0;

	/**
	 * The result of the last search by `CheckoutBase.#trimHistory` for the oldest commit its revertibles need.
	 * @remarks
	 * While the branch's history only grows by appending commits to `head`, and the revertibles do not change (`version`),
	 * the oldest commit they need (`oldestNeeded`) stays the same, so it need not be searched for again.
	 * `oldestNeeded` is undefined if some commit a revertible needs was not found in the branch's history.
	 */
	#retentionBoundary:
		| {
				readonly head: GraphCommit<SharedTreeChange>;
				readonly oldestNeeded: GraphCommit<SharedTreeChange> | undefined;
				readonly version: number;
		  }
		| undefined;

	/**
	 * The name of the telemetry event logged for calls to `CheckoutBase.#revertRevertible`.
	 * @privateRemarks Exposed for testing purposes.
	 */
	public static readonly revertTelemetryEventName = "RevertRevertible";
	/**
	 * The name of the telemetry event logged when a schema change is applied.
	 * @privateRemarks Exposed for testing purposes.
	 */
	public static readonly schemaChangeTelemetryEventName = "SchemaChangeApplied";

	readonly #events = createEmitter<CheckoutEvents>();
	public events: Listenable<CheckoutEvents> = this.#events;
	#branchHistory?: DefaultTreeBranchHistory;
	#locations?: DefaultTreeLocationResolver;
	#locationRevisionSource?: () => LocationRevisionSource;

	/**
	 * Whether disposing a view also disposes this checkout.
	 *
	 * @remarks
	 * By default, this is false when {@link CheckoutBase.isSharedBranch} is true, and true otherwise.
	 * A shared branch is stored in the document and shared with other clients.
	 * This does not mean that multiple views share a checkout object.
	 * A view of a shared branch does not own the checkout.
	 * Disposing that view leaves the checkout available for a new view.
	 * A view of a local fork owns its checkout by default and disposes it when the view is disposed.
	 *
	 * A checkout supports only one live view at a time.
	 * This value does not provide reference counting.
	 * Subclasses can override this value to let the checkout's owner control its lifetime separately from its views.
	 * When this value is false, the owner must dispose the checkout.
	 */
	public get disposesWithView(): boolean {
		return !this.isSharedBranch;
	}

	#branch: SharedTreeBranch<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>;
	/**
	 * {@inheritDoc TreeCheckoutOptions.isSharedBranch}
	 */
	public readonly isSharedBranch: boolean;
	readonly #changeFamily: ChangeFamily<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>;
	public readonly storedSchema: TreeStoredSchemaRepository;
	public readonly forest: IEditableForest;
	readonly #mintRevisionTag: () => RevisionTag;
	readonly #revisionTagCodec: RevisionTagCodec;
	private readonly idCompressor: IIdCompressor;
	readonly #jsonValidator: FormatValidator;
	readonly #removedRoots: DetachedFieldIndex;
	readonly #allowGroupedDetaches: () => boolean;
	/**
	 * {@inheritDoc TreeCheckoutOptions.disposeForksAfterTransaction}
	 */
	public readonly disposeForksAfterTransaction: boolean;
	/**
	 * {@inheritDoc TreeCheckoutOptions.getFinalizedCommit}
	 */
	readonly #getFinalizedCommitOverride: (() => GraphCommit<SharedTreeChange>) | undefined;

	/**
	 * Creates a checkout from the supplied components and policies.
	 * @param options - The components and policies for this checkout.
	 */
	public constructor({
		branch,
		isSharedBranch,
		changeFamily,
		storedSchema,
		forest,
		mintRevisionTag,
		revisionTagCodec,
		idCompressor,
		jsonValidator,
		removedRoots = makeDetachedFieldIndex("repair"),
		allowGroupedDetaches = () => false,
		disposeForksAfterTransaction = true,
		getFinalizedCommit,
		historyBound,
	}: TreeCheckoutOptions) {
		this.#branch = branch;
		this.isSharedBranch = isSharedBranch;
		this.#changeFamily = changeFamily;
		this.storedSchema = storedSchema;
		this.forest = forest;
		this.#mintRevisionTag = mintRevisionTag;
		this.#revisionTagCodec = revisionTagCodec;
		this.idCompressor = idCompressor;
		this.#jsonValidator = jsonValidator;
		this.#removedRoots = removedRoots;
		this.#allowGroupedDetaches = allowGroupedDetaches;
		this.disposeForksAfterTransaction = disposeForksAfterTransaction;
		this.#getFinalizedCommitOverride = getFinalizedCommit;
		this.#historyBound = historyBound;
		if (historyBound === undefined) {
			this.#historyTrimmer = undefined;
		} else {
			this.#historyTrimmer = createEmitter<BranchTrimmingEvents>();
			branch.trimmer = this.#historyTrimmer;
			this.#trackForks(branch);
		}
		this.#serializedChangeCodec = makeSerializedChangeCodec(
			this.#changeFamily,
			this.#jsonValidator,
		);
		this.#transaction = this.#createTransactionStack(branch);
		this.#editLock = new EditLock(this.#transaction.activeBranchEditor);
		this.#registerForBranchEvents();
	}

	public get branchHistory(): DefaultTreeBranchHistory {
		if (this.#branchHistory === undefined) {
			const branch = this.#branch;
			const canRevert = (): boolean =>
				branch === this.#branch &&
				!this.disposed &&
				this.#transaction.size === 0 &&
				!this.#editLock.isLocked;
			this.#branchHistory = new DefaultTreeBranchHistory(
				branch,
				this.idCompressor,
				(revisionString) => {
					if (!canRevert()) {
						return undefined;
					}
					const revision = this.idCompressor.tryRecompress(revisionString as StableId);
					if (revision === undefined) {
						return undefined;
					}
					const head = this.#transaction.branch.getHead();
					const pathResult = this.#tryGetRevertPath(revision);
					if (pathResult.type !== "success") {
						return undefined;
					}
					const path = pathResult.commitsToUndo;
					let wasUsed = false;
					return (options) => {
						if (wasUsed) {
							throw new UsageError(
								"The same `revertTo` method cannot be called more than once. Access it on the commit metadata before each call.",
							);
						}
						wasUsed = true;
						const customMetadata = this.#snapshotCustomMetadata(options);
						if (
							!canRevert() ||
							this.#transaction.branch.getHead() !== head ||
							path.some((commit) => commit.wasTrimmed)
						) {
							throw new UsageError(
								"The target branch has changed since `revertTo` was requested. Avoid retaining references directly to the `revertTo` property.",
							);
						}
						this.#revertToCommit(revisionString, path, customMetadata);
					};
				},
			);
		}
		return this.#branchHistory;
	}

	public get locations(): DefaultTreeLocationResolver {
		this.#checkNotDisposed("Cannot use location resolution after the view has been disposed.");
		this.#locations ??= new DefaultTreeLocationResolver(
			this,
			this.idCompressor,
			this.#jsonValidator,
			this.#changeFamily.rebaser,
			this.#mintRevisionTag,
		);
		return this.#locations;
	}

	public disposeLocations(): void {
		this.#locations?.dispose();
		this.#locations = undefined;
	}

	public setLocationRevisionSource(source: () => LocationRevisionSource): void {
		this.#locationRevisionSource = source;
	}

	public getLocationRevisionSource(): LocationRevisionSource | undefined {
		this.#editLock.checkUnlocked("Capturing or resolving locations");
		return this.#locationRevisionSource?.();
	}

	public getLocationHead(): GraphCommit<SharedTreeChange> {
		return this.#branch.getHead();
	}

	/**
	 * Gets a commit in this checkout's ancestry marking a finalized prefix of history.
	 * @remarks
	 * History through this commit will not be rebased or replaced by future edits or synchronization.
	 * Subsequent edits, including undo, can still change the document.
	 * The boundary may precede the newest finalized commit, which can prevent optimizations based on finalized history.
	 *
	 * Without a supplied boundary, returns the current root of the commit graph.
	 * Before any commits are made, this is the initial base sentinel.
	 * After history is loaded or trimmed, it represents the baseline before the retained commits.
	 * Finalization does not prevent trimming or guarantee that the returned commit remains accessible.
	 */
	public getFinalizedCommit(): GraphCommit<SharedTreeChange> {
		return this.#getFinalizedCommitOverride === undefined
			? findAncestor(this.#branch.getHead())
			: this.#getFinalizedCommitOverride();
	}

	/**
	 * Pushes a new label node for a transaction nesting level.
	 *
	 * @param label - The label for this transaction level.
	 *
	 * @remarks
	 * Called at the start of each transaction (including nested ones).
	 * Creates a new {@link LabelTree} node as a child of the current deepest node (if any),
	 * or as the root if this is the outermost transaction.
	 */
	public pushLabelFrame(label: unknown): void {
		const node: LabelTree = { label, sublabels: [] };
		if (this.#labelTreeNode === undefined) {
			this.#labelTreeNode = node;
		} else {
			const current = this.#currentLabelNode();
			assert(current !== undefined, 0xcdb /* Expected current label node to exist */);
			current.sublabels.push(node);
		}
	}

	/**
	 * Returns the deepest open node on the right side of the label tree, which corresponds
	 * to the current (most recently pushed, not yet committed or aborted) transaction.
	 * Returns `undefined` when `CheckoutBase.#labelTreeNode` is not set.
	 */
	#currentLabelNode(): LabelTree | undefined {
		if (this.#labelTreeNode === undefined) {
			return undefined;
		}
		// Walk down the right spine of the tree. Only one closed node is ever reachable
		// during this traversal, so a single pointer (mostRecentlyClosedLabelNode) suffices
		// to stop descending past committed nodes.
		let node: LabelTree = this.#labelTreeNode;
		while (node.sublabels.length > 0) {
			const lastChild = node.sublabels[node.sublabels.length - 1];
			assert(lastChild !== undefined, 0xcdc /* Expected label tree node to have children */);
			if (lastChild === this.#mostRecentlyClosedLabelNode) {
				break;
			}
			node = lastChild;
		}
		return node;
	}

	/**
	 * Pops the current label frame from the label tree.
	 * @param aborted - If true, the node is removed from the tree (transaction was aborted).
	 * If false, the node is kept in the tree but marked as closed (transaction was committed).
	 */
	public popLabelFrame(aborted: boolean): void {
		const node = this.#currentLabelNode();
		if (node === undefined) {
			return;
		}

		if (aborted) {
			if (node === this.#labelTreeNode) {
				this.#labelTreeNode = undefined;
				this.#mostRecentlyClosedLabelNode = undefined;
			} else {
				// Temporarily mark node as closed so currentLabelNode() returns its parent.
				this.#mostRecentlyClosedLabelNode = node;
				const parent = this.#currentLabelNode();
				assert(parent !== undefined, 0xcdd /* Expected parent label node to exist */);
				parent.sublabels.pop();
				// Point to the parent's new last child (guaranteed closed if it exists),
				// or undefined if the parent has no more children.
				const newLastChild = parent.sublabels[parent.sublabels.length - 1];
				this.#mostRecentlyClosedLabelNode = newLastChild;
			}
		} else {
			this.#mostRecentlyClosedLabelNode = node;
		}
	}

	/**
	 * Helper method for {@link SchematizingSimpleTreeView.runTransaction} to properly clear transaction labels once the function completes.
	 *
	 * @remarks
	 * The label is stored during the execution of the function and will be included in the {@link ChangeMetadata} of the transaction.
	 *
	 * Labels supplied to nested transactions are ignored - only the outermost transaction label is ever used.
	 *
	 * @param fn - The function to execute. It receives the user provided transaction label as an optional parameter.
	 * @param label - The label to associate with the outermost transaction.
	 * @returns The result of executing `fn`.
	 */
	public runWithTransactionLabel<TLabel, TResult>(
		fn: (label?: TLabel) => TResult,
		label: TLabel | undefined,
	): TResult {
		try {
			return fn(label);
		} finally {
			// Only clear the label tree when the outermost transaction has completed.
			// Inner transactions' commits don't fire the "changed" event, so the label tree
			// must remain intact until the outermost commit reads it.
			if (this.transaction.size === 0) {
				this.#labelTreeNode = undefined;
				this.#mostRecentlyClosedLabelNode = undefined;
			}
		}
	}

	public get removedRoots(): ReadOnlyDetachedFieldIndex {
		return this.#removedRoots;
	}

	#registerForBranchEvents(): void {
		this.#transaction.branch.events.on("afterChange", this.#onAfterBranchChange);
		this.#transaction.branch.events.on("commitSequenced", this.#onCommitSequenced);
		this.#transaction.activeBranchEvents.on("afterChange", this.#onAfterChange);
		this.#transaction.activeBranchEvents.on("ancestryTrimmed", this.#onAncestryTrimmed);
	}

	#unregisterFromBranchEvents(): void {
		this.#transaction.branch.events.off("afterChange", this.#onAfterBranchChange);
		this.#transaction.branch.events.off("commitSequenced", this.#onCommitSequenced);
		this.#transaction.activeBranchEvents.off("afterChange", this.#onAfterChange);
		this.#transaction.activeBranchEvents.off("ancestryTrimmed", this.#onAncestryTrimmed);
	}

	#createTransactionStack(
		branch: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
	): SquashingTransactionStack<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	> {
		return new SquashingTransactionStack(branch, this.#mintRevisionTag, () => {
			// When each transaction is started, make a restorable checkpoint of the current state of removed roots
			const restoreRemovedRoots = this.#removedRoots.createCheckpoint();
			return (result, viewUpdate: SharedTreeChange | undefined) => {
				const newHead = this.#transaction.branch.getHead();
				switch (result) {
					case InternalTransactionResult.Abort: {
						restoreRemovedRoots();
						if (viewUpdate !== undefined) {
							this.#applyInternalChange(viewUpdate, newHead.revision);
						}
						break;
					}
					case InternalTransactionResult.Commit: {
						if (viewUpdate !== undefined) {
							this.#applyInternalChange(viewUpdate, newHead.revision);
						}
						if (this.transaction.size === 0) {
							// The changes in a transaction squash commit have already applied to the checkout and are known to be valid, so we can validate the squash commit automatically.
							this.#validateCommit(newHead);
							this.#trimHistory();
						}
						break;
					}
					default: {
						unreachableCase(result);
					}
				}
			};
		});
	}

	@throwIfBroken
	public exportVerbose(): VerboseTree | undefined {
		const cursor = this.forest.allocateCursor("contentSnapshot");
		try {
			moveToDetachedField(this.forest, cursor);
			const length = cursor.getFieldLength();
			if (length === 0) {
				return undefined;
			} else if (length === 1) {
				cursor.enterNode(0);
				return verboseFromCursor(cursor, this.storedSchema.nodeSchema);
			} else {
				fail(0xac8 /* Invalid document root length */);
			}
		} finally {
			cursor.free();
		}
	}

	readonly #onCommitSequenced = (commit: GraphCommit<SharedTreeChange>): void => {
		const emitter = this.#localCommitEventEmitters.get(commit.revision);
		if (emitter === undefined) {
			// If the commit predates the creation of this checkout, there will be no emitter associated with the commit.
			// In that case, we don't need to emit any events.
			return;
		}
		const constraintStatus = getConstraintStatus(commit.change);
		let outcome: CommitOutcome;
		switch (constraintStatus) {
			case ConstraintStatus.Satisfied: {
				outcome = CommitOutcome.FullyApplied;
				break;
			}
			case ConstraintStatus.ImplicitViolation: {
				outcome = CommitOutcome.FullyDropped;
				break;
			}
			case ConstraintStatus.ExplicitViolation: {
				outcome = CommitOutcome.NewContentOnly;
				break;
			}
			default: {
				unreachableCase(constraintStatus);
			}
		}
		this.#emitChangedLocked(() => {
			emitter.emit("settled", outcome);
		}, "a commit settled event callback");
		// No more events will be emitted for this commit, so we can remove the emitter from the map.
		this.#localCommitEventEmitters.delete(commit.revision);
	};

	readonly #onAfterBranchChange = (event: SharedTreeBranchChange<SharedTreeChange>): void => {
		// The following logic allows revertibles to be generated for the change.
		// Currently only appends (including merges and transaction commits) are supported.
		if (event.type === "append") {
			// TODO:#20949: When the SharedTree is detached, these commits will already have been garbage collected.
			//       Figure out a way to generate revertibles before the commits are garbage collected.
			for (const commit of event.newCommits) {
				const kind = event.type === "append" ? event.kind : CommitKind.Default;
				const { change, revision } = commit;

				// Snapshot the label tree for this commit before any listener runs, so the captured
				// value is stable against mutations to `metadata.labels.tree` (which aliases the
				// live `labelTreeNode`).
				const commitLabelTree =
					this.#labelTreeNode === undefined ? undefined : cloneLabelTree(this.#labelTreeNode);

				const getRevertible = hasSchemaChange(change)
					? undefined
					: (onRevertibleDisposed?: (revertible: RevertibleAlpha) => void) => {
							if (!withinEventContext) {
								throw new UsageError(
									"Cannot get a revertible outside of the context of a changed event.",
								);
							}
							if (this.#revertibleCommitBranches.get(revision) !== undefined) {
								throw new UsageError(
									"Cannot generate the same revertible more than once. Note that this can happen when multiple changed event listeners are registered.",
								);
							}
							const revertible = this.#createRevertible(
								revision,
								kind,
								this,
								onRevertibleDisposed,
								commitLabelTree,
							);
							this.#registerRevertible(
								revision,
								revertible,
								this.#transaction.branch.fork(commit),
							);
							return revertible;
						};

				let withinEventContext = true;

				const events = createEmitter<LocalCommitEvents>();
				this.#localCommitEventEmitters.set(commit.revision, events);
				const metadata: ChangeMetadata = {
					kind,
					isLocal: true,
					getChange: () => {
						assert(
							commit.parent !== undefined,
							0xca4 /* Expected applied commit to be parented */,
						);
						return this.#serializedChangeCodec.encode(
							{
								change: { change, revision },
								customMetadata: commit.customMetadata,
							},
							{ idCompressor: this.idCompressor },
						);
					},
					getRevertible: (onDisposed) => getRevertible?.(onDisposed),
					label: this.#labelTreeNode?.label,
					labels: buildLabelsSet(this.#labelTreeNode),
					events,
				};

				this.#emitChangedLocked(() => {
					this.#events.emit("changed", metadata, getRevertible);
				});
				withinEventContext = false;
			}
		} else if (event.type === "remove") {
			// Commits that are rolled back should no longer be revertible
			for (const commit of event.removedCommits) {
				this.#revertibles.get(commit.revision)?.dispose();
			}
		} else if (this.#isRemoteChangeEvent(event)) {
			// TODO: figure out how to plumb through commit kind info for remote changes
			this.#emitChangedLocked(() => {
				this.#events.emit("changed", {
					isLocal: false,
					kind: CommitKind.Default,
					labels: new Set<unknown>(),
				});
			});
		}
	};

	/**
	 * Hold the `editLock` for the duration of `emit`, so that re-entrant edits, transactions,
	 * branch operations, etc. attempted from inside a `changed` listener throw the canonical
	 * "forbidden during a change event" {@link UsageError} via {@link EditLock.checkUnlocked}.
	 *
	 * @remarks
	 * Shared by both the local and remote `changed` emission paths in `CheckoutBase.#onAfterBranchChange`.
	 * The `try`/`finally` ensures the lock is released even if a listener throws.
	 */
	#emitChangedLocked(emit: () => void, reason: string = "a change event callback"): void {
		this.#editLock.lock(reason);
		try {
			emit();
		} finally {
			// TODO: any event that throws potentially leaves the code which triggered that event,
			// and thus this checkout (and likely more) in a broken state.
			// Unlocking this editLock prevents future use of this broken state from giving a confusing error in this case,
			// however, a better approach would probably be to put something (this checkout and/or the editLock)
			// into a broken state (using a properly scoped `Breakable`),
			// likely by moving emitChangedLocked into EditLock, and having EditLock get a Breakable,
			// and having the new emitChangedLocked use `Breakable.use`.
			this.#editLock.unlock();
		}
	}

	readonly #onAfterChange = (event: SharedTreeBranchChange<SharedTreeChange>): void => {
		this.#editLock.lock("a change event callback");
		this.#events.emit("beforeBatch", event);
		if (event.change !== undefined) {
			const revision =
				event.type === "rebase"
					? this.#transaction.activeBranch.getHead().revision
					: event.change.revision;

			this.#applyInternalChange(event.change.change, revision);
		}
		this.#events.emit("afterBatch");
		this.#editLock.unlock();
		if (event.type === "append") {
			for (const commit of event.newCommits) {
				this.#validateCommit(commit);
			}
		}
		this.#trimHistory();
	};

	/**
	 * Applies the given serialized change (as was produced via a `"changed"` event of another checkout) to this checkout.
	 *
	 * @param serializedChange - The serialized change to apply.
	 * @param codec - The codec used to decode the change.
	 * @param onError - A callback that receives a description of invalid serialized data and throws a custom error.
	 */
	@throwIfBroken
	public applySerializedChange(
		serializedChange: JsonCompatibleReadOnly,
		codec: SerializedChangeCodec = this.#serializedChangeCodec,
		onError?: DecodeErrorHandler,
	): void {
		this.#editLock.checkUnlocked("Applying a change");
		const { change, customMetadata } = codec.decode(
			serializedChange,
			{
				idCompressor: this.idCompressor,
			},
			onError,
		);
		// Apply the change to the branch, but _not_ the `activeBranch` - we do not support squashing serialized commits in a transaction.
		this.#transaction.branch.apply(change, CommitKind.Default, customMetadata);
	}

	/**
	 * Serializes an existing commit so it can be applied to another checkout in the same ID-compressor session.
	 */
	public serializeCommit(commit: GraphCommit<SharedTreeChange>): JsonCompatibleReadOnly {
		return this.#serializedChangeCodec.encode(
			{
				change: { change: commit.change, revision: commit.revision },
				customMetadata: commit.customMetadata,
			},
			{ idCompressor: this.idCompressor },
		);
	}

	// #region UntypedTreeViewAlpha

	@throwIfBroken
	public applyChange(change: JsonCompatibleReadOnly): void {
		this.applySerializedChange(change, this.#serializedChangeCodec, (message) => {
			throw new UsageError(
				message ?? "Cannot apply change. Invalid serialized change format.",
			);
		});
	}

	public isBranch(): this is UntypedTreeViewAlpha {
		return this.isView();
	}

	public abstract isView(): this is UntypedTreeViewAlpha;

	public hasRootSchema<TSchema extends ImplicitFieldSchema>(
		_schema: TSchema,
	): this is TreeViewAlpha<TSchema> {
		return false;
	}

	public get unknownFieldSchemas(): undefined {
		// A checkout has no view schema.
		return undefined;
	}

	public runTransaction<TSuccessValue, TFailureValue>(
		transaction: () => TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>,
		params?: RunTransactionParamsAlpha,
	): TransactionValueResult<TSuccessValue, TFailureValue>;
	public runTransaction(
		transaction: () => VoidTransactionCallbackStatusAlpha | void,
		params?: RunTransactionParamsAlpha,
	): TransactionVoidResult;
	@breakingMethod
	public runTransaction<TSuccessValue, TFailureValue>(
		transaction: () =>
			| TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
			| VoidTransactionCallbackStatusAlpha
			| void,
		params?: RunTransactionParamsAlpha,
	): TransactionValueResult<TSuccessValue, TFailureValue> | TransactionVoidResult {
		this.#mountTransaction(params, false);
		const transactionCallbackStatus = transaction();
		return this.#unmountTransaction(transactionCallbackStatus, params);
	}

	public runTransactionAsync<TSuccessValue, TFailureValue>(
		transaction: () => Promise<TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>>,
		params?: RunTransactionParamsAlpha,
	): Promise<TransactionValueResult<TSuccessValue, TFailureValue>>;
	public runTransactionAsync(
		transaction: () => Promise<VoidTransactionCallbackStatusAlpha | void>,
		params?: RunTransactionParamsAlpha,
	): Promise<TransactionVoidResult>;
	@breakingMethod
	public async runTransactionAsync<TSuccessValue, TFailureValue>(
		transaction: () => Promise<
			| TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
			| VoidTransactionCallbackStatusAlpha
			| void
		>,
		params: RunTransactionParamsAlpha | undefined,
	): Promise<TransactionValueResult<TSuccessValue, TFailureValue> | TransactionVoidResult> {
		this.#mountTransaction(params, true);
		const transactionCallbackStatus = await transaction();
		return this.#unmountTransaction(transactionCallbackStatus, params);
	}

	#mountTransaction(params: RunTransactionParamsAlpha | undefined, isAsync: boolean): void {
		this.#checkNotDisposed();
		// Starting a transaction is an edit, so it is forbidden from within a change-event
		// callback (where the edit lock is held), the same as direct edits. For the async
		// entry point this throw is captured as a rejected promise by the `async` wrapper.
		//
		// Note: because runTransaction/runTransactionAsync are `@breakingMethod`, this throw also
		// puts the checkout into a broken state (unlike a direct edit, which throws recoverably).
		// That is the same pre-existing broken-state limitation tracked by the TODO in
		// `emitChangedLocked`, not something specific to transactions.
		this.#editLock.checkUnlocked("Running a transaction");
		if (isAsync && this.transaction.size > 0) {
			throw new UsageError(
				"An asynchronous transaction cannot be started while another transaction is already in progress.",
			);
		}
		this.pushLabelFrame(params?.label);
		this.transaction.start({
			postProcessor: extractTransactionChangeProcessor(params?.postProcessor),
			// Like the validation described above, rejecting malformed metadata breaks the checkout rather
			// than being recoverable. Tracked by https://github.com/microsoft/FluidFramework/issues/28085.
			customMetadata: this.#snapshotCustomMetadata(params),
		});

		addConstraintsToTransaction(this, false, params?.preconditions);
	}

	#unmountTransaction<TSuccessValue, TFailureValue>(
		transactionCallbackStatus:
			| TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
			| VoidTransactionCallbackStatusAlpha
			| void,
		params: RunTransactionParamsAlpha | undefined,
	): TransactionValueResult<TSuccessValue, TFailureValue> | TransactionVoidResult {
		this.#checkNotDisposed();
		const rollback = transactionCallbackStatus?.rollback;
		const value = (
			transactionCallbackStatus as TransactionCallbackStatusAlpha<TSuccessValue, TFailureValue>
		)?.value;

		if (rollback === true) {
			this.popLabelFrame(true);
			this.transaction.abort();
			return value === undefined
				? { success: false }
				: { success: false, value: value as TFailureValue };
		}

		addConstraintsToTransaction(this, true, transactionCallbackStatus?.preconditionsOnRevert);

		this.popLabelFrame(false);
		this.runWithTransactionLabel(() => {
			this.transaction.commit();
		}, params?.label);
		return value === undefined
			? { success: true }
			: { success: true, value: value as TSuccessValue };
	}

	// #endregion UntypedTreeViewAlpha

	// Revision is the revision of the commit, if any, which caused this change.
	#applyInternalChange(change: SharedTreeChange, revision?: RevisionTag): void {
		// Conflicts due to schema will be empty and thus are not applied.
		for (const innerChange of change.changes) {
			if (innerChange.type === "data") {
				const delta = intoDelta(tagChange(innerChange.innerChange, revision));
				this.withCombinedVisitor((visitor) => {
					visitDelta(
						delta,
						visitor,
						this.#removedRoots,
						revision,
						this.#allowGroupedDetaches(),
					);
				});
			} else if (innerChange.type === "schema") {
				// Schema changes from a current to a new schema are expected to be backwards compatible.
				// This guarantees that all data in the forest (which is valid before the schema change)
				// is also valid under the new schema.
				// Note however, that such schema changes may in some cases be rolled back:
				// Case 1: A transaction with a schema change may be aborted.
				// The transaction may have made some data changes that would render some trees invalid
				// under the old schema, but these changes will also be rolled back, thereby putting the forest
				// back in the state before the transaction, which is valid under the original (reinstated) schema.
				// Case 2: A branch with a schema change may be rebased such that the schema change (because
				// of a constraint) is no longer applied.
				// Such a branch may contain data changes that would render some trees invalid under the
				// original schema. These data changes may not necessarily be rolled back.
				// They will however be rebased over the rollback of the schema change. This rebasing will
				// ensure that these data changes are muted if they would render some trees invalid under the
				// original (reinstated) schema.
				const newSchema = innerChange.innerChange.output;
				const telemetryMetrics = getSchemaChangeTelemetryMetrics(
					this.storedSchema,
					newSchema,
					innerChange.innerChange.isRollback,
				);
				this.storedSchema.apply(newSchema);
				this.#logger?.sendTelemetryEvent({
					eventName: CheckoutBase.schemaChangeTelemetryEventName,
					...tagCodeArtifacts({
						details: JSON.stringify({
							...telemetryMetrics,
							isSharedBranch: this.isSharedBranch,
						}),
					}),
				});
			} else {
				fail(0xad1 /* Unknown Shared Tree change type. */);
			}
		}
	}

	readonly #onAncestryTrimmed = (revisions: RevisionTag[]): void => {
		for (const revision of revisions) {
			// A trimmed commit can no longer settle, so its events will never be emitted.
			this.#localCommitEventEmitters.delete(revision);
		}
		// When the branch is trimmed, we can garbage collect any repair data whose latest relevant revision is one of the
		// trimmed revisions.
		// Commits without repair data (such as inserts) need no edit to the forest.
		const hasRepairData = revisions.some(
			(revision) => this.#removedRoots.getRangesLastTouchedByRevision(revision).length > 0,
		);
		if (!hasRepairData) {
			return;
		}
		this.withCombinedVisitor((visitor) => {
			for (const revision of revisions) {
				// Get all the ranges last created or used by the revision before deleting any of them.
				const roots = this.#removedRoots.getRangesLastTouchedByRevision(revision);

				// Get the detached fields for the ranges and delete them from the removed roots.
				for (const { id, count } of roots) {
					destroyDetachedRange(id, count, visitor, this.#removedRoots);
				}
			}
		});
	};

	/**
	 * Adds the forks of `branch` to `CheckoutBase.#liveForks` as they are created, along with their own forks.
	 * @returns A function which stops tracking the forks of `branch`.
	 */
	#trackForks(
		branch: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
	): () => void {
		return branch.events.on("fork", (fork) => {
			this.#liveForks.set(fork, this.#trackForks(fork));
			fork.events.on("dispose", () => this.#liveForks.delete(fork));
		});
	}

	/**
	 * Removes a branch held by a revertible of this checkout from `CheckoutBase.#liveForks`.
	 * @remarks
	 * The history that such a branch needs is retained by `CheckoutBase.#trimHistory`.
	 * Its forks are not tracked: they hold revertibles cloned into this checkout, whose history is also retained,
	 * or into forks of this checkout, which are tracked themselves.
	 */
	#untrackRevertibleBranch(
		branch: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
	): void {
		this.#liveForks.get(branch)?.();
		this.#liveForks.delete(branch);
	}

	/**
	 * Registers `revertible`, which reverts the commit at the head of `branch`, as a revertible of this checkout.
	 * @remarks
	 * The revertible counts toward {@link CheckoutHistoryBound.maxRevertibles}, so registering it may dispose the oldest revertibles.
	 */
	#registerRevertible(
		revision: RevisionTag,
		revertible: RevertibleAlpha,
		branch: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
	): void {
		this.#untrackRevertibleBranch(branch);
		this.#revertibleCommitBranches.set(revision, branch);
		this.#revertibleCommitBranchesVersion++;
		this.#revertibles.set(revision, revertible);
		this.#disposeRevertiblesOverLimit();
	}

	/**
	 * Disposes the oldest revertibles until no more than {@link CheckoutHistoryBound.maxRevertibles} are valid.
	 */
	#disposeRevertiblesOverLimit(): void {
		if (this.#historyBound === undefined) {
			return;
		}
		const beingReverted =
			this.#revisionBeingReverted !== undefined &&
			this.#revertibles.has(this.#revisionBeingReverted)
				? this.#revisionBeingReverted
				: undefined;
		let excess =
			this.#revertibles.size -
			this.#historyBound.maxRevertibles -
			(beingReverted === undefined ? 0 : 1);
		// `#revertibles` iterates in creation order, so the oldest revertibles come first.
		for (const [revision, revertible] of this.#revertibles) {
			if (excess <= 0) {
				break;
			}
			if (revision !== beingReverted) {
				this.#revertiblesDisposedByLimit.add(revertible);
				revertible.dispose();
				excess--;
			}
		}
	}

	/**
	 * Trims the history of this checkout's branch to the commits that its valid revertibles need, if `CheckoutBase.#historyBound` is defined.
	 * @remarks
	 * The oldest commit needed by a revertible (or the head commit, if there are no revertibles) is retained along with all commits after it.
	 * Its parent becomes the new base of the branch's history, and older commits are discarded together with the repair data that only they use.
	 * The history is cut as `EditManager` trims the trunk, and the `ancestryTrimmed` event it emits is handled the same way.
	 *
	 * Must only be called once the head commit has been applied to the forest.
	 * Does nothing while a transaction is in progress, while the edit lock is held, or while `CheckoutBase.#liveForks` is not empty.
	 * The branch of a transaction is a fork, so this also does nothing while a transaction is ending.
	 */
	#trimHistory(): void {
		const trimmer = this.#historyTrimmer;
		if (
			trimmer === undefined ||
			this.#historyBound === undefined ||
			this.disposed ||
			this.#transaction.size > 0 ||
			this.#editLock.isLocked ||
			this.#liveForks.size > 0
		) {
			return;
		}

		const head = this.#transaction.branch.getHead();
		const oldestNeeded = this.#findOldestNeededCommit(head);
		this.#retentionBoundary = {
			head,
			oldestNeeded,
			version: this.#revertibleCommitBranchesVersion,
		};
		if (oldestNeeded === undefined) {
			// A revertible's commit is not in the retained history of this branch, so it is unclear what can be trimmed.
			return;
		}

		const newBase = oldestNeeded.parent as Mutable<GraphCommit<SharedTreeChange>> | undefined;
		if (newBase?.parent === undefined) {
			return;
		}
		const trimmedCommits: Mutable<GraphCommit<SharedTreeChange>>[] = [];
		findAncestor([newBase, trimmedCommits]);
		const trimmedRevisions = trimmedCommits.map((commit) => commit.revision);
		for (const commit of trimmedCommits) {
			commit.wasTrimmed = true;
		}
		// The new base remains reachable as the sentinel commit of the remaining history,
		// so release its change and metadata, which no longer have any use.
		newBase.change = this.#changeFamily.rebaser.compose([]);
		newBase.customMetadata = undefined;
		// Dropping the parent removes all references to the older commits so they can be garbage collected.
		delete newBase.parent;
		// The trim state must be updated before notifying the branches, so that their commit counts are consistent.
		this.#historyBound.trimState.trimmedCommitCount += trimmedRevisions.length;
		trimmer.emit("ancestryTrimmed", trimmedRevisions);
	}

	/**
	 * Finds the oldest commit of the history ending at `head` which is needed by a revertible of this checkout,
	 * or `head` if there are no revertibles.
	 * @returns The commit, or undefined if some commit a revertible needs is not in that history.
	 * @remarks
	 * Reuses `CheckoutBase.#retentionBoundary` when `head` was reached by appending commits to its `head`
	 * and the revertibles have not changed since, so the time taken is proportional to the number of commits appended since then.
	 * Otherwise, searches the history back to the oldest needed commit.
	 */
	#findOldestNeededCommit(
		head: GraphCommit<SharedTreeChange>,
	): GraphCommit<SharedTreeChange> | undefined {
		if (this.#revertibleCommitBranches.size === 0) {
			return head;
		}

		const boundary = this.#retentionBoundary;
		if (boundary?.version === this.#revertibleCommitBranchesVersion) {
			// Commits appended since the boundary was found are not needed by any revertible:
			// every revertible's commit was already in the history (or missing from it) when the boundary was found.
			for (
				let commit: GraphCommit<SharedTreeChange> | undefined = head;
				commit !== undefined;
				commit = commit.parent
			) {
				if (commit === boundary.head) {
					return boundary.oldestNeeded;
				}
			}
		}

		const neededCommits = new Set<GraphCommit<SharedTreeChange>>();
		for (const revertibleBranch of this.#revertibleCommitBranches.values()) {
			neededCommits.add(revertibleBranch.getHead());
		}
		let oldestNeeded = head;
		let remaining = neededCommits.size - (neededCommits.has(oldestNeeded) ? 1 : 0);
		while (remaining > 0) {
			const parent = oldestNeeded.parent;
			if (parent === undefined) {
				return undefined;
			}
			oldestNeeded = parent;
			if (neededCommits.has(oldestNeeded)) {
				remaining--;
			}
		}
		return oldestNeeded;
	}

	@breakingMethod
	private withCombinedVisitor(fn: (visitor: DeltaVisitor) => void): void {
		const anchorVisitor = this.forest.anchors.acquireVisitor();
		const combinedVisitor = combineVisitors([this.forest.acquireVisitor(), anchorVisitor]);
		fn(combinedVisitor);
		combinedVisitor.free();
	}

	#checkNotDisposed(usageError?: string): void {
		this.breaker.use();
		if (this.disposed) {
			if (usageError !== undefined) {
				throw new UsageError(usageError);
			}
			fail(0x911 /* Invalid operation on a disposed TreeCheckout */);
		}
	}

	/**
	 * Validates metadata for alpha initialization without starting a transaction.
	 * @remarks
	 * Reuses transaction metadata's edit guard and JSON normalization so invalid input can be rejected before content preparation.
	 * @param options - Options containing the metadata to read and snapshot.
	 * @returns A JSON-normalized copy of the metadata, or `undefined` if none was supplied.
	 */
	@throwIfBroken
	public snapshotCustomMetadata(
		options: { readonly customMetadata?: JsonCompatibleReadOnlyObject } | undefined,
	): JsonCompatibleReadOnlyObject | undefined {
		this.#checkNotDisposed();
		return this.#snapshotCustomMetadata(options);
	}

	/**
	 * Reads and snapshots metadata under the edit lock, since getters and serialization hooks can run application code.
	 */
	#snapshotCustomMetadata(
		options: { readonly customMetadata?: JsonCompatibleReadOnlyObject } | undefined,
	): JsonCompatibleReadOnlyObject | undefined {
		const editLock = this.#editLock;
		const wasLocked = editLock.isLocked;
		if (!wasLocked) {
			editLock.lock("custom metadata evaluation");
		}
		try {
			return snapshotCustomMetadata(options?.customMetadata);
		} finally {
			// Preserve an outer lock, including its original error reason.
			if (!wasLocked) {
				editLock.unlock();
			}
		}
	}

	/**
	 * Creates a {@link RevertibleAlpha} object that can undo a specific change in the tree's history.
	 * Revision must exist in the given {@link CheckoutBase}'s branch.
	 *
	 * @param revision - The revision tag identifying the change to be made revertible.
	 * @param kind - The {@link CommitKind} that produced this revertible (e.g., Default, Undo, Redo).
	 * @param checkout - The {@link CheckoutBase} instance this revertible belongs to.
	 * @param onRevertibleDisposed - Callback function that will be called when the revertible is disposed.
	 * @param labelTree - The {@link LabelTree} (if any) active when the original commit was produced.
	 * The revert commit inherits these labels so that commits and their reverts can be associated.
	 * @returns A {@link RevertibleAlpha} object.
	 */
	#createRevertible(
		revision: RevisionTag,
		kind: CommitKind,
		checkout: CheckoutBase,
		onRevertibleDisposed: ((revertible: RevertibleAlpha) => void) | undefined,
		labelTree: LabelTree | undefined,
	): RevertibleAlpha {
		const commitBranches = checkout.#revertibleCommitBranches;

		const revertible: RevertibleAlpha = {
			get status(): RevertibleStatus {
				const revertibleCommit = commitBranches.get(revision);
				return revertibleCommit === undefined
					? RevertibleStatus.Disposed
					: RevertibleStatus.Valid;
			},
			revert: (releaseOrOptions: boolean | RevertOptionsAlpha = true) => {
				if (revertible.status === RevertibleStatus.Disposed) {
					if (checkout.#revertiblesDisposedByLimit.has(revertible)) {
						throw new UsageError(
							`Unable to revert a revertible that was disposed because more than ${checkout.#historyBound?.maxRevertibles} revertibles were valid (see "maxRevertibles").`,
						);
					}
					throw new UsageError("Unable to revert a revertible that has been disposed.");
				}

				const options =
					typeof releaseOrOptions === "boolean"
						? { dispose: releaseOrOptions }
						: releaseOrOptions;
				const disposeAfterRevert = options.dispose ?? true;
				checkout.#revisionBeingReverted = disposeAfterRevert ? revision : undefined;
				let revertMetrics: RevertMetrics;
				try {
					revertMetrics = checkout.#revertRevertible(
						revision,
						kind,
						labelTree,
						checkout.#snapshotCustomMetadata(options),
					);
				} finally {
					checkout.#revisionBeingReverted = undefined;
				}
				checkout.#logger?.sendTelemetryEvent({
					eventName: CheckoutBase.revertTelemetryEventName,
					...revertMetrics,
				});

				if (disposeAfterRevert) {
					revertible.dispose();
				}
			},
			clone: (targetView: UntypedTreeView) => {
				// TODO:#23442: When a revertible is cloned for a forked branch, optimize to create a fork of a revertible branch once per revision NOT once per revision per checkout.
				const targetCheckout = getCheckout(targetView);

				const revertibleBranch = this.#revertibleCommitBranches.get(revision);
				if (revertibleBranch === undefined) {
					throw new UsageError("Unable to clone a revertible that has been disposed.");
				}

				const commitToRevert = revertibleBranch.getHead();
				const branchHead = targetCheckout.#transaction.branch.getHead();

				if (isAncestor(commitToRevert, branchHead, true) === false) {
					throw new UsageError(
						"Cannot clone revertible for a commit that is not present on the given branch.",
					);
				}

				const clone = this.#createRevertible(
					revision,
					kind,
					targetCheckout,
					onRevertibleDisposed,
					labelTree,
				);
				// A clone into a checkout which already has a revertible for this commit shares that revertible's registration,
				// so reverting or disposing either disposes both.
				if (!targetCheckout.#revertibleCommitBranches.has(revision)) {
					targetCheckout.#registerRevertible(revision, clone, revertibleBranch.fork());
				}
				return clone;
			},
			dispose: () => {
				if (revertible.status === RevertibleStatus.Disposed) {
					throw new UsageError(
						"Unable to dispose a revertible that has already been disposed.",
					);
				}
				checkout.#disposeRevertible(revision);
				onRevertibleDisposed?.(revertible);
			},
		};

		return revertible;
	}

	// For the new TreeViewAlpha API
	public viewWith<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
	): SchematizingSimpleTreeView<TRoot>;

	// For the old TreeView API
	public viewWith<TRoot extends ImplicitFieldSchema>(
		config: TreeViewConfiguration<TRoot>,
	): TreeView<TRoot>;

	public viewWith<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
	): SchematizingSimpleTreeView<TRoot> {
		return this.viewWithInternal(config);
	}

	/**
	 * Creates a schematized view of this checkout.
	 * @param config - The schema and behavior configuration for the view.
	 * @param disposeCheckoutOnViewDispose - Whether disposing the view also disposes this checkout.
	 * Defaults to this checkout's {@link CheckoutBase.disposesWithView} policy.
	 * @remarks
	 * Extends {@link ViewableTree.viewWith} to include the `disposeCheckoutOnViewDispose` parameter.
	 */
	@throwIfBroken
	public viewWithInternal<TRoot extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		config: TreeViewConfiguration<ReadSchema<TRoot>>,
		disposeCheckoutOnViewDispose?: boolean,
	): SchematizingSimpleTreeView<TRoot> {
		this.#checkNotDisposed("The checkout has already been disposed and cannot create a view.");
		const view = new SchematizingSimpleTreeView(
			this,
			config,
			createNodeIdentifierManager(this.idCompressor),
			() => {
				this.#views.delete(view);
			},
			disposeCheckoutOnViewDispose,
		);
		this.#views.add(view);
		return view;
	}

	public get rootEvents(): Listenable<AnchorSetRootEvents> {
		return this.forest.anchors.events;
	}

	public get editor(): ISharedTreeEditor {
		this.#checkNotDisposed();
		return this.#editLock.editor;
	}

	public locate(anchor: Anchor): AnchorNode | undefined {
		this.#checkNotDisposed();
		return this.forest.anchors.locate(anchor);
	}

	public get transaction(): TreeTransactor {
		return this.#transaction;
	}
	/**
	 * The {@link Transactor} for this checkout.
	 * @remarks In the context of a checkout, transactions allow edits to be batched into atomic units.
	 * Edits made during a transaction will update the local state of the tree immediately, but will be squashed into a single edit when the transaction is committed.
	 * If the transaction is aborted, the local state will be reset to what it was before the transaction began.
	 * Transactions may nest, meaning that a transaction may be started while a transaction is already ongoing.
	 *
	 * To avoid updating observers of the view state with intermediate results during a transaction,
	 * use {@link ITreeCheckout#fork} and {@link ISharedTreeFork#merge}.
	 */
	#transaction: SquashingTransactionStack<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	>;

	public abstract fork(): CheckoutBase;

	/**
	 * Forks this checkout using the supplied factory.
	 *
	 * @remarks
	 * Allows subclasses to reuse checkout cloning and validation.
	 * By default, the fork has its own branch, stored schema, forest, and repair data.
	 * Broken-state validation applies here so subclass fork entry points cannot bypass it.
	 *
	 * @param checkoutFactory - Creates the forked checkout from its cloned components and policies.
	 * Receives {@link TreeCheckoutOptions} with a local branch and no finalized-history override.
	 */
	@throwIfBroken
	public forkWith<T extends CheckoutBase>(
		checkoutFactory: (options: TreeCheckoutOptions) => T,
	): T {
		this.#checkNotDisposed(
			"The parent branch has already been disposed and can no longer create new branches.",
		);
		// Branching after an unfinished transaction would expose the application to a state where its invariants may be violated.
		if (this.transaction.size > 0) {
			throw new UsageError("A view cannot be forked while it has a pending transaction.");
		}

		const branch = this.#transaction.branch.fork();
		const storedSchema = this.storedSchema.clone();
		const forkBreaker = new Breakable("TreeCheckout", this.#logger);
		const forest = this.forest.clone(storedSchema, forkBreaker);
		const checkout = checkoutFactory({
			branch,
			isSharedBranch: false,
			changeFamily: this.#changeFamily,
			storedSchema,
			forest,
			mintRevisionTag: this.#mintRevisionTag,
			revisionTagCodec: this.#revisionTagCodec,
			idCompressor: this.idCompressor,
			jsonValidator: this.#jsonValidator,
			removedRoots: this.#removedRoots.clone(),
			allowGroupedDetaches: this.#allowGroupedDetaches,
		});
		this.#events.emit("fork", checkout);
		return checkout;
	}

	#checkCanSwitchBranch(): void {
		this.#editLock.checkUnlocked("Switching branches");
		assert(
			this.#transaction.size === 0,
			0xc55 /* Cannot switch branches during a transaction */,
		);
		if (this.isSharedBranch) {
			throw new UsageError(
				"Cannot switch a view away from a shared branch. Consider forking first.",
			);
		}
	}

	protected switchBranchInternal(
		branch: SharedTreeBranch<
			SharedTreeEditBuilder,
			SharedTreeChange,
			SharedTreeChangeProcessingContext
		>,
	): void {
		this.#checkCanSwitchBranch();
		const diff = diffHistories(
			this.#changeFamily.rebaser,
			this.#transaction.branch.getHead(),
			branch.getHead(),
			this.#mintRevisionTag,
		);

		this.#unregisterFromBranchEvents();

		this.#transaction = this.#createTransactionStack(branch);
		this.#branch = branch;
		this.#branchHistory = undefined;
		this.disposeLocations();
		this.#locationRevisionSource = undefined;
		this.#editLock = new EditLock(this.#transaction.activeBranchEditor);
		this.#registerForBranchEvents();

		// TODO: Rework eventing
		this.#applyInternalChange(diff);
		this.#events.emit("afterBatch");
	}

	protected rewindToInternal(
		revisionString: string,
		switchBranch: (branch: CheckoutBase["mainBranch"]) => void,
	): void {
		this.#checkNotDisposed("The branch has already been disposed and cannot be rewound.");
		if (this.#transaction.size > 0) {
			throw new UsageError("Rewinding is not supported during transactions.");
		}
		const revision = this.idCompressor.tryRecompress(revisionString as StableId);
		if (revision === undefined) {
			throw new UsageError(`Unrecognized revision id: ${revisionString}`);
		}
		const targetCommit = findAncestor(
			this.#transaction.branch.getHead(),
			(commit) => commit.revision === revision,
		);
		if (targetCommit === undefined) {
			throw new UsageError(`No commit found with revision: ${revisionString}`);
		}
		this.#checkCanSwitchBranch();
		this.breaker.run(() => {
			const oldBranch = this.#transaction.branch;
			switchBranch(oldBranch.fork(targetCommit));
			oldBranch.dispose();
		});
	}

	public revertTo(revisionString: string, options?: RevertToOptionsAlpha): void {
		const customMetadata = this.#snapshotCustomMetadata(options);
		this.#revertToCommit(revisionString, undefined, customMetadata);
	}

	#revertToCommit(
		revisionString: string,
		path: GraphCommit<SharedTreeChange>[] | undefined,
		customMetadata: JsonCompatibleReadOnlyObject | undefined,
	): void {
		this.#checkNotDisposed(
			"The branch has already been disposed and prior revisions cannot be reverted to.",
		);
		this.#editLock.checkUnlocked("Reverting to a revision");
		if (this.#transaction.size > 0) {
			throw new UsageError("Reverting to a revision is not supported during transactions.");
		}
		const revision = this.idCompressor.tryRecompress(revisionString as StableId);
		if (revision === undefined) {
			throw new UsageError(`Unrecognized revision id: ${revisionString}`);
		}
		let commitsToUndo = path;
		if (commitsToUndo === undefined) {
			const pathResult = this.#tryGetRevertPath(revision);
			if (pathResult.type === "schemaChange") {
				throw new UsageError(
					`Cannot revert to revision ${revisionString} because the schema changed at intermediate commit ${pathResult.revision}.`,
				);
			} else if (pathResult.type === "targetNotFound") {
				throw new UsageError(`No commit found with revision: ${revisionString}`);
			}
			commitsToUndo = pathResult.commitsToUndo;
		}
		if (!hasSome(commitsToUndo)) {
			return; // The target commit is already the head of the branch, so there is nothing to revert.
		}
		const revisionForInvert = this.#mintRevisionTag();
		const toUndo = this.#changeFamily.rebaser.compose(commitsToUndo);
		const inverse = this.#changeFamily.rebaser.ensureCompatibility(
			this.#changeFamily.rebaser.invert(makeAnonChange(toUndo), false, revisionForInvert),
		);
		this.#transaction.branch.apply(
			tagChange(inverse, revisionForInvert),
			CommitKind.Default,
			toMetadataTree(customMetadata),
		);
	}

	/**
	 * Returns a result containing the commits after the target commit, from oldest to newest.
	 * If a schema change is encountered before reaching the target commit, the result identifies that commit.
	 * Otherwise, the result indicates that the target commit was not found.
	 */
	#tryGetRevertPath(
		revision: RevisionTag,
	):
		| { readonly type: "success"; readonly commitsToUndo: GraphCommit<SharedTreeChange>[] }
		| { readonly type: "schemaChange"; readonly revision: StableId }
		| { readonly type: "targetNotFound" } {
		const commitsToUndo: GraphCommit<SharedTreeChange>[] = [];
		let schemaChangeRevision: StableId | undefined;
		if (
			findAncestor([this.#transaction.branch.getHead(), commitsToUndo], (commit) => {
				if (commit.revision === revision) {
					return true;
				}
				if (hasSchemaChange(commit.change)) {
					assert(
						commit.revision !== "root",
						0xd4f /* Unexpected schema change in root commit */,
					);
					schemaChangeRevision = this.idCompressor.decompress(commit.revision);
					return true;
				}
				return false;
			}) === undefined
		) {
			return { type: "targetNotFound" };
		}
		return schemaChangeRevision === undefined
			? { type: "success", commitsToUndo }
			: { type: "schemaChange", revision: schemaChangeRevision };
	}

	#rebase(view: UntypedTreeView): void {
		const checkout = getCheckout(view);
		this.#checkNotDisposed(
			"The target branch of the rebase has been disposed and cannot be rebased.",
		);
		checkout.#checkNotDisposed(
			"The source branch of the rebase has been disposed and cannot be rebased.",
		);
		this.#editLock.checkUnlocked("Rebasing");

		if (this.transaction.size > 0) {
			throw new UsageError(
				"Views cannot be rebased onto a view that has a pending transaction.",
			);
		}
		if (checkout.transaction.size > 0) {
			throw new UsageError("A view cannot be rebased while it has a pending transaction.");
		}

		assert(
			!checkout.isSharedBranch,
			0xa5d /* Shared branches cannot be rebased onto another branch. */,
		);

		checkout.#transaction.branch.rebaseOnto(this.#transaction.branch);
	}

	public rebaseOnto(view: UntypedTreeView): void {
		getCheckout(view).#rebase(this);
	}

	public isMissingEditsFrom(view: UntypedTreeView): boolean {
		const viewCheckout = getCheckout(view);
		const targetPath: GraphCommit<unknown>[] = [];
		const ancestor = findCommonAncestor(this.mainBranch.getHead(), [
			viewCheckout.mainBranch.getHead(),
			targetPath,
		]);
		if (ancestor === undefined) {
			throw new UsageError("Branches do not share a common ancestor.");
		}
		return targetPath.length > 0;
	}

	public computeNetChangeIfRebasedOnto(
		view: UntypedTreeView,
	): JsonCompatibleReadOnly | undefined {
		const viewCheckout = getCheckout(view);
		const target = viewCheckout.#transaction.branch.getHead();
		const rebased = rebaseBranch(
			this.#mintRevisionTag,
			this.#changeFamily,
			this.#transaction.branch.getHead(),
			target,
			target,
		);

		if (rebased.sourceChange === undefined) {
			return undefined;
		}
		const revision = this.#mintRevisionTag();
		return this.#serializedChangeCodec.encode(
			{ change: { change: rebased.sourceChange, revision } },
			{ idCompressor: this.idCompressor },
		);
	}

	public merge(view: UntypedTreeView): void;
	public merge(view: UntypedTreeView, disposeMerged: boolean): void;
	public merge(view: UntypedTreeView, disposeMerged = true): void {
		const checkout = getCheckout(view);
		this.#checkNotDisposed(
			"The target branch of the merge has been disposed and cannot be merged.",
		);
		checkout.#checkNotDisposed(
			"The source branch of the merge has been disposed and cannot be merged.",
		);
		this.#editLock.checkUnlocked("Merging");
		if (this.transaction.size > 0) {
			throw new UsageError(
				"Views cannot be merged into a view while it has a pending transaction.",
			);
		}
		if (checkout.transaction.size > 0) {
			throw new UsageError(
				"Views with an open transaction cannot be merged into another view.",
			);
		}
		this.#transaction.branch.merge(checkout.#transaction.branch);
		if (disposeMerged && !checkout.isSharedBranch) {
			// Dispose the merged checkout unless it is a shared branch.
			checkout[disposeSymbol]();
		}
	}

	public updateSchema(newSchema: TreeStoredSchema, allowNonSupersetSchema?: true): void {
		this.#checkNotDisposed();
		this.#editLock.checkUnlocked("Updating the schema");
		if (allowNonSupersetSchema !== true) {
			assert(
				allowsRepoSuperset(defaultSchemaPolicy, this.storedSchema.clone(), newSchema),
				0xbe6 /* New schema must allow all documents allowed by old schema */,
			);
		}
		this.editor.schema.setStoredSchema(this.storedSchema.clone(), newSchema);
	}

	public dispose(): void {
		this.#editLock.checkUnlocked("Disposing a view");
		this[disposeSymbol]();
	}

	public [disposeSymbol](): void {
		this.#checkNotDisposed(
			"The branch has already been disposed and cannot be disposed again.",
		);
		this.disposed = true;
		this.#transaction.branch.dispose();
		this.#transaction.dispose();
		this.#purgeRevertibles();
		for (const view of this.#views) {
			view.dispose();
		}
		this.#events.emit("dispose");
		this.#branchHistory = undefined;
		this.disposeLocations();
	}

	public getRemovedRoots(): [string | number | undefined, number, JsonableTree][] {
		this.#assertNoUntrackedRoots();
		const trees: [string | number | undefined, number, JsonableTree][] = [];
		const cursor = this.forest.allocateCursor("getRemovedRoots");
		for (const { id, root, index } of expandDetachedFieldRanges(this.#removedRoots.ranges())) {
			const parentField = this.#removedRoots.toFieldKey(root);
			this.forest.moveCursorToPath(
				{ parent: undefined, parentField, parentIndex: index },
				cursor,
			);
			const tree = jsonableTreeFromCursor(cursor);
			// This method is used for tree consistency comparison.
			const { major, minor } = id;
			const finalizedMajor =
				major === undefined ? major : this.#revisionTagCodec.encode(major);
			trees.push([finalizedMajor, minor, tree]);
		}
		cursor.free();
		return trees;
	}

	/**
	 * This must be called on the root/main checkout after loading from a summary.
	 * @remarks This pattern is necessary because the EditManager skips the normal process of applying commits to branches when loading a summary.
	 * Instead, it simply {@link SharedTreeBranch#setHead | mutates} the branches directly which does not propagate the typical events throughout the rest of the system.
	 */
	public load(): void {
		// Set the tip revision as the latest relevant revision for any removed roots that are loaded from a summary - this allows them to be garbage collected later.
		// When a load happens, the head of the trunk and the head of the local/main branch must be the same (this is enforced by SharedTree).
		this.#removedRoots.setRevisionsForLoadedData(this.#transaction.branch.getHead().revision);
		// The content of the checkout (e.g. the forest) has (maybe) changed, so fire an afterBatch event.
		this.#events.emit("afterBatch");
	}

	#purgeRevertibles(): void {
		for (const revertible of this.#revertibles.values()) {
			revertible.dispose();
		}
	}

	#disposeRevertible(revision: RevisionTag): void {
		this.#revertibleCommitBranches.get(revision)?.dispose();
		if (this.#revertibleCommitBranches.delete(revision)) {
			this.#revertibleCommitBranchesVersion++;
		}
		this.#revertibles.delete(revision);
	}

	#revertRevertible(
		revision: RevisionTag,
		kind: CommitKind,
		labelTree: LabelTree | undefined,
		customMetadata: JsonCompatibleReadOnlyObject | undefined,
	): RevertMetrics {
		this.#editLock.checkUnlocked("Reverting a commit");
		if (this.transaction.size > 0) {
			throw new UsageError("Undo is not yet supported during transactions.");
		}

		const revertibleBranch = this.#revertibleCommitBranches.get(revision);
		assert(revertibleBranch !== undefined, 0x7cc /* expected to find a revertible commit */);
		const commitToRevert = revertibleBranch.getHead();
		const revisionForInvert = this.#mintRevisionTag();

		let change = tagChange(
			this.#changeFamily.rebaser.ensureCompatibility(
				this.#changeFamily.rebaser.invert(commitToRevert, false, revisionForInvert),
			),
			revisionForInvert,
		);

		const headCommit = this.#transaction.branch.getHead();
		// Rebase the inverted change onto any commits that occurred after the undoable commits.
		if (commitToRevert !== headCommit) {
			// The inverse may be rebased over newer commits which (despite being present in the history)
			// have no net effect on the document state (e.g. an edit plus its undo).
			// In that case, a no-change constraint should not be violated during rebase.
			const diff = diffHistories(
				this.#changeFamily.rebaser,
				commitToRevert,
				headCommit,
				this.#mintRevisionTag,
			);
			const ignoreNoChangeViolation = !sharedTreeChangeHasApplicationFacingChanges(diff);

			change = tagChange(
				rebaseChange(
					this.#changeFamily,
					change,
					commitToRevert,
					headCommit,
					this.#mintRevisionTag,
					ignoreNoChangeViolation,
				).change,
				revisionForInvert,
			);
		}

		// Derive some stats about the reversion to return to the caller.
		// This must read the history before the revert is applied: applying it can trim that history.
		let revertAge = 0;
		let currentCommit = headCommit;
		while (commitToRevert.revision !== currentCommit.revision) {
			revertAge++;

			const parentCommit = currentCommit.parent;
			assert(parentCommit !== undefined, 0x9a9 /* expected to find a parent commit */);
			currentCommit = parentCommit;
		}

		// Install the original commit's label tree so the revert commit's metadata inherits
		// the same labels. Reusing the captured tree (rather than wrapping it) ensures
		// revert-of-revert does not introduce new nesting.
		const previousLabelTreeNode = this.#labelTreeNode;
		this.#labelTreeNode = labelTree;
		try {
			this.#transaction.branch.apply(
				change,
				kind === CommitKind.Default || kind === CommitKind.Redo
					? CommitKind.Undo
					: CommitKind.Redo,
				toMetadataTree(customMetadata),
			);
		} finally {
			this.#labelTreeNode = previousLabelTreeNode;
		}

		return { age: revertAge };
	}

	#assertNoUntrackedRoots(): void {
		const cursor = this.forest.getCursorAboveDetachedFields();
		const rootFields = new Set([rootFieldKey]);
		for (const { root } of this.#removedRoots.ranges()) {
			rootFields.add(this.#removedRoots.toFieldKey(root));
		}

		if (!cursor.firstField()) {
			return;
		}

		do {
			const field = cursor.getFieldKey();
			assert(
				rootFields.has(field),
				0xa22 /* Forest has a root field which is unknown to the detached field index */,
			);

			rootFields.delete(field);
		} while (cursor.nextField());
	}

	/**
	 * `true` iff the given branch change event is due to a remote change
	 */
	#isRemoteChangeEvent(event: SharedTreeBranchChange<SharedTreeChange>): boolean {
		return (
			// Remote changes are only ever applied to shared branches
			this.isSharedBranch &&
			// Remote changes are applied to the branch by rebasing it onto the trunk.
			// No other rebases are allowed on shared branches, so we can use this to detect remote changes.
			event.type === "rebase"
		);
	}

	// #region Commit Validation

	/** Used to maintain the contract of {@link onCommitValid}(). */
	readonly #validatedCommits = new WeakMap<
		GraphCommit<SharedTreeChange>,
		((commit: GraphCommit<SharedTreeChange>) => void)[] | true
	>();

	/**
	 * Registers a function to be called when the given commit is validated.
	 * @remarks A commit is validated by the checkout after it has been applied to the checkout's state (e.g. it has an effect on the forest).
	 * If the commit applies successfully (i.e. it does not raise any unexpected errors), the commit is considered valid and the registered function is called.
	 * If the commit does not apply successfully (because it causes an unexpected error), the function is not called (and the checkout will left in an error state).
	 *
	 * If the commit has already been validated when this function is called, the function is called immediately and this function returns `true`.
	 * Otherwise, the function is registered to be called later and this function returns `false`.
	 */
	public onCommitValid(
		commit: GraphCommit<SharedTreeChange>,
		fn: (commit: GraphCommit<SharedTreeChange>) => void,
	): boolean {
		const validated = getOrCreate(this.#validatedCommits, commit, () => []);
		if (validated === true) {
			fn(commit);
			return true;
		}

		validated.push(fn);
		return false;
	}

	/** Mark the given commit as "validated" according to the contract of {@link onCommitValid}(). */
	#validateCommit(commit: GraphCommit<SharedTreeChange>): void {
		const validated = getOrCreate(this.#validatedCommits, commit, () => []);
		if (validated !== true) {
			for (const fn of validated) {
				fn(commit);
			}
			this.#validatedCommits.set(commit, true);
		}
	}

	// #endregion Commit Validation

	// #region Enrichment

	/**
	 * Statistics about enrichment operations performed by this checkout.
	 * Used for testing. May be used for telemetry in the future.
	 * The performance cost of maintaining this information is negligible.
	 */
	readonly #enrichmentStats: {
		batches: number;
		diffs: number;
		commitsEnriched: number;
		refreshers: number;
		forks: number;
		applied: number;
	} = { batches: 0, diffs: 0, commitsEnriched: 0, refreshers: 0, forks: 0, applied: 0 };

	public resetEnrichmentStats(): void {
		this.#enrichmentStats.batches = 0;
		this.#enrichmentStats.diffs = 0;
		this.#enrichmentStats.commitsEnriched = 0;
		this.#enrichmentStats.refreshers = 0;
		this.#enrichmentStats.forks = 0;
		this.#enrichmentStats.applied = 0;
	}

	public getEnrichmentStats(): {
		batches: number;
		diffs: number;
		commitsEnriched: number;
		refreshers: number;
		forks: number;
		applied: number;
	} {
		return { ...this.#enrichmentStats };
	}

	public enrich(
		context: GraphCommit<SharedTreeChange>,
		changes: readonly TaggedChange<SharedTreeChange>[],
		forceValidation: boolean,
	): SharedTreeChange[] {
		if (!hasSome(changes)) {
			return [];
		}
		this.#enrichmentStats.batches += 1;
		const enricher = new SharedTreeChangeEnricher(
			this.forest,
			this.#removedRoots,
			this.storedSchema,
			this.idCompressor,
			() => (this.#enrichmentStats.commitsEnriched += 1),
			() => (this.#enrichmentStats.refreshers += 1),
			() => (this.#enrichmentStats.forks += 1),
			() => (this.#enrichmentStats.applied += 1),
			this.#allowGroupedDetaches(),
		);
		// This `lastCommitApplied` may be on the main branch or on a transaction branch.
		// In either case, it is crucial that the state of the forest & detached field index reflects all changes up to and including this commit.
		const lastCommitApplied = this.#transaction.activeBranch.getHead();
		if (context !== lastCommitApplied) {
			enricher.enqueueChange(() => {
				this.#enrichmentStats.diffs += 1;
				const diff = diffHistories(
					this.#changeFamily.rebaser,
					lastCommitApplied,
					context,
					this.#mintRevisionTag,
				);
				return makeAnonChange(diff);
			});
		}
		const enrichedChanges: SharedTreeChange[] = [];
		for (const change of changes) {
			const enrichedChange = enricher.enrich(change.change);
			enrichedChanges.push(enrichedChange);
			// We could either apply the original or the enriched change: either should allow subsequent changes to be enriched correctly.
			// We choose to apply the enriched change in order to more closely replicate what a peer will experience (assuming no concurrent changes).
			// This makes it more likely that we'll detect a bug in the enrichment logic.
			// Note that enqueueing the change does not guarantee that it will be applied unless `forceValidation` is enabled.
			enricher.enqueueChange(tagChange(enrichedChange, change.revision));
		}
		if (forceValidation) {
			// Ensure that all changes can be applied successfully.
			// This is useful for catching bugs in the enrichment logic and in the rebasing logic that may have been involved in producing the changes.
			// Note that we cannot guarantee that the enriched change will be applied successfully even in the absence of concurrent changes,
			// because the checkout state we are applying this enriched change to was derived from the state of the checkout, which may be different from that of a peer.
			enricher.purgeChangeQueue();
		}
		enricher[disposeSymbol]();
		return enrichedChanges;
	}

	public get mainBranch(): SharedTreeBranch<
		SharedTreeEditBuilder,
		SharedTreeChange,
		SharedTreeChangeProcessingContext
	> {
		return this.#transaction.branch;
	}

	// #endregion Enrichment
}

/**
 * A checkout that supports switching its underlying branch.
 */
export class TreeCheckout extends CheckoutBase implements UntypedTreeViewAlpha {
	public override fork(): TreeCheckout {
		return this.forkWith((options) => new TreeCheckout(options));
	}

	public override isView(): this is UntypedTreeViewAlpha {
		return true;
	}

	public switchBranch(branch: CheckoutBase["mainBranch"]): void {
		this.switchBranchInternal(branch);
	}

	@throwIfBroken
	public rewindTo(revisionString: string): void {
		this.rewindToInternal(revisionString, (branch) => this.switchBranch(branch));
	}
}

function getSchemaChangeTelemetryMetrics(
	oldSchema: TreeStoredSchema,
	newSchema: TreeStoredSchema,
	isInverse: boolean,
): {
	changeKind: "initialize" | "upgrade" | "restriction" | "rollback";
	isInverse: boolean;
	oldNodeSchemaCount: number;
	newNodeSchemaCount: number;
	addedNodeSchemaCount: number;
	removedNodeSchemaCount: number;
	rootFieldKindChanged: boolean;
	oldRootAllowedTypeCount: number;
	newRootAllowedTypeCount: number;
} {
	let addedNodeSchemaCount = 0;
	for (const identifier of newSchema.nodeSchema.keys()) {
		if (!oldSchema.nodeSchema.has(identifier)) {
			addedNodeSchemaCount++;
		}
	}

	let removedNodeSchemaCount = 0;
	for (const identifier of oldSchema.nodeSchema.keys()) {
		if (!newSchema.nodeSchema.has(identifier)) {
			removedNodeSchemaCount++;
		}
	}

	return {
		changeKind: isInverse
			? "rollback"
			: schemaDataIsEmpty(oldSchema)
				? "initialize"
				: allowsRepoSuperset(defaultSchemaPolicy, oldSchema, newSchema)
					? "upgrade"
					: "restriction",
		isInverse,
		oldNodeSchemaCount: oldSchema.nodeSchema.size,
		newNodeSchemaCount: newSchema.nodeSchema.size,
		addedNodeSchemaCount,
		removedNodeSchemaCount,
		rootFieldKindChanged: oldSchema.rootFieldSchema.kind !== newSchema.rootFieldSchema.kind,
		oldRootAllowedTypeCount: oldSchema.rootFieldSchema.types.size,
		newRootAllowedTypeCount: newSchema.rootFieldSchema.types.size,
	};
}

/**
 * A helper class that assists {@link CheckoutBase} in preventing functionality from being used while the tree is in the middle of being edited.
 */
class EditLock {
	/**
	 * Edits the tree by calling the methods of the editor passed into the {@link EditLock} constructor.
	 * @remarks Edits will throw an error if the lock is currently locked.
	 */
	public readonly editor: ISharedTreeEditor;
	/**
	 * The current status of the lock.
	 * The `reason` string will be included in the error message if an attempt is made to edit the tree while the lock is held.
	 */
	#status:
		| { readonly isLocked: false }
		| { readonly isLocked: true; readonly reason: string } = { isLocked: false };

	public get isLocked(): boolean {
		return this.#status.isLocked;
	}

	/**
	 * @param editor - an editor which will be used to create a new editor that is monitored to determine if any changes are happening to the tree.
	 * Use {@link EditLock.editor} in place of the original editor to ensure that changes are monitored.
	 */
	public constructor(editor: ISharedTreeEditor) {
		const checkLock = (): void => this.checkUnlocked("Editing the tree");
		this.editor = {
			get schema() {
				return editor.schema;
			},
			valueField(...fieldArgs) {
				const valueField = editor.valueField(...fieldArgs);
				return {
					set(...editArgs) {
						checkLock();
						valueField.set(...editArgs);
					},
				};
			},
			optionalField(...fieldArgs) {
				const optionalField = editor.optionalField(...fieldArgs);
				return {
					set(...editArgs) {
						checkLock();
						optionalField.set(...editArgs);
					},
				};
			},
			sequenceField(...fieldArgs) {
				const sequenceField = editor.sequenceField(...fieldArgs);
				return {
					insert(...editArgs) {
						checkLock();
						sequenceField.insert(...editArgs);
					},
					remove(...editArgs) {
						checkLock();
						sequenceField.remove(...editArgs);
					},
				};
			},
			move(...moveArgs) {
				checkLock();
				editor.move(...moveArgs);
			},
			addNodeExistsConstraint(path) {
				editor.addNodeExistsConstraint(path);
			},
			addNodeExistsConstraintOnRevert(path) {
				editor.addNodeExistsConstraintOnRevert(path);
			},
			addNoChangeConstraint() {
				editor.addNoChangeConstraint();
			},
			addNoChangeConstraintOnRevert() {
				editor.addNoChangeConstraintOnRevert();
			},
		};
	}

	/**
	 * Prevent further changes from being made to {@link EditLock.editor} until {@link EditLock.unlock} is called.
	 * @param reason - A string describing why the lock is being acquired. This will be included in the error message if an attempt is made to edit while the lock is held.
	 * @remarks May only be called when the lock is not already locked.
	 */
	public lock(reason: string): void {
		if (this.#status.isLocked) {
			debugger;
		}
		assert(!this.#status.isLocked, 0xaa7 /* Checkout has already been locked */);
		this.#status = { isLocked: true, reason };
	}

	/**
	 * Throws an error if the lock is currently locked.
	 * @param action - The current action being performed by the user.
	 * This must start with a capital letter, as it shows up as the first part of the error message and we want it to look nice.
	 */
	public checkUnlocked<T extends string>(action: T extends Capitalize<T> ? T : never): void {
		if (this.#status.isLocked) {
			throw new UsageError(`${action} is forbidden during ${this.#status.reason}`);
		}
	}

	/**
	 * Allow changes to be made to {@link EditLock.editor} again.
	 * @remarks May only be called when the lock is currently locked.
	 */
	public unlock(): void {
		assert(this.#status.isLocked, 0xaa8 /* Checkout has not been locked */);
		this.#status = { isLocked: false };
	}
}

function verboseFromCursor(
	reader: ITreeCursor,
	schema: ReadonlyMap<TreeNodeSchemaIdentifier, TreeNodeStoredSchema>,
): VerboseTree {
	const fields = customFromCursorStored(reader, schema, verboseFromCursor);
	const nodeSchema =
		schema.get(reader.type) ?? fail(0xac9 /* missing schema for type in cursor */);
	if (nodeSchema instanceof LeafNodeStoredSchema) {
		return fields as CustomTreeValue;
	}

	return {
		type: reader.type,
		fields: fields as CustomTreeNode<IFluidHandle>,
	};
}

/**
 * Whether the change contains any application-facing changes.
 *
 * @param change - The change to analyze.
 * @returns True if the change contains any schema changes or any field changes (either in the document tree or in detached trees), false otherwise.
 */
function sharedTreeChangeHasApplicationFacingChanges(change: SharedTreeChange): boolean {
	for (const inner of change.changes) {
		if (inner.type === "schema") {
			return true;
		}
		const delta = intoDelta(tagChange(inner.innerChange, undefined));
		const profile = getDeltaChangeProfile(delta);
		if (profile.hasChangesInDocumentTree || profile.hasChangesInDetachedTrees) {
			return true;
		}
	}
	return false;
}
