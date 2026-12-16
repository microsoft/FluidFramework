/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, debugAssert, oob, fail } from "@fluidframework/core-utils/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";

import {
	CursorLocationType,
	type FieldKey,
	type Range,
	type ITreeCursorSynchronous,
	LeafNodeStoredSchema,
	ObjectNodeStoredSchema,
	type TreeFieldStoredSchema,
	type TreeNodeSchemaIdentifier,
	type TreeStoredSchema,
	type TreeStoredSchemaSubscription,
	type TreeValue,
	type Value,
	mapCursorFields,
	Multiplicity,
	ValueSchema,
	type TreeChunk,
	tryGetChunk,
	type SchemaAndPolicy,
	type SchemaPolicy,
} from "../../core/index.js";
import {
	assertNonNegativeSafeInteger,
	getOrCreate,
	type IndexRange,
	replaceArrayRange,
	validateIndexRange,
} from "../../util/index.js";
import { isStableNodeIdentifier } from "../node-identifier/index.js";
import type { CursorAdapter, Field } from "../treeCursorUtils.js";

import { BasicChunk } from "./basicChunk.js";
import { getFieldLength, locateNodeInChunks } from "./chunkEditing.js";
import { ChunkSequenceEditor } from "./chunkSequence.js";
import type { IncrementalEncodingPolicy } from "./codec/index.js";
import { SequenceChunk } from "./sequenceChunk.js";
import { type FieldShape, TreeShape, UniformChunk } from "./uniformChunk.js";

export interface Disposable {
	/**
	 * Cleans up resources used by this, such as inbound event registrations.
	 */
	dispose(): void;
}
/**
 * Creates a ChunkPolicy which responds to schema changes.
 */
export function makeTreeChunker(
	schema: TreeStoredSchemaSubscription,
	policy: SchemaPolicy,
	shouldEncodeIncrementally: IncrementalEncodingPolicy,
): IChunker {
	return new Chunker(
		schema,
		policy,
		defaultChunkPolicy.sequenceChunkSplitThreshold,
		defaultChunkPolicy.sequenceChunkInlineThreshold,
		defaultChunkPolicy.uniformChunkNodeCount,
		defaultChunkPolicy.uniformChunkNodeCountDynamicTargetMax,
		(
			type: TreeNodeSchemaIdentifier,
			shapes: Map<TreeNodeSchemaIdentifier, ShapeInfo>,
			chunkerSchema: TreeStoredSchema,
		) =>
			tryShapeFromNodeSchema(
				{
					schema: chunkerSchema,
					policy,
					shouldEncodeIncrementally,
					shapes,
				},
				type,
			),
	);
}

/**
 * Extends ChunkPolicy to include stateful details required by ChunkedForest.
 *
 * This extra complexity is mostly due to the fact that schema can change over time,
 * and that chunk policy uses caching which thus needs invalidation.
 */
export interface IChunker extends ChunkPolicy, Disposable {
	readonly schema: TreeStoredSchemaSubscription;
	clone(schema: TreeStoredSchemaSubscription): IChunker;
}

/**
 * Indicates that there are multiple possible `TreeShape` trees with a given type can have.
 *
 * @remarks
 * For example, a schema transitively containing a sequence field, optional field, or allowing multiple child types will be Polymorphic.
 * See `tryShapeFromNodeSchema` for how to tell if a type is Polymorphic.
 *
 * TODO: cache some of the possible shapes here.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class Polymorphic {}

/**
 * See `Polymorphic`.
 * For now Polymorphic is stateless, so just use a singleton.
 */
export const polymorphic = new Polymorphic();

/**
 * Information about the possible shapes a tree could take based on its type.
 * Note that this information is for a specific version of the schema.
 */
export type ShapeInfo = TreeShape | Polymorphic;

/**
 * A stateful chunking policy that derives and caches tree shapes from stored schema.
 *
 * @remarks
 * Shape information is valid only for the current contents of {@link schema}.
 * The first cache miss registers one schema-change callback.
 * When the schema changes, the callback clears the complete cache and unregisters itself.
 * A later cache miss registers a new callback for the new schema version.
 */
export class Chunker implements IChunker {
	/**
	 * Cache for information about possible shapes for types.
	 * Corresponds to the version of the schema in `schema`.
	 * Cleared when `schema` changes.
	 */
	readonly #typeShapes: Map<TreeNodeSchemaIdentifier, ShapeInfo> = new Map();

	/**
	 * Unregisters the schema-change callback for the current cache contents.
	 *
	 * This is `undefined` while the cache is empty and no invalidation callback is needed.
	 * At most one callback is registered at a time.
	 */
	#unregisterSchemaCallback: (() => void) | undefined;

	public constructor(
		/**
		 * The stored schema from which this chunker derives shape information.
		 *
		 * Changes to this schema invalidate all cached shape information.
		 */
		public readonly schema: TreeStoredSchemaSubscription,
		/**
		 * The schema policy used to interpret {@link schema} when deriving chunk shapes.
		 */
		public readonly policy: SchemaPolicy,
		public readonly sequenceChunkSplitThreshold: number,
		public readonly sequenceChunkInlineThreshold: number,
		public readonly uniformChunkNodeCount: number,
		public readonly uniformChunkNodeCountDynamicTargetMax: number,
		/**
		 * Derives shape information, which the chunker caches for `type`.
		 *
		 * The function can also cache shape information for dependencies that it examines.
		 * All entries must be derived only from `chunkerSchema`, because the complete map is
		 * retained until that schema changes.
		 */
		private readonly tryShapeWithSchema: (
			/**
			 * The node schema identifier for which to derive shape information.
			 */
			type: TreeNodeSchemaIdentifier,
			/**
			 * The cache for the current schema version.
			 * The function can add results for other examined types.
			 */
			shapes: Map<TreeNodeSchemaIdentifier, ShapeInfo>,
			/**
			 * The stored schema whose current contents apply to all entries in `shapes`.
			 * The chunker, not this function, monitors the schema for changes.
			 */
			chunkerSchema: TreeStoredSchema,
		) => ShapeInfo,
	) {}

	public clone(schema: TreeStoredSchemaSubscription): IChunker {
		// This does not preserve the cache.
		// This is probably fine, but is a potential way it could be optimized in the future (with care to ensure invalidation work properly).
		return new Chunker(
			schema,
			this.policy,
			this.sequenceChunkSplitThreshold,
			this.sequenceChunkInlineThreshold,
			this.uniformChunkNodeCount,
			this.uniformChunkNodeCountDynamicTargetMax,
			this.tryShapeWithSchema,
		);
	}

	public shapeFromSchema(schema: TreeNodeSchemaIdentifier): ShapeInfo {
		const cached = this.#typeShapes.get(schema);
		if (cached !== undefined) {
			debugAssert(
				() =>
					this.#unregisterSchemaCallback !== undefined ||
					"Must not hit cache when invalidation is not set up",
			);
			return cached;
		}
		// This is done after the hot path (cache hit case above) as an optimization:
		// it should always already be set in the cache hit case, so checking it here instead of above avoids a redundant check.
		this.#unregisterSchemaCallback ??= this.schema.events.on("afterSchemaChange", () =>
			this.#schemaChanged(),
		);
		const result = this.tryShapeWithSchema(schema, this.#typeShapes, this.schema);
		// tryShapeWithSchema may have added this item to the cache:
		// if so, it should be the same as the returned result.
		debugAssert(
			() =>
				!this.#typeShapes.has(schema) ||
				this.#typeShapes.get(schema) === result ||
				"Returned shape does not match cached shape",
		);
		this.#typeShapes.set(schema, result);
		return result;
	}

