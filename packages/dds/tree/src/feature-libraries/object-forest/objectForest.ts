/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { createEmitter } from "@fluid-internal/client-utils";
import type { Listenable } from "@fluidframework/core-interfaces";
import { assert, fail } from "@fluidframework/core-utils/internal";

import {
	type Anchor,
	AnchorSet,
	type AnnouncedVisitor,
	type CursorLocationType,
	type DeltaDetachedNodeId,
	type DeltaVisitor,
	type DetachedField,
	type FieldAnchor,
	type FieldKey,
	type FieldUpPath,
	type ForestEvents,
	type IEditableForest,
	type ITreeCursor,
	type ITreeCursorSynchronous,
	type ITreeSubscriptionCursor,
	ITreeSubscriptionCursorState,
	type MapTree,
	type PathRootPrefix,
	type PlaceIndex,
	type Range,
	type TreeChunk,
	type TreeFieldStoredSchema,
	TreeNavigationResult,
	type TreeNodeSchemaIdentifier,
	type TreeStoredSchemaSubscription,
	type UpPath,
	type Value,
	aboveRootPlaceholder,
	combineVisitors,
	createSourceValidationVisitor,
	deepCopyMapTree,
	makeBreakingVisitor,
	rootFieldKey,
} from "../../core/index.js";
import {
	assertValidIndex,
	assertValidRange,
	brand,
	breakingMethod,
	replaceArrayRange,
	type Breakable,
	type WithBreakable,
} from "../../util/index.js";
import { chunkField, defaultChunkPolicy } from "../chunked-forest/index.js";
import { defaultSchemaPolicy, FieldKinds } from "../default-schema/index.js";
import { cursorForMapTreeNode, mapTreeFromCursor } from "../mapTreeCursor.js";
import { isFieldInSchema, throwOutOfSchema } from "../schemaChecker.js";
import { type CursorWithNode, SynchronousCursor } from "../treeCursorUtils.js";

/** A `MapTree` with mutable fields */
interface MutableMapTree extends MapTree {
	readonly fields: Map<FieldKey, MutableMapTree[]>;
}

/** Get a field from a `MutableMapTree`, optionally modifying the tree to create it if missing. */
function getOrCreateField(mapTree: MutableMapTree, key: FieldKey): MutableMapTree[] {
	const field = mapTree.fields.get(key);
	if (field !== undefined) {
		return field;
	}

	const newField: MutableMapTree[] = [];
	mapTree.fields.set(key, newField);
	return newField;
}

/**
 * Reference implementation of IEditableForest.
 *
 * This implementation focuses on correctness and simplicity, not performance.
 * It does not use compressed chunks: instead nodes are implemented using objects.
 */
export class ObjectForest implements IEditableForest, WithBreakable {
	#activeVisitor?: DeltaVisitor;

	// All cursors that are in the "Current" state. Must be empty when editing.
	public readonly currentCursors: Set<Cursor> = new Set();
	readonly #deltaVisitors: Set<() => AnnouncedVisitor> = new Set();

	readonly #events = createEmitter<ForestEvents>();
	public readonly events: Listenable<ForestEvents> = this.#events;

	readonly #roots: MutableMapTree;
	public get roots(): MapTree {
		this.breaker.use();
		return this.#roots;
	}

	public constructor(
		public readonly breaker: Breakable,
		/**
		 * If provided, may be used for validation, but otherwise unused.
		 */
		public readonly schema: TreeStoredSchemaSubscription | undefined,
		public readonly anchors: AnchorSet = new AnchorSet(),
		public readonly additionalAsserts: boolean = false,
		roots?: MapTree,
	) {
		this.#roots =
			roots === undefined
				? {
						type: aboveRootPlaceholder,
						fields: new Map(),
					}
				: deepCopyMapTree(roots);

		if (additionalAsserts) {
			this.checkSchema();
		}
	}

	public get isEmpty(): boolean {
		this.breaker.use();
		return this.roots.fields.size === 0;
	}

