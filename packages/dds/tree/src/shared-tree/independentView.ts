/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidHandle, ITelemetryBaseLogger } from "@fluidframework/core-interfaces";
import { assert } from "@fluidframework/core-utils/internal";
import {
	type IIdCompressor,
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import { createChildLogger, UsageError } from "@fluidframework/telemetry-utils/internal";

import type { CodecWriteOptions, ICodecOptions } from "../codec/index.js";
import {
	type RevisionTag,
	RevisionTagCodec,
	TreeStoredSchemaRepository,
	detachedFieldIndexCodecBuilder,
	supportsGroupedDetaches,
} from "../core/index.js";
import {
	fieldBatchCodecBuilder,
	FieldBatchDecodingContext,
	defaultIncrementalEncodingPolicy,
	schemaCodecBuilder,
	combineChunks,
} from "../feature-libraries/index.js";
import type {
	TreeViewConfiguration,
	ImplicitFieldSchema,
	TreeViewAlpha,
	TreeViewBeta,
	ViewableTree,
	ViewableTreeAlpha,
} from "../simple-tree/index.js";
import {
	type JsonCompatibleReadOnly,
	type JsonCompatible,
	Breakable,
	oneFromIterable,
} from "../util/index.js";

import { initialize, initializerFromChunk } from "./schematizeTree.js";
import { createViewableTreeAlpha } from "./viewableTree.js";
import { buildConfiguredForest } from "./forestType.js";
import {
	defaultSharedTreeOptions,
	exportSimpleSchema,
	type ForestOptions,
} from "./sharedTree.js";
import { createTreeCheckout, type TreeCheckout } from "./treeCheckout.js";

/**
 * Options for supplying a telemetry logger to an independent tree view.
 * @remarks
 * Events emitted by the independent tree are tagged with the `independentView` namespace.
 * If no logger is provided, telemetry events are dropped.
 * @alpha @input
 */
export interface IndependentViewTelemetryOptions {
	/**
	 * Optional logger for telemetry.
	 */
	readonly logger?: ITelemetryBaseLogger | undefined;
}

/**
 * Options for limiting the edit history retained by an independent tree.
 * @alpha @input
 */
export interface IndependentTreeHistoryOptions {
	/**
	 * The maximum number of {@link RevertibleAlpha | revertibles} for the tree's commits that are valid at once.
	 * When defined, the tree also discards the history that no valid revertible needs.
	 *
	 * @remarks
	 * When a revertible is obtained from a `changed` event while this many are valid, the oldest valid revertible is disposed
	 * (which calls its `onRevertibleDisposed` callback, if any).
	 * Reverting a revertible disposed this way throws a `UsageError`.
	 * Revertibles cloned into the tree with {@link RevertibleAlpha.clone} count toward this limit like any other.
	 * A revertible being reverted does not count toward this limit until the revert completes,
	 * so undo and redo never cause another revertible to be disposed.
	 *
	 * After each commit is applied, the tree retains only the commits that its valid revertibles need:
	 * the commit of the oldest valid revertible and all commits after it, or only the latest commit if there are no valid revertibles.
	 * Older commits, and removed content that only they could restore, are discarded.
	 * Discarded commits are no longer available through {@link UntypedTreeViewAlpha.branchHistory}.
	 * History is not discarded during a transaction, during change events, or while the tree has undisposed forks
	 * (such as those created by {@link UntypedTreeViewAlpha.fork}).
	 *
	 * Must be a positive integer, or `Number.POSITIVE_INFINITY` to discard history no revertible needs without limiting the number of revertibles.
	 * When undefined (the default), the number of revertibles is not limited and all history is retained.
	 */
	readonly maxRevertibles?: number | undefined;
}

/**
 * {@link createIndependentTreeViewAlpha} options.
 * @alpha @input
 */
export interface IndependentViewOptions
	extends ForestOptions,
		Partial<CodecWriteOptions>,
		IndependentViewTelemetryOptions,
		IndependentTreeHistoryOptions {
	/**
	 * Optional ID compressor for generating and compressing identifiers.
	 * If not provided, a new one will be created.
	 */
	idCompressor?: IIdCompressor | undefined;
}

/**
 * {@link createIndependentTreeAlpha} options.
 * @alpha
 */
export type CreateIndependentTreeAlphaOptions = ForestOptions &
	IndependentViewTelemetryOptions &
	IndependentTreeHistoryOptions &
	(
		| (IndependentViewOptions & {
				/**
				 * Optional content for initializing the tree.
				 * If not provided, the tree will be uninitialized.
				 */
				content?: never;
		  })
		| (ICodecOptions & {
				/**
				 * Content for initializing the tree.
				 * The content includes the idCompressor, so idCompressor should not be provided at the top level.
				 */
				content: ViewContent;
				/**
				 * Should not be provided when content is specified.
				 * The idCompressor will be obtained from the content.
				 */
				idCompressor?: never;
		  })
	);

/**
 * Create an uninitialized {@link TreeView} that is not tied to any {@link ITree} instance.
 *
 * @remarks
 * Such a view can never experience collaboration or be persisted to a Fluid Container.
 *
 * This can be useful for testing, as well as use-cases like working on local files instead of documents stored in some Fluid service.
 *
 * @param config - The configuration for the tree view.
 * @param options - Options for the independent tree view.
 * @returns An uninitialized, non-collaborative tree view.
 * @alpha
 */
export function createIndependentTreeViewAlpha<const TSchema extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TSchema>,
	options?: IndependentViewOptions,
): TreeViewAlpha<TSchema> {
	return createIndependentTreeAlpha(options).viewWith(config) as TreeViewAlpha<TSchema>;
}