	public dispose(): void {
		// Remove subscription for changes via dependent.
		this.#schemaChanged();
	}

	#schemaChanged(): void {
		this.#typeShapes.clear();
		if (this.#unregisterSchemaCallback) {
			this.#unregisterSchemaCallback();
			this.#unregisterSchemaCallback = undefined;
		}
	}
}

/**
 * Get a TreeChunk for the current node (and its children) of cursor.
 * This will copy if needed, but add refs to existing chunks which hold the data.
 * Borrows the cursor's content and returns one owned reference, including when reusing a chunk.
 *
 * @param cursor - cursor in nodes mode
 */
export function chunkTree(cursor: ITreeCursorSynchronous, policy: ChunkCompressor): TreeChunk {
	return chunkRange(cursor, policy, 1, true)[0] ?? oob();
}

/**
 * Get a TreeChunk[] for the current field (and its children) of cursor.
 * This will copy if needed, but add refs to existing chunks which hold the data.
 * Borrows the cursor's content and returns one owned reference per array entry.
 */
export function chunkField(
	cursor: ITreeCursorSynchronous,
	policy: ChunkCompressor,
): TreeChunk[] {
	const length = cursor.getFieldLength();
	const started = cursor.firstNode();
	debugAssert(
		() => started === (length !== 0) || "only 0 length fields should not have nodes",
	);
	// PERFORMANCE: This compacting copy removes spare backing-array capacity on V8.
	// This trades copy time and spare capacity for lower retained memory, especially for single-child fields.
	// This tradeoff should be reconsidered with other forest performance optimizations, especially
	// those that change the storage format of single-child fields and could make exact sizing less worthwhile.
	return [...chunkRange(cursor, policy, length, false)];
}

/**
 * Gets one owned chunk reference for a range of nodes in the current field.
 * @remarks
 * Borrows the cursor's content.
 * Only chunks that intersect the range are read, and partial uniform chunks retain their shape and value encoding.
 * @param cursor - Starts and ends in field mode.
 * @param range - A half-open range within the current field, with nonnegative safe integer bounds.
 * An empty range returns an empty chunk.
 */
export function chunkFieldRange(
	cursor: ITreeCursorSynchronous,
	policy: ChunkCompressor,
	range: IndexRange,
): TreeChunk {
	assertNonNegativeSafeInteger(range.start);
	assertNonNegativeSafeInteger(range.end);
	assert(
		range.start <= range.end && range.end <= cursor.getFieldLength(),
		"Chunk range must be within the current field",
	);
	if (range.start === range.end) {
		return combineChunks([]);
	}

	cursor.enterNode(range.start);
	const firstChunkStart = cursor.chunkStart;
	cursor.seekNodes(range.end - 1 - cursor.fieldIndex);
	const lastChunkEnd = cursor.chunkStart + cursor.chunkLength;
	cursor.seekNodes(firstChunkStart - cursor.fieldIndex);
	const chunks = chunkRange(cursor, policy, lastChunkEnd - firstChunkStart, true);
	cursor.exitNode();

	// These are owned references, not a live forest field.
	// Splitting the start first prevents the end split from shifting its saved chunk index.
	const start = splitFieldAtIndex(chunks, range.start - firstChunkStart, policy);
	const end = splitFieldAtIndex(chunks, range.end - firstChunkStart, policy);
	for (const [index, chunk] of chunks.entries()) {
		if (index < start || index >= end) {
			chunk.referenceRemoved();
		}
	}
	return combineChunks(chunks.slice(start, end));
}

/**
 * Get a TreeChunk for the current field (and its children) of cursor.
 * Like {@link chunkField}, but forces the results into a single TreeChunk.
 */
export function chunkFieldSingle(
	cursor: ITreeCursorSynchronous,
	policy: ChunkCompressor,
): TreeChunk {
	const chunks = chunkField(cursor, policy);
	return combineChunks(chunks);
}

/**
 * Create a single TreeChunk from an array of TreeChunks.
 * @remarks
 * Takes ownership of one reference per array entry and returns one owned reference.
 */
export function combineChunks(chunks: TreeChunk[]): TreeChunk {
	if (chunks.length === 1) {
		return chunks[0] ?? oob();
	}
	return new SequenceChunk(chunks);
}

/**
 * Get a BasicChunk for the current node (and its children) of cursor.
 * This will copy if needed, and add refs to existing chunks which hold the data.
 * Borrows the cursor's content and returns one owned reference.
 */
export function basicChunkTree(
	cursor: ITreeCursorSynchronous,
	policy: ChunkCompressor,
): BasicChunk {
	// symbol based fast path to check for BasicChunk:
	// return existing chunk with a increased ref count if possible.
	const chunk = tryGetChunk(cursor);
	if (chunk instanceof BasicChunk && policy.shouldRechunk?.(chunk) !== true) {
		chunk.referenceAdded();
		return chunk;
	}

	return newBasicChunkTree(cursor, policy);
}

export function makePolicy(policy?: Partial<ChunkPolicy>): ChunkPolicy {
	const withDefaults = { ...defaultChunkPolicy, ...policy };
	// TODO: move this to a top level policy validation
	assert(
		withDefaults.sequenceChunkSplitThreshold >= 2,
		0x57d /* sequenceChunkThreshold must be at least 2 */,
	);

	return withDefaults;
}

export interface ShapeFromSchemaParameters extends SchemaAndPolicy {
	/**
	 * Policy function to determine if a field should be encoded incrementally.
	 * Incrementally encoding requires the subtree to not start in the middle of a larger uniform chunk.
	 * Thus returning true from this callback indicates that shapes should not be produced which could
	 *contain the incremental portion as a part of a larger shape.
	 */
	readonly shouldEncodeIncrementally: IncrementalEncodingPolicy;
	/**
	 * A cache for shapes which may be read and/or updated.
	 * As the shape is a function of the other members of `ShapeFromSchemaParameters`,
	 * it must be replaced or cleared if any of the properties other than this cache are modified.
	 */
	readonly shapes: Map<TreeNodeSchemaIdentifier, ShapeInfo>;
}

/**
 * A TreeFieldStoredSchema with some additional context about where it is in the tree.
 */
export interface FieldSchemaWithContext {
	/**
	 * The identifier of the specific field schema to analyze for shape uniformity.
	 */
	readonly fieldSchema: TreeFieldStoredSchema;
	/**
	 * The identifier of the parent node schema containing this field.
	 * If undefined, this is a root field.
	 */
	readonly parentNodeSchema?: TreeNodeSchemaIdentifier;
	/**
	 * The field key/name used to identify this field within the parent node.
	 */
	readonly key: FieldKey;
}

/**
 * Analyzes a tree node schema to determine if it has a single, uniform shape that can be optimized for chunking.
 * If the schema defines a tree structure with a deterministic, fixed shape (no optional fields, no sequences,
 * single child types), returns a TreeShape that can be used for efficient uniform chunking. Otherwise,
 * returns Polymorphic to indicate the shape varies and should use basic chunking.
 *
 * @param context - {@link ShapeFromSchemaParameters}.
 * @param nodeSchema - The identifier of the specific node schema to analyze for shape uniformity.
 * @returns TreeShape if the schema has a uniform shape, or Polymorphic if shape varies.
 *
 * @remarks
 * The determination here is conservative. `shouldEncodeIncrementally` is used to split up shapes so incrementally
 * encoded schemas are not part of larger shapes. It also does not tolerate optional or sequence fields, nor does it
 * optimize for patterns of specific values.
 */