	public clone(schema: TreeStoredSchemaSubscription, breaker?: Breakable): ObjectForest {
		this.breaker.use();
		return new ObjectForest(
			breaker ?? this.breaker,
			schema,
			undefined,
			this.additionalAsserts,
			this.roots,
		);
	}

	public chunkField(cursor: ITreeCursorSynchronous): TreeChunk[] {
		this.breaker.use();
		return chunkField(cursor, { idCompressor: undefined, policy: defaultChunkPolicy });
	}

	public forgetAnchor(anchor: Anchor): void {
		this.anchors.forget(anchor);
	}

	/**
	 * Throw (and break) if content does not match schema.
	 */
	@breakingMethod
	public checkSchema(): void {
		const schema = this.schema;
		if (schema !== undefined) {
			const roots = new Set([...this.roots.fields.keys(), rootFieldKey]);
			for (const key of roots) {
				const documentRoot = this.roots.fields.get(key) ?? [];
				const fieldSchema: TreeFieldStoredSchema =
					key === rootFieldKey
						? schema.rootFieldSchema
						: // TODO: someday we should have schema for detached fields, and use that instead of generating one here.
							{
								// Some detached fields may have multiple nodes, so we must treat them as sequences:
								kind: FieldKinds.sequence.identifier,
								types: new Set(documentRoot.map((node) => node.type)),

								// Metadata is not used for schema checks
								persistedMetadata: undefined,
							};
				isFieldInSchema(
					documentRoot,
					fieldSchema,
					{
						schema,
						policy: defaultSchemaPolicy,
					},
					throwOutOfSchema,
				);
			}
		}
	}

