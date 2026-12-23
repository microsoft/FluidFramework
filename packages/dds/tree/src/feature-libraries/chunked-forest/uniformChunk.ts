/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, compareArrays, oob, fail } from "@fluidframework/core-utils/internal";
import type { SessionSpaceCompressedId, IIdCompressor } from "@fluidframework/id-compressor";

import {
	CursorLocationType,
	type FieldKey,
	type FieldUpPath,
	type PathRootPrefix,
	type Range,
	type TreeNodeSchemaIdentifier,
	type TreeValue,
	type UpPath,
	type Value,
	type ChunkedCursor,
	type TreeChunk,
	cursorChunk,
	dummyRoot,
} from "../../core/index.js";
import { getOrCreate, hasSome } from "../../util/index.js";
import { SynchronousCursor, prefixFieldPath, prefixPath } from "../treeCursorUtils.js";
import type { ChunkInlineCursor } from "./chunkCursor.js";

import {
	type ChunkEditCursor,
	type EditableChunk,
	getFieldLength,
	validateChunkEditRange,
} from "./chunkEditing.js";
import { type ChunkEditScope, MutableChunk } from "./chunkSequence.js";

const ownedValues = Symbol("owned uniform values");

/**
 * Create a tree chunk with ref count 1.
 *
 * @param shape - describes the semantics and layout of `values`.
 * @param values - provides exclusive ownership of this array to this object (which might mutate it in the future).
 */
export function uniformChunk(shape: ChunkShape, values: TreeValue[]): TreeChunk {
	return UniformChunk.takeValues(shape, values);
}

/**
 * Chunk which handles a sequence of trees with identical "shape" (see `TreeShape`).
 *
 * Separates shape from content,
 * allowing deduplication of shape information and storing of content as a flat sequence of values.
 */
export class UniformChunk extends MutableChunk implements EditableChunk {
	#compressor: undefined | Pick<IIdCompressor, "decompress">;
	#chunkShape: ChunkShape;
	readonly #chunkValues: TreeValue[];

	public override hasStableTopLevelLength(): boolean {
		return false;
	}

	public get shape(): ChunkShape {
		return this.#chunkShape;
	}

	public get values(): readonly TreeValue[] {
		return this.#chunkValues;
	}

	public get idCompressor(): undefined | Pick<IIdCompressor, "decompress"> {
		return this.#compressor;
	}

	/** Transfers exclusive ownership of a buffer, including buffers reused by decoding. */
	public static takeValues(
		shape: ChunkShape,
		values: TreeValue[],
		idCompressor?: Pick<IIdCompressor, "decompress">,
	): UniformChunk {
		return new UniformChunk(shape, values, idCompressor, ownedValues);
	}
	/**
	 * Create a tree chunk with ref count 1.
	 *
	 * @param shape - describes the semantics and layout of `values`.
	 * @param values - Values copied into the chunk unless transferred by {@link UniformChunk.takeValues}.
	 */
	public constructor(
		shape: ChunkShape,
		values: TreeValue[],
		idCompressor?: Pick<IIdCompressor, "decompress">,
		ownership?: typeof ownedValues,
	) {
		super();
		this.#chunkShape = shape;
		this.#chunkValues = ownership === ownedValues ? values : [...values];
		this.#compressor = shape.treeShape.mayContainCompressedIds ? idCompressor : undefined;
		assert(
			shape.treeShape.valuesPerTopLevelNode * shape.topLevelLength === values.length,
			0x4c3 /* invalid number of values for shape */,
		);
	}

	public get topLevelLength(): number {
		return this.shape.topLevelLength;
	}

	public supportsRootEdits(): boolean {
		return true;
	}

