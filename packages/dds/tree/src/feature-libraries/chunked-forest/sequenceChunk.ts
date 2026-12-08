/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail } from "@fluidframework/core-utils/internal";

import { dummyRoot, type ChunkedCursor, type TreeChunk } from "../../core/index.js";

import { ChunkCursor, ChunkSequenceCursor, type CompositeChunk } from "./chunkCursor.js";
import type { EditableChunk, ChunkEditCursor } from "./chunkEditing.js";
import {
	type ChunkEditScope,
	ChunkSequenceStorage,
	type ChunkSequenceEditor,
	MutableChunk,
} from "./chunkSequence.js";

/**
 * A {@link CompositeChunk} representing the concatenation of its child {@link TreeChunk}s.
 * @remarks
 * {@link SequenceChunk.getLocalCursor} exposes the children through a {@link ChunkSequenceCursor}.
 * The sequence adds no nodes or fields to the tree.
 * @privateRemarks
 * Cursor integration tests are in chunkCursor.spec.ts, alongside shared traversal and mixed-format boundary cases.
 * Editing integration and root-length preservation are covered in chunkEditTraversal.spec.ts.
 */
export class SequenceChunk extends MutableChunk implements CompositeChunk, EditableChunk {
	public readonly topLevelLength: number;
	readonly #children: ChunkSequenceStorage;
	#balance: { revision: number; maximum: number; height: number | undefined } | undefined;

	public override hasStableTopLevelLength(): boolean {
		return true;
	}

	public supportsRootEdits(): boolean {
		return true;
	}

	public get subChunks(): readonly TreeChunk[] {
		return this.#children.chunks;
	}

	/**
	 * Returns the sequence height when all groups are half full and leaves have equal depth.
	 * Structural edits invalidate the cached result without walking unaffected subtrees.
	 * @param maximum - Maximum number of direct children allowed in each sequence group.
	 * Each group, including nested groups, must also have at least `Math.ceil(maximum / 2)` children.
	 * @returns One plus the common child height, treating non-sequence chunks as height 0.
	 * Returns `undefined` if any group is empty, violates the child-count limits, or has children of different sequence heights.
	 */
	public getBalancedHeight(maximum: number): number | undefined {
		this.assertReadable();
		const revision = this.#children.revision;
		if (this.#balance?.revision === revision && this.#balance.maximum === maximum) {
			return this.#balance.height;
		}
		const chunks = this.subChunks;
		let childHeight: number | undefined;
		let balanced = chunks.length >= Math.ceil(maximum / 2) && chunks.length <= maximum;
		if (balanced) {
			for (const chunk of chunks) {
				const nextHeight =
					chunk instanceof SequenceChunk ? chunk.getBalancedHeight(maximum) : 0;
				if (
					nextHeight === undefined ||
					(childHeight !== undefined && childHeight !== nextHeight)
				) {
					balanced = false;
					break;
				}
				childHeight = nextHeight;
			}
		}
		const height = balanced && childHeight !== undefined ? childHeight + 1 : undefined;
		this.#balance = { revision, maximum, height };
		return height;
	}

	/**
	 * Creates a {@link SequenceChunk} with reference count 1.
	 * @remarks
	 * Edits to {@link SequenceChunk.subChunks} must update child reference counts and preserve {@link SequenceChunk.topLevelLength}.
	 * Changing the total number of top-level nodes requires replacing the sequence in its owning parent.
	 * @param subChunks - Child references transferred to this chunk; the array is copied.
	 * The caller must have accounted for one reference to each child via `referenceAdded`.
	 */
	public constructor(subChunks: readonly TreeChunk[]) {
		super();
		this.#children = new ChunkSequenceStorage(subChunks, this, true);
		this.topLevelLength = this.#children.length;
	}

	public clone(): SequenceChunk {
		this.assertCloneable();
		const subChunks = this.subChunks.map((child) => {
			child.referenceAdded();
			return child;
		});
		return new SequenceChunk(subChunks);
	}

	public cursor(): ChunkedCursor {
		this.assertReadable();
		return ChunkCursor.fromChunk(this);
	}

	public getLocalCursor(): ChunkSequenceCursor {
		this.assertReadable();
		return new ChunkSequenceCursor(this.subChunks, dummyRoot, this.topLevelLength);
	}

	public getEditCursor(scope?: ChunkEditScope): ChunkEditCursor {
		assert(!this.isShared(), 0xe0f /* Editing requires exclusive chunk ownership */);
		const activeScope = scope ?? this.acquireEditScope();
		activeScope.assertFor(this);
		return new SequenceEditCursor(
			this,
			this.#children.acquireEditor(activeScope),
			activeScope,
		);
	}

	/** Consumes an external reference and returns independently owned child references. */
	public takeChildren(): TreeChunk[] {
		this.assertExternalOwnership();
		const children = this.subChunks.map((child) => {
			child.referenceAdded();
			return child;
		});
		this.referenceRemoved();
		return children;
	}

	protected onUnreferenced(): void {
		this.#children.dispose();
	}
}

/**
 * A {@link ChunkEditCursor} exposing an exclusive {@link SequenceChunk}'s child array.
 * @remarks
 * Its field owner requires edits to preserve {@link SequenceChunk.topLevelLength}.
 */
class SequenceEditCursor extends ChunkSequenceCursor implements ChunkEditCursor {
	readonly #fieldEditor: ChunkSequenceEditor;
	readonly #scope: ChunkEditScope;

	/**
	 * Starts at an exclusive sequence's root field.
	 * @remarks
	 * Retains {@link SequenceChunk.topLevelLength} as the adapter's fixed root length during editing.
	 */
	public constructor(
		/** Borrowed exclusive sequence supplying {@link SequenceChunk.topLevelLength}. */
		chunk: SequenceChunk,
		fieldEditor: ChunkSequenceEditor,
		scope: ChunkEditScope,
	) {
		super(chunk.subChunks, dummyRoot, chunk.topLevelLength);
		this.#fieldEditor = fieldEditor;
		this.#scope = scope;
	}
	public override getFieldChunks(): readonly TreeChunk[] {
		return this.#fieldEditor.chunks;
	}
	public getFieldEditor(): ChunkSequenceEditor {
		this.#fieldEditor.assertActive();
		return this.#fieldEditor;
	}
	public release(commit = true): void {
		this.#fieldEditor.close();
		this.#scope.close(commit);
	}
	public override fork(): ChunkSequenceCursor {
		return fail(0xe7d /* Cannot fork editing cursor */);
	}
}