	public acquireVisitor(): DeltaVisitor {
		this.breaker.use();
		assert(
			this.#activeVisitor === undefined,
			0x76c /* Must release existing visitor before acquiring another */,
		);

		// Note: This code uses cursors, however it also modifies the tree.
		// In general this is not safe, but this code happens to only modify the tree below the current cursor location,
		// which happens to work.
		// This pattern could be generalized/formalized with a concept of an exclusive cursor,
		// which can edit, but is the only cursor allowed at the time.

		const cursor: Cursor = this.allocateCursor("acquireVisitor");
		cursor.setToAboveDetachedSequences();

		/**
		 * Called before each edit to allow cursor cleanup to happen and ensure that there are no unexpected cursors.
		 * This is required for each change since there may be app facing change event handlers which create cursors.
		 */
		const preEdit = (): void => {
			this.#events.emit("beforeChange");
			assert(
				this.currentCursors.has(cursor),
				0x995 /* missing visitor cursor while editing */,
			);
			if (this.currentCursors.size > 1) {
				const unexpectedSources = [...this.currentCursors].flatMap((c) =>
					c === cursor ? [] : (c.source ?? null),
				);

				throw new Error(
					`Found unexpected cursors when editing with the following annotations: ${JSON.stringify(
						unexpectedSources,
					)}`,
				);
			}
		};

		class Visitor implements DeltaVisitor {
			public constructor(private readonly forest: ObjectForest) {}
			public free(): void {
				cursor.free();
				assert(
					this.forest.#activeVisitor !== undefined,
					0x76d /* Multiple free calls for same visitor */,
				);
				this.forest.#activeVisitor = undefined;
				if (this.forest.additionalAsserts) {
					// Schema validation:
					// When doing "additionalAsserts", validate the content against the schema after every batch of edits.
					this.forest.checkSchema();
				}
			}
			public destroy(detachedField: FieldKey, range: Range): void {
				preEdit();
				const field = this.forest.#roots.fields.get(detachedField);
				assert(field !== undefined, 0xd28 /* Destroyed field must exist */);
				assertValidRange(range, field);
				if (range.start === 0 && range.end === field.length) {
					this.forest.#delete(detachedField);
				} else {
					field.splice(range.start, range.end - range.start);
				}
			}
			public create(content: readonly ITreeCursorSynchronous[], destination: FieldKey): void {
				preEdit();
				assert(
					!this.forest.#roots.fields.has(destination),
					0xd2a /* Create destination must be a new empty field */,
				);
				this.forest.#add(content, destination);
				this.forest.#events.emit("afterRootFieldCreated", destination);
			}
			public attach(source: FieldKey, sourceRange: Range, destination: PlaceIndex): void {
				preEdit();
				this.#attachEdit(source, sourceRange, destination);
			}
			public detach(source: Range, destination: FieldKey, id: DeltaDetachedNodeId): void {
				preEdit();
				this.#detachEdit(source, destination);
			}
			public replace(
				source: FieldKey,
				sourceRange: Range,
				range: Range,
				destination: FieldKey,
				id: DeltaDetachedNodeId,
			): void {
				preEdit();
				assert(
					source !== destination,
					0xdc1 /* Replacement source and destination must differ */,
				);
				assert(
					sourceRange.end - sourceRange.start === range.end - range.start,
					0xe87 /* Replacement lengths must match */,
				);
				this.#detachEdit(range, destination);
				this.#attachEdit(source, sourceRange, range.start);
			}
			/**
			 * Attaches a range of nodes from the given source field into the current field.
			 * Does not invalidate dependents.
			 * @param source - The detached field containing the nodes to attach.
			 * @param sourceRange - The range of nodes to attach from the source field.
			 * @param destination - The index in the current field at which to attach the content.
			 */
			#attachEdit(source: FieldKey, sourceRange: Range, destination: PlaceIndex): void {
				const [parent, key] = cursor.getParent();
				assert(
					parent !== this.forest.roots || key !== source,
					0xd2b /* Attach source field must be different from current field */,
				);
				const sourceField = this.forest.#roots.fields.get(source);
				assert(sourceField !== undefined, 0xd2c /* Attach source field must exist */);
				assertValidRange(sourceRange, sourceField);
				const existingDestinationField = parent.fields.get(key) ?? [];
				assert(
					destination <= existingDestinationField.length,
					0xd2e /* Attach destination must not exceed field length */,
				);
				assertValidIndex(destination, existingDestinationField, true);
				const currentField = getOrCreateField(parent, key);
				let content: MutableMapTree[];
				if (sourceRange.start === 0 && sourceRange.end === sourceField.length) {
					content = sourceField;
					this.forest.#delete(source);
				} else {
					content = sourceField.splice(sourceRange.start, sourceRange.end - sourceRange.start);
				}
				replaceArrayRange(currentField, destination, destination, content);
			}
			/**
			 * Detaches the range from the current field and transfers it to the given destination if any.
			 * Does not invalidate dependents.
			 * @param source - The bounds of the range to be detached from the current field.
			 * @param destination - If specified, the destination to transfer the detached range to.
			 * If not specified, the detached range is destroyed.
			 */
			#detachEdit(source: Range, destination: FieldKey | undefined): void {
				const [parent, key] = cursor.getParent();
				assert(
					destination === undefined || parent !== this.forest.roots || key !== destination,
					0xd2f /* Detach destination field must be different from current field */,
				);
				const currentField = parent.fields.get(key) ?? [];
				assert(source.start <= source.end, 0xd30 /* Detach range start must not exceed end */);
				assert(
					source.end <= currentField.length,
					0xd31 /* Detach range must not exceed field length */,
				);
				assertValidRange(source, currentField);
				if (destination !== undefined) {
					assert(
						!this.forest.#roots.fields.has(destination),
						0xd32 /* Detach destination must be a new empty field */,
					);
				}
				const content = currentField.splice(source.start, source.end - source.start);
				if (destination !== undefined) {
					this.forest.#addFieldAsDetached(content, destination);
				}
				// This check is performed after the transfer to ensure that the field is not removed in scenarios
				// where the source and destination are the same.
				if (currentField.length === 0) {
					parent.fields.delete(key);
				}
			}
			public enterNode(index: number): void {
				cursor.enterNode(index);
			}
			public exitNode(index: number): void {
				cursor.exitNode();
			}
			public enterField(key: FieldKey): void {
				cursor.enterField(key);
			}
			public exitField(key: FieldKey): void {
				cursor.exitField();
			}
		}

		const forestVisitor = new Visitor(this);
		const announcedVisitors: AnnouncedVisitor[] = [];
		for (const getVisitor of this.#deltaVisitors) {
			announcedVisitors.push(getVisitor());
		}
		const visitor = combineVisitors([
			createSourceValidationVisitor(),
			makeBreakingVisitor(forestVisitor, this.breaker),
			...announcedVisitors,
		]);
		this.#activeVisitor = visitor;
		return visitor;
	}

	public registerAnnouncedVisitor(visitor: () => AnnouncedVisitor): void {
		this.#deltaVisitors.add(visitor);
	}

	public deregisterAnnouncedVisitor(visitor: () => AnnouncedVisitor): void {
		this.#deltaVisitors.delete(visitor);
	}

	#nextRange = 0;
	public newDetachedField(): DetachedField {
		const range: DetachedField = brand(String(this.#nextRange));
		this.#nextRange += 1;
		return range;
	}

	#add(nodes: Iterable<ITreeCursor>, key: FieldKey): void {
		const field = Array.from(nodes, mapTreeFromCursor) as MutableMapTree[];
		this.#addFieldAsDetached(field, key);
	}

	#addFieldAsDetached(field: MutableMapTree[], key: FieldKey): void {
		assert(!this.roots.fields.has(key), 0x370 /* new range must not already exist */);
		if (field.length > 0) {
			this.#roots.fields.set(key, field);
		}
	}

	#delete(field: FieldKey): void {
		this.#roots.fields.delete(field);
	}

	public allocateCursor(source?: string): Cursor {
		this.breaker.use();
		return new Cursor(this, source);
	}

	public tryMoveCursorToNode(
		destination: Anchor,
		cursorToMove: ITreeSubscriptionCursor,
	): TreeNavigationResult {
		this.breaker.use();
		const path = this.anchors.locate(destination);
		if (path === undefined) {
			return TreeNavigationResult.NotFound;
		}
		this.moveCursorToPath(path, cursorToMove);
		return TreeNavigationResult.Ok;
	}

	public tryMoveCursorToField(
		destination: FieldAnchor,
		cursorToMove: ITreeSubscriptionCursor,
	): TreeNavigationResult {
		this.breaker.use();
		if (destination.parent === undefined) {
			this.moveCursorToPath(undefined, cursorToMove);
		} else {
			const result = this.tryMoveCursorToNode(destination.parent, cursorToMove);
			if (result !== TreeNavigationResult.Ok) {
				return result;
			}
		}
		cursorToMove.enterField(destination.fieldKey);
		return TreeNavigationResult.Ok;
	}

	public moveCursorToPath(
		destination: UpPath | undefined,
		cursorToMove: ITreeSubscriptionCursor,
	): void {
		this.breaker.use();
		assert(
			cursorToMove instanceof Cursor,
			0x337 /* ObjectForest must only be given its own Cursor type */,
		);
		assert(
			cursorToMove.forest === this,
			0x338 /* ObjectForest must only be given its own Cursor */,
		);

		const indexStack: number[] = [];
		const keyStack: FieldKey[] = [];

		let path: UpPath | undefined = destination;
		while (path !== undefined) {
			indexStack.push(path.parentIndex);
			keyStack.push(path.parentField);
			path = path.parent;
		}
		cursorToMove.setToAboveDetachedSequences();
		while (keyStack.length > 0) {
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			cursorToMove.enterField(keyStack.pop()!);
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			cursorToMove.enterNode(indexStack.pop()!);
		}

		return;
	}

	public getCursorAboveDetachedFields(): ITreeCursorSynchronous {
		this.breaker.use();
		return cursorForMapTreeNode(this.roots);
	}
}

