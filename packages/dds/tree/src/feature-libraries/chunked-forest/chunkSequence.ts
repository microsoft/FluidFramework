/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail, oob } from "@fluidframework/core-utils/internal";

import type { ChunkedCursor, FieldKey, TreeChunk } from "../../core/index.js";
import {
	ReferenceCountedBase,
	assertNonNegativeSafeInteger,
	replaceArrayRange,
} from "../../util/index.js";

const ownershipKey = Symbol("chunk ownership");
/**
 * Maps arrays of tree chunks to their current owning sequence, if one exists.
 * See remarks on {@link fieldEditors}.
 */
const sequences = new WeakMap<readonly TreeChunk[], ChunkSequenceStorage>();

/**
 * Maps each array of tree chunks to its current owning field editor, if one exists.
 * @remarks
 * Using separate weak maps for field editors and sequences (rather than a single one that maps an array of chunks to its current owned scope)
 * has been shown to have better performance characteristics, and generally doesn't make a significant difference in code complexity.
 *
 * The reason for this is because usage patterns between field editors and sequences are different:
 * field editors are short-lived and frequently created and discarded along editing/rebalancing paths,
 * whereas sequences have longer lifetimes (e.g. they are retained at rest as part of the forest data).
 *
 * V8's WeakMap implementation can incur rehashing costs which scale with backing table's capacity on map updates (get/set).
 * Because field editors are short-lived, this map is typically small, and therefore rehashing costs are minimized.
 */
const fieldEditors = new WeakMap<readonly TreeChunk[], ChunkSequenceEditor>();

/**
 * A mutable chunk whose editing authority follows its owning references.
 * @remarks
 * "Mutable" means that the chunk supports editing, not that arbitrary chunks can be mutated in place.
 * Chunked forest uses copy-on-write semantics, so in-place edits require exclusive ownership of the chunk and its ancestry.
 * This base class enables explicit tracking of chunk editing authority.
 * This helps prevent edits from unintentionally changing other forests that share the same chunks,
 * or leaving an owning sequence's length and lookup metadata out of sync with its contents.
 */
export abstract class MutableChunk extends ReferenceCountedBase implements TreeChunk {
	#externalReferences = 1;
	#scope: ChunkEditScope | undefined;

	public abstract readonly topLevelLength: number;
	public abstract cursor(): ChunkedCursor;
	public abstract clone(): MutableChunk;
	public abstract hasStableTopLevelLength(): boolean;