export function tryShapeFromNodeSchema(
	context: ShapeFromSchemaParameters,
	nodeSchema: TreeNodeSchemaIdentifier,
): ShapeInfo {
	const { schema, shapes } = context;
	return getOrCreate(shapes, nodeSchema, () => {
		const treeSchema = schema.nodeSchema.get(nodeSchema) ?? fail(0xaf9 /* missing schema */);
		if (treeSchema instanceof LeafNodeStoredSchema) {
			// Allow all string values (but only string values) to be compressed by the id compressor.
			// This allows compressing all compressible identifiers without requiring additional context to know which values could be identifiers.
			// Attempting to compress other string shouldn't have significant overhead,
			// and if any of them do end up compressing, that's a benefit not a bug.
			return treeSchema.leafValue === ValueSchema.String
				? new TreeShape(nodeSchema, true, [], true)
				: new TreeShape(nodeSchema, true, [], false);
		}
		if (treeSchema instanceof ObjectNodeStoredSchema) {
			const fieldsArray: FieldShape[] = [];
			for (const [key, fieldSchema] of treeSchema.objectNodeFields) {
				const fieldShape = tryShapeFromFieldSchema(context, {
					fieldSchema,
					parentNodeSchema: nodeSchema,
					key,
				});
				if (fieldShape === undefined) {
					return polymorphic;
				}
				fieldsArray.push(fieldShape);
			}
			return new TreeShape(nodeSchema, false, fieldsArray);
		}
		return polymorphic;
	});
}

/**
 * Same as {@link tryShapeFromNodeSchema} but for fields with {@link FieldSchemaWithContext} instead of a nodeSchema.
 *
 * @param context - {@link ShapeFromFieldSchemaParameters}.
 * @param fieldSchemaWithContext - {@link FieldSchemaWithContext}.
 * @returns FieldShape if the field has a uniform shape, or undefined if the field is polymorphic.
 */
export function tryShapeFromFieldSchema(
	context: ShapeFromSchemaParameters,
	fieldSchemaWithContext: FieldSchemaWithContext,
): FieldShape | undefined {
	const { schema, policy, shouldEncodeIncrementally, shapes } = context;
	const { fieldSchema, parentNodeSchema, key } = fieldSchemaWithContext;
	// If this field should be encoded incrementally, use polymorphic shape so that they
	// are chunked separately and can be re-used across encodings if they do not change.
	if (shouldEncodeIncrementally(parentNodeSchema, key)) {
		return undefined;
	}
	const kind = policy.fieldKinds.get(fieldSchema.kind) ?? fail(0xafa /* missing FieldKind */);
	if (kind.multiplicity !== Multiplicity.Single) {
		return undefined;
	}
	if (fieldSchema.types?.size !== 1) {
		return undefined;
	}
	const childType = [...fieldSchema.types][0] ?? oob();
	const childShape = tryShapeFromNodeSchema(
		{
			schema,
			policy,
			shouldEncodeIncrementally,
			shapes,
		},
		childType,
	);
	if (childShape instanceof Polymorphic) {
		return undefined;
	}
	return [key, childShape, 1];
}

/**
 * Default settings for use for {@link ChunkPolicy}.
 * Use `makeTreeChunker` to create a policy with the defaults, but leverages to schema.
 */
export const defaultChunkPolicy: ChunkPolicy = {
	// Keep short fields flat and bound the child arrays of long fields.
	sequenceChunkSplitThreshold: 64,
	sequenceChunkInlineThreshold: 16,
	// Current UniformChunk handling doesn't scale well to large chunks, so set a modest size limit:
	uniformChunkNodeCount: 400,
	uniformChunkNodeCountDynamicTargetMax: 25,
	// Without knowing what the schema is, all shapes are possible.
	// Use `makeTreeChunker` to do better.
	shapeFromSchema: () => polymorphic,
};

export const basicOnlyChunkPolicy: ChunkPolicy = {
	sequenceChunkSplitThreshold: Number.POSITIVE_INFINITY,
	sequenceChunkInlineThreshold: Number.POSITIVE_INFINITY,
	uniformChunkNodeCount: 0,
	uniformChunkNodeCountDynamicTargetMax: 0,
	shapeFromSchema: () => polymorphic,
};

/**
 * Policy for how to chunk a tree.
 */
export interface ChunkPolicy {
	/**
	 * Group sequences longer than this into into sequence chunks of this length or less.
	 *
	 * Must be at least 2.
	 * Can be set to `Number.POSITIVE_INFINITY` to never introduce extra sequence chunks.
	 */
	readonly sequenceChunkSplitThreshold: number;

	/**
	 * SequenceChunks this long or shorter may get inlined into their parent chunk.
	 */
	readonly sequenceChunkInlineThreshold: number;

	/**
	 * Maximum total nodes in a {@link UniformChunk} newly constructed by {@link chunkRange}.
	 *
	 * @remarks
	 * This is a chunking heuristic, not an invariant on all uniform chunks.
	 * Existing chunks can be reused without enforcing this limit.
	 * Uniform decoding can also produce larger chunks by repeating a supported tree shape, deferring splitting until editing requires it.
	 */
	readonly uniformChunkNodeCount: number;

	/**
	 * Target maximum top level length for a UniformChunk while a field is being edited.
	 *
	 * @remarks
	 * When {@link splitFieldAtIndex} has to split a chunk to land an attach/detach on a chunk
	 * boundary, chunks whose {@link TreeChunk.topLevelLength} exceeds this value are bisected
	 * recursively until each piece is at or below it, and only the piece holding the target index
	 * is split exactly. This bounds N splits inside an M-sized chunk at the cost of producing a
	 * few extra intermediate chunks.
	 *
	 * Also caps chunks merged by {@link coalesceUniformChunks}, so dynamic chunk sizes
	 * settle around this target.
	 *
	 * Independent of {@link ChunkPolicy.uniformChunkNodeCount}, which only bounds the size of
	 * chunks produced by the initial chunking pass.
	 */
	readonly uniformChunkNodeCountDynamicTargetMax: number;

	/**
	 * Returns information about the shapes trees of type `schema` can take.
	 */
	shapeFromSchema(schema: TreeNodeSchemaIdentifier): ShapeInfo;
}

export interface ChunkCompressor {
	readonly policy: ChunkPolicy;
	/**
	 * Whether to traverse an existing non-uniform chunk to optimize its descendants instead of reusing the subtree.
	 * The callback borrows the chunk without taking ownership of a reference.
	 * Returning `false` preserves the chunk's identity and skips its descendants.
	 * When omitted, existing chunks can be reused without traversal.
	 * Uniform chunks are reused without calling this callback.
	 * Traversal costs are proportional to the content outside reused subtrees.
	 */
	readonly shouldRechunk?: (chunk: TreeChunk) => boolean;
	/**
	 * If the idCompressor is provided, {@link UniformChunk}s with identifiers will be encoded for its in-memory representation.
	 * @remarks
	 * This compression applies to {@link UniformChunk}s when {@link TreeShape.mayContainCompressedIds} is set.
	 * If the `policy` does not use UniformChunks or does not set `mayContainCompressedIds`, then no compression will be applied even when providing `idCompressor`.
	 */
	readonly idCompressor: IIdCompressor | undefined;
}

/**
 * Rechunks the current node's fields, returning one owned BasicChunk reference.
 * Preserves an existing BasicChunk's identity when its child references are unchanged so incremental summary tracking remains valid.
 * In that case, releases the temporary child references acquired during traversal and returns a new reference to the existing parent.
 * Otherwise, transfers the child references to a new parent.
 */