	public clone(): UniformChunk {
		this.assertCloneable();
		return new UniformChunk(this.shape, this.#chunkValues, this.idCompressor);
	}

	public cursor(): Cursor {
		this.assertReadable();
		return new Cursor(this);
	}

	public getEditCursor(scope?: ChunkEditScope): Cursor & ChunkEditCursor {
		assert(!this.isShared(), 0xe13 /* Editing requires exclusive chunk ownership */);
		const activeScope = scope ?? this.acquireEditScope(true);
		activeScope.assertFor(this);
		assert(activeScope.preserveLength, 0xe7e /* Uniform cursor requires fixed length */);
		return new Cursor(this, activeScope);
	}

	/** Appends compatible values through a length-changing editing scope. */
	public append(
		scope: ChunkEditScope,
		values: readonly TreeValue[],
		length: number,
		idCompressor?: Pick<IIdCompressor, "decompress">,
	): void {
		scope.assertFor(this);
		assert(!scope.preserveLength, 0xe7f /* Append in fixed-length edit */);
		assert(
			Number.isSafeInteger(length) &&
				length > 0 &&
				values.length === length * this.shape.treeShape.valuesPerTopLevelNode,
			0xe80 /* Invalid append length or values */,
		);
		assert(
			this.idCompressor === undefined ||
				idCompressor === undefined ||
				this.idCompressor === idCompressor,
			0xe81 /* Incompatible chunk compressors */,
		);
		scope.mutate(() => {
			const count = values.length;
			for (let index = 0; index < count; index++) {
				const value = values[index];
				assert(value !== undefined, 0xe82 /* Missing appended value */);
				this.#chunkValues.push(value);
			}
			this.#chunkShape = this.shape.treeShape.withTopLevelLength(this.topLevelLength + length);
			if (this.shape.treeShape.mayContainCompressedIds) {
				this.#compressor ??= idCompressor;
			}
		});
	}

	/** Writes a prevalidated, shape-preserving range of leaf values. */
	public replaceValues(
		scope: ChunkEditScope,
		start: number,
		values: readonly TreeValue[],
	): void {
		scope.assertFor(this);
		assert(
			start >= 0 && start + values.length <= this.#chunkValues.length,
			0xe83 /* Invalid value range */,
		);
		scope.mutate(() => {
			for (let index = 0; index < values.length; index++) {
				const value = values[index];
				assert(value !== undefined, 0xe17 /* Missing replacement value */);
				this.#chunkValues[start + index] = value;
			}
		});
	}

	/** Swaps a prevalidated leaf range with an externally owned incoming chunk. */
	public swapValues(scope: ChunkEditScope, start: number, incoming: UniformChunk): void {
		scope.assertFor(this);
		assert(
			start >= 0 && start + incoming.values.length <= this.values.length,
			0xe84 /* Invalid value range */,
		);
		const incomingScope = incoming.acquireEditScope(true);
		try {
			scope.mutate(() =>
				incomingScope.mutate(() => {
					for (let index = 0; index < incoming.#chunkValues.length; index++) {
						const previous = this.#chunkValues[start + index];
						const value = incoming.#chunkValues[index];
						assert(
							previous !== undefined && value !== undefined,
							0xe15 /* Missing leaf value */,
						);
						this.#chunkValues[start + index] = value;
						incoming.#chunkValues[index] = previous;
					}
				}),
			);
		} finally {
			incomingScope.close();
		}
	}

	protected onUnreferenced(): void {}
}

/**
 * The "shape" of a field.
 *
 * Requires that all trees in the field have the same shape, which is described by `TreeShape`.
 * Note that this requirement means that not all fields can be described using this type.
 */
export type FieldShape = readonly [FieldKey, TreeShape, number];

/**
 * Maximum topLevelLength value (exclusive) for which {@link TreeShape.withTopLevelLength}
 * caches the resulting {@link ChunkShape}. Values at or above this threshold always
 * create a new instance to prevent unbounded cache growth.
 *
 * @remarks
 * This value is an estimation of the general size needed to cover current workflows,
 * not a researched constant, and is safe to tune as workloads change.
 *
 * Raising this value captures more chunk sizes in the cache, at the cost of
 * each `TreeShape` retaining up to `chunkShapeCacheLimit - 1` cached entries for the
 * lifetime of the shape. Lowering it reduces memory held per `TreeShape` but forces
 * small chunks, where the relative cost of rebuilding `positions` is highest, to pay
 * the construction cost on every call.
 */
const chunkShapeCacheLimit = 8;

/**
 * The "shape" of a tree.
 * Does not contain the actual values from  the tree, but describes everything else,
 * including where the values would be found in a flat values array.
 *
 * Note that since this requires fields to have uniform shapes (see `FieldShape`),
 * not all trees can have their shape described using this type.
 */
export class TreeShape {
	public readonly fields: ReadonlyMap<FieldKey, OffsetShape>;
	public readonly fieldsOffsetArray: readonly OffsetShape[];
	public readonly valuesPerTopLevelNode: number;

	/**
	 * Information about every node in this shape.
	 * The root is first, and all indexes it uses to refer to other nodes are indexes into this array.
	 * Beyond that the ordering is an implementation detail of this shape.
	 * @remarks
	 * Use of this in contexts where there might be multiple top-level nodes requires some additional care.
	 * For example {@link Cursor} derives each node's actual position info from this shared
	 * array plus the node's top-level index within the chunk.
	 */
	public get positions(): readonly NodePositionInfo[] {
		if (this.#positions === undefined) {
			const positions: NodePositionInfo[] = [];
			appendPositions(positions, this, undefined, dummyRoot, 0, undefined, this, 1, 0);
			this.#positions = positions;
		}
		return this.#positions;
	}

