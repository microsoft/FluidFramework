/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidHandle } from "@fluidframework/core-interfaces";
import {
	assert,
	debugAssert,
	fail,
	unreachableCase,
} from "@fluidframework/core-utils/internal";
import type { IIdCompressor, SessionSpaceCompressedId } from "@fluidframework/id-compressor";
import {
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import { isFluidHandle } from "@fluidframework/runtime-utils";
import { UsageError } from "@fluidframework/telemetry-utils/internal";

import {
	FluidClientVersion,
	type ICodecOptions,
	type CodecWriteOptions,
	FormatValidatorNoOp,
} from "../codec/index.js";
import { EmptyKey, type FieldKey, type ITreeCursorSynchronous } from "../core/index.js";
import {
	cursorForMapTreeField,
	defaultSchemaPolicy,
	isTreeValue,
	fieldBatchCodecBuilder,
	mapTreeFromCursor,
	TreeCompressionStrategy,
	type FieldBatch,
	type FieldBatchEncodingContext,
	type LocalNodeIdentifier,
	type FlexTreeSequenceField,
	type FlexTreeNode,
	type Observer,
	withObservation,
} from "../feature-libraries/index.js";
import {
	asIndex,
	getKernel,
	unknownSchema,
	type UnknownSchema,
	TreeNode,
	type Unhydrated,
	tryGetSchema,
	createFromCursor,
	FieldKind,
	normalizeFieldSchema,
	type ImplicitFieldSchema,
	type InsertableField,
	type TreeFieldFromImplicitField,
	type TreeLeafValue,
	type UnsafeUnknownSchema,
	applySchemaToParserOptions,
	cursorFromVerbose,
	verboseFromCursor,
	type TreeEncodingOptions,
	type VerboseTree,
	extractPersistedSchema,
	type UntypedTreeView,
	TreeViewConfigurationAlpha,
	getStoredKey,
	getPropertyKeyFromStoredKey,
	treeNodeApi,
	getIdentifierFromNode,
	unhydratedFlexTreeFromInsertable,
	getOrCreateNodeFromInnerNode,
	getOrCreateNodeFromInnerUnboxedNode,
	getInnerNode,
	NodeKind,
	tryGetTreeNodeForField,
	isObjectNodeSchema,
	isTreeNode,
	toInitialSchema,
	type TreeImportOptions,
	KeyEncodingOptions,
	getUnhydratedContextWithStoredSchema,
	getUnhydratedContext,
	type TreeFieldFilter,
	type NodeChangedData,
	type TreeChangeEventsBeta,
	type ConciseTree,
	contentSchemaSymbol,
	type TreeContextAlpha,
	type TreeNodeSchema,
	toStoredSchema,
	toUnhydratedSchema,
	insertVerbose,
	setVerbose,
} from "../simple-tree/index.js";
import { brand, extractFromOpaque, type JsonCompatible } from "../util/index.js";

import { independentInitializedView, type ViewContent } from "./independentView.js";
import { SchematizingSimpleTreeView } from "./schematizingTreeView.js";
import {
	borrowCursorFromTreeNodeOrValue,
	exportConcise,
	importConcise,
	TreeBeta,
} from "./treeBeta.js";
import { UnhydratedTreeContext } from "./unhydratedTreeContext.js";

const identifier: TreeIdentifierUtils = (node: TreeNode): string | undefined => {
	return getIdentifierFromNode(node, "uncompressed");
};

identifier.shorten = (view: UntypedTreeView, nodeIdentifier: string): number | undefined => {
	assert(
		view instanceof SchematizingSimpleTreeView,
		0xcac /* Unexpected branch implementation */,
	);
	const { nodeKeyManager } = view;
	const localNodeKey = nodeKeyManager.tryLocalizeNodeIdentifier(nodeIdentifier);
	return localNodeKey === undefined ? undefined : extractFromOpaque(localNodeKey);
};

identifier.lengthen = (view: UntypedTreeView, nodeIdentifier: number): string => {
	assert(
		view instanceof SchematizingSimpleTreeView,
		0xcad /* Unexpected branch implementation */,
	);
	const { nodeKeyManager } = view;
	const local = brand<LocalNodeIdentifier>(nodeIdentifier as SessionSpaceCompressedId);
	return nodeKeyManager.stabilizeNodeIdentifier(local);
};

identifier.getShort = (node: TreeNode): number | undefined => {
	const shortIdentifier = getIdentifierFromNode(node, "compressed");
	return typeof shortIdentifier === "number" ? shortIdentifier : undefined;
};

identifier.create = (view: UntypedTreeView): string => {
	const nodeKeyManager = (view as SchematizingSimpleTreeView<ImplicitFieldSchema>)
		.nodeKeyManager;
	return nodeKeyManager.stabilizeNodeIdentifier(nodeKeyManager.generateLocalNodeIdentifier());
};

Object.freeze(identifier);

/**
 * A utility interface for manipulating node identifiers.
 * @remarks
 * This provides methods to:
 *
 * - Retrieve identifiers from nodes
 * - Generate identifiers
 * - Convert between short numeric identifiers and long string identifiers
 *
 * @alpha @sealed
 */
export interface TreeIdentifierUtils {
	/**
	 * Returns the identifier of a node.
	 * @remarks
	 * This returns the node's UUID if and only if it has exactly one {@link SchemaFactory.identifier | identifier field}.
	 * If it has no identifier field, this returns undefined.
	 * If it has more than one identifier field, this throws an error.
	 * In that case, query the identifier fields directly instead.
	 *
	 * @param node - The TreeNode you want to get the identifier from,
	 */
	(node: TreeNode): string | undefined;

	/**
	 * Returns the shortened identifier as a number given a UUID known by the id compressor on the view.
	 * @remarks
	 * If the given string is not a valid identifier and/or was not generated by the SharedTree, this will return `undefined`.
	 *
	 * See {@link TreeIdentifierUtils.getShort} for additional details about shortened identifiers.
	 *
	 * This method is the inverse of {@link TreeIdentifierUtils.lengthen}.
	 * If you shorten an identifier and then immediately pass it to {@link TreeIdentifierUtils.lengthen}, you will get the original string back.
	 *
	 * @param view - The view of the SharedTree that will perform the compression.
	 * @param nodeIdentifier - the stable identifier to be shortened.
	 */
	shorten(view: UntypedTreeView, nodeIdentifier: string): number | undefined;

	/**
	 * Returns the stable id as a string if the identifier is decompressible and known by the id compressor.
	 * @remarks
	 * If the given number does not correspond to a valid identifier generated by the SharedTree, this will return `undefined`.
	 *
	 * This method is the inverse of {@link TreeIdentifierUtils.shorten}.
	 * If you lengthen an identifier and then immediately pass it to {@link TreeIdentifierUtils.shorten}, you will get the original short identifier back.
	 *
	 * @param view - The view of the SharedTree that will perform the decompression.
	 * @param nodeIdentifier - The local identifier to be lengthened.
	 */
	lengthen(view: UntypedTreeView, nodeIdentifier: number): string;

	/**
	 * Returns the {@link TreeIdentifierUtils.shorten | shortened} form of the identifier {@link SchemaFactory.identifier | identifier} for the given node.
	 * @remarks
	 * If the node is {@link Unhydrated | hydrated} and its identifier is a valid UUID that was automatically generated by the SharedTree it is part of (or something else using the same {@link @fluidframework/id-compressor#IIdCompressor}), then this will return a process-unique integer corresponding to that identifier.
	 * This is useful for performance-sensitive scenarios involving many nodes with identifiers that need to be compactly retained in memory or used for efficient lookup.
	 * Note that automatically generated identifiers that were accessed before the node was hydrated will not yield a short identifier until after hydration.
	 *
	 * If the node's identifier is any other user-provided string, then this will return `undefined`.
	 *
	 * If the node has no identifier (that is, it has no {@link SchemaFactory.identifier | identifier} field), then this returns `undefined`.
	 *
	 * If the node has more than one identifier, then this will throw an error.
	 * In that case, retrieve the identifiers individually via their fields instead.
	 *
	 * The returned integer should not be serialized or preserved outside of the current process.
	 * Its lifetime is that of the current in-memory instance of the FF container for this client, and it is not guaranteed to be unique or stable outside of that context.
	 * The same node's identifier may, for example, be different across multiple sessions for the same client and document, or different across two clients in the same session.
	 */
	getShort(node: TreeNode): number | undefined;

	/**
	 * Creates a new identifier.
	 * @remarks
	 * The returned UUID string can be {@link TreeIdentifierUtils.shorten | shortened} for high-performance scenarios.
	 *
	 * @param view - The view of the SharedTree that will generate and manage the identifier.
	 */
	create(view: UntypedTreeView): string;
}

/**
 * Extensions to {@link (Tree:interface)} and {@link (TreeBeta:interface)} which are not yet stable.
 * @remarks
 * Use via the {@link (TreeAlpha:variable)} singleton.
 *
 * The unhydrated node creation APIs in this interface do not support {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields},
 * except {@link (TreeAlpha:interface).importVerbose} with a view (see {@link TreeImportOptions}).
 * This is because unknown optional fields still must have a schema: its just that the schema may come from the document's stored schema.
 * Unhydrated nodes created via this interface are not associated with any document, so there is nowhere for them to get schema for unknown optional fields,
 * unless the caller provides a view of a document.
 * Note that {@link (TreeBeta:interface).clone} can create an unhydrated node with unknown optional fields, as it uses the source node's stored schema (if any).
 *
 * Export APIs in this interface include {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields}
 * if they are using {@link KeyEncodingOptions.allStoredKeys}.
 *
 * @privateRemarks
 * TODO:
 * There should be a way to provide a source for defaulted identifiers for unhydrated node creation, either via these APIs or some way to add them to its output later.
 * The `view` property of {@link TreeImportOptions} could supply this source.
 * It could also enable unknown optional fields in the other creation APIs.
 *
 * @sealed @alpha
 */
export interface TreeAlpha {
	/**
	 * Gets the application schema for a node or leaf value.
	 *
	 * @param node - The node or leaf value to query.
	 * @returns The declared schema, or {@link SchemaStaticsAlpha.unknown} for a node whose type is absent from the view schema.
	 *
	 * @remarks
	 * Unknown nodes retain their identity; they are not replaced with the symbol.
	 * Leaf values always return their built-in schemas because primitive values carry no view context.
	 * This alpha lookup does not change {@link TreeNodeApi.schema}.
	 */
	schema(node: TreeNode | TreeLeafValue): TreeNodeSchema | UnknownSchema;

	/**
	 * {@inheritDoc (TreeBeta:interface).on}
	 * @deprecated Use {@link (TreeBeta:interface).on} instead.
	 */
	on<K extends keyof TreeChangeEventsBeta<TNode>, TNode extends TreeNode>(
		node: TNode,
		eventName: K,
		listener: NoInfer<TreeChangeEventsBeta<TNode>[K]>,
	): () => void;

	/**
	 * Retrieve the {@link TreeContextAlpha | context} for the given node.
	 * @param node - The node to query
	 */
	context(node: TreeNode): TreeContextAlpha;

	/**
	 * Construct tree content that is compatible with the field defined by the provided `schema`.
	 * @param schema - The schema for what to construct. As this is an {@link ImplicitFieldSchema}, a {@link FieldSchema}, {@link TreeNodeSchema} or {@link AllowedTypes} array can be provided.
	 * @param data - The data used to construct the field content.
	 * @remarks
	 * When providing a {@link TreeNodeSchemaClass}, this is the same as invoking its constructor except that an unhydrated node can also be provided.
	 * This function exists as a generalization that can be used in other cases as well,
	 * such as when `undefined` might be allowed (for an optional field), or when the type should be inferred from the data when more than one type is possible.
	 */
	create<const TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		schema: UnsafeUnknownSchema extends TSchema
			? ImplicitFieldSchema
			: TSchema & ImplicitFieldSchema,
		data: InsertableField<TSchema>,
	): Unhydrated<
		TSchema extends ImplicitFieldSchema
			? TreeFieldFromImplicitField<TSchema>
			: TreeNode | TreeLeafValue | undefined
	>;

	/**
	 * {@inheritDoc (TreeBeta:interface).importConcise}
	 */
	importConcise<const TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		schema: UnsafeUnknownSchema extends TSchema
			? ImplicitFieldSchema
			: TSchema & ImplicitFieldSchema,
		data: ConciseTree | undefined,
	): Unhydrated<
		TSchema extends ImplicitFieldSchema
			? TreeFieldFromImplicitField<TSchema>
			: TreeNode | TreeLeafValue | undefined
	>;

	/**
	 * {@inheritDoc (TreeBeta:interface).(exportConcise:1)}
	 * @privateRemarks Note: this was retained on this interface because {@link (TreeAlpha:interface).importConcise} exists.
	 * It should be removed if/when that is removed from this interface.
	 */
	exportConcise(node: TreeNode | TreeLeafValue, options?: TreeEncodingOptions): ConciseTree;

	/**
	 * {@inheritDoc (TreeBeta:interface).(exportConcise:2)}
	 * @privateRemarks Note: this was retained on this interface because {@link (TreeAlpha:interface).importConcise} exists.
	 * It should be removed if/when that is removed from this interface.
	 */
	exportConcise(
		node: TreeNode | TreeLeafValue | undefined,
		options?: TreeEncodingOptions,
	): ConciseTree | undefined;

	/**
	 * Construct tree content compatible with a field defined by the provided `schema`.
	 * @param schema - The schema for what to construct. As this is an {@link ImplicitFieldSchema}, a {@link FieldSchema}, {@link TreeNodeSchema} or {@link AllowedTypes} array can be provided.
	 * @param data - The data used to construct the field content. See {@link (TreeAlpha:interface).(exportVerbose:1)}.
	 * @param options - Options for the import.
	 * If you do not specify options, the data must use property keys ({@link KeyEncodingOptions.usePropertyKeys}), and the import does not use a view.
	 * @remarks
	 * This supports input containing
	 * {@link ObjectSchemaOptions.allowUnknownOptionalFields| unknown optional fields} only with a view (see {@link TreeImportOptions}).
	 *
	 * It also supports {@link SchemaStaticsBeta.staged | staged} allowed types.
	 * With a view, staged allowed types are supported only if the stored schema of the document includes them.
	 *
	 * Non-empty default values for fields are currently not supported (must be provided in the input).
	 * The content will be validated against the schema and an error will be thrown if out of schema.
	 *
	 * If you have the node that you want to copy, use {@link (TreeBeta:interface).clone} instead of an export and an import.
	 * `clone` copies the persisted data of the node directly.
	 * It keeps unknown optional fields without a view.
	 * It also does not export the node to data and import that data again, so it does less work.
	 */
	importVerbose<const TSchema extends ImplicitFieldSchema>(
		schema: TSchema,
		data: VerboseTree | undefined,
		options?: TreeImportOptions,
	): Unhydrated<TreeFieldFromImplicitField<TSchema>>;

	/**
	 * Copy a snapshot of the current version of a TreeNode into a JSON compatible plain old JavaScript Object (except for {@link @fluidframework/core-interfaces#IFluidHandle|IFluidHandles}).
	 * Uses the {@link VerboseTree} format, with an explicit type on every node.
	 *
	 * @remarks
	 * There are several cases this may be preferred to {@link (TreeBeta:interface).(exportConcise:1)}:
	 *
	 * 1. When not using {@link ITreeConfigurationOptions.preventAmbiguity} (or when using `useStableFieldKeys`), `exportConcise` can produce ambiguous data (the type may be unclear on some nodes).
	 * `exportVerbose` will always be unambiguous and thus lossless.
	 *
	 * 2. When the data might be interpreted without access to the exact same view schema. In such cases, the types may be unknowable if not included.
	 *
	 * 3. When easy access to the type is desired.
	 */
	exportVerbose(node: TreeNode | TreeLeafValue, options?: TreeEncodingOptions): VerboseTree;

	/**
	 * Export the content of the provided `tree` in a compressed JSON compatible format.
	 * @remarks
	 * If an `idCompressor` is provided, it will be used to compress identifiers and thus will be needed to decompress the data.
	 *
	 * Always uses "stored" keys.
	 * See {@link KeyEncodingOptions.allStoredKeys} for details.
	 * @privateRemarks
	 * TODO: It is currently not clear how to work with the idCompressors correctly in the package API.
	 * Better APIs should probably be provided as there is currently no way to associate an un-hydrated tree with an idCompressor,
	 * Nor get the correct idCompressor from a subtree to use when exporting it.
	 * Additionally using `createIdCompressor` to make an idCompressor is `@legacy` and thus not intended for use in this API surface.
	 * It would probably make more sense if we provided a way to get an idCompressor from the context of a node,
	 * which could be optional (and settable if missing) for un0hydrated nodes and required for hydrated ones.
	 * Add in a stable public API for creating idCompressors, and a way to get them from a tree (without view schema), and that should address the anticipated use-cases.
	 */
	exportCompressed(
		tree: TreeNode | TreeLeafValue,
		options: { idCompressor?: IIdCompressor } & Pick<CodecWriteOptions, "minVersionForCollab">,
	): JsonCompatible<IFluidHandle>;

	/**
	 * Import data encoded by {@link (TreeAlpha:interface).exportCompressed}.
	 *
	 * @param schema - Schema with which the data must be compatible. This compatibility is not verified and must be ensured by the caller.
	 * @param compressedData - Data compressed by {@link (TreeAlpha:interface).exportCompressed}.
	 * @param options - If {@link (TreeAlpha:interface).exportCompressed} was given an `idCompressor`, it must be provided here.
	 *
	 * @remarks
	 * If the data could have been encoded with a different schema, consider encoding the schema along side it using {@link extractPersistedSchema} and loading the data using {@link createIndependentTreeViewAlpha}.
	 *
	 * @privateRemarks
	 * This API could be improved:
	 *
	 * 1. It could validate that the schema is compatible, and return or throw an error in the invalid case (maybe add a "try" version).
	 *
	 * 2. A "try" version of this could return an error if the data isn't in a supported format (as determined by version and/or JasonValidator).
	 *
	 * 3. Requiring the caller provide a JsonValidator isn't the most friendly API. It might be practical to provide a default.
	 */
	importCompressed<const TSchema extends ImplicitFieldSchema>(
		schema: TSchema,
		compressedData: JsonCompatible<IFluidHandle>,
		options: { idCompressor?: IIdCompressor } & ICodecOptions,
	): Unhydrated<TreeFieldFromImplicitField<TSchema>>;

	/**
	 * APIs for creating, converting, and retrieving identifiers.
	 */
	readonly identifier: TreeIdentifierUtils;

	/**
	 * The key of the given node under its parent.
	 * @remarks
	 * If `node` is an element in a {@link (TreeArrayNode:interface)}, this returns the index of `node` in the array node (a `number`).
	 * If `node` is the root node, this returns undefined.
	 * Otherwise, this returns the key of the field that it is under (a `string`).
	 */
	key2(node: TreeNode): string | number | undefined;

	/**
	 * Gets the child of the given node with the given property key if a child exists under that key.
	 *
	 * @remarks {@link ObjectSchemaOptions.allowUnknownOptionalFields | Unknown optional fields} of Object nodes will not be returned by this method.
	 *
	 * @param node - The parent node whose child is being requested.
	 * @param key - The property key under the node under which the child is being requested.
	 * For Object nodes, this is the developer-facing "property key", not the "{@link SimpleObjectFieldSchema.storedKey | stored keys}".
	 *
	 * @returns The child node or leaf value under the given key, or `undefined` if no such child exists.
	 *
	 * @see {@link (TreeAlpha:interface).key2}
	 * @see {@link (TreeNodeApi:interface).parent}
	 */
	child(node: TreeNode, key: string | number): TreeNode | TreeLeafValue | undefined;

	/**
	 * Gets the children of the provided node, paired with their property keys under the node.
	 *
	 * @remarks
	 * No guarantees are made regarding the order of the children in the returned array.
	 *
	 * Optional properties of Object nodes with no value are not included in the result.
	 *
	 * {@link ObjectSchemaOptions.allowUnknownOptionalFields | Unknown optional fields} of Object nodes are not included in the result.
	 *
	 * @param node - The node whose children are being requested.
	 *
	 * @returns
	 * An array of pairs of the form `[propertyKey, child]`.
	 *
	 * For Array nodes, the `propertyKey` is the index of the child in the array.
	 *
	 * For Object nodes, the returned `propertyKey`s are the developer-facing "property keys", not the "{@link SimpleObjectFieldSchema.storedKey | stored keys}".
	 *
	 * @see {@link (TreeAlpha:interface).key2}
	 * @see {@link (TreeNodeApi:interface).parent}
	 */
	children(
		node: TreeNode,
	): Iterable<[propertyKey: string | number, child: TreeNode | TreeLeafValue]>;

	/**
	 * Checks if the node has content in any {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields}.
	 *
	 * @remarks
	 * Unknown optional fields are optional fields that are in the stored schema but not in the view schema.
	 * This function checks only the fields of `node`, not the fields of its descendants.
	 *
	 * To read the content of these fields, use {@link (TreeAlpha:interface).(exportVerbose:1)} with {@link KeyEncodingOptions.allStoredKeys}.
	 *
	 * @param node - The node to check.
	 * @returns `true` if at least one unknown optional field of `node` has content.
	 */
	hasUnknownChildren(node: TreeNode): boolean;

	/**
	 * Track observations of any TreeNode content.
	 * @remarks
	 * This subscribes to changes to any nodes content observed during `trackDuring`.
	 *
	 * Currently this does not support tracking parentage (see {@link (TreeAlpha:interface).trackObservationsOnce} for a version which does):
	 * if accessing parentage during `trackDuring`, this will throw a usage error.
	 *
	 * This also does not track node status changes (e.g. whether a node is attached to a view or not).
	 * The current behavior of checking status is unspecified: future versions may track it, error, or ignore it.
	 *
	 * These subscriptions remain active until `unsubscribe` is called: `onInvalidation` may be called multiple times.
	 * See {@link (TreeAlpha:interface).trackObservationsOnce} for a version which automatically unsubscribes on the first invalidation.
	 * @privateRemarks
	 * This version, while more general than {@link (TreeAlpha:interface).trackObservationsOnce}, might be unnecessary.
	 * Maybe this should be removed and only `trackObservationsOnce` kept.
	 * Reevaluate this before stabilizing.
	 */
	trackObservations<TResult>(
		onInvalidation: () => void,
		trackDuring: () => TResult,
	): ObservationResults<TResult>;

	/**
	 * {@link (TreeAlpha:interface).trackObservations} except automatically unsubscribes when the first invalidation occurs.
	 * @remarks
	 * This also supports tracking parentage, unlike {@link (TreeAlpha:interface).trackObservations}, as long as the parent is not undefined.
	 *
	 * @example Simple cached value invalidation
	 * ```typescript
	 * // Compute and cache this "foo" value, and clear the cache when the fields read in the callback to compute it change.
	 * cachedFoo ??= TreeAlpha.trackObservationsOnce(
	 * 	() => {
	 * 		cachedFoo = undefined;
	 * 	},
	 * 	() => nodeA.someChild.bar + nodeB.someChild.baz,
	 * ).result;
	 * ```
	 *
	 * That is equivalent to doing the following:
	 * ```typescript
	 * if (cachedFoo === undefined) {
	 * 	cachedFoo = nodeA.someChild.bar + nodeB.someChild.baz;
	 * 	const invalidate = (): void => {
	 * 		cachedFoo = undefined;
	 * 		for (const u of unsubscribe) {
	 * 			u();
	 * 		}
	 * 	};
	 * 	const unsubscribe: (() => void)[] = [
	 * 		TreeBeta.on(nodeA, "nodeChanged", (data) => {
	 * 			if (data.changedProperties.has("someChild")) {
	 * 				invalidate();
	 * 			}
	 * 		}),
	 * 		TreeBeta.on(nodeB, "nodeChanged", (data) => {
	 * 			if (data.changedProperties.has("someChild")) {
	 * 				invalidate();
	 * 			}
	 * 		}),
	 * 		TreeBeta.on(nodeA.someChild, "nodeChanged", (data) => {
	 * 			if (data.changedProperties.has("bar")) {
	 * 				invalidate();
	 * 			}
	 * 		}),
	 * 		TreeBeta.on(nodeB.someChild, "nodeChanged", (data) => {
	 * 			if (data.changedProperties.has("baz")) {
	 * 				invalidate();
	 * 			}
	 * 		}),
	 * 	];
	 * }
	 * ```
	 * @example Cached derived schema property
	 * ```typescript
	 * const factory = new SchemaFactory("com.example");
	 * class Vector extends factory.object("Vector", {
	 * 	x: SchemaFactory.number,
	 * 	y: SchemaFactory.number,
	 * }) {
	 * 	#length: number | undefined = undefined;
	 * 	public length(): number {
	 * 		if (this.#length === undefined) {
	 * 			const result = TreeAlpha.trackObservationsOnce(
	 * 				() => {
	 * 					this.#length = undefined;
	 * 				},
	 * 				() => Math.hypot(this.x, this.y),
	 * 			);
	 * 			this.#length = result.result;
	 * 		}
	 * 		return this.#length;
	 * 	}
	 * }
	 * const vec = new Vector({ x: 3, y: 4 });
	 * assert.equal(vec.length(), 5);
	 * vec.x = 0;
	 * assert.equal(vec.length(), 4);
	 * ```
	 */
	trackObservationsOnce<TResult>(
		onInvalidation: () => void,
		trackDuring: () => TResult,
	): ObservationResults<TResult>;

	/**
	 * Ensures that the provided content will be interpreted as the given schema when inserting into the tree.
	 * @returns `content`, for convenience.
	 * @remarks
	 * If applicable, this will tag the given content with a {@link contentSchemaSymbol | special property} that indicates its intended schema.
	 * The `content` will be interpreted as the given `schema` when later inserted into the tree.
	 *
	 * This does not validate that the content actually conforms to the given schema (such validation will be done at insert time).
	 * If the content is not compatible with the tagged schema, an error will be thrown when the content is inserted.
	 *
	 * This is particularly useful when the content's schema cannot be inferred from its structure alone because it is compatible with multiple schemas.
	 * @example
	 * ```typescript
	 * const sf = new SchemaFactory("example");
	 * class Dog extends sf.object("Dog", { name: sf.string() }) {}
	 * class Cat extends sf.object("Cat", { name: sf.string() }) {}
	 * class Root extends sf.object("Root", { pet: [Dog, Cat] }) {}
	 * // ...
	 * const pet = { name: "Max" };
	 * view.root.pet = pet; // Error: ambiguous schema - is it a Dog or a Cat?
	 * TreeAlpha.ensureSchema(Dog, pet); // Tags `pet` as a Dog.
	 * view.root.pet = pet; // No error - it's a Dog.
	 * ```
	 */
	tagContentSchema<TSchema extends TreeNodeSchema, TContent extends InsertableField<TSchema>>(
		schema: TSchema,
		content: TContent,
	): TContent;

	/**
	 * Inserts content in the {@link VerboseTree} format into an array node of a tree, building it directly in the tree.
	 *
	 * @param array - The array node to insert into. It must be in the document of a tree.
	 * @param index - The index at which to insert, as for {@link (TreeArrayNode:interface).insertAt}.
	 * @param content - The items to insert. Object nodes in them must use stored keys:
	 * this is the format {@link (TreeAlpha:interface).(exportVerbose:1)} produces with {@link KeyEncodingOptions.allStoredKeys}.
	 *
	 * @remarks
	 * Inserting content built with {@link (TreeAlpha:interface).importVerbose} checks it against the schema twice:
	 * when importing it (against its view schema, or against the stored schema of a view's document when importing with a view),
	 * then against the stored schema of the tree it is inserted into.
	 * It also creates a {@link TreeNode} for every node of the content, which inserting it hydrates.
	 * This function checks the content once, against the stored schema of the tree `array` is in,
	 * and builds it directly into the tree's storage, without creating any {@link TreeNode}s: reading the inserted content creates them as needed.
	 *
	 * The edit, its events, and its behavior in transactions and when reverted, are those of {@link (TreeArrayNode:interface).insertAt} inserting the same content.
	 *
	 * The content is checked against the stored schema only.
	 * Checks made by node construction from the view schema are not made:
	 * for example, the invariants checked by the constructors of tables made by `TableSchema` are not enforced.
	 * Since keys are stored keys, the content can include {@link ObjectSchemaOptions.allowUnknownOptionalFields | unknown optional fields} the stored schema has.
	 * An identifier field without content gets a new identifier, as when constructing a node.
	 * Numbers are also stored as when constructing a node: -0 as 0, and NaN and ±Infinity as `null` where `null` is allowed.
	 * The content is not modified.
	 *
	 * @throws A `UsageError` if `array` is not an array node in the document of a tree, if `index` is out of bounds, or if `content` is out of schema.
	 * Nothing is inserted in that case.
	 */
	insertVerbose(array: TreeNode, index: number, content: readonly VerboseTree[]): void;

	/**
	 * Sets a property of an object node, or an entry of a map or record node, to content in the {@link VerboseTree} format, building it directly in the tree.
	 *
	 * @param parent - The object, map or record node. It must be in the document of a tree.
	 * @param key - The property key (for object nodes) or key (for map and record nodes) to set.
	 * @param content - The new content, using stored keys (see {@link (TreeAlpha:interface).insertVerbose}).
	 * `undefined` empties an optional field, map entry, or record entry.
	 *
	 * @remarks
	 * The content is checked and built as {@link (TreeAlpha:interface).insertVerbose} describes.
	 *
	 * The edit, its events, and its behavior in transactions and when reverted, are those of assigning the property or setting the entry to the same content.
	 * Emptying a field that is already empty does nothing.
	 *
	 * @throws A `UsageError` if `parent` is not an object, map or record node in the document of a tree, if `key` is not a property of an object node,
	 * if the property is an identifier, or if `content` is out of schema.
	 * Nothing is changed in that case.
	 */
	setVerbose(parent: TreeNode, key: string, content: VerboseTree | undefined): void;
}