function newBasicChunkTree(
	cursor: ITreeCursorSynchronous,
	policy: ChunkCompressor,
): BasicChunk {
	const existing = tryGetChunk(cursor);
	const fields = new Map(
		mapCursorFields(cursor, () => [cursor.getFieldKey(), chunkField(cursor, policy)]),
	);
	if (
		existing instanceof BasicChunk &&
		existing.fields.size === fields.size &&
		[...fields].every(([key, children]) => {
			const previous = existing.fields.get(key);
			return (
				previous?.length === children.length &&
				children.every((child, index) => child === previous[index])
			);
		})
	) {
		for (const children of fields.values()) {
			for (const child of children) {
				child.referenceRemoved();
			}
		}
		existing.referenceAdded();
		return existing;
	}
	return new BasicChunk(cursor.type, fields, cursor.value);
}

/**
 * Chunk a portion of a field.
 *
 * @param cursor - For a nonempty range, starts on its first node, which need not be the first node of the field or of a chunk.
 * @param chunkCompressor - Heuristics to use when chunking the range.
 * @param length - Number of consecutive siblings to read, including the starting node.
 * The range must fit within the field. For an empty range the cursor must be in field mode and is not moved.
 * @param skipLastNavigation - If true, leaves the cursor on the last node read. Invalid for an empty range.
 * Otherwise, advances past the range, returning to field mode if the range ends at the end of the field.
 */
export function chunkRange(
	cursor: ITreeCursorSynchronous,
	chunkCompressor: ChunkCompressor,
	length: number,
	skipLastNavigation: boolean,
): TreeChunk[] {
	assert(
		!(skipLastNavigation && length === 0),
		0xb58 /* Cannot skip last navigation if length is 0 and thus last navigation already occurred. */,
	);
	assert(
		(cursor.mode === CursorLocationType.Nodes) === length > 0,
		0xb59 /* Should be in nodes mode if not past end */,
	);
	const output: TreeChunk[] = [];
	let remaining = length;
	while (remaining > 0) {
		assert(cursor.mode === CursorLocationType.Nodes, 0x57f /* should be in nodes */);
		const start = cursor.chunkStart;
		let reusedChunk = false;
		// symbol based fast path to check for chunk:
		// return existing chunk with a increased ref count if possible.
		if (start === cursor.fieldIndex) {
			const chunkLength = cursor.chunkLength;
			if (chunkLength <= remaining) {
				const chunk = tryGetChunk(cursor);
				if (
					chunk !== undefined &&
					(chunk instanceof UniformChunk || chunkCompressor.shouldRechunk?.(chunk) !== true)
				) {
					if (
						chunk instanceof SequenceChunk &&
						chunk.subChunks.length <= chunkCompressor.policy.sequenceChunkInlineThreshold
					) {
						// If sequence chunk, and its very short, inline it.
						// Note that this is not recursive: there may be short sequences nested below this which are not inlined.
						for (const subChunk of chunk.subChunks) {
							subChunk.referenceAdded();
							output.push(subChunk);
						}
					} else {
						chunk.referenceAdded();
						output.push(chunk);
					}
					remaining -= chunkLength;
					reusedChunk = true;
					let seek = chunkLength;
					if (skipLastNavigation && remaining === 0) {
						seek -= 1;
					}
					cursor.seekNodes(seek);
				}
			}
		}

		if (!reusedChunk) {
			assert(cursor.mode === CursorLocationType.Nodes, 0x580 /* should be in nodes */);
			const type = cursor.type;
			const shape = chunkCompressor.policy.shapeFromSchema(type);
			if (
				shape instanceof TreeShape &&
				shape.positions.length <= chunkCompressor.policy.uniformChunkNodeCount
			) {
				const nodesPerTopLevelNode = shape.positions.length;
				const maxTopLevelLength = Math.max(
					1,
					Math.floor(chunkCompressor.policy.uniformChunkNodeCount / nodesPerTopLevelNode),
				);
				const maxLength = Math.min(maxTopLevelLength, remaining);
				const newChunk = uniformChunkFromCursor(
					cursor,
					shape,
					maxLength,
					maxLength === remaining && skipLastNavigation,
					chunkCompressor.idCompressor,
				);
				remaining -= newChunk.topLevelLength;
				output.push(newChunk);
			} else {
				// Slow path: copy tree into new basic chunk
				output.push(newBasicChunkTree(cursor, chunkCompressor));
				remaining -= 1;
				if (!skipLastNavigation || remaining !== 0) {
					cursor.nextNode();
				}
			}
		}
	}

	// TODO: Consider coalescing adjacent small, same-shape UniformChunks reused by the fast path
	// when their combined size fits within the applicable chunk size limit.
	// Newly converted runs are already packed by uniformChunkFromCursor.

	return groupChunks(output, chunkCompressor.policy);
}

/**
 * The two-child limit retains the original grouping behavior.
 * Splitting three children into two groups requires a one-child group.
 * These groups can accumulate into deep chains; guaranteeing logarithmic height at this limit requires a different balancing rule.
 */
const binarySequenceChunkSplitThreshold = 2;

/**
 * Groups child arrays into bounded sequences, joining unequal-height boundaries.
 * Consumes the input's owning references and returns owning references to the grouped storage.
 * Limits of at least three keep groups half full with equal leaf depth.
 * The two-child policy retains its original grouping behavior.
 */
export function groupChunks(chunks: TreeChunk[], policy: ChunkPolicy): TreeChunk[] {
	const maximum = Math.floor(policy.sequenceChunkSplitThreshold);
	if (
		maximum === Number.POSITIVE_INFINITY ||
		maximum === binarySequenceChunkSplitThreshold ||
		uniformChunkHeight(chunks, maximum) !== undefined
	) {
		let grouped = chunks;
		while (grouped.length > maximum) {
			grouped = wrapChunkGroups(grouped, maximum);
		}
		return grouped;
	}

	let output: TreeChunk[] = [];
	let height = 0;
	const pending = [chunks.values()];
	while (pending.length > 0) {
		const next = (pending.at(-1) ?? oob()).next();
		if (next.done === true) {
			pending.pop();
			continue;
		}
		const chunk = next.value;
		const nextHeight = chunk instanceof SequenceChunk ? chunk.getBalancedHeight(maximum) : 0;
		if (nextHeight === undefined) {
			assert(chunk instanceof SequenceChunk, 0xe72 /* Unbalanced non-sequence chunk */);
			pending.push(chunk.takeChildren().values());
			continue;
		}
		if (output.length === 0) {
			output.push(chunk);
			height = nextHeight;
		} else if (height === nextHeight) {
			output.push(chunk);
		} else if (height > nextHeight) {
			output.push(...joinChunks(output.pop() ?? oob(), height, chunk, nextHeight, maximum));
		} else {
			const left = output.length === 1 ? (output[0] ?? oob()) : new SequenceChunk(output);
			const leftHeight = output.length === 1 ? height : height + 1;
			output = joinChunks(left, leftHeight, chunk, nextHeight, maximum);
			height = nextHeight;
		}
		if (output.length > maximum) {
			output = wrapChunkGroups(output, maximum);
			height++;
		}
	}
	return output;
}

/** Returns the common height when every child is a balanced group or a leaf. */
function uniformChunkHeight(
	chunks: readonly TreeChunk[],
	maximum: number,
): number | undefined {
	let height: number | undefined;
	for (const chunk of chunks) {
		const next = chunk instanceof SequenceChunk ? chunk.getBalancedHeight(maximum) : 0;
		if (next === undefined || (height !== undefined && height !== next)) {
			return undefined;
		}
		height = next;
	}
	return height ?? 0;
}