	/**
	 * {@link TreeShape.positions}, created on first use.
	 * @remarks
	 * Many shapes are only used within other shapes, whose positions are created from their structure without needing these.
	 */
	#positions: NodePositionInfo[] | undefined;

	/**
	 * The number of nodes in one top-level tree of this shape: the length of {@link TreeShape.positions}.
	 */
	public readonly nodeCount: number;

	/**
	 * Whether chunks using this shape (including any descendant leaf within it) may contain values compressed by the {@link UniformChunk.idCompressor}.
	 *
	 * @remarks
	 * For string leaf nodes, this can be explicitly set to `true` to indicate that the value may be a compressed id
	 * stored as a number that needs to be decompressed back to a string.
	 * For non-leaf nodes, this is automatically derived from whether any child shapes have it set.
	 */
	public readonly mayContainCompressedIds: boolean;

	/**
	 * Cache for ChunkShape instances created by {@link withTopLevelLength}.
	 * `topLevelLength` is always a positive integer (enforced by the {@link ChunkShape} constructor),
	 * so the cache only ever holds entries for values in `1..chunkShapeCacheLimit - 1` to prevent unbounded growth.
	 */
	private readonly chunkShapeCache: Map<number, ChunkShape> = new Map();

	/**
	 * @param type - {@link TreeNodeSchemaIdentifier} used to compare shapes.
	 * @param hasValue - whether or not the TreeShape has a value.
	 * @param fieldsArray - an array of {@link FieldShape} values, which contains a TreeShape for each FieldKey.
	 *
	 * @param maybeCompressedIdLeaf - whether the value may have been compressed by the {@link UniformChunk.idCompressor}.
	 * Can only be explicitly set to `true` on string leaf nodes; otherwise this constructor asserts.
	 * For non-leaf nodes, {@link TreeShape.mayContainCompressedIds} is automatically derived from child shapes.
	 */
	public constructor(
		public readonly type: TreeNodeSchemaIdentifier,
		public readonly hasValue: boolean,
		public readonly fieldsArray: readonly FieldShape[],
		maybeCompressedIdLeaf: boolean = false,
	) {
		assert(
			hasValue === false || fieldsArray.length === 0,
			0xcef /* only non-leaf can have fields */,
		);
		if (maybeCompressedIdLeaf) {
			assert(
				hasValue && type === "com.fluidframework.leaf.string",
				0xcf0 /* only strings can opt into maybeCompressedIdLeaf */,
			);
		}
		// For non-leaf nodes, derive from whether any child shapes contain compressed ids.
		this.mayContainCompressedIds =
			maybeCompressedIdLeaf || fieldsArray.some(([, shape]) => shape.mayContainCompressedIds);
		const fields: Map<FieldKey, OffsetShape> = new Map();
		let numberOfValues = hasValue ? 1 : 0;
		let nodeCount = 1;
		let fieldIndex = 0;
		for (const [k, f, length] of fieldsArray) {
			assert(!fields.has(k), 0x4c5 /* no duplicate keys */);
			const offset = new OffsetShape(f, length, nodeCount, k, fieldIndex);
			fields.set(k, offset);
			nodeCount += f.nodeCount * length;
			numberOfValues += f.valuesPerTopLevelNode * length;
			fieldIndex++;
		}
		this.fields = fields;
		this.valuesPerTopLevelNode = numberOfValues;
		this.nodeCount = nodeCount;

		this.fieldsOffsetArray = [...fields.values()];
	}

	public equals(other: TreeShape): boolean {
		// Shapes are commonly shared (e.g. all chunks from one chunker reference the same instance), so
		// short-circuit on reference identity to avoid the full structural walk in the common case.
		if (this === other) {
			return true;
		}

		// A given type usually only has one shape, so check it next to speed up the false case.
		if (this.type !== other.type) {
			return false;
		}

		// TODO: either dedupe instances and/or store a collision resistant hash for fast compare.

		if (
			!compareArrays(
				this.fieldsArray,
				other.fieldsArray,
				([k, f, l], [k2, f2, l2]) => k === k2 && l === l2 && f.equals(f2),
			)
		) {
			return false;
		}
		return (
			this.hasValue === other.hasValue &&
			this.mayContainCompressedIds === other.mayContainCompressedIds
		);
	}