/**
 * Cursor implementation for ObjectForest.
 */
class Cursor extends SynchronousCursor implements ITreeSubscriptionCursor {
	public state: ITreeSubscriptionCursorState;

	/**
	 * @param forest - forest this cursor navigates
	 * @param innerCursor - underlying cursor implementation this wraps. `undefined` when state is not `Current`
	 */
	public constructor(
		public readonly forest: ObjectForest,
		public readonly source: string | undefined,
		private innerCursor?: CursorWithNode<MutableMapTree>,
	) {
		super();
		if (innerCursor === undefined) {
			this.state = ITreeSubscriptionCursorState.Cleared;
		} else {
			this.state = ITreeSubscriptionCursorState.Current;
			this.forest.currentCursors.add(this);
		}
	}

	public buildFieldAnchor(): FieldAnchor {
		const path = this.getFieldPath();
		const anchor =
			path.parent === undefined ? undefined : this.forest.anchors.track(path.parent);
		return { parent: anchor, fieldKey: path.field };
	}
	public getFieldPath(prefix?: PathRootPrefix): FieldUpPath {
		assert(this.innerCursor !== undefined, 0x45f /* Cursor must be current to be used */);
		return this.innerCursor.getFieldPath(prefix);
	}
	public get mode(): CursorLocationType {
		assert(this.innerCursor !== undefined, 0x42e /* Cursor must be current to be used */);
		return this.innerCursor.mode;
	}