/** Consumes equal-height children, distributing them evenly over one level of new groups. */
function wrapChunkGroups(chunks: TreeChunk[], maximum: number): TreeChunk[] {
	const expectedNumberOfGroups = Math.ceil(chunks.length / maximum);
	const childrenPerGroup = Math.floor(chunks.length / expectedNumberOfGroups);
	const extra = chunks.length % expectedNumberOfGroups;
	const output: TreeChunk[] = [];
	let start = 0;
	for (let index = 0; index < expectedNumberOfGroups; index++) {
		const end = start + childrenPerGroup + (index < extra ? 1 : 0);
		const group = new SequenceChunk(chunks.slice(start, end));
		// Cache newly built subtrees now, rather than walking them all on the first edit.
		group.getBalancedHeight(maximum);
		output.push(group);
		start = end;
	}
	assert(start === chunks.length, 0xe73 /* Incomplete chunk grouping */);
	return output;
}

/** Consumes two roots and repairs only their adjoining paths, returning roots at the larger height. */
function joinChunks(
	left: TreeChunk,
	leftHeight: number,
	right: TreeChunk,
	rightHeight: number,
	maximum: number,
): TreeChunk[] {
	if (leftHeight === 0 && rightHeight === 0) {
		return [left, right];
	}
	if (leftHeight === rightHeight) {
		assert(
			left instanceof SequenceChunk && right instanceof SequenceChunk,
			0xe74 /* Expected sequence roots */,
		);
		const minimum = Math.ceil(maximum / 2);
		if (
			left.subChunks.length + right.subChunks.length > maximum &&
			left.subChunks.length >= minimum &&
			right.subChunks.length >= minimum
		) {
			return [left, right];
		}
		return wrapChunkGroups([...left.takeChildren(), ...right.takeChildren()], maximum);
	}
	if (leftHeight > rightHeight) {
		assert(left instanceof SequenceChunk, 0xe75 /* Expected taller sequence root */);
		const leftChildren = left.takeChildren();
		const last = leftChildren.pop() ?? oob();
		leftChildren.push(...joinChunks(last, leftHeight - 1, right, rightHeight, maximum));
		return wrapChunkGroups(leftChildren, maximum);
	}
	assert(right instanceof SequenceChunk, 0xe76 /* Expected taller sequence root */);
	const children = right.takeChildren();
	const first = children.shift() ?? oob();
	return wrapChunkGroups(
		[...joinChunks(left, leftHeight, first, rightHeight - 1, maximum), ...children],
		maximum,
	);
}

/**
 * Chunks `nodes`, read through `adapter`, as the content of one field.
 *
 * @remarks
 * Gives the same chunks as {@link chunkField} gives for a cursor over the same nodes (such as {@link stackTreeFieldCursor}),
 * but reads the nodes directly instead of through a cursor.
 * Fields without children are omitted, as the forest does not store empty fields.
 *
 * The nodes must be in the schema of the policy's shapes.
 */
export function chunkFieldFromAdapter<TNode>(
	nodes: Field<TNode>,
	adapter: CursorAdapter<TNode>,
	chunkCompressor: ChunkCompressor,
): TreeChunk[] {
	const { policy, idCompressor } = chunkCompressor;
	const output: TreeChunk[] = [];
	let index = 0;
	// Same control flow as chunkRange, which never finds existing chunks to reuse in such content.
	while (index < nodes.length) {
		// Not `?? oob()`: a node can be `null` (a null leaf).
		const node = nodes[index] as TNode;
		const type = adapter.type(node);
		const shape = policy.shapeFromSchema(type);
		if (shape instanceof TreeShape && shape.positions.length <= policy.uniformChunkNodeCount) {
			const maxTopLevelLength = Math.max(
				1,
				Math.floor(policy.uniformChunkNodeCount / shape.positions.length),
			);
			const values: TreeValue[] = [];
			let topLevelLength = 0;
			do {
				insertValuesFromAdapter(nodes[index] as TNode, adapter, shape, values, idCompressor);
				topLevelLength++;
				index++;
			} while (
				topLevelLength < maxTopLevelLength &&
				index < nodes.length &&
				adapter.type(nodes[index] as TNode) === type
			);
			output.push(
				UniformChunk.takeValues(
					shape.withTopLevelLength(topLevelLength),
					values,
					idCompressor,
				),
			);
		} else {
			const fields: Map<FieldKey, TreeChunk[]> = new Map();
			for (const key of adapter.keysFromNode(node)) {
				const children = adapter.getFieldFromNode(node, key);
				if (children.length > 0) {
					fields.set(key, chunkFieldFromAdapter(children, adapter, chunkCompressor));
				}
			}
			output.push(new BasicChunk(type, fields, adapter.value(node)));
			index++;
		}
	}
	// Copied to an array of exactly its length, as chunkField does.
	return [...groupChunks(output, policy)];
}

/**
 * {@link insertValues} for a node read through `adapter`.
 */
function insertValuesFromAdapter<TNode>(
	node: TNode,
	adapter: CursorAdapter<TNode>,
	shape: TreeShape,
	values: Value[],
	idCompressor: IIdCompressor | undefined,
): void {
	assert(adapter.type(node) === shape.type, "shape and type must match");
	if (shape.hasValue) {
		const value = adapter.value(node);
		if (
			shape.mayContainCompressedIds &&
			typeof value === "string" &&
			idCompressor !== undefined &&
			isStableNodeIdentifier(value) &&
			// Decompression returns lowercase hex, so keep any other spelling as text.
			!uppercaseHexDigit.test(value)
		) {
			values.push(idCompressor.tryRecompress(value) ?? value);
		} else {
			values.push(value);
		}
	}
	for (const [key, childShape, length] of shape.fieldsArray) {
		const children = adapter.getFieldFromNode(node, key);
		assert(children.length === length, "unexpected field length");
		for (const child of children) {
			insertValuesFromAdapter(child, adapter, childShape, values, idCompressor);
		}
	}
}

/**
 * Repairs structurally edited fields and removes redundant root groups.
 */
export function balanceField(field: ChunkSequenceEditor, policy: ChunkPolicy): void {
	const maximum = Math.floor(policy.sequenceChunkSplitThreshold);
	if (maximum === Number.POSITIVE_INFINITY || field.revision === 0) {
		return;
	}
	const chunks = field.chunks;
	if (
		chunks.length <= maximum &&
		(maximum === binarySequenceChunkSplitThreshold ||
			(uniformChunkHeight(chunks, maximum) !== undefined &&
				// A lone sequence can be balanced but still adds a removable level.
				!(chunks.length === 1 && chunks[0] instanceof SequenceChunk)))
	) {
		return;
	}
	field.transformRange(0, chunks.length, (owned) => {
		let output = groupChunks(owned, policy);
		while (
			maximum > binarySequenceChunkSplitThreshold &&
			output.length === 1 &&
			output[0] instanceof SequenceChunk
		) {
			output = groupChunks(output[0].takeChildren(), policy);
		}
		return output;
	});
}

/** An owned root. Only the root may have fewer than the policy's minimum number of children. */
interface SequenceRoot {
	chunk: TreeChunk;
	height: number;
}

/** Consumes equal-height, balanced children and removes unnecessary root levels. */
function sequenceRoot(
	chunks: TreeChunk[],
	height: number,
	maximum: number,
): SequenceRoot | undefined {
	let children = chunks;
	let childHeight = height;
	if (children.length === 0) {
		return undefined;
	}
	while (children.length > maximum) {
		children = wrapChunkGroups(children, maximum);
		childHeight++;
	}
	if (children.length > 1) {
		return { chunk: new SequenceChunk(children), height: childHeight + 1 };
	}
	let chunk = children[0] ?? oob();
	while (chunk instanceof SequenceChunk && chunk.subChunks.length === 1) {
		chunk = chunk.takeChildren()[0] ?? oob();
		childHeight--;
	}
	return { chunk, height: childHeight };
}