/**
 * {@inheritDoc createIndependentTreeViewAlpha}
 * @deprecated Use {@link createIndependentTreeViewAlpha} instead.
 * @alpha
 */
export function independentView<const TSchema extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TSchema>,
	options?: IndependentViewOptions,
): TreeViewAlpha<TSchema> {
	return createIndependentTreeViewAlpha(config, options);
}

/**
 * Creates an uninitialized tree view that is not tied to any {@link ITree} instance.
 *
 * @remarks
 * Such a view can never experience collaboration or be persisted to a Fluid Container.
 *
 * This can be useful for testing and for use cases such as working on local files instead of documents stored in a Fluid service.
 *
 * @param config - The configuration for the tree view.
 * @param options - Options for the independent tree's forest.
 * @returns An uninitialized, non-collaborative tree view.
 * @beta
 */
export function createIndependentTreeView<const TSchema extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TSchema>,
	options?: ForestOptions,
): TreeViewBeta<TSchema> {
	return createIndependentTreeBeta(options).viewWith(config) as TreeViewBeta<TSchema>;
}

/**
 * Create an initialized {@link TreeView} that is not tied to any {@link ITree} instance.
 *
 * @remarks
 * Such a view can never experience collaboration or be persisted to to a Fluid Container.
 *
 * This can be useful for testing, as well as use-cases like working on local files instead of documents stored in some Fluid service.
 * @privateRemarks
 * TODO: Providing an API which generates a {@link ViewableTree} extended with export options from {@link ITreeAlpha} and maybe even branching APIs would likely be better that just exposing a {@link (TreeViewAlpha:interface) | TreeViewAlpha}.
 * @alpha
 */
export function independentInitializedView<const TSchema extends ImplicitFieldSchema>(
	config: TreeViewConfiguration<TSchema>,
	options: ForestOptions & ICodecOptions & IndependentViewTelemetryOptions,
	content: ViewContent,
): TreeViewAlpha<TSchema> {
	return createIndependentTreeAlpha({ ...options, content }).viewWith(
		config,
	) as TreeViewAlpha<TSchema>;
}

/**
 * Create a {@link ViewableTree} that is not tied to any Fluid runtimes or services.
 *
 * @typeParam Unused - This type parameter is deprecated and will be removed in future versions.
 *
 * @remarks
 * Such a tree can never experience collaboration or be persisted to to a Fluid Container.
 *
 * This can be useful for testing, as well as use-cases like working on local files instead of documents stored in some Fluid service.
 *
 * @example
 * ```typescript
 * const tree = createIndependentTreeBeta();
 *
 * const stagedConfig = new TreeViewConfiguration({
 * 	schema: SchemaFactoryAlpha.types([
 * 		SchemaFactory.number,
 * 		SchemaFactoryAlpha.staged(SchemaFactory.string),
 * 	]),
 * });
 * const afterConfig = new TreeViewConfigurationAlpha({
 * 	schema: [SchemaFactory.number, SchemaFactory.string],
 * });
 *
 * // Initialize tree
 * {
 * 	const view = tree.viewWith(stagedConfig);
 * 	view.initialize(1);
 * 	view.dispose();
 * }
 *
 * // Do schema upgrade
 * {
 * 	const view = tree.viewWith(afterConfig);
 * 	view.upgradeSchema();
 * 	view.root = "A";
 * 	view.dispose();
 * }
 *
 * // Can still view tree with staged schema
 * {
 * 	const view = tree.viewWith(stagedConfig);
 * 	assert.equal(view.root, "A");
 * 	view.dispose();
 * }
 * ```
 * @privateRemarks
 * Before stabilizing this as public, consider if we can instead just expose a better way to create regular Fluid service based SharedTrees for tests.
 * An easy way to create a detached service independent `FluidContainer` with a root tree might be a better approach.
 * @beta
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Retained for API compatibility.
export function createIndependentTreeBeta<const Unused = unknown>(
	options?: ForestOptions,
): ViewableTree {
	return createIndependentTreeAlpha(options);
}

/**
 * Alpha extensions to {@link createIndependentTreeBeta}.
 *
 * @param options - Configuration options for the independent tree.
 * This can be used to create an uninitialized tree, or `content` can be provided to create an initialized tree.
 * If content is provided, the idCompressor is a required part of it: otherwise it is optional and provided at the top level.
 *
 * @privateRemarks
 * TODO: Support branching APIs from {@link ITreeAlpha} to allow for merges.
 * TODO: Better unify this logic with SharedTreeKernel and SharedTreeCore.
 *
 * Before further stabilizing: consider better ways to handle initialized vs uninitialized trees.
 * Perhaps it would be better to not allow initialize here at all, but expose the ability to load compressed tree content and stored schema via ITree or TreeView?
 * If keeping the option here, maybe a separate function of overload would be better? Or maybe flatten ViewContent inline to deduplicate the idCompressor options?
 * @alpha
 */