	public nextField(): boolean {
		assert(this.innerCursor !== undefined, 0x42f /* Cursor must be current to be used */);
		return this.innerCursor.nextField();
	}
	public exitField(): void {
		assert(this.innerCursor !== undefined, 0x430 /* Cursor must be current to be used */);
		return this.innerCursor.exitField();
	}
	public override skipPendingFields(): boolean {
		assert(this.innerCursor !== undefined, 0x431 /* Cursor must be current to be used */);
		return this.innerCursor.skipPendingFields();
	}
	public getFieldKey(): FieldKey {
		assert(this.innerCursor !== undefined, 0x432 /* Cursor must be current to be used */);
		return this.innerCursor.getFieldKey();
	}
	public getFieldLength(): number {
		assert(this.innerCursor !== undefined, 0x433 /* Cursor must be current to be used */);
		return this.innerCursor.getFieldLength();
	}
	public firstNode(): boolean {
		assert(this.innerCursor !== undefined, 0x434 /* Cursor must be current to be used */);
		return this.innerCursor.firstNode();
	}
	public enterNode(childIndex: number): void {
		assert(this.innerCursor !== undefined, 0x435 /* Cursor must be current to be used */);
		return this.innerCursor.enterNode(childIndex);
	}
	public getPath(prefix?: PathRootPrefix): UpPath {
		assert(this.innerCursor !== undefined, 0x436 /* Cursor must be current to be used */);
		return this.innerCursor.getPath(prefix) ?? fail(0xb27 /* no path when at root */);
	}
	public get fieldIndex(): number {
		assert(this.innerCursor !== undefined, 0x437 /* Cursor must be current to be used */);
		return this.innerCursor.fieldIndex;
	}
	public get chunkStart(): number {
		assert(this.innerCursor !== undefined, 0x438 /* Cursor must be current to be used */);
		return this.innerCursor.chunkStart;
	}
	public get chunkLength(): number {
		assert(this.innerCursor !== undefined, 0x439 /* Cursor must be current to be used */);
		return this.innerCursor.chunkLength;
	}
	public seekNodes(offset: number): boolean {
		assert(this.innerCursor !== undefined, 0x43a /* Cursor must be current to be used */);
		return this.innerCursor.seekNodes(offset);
	}
	public nextNode(): boolean {
		assert(this.innerCursor !== undefined, 0x43b /* Cursor must be current to be used */);
		return this.innerCursor.nextNode();
	}
	public exitNode(): void {
		assert(this.innerCursor !== undefined, 0x43c /* Cursor must be current to be used */);
		return this.innerCursor.exitNode();
	}
	public firstField(): boolean {
		assert(this.innerCursor !== undefined, 0x43d /* Cursor must be current to be used */);
		return this.innerCursor.firstField();
	}
	public enterField(key: FieldKey): void {
		assert(this.innerCursor !== undefined, 0x43e /* Cursor must be current to be used */);
		return this.innerCursor.enterField(key);
	}
	public get type(): TreeNodeSchemaIdentifier {
		assert(this.innerCursor !== undefined, 0x43f /* Cursor must be current to be used */);
		return this.innerCursor.type;
	}
	public get value(): Value {
		assert(this.innerCursor !== undefined, 0x440 /* Cursor must be current to be used */);
		return this.innerCursor.value;
	}