/** Consumes two roots, repairing only their adjoining paths. */
function concatenateRoots(
	left: SequenceRoot | undefined,
	right: SequenceRoot | undefined,
	maximum: number,
): SequenceRoot | undefined {
	if (left === undefined) {
		return right;
	}
	if (right === undefined) {
		return left;
	}
	return sequenceRoot(
		joinChunks(left.chunk, left.height, right.chunk, right.height, maximum),
		Math.max(left.height, right.height),
		maximum,
	);
}

/** Consumes a root and splits exactly at the requested node, retaining whole off-path subtrees. */
function splitRoot(
	root: SequenceRoot,
	index: number,
	compressor: ChunkCompressor,
	maximum: number,
): [SequenceRoot | undefined, SequenceRoot | undefined] {
	const { chunk, height } = root;
	if (index === 0) {
		return [undefined, root];
	}
	if (index === chunk.topLevelLength) {
		return [root, undefined];
	}
	if (chunk instanceof SequenceChunk) {
		const { indexOfChunk, indexWithinChunk } = locateNodeInChunks(chunk.subChunks, index);
		const children = chunk.takeChildren();
		const [left, right] = splitRoot(
			{ chunk: children[indexOfChunk] ?? oob(), height: height - 1 },
			indexWithinChunk,
			compressor,
			maximum,
		);
		return [
			concatenateRoots(
				sequenceRoot(children.slice(0, indexOfChunk), height - 1, maximum),
				left,
				maximum,
			),
			concatenateRoots(
				right,
				sequenceRoot(children.slice(indexOfChunk + 1), height - 1, maximum),
				maximum,
			),
		];
	}
	const chunks = [chunk];
	const split = splitFieldAtIndex(chunks, index, compressor);
	return [
		sequenceRoot(chunks.slice(0, split), 0, maximum),
		sequenceRoot(chunks.slice(split), 0, maximum),
	];
}

/**
 * Consumes an edited root and incoming content.
 * Small edits replace the owning path; split/join handles ranges spanning subtrees.
 */
function spliceRoot(
	root: SequenceRoot,
	range: Range,
	content: SequenceRoot | undefined,
	compressor: ChunkCompressor,
	maximum: number,
): { root: SequenceRoot | undefined; removed: SequenceRoot | undefined } {
	const { chunk, height } = root;
	if (chunk instanceof SequenceChunk && height === 1 && (content?.height ?? 0) <= 1) {
		const children = chunk.takeChildren();
		const start = splitFieldAtIndex(children, range.start, compressor);
		const end = splitFieldAtIndex(children, range.end, compressor);
		const outgoing = children.slice(start, end);
		const inserted =
			content === undefined
				? []
				: content.chunk instanceof SequenceChunk
					? content.chunk.takeChildren()
					: [content.chunk];
		replaceArrayRange(children, start, end, inserted);
		coalesceUniformChunks(children, compressor.policy, {
			start: Math.max(0, start - 1),
			end: Math.min(children.length, start + inserted.length + 1),
		});
		return {
			root: sequenceRoot(children, 0, maximum),
			removed: sequenceRoot(outgoing, 0, maximum),
		};
	}
	if (chunk instanceof SequenceChunk && (content?.height ?? 0) < height) {
		const at = Math.min(range.start, chunk.topLevelLength - 1);
		const location = locateNodeInChunks(chunk.subChunks, at);
		const start = range.start - at + location.indexWithinChunk;
		if (start + range.end - range.start <= location.chunk.topLevelLength) {
			const children = chunk.takeChildren();
			const edited = spliceRoot(
				{ chunk: children[location.indexOfChunk] ?? oob(), height: height - 1 },
				{ start, end: start + range.end - range.start },
				content,
				compressor,
				maximum,
			);
			let replacement = edited.root;
			let first = location.indexOfChunk;
			let count = 1;
			let inserted: TreeChunk[] = [];
			if (replacement !== undefined) {
				if (replacement.height === height) {
					// Promote an overflowing child's two groups into this parent.
					assert(replacement.chunk instanceof SequenceChunk, 0xe77 /* Expected split root */);
					inserted = replacement.chunk.takeChildren();
				} else if (
					children.length > 1 &&
					(replacement.height < height - 1 ||
						(replacement.chunk instanceof SequenceChunk &&
							replacement.chunk.subChunks.length < Math.ceil(maximum / 2)))
				) {
					const neighborIndex = first === 0 ? 1 : first - 1;
					const neighbor = { chunk: children[neighborIndex] ?? oob(), height: height - 1 };
					replacement =
						neighborIndex < first
							? concatenateRoots(neighbor, replacement, maximum)
							: concatenateRoots(replacement, neighbor, maximum);
					first = Math.min(first, neighborIndex);
					count = 2;
					assert(replacement !== undefined, 0xe78 /* Missing repaired root */);
					if (replacement.height === height) {
						assert(
							replacement.chunk instanceof SequenceChunk,
							0xe79 /* Expected repaired groups */,
						);
						inserted = replacement.chunk.takeChildren();
					} else {
						inserted = [replacement.chunk];
					}
				} else {
					inserted = [replacement.chunk];
				}
			}
			replaceArrayRange(children, first, first + count, inserted);
			return {
				root: sequenceRoot(
					children,
					children.length === 1 ? (replacement?.height ?? height - 1) : height - 1,
					maximum,
				),
				removed: edited.removed,
			};
		}
	}
	const [before, tail] = splitRoot(root, range.start, compressor, maximum);
	const [removed, after] =
		tail === undefined
			? [undefined, undefined]
			: splitRoot(tail, range.end - range.start, compressor, maximum);
	return {
		root: concatenateRoots(concatenateRoots(before, content, maximum), after, maximum),
		removed,
	};
}

/**
 * Splices balanced grouped storage without exposing boundary fragments to whole-field regrouping.
 * @remarks
 * Consumes incoming references and returns owned outgoing references on success.
 * Returns undefined without consuming references when the field uses another grouping policy or is not balanced.
 * The caller must validate the node range against the field's length.
 */
export function spliceGroupedField(
	field: ChunkSequenceEditor,
	range: Range,
	content: readonly TreeChunk[],
	compressor: ChunkCompressor,
): TreeChunk[] | undefined {
	const maximum = Math.floor(compressor.policy.sequenceChunkSplitThreshold);
	const chunks = field.chunks;
	if (
		!Number.isFinite(maximum) ||
		maximum <= binarySequenceChunkSplitThreshold ||
		!chunks.some((chunk) => chunk instanceof SequenceChunk)
	) {
		return undefined;
	}
	const height = uniformChunkHeight(chunks, maximum);
	if (height === undefined) {
		return undefined;
	}
	const incoming = groupChunks([...content], compressor.policy);
	const incomingHeight = uniformChunkHeight(incoming, maximum);
	assert(incomingHeight !== undefined, 0xe7a /* Expected balanced incoming chunks */);
	const insertion = sequenceRoot(incoming, incomingHeight, maximum);
	let removed: TreeChunk[] = [];
	field.transformRange(0, chunks.length, (owned) => {
		const root = sequenceRoot(owned, height, maximum);
		assert(root !== undefined, 0xe7b /* Expected grouped field */);
		const edited = spliceRoot(root, range, insertion, compressor, maximum);
		removed = edited.removed === undefined ? [] : [edited.removed.chunk];
		return edited.root === undefined
			? []
			: edited.root.chunk instanceof SequenceChunk
				? edited.root.chunk.takeChildren()
				: [edited.root.chunk];
	});
	return removed;
}

