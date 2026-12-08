/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail, oob } from "@fluidframework/core-utils/internal";

import {
	CursorLocationType,
	cursorChunk,
	dummyRoot,
	type FieldKey,
	type FieldUpPath,
	type PathRootPrefix,
	type TreeChunk,
	type TreeNodeSchemaIdentifier,
	type TreeType,
	type TreeValue,
	type UpPath,
	type Value,
} from "../../core/index.js";
import { prefixFieldPath, prefixPath } from "../treeCursorUtils.js";

import {
	ChunkCursor,
	type CompositeChunk,
	type ChunkLocalCursor,
	type ChunkInlineCursor,
} from "./chunkCursor.js";
import { type ChunkEditCursor, type EditableChunk, getFieldLength } from "./chunkEditing.js";
import {
	type ChunkEditScope,
	type ChunkSequenceEditor,
	assertChunksReadable,
	MutableChunk,
} from "./chunkSequence.js";

/**
 * General purpose one node chunk.
 */
export class BasicChunk extends MutableChunk implements EditableChunk, CompositeChunk {
	public readonly topLevelLength: number = 1;
	readonly #fieldData = new Map<FieldKey, TreeChunk[]>();

	public override hasStableTopLevelLength(): boolean {
		return true;
	}

	public supportsRootEdits(): boolean {
		return false;
	}

	public get fields(): ReadonlyMap<FieldKey, readonly TreeChunk[]> {
		this.assertReadable();
		return this.#fieldData;
	}

	/**
	 * Create a tree chunk with ref count 1.
	 * Caller must have already accounted for references via `fields` to the children in the fields map (via `referenceAdded`).
	 */
	public constructor(
		public readonly type: TreeNodeSchemaIdentifier,
		/**
		 * Fields of this node.
		 * @remarks
		 * Containers are copied and their child references transferred to this chunk.
		 * Editing requires authority obtained through the owning path.
		 * Fields with no nodes must be removed from the map.
		 */
		fields: ReadonlyMap<FieldKey, readonly TreeChunk[]>,
		/** The value on this node, if any. */
		public readonly value?: TreeValue,
	) {
		super();
		for (const [key, chunks] of fields) {
			this.#fieldData.set(key, this.adoptChildren(chunks));
		}
	}

	public acquireField(scope: ChunkEditScope, key: FieldKey): ChunkSequenceEditor {
		scope.assertFor(this);
		const data = this.#fieldData.get(key) ?? [];
		return scope.acquireField(key, data, (chunks) => {
			if (chunks.length === 0) {
				this.#fieldData.delete(key);
			} else {
				this.#fieldData.set(key, data);
			}
		});
	}

	public takeField(scope: ChunkEditScope, key: FieldKey): TreeChunk[] {
		const field = this.acquireField(scope, key);
		try {
			return field.splice(0, field.chunks.length);
		} finally {
			field.close();
		}
	}