	// TODO: tests for clear when not at root.
	public clear(): void {
		assert(
			this.state !== ITreeSubscriptionCursorState.Freed,
			0x33b /* Cursor must not be freed */,
		);
		this.state = ITreeSubscriptionCursorState.Cleared;
		this.innerCursor = undefined;
		this.forest.currentCursors.delete(this);
	}

	/**
	 * Move this cursor to the special dummy node above the detached sequences.
	 * Can be used when cleared (but not freed).
	 */
	public setToAboveDetachedSequences(): void {
		assert(
			this.state !== ITreeSubscriptionCursorState.Freed,
			0x33c /* Cursor must not be freed */,
		);
		this.clear();
		this.state = ITreeSubscriptionCursorState.Current;
		// Cast to a cursor of _mutable_ trees to allow direct manipulation of the tree data which is more efficient than doing immutable copies.
		this.innerCursor = cursorForMapTreeNode(
			this.forest.roots,
		) as CursorWithNode<MutableMapTree>;
		this.forest.currentCursors.add(this);
	}

	public getNode(): MutableMapTree {
		assert(this.innerCursor !== undefined, 0x33e /* Cursor must be current to be used */);
		return this.innerCursor.getNode();
	}

	public getParent(): [MutableMapTree, FieldKey] {
		assert(this.innerCursor !== undefined, 0x441 /* Cursor must be current to be used */);
		// This could be optimized to skip moving it accessing internals of cursor.
		const key = this.innerCursor.getFieldKey();
		this.innerCursor.exitField();
		const node = this.innerCursor.getNode();
		this.innerCursor.enterField(key);
		return [node, key];
	}

	public fork(source?: string): ITreeSubscriptionCursor {
		assert(this.innerCursor !== undefined, 0x460 /* Cursor must be current to be used */);
		return new Cursor(this.forest, source ?? `fork: ${this.source}`, this.innerCursor.fork());
	}

	/** {@inheritDoc ITreeSubscriptionCursor.copyFrom} */
	public copyFrom(source: ITreeSubscriptionCursor): void {
		assert(
			source instanceof Cursor && source.forest === this.forest,
			"Cursors must share a forest",
		);
		assert(
			source.state === ITreeSubscriptionCursorState.Current,
			"Source cursor must be current",
		);
		assert(source.innerCursor !== undefined, "Source cursor must be current");
		assert(
			this.state !== ITreeSubscriptionCursorState.Freed,
			"Target cursor must not be freed",
		);
		if (source !== this) {
			this.innerCursor = source.innerCursor.fork();
			this.state = ITreeSubscriptionCursorState.Current;
			this.forest.currentCursors.add(this);
		}
	}

	public free(): void {
		assert(
			this.state !== ITreeSubscriptionCursorState.Freed,
			0x33f /* Cursor must not be double freed */,
		);
		this.forest.currentCursors.delete(this);
		this.state = ITreeSubscriptionCursorState.Freed;
	}

	public buildAnchor(): Anchor {
		assert(
			this.state === ITreeSubscriptionCursorState.Current,
			0x37a /* Cursor must be current to be used */,
		);
		return this.forest.anchors.track(this.getPath());
	}
}

// This function is the folder level export for objectForest, and hides all the implementation types.
// When other forest implementations are created (ex: optimized ones),
// this function should likely be moved and updated to (at least conditionally) use them.
/**
 * Returns an implementation of {@link IEditableForest} with no content.
 * @privateRemarks
 * TODO:
 * refactor to remove this function, and instead place `ForestTypeReference` and `ForestTypeExpensiveDebug` here as a better way to encapsulate ObjectForest.
 */
export function buildForest(
	breaker: Breakable,
	schema?: TreeStoredSchemaSubscription,
	anchors?: AnchorSet,
	additionalAsserts: boolean = false,
): ObjectForest {
	return new ObjectForest(breaker, schema, anchors, additionalAsserts);
}