	public override referenceAdded(count = 1): void {
		assert(this.#scope === undefined, 0xe3d /* Share during chunk edit */);
		assert(!this.isUnreferenced(), 0xe3e /* Retain released chunk */);
		super.referenceAdded(count);
		this.#externalReferences += count;
	}

	public override referenceRemoved(count = 1): void {
		assert(this.#scope === undefined, 0xe3f /* Release during chunk edit */);
		assert(count <= this.#externalReferences, 0xe40 /* Release sequence-owned reference */);
		this.#externalReferences -= count;
		super.referenceRemoved(count);
	}

	public assertExternalOwnership(): void {
		assert(this.#externalReferences > 0, 0xe41 /* Edit chunk through its owner */);
		assert(this.#scope === undefined, 0xe42 /* Transfer during chunk edit */);
	}

	/**
	 * Borrows an edit scope from an exclusive external reference.
	 * Contained chunks must instead be edited through their owning sequence.
	 */
	public acquireEditScope(preserveLength = this.hasStableTopLevelLength()): ChunkEditScope {
		this.assertExternalOwnership();
		return this.openEditor(ownershipKey, undefined, undefined, preserveLength);
	}

	public changeOwnership(key: typeof ownershipKey, delta: number): void {
		assert(key === ownershipKey, 0xe43 /* Invalid ownership key */);
		assert(this.#scope === undefined, 0xe44 /* Transfer during chunk edit */);
		assert(this.#externalReferences + delta >= 0, 0xe45 /* Reference already transferred */);
		this.#externalReferences += delta;
	}

	public openEditor(
		key: typeof ownershipKey,
		parent?: ChunkSequenceEditor,
		index?: number,
		preserveLength = this.hasStableTopLevelLength(),
	): ChunkEditScope {
		assert(key === ownershipKey, 0xe46 /* Invalid ownership key */);
		assert(
			!this.isUnreferenced() && !this.isShared(),
			0xe47 /* Edit released or shared chunk */,
		);
		assert(this.#scope === undefined, 0xe48 /* Chunk already has an editor */);
		this.#scope = new ChunkEditScope(ownershipKey, this, preserveLength, parent, index);
		return this.#scope;
	}

	public closeEditor(key: typeof ownershipKey, scope: ChunkEditScope): void {
		assert(key === ownershipKey && this.#scope === scope, 0xe49 /* Invalid chunk editor */);
		this.#scope = undefined;
	}

	protected assertReadable(): void {
		assert(
			this.#scope === undefined || this.#scope.preserveLength,
			0xe4a /* Read during chunk resize */,
		);
		this.#scope?.assertReadable();
	}

	protected assertCloneable(): void {
		assert(this.#scope === undefined, 0xe4b /* Clone during chunk edit */);
	}

	/** Copies a child array and takes ownership of its references without allocating an index. */
	protected adoptChildren(chunks: readonly TreeChunk[]): TreeChunk[] {
		const children = [...chunks];
		for (const child of children) {
			adopt(child);
		}
		return children;
	}

	/** Releases the references in an owned child array. */
	protected disposeChildren(chunks: TreeChunk[]): void {
		assertChunksReadable(chunks);
		for (const child of chunks) {
			release(child);
			child.referenceRemoved();
		}
		chunks.length = 0;
	}
}

/**
 * Read barrier shared by editors along an owning path.
 */
class MutationState {
	public mutations = 0;

	public assertReadable(): void {
		assert(this.mutations === 0, 0xe4c /* Read during sequence mutation */);
	}
}

/**
 * Synchronous editing authority for one chunk, revoked on close.
 */
export class ChunkEditScope {
	#active = true;
	#childScopes = 0;
	#fields: FieldKey[] | undefined;
	#structureChanged = false;
	readonly #previousLength: number;
	readonly #parent: ChunkSequenceEditor | undefined;
	readonly #index: number | undefined;
	public readonly mutationState: MutationState;

	public constructor(
		key: typeof ownershipKey,
		public readonly chunk: MutableChunk,
		public readonly preserveLength: boolean,
		parent?: ChunkSequenceEditor,
		index?: number,
	) {
		this.#parent = parent;
		this.#index = index;
		assert(key === ownershipKey, 0xe4d /* Invalid ownership key */);
		this.#previousLength = chunk.topLevelLength;
		this.mutationState = parent?.mutationState ?? new MutationState();
		parent?.openChild(ownershipKey, this);
	}

	public assertFor(chunk: MutableChunk): void {
		assert(this.#active && this.chunk === chunk, 0xe4e /* Invalid or expired chunk editor */);
		assert(!chunk.isShared(), 0xe4f /* Edit shared chunk */);
	}

	public assertReadable(): void {
		this.assertFor(this.chunk);
		this.mutationState.assertReadable();
	}

	/** Hides partially written storage from readers of the owning path. */
	public mutate<T>(callback: () => T): T {
		this.assertReadable();
		this.mutationState.mutations++;
		try {
			return callback();
		} finally {
			this.mutationState.mutations--;
		}
	}

	public changeChildScopes(key: typeof ownershipKey, delta: number): void {
		assert(key === ownershipKey, 0xe50 /* Invalid ownership key */);
		this.assertFor(this.chunk);
		this.#childScopes += delta;
	}

	public markStructureChanged(key: typeof ownershipKey): void {
		assert(key === ownershipKey, 0xe51 /* Invalid ownership key */);
		this.assertFor(this.chunk);
		this.#structureChanged = true;
	}

	/**
	 * Borrows an unindexed field owned by this chunk.
	 * The caller supplies the owned array, not an external reference to its children.
	 */
	public acquireField(
		key: FieldKey,
		chunks: TreeChunk[],
		onChange: (chunks: readonly TreeChunk[]) => void,
	): ChunkSequenceEditor {
		this.assertReadable();
		const fields = (this.#fields ??= []);
		assert(!fields.includes(key), 0xe52 /* Field already has an editor */);
		assert(
			!sequences.has(chunks) && !fieldEditors.has(chunks),
			0xe53 /* Field already owned or edited */,
		);
		const editor = new ChunkSequenceEditor(
			ownershipKey,
			undefined,
			chunks,
			this,
			() => {
				fields.splice(fields.indexOf(key), 1);
			},
			onChange,
		);
		fields.push(key);
		fieldEditors.set(chunks, editor);
		return editor;
	}

	public close(commit = true): void {
		this.assertFor(this.chunk);
		assert(this.#childScopes === 0, 0xe54 /* Close child editors first */);
		assert(
			!this.preserveLength || this.chunk.topLevelLength === this.#previousLength,
			0xe55 /* Fixed-length chunk resized */,
		);
		this.#active = false;
		this.chunk.closeEditor(ownershipKey, this);
		if (this.#parent !== undefined) {
			this.#parent.closeChild(
				ownershipKey,
				this.#index ?? oob(),
				this.chunk,
				this.#previousLength,
				this.preserveLength,
				commit,
				this.#structureChanged,
			);
		}
	}
}

/**
 * Owns chunk references and maintains indexed access to their concatenated top-level nodes.
 * @remarks
 * Couples ownership and scoped editing with eagerly maintained cumulative node offsets,
 * so structural edits update lookup metadata before the storage becomes readable again.
 *
 * This is backing storage, not a {@link TreeChunk}.
 * `SequenceChunk` uses it for its children, while `ChunkedForest` uses it to own its synthetic root.
 * Separating this machinery from `SequenceChunk` lets both share the same ownership and indexing
 * guarantees without requiring a sequence-chunk wrapper.
 *
 * Input arrays are copied; their owning references are transferred.
 */
export class ChunkSequenceStorage {
	/** Keep the owning back-reference out of structural comparisons and deep freezes of chunks. */
	readonly #owner: MutableChunk | undefined;
	readonly #data: TreeChunk[];
	#totalLength = 0;
	#ends: number[] | undefined;
	#editor: ChunkSequenceEditor | undefined;
	#disposed = false;
	#failed = false;
	#revision = 0;

	public constructor(
		chunks: readonly TreeChunk[],
		owner?: MutableChunk,
		public readonly preserveLength = false,
	) {
		this.#owner = owner;
		this.#data = [...chunks];
		for (const chunk of this.#data) {
			adopt(chunk);
		}
		this.refresh(ownershipKey, 0);
		sequences.set(this.#data, this);
	}

	public get chunks(): readonly TreeChunk[] {
		this.assertReadable();
		return this.#data;
	}

	public get length(): number {
		this.assertReadable();
		return this.#totalLength;
	}

	public get index(): readonly number[] | undefined {
		this.assertReadable();
		return this.#ends;
	}

	/**
	 * Locates a top-level node within this sequence.
	 * @param index - Non-negative safe integer less than {@link ChunkSequenceStorage.length}.
	 * @returns The containing chunk, its index in this sequence, and the node's index among that chunk's top-level nodes.
	 */
	public locateNode(index: number): {
		chunk: TreeChunk;
		indexOfChunk: number;
		indexWithinChunk: number;
	} {
		this.assertReadable();
		assertNonNegativeSafeInteger(index);
		const ends = this.#ends;
		if (ends === undefined) {
			const first = this.#data[0] ?? oob();
			assert(index < this.#totalLength, 0xe56 /* missing edited node */);
			return { chunk: first, indexOfChunk: 0, indexWithinChunk: index };
		}
		const indexOfChunk = findChunkIndex(ends, index);
		const chunk = this.#data[indexOfChunk] ?? fail(0xe57 /* missing edited node */);
		return {
			chunk,
			indexOfChunk,
			indexWithinChunk: index - (indexOfChunk === 0 ? 0 : (ends[indexOfChunk - 1] ?? oob())),
		};
	}

	/** Changes when this sequence or a descendant is structurally edited. */
	public get revision(): number {
		this.assertReadable();
		return this.#revision;
	}

	public markStructureChanged(key: typeof ownershipKey): void {
		assert(key === ownershipKey, 0xe58 /* Invalid ownership key */);
		this.#revision++;
	}

	public acquireEditor(
		parent?: ChunkEditScope,
		onClose?: () => void,
		onChange?: (chunks: readonly TreeChunk[]) => void,
	): ChunkSequenceEditor {
		this.assertReadable();
		assert(this.#editor === undefined, 0xe59 /* Sequence already has an editor */);
		if (this.#owner === undefined) {
			assert(parent === undefined, 0xe5a /* Unexpected parent editor */);
		} else {
			assert(parent !== undefined, 0xe5b /* Sequence owner's editor required */);
			parent.assertFor(this.#owner);
		}
		this.#editor = new ChunkSequenceEditor(
			ownershipKey,
			this,
			this.#data,
			parent,
			onClose,
			onChange,
		);
		return this.#editor;
	}

	public edit<T>(callback: (editor: ChunkSequenceEditor) => T, parent?: ChunkEditScope): T {
		const editor = this.acquireEditor(parent);
		try {
			return callback(editor);
		} finally {
			editor.close();
		}
	}

	public dispose(): void {
		this.assertReadable();
		assert(this.#editor === undefined, 0xe5c /* Dispose during sequence edit */);
		this.#disposed = true;
		for (const chunk of this.#data) {
			release(chunk);
			chunk.referenceRemoved();
		}
		this.#data.length = 0;
		sequences.delete(this.#data);
		this.#ends = undefined;
		this.#totalLength = 0;
	}

	public closeEditor(key: typeof ownershipKey, editor: ChunkSequenceEditor): void {
		assert(
			key === ownershipKey && this.#editor === editor,
			0xe5d /* Invalid sequence editor */,
		);
		this.#editor = undefined;
	}

	public markFailed(key: typeof ownershipKey): void {
		assert(key === ownershipKey, 0xe5e /* Invalid ownership key */);
		this.#failed = true;
	}

	/**
	 * Updates the affected suffix before the mutation becomes readable.
	 * Empty and singleton sequences need no index allocation.
	 */
	public refresh(key: typeof ownershipKey, start: number): void {
		assert(key === ownershipKey, 0xe5f /* Invalid ownership key */);
		if (this.#data.length < 2) {
			this.#ends = undefined;
			this.#totalLength = this.#data[0]?.topLevelLength ?? 0;
			return;
		}
		const suffixStart = this.#ends === undefined ? 0 : start;
		this.#ends ??= [];
		let total = suffixStart === 0 ? 0 : (this.#ends[suffixStart - 1] ?? oob());
		this.#ends.length = this.#data.length;
		for (let i = suffixStart; i < this.#data.length; i++) {
			total += (this.#data[i] ?? oob()).topLevelLength;
			this.#ends[i] = total;
		}
		this.#totalLength = total;
	}

	public assertReadable(): void {
		assert(!this.#disposed, 0xe60 /* Sequence disposed */);
		assert(!this.#failed, 0xe61 /* Sequence edit failed */);
		this.#editor?.assertReadable();
	}
}

/**
 * Controls transfers and child edits for a sequence.
 * Removed references belong to the caller; inserted references are consumed.
 */
export class ChunkSequenceEditor {
	#active = true;
	#childScopes = 0;
	#unstableChildren = 0;
	#changedFrom: number | undefined;
	#mutating = false;
	#failed = false;
	#edits = 0;
	readonly #sequence: ChunkSequenceStorage | undefined;
	readonly #data: TreeChunk[];
	readonly #parent: ChunkEditScope | undefined;
	readonly #onClose: (() => void) | undefined;
	readonly #onChange: ((chunks: readonly TreeChunk[]) => void) | undefined;
	public readonly mutationState: MutationState;

	public constructor(
		key: typeof ownershipKey,
		sequence: ChunkSequenceStorage | undefined,
		data: TreeChunk[],
		parent?: ChunkEditScope,
		onClose?: () => void,
		onChange?: (chunks: readonly TreeChunk[]) => void,
	) {
		this.#sequence = sequence;
		this.#data = data;
		this.#parent = parent;
		this.#onClose = onClose;
		this.#onChange = onChange;
		assert(key === ownershipKey, 0xe62 /* Invalid ownership key */);
		parent?.changeChildScopes(ownershipKey, 1);
		this.mutationState = parent?.mutationState ?? new MutationState();
	}

	public assertActive(): void {
		assert(this.#active && !this.#failed, 0xe63 /* Invalid or expired sequence editor */);
		assert(!this.#mutating, 0xe64 /* Access during sequence mutation */);
	}

	public assertReadable(): void {
		this.assertActive();
		this.mutationState.assertReadable();
		assert(this.#unstableChildren === 0, 0xe65 /* Read during child resize */);
	}

	public get chunks(): readonly TreeChunk[] {
		this.assertReadable();
		return this.#data;
	}

	/** Number of structural edits published through this scope or its descendants. */
	public get revision(): number {
		this.assertReadable();
		return this.#edits;
	}

	#markStructureChanged(): void {
		this.#edits++;
		this.#sequence?.markStructureChanged(ownershipKey);
		this.#parent?.markStructureChanged(ownershipKey);
	}

	public splice(
		start: number,
		deleteCount: number,
		inserted: readonly TreeChunk[] = [],
	): TreeChunk[] {
		let removed: TreeChunk[] = [];
		this.transformRange(start, start + deleteCount, (chunks) => {
			removed = chunks;
			return inserted;
		});
		return removed;
	}

	/**
	 * Transfers a range to a synchronous transformation and adopts its result.
	 * A failed transformation poisons the sequence rather than exposing partial state.
	 */
	public transformRange(
		start: number,
		end: number,
		transform: (chunks: TreeChunk[]) => readonly TreeChunk[],
	): void {
		this.assertReadable();
		assert(this.#childScopes === 0, 0xe66 /* Transfer during child edit */);
		assert(
			Number.isSafeInteger(start) &&
				Number.isSafeInteger(end) &&
				start >= 0 &&
				end >= start &&
				end <= this.#data.length,
			0xe67 /* Invalid chunk range */,
		);
		const input = this.#data.slice(start, end);
		const previousLength =
			(this.#sequence?.preserveLength ?? false)
				? input.reduce((length, chunk) => length + chunk.topLevelLength, 0)
				: undefined;
		this.#mutating = true;
		this.mutationState.mutations++;
		let completed = false;
		try {
			for (const chunk of input) {
				release(chunk);
			}
			const output = transform(input);
			assert(
				previousLength === undefined ||
					output.reduce((length, chunk) => length + chunk.topLevelLength, 0) ===
						previousLength,
				0xe68 /* Fixed-length sequence resized */,
			);
			for (const chunk of output) {
				adopt(chunk);
			}
			replaceArrayRange(this.#data, start, end, output);
			this.#sequence?.refresh(ownershipKey, start);
			this.#markStructureChanged();
			this.#onChange?.(this.#data);
			completed = true;
		} finally {
			this.#mutating = false;
			this.mutationState.mutations--;
			if (!completed) {
				this.#failed = true;
				this.#sequence?.markFailed(ownershipKey);
			}
		}
	}

	/**
	 * Acquires a child, copying shared storage through its owner.
	 * Speculative stable edits publish a copied child only when closed with `commit` set to true.
	 */
	public acquireChild(
		index: number,
		preserveLength?: boolean,
		speculative = false,
	): ChunkEditScope {
		this.assertReadable();
		assert(this.#childScopes === 0, 0xe69 /* Child editor already active */);
		const chunk = this.#data[index] ?? oob();
		assert(chunk instanceof MutableChunk, 0xe6a /* Chunk is not editable */);
		const sequencePreservesLength = this.#sequence?.preserveLength ?? false;
		const stable =
			preserveLength ?? (sequencePreservesLength || chunk.hasStableTopLevelLength());
		assert(!sequencePreservesLength || stable, 0xe6b /* Child edit must preserve length */);
		assert(!speculative || stable, 0xe6c /* Speculative edit must preserve length */);
		let exclusive = chunk;
		if (chunk.isShared()) {
			const copy = chunk.clone();
			assert(copy.topLevelLength === chunk.topLevelLength, 0xe6d /* Clone changed length */);
			adopt(copy);
			if (!speculative) {
				release(chunk);
				this.#data[index] = copy;
				chunk.referenceRemoved();
			}
			exclusive = copy;
		}
		return exclusive.openEditor(ownershipKey, this, index, stable);
	}

	public editChild<T>(index: number, callback: (scope: ChunkEditScope) => T): T {
		const scope = this.acquireChild(index);
		try {
			return callback(scope);
		} finally {
			scope.close();
		}
	}

	public openChild(key: typeof ownershipKey, scope: ChunkEditScope): void {
		assert(key === ownershipKey, 0xe6e /* Invalid ownership key */);
		this.assertActive();
		this.#childScopes++;
		if (!scope.preserveLength) {
			this.#unstableChildren++;
		}
	}

	public closeChild(
		key: typeof ownershipKey,
		index: number,
		chunk: MutableChunk,
		previousLength: number,
		preserveLength: boolean,
		commit: boolean,
		structureChanged: boolean,
	): void {
		assert(key === ownershipKey, 0xe6f /* Invalid ownership key */);
		this.assertActive();
		this.#childScopes--;
		if (this.#data[index] !== chunk) {
			if (commit) {
				const previous = this.#data[index] ?? oob();
				release(previous);
				this.#data[index] = chunk;
				previous.referenceRemoved();
			} else {
				release(chunk);
				chunk.referenceRemoved();
			}
		}
		if (!preserveLength) {
			this.#unstableChildren--;
		}
		if (commit && structureChanged) {
			this.#markStructureChanged();
		}
		if (this.#sequence !== undefined && chunk.topLevelLength !== previousLength) {
			this.#changedFrom = Math.min(this.#changedFrom ?? index, index);
		}
		if (this.#unstableChildren === 0 && this.#changedFrom !== undefined) {
			this.#sequence?.refresh(ownershipKey, this.#changedFrom);
			this.#changedFrom = undefined;
		}
	}

	public close(): void {
		assert(this.#active && !this.#mutating, 0xe70 /* Invalid sequence editor close */);
		assert(this.#childScopes === 0, 0xe71 /* Close child editors first */);
		this.#active = false;
		this.#sequence?.closeEditor(ownershipKey, this);
		if (this.#sequence === undefined && !this.#failed) {
			fieldEditors.delete(this.#data);
		}
		this.#parent?.changeChildScopes(ownershipKey, -1);
		if (!this.#failed) {
			this.#onClose?.();
		}
	}
}

function adopt(chunk: TreeChunk): void {
	if (chunk instanceof MutableChunk) {
		chunk.changeOwnership(ownershipKey, -1);
	}
}

function release(chunk: TreeChunk): void {
	if (chunk instanceof MutableChunk) {
		chunk.changeOwnership(ownershipKey, 1);
	}
}

/**
 * Rejects reads while an edit is incomplete or after an edit has failed.
 */
export function assertChunksReadable(chunks: readonly TreeChunk[]): void {
	(sequences.get(chunks) ?? fieldEditors.get(chunks))?.assertReadable();
}

/**
 * Resolves an indexed owner and checks any active unindexed field editor.
 */
export function getChunkSequence(
	chunks: readonly TreeChunk[],
): ChunkSequenceStorage | undefined {
	const sequence = sequences.get(chunks);
	if (sequence === undefined) {
		fieldEditors.get(chunks)?.assertReadable();
	}
	return sequence;
}

/**
 * Finds the first exclusive end greater than the requested node position.
 */
function findChunkIndex(ends: readonly number[], index: number): number {
	let low = 0;
	let high = ends.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (index < (ends[mid] ?? oob())) {
			high = mid;
		} else {
			low = mid + 1;
		}
	}
	return low;
}