	public createField(
		scope: ChunkEditScope,
		key: FieldKey,
		chunks: readonly TreeChunk[],
	): void {
		scope.assertFor(this);
		assert(!this.#fieldData.has(key), 0xe33 /* Field already exists */);
		const field = this.acquireField(scope, key);
		try {
			field.splice(0, 0, chunks);
		} finally {
			field.close();
		}
	}

	public clone(): BasicChunk {
		this.assertCloneable();
		const fields = new Map<FieldKey, TreeChunk[]>();
		for (const [key, children] of this.fields) {
			assertChunksReadable(children);
			const field = children.map((child) => {
				child.referenceAdded();
				return child;
			});
			fields.set(key, field);
		}
		return new BasicChunk(this.type, fields, this.value);
	}

	public cursor(): ChunkCursor {
		this.assertReadable();
		return ChunkCursor.fromChunk(this);
	}

	public getLocalCursor(reuse?: ChunkLocalCursor): BasicChunkLocalCursor {
		this.assertReadable();
		if (reuse instanceof BasicChunkLocalCursor) {
			reuse.reset(this);
			return reuse;
		}
		return new BasicChunkLocalCursor(this);
	}

	public getEditCursor(scope?: ChunkEditScope): BasicChunkLocalCursor {
		assert(!this.isShared(), 0xde2 /* Editing requires exclusive chunk ownership */);
		const activeScope = scope ?? this.acquireEditScope();
		activeScope.assertFor(this);
		return new BasicChunkLocalCursor(this, activeScope);
	}

	protected onUnreferenced(): void {
		for (const children of this.#fieldData.values()) {
			this.disposeChildren(children);
		}
	}
}

/**
 * A {@link ChunkInlineCursor} for the single node stored in a {@link BasicChunk}.
 * @remarks
 * Navigates the node and its field keys.
 * {@link ChunkCursor} enters the child chunks exposed by {@link BasicChunkLocalCursor.getFieldChunks}.
 */
export class BasicChunkLocalCursor implements ChunkInlineCursor, ChunkEditCursor {
	public get rootLength(): number {
		return this.chunk.topLevelLength;
	}

	/** Local position: 0 is the synthetic root field, 1 is the chunk's node, and 2 is a field owned by that node. */
	private depth = 0;
	/** Field enumeration snapshot, or the single key selected by {@link BasicChunkLocalCursor.enterField}; empty outside the node's fields. */
	private keys: readonly FieldKey[] = [];
	/** Index of the selected field in {@link BasicChunkLocalCursor.keys}, valid only at depth 2. */
	private keyIndex = 0;
	#fieldEditor: ChunkSequenceEditor | undefined;
	readonly #scope: ChunkEditScope | undefined;

	/**
	 * Starts at the {@link dummyRoot} field containing the supplied {@link BasicChunk}'s node.
	 * @remarks
	 * The caller must keep the chunk alive while using the cursor.
	 * Edits additionally require the caller to keep the chunk exclusively owned.
	 */
	public constructor(
		/** Borrowed node storage, replaced only when the exited adapter is reused. */
		private chunk: BasicChunk,
		scope?: ChunkEditScope,
	) {
		this.#scope = scope;
	}

	/**
	 * Reuses this adapter to navigate another {@link BasicChunk}.
	 * @remarks
	 * Requires the adapter to be at its root field, with its previous node exited.
	 * @param chunk - Borrowed storage to navigate. The caller must keep it alive while using the cursor.
	 */
	public reset(chunk: BasicChunk): void {
		assert(this.depth === 0, 0xde3 /* Only an exited adapter can be reused */);
		this.chunk = chunk;
	}
	public get mode(): CursorLocationType {
		return this.depth === 1 ? CursorLocationType.Nodes : CursorLocationType.Fields;
	}
	public atChunkRoot(): boolean {
		return this.depth < 2;
	}
	public get [cursorChunk](): BasicChunk {
		assert(this.depth === 1, 0xde4 /* Expected a node */);
		return this.chunk;
	}
	public get value(): Value {
		assert(this.depth === 1, 0xde5 /* Expected a node */);
		return this.chunk.value;
	}
	public get type(): TreeType {
		assert(this.depth === 1, 0xde6 /* Expected a node */);
		return this.chunk.type;
	}
	public get fieldIndex(): number {
		assert(this.depth === 1, 0xde7 /* Expected a node */);
		return 0;
	}
	public get chunkStart(): number {
		return this.fieldIndex;
	}
	public readonly chunkLength = 1;

	public getFieldKey(): FieldKey {
		assert(this.mode === CursorLocationType.Fields, 0xde8 /* Expected a field */);
		return this.depth === 0 ? dummyRoot : (this.keys[this.keyIndex] ?? oob());
	}