/**
 * Splits chunks in `field` as needed so that `nodeIndex` sits on a chunk boundary.
 * After the call, inserting a chunk at the returned chunk index places its first top-level node at `nodeIndex` within `field`.
 *
 * @remarks
 * When splitting chunks, large chunks are split evenly so that repeated calls to this method (or similar operations)
 * avoid poor worst-case behavior. See {@link ChunkPolicy.uniformChunkNodeCountDynamicTargetMax} for details.
 *
 * @param field - The owning editor or array of {@link TreeChunk}s to split. Modified in place.
 * @param nodeIndex - The index to split at, measured in top-level nodes within the field.
 * Must be in `[0, totalNodes]`, where `totalNodes` is the sum of {@link TreeChunk.topLevelLength}
 * across all chunks in `field`.
 * @param policy - The {@link ChunkCompressor} to use when splitting chunks and re-chunking each side
 * of the split via {@link chunkRange}.
 *
 * @returns The chunk index at which to insert content so that its first top-level node is at `nodeIndex` in `field`.
 */
export function splitFieldAtIndex(
	field: TreeChunk[] | ChunkSequenceEditor,
	nodeIndex: number,
	policy: ChunkCompressor,
): number {
	const chunks = field instanceof ChunkSequenceEditor ? field.chunks : field;
	assertNonNegativeSafeInteger(nodeIndex);
	const length = getFieldLength(chunks);
	assert(nodeIndex <= length, 0xe7c /* Node index exceeds field length */);
	if (nodeIndex === 0) {
		return 0;
	}
	if (nodeIndex === length) {
		return chunks.length;
	}
	const location = locateNodeInChunks(chunks, nodeIndex);
	if (location.indexWithinChunk === 0) {
		return location.indexOfChunk;
	}
	if (field instanceof ChunkSequenceEditor) {
		let splitIndex = 0;
		field.transformRange(location.indexOfChunk, location.indexOfChunk + 1, (owned) => {
			splitIndex = splitFieldAtIndex(owned, location.indexWithinChunk, policy);
			return owned;
		});
		return location.indexOfChunk + splitIndex;
	}
	const bisectThreshold = policy.policy.uniformChunkNodeCountDynamicTargetMax;
	let remaining = location.indexWithinChunk;
	let chunkIndex = location.indexOfChunk;
	while (chunkIndex < chunks.length) {
		if (remaining === 0) {
			return chunkIndex;
		}
		const chunk = chunks[chunkIndex] ?? oob();
		const total = chunk.topLevelLength;
		if (remaining >= total) {
			// nodeIndex is not in this chunk, so move forward one chunk and continue.
			remaining -= total;
			chunkIndex++;
			continue;
		}

		// nodeIndex falls within this chunk, so split the chunk.
		// This does not move the chunkIndex forward: the next iteration might need to split again at the same index.
		//
		// For chunks above the bisect threshold, cut at the midpoint and let the loop descend
		// into whichever half holds nodeIndex. The other half is left untouched.
		const splitPoint = total > bisectThreshold ? Math.floor(total / 2) : remaining;
		let before: TreeChunk[];
		let after: TreeChunk[];
		if (chunk instanceof SequenceChunk) {
			const children = chunk.subChunks.map((child) => {
				child.referenceAdded();
				return child;
			});
			const split = splitFieldAtIndex(children, splitPoint, policy);
			before = groupChunks(children.slice(0, split), policy.policy);
			after = groupChunks(children.slice(split), policy.policy);
		} else if (chunk instanceof UniformChunk) {
			// Preserve the known shape and value encoding rather than inferring a shape from schema again.
			// A polymorphic schema could otherwise convert unaffected siblings to BasicChunks during fallback.
			const shape = chunk.shape.treeShape;
			const valueSplit = splitPoint * shape.valuesPerTopLevelNode;
			before = [
				UniformChunk.takeValues(
					shape.withTopLevelLength(splitPoint),
					chunk.values.slice(0, valueSplit),
					chunk.idCompressor,
				),
			];
			after = [
				UniformChunk.takeValues(
					shape.withTopLevelLength(total - splitPoint),
					chunk.values.slice(valueSplit),
					chunk.idCompressor,
				),
			];
		} else {
			const cursor = chunk.cursor();
			cursor.firstNode();
			before = chunkRange(cursor, policy, splitPoint, false);
			after = chunkRange(cursor, policy, total - splitPoint, true);
		}
		replaceArrayRange(field, chunkIndex, chunkIndex + 1, [...before, ...after]);
		// Each replacement array entry owns a reference, whether constructed above or returned by chunkRange.
		// Release the removed array slot's reference to the original chunk.
		chunk.referenceRemoved();
	}
	assert(remaining === 0, 0xcf9 /* nodeIndex exceeds total node count in field */);
	return chunks.length;
}

/**
 * Coalesce adjacent small same-shape {@link UniformChunk}s into larger {@link UniformChunk}s.
 *
 * @param field - The owning editor or chunks array, modified in place.
 * @param policy - The {@link ChunkPolicy} supplying the per-chunk cap.
 * @param range - Half-open `[start, end)` sub-range of `chunks` (by chunk index) to consider for
 * merging. Defaults to the whole array. `end` must not exceed `chunks.length`.
 *
 * @remarks
 * Size capped at {@link ChunkPolicy.uniformChunkNodeCountDynamicTargetMax} top-level nodes per chunk.
 * @privateRemarks
 * Walks the range from left to right, attempting to merge each chunk with its left neighbor via
 * {@link tryCoalesceUniformChunks}. Performs at most one in-place `splice` on `chunks`. Non-mergeable
 * chunks are passed through unchanged.
 *
 * The per-chunk cap ({@link ChunkPolicy.uniformChunkNodeCountDynamicTargetMax}) intentionally
 * matches the threshold {@link splitFieldAtIndex} uses when bisecting a chunk: if coalescing
 * produced chunks larger than that threshold, a subsequent split would immediately re-divide
 * them, so matching the two keeps repeated split/coalesce cycles from oscillating.
 */
export function coalesceUniformChunks(
	field: TreeChunk[] | ChunkSequenceEditor,
	policy: ChunkPolicy,
	range?: IndexRange,
): void {
	const chunks = field instanceof ChunkSequenceEditor ? field.chunks : field;
	const rangeStart = range?.start ?? 0;
	const rangeEnd = range?.end ?? chunks.length;
	validateIndexRange(rangeStart, rangeEnd, chunks, "coalesceUniformChunks");
	if (rangeEnd - rangeStart < 2) {
		// Zero and 1 chunks are common cases, so as an optimization we return early as there is never anything to do for them.
		return;
	}
	if (field instanceof ChunkSequenceEditor) {
		// A transform refreshes offsets to the end of the sequence, even if nothing merges.
		// Find a mergeable pair first so checking a small range does not trigger that full scan.
		for (let index = rangeStart + 1; index < rangeEnd; index++) {
			const left = chunks[index - 1] ?? oob();
			const right = chunks[index] ?? oob();
			if (
				left instanceof UniformChunk &&
				right instanceof UniformChunk &&
				canCoalesceUniformChunks(left, right, policy)
			) {
				field.transformRange(index - 1, rangeEnd, (owned) => {
					coalesceUniformChunks(owned, policy);
					return owned;
				});
				break;
			}
		}
		return;
	}

	// Updating `chunks` as we go could incur a lot of overhead if there are a lot of chunks after the location we are editing,
	// so we instead build up this separate array which is spliced over the selected range.
	// As we traverse, ownership of the chunks (tracked via the refcounts) is moved to this array.
	const result: TreeChunk[] = [chunks[rangeStart] ?? oob()];
	let mutated = false;
	for (let chunkIndex = rangeStart + 1; chunkIndex < rangeEnd; chunkIndex++) {
		const current = chunks[chunkIndex] ?? oob();
		const previous = result.at(-1) ?? oob();
		const coalesced = tryCoalesceUniformChunks(previous, current, policy);
		if (coalesced === undefined) {
			result.push(current);
		} else {
			result[result.length - 1] = coalesced;
			mutated = true;
		}
	}

	if (mutated) {
		replaceArrayRange(field, rangeStart, rangeEnd, result);
	}
}