	public withTopLevelLength(topLevelLength: number): ChunkShape {
		if (topLevelLength < chunkShapeCacheLimit) {
			return getOrCreate(
				this.chunkShapeCache,
				topLevelLength,
				() => new ChunkShape(this, topLevelLength),
			);
		}
		return new ChunkShape(this, topLevelLength);
	}
}

/**
 * Appends the {@link TreeShape.positions} of a tree of shape `shape` to `output`, in depth first pre-order,
 * as positions within the tree whose positions `output` holds.
 * @param parentPosition - Index in `output` of the tree's parent, or undefined for the root of `output`.
 * @param containingShape - Shape of the sequence the tree is part of (see {@link NodePositionInfo.shape}).
 * @param valueOffset - Offset of the tree's first value.
 */
function appendPositions(
	output: NodePositionInfo[],
	shape: TreeShape,
	parentPosition: number | undefined,
	parentField: FieldKey,
	parentIndex: number,
	indexOfParentField: number | undefined,
	containingShape: TreeShape,
	topLevelLength: number,
	valueOffset: number,
): void {
	const position = output.length;
	output.push(
		new NodePositionInfo(
			parentPosition === undefined ? undefined : output[parentPosition],
			parentField,
			parentIndex,
			indexOfParentField,
			parentPosition,
			containingShape,
			topLevelLength,
			valueOffset,
		),
	);
	let childValueOffset = valueOffset + (shape.hasValue ? 1 : 0);
	let fieldIndex = 0;
	for (const [key, childShape, length] of shape.fieldsArray) {
		for (let index = 0; index < length; index++) {
			appendPositions(
				output,
				childShape,
				position,
				key,
				index,
				fieldIndex,
				childShape,
				length,
				childValueOffset + childShape.valuesPerTopLevelNode * index,
			);
		}
		childValueOffset += childShape.valuesPerTopLevelNode * length;
		fieldIndex++;
	}
}
/**
 * The shape (see `TreeShape`) of a sequence of trees, all with the same shape (like `FieldShape`, but without a field key).
 *
 * @remarks
 * Paired with a value array, this lets a {@link UniformChunk} be traversed like a tree by a
 * {@link ChunkedCursor}. The {@link Cursor} derives each node's position info from the
 * shared {@link TreeShape.positions} plus the node's top-level index.
 *
 * TODO: consider storing shape information in WASM
 */
export class ChunkShape {
	public constructor(
		public readonly treeShape: TreeShape,
		public readonly topLevelLength: number,
	) {
		assert(topLevelLength > 0, 0x4c6 /* topLevelLength must be greater than 0 */);
	}