	public getFieldChunks(): readonly TreeChunk[] | undefined {
		assert(this.mode === CursorLocationType.Fields, 0xde9 /* Expected a field */);
		if (this.#scope !== undefined) {
			return this.getFieldEditor()?.chunks;
		}
		return this.depth === 0 ? undefined : (this.chunk.fields.get(this.getFieldKey()) ?? []);
	}

	public getFieldEditor(): ChunkSequenceEditor | undefined {
		assert(this.#scope !== undefined, 0xe34 /* Edit scope required */);
		this.#scope.assertFor(this.chunk);
		assert(this.mode === CursorLocationType.Fields, 0xe35 /* Expected a field */);
		if (this.depth === 0) {
			return undefined;
		}
		this.#fieldEditor ??= this.chunk.acquireField(this.#scope, this.getFieldKey());
		return this.#fieldEditor;
	}

	#releaseField(): void {
		this.#fieldEditor?.close();
		this.#fieldEditor = undefined;
	}

	public release(commit = true): void {
		this.#releaseField();
		this.#scope?.close(commit);
	}

	public getFieldLength(): number {
		return this.depth === 0 ? 1 : getFieldLength(this.getFieldChunks() ?? oob());
	}

	public enterNode(index: number): void {
		assert(this.depth === 0 && index === 0, 0xdea /* Only the root node is stored inline */);
		this.depth = 1;
	}

	public seekNodes(offset: number): boolean {
		assert(this.depth === 1, 0xdeb /* Expected a node */);
		if (offset === 0) {
			return true;
		}
		this.exitNode();
		return false;
	}

	public exitNode(): void {
		assert(this.depth === 1, 0xdec /* Expected a node */);
		this.depth = 0;
	}

	public enterField(key: FieldKey): void {
		assert(this.depth === 1, 0xded /* Expected a node */);
		// A one-key array uses the same state as field enumeration, trading an allocation on explicit entry
		// for a single representation shared by enterField, firstField, and nextField.
		this.keys = [key];
		this.keyIndex = 0;
		this.depth = 2;
	}

	public firstField(): boolean {
		assert(this.depth === 1, 0xdee /* Expected a node */);
		if (this.chunk.fields.size === 0) {
			return false;
		}
		// TODO: Avoid this key copy if field enumeration and independently forked positions can be preserved.
		this.keys = [...this.chunk.fields.keys()];
		this.keyIndex = 0;
		this.depth = 2;
		return true;
	}

	public nextField(): boolean {
		assert(this.depth === 2, 0xdef /* Expected an owned field */);
		this.#releaseField();
		if (++this.keyIndex < this.keys.length) {
			return true;
		}
		this.exitField();
		return false;
	}

	public exitField(): void {
		assert(this.depth === 2, 0xdf0 /* Expected an owned field */);
		this.#releaseField();
		this.depth = 1;
		this.keys = [];
		this.keyIndex = 0;
	}

	public getPath(prefix?: PathRootPrefix): UpPath {
		assert(this.depth === 1, 0xdf1 /* Expected a node */);
		return (
			prefixPath(prefix, { parent: undefined, parentField: dummyRoot, parentIndex: 0 }) ??
			fail(0xdf2 /* Expected a node path */)
		);
	}

	public getFieldPath(prefix?: PathRootPrefix): FieldUpPath {
		assert(this.mode === CursorLocationType.Fields, 0xdf3 /* Expected a field */);
		return prefixFieldPath(prefix, {
			field: this.getFieldKey(),
			parent:
				this.depth === 0
					? undefined
					: { parent: undefined, parentField: dummyRoot, parentIndex: 0 },
		});
	}

	public fork(): BasicChunkLocalCursor {
		assert(this.#scope === undefined, 0xe36 /* Cannot fork editing cursor */);
		const cursor = new BasicChunkLocalCursor(this.chunk);
		cursor.depth = this.depth;
		// Navigation replaces key arrays rather than modifying them, so forks can share the enumeration snapshot.
		cursor.keys = this.keys;
		cursor.keyIndex = this.keyIndex;
		return cursor;
	}
}