/**
 * Results from an operation with tracked observations.
 * @remarks
 * Results from {@link (TreeAlpha:interface).trackObservations} or {@link (TreeAlpha:interface).trackObservationsOnce}.
 * @sealed @alpha
 */
export interface ObservationResults<TResult> {
	/**
	 * The result of the operation which had its observations tracked.
	 */
	readonly result: TResult;

	/**
	 * Call to unsubscribe from further invalidations.
	 */
	readonly unsubscribe: () => void;
}

/**
 * Subscription to changes on a single node.
 * @remarks
 * Either tracks some set of fields, or all fields and can be updated to track more fields.
 */
class NodeSubscription {
	/**
	 * If undefined, subscribes to all keys.
	 * If "deep", subscribes to all changes in the subtree.
	 * Otherwise only subscribes to the keys in the set.
	 */
	#keys: Set<FieldKey> | undefined | "deep";
	readonly #unsubscribe: () => void;
	private constructor(
		private readonly onInvalidation: () => void,
		flexNode: FlexTreeNode,
	) {
		// TODO:Performance: It is possible to optimize this to not use the public TreeNode API.
		const node = getOrCreateNodeFromInnerNode(flexNode);
		assert(node instanceof TreeNode, 0xc54 /* Unexpected leaf value */);

		const handler = (data: NodeChangedData): void => {
			if (this.#keys === "deep") {
				return;
			}
			if (this.#keys === undefined || data.changedProperties === undefined) {
				this.onInvalidation();
			} else {
				let keyMap: ReadonlyMap<FieldKey, string> | undefined;
				const schema = treeNodeApi.schema(node);
				if (isObjectNodeSchema(schema)) {
					keyMap = schema.storedKeyToPropertyKey;
				}
				// TODO:Performance: Ideally this would use Set.prototype.isDisjointFrom when available.
				for (const flexKey of this.#keys) {
					// TODO:Performance: doing everything at the flex tree layer could avoid this translation
					const key = keyMap?.get(flexKey) ?? flexKey;

					if (data.changedProperties.has(key)) {
						this.onInvalidation();
						return;
					}
				}
			}
		};

		// TODO:Performance: It would be better to defer subscribing to events so that this can subscribe to the correct one instead of both.
		const shallow = TreeBeta.on(node, "nodeChanged", handler);
		const deep = TreeBeta.on(node, "treeChanged", () => {
			if (this.#keys === "deep") {
				this.onInvalidation();
			}
		});
		this.#unsubscribe = () => {
			shallow();
			deep();
		};
	}

	/**
	 * Create an {@link Observer} which subscribes to what was observed in {@link NodeSubscription}s.
	 */
	public static createObserver(
		invalidate: () => void,
		onlyOnce = false,
	): { observer: Observer; unsubscribe: () => void } {
		const subscriptions = new Map<FlexTreeNode, NodeSubscription>();
		const observer: Observer = {
			observeNodeDeep(flexNode: FlexTreeNode): void {
				if (flexNode.value !== undefined) {
					// Leaf value: the set of fields (and thus their content) is always empty, and cannot change, so no need to subscribe.
					return;
				}

				const subscription = subscriptions.get(flexNode);
				if (subscription === undefined) {
					const newSubscription = new NodeSubscription(invalidate, flexNode);
					newSubscription.#keys = "deep";
					subscriptions.set(flexNode, newSubscription);
				} else {
					// Already subscribed to this node.
					subscription.#keys = "deep"; // Now subscribed to subtree changes (deep observation).
				}
			},
			observeNodeFields(flexNode: FlexTreeNode): void {
				if (flexNode.value !== undefined) {
					// Leaf value: the set of fields is always empty, and cannot change, so no need to subscribe.
					return;
				}

				// Subscribe to any change to any field to ensure that any change which empties or fills a field will invalidate.
				// This could be more targeted by detecting specifically edits which change the emptiness of fields if desired.
				const subscription = subscriptions.get(flexNode);
				if (subscription === undefined) {
					const newSubscription = new NodeSubscription(invalidate, flexNode);
					subscriptions.set(flexNode, newSubscription);
				} else {
					// Already subscribed to this node.
					if (subscription.#keys instanceof Set) {
						subscription.#keys = undefined; // Now subscribed to all keys.
					}
				}
			},
			observeNodeField(flexNode: FlexTreeNode, key: FieldKey): void {
				if (flexNode.value !== undefined) {
					// Leaf value, nothing to observe.
					return;
				}
				const subscription = subscriptions.get(flexNode);
				if (subscription === undefined) {
					const newSubscription = new NodeSubscription(invalidate, flexNode);
					newSubscription.#keys = new Set([key]);
					subscriptions.set(flexNode, newSubscription);
				} else {
					// Already subscribed to this node: if not subscribed to all keys or "deep", subscribe to this one.
					if (subscription.#keys instanceof Set) {
						// TODO:Performance: due to how JavaScript set ordering works,
						// it might be faster to check `has` and only add if not present in case the same field is viewed many times.
						subscription.#keys.add(key);
					}
				}
			},
			observeParentOf(node: FlexTreeNode): void {
				// Supporting parent tracking is more difficult that it might seem at first.
				// There are two main complicating factors:
				// 1. The parent may be undefined (the node is a root).
				// 2. If tracking this by subscribing to the parent's changes, then which events are subscribed to needs to be updated after the parent changes.
				//
				// If not supporting the first case (undefined parents), the second case gets problematic: edits which un-parent a node could error due to being unable to update the event subscription.
				// For now this is mitigated by only supporting one of tracking (non-undefined) parents or maintaining event subscriptions across edits.

				if (!onlyOnce) {
					// TODO: better APIS should be provided which make handling this case practical.
					throw new UsageError("Observation tracking for parents is currently not supported.");
				}

				const parent = withObservation(undefined, () => node.parentField.parent);

				if (parent.parent === undefined) {
					// TODO: better APIS should be provided which make handling this case practical.
					throw new UsageError(
						"Observation tracking for parents is currently not supported when parent is undefined.",
					);
				}
				observer.observeNodeField(parent.parent, parent.key);
			},
		};

		let subscribed = true;

		return {
			observer,
			unsubscribe: () => {
				if (!subscribed) {
					throw new UsageError("Already unsubscribed");
				}
				subscribed = false;
				for (const subscription of subscriptions.values()) {
					subscription.#unsubscribe();
				}
			},
		};
	}
}