	public equals(other: ChunkShape): boolean {
		// TODO: either dedup instances and/or store a collision resistant hash for fast compare.
		return this.topLevelLength === other.topLevelLength && this.treeShape === other.treeShape;
	}
}

/**
 * Shape of a field (like `FieldShape`) but with information about how it would be offset within a chunk because of its parents.
 */
class OffsetShape {
	/**
	 * @param shape - the shape of each child in this field
	 * @param topLevelLength - number of top level nodes in this sequence chunk (either field within a chunk, or top level chunk)
	 * @param offset - number of nodes before this in the parent's subtree. The nodes are considered in depth first pre order
	 * traversal, so a parent is the first node in its subtree (before its children) with offset 0
	 * @param key - field key
	 * @param indexOfParentField - index to this shape in the parent's array of fields
	 */
	public constructor(
		public readonly shape: TreeShape,
		public readonly topLevelLength: number,
		public readonly offset: number,
		public readonly key: FieldKey,
		public readonly indexOfParentField: number | undefined,
	) {}
}

/**
 * Information about a node at a specific position within one top-level tree of a {@link TreeShape}.
 */
class NodePositionInfo implements UpPath {
	/**
	 * @param parent - The parent node's {@link NodePositionInfo} or `undefined` for a root.
	 * @param parentField - The {@link FieldKey} of the field this node occupies within its parent.
	 * @param parentIndex - indexWithinParentField
	 * @param indexOfParentField - Which field of the parent `parentIndex` is indexing into to locate this.
	 * @param indexOfParentPosition - Index of this node's parent in {@link TreeShape.positions}
	 * @param shape - Shape of the top level sequence this node is part of
	 * @param topLevelLength - Number of siblings in this node's field. For a root this is unused
	 * @param valueOffset - Offset of this node's value within one top-level tree's slice of the chunk's flat `values` array;
	 * only valid when `shape.hasValue` (otherwise it's where the value would have gone, and should not be used to read a value).
	 */
	public constructor(
		public readonly parent: NodePositionInfo | undefined, // TODO; general UpPath to allow prefixing here?
		public readonly parentField: FieldKey,
		public readonly parentIndex: number,
		public readonly indexOfParentField: number | undefined,
		public readonly indexOfParentPosition: number | undefined,
		public readonly shape: TreeShape, // Shape of sequence that contains this node (top level is parent of this node)
		public readonly topLevelLength: number,
		public readonly valueOffset: number,
	) {}
}

/**
 * The cursor implementation for `UniformChunk`.
 *
 * @remarks
 * Tracks a flat `positionIndex` and derives each node's position info from the shape's shared
 * {@link TreeShape.positions} plus the node's top-level index.
 */
class Cursor
	extends SynchronousCursor
	implements ChunkedCursor, ChunkInlineCursor, ChunkEditCursor
{
	public get rootLength(): number {
		return this.shape.topLevelLength;
	}

	private positionIndex!: number; // When in fields mode, this points to the parent node.

	/** Position info for the current node, or `undefined` when in root field. */
	private nodePositionInfo: NodePositionInfo | undefined;

	/** Which top-level node of the chunk the current position is within. Valid when nodePositionInfo !== undefined. */
	private topLevelIndex: number = 0;

	// Cached constants for faster access.
	/** The chunk's shape. */
	private readonly shape: ChunkShape;
	/** The chunk's per-tree shape (shape of each top-level tree). */
	private readonly treeShape: TreeShape;
	/** Number of positions in one top-level tree (treeShape.nodeCount). */
	private readonly nodeLength: number;
	/** Number of values per top-level node (treeShape.valuesPerTopLevelNode). */
	private readonly stride: number;

	public mode: CursorLocationType = CursorLocationType.Fields;

	// Undefined when not in fields mode.
	private fieldKey?: FieldKey;

	// Valid only in fields mode. Can be past end for empty fields.
	// This is redundant with fieldKey above (but might be worth keeping for perf), and could be removed.
	private indexOfField: number = 0;
	readonly #chunk: UniformChunk;
	readonly #scope: ChunkEditScope | undefined;

	// TODO: support prefix (path above root, including index offset of chunk in its containing field)
	public constructor(chunk: UniformChunk, scope?: ChunkEditScope) {
		super();
		this.#chunk = chunk;
		this.#scope = scope;
		this.shape = this.#chunk.shape;
		this.treeShape = this.shape.treeShape;
		this.nodeLength = this.treeShape.nodeCount;
		this.stride = this.treeShape.valuesPerTopLevelNode;
		this.fieldKey = dummyRoot;
		this.#moveToPosition(0);
	}

	public get [cursorChunk](): UniformChunk | undefined {
		return this.atChunkRoot() ? this.#chunk : undefined;
	}

	public atChunkRoot(): boolean {
		assert(
			(this.fieldKey === undefined) === (this.mode === CursorLocationType.Nodes),
			0x560 /* expect valid field key */,
		);
		return (
			this.nodePositionInfo === undefined ||
			(this.nodePositionInfo.parent === undefined && this.fieldKey === undefined)
		);
	}

	public fork(): Cursor {
		assert(this.#scope === undefined, 0xe85 /* Cannot fork editing cursor */);
		const cursor = new Cursor(this.#chunk);
		cursor.mode = this.mode;
		cursor.fieldKey = this.fieldKey;
		cursor.indexOfField = this.indexOfField;
		cursor.#moveToPosition(this.positionIndex);
		return cursor;
	}

	/**
	 * Change the current node within the chunk.
	 *
	 * @param positionIndex - flat position index of the newly selected node. This is NOT an index
	 * within a field, and is not bounds checked.
	 *
	 * @remarks
	 * Decomposes the index into {@link Cursor.topLevelIndex} and {@link Cursor.nodePositionInfo}.
	 * See `nodeInfo` for getting data about the current node.
	 *
	 */
	#moveToPosition(positionIndex: number): void {
		this.positionIndex = positionIndex;
		if (positionIndex === 0) {
			this.nodePositionInfo = undefined;
			assert(this.mode === CursorLocationType.Fields, 0x562 /* expected root to be a field */);
			return;
		}
		const decoded = this.#decodePosition(positionIndex);
		this.topLevelIndex = decoded.topLevelIndex;
		this.nodePositionInfo = decoded.info;
	}

	/**
	 * Decode a flat `positionIndex` into its components.
	 *
	 * @param positionIndex - flat position index of the node to decode. Must be greater than 0;
	 * @returns the node's index within {@link TreeShape.positions} (`withinTree`), which top-level
	 * tree holds it (`topLevelIndex`), and the corresponding shared {@link NodePositionInfo} (`info`).
	 */
	#decodePosition(positionIndex: number): {
		withinTree: number;
		topLevelIndex: number;
		info: NodePositionInfo;
	} {
		const offset = positionIndex - 1;
		// Find the node's index within treeShape.positions, then which top-level tree holds it.
		const withinTree = offset % this.nodeLength; // remainder
		const topLevelIndex = (offset - withinTree) / this.nodeLength; // quotient
		const info = this.treeShape.positions[withinTree] ?? oob();
		return { withinTree, topLevelIndex, info };
	}

	/**
	 * Build a standalone {@link UpPath} for the node at `positionIndex`. O(depth) allocation.
	 *
	 * @remarks
	 * walks the shared per-tree {@link TreeShape.positions} and applies the top-level index
	 * at each level. Mirrors how the `BasicChunk` cursor allocates paths.
	 */
	#materializePath(positionIndex: number): UpPath | undefined {
		if (positionIndex === 0) {
			return undefined;
		}
		const { withinTree, topLevelIndex, info } = this.#decodePosition(positionIndex);
		if (info.parent === undefined) {
			// Top-level node: its parent is the (prefixed) chunk root.
			return { parent: undefined, parentField: info.parentField, parentIndex: topLevelIndex };
		}
		return {
			parent: this.#materializePath(
				positionIndex - withinTree + (info.indexOfParentPosition ?? oob()),
			),
			parentField: info.parentField,
			parentIndex: info.parentIndex,
		};
	}

	/**
	 * Gets information about the current node.
	 *
	 * When in Nodes mode, this means the node this cursor is current at.
	 * When if fields mode, this means the node which is the parent of the current field.
	 * This cursor is in Nodes mode at the root, so there is no case where a fields mode does not have a parent.
	 *
	 * @param requiredMode - asserts that the mode matches this. Since the semantics of this function are somewhat mode dependent,
	 * providing this ensures that the caller knows what the results will mean.
	 */
	#nodeInfo(requiredMode: CursorLocationType): NodePositionInfo {
		assert(this.mode === requiredMode, 0x4c8 /* tried to access cursor when in wrong mode */);
		assert(
			this.nodePositionInfo !== undefined,
			0x53e /* can not access nodeInfo in root field */,
		);
		return this.nodePositionInfo;
	}

	public nextField(): boolean {
		this.indexOfField++;
		const fields = this.#nodeInfo(CursorLocationType.Fields).shape.fieldsArray;
		if (this.indexOfField < fields.length) {
			const fieldArr = fields[this.indexOfField] ?? oob();
			this.fieldKey = fieldArr[0];
			return true;
		}
		this.exitField();
		return false;
	}

	public exitField(): void {
		assert(this.mode === CursorLocationType.Fields, 0x4c9 /* exitField when in wrong mode */);
		assert(this.nodePositionInfo !== undefined, 0x563 /* can not exit root field */);
		this.fieldKey = undefined;
		this.mode = CursorLocationType.Nodes;
	}

	public getFieldKey(): FieldKey {
		return this.fieldKey ?? fail(0xb09 /* not in a field */);
	}

	public getFieldLength(): number {
		assert(
			this.mode === CursorLocationType.Fields,
			0x53f /* tried to access cursor when in wrong mode */,
		);
		if (this.nodePositionInfo === undefined) {
			return this.shape.topLevelLength;
		}
		const fieldInfo = this.nodePositionInfo.shape.fieldsArray[this.indexOfField];
		if (fieldInfo === undefined) {
			return 0;
		}
		return fieldInfo[2];
	}

	/**
	 * Implements {@link ChunkEditCursor.trySplice} for shape-preserving leaf replacement.
	 * @remarks
	 * Supports both an owned inline field and the root sequence without changing the chunk's {@link TreeShape}.
	 * An owning parent's generic splice can use this to replace top-level leaves without splitting the {@link UniformChunk}.
	 */
	public trySplice(range: Range, content: readonly TreeChunk[]): TreeChunk[] | undefined {
		assert(this.#scope !== undefined, 0xe86 /* Edit scope required */);
		this.#scope.assertFor(this.#chunk);
		assert(!this.#chunk.isShared(), 0xe14 /* Editing requires exclusive chunk ownership */);
		validateChunkEditRange(range, this.getFieldLength());
		const count = range.end - range.start;
		if (getFieldLength(content) !== count) {
			// Changing a nested field's length changes the shared TreeShape.
			// The top-level sequence could be resized without changing TreeShape, but that case is not implemented here.
			return undefined;
		}
		if (count === 0) {
			// Empty chunks still carry owned references, which a successful splice must consume.
			for (const chunk of content) {
				chunk.referenceRemoved();
			}
			return [];
		}
		const field = this.nodePositionInfo?.shape.fieldsOffsetArray[this.indexOfField];
		const shape = this.nodePositionInfo === undefined ? this.treeShape : field?.shape;
		if (shape?.hasValue !== true) {
			// Only leaf replacement is implemented. Same-shape subtree replacement could copy a larger value range.
			return undefined;
		}
		// A leaf occupies one value slot. Nested position offsets are relative to one top-level tree,
		// so add that tree's offset in the chunk before indexing the flat values array.
		let valueOffset = range.start;
		if (this.nodePositionInfo !== undefined) {
			const withinTree = this.positionIndex - 1 - this.topLevelIndex * this.nodeLength;
			const firstChild =
				this.treeShape.positions[withinTree + (field ?? oob()).offset] ?? oob();
			valueOffset += this.topLevelIndex * this.stride + firstChild.valueOffset;
		}
		const incoming = content[0];
		if (
			content.length === 1 &&
			incoming instanceof UniformChunk &&
			!incoming.isShared() &&
			incoming.shape.treeShape.equals(shape) &&
			incoming.idCompressor === this.#chunk.idCompressor
		) {
			// Reuse the exclusively owned incoming chunk as the outgoing content by swapping value slots.
			// Matching shapes and compressor identities make raw values interchangeable, including compressed IDs.
			this.#chunk.swapValues(this.#scope, valueOffset, incoming);
			return [incoming];
		}
		// Validate and read every incoming leaf before mutating storage or consuming references.
		// This keeps unsupported edits side-effect free. Cursor reads also decode IDs with the source compressor.
		const values: TreeValue[] = [];
		for (const chunk of content) {
			const cursor = chunk.cursor();
			for (let index = 0; index < chunk.topLevelLength; index++) {
				cursor.enterNode(index);
				if (cursor.type !== shape.type || cursor.firstField()) {
					return undefined;
				}
				const value = cursor.value;
				assert(value !== undefined, 0xe16 /* Leaf replacement must have a value */);
				values.push(value);
				cursor.exitNode();
			}
		}
		// Outgoing values keep their original encoding and compressor; decoded incoming strings can be stored directly.
		const removed = UniformChunk.takeValues(
			shape.withTopLevelLength(count),
			this.#chunk.values.slice(valueOffset, valueOffset + count),
			this.#chunk.idCompressor,
		);
		this.#chunk.replaceValues(this.#scope, valueOffset, values);
		for (const chunk of content) {
			chunk.referenceRemoved();
		}
		return [removed];
	}

	public release(commit = true): void {
		this.#scope?.close(commit);
	}

	public firstNode(): boolean {
		assert(
			this.mode === CursorLocationType.Fields,
			0x540 /* tried to access cursor when in wrong mode */,
		);

		if (this.nodePositionInfo === undefined) {
			// Root field is not allowed to be empty, so we can skip handling that case.
			this.#enterRootNodeInner(0);
			return true;
		} else {
			return this.#enterNodeInner(this.nodePositionInfo, 0);
		}
	}

	public enterNode(childIndex: number): void {
		assert(
			this.mode === CursorLocationType.Fields,
			0x541 /* tried to access cursor when in wrong mode */,
		);
		assert(childIndex >= 0, 0x4ca /* index must be positive */);
		if (this.nodePositionInfo === undefined) {
			assert(
				childIndex < this.shape.topLevelLength,
				0x542 /* index must not be past the end of the field */,
			);
			this.#enterRootNodeInner(childIndex);
		} else {
			const moved = this.#enterNodeInner(this.nodePositionInfo, childIndex);
			assert(moved, 0x4cb /* index must not be past the end of the field */);
		}
	}

	/**
	 * Enter the current field, at `childIndex`.
	 * @param childIndex - index into current field to navigate to. Must be non-negative integer.
	 */
	#enterNodeInner(currentPosition: NodePositionInfo, childIndex: number): boolean {
		const shape = currentPosition.shape;
		const fields = shape.fieldsOffsetArray;
		if (this.indexOfField >= fields.length) {
			return false; // Handle empty field (indexed by key into empty field)
		}
		const f = shape.fieldsOffsetArray[this.indexOfField] ?? oob();
		if (childIndex >= f.topLevelLength) {
			return false;
		}
		this.mode = CursorLocationType.Nodes;
		this.fieldKey = undefined;
		this.#moveToPosition(this.positionIndex + f.offset + childIndex * f.shape.nodeCount);
		assert(this.fieldIndex === childIndex, 0x4cc /* should be at selected child */);
		return true;
	}

	#enterRootNodeInner(childIndex: number): void {
		this.mode = CursorLocationType.Nodes;
		this.fieldKey = undefined;
		// 1 for the "undefined" root-field marker at position 0, then stride by one top-level tree (nodeLength).
		this.#moveToPosition(1 + childIndex * this.nodeLength);
		assert(this.fieldIndex === childIndex, 0x543 /* should be at selected child */);
	}

	public getFieldPath(prefix?: PathRootPrefix): FieldUpPath {
		return prefixFieldPath(prefix, {
			field: this.getFieldKey(),
			parent: this.#materializePath(this.positionIndex),
		});
	}

	public getPath(prefix?: PathRootPrefix): UpPath | undefined {
		this.#nodeInfo(CursorLocationType.Nodes); // assert: in nodes mode at a node
		return prefixPath(prefix, this.#materializePath(this.positionIndex));
	}

	public get fieldIndex(): number {
		const info = this.#nodeInfo(CursorLocationType.Nodes);
		return info.parent === undefined ? this.topLevelIndex : info.parentIndex;
	}

	public readonly chunkStart: number = 0;

	/**
	 * Number of nodes in `info`'s field including `info` itself.
	 *
	 * @remarks
	 * For top-level nodes this is the chunk's `topLevelLength`, read from the chunk
	 * rather than the node, so the shared per-tree {@link TreeShape.positions} stays independent of
	 * chunk length; the root entry's own `topLevelLength` field is unused. Nested nodes use the
	 * field length stored on the node.
	 */
	#siblingCount(info: NodePositionInfo): number {
		return info.parent === undefined ? this.shape.topLevelLength : info.topLevelLength;
	}

	public get chunkLength(): number {
		return this.#siblingCount(this.#nodeInfo(CursorLocationType.Nodes));
	}

	public seekNodes(offset: number): boolean {
		const info = this.#nodeInfo(CursorLocationType.Nodes);
		const index = offset + this.fieldIndex;
		if (index >= 0 && index < this.#siblingCount(info)) {
			this.#moveToPosition(this.positionIndex + offset * info.shape.nodeCount);
			return true;
		}
		this.exitNode();
		return false;
	}

	public nextNode(): boolean {
		// This is the same as `return this.seekNodes(1);` but slightly faster.

		const info = this.#nodeInfo(CursorLocationType.Nodes);
		const index = this.fieldIndex + 1;
		if (index === this.#siblingCount(info)) {
			this.exitNode();
			return false;
		}
		this.#moveToPosition(this.positionIndex + info.shape.nodeCount);
		return true;
	}

	public exitNode(): void {
		const info = this.#nodeInfo(CursorLocationType.Nodes);
		const withinTree = this.positionIndex - 1 - this.topLevelIndex * this.nodeLength;
		// Top-level nodes (no parent) exit to the root field at position 0;
		// nested nodes' parent is `indexOfParentPosition` within the same top-level instance.
		this.indexOfField = info.indexOfParentField ?? 0;
		this.fieldKey = info.parentField;
		this.mode = CursorLocationType.Fields;
		this.#moveToPosition(
			info.indexOfParentPosition === undefined
				? 0
				: this.positionIndex - withinTree + info.indexOfParentPosition,
		);
	}

	public firstField(): boolean {
		const fieldsArray = this.#nodeInfo(CursorLocationType.Nodes).shape.fieldsArray;
		if (!hasSome(fieldsArray)) {
			return false;
		}
		this.indexOfField = 0;
		this.mode = CursorLocationType.Fields;
		const fields = fieldsArray[0];
		this.fieldKey = fields[0];
		return true;
	}

	public enterField(key: FieldKey): void {
		const fieldMap = this.#nodeInfo(CursorLocationType.Nodes).shape.fields;
		const fieldInfo = fieldMap.get(key);
		this.indexOfField =
			fieldInfo === undefined
				? fieldMap.size
				: (fieldInfo.indexOfParentField ?? fail(0xb0c /* children should have parents */));
		this.fieldKey = key;
		this.mode = CursorLocationType.Fields;
	}

	public get type(): TreeNodeSchemaIdentifier {
		return this.#nodeInfo(CursorLocationType.Nodes).shape.type;
	}

	public get value(): Value {
		const info = this.#nodeInfo(CursorLocationType.Nodes);
		if (info.shape.hasValue) {
			const value = this.#chunk.values[info.valueOffset + this.topLevelIndex * this.stride];
			// If mayContainCompressedIds is set, check if the value is a number (i.e. a compressed ID that needs decompression).
			if (info.shape.mayContainCompressedIds && typeof value === "number") {
				const idCompressor = this.#chunk.idCompressor;
				assert(
					idCompressor !== undefined,
					0xcf1 /* chunk required idCompressor but did not provide it */,
				);
				return idCompressor.decompress(value as SessionSpaceCompressedId);
			}
			return value;
		}
		return undefined;
	}
}