export function createIndependentTreeAlpha(
	options?: CreateIndependentTreeAlphaOptions,
): ViewableTreeAlpha {
	const checkout = createIndependentTreeCheckout(options);
	return createViewableTreeAlpha(checkout, () => exportSimpleSchema(checkout.storedSchema));
}

/**
 * Creates the checkout that backs an independent tree.
 */
export function createIndependentTreeCheckout(
	options?: CreateIndependentTreeAlphaOptions,
): TreeCheckout {
	const logger = createChildLogger({
		logger: options?.logger,
		namespace: "independentView",
	});
	const breaker = new Breakable("independentView", logger);
	const idCompressor: IIdCompressor =
		options?.idCompressor ??
		options?.content?.idCompressor ??
		createIdCompressor(SerializationVersion.V3);
	const mintRevisionTag = (): RevisionTag => idCompressor.generateCompressedId();
	const revisionTagCodec = new RevisionTagCodec(idCompressor);
	const codecOptions: CodecWriteOptions = {
		jsonValidator: defaultSharedTreeOptions.jsonValidator,
		minVersionForCollab: defaultSharedTreeOptions.minVersionForCollab,
		...options,
	};
	const detachedFieldIndexCodec = detachedFieldIndexCodecBuilder.build({
		...codecOptions,
		revisionTagCodec,
		idCompressor,
	});

	const maxRevertibles = options?.maxRevertibles;
	if (
		maxRevertibles !== undefined &&
		maxRevertibles !== Number.POSITIVE_INFINITY &&
		!(Number.isInteger(maxRevertibles) && maxRevertibles >= 1)
	) {
		throw new UsageError(
			`"maxRevertibles" must be a positive integer or Number.POSITIVE_INFINITY, but was ${maxRevertibles}.`,
		);
	}

	// To ensure the forest is in schema when constructed, start it with an empty schema and set the schema repository content later.
	const schemaRepository = new TreeStoredSchemaRepository();

	const forest = buildConfiguredForest(
		breaker,
		options?.forest ?? defaultSharedTreeOptions.forest,
		schemaRepository,
		idCompressor,
		defaultIncrementalEncodingPolicy,
	);

	const checkout = createTreeCheckout(idCompressor, mintRevisionTag, revisionTagCodec, {
		forest,
		schema: schemaRepository,
		allowGroupedDetaches: () => supportsGroupedDetaches(detachedFieldIndexCodec.writeVersion),
		codecOptions,
		maxRevertibles,
	});

	if (options?.content !== undefined) {
		const schemaCodec = schemaCodecBuilder.buildDecoder(options);
		const fieldBatchCodec = fieldBatchCodecBuilder.buildDecoder(options);
		const newSchema = schemaCodec.decode(options.content.schema);

		// TreeAlpha.exportCompressed encodes this payload in originatorless-safe form
		// (finalized compressed ids or strings), so summary-style decode is correct.
		const context = FieldBatchDecodingContext.forSummary({
			idCompressor,
			healing: undefined,
		});
		const fieldCursors = fieldBatchCodec.decode(
			options.content.tree as JsonCompatibleReadOnly,
			context,
		);
		assert(fieldCursors.length === 1, 0xa5b /* must have exactly 1 field in batch */);

		const fieldCursor = oneFromIterable(fieldCursors);
		assert(fieldCursor !== undefined, 0xc94 /* expected exactly one field in batch */);

		initialize(
			checkout,
			newSchema,
			initializerFromChunk(checkout, () =>
				combineChunks(checkout.forest.chunkField(fieldCursor)),
			),
		);
	}

	return checkout;
}

/**
 * The portion of SharedTree data typically persisted by the container.
 * Usable with {@link independentInitializedView} to create a {@link TreeView}
 * without loading a container.
 * @alpha
 */
export interface ViewContent {
	/**
	 * Compressed tree from {@link (TreeAlpha:interface).exportCompressed}.
	 * @remarks
	 * This is an owning reference:
	 * consumers of this content might modify this data in place (for example when applying edits) to avoid copying.
	 */
	readonly tree: JsonCompatible<IFluidHandle>;
	/**
	 * Persisted schema from {@link extractPersistedSchema}.
	 */
	readonly schema: JsonCompatible;
	/**
	 * IIdCompressor which will be used to decompress any compressed identifiers in `tree`
	 * as well as for any other identifiers added to the view.
	 */
	readonly idCompressor: IIdCompressor;
}