/**
 * Handles both {@link (TreeAlpha:interface).trackObservations} and {@link (TreeAlpha:interface).trackObservationsOnce}.
 */
function trackObservations<TResult>(
	onInvalidation: () => void,
	trackDuring: () => TResult,
	onlyOnce = false,
): ObservationResults<TResult> {
	let observing = true;

	const invalidate = (): void => {
		if (observing) {
			throw new UsageError("Cannot invalidate while tracking observations");
		}
		onInvalidation();
	};

	const { observer, unsubscribe } = NodeSubscription.createObserver(invalidate, onlyOnce);
	const result = withObservation(observer, trackDuring);
	observing = false;

	return {
		result,
		unsubscribe,
	};
}

/**
 * Extensions to {@link (Tree:variable)} and {@link (TreeBeta:variable)} which are not yet stable.
 * @see {@link (TreeAlpha:interface)}.
 * @alpha
 */
export const TreeAlpha: TreeAlpha = {
	schema(node: TreeNode | TreeLeafValue): TreeNodeSchema | UnknownSchema {
		if (isTreeNode(node)) {
			const kernel = getKernel(node);
			return kernel.context.knownSchema.get(kernel.schema.identifier) === kernel.schema
				? kernel.schema
				: unknownSchema;
		}
		return treeNodeApi.schema(node);
	},

	on<K extends keyof TreeChangeEventsBeta<TNode>, TNode extends TreeNode>(
		node: TNode,
		eventName: K,
		listener: NoInfer<TreeChangeEventsBeta<TNode>[K]>,
	): () => void {
		return TreeBeta.on(node, eventName, listener);
	},

	trackObservations<TResult>(
		onInvalidation: () => void,
		trackDuring: () => TResult,
	): ObservationResults<TResult> {
		return trackObservations(onInvalidation, trackDuring);
	},

	trackObservationsOnce<TResult>(
		onInvalidation: () => void,
		trackDuring: () => TResult,
	): ObservationResults<TResult> {
		const result = trackObservations(
			() => {
				// trackObservations ensures no invalidation occurs while its running,
				// so this callback can only run after trackObservations has returns and thus result is defined.
				result.unsubscribe();
				onInvalidation();
			},
			trackDuring,
			true,
		);
		return result;
	},

	context(node: TreeNode): TreeContextAlpha {
		const kernel = getKernel(node);
		if (!kernel.isHydrated()) {
			return UnhydratedTreeContext.instance;
		}
		return TreeBeta.context(node) as TreeContextAlpha;
	},

	create<const TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		schema: UnsafeUnknownSchema extends TSchema
			? ImplicitFieldSchema
			: TSchema & ImplicitFieldSchema,
		data: InsertableField<TSchema>,
	): Unhydrated<
		TSchema extends ImplicitFieldSchema
			? TreeFieldFromImplicitField<TSchema>
			: TreeNode | TreeLeafValue | undefined
	> {
		const mapTree = unhydratedFlexTreeFromInsertable(
			data as InsertableField<UnsafeUnknownSchema>,
			schema,
		);
		const result = mapTree === undefined ? undefined : getOrCreateNodeFromInnerNode(mapTree);
		return result as Unhydrated<
			TSchema extends ImplicitFieldSchema
				? TreeFieldFromImplicitField<TSchema>
				: TreeNode | TreeLeafValue | undefined
		>;
	},

	importConcise<const TSchema extends ImplicitFieldSchema | UnsafeUnknownSchema>(
		schema: UnsafeUnknownSchema extends TSchema
			? ImplicitFieldSchema
			: TSchema & ImplicitFieldSchema,
		data: ConciseTree | undefined,
	): Unhydrated<
		TSchema extends ImplicitFieldSchema
			? TreeFieldFromImplicitField<TSchema>
			: TreeNode | TreeLeafValue | undefined
	> {
		return importConcise(schema, data);
	},

	exportConcise,

	importVerbose<const TSchema extends ImplicitFieldSchema>(
		schema: TSchema,
		data: VerboseTree | undefined,
		options?: TreeImportOptions,
	): Unhydrated<TreeFieldFromImplicitField<TSchema>> {
		const view = options?.view;
		// The type of TreeImportOptions prevents these cases.
		if (options?.keys === KeyEncodingOptions.allStoredKeys) {
			assert(view !== undefined, 0xe20 /* Importing with `allStoredKeys` requires a view. */);
		} else {
			assert(
				view === undefined,
				0xe21 /* A view can be used only when importing with `allStoredKeys`. */,
			);
		}
		const config: TreeEncodingOptions = { ...options };
		// Create a config which is standalone, and thus can be used without having to refer back to the schema.
		const schemalessConfig = applySchemaToParserOptions(schema, config);
		if (data === undefined) {
			const field = normalizeFieldSchema(schema);
			if (field.kind !== FieldKind.Optional) {
				throw new UsageError("undefined provided for non-optional field.");
			}
			return undefined as Unhydrated<TreeFieldFromImplicitField<TSchema>>;
		}
		const cursor = cursorFromVerbose(data, schemalessConfig);
		let context: Parameters<typeof createFromCursor>[3];
		if (view !== undefined) {
			// Use the stored schema of the view's document.
			assert(
				view instanceof SchematizingSimpleTreeView,
				0xe22 /* Unexpected view implementation */,
			);
			if (!view.compatibility.canView) {
				throw new UsageError(
					"Cannot import with a view that cannot view its document. See `TreeView.compatibility`.",
				);
			}
			context = getUnhydratedContextWithStoredSchema(schema, view.checkout.storedSchema);
			// The new nodes use the stored schema of the view's document, which is only known to be compatible with the view schema of the view.
			const viewDefinitions = getUnhydratedContext(view.schema).schema;
			for (const [schemaIdentifier, definition] of context.schema) {
				if (viewDefinitions.get(schemaIdentifier) !== definition) {
					throw new UsageError(
						`The schema ${JSON.stringify(schemaIdentifier)} is not the same object as the schema with this identifier in the view. Use the same schema objects as the view.`,
					);
				}
			}
		}
		return createFromCursor(
			schema,
			cursor,
			toStoredSchema(schema, toUnhydratedSchema).rootFieldSchema,
			context,
		);
	},

	exportVerbose(node: TreeNode | TreeLeafValue, options?: TreeEncodingOptions): VerboseTree {
		if (isTreeValue(node)) {
			return node;
		}
		const config: TreeEncodingOptions = { ...options };

		const cursor = borrowCursorFromTreeNodeOrValue(node);
		const kernel = getKernel(node);
		return verboseFromCursor(cursor, kernel.context, config);
	},

	exportCompressed(
		node: TreeNode | TreeLeafValue,
		options: { idCompressor?: IIdCompressor } & Pick<CodecWriteOptions, "minVersionForCollab">,
	): JsonCompatible<IFluidHandle> {
		const schema = tryGetSchema(node) ?? fail(0xacf /* invalid input */);
		const codec = fieldBatchCodecBuilder.build({
			jsonValidator: FormatValidatorNoOp,
			minVersionForCollab: options.minVersionForCollab,
		});
		const cursor = borrowFieldCursorFromTreeNodeOrValue(node);
		const batch: FieldBatch = [cursor];
		// If none provided, create a compressor which will not compress anything.
		const idCompressor = options.idCompressor ?? createIdCompressor(SerializationVersion.V3);

		// Grabbing an existing stored schema from the node is important to ensure that unknown optional fields can be preserved.
		// Note that if the node is unhydrated, this can result in all staged allowed types being included in the schema, which might be undesired.
		const storedSchema = isTreeNode(node)
			? getKernel(node).context.flexContext.schema
			: toInitialSchema(schema);

		const context: FieldBatchEncodingContext = {
			encodeType: TreeCompressionStrategy.Compressed,
			idCompressor,
			schema: { schema: storedSchema, policy: defaultSchemaPolicy },
			// Encode using summary-style identifier rules so the payload can be decoded
			// without any originator session context.
			isSummary: true,
		};
		const result = codec.encode(batch, context);
		// TODO: codecs should better track which ones can contain handles, and which cannot. When done properly, casts like this can be removed.
		return result as JsonCompatible<IFluidHandle>;
	},

	importCompressed<const TSchema extends ImplicitFieldSchema>(
		schema: TSchema,
		compressedData: JsonCompatible<IFluidHandle>,
		options: {
			idCompressor?: IIdCompressor;
		} & CodecWriteOptions,
	): Unhydrated<TreeFieldFromImplicitField<TSchema>> {
		const config = new TreeViewConfigurationAlpha({ schema });
		const content: ViewContent = {
			// Always use a v1 schema codec for consistency.
			// TODO: reevaluate how staged schema should behave in schema import/export APIs before stabilizing this.
			schema: extractPersistedSchema(config.schema, FluidClientVersion.v2_0, () => true),
			tree: compressedData,
			idCompressor: options.idCompressor ?? createIdCompressor(SerializationVersion.V3),
		};
		const view = independentInitializedView(config, options, content);
		return TreeBeta.clone<TSchema>(view.root);
	},

	identifier,

	key2(node: TreeNode): string | number | undefined {
		// If the parent is undefined, then this node is under the root field,
		const parent = treeNodeApi.parent(node);
		if (parent === undefined) {
			return undefined;
		}

		// The flex-domain strictly operates in terms of "stored keys".
		// To find the associated developer-facing "property key", we need to look up the field associated with
		// the stored key from the flex-domain, and get property key its simple-domain counterpart was created with.
		const storedKey = getStoredKey(node);
		const parentSchema = treeNodeApi.schema(parent);
		return getPropertyKeyFromStoredKey(parentSchema, storedKey);
	},

	child: (
		node: TreeNode,
		propertyKey: string | number,
	): TreeNode | TreeLeafValue | undefined => {
		const flexNode = getInnerNode(node);
		debugAssert(
			() =>
				!flexNode.context.isDisposed() ||
				"getInnerNode should have thrown if the provided node was disposed.",
		);

		const schema = treeNodeApi.schema(node);

		switch (schema.kind) {
			case NodeKind.Array: {
				const sequence = flexNode.tryGetField(EmptyKey) as FlexTreeSequenceField | undefined;

				// Empty sequence - cannot have children.
				if (sequence === undefined) {
					return undefined;
				}

				const index = typeof propertyKey === "number" ? propertyKey : asIndex(propertyKey);

				// If the key is not a valid index, then there is no corresponding child.
				if (index === undefined) {
					return undefined;
				}

				const childFlexTree = sequence.at(index);

				// No child at the given index.
				if (childFlexTree === undefined) {
					return undefined;
				}

				return getOrCreateNodeFromInnerUnboxedNode(childFlexTree);
			}
			case NodeKind.Map: {
				if (typeof propertyKey !== "string") {
					// Map nodes only support string keys.
					return undefined;
				}
			}
			// Fall through
			case NodeKind.Record:
			case NodeKind.Object: {
				let storedKey: string | number = propertyKey;
				if (isObjectNodeSchema(schema)) {
					const fieldSchema = schema.fields.get(String(propertyKey));
					if (fieldSchema === undefined) {
						return undefined;
					}

					storedKey = fieldSchema.storedKey;
				}

				const field = flexNode.tryGetField(brand(String(storedKey)));
				if (field !== undefined) {
					return tryGetTreeNodeForField(field);
				}

				return undefined;
			}
			case NodeKind.Leaf: {
				fail(0xbc3 /* Leaf schema associated with non-leaf tree node. */);
			}
			default: {
				unreachableCase(schema.kind);
			}
		}
	},

	children(node: TreeNode): [propertyKey: string | number, child: TreeNode | TreeLeafValue][] {
		const flexNode = getInnerNode(node);
		debugAssert(
			() =>
				!flexNode.context.isDisposed() ||
				"getInnerNode should have thrown if the provided node was disposed.",
		);

		const schema = treeNodeApi.schema(node);

		const result: [string | number, TreeNode | TreeLeafValue][] = [];
		switch (schema.kind) {
			case NodeKind.Array: {
				const sequence = flexNode.tryGetField(EmptyKey) as FlexTreeSequenceField | undefined;
				if (sequence === undefined) {
					break;
				}

				for (let index = 0; index < sequence.length; index++) {
					const childFlexTree = sequence.atIndex(index);
					const childTree = getOrCreateNodeFromInnerUnboxedNode(childFlexTree);
					result.push([index, childTree]);
				}
				break;
			}
			case NodeKind.Map:
			case NodeKind.Record: {
				for (const [key, flexField] of flexNode.fields) {
					const childTreeNode = tryGetTreeNodeForField(flexField);
					if (childTreeNode !== undefined) {
						result.push([key, childTreeNode]);
					}
				}
				break;
			}
			case NodeKind.Object: {
				assert(isObjectNodeSchema(schema), 0xbc5 /* Expected object schema. */);
				for (const [propertyKey, fieldSchema] of schema.fields) {
					const storedKey = fieldSchema.storedKey;
					const flexField = flexNode.tryGetField(brand(String(storedKey)));
					if (flexField !== undefined) {
						const childTreeNode = tryGetTreeNodeForField(flexField);
						assert(
							childTreeNode !== undefined,
							0xbc6 /* Expected child tree node for field. */,
						);
						result.push([propertyKey, childTreeNode]);
					}
				}
				break;
			}
			case NodeKind.Leaf: {
				fail(0xbc7 /* Leaf schema associated with non-leaf tree node. */);
			}
			default: {
				unreachableCase(schema.kind);
			}
		}
		return result;
	},

	hasUnknownChildren(node: TreeNode): boolean {
		const flexNode = getInnerNode(node);
		debugAssert(
			() =>
				!flexNode.context.isDisposed() ||
				"getInnerNode should have thrown if the provided node was disposed.",
		);

		const schema = treeNodeApi.schema(node);
		if (!isObjectNodeSchema(schema) || !schema.allowUnknownOptionalFields) {
			return false;
		}

		// `fields` contains only fields that have content, and also contains unknown fields.
		for (const [storedKey] of flexNode.fields) {
			// A stored key with no property key is an unknown optional field.
			if (!schema.storedKeyToPropertyKey.has(storedKey)) {
				return true;
			}
		}
		return false;
	},

	tagContentSchema<TSchema extends TreeNodeSchema, TNode extends InsertableField<TSchema>>(
		schema: TSchema,
		node: TNode,
	): TNode {
		if (typeof node === "object" && node !== null && !isFluidHandle(node)) {
			Reflect.defineProperty(node, contentSchemaSymbol, {
				configurable: false,
				enumerable: false,
				writable: true,
				value: schema.identifier,
			});
		}
		return node;
	},

	insertVerbose(array: TreeNode, index: number, content: readonly VerboseTree[]): void {
		insertVerbose(array, index, content);
	},

	setVerbose(parent: TreeNode, key: string, content: VerboseTree | undefined): void {
		setVerbose(parent, key, content);
	},
};