/** Checks whether two uniform chunks can merge without changing them. */
function canCoalesceUniformChunks(
	left: UniformChunk,
	right: UniformChunk,
	policy: ChunkPolicy,
): boolean {
	if (!left.shape.treeShape.equals(right.shape.treeShape)) {
		return false;
	}
	// Documents the invariant that all chunks in a single ChunkedForest share its idCompressor.
	// If this assertion ever fires it means a caller mixed chunks from different forests; merging
	// them would silently decompress one side's compressed-id values to the wrong strings.
	const leftCompressor = left.idCompressor;
	const rightCompressor = right.idCompressor;
	assert(
		leftCompressor === undefined ||
			rightCompressor === undefined ||
			leftCompressor === rightCompressor,
		0xd50 /* tryCoalesceUniformChunks: left and right carry different idCompressors */,
	);
	// Keep merged chunks within the limit used when splitting.
	if (
		left.topLevelLength + right.topLevelLength >
		policy.uniformChunkNodeCountDynamicTargetMax
	) {
		return false;
	}
	return true;
}

/**
 * Attempts to combine two adjacent {@link UniformChunk}s into a single {@link UniformChunk}.
 *
 * @remarks
 * Skips if either input is not a {@link UniformChunk}, the {@link TreeShape}s differ, or the
 * combined `topLevelLength` would exceed
 * {@link ChunkPolicy.uniformChunkNodeCountDynamicTargetMax}.
 *
 * Asserts that the two inputs do not carry different non-undefined
 * {@link UniformChunk.idCompressor}s: that case would silently produce a merged chunk whose
 * compressed-id values decompress to incorrect strings under the surviving compressor.
 *
 * Ref-count contract: on success the caller transfers one ref each on `left` and `right` to this
 * function and receives one ref on the returned chunk (which may be `left` itself when `left` was
 * not shared). On failure (`undefined`), the caller's refs on `left` and `right` are unchanged.
 *
 * When `left.isShared()` returns false (refcount === 1), the merged chunk reuses `left`: its
 * values array is extended in place and its shape is updated. This avoids allocating an O(n²)
 * total of value bytes when merging a run of `n` small chunks together.
 *
 * @returns The merged chunk on success, or `undefined` when the pair is not mergeable.
 */
export function tryCoalesceUniformChunks(
	left: TreeChunk,
	right: TreeChunk,
	policy: ChunkPolicy,
): UniformChunk | undefined {
	if (
		!(left instanceof UniformChunk) ||
		!(right instanceof UniformChunk) ||
		!canCoalesceUniformChunks(left, right, policy)
	) {
		return undefined;
	}
	const leftTreeShape = left.shape.treeShape;
	const leftCompressor = left.idCompressor;
	const rightCompressor = right.idCompressor;
	const combinedTopLevel = left.topLevelLength + right.topLevelLength;

	left.assertExternalOwnership();
	right.assertExternalOwnership();
	if (!left.isShared()) {
		// In-place: grow `left` to absorb `right`. `left`'s sole array-slot ref is preserved
		// and returned; `right`'s slot ref is released.
		const scope = left.acquireEditScope();
		try {
			left.append(scope, right.values, right.topLevelLength, rightCompressor);
		} finally {
			scope.close();
		}
		right.referenceRemoved();
		return left;
	}

	// Left is shared: build a fresh merged chunk and release the two inputs.
	const merged = UniformChunk.takeValues(
		leftTreeShape.withTopLevelLength(combinedTopLevel),
		[...left.values, ...right.values],
		leftCompressor ?? rightCompressor,
	);
	left.referenceRemoved();
	right.referenceRemoved();
	return merged;
}

const uppercaseHexDigit = /[A-F]/;

/**
 * Extracts values from the current cursor position according to the provided tree shape.
 *
 * Walks through the tree structure defined by the shape, extracting values from leaf nodes
 * and recursively processing child fields. If an ID compressor is provided, compressible
 * string values (stable node identifiers) will be recompressed for optimal storage.
 *
 * @param cursor - Tree cursor positioned at the node to extract values from
 * @param shape - The tree shape defining the structure to extract
 * @param values - Array to append the extracted values to
 * @param idCompressor - Optional compressor used to encode string values that are compressible by the idCompressor for in-memory representation.
 * If the idCompressor is not provided, the values will be the original uncompressed values.
 */
export function insertValues(
	cursor: ITreeCursorSynchronous,
	shape: TreeShape,
	values: Value[],
	idCompressor?: IIdCompressor,
): void {
	assert(shape.type === cursor.type, 0x582 /* shape and type must match */);

	// TODO:Perf:
	// Fast path for already part of a uniform chunk with matching shape

	// Slow path: walk shape and cursor together, inserting values.
	if (shape.hasValue) {
		const value = cursor.value;
		if (
			shape.mayContainCompressedIds &&
			typeof value === "string" &&
			idCompressor !== undefined &&
			isStableNodeIdentifier(value) &&
			// Decompression returns lowercase hex, so keep any other spelling as text.
			!uppercaseHexDigit.test(value)
		) {
			values.push(idCompressor.tryRecompress(value) ?? value);
		} else {
			values.push(value);
		}
	}
	for (const [key, childShape, length] of shape.fieldsArray) {
		cursor.enterField(key);
		let count = 0;
		for (let inNodes = cursor.firstNode(); inNodes; inNodes = cursor.nextNode()) {
			insertValues(cursor, childShape, values, idCompressor);
			count++;
		}
		cursor.exitField();
		assert(length === count, 0x583 /* unexpected field length */);
	}
}

/**
 * Read up to `maxTopLevelLength` nodes from `cursor`, stopping when limit is hit or type of node changes.
 *
 * This requires that the all trees with matching type match the provided shape.
 * This cannot be used if other shapes are possible for this type.
 *
 * If this stops early due to the type changing, `skipLastNavigation` is not involved:
 * `skipLastNavigation` only determines if the cursor will be left on the node after the last one (possibly exiting the field)
 * if the full length is used.
 *
 * @param idCompressor - compressor used to encoded string values that are compressible by the idCompressor for in-memory representation.
 * If the idCompressor is not provided, the values will be the original uncompressed values.
 */
export function uniformChunkFromCursor(
	cursor: ITreeCursorSynchronous,
	shape: TreeShape,
	maxTopLevelLength: number,
	skipLastNavigation: boolean,
	idCompressor?: IIdCompressor,
): UniformChunk {
	// TODO:
	// This could have a fast path for consuming already uniformly chunked data with matching shape.

	const values: TreeValue[] = [];
	let topLevelLength = 1;
	while (topLevelLength <= maxTopLevelLength) {
		insertValues(cursor, shape, values, idCompressor);
		if (topLevelLength === maxTopLevelLength) {
			if (!skipLastNavigation) {
				cursor.nextNode();
			}
			break;
		}
		cursor.nextNode();
		if (cursor.type !== shape.type) {
			break;
		}
		topLevelLength += 1;
	}
	return UniformChunk.takeValues(
		shape.withTopLevelLength(topLevelLength),
		values,
		idCompressor,
	);
}