/**
 * Borrow a cursor from a field.
 * @remarks
 * The cursor must be put back to its original location before the node is used again.
 */
function borrowFieldCursorFromTreeNodeOrValue(
	node: TreeNode | TreeLeafValue | undefined,
): ITreeCursorSynchronous {
	if (node === undefined) {
		return cursorForMapTreeField([]);
	}
	const cursor = borrowCursorFromTreeNodeOrValue(node);
	// TODO: avoid copy: borrow cursor from field instead.
	const mapTree = mapTreeFromCursor(cursor);
	return cursorForMapTreeField([mapTree]);
}

/**
 * Like {@link TreeAlpha.exportVerbose}, but exports only the fields that `filter` selects.
 * @remarks
 * To export unknown optional fields, use {@link KeyEncodingOptions.allStoredKeys}.
 */
export function exportVerboseFiltered(
	node: TreeNode,
	options: TreeEncodingOptions,
	filter: TreeFieldFilter,
): VerboseTree {
	const kernel = getKernel(node);
	const innerNode = kernel.getInnerNode();
	if (!innerNode.isHydrated()) {
		return verboseFromCursor(innerNode.borrowCursor(), kernel.context, options, filter);
	}
	// For a hydrated node, the borrowed cursor is the cursor of the node.
	// The filter can read the node, which moves that cursor, so use a separate cursor.
	const forest = innerNode.context.checkout.forest;
	const filterCursor = forest.allocateCursor("exportVerboseFiltered");
	forest.moveCursorToPath(innerNode.anchorNode, filterCursor);
	try {
		return verboseFromCursor(filterCursor, kernel.context, options, filter);
	} finally {
		filterCursor.free();
	}
}
