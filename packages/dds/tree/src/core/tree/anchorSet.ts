/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/* eslint-disable @typescript-eslint/no-non-null-assertion */

import { createEmitter } from "@fluid-internal/client-utils";
import type { HasListeners, Listenable } from "@fluidframework/core-interfaces/internal";
import { assert, fail, oob } from "@fluidframework/core-utils/internal";

import {
	type Brand,
	type BrandedKey,
	type BrandedMapSubset,
	type Opaque,
	ReferenceCountedBase,
	brand,
	brandedSlot,
	getOrAddEmptyToMap,
	getOrCreate,
	replaceArrayRange,
} from "../../util/index.js";
import type { FieldKey } from "../schema-stored/index.js";

import type { ITreeCursorSynchronous } from "./cursor.js";
import type * as Delta from "./delta.js";
import { offsetDetachIdOpt } from "./deltaUtil.js";
import {
	isDetachedUpPathRoot,
	type INormalizedUpPath,
	type NormalizedUpPath,
	type PlaceIndex,
	type Range,
	type UpPath,
} from "./pathTree.js";
import { EmptyKey } from "./types.js";
import type { DeltaVisitor } from "./visitDelta.js";
import { combineVisitors, createSourceValidationVisitor } from "./visitorUtils.js";

/**
 * A way to refer to a particular tree location within an {@link AnchorSet}.
 * Associated with a ref count on the underlying {@link AnchorNode}.
 */
export type Anchor = Brand<number, "rebaser.Anchor">;

/**
 * A singleton which represents a permanently invalid location (i.e. there is never a node there)
 */
const NeverAnchor: Anchor = brand(0);

/**
 * Maps anchors (which must be ones this locator knows about) to paths.
 */
export interface AnchorLocator {
	/**
	 * Get the current location of an Anchor.
	 * The returned value should not be used after an edit has occurred.
	 *
	 * TODO: support extra/custom return types for specific/custom anchor types:
	 * for now caller must rely on data in anchor + returned node location
	 * (not ideal for anchors for places or ranges instead of nodes).
	 */
	locate(anchor: Anchor): AnchorNode | undefined;
}

/**
 * Stores arbitrary, user-defined data on an {@link Anchor}.
 * This data is preserved over the course of that anchor's lifetime.
 * @see {@link anchorSlot} for creation and an example use case.
 */
export type AnchorSlot<TContent> = BrandedKey<Opaque<Brand<number, "AnchorSlot">>, TContent>;

/**
 * Events for {@link AnchorNode}.
 * These events are triggered while the internal data structures are being updated.
 * Thus these events must not trigger reading of the anchorSet or forest.
 *
 * TODO:
 * - Include sub-deltas in events.
 * - Add more events.
 */
export interface AnchorEvents {
	/**
	 * When the anchor node will never get reused by its AnchorSet.
	 * This means that the content it corresponds to has been permanently destroyed.
	 *
	 * @remarks
	 * When this happens depends entirely on how the anchorSet is used.
	 * It's possible nodes removed from the tree will be kept indefinitely, and thus never trigger this event, or they may be discarded immediately.
	 *
	 * @privateRemarks
	 * The specifics of the delta visit algorithm can impact the behavior of these events.
	 * Refer to the privateRemarks of specific events and/or the documentation of the delta visit algorithm (as of
	 * 2024-04-02, src/core/tree/visitDelta.ts) for more information.
	 */
	afterDestroy(anchor: AnchorNode): void;

	/**
	 * Emitted in the middle of applying a batch of changes (i.e. during a delta a visit), if one or more of this node's
	 * direct children are about to change due to updates from the batch.
	 *
	 * @remarks
	 * Does not include edits of child subtrees: instead only includes changes to nodes which are direct children in this
	 * node's fields.
	 */
	childrenChanging(anchor: AnchorNode): void;

	/**
	 * Emitted in the middle of applying a batch of changes (i.e. during a delta a visit), if one or more of this node's
	 * direct children just changed due to updates from the batch.
	 *
	 * @remarks
	 * Does not include edits of child subtrees: instead only includes changes to nodes which are direct children in this
	 * node's fields.
	 *
	 * Compare to {@link AnchorEvents.childrenChangedAfterBatch} which is emitted after the whole batch has been applied.
	 */
	childrenChanged(anchor: AnchorNode): void;

	/**
	 * Emitted after a batch of changes has been applied (i.e. when a delta visit completes), if one or more of this node's
	 * direct children changed due to updates from the batch.
	 *
	 * @remarks
	 * Does not include edits of child subtrees: instead only includes changes to nodes which are direct children in this
	 * node's fields.
	 *
	 * This event is guaranteed to be emitted on a given node only once per batch.
	 *
	 * Compare to {@link AnchorEvents.childrenChanged} which is emitted in the middle of the batch/delta-visit.
	 */
	childrenChangedAfterBatch(arg: {
		changedFields: ReadonlySet<FieldKey>;
		/**
		 * The sequential delta marks for each changed field, keyed by field key.
		 * @remarks
		 * A field is absent from this map when no mark data was captured for it
		 * (e.g. for unhydrated nodes, or when marks were invalidated by multiple
		 * sequential batches touching the same field before the buffer was flushed).
		 */
		fieldMarks: ReadonlyMap<FieldKey, readonly Delta.Mark[]>;
	}): void;

	/**
	 * Emitted in the middle of applying a batch of changes (i.e. during a delta a visit), if something in the subtree
	 * rooted at `anchor` _may_ be about to change due to updates from the batch.
	 *
	 * @remarks
	 * Called on every parent (transitively) when a change is occurring.
	 */
	subtreeChanging(anchor: AnchorNode): void;

	/**
	 * Emitted in the middle of applying a batch of changes (i.e. during a delta a visit), if something in the subtree
	 * rooted at `anchor` _may_ have just changed due to updates from the batch.
	 *
	 * @remarks
	 * While this event is always emitted in the presence of changes to the subtree,
	 * it may also be emitted even though no changes have been made to the subtree.
	 * It may be emitted multiple times within the application of a single edit or transaction.
	 *
	 * If this event is emitted by a node, it will later be emitted by all its ancestors up to the root as well, at
	 * least once on each ancestor.
	 *
	 * Compare to {@link AnchorEvents.subtreeChangedAfterBatch} which is emitted after the whole batch has been applied.
	 *
	 * @privateRemarks
	 * The delta visit algorithm is complicated and it may fire this event multiple times for the same change to a node.
	 * The change to the tree may not be visible until the event fires for the last time.
	 * Refer to the documentation of the delta visit algorithm for more details.
	 */
	subtreeChanged(anchor: AnchorNode): void;

	/**
	 * Emitted after a batch of changes has been applied (i.e. when a delta visit completes), if something in the subtree
	 * rooted at `anchor` changed due to updates from the batch.
	 *
	 * @remarks
	 * If this event is emitted by a node, it will later be emitted by all its ancestors up to the root as well, from bottom to top.
	 *
	 * This event is guaranteed to be emitted on a given node only once per batch.
	 *
	 * Compare to {@link AnchorEvents.subtreeChanged} which is emitted in the middle of the batch/delta-visit.
	 *
	 * @privateRemarks
	 * Note that because this is fired after the full batch of changes is applied, it guarantees that something in the
	 * subtree changed, compared to {@link AnchorEvents.subtreeChanged} or {@link AnchorEvents.subtreeChanging} which
	 * fire when something _may_ have changed or _may_ be about to change.
	 */
	subtreeChangedAfterBatch(): void;
}

/**
 * Events for {@link AnchorSet}.
 * These events are triggered while the internal data structures are being updated.
 * Thus these events must not trigger reading of the anchorSet or forest.
 *
 * TODO:
 * - Design how events should be ordered.
 * - Include sub-deltas in events.
 * - Add more events.
 */
export interface AnchorSetRootEvents {
	/**
	 * What children are at the root is changing.
	 */
	childrenChanging(anchors: AnchorSet): void;

	/**
	 * Something in the tree is changing.
	 */
	treeChanging(anchors: AnchorSet): void;
}

/**
 * Node in a tree of anchors.
 */
export interface AnchorNode extends INormalizedUpPath<AnchorNode> {
	/**
	 * Events for this anchor node.
	 */
	readonly events: Listenable<AnchorEvents> & HasListeners<AnchorEvents>;

	/**
	 * Allows access to data stored on the Anchor in "slots".
	 * Use {@link anchorSlot} to create slots.
	 */
	// See note on BrandedKey
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	readonly slots: BrandedMapSubset<AnchorSlot<any>>;

	/**
	 * The set this anchor node is part of.
	 */
	readonly anchorSet: AnchorSet;

	/**
	 * Gets a child of this node.
	 *
	 * @remarks
	 * This does not return an AnchorNode since there might not be one, and lazily creating one here would have messy lifetime management (See {@link AnchorNode#getOrCreateChildRef})
	 * If an AnchorNode is required, use the AnchorSet to track then locate the returned path.
	 * TODO:
	 * Revisit this API.
	 * Perhaps if we use weak down pointers and remove ref counting, we can make this return a AnchorNode.
	 *
	 */
	child(key: FieldKey, index: number): UpPath<AnchorNode>;

	/**
	 * Gets the child AnchorNode if already exists.
	 *
	 * Does NOT add a ref, so the returned AnchorNode must be used with care.
	 */
	childIfAnchored(key: FieldKey, index: number): AnchorNode | undefined;

	/**
	 * Gets a child AnchorNode (creating it if needed), and an Anchor owning a ref to it.
	 * Caller is responsible for freeing the returned Anchor, and must not use the AnchorNode after that.
	 */
	getOrCreateChildRef(key: FieldKey, index: number): [Anchor, AnchorNode];

	/**
	 * Gets the children of this node which have AnchorNodes, in no particular order.
	 *
	 * Does NOT add refs, so the returned AnchorNodes must be used with care: changes to the anchors may dispose them.
	 */
	anchoredChildren(): Iterable<AnchorNode>;
}

/**
 * Define a strongly typed slot on anchors in which data can be stored.
 *
 * @remarks
 * This is mainly useful for caching data associated with a location in the tree.
 *
 * Example usage:
 * ```typescript
 * const counterSlot = anchorSlot<number>();
 *
 * function useSlot(anchor: AnchorNode): void {
 * 	anchor.slots.set(counterSlot, 1 + anchor.slots.get(counterSlot) ?? 0);
 * }
 * ```
 */
export function anchorSlot<TContent>(): AnchorSlot<TContent> {
	return brandedSlot<AnchorSlot<TContent>>();
}

/**
 * Collection of Anchors at a specific revision.
 *
 * See `Rebaser` for how to update across revisions.
 *
 * TODO: this should not be package exported.
 * If it's needed outside the package an Interface should be used instead which can reduce its
 * API surface to a small subset.
 *
 * @sealed
 */
export class AnchorSet implements AnchorLocator {
	readonly #events = createEmitter<AnchorSetRootEvents>();
	public readonly events: Listenable<AnchorSetRootEvents> = this.#events;

	/**
	 * Incrementing counter to give each anchor in this set a unique index for its identifier.
	 * "0" is reserved for the `NeverAnchor`.
	 */
	private anchorCounter = 1;

	/**
	 * Incrementing number that is bumped each time that the {@link AnchorSet} is changed.
	 * This allows consumers to cache state associated with a particular generation number and later determine if that state may have been invalidated using a comparison with the current generation number.
	 * For example, anchor slots can be used to cache the removal status of a node to memoize repeated walks up the tree.
	 */
	public generationNumber = 0;

	/**
	 * Special root node under which all anchors in this anchor set are transitively parented.
	 * This does not appear in the UpPaths (instead they use undefined for the root).
	 * Immediate children of this root are in detached fields (which have their identifiers used as the field keys).
	 *
	 * This is allocated with refCount one, which is never freed so it is never cleaned up
	 * (as long as this AnchorSet is not garbage collected).
	 *
	 * There should never be any children other than the special root detached field under this between transactions:
	 * TODO: check for and enforce this.
	 */
	private readonly root = new PathNode(this, EmptyKey, 0, undefined);

	// TODO: anchor system could be optimized a bit to avoid the maps (Anchor is ref to Path, path has ref count).
	// For now use this more encapsulated approach with maps.
	private readonly anchorToPath: Map<Anchor, PathNode> = new Map();

	private activeVisitor?: DeltaVisitor;

	public constructor() {
		this.events.on("treeChanging", () => {
			this.generationNumber += 1;
		});
	}

	/**
	 * Allows access to data stored on the AnchorSet in "slots".
	 * Use {@link anchorSlot} to create slots.
	 *
	 * @privateRemarks
	 * This forwards to the slots of the special above root anchor which locate can't access.
	 */
	// See note on BrandedKey.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	public get slots(): BrandedMapSubset<AnchorSlot<any>> {
		return this.root.slots;
	}

	public *[Symbol.iterator](): IterableIterator<AnchorNode> {
		const stack: PathNode[] = [];
		let node: PathNode | undefined = this.root;
		while (node !== undefined) {
			yield node;
			for (const [_, children] of node.children) {
				for (const child of children) {
					stack.push(child);
				}
			}
			node = stack.pop();
		}
	}

	/**
	 * Check if there are currently no anchors tracked.
	 * Mainly for testing anchor cleanup.
	 */
	public isEmpty(): boolean {
		return this.root.children.size === 0;
	}

	/**
	 * Whether a visitor from {@link AnchorSet.acquireVisitor} is in use, meaning this set is in the middle of being updated for a change.
	 */
	public isUpdating(): boolean {
		return this.activeVisitor !== undefined;
	}

	public locate(anchor: Anchor): AnchorNode | undefined {
		if (anchor === NeverAnchor) {
			return undefined;
		}

		const path = this.anchorToPath.get(anchor);
		assert(
			path !== undefined,
			0x3a6 /* Cannot locate anchor which is not in this AnchorSet */,
		);
		return path.status === Status.Alive ? path : undefined;
	}

	public forget(anchor: Anchor): void {
		if (anchor !== NeverAnchor) {
			const path = this.anchorToPath.get(anchor);
			assert(path !== undefined, 0x351 /* cannot forget unknown Anchor */);
			path.removeRef();
			this.anchorToPath.delete(anchor);
		}
	}

	/**
	 * TODO: Add APIs need to allow callers of this function to reduce copying here.
	 * Ex: maybe return something extending UpPath here.
	 * @param path - the path to the node to be tracked. If null, returns an anchor
	 * which is permanently invalid.
	 */
	// eslint-disable-next-line @rushstack/no-new-null
	public track(path: UpPath | null): Anchor {
		if (path === null) {
			return NeverAnchor;
		}

		const foundPath = this.trackInner(path);
		const anchor: Anchor = brand(this.anchorCounter++);
		this.anchorToPath.set(anchor, foundPath);
		return anchor;
	}

	/**
	 * Finds a path node, creating if needed, and adds a ref count to it.
	 */
	private trackInner(path: UpPath): PathNode {
		if (path instanceof PathNode && path.anchorSet === this) {
			path.addRef();
			return path;
		}
		const parent = path.parent ?? this.root;
		const parentPath = this.trackInner(parent);

		const child = parentPath.getOrCreateChild(path.parentField, path.parentIndex);

		// Now that child is added (if needed), remove the extra ref that we added in the recursive call.
		parentPath.removeRef();

		return child;
	}

	/**
	 * Finds a path node if it already exists.
	 *
	 * Does not add a ref!
	 */
	public find(path: UpPath): PathNode | undefined {
		if (path instanceof PathNode && path.anchorSet === this) {
			return path;
		}
		const parent = path.parent ?? this.root;
		const parentPath = this.find(parent);
		return parentPath?.childIfAnchored(path.parentField, path.parentIndex);
	}

	/**
	 * Returns an equivalent path making as much of it with PathNodes as possible.
	 * This allows future operations (like find, track, locate) on this path (and derived ones) to be faster.
	 * Note that the returned path may use AnchorNodes from this AnchorSet,
	 * but does not have a tracked reference to them, so this should not be held onto across anything that might free an AnchorNode.
	 *
	 * @remarks
	 * Also ensures that any PathNode in the path is from this AnchorSet.
	 */
	public internalizePath(originalPath: UpPath): UpPath {
		let path: UpPath | undefined = originalPath;
		const stack: UpPath[] = [];
		while (path !== undefined) {
			if (path instanceof PathNode && path.anchorSet === this) {
				break;
			}
			stack.push(path);
			path = path.parent;
		}

		// Now `path` contains an internalized path.
		// It just needs the paths from stackOut to wrap it.

		let wrapWith: UpPath | undefined;
		while ((wrapWith = stack.pop()) !== undefined) {
			if (path === undefined || path instanceof PathNode) {
				// If path already has an anchor, get an anchor for it's child if there is one:
				const child = (path ?? this.root).childIfAnchored(
					wrapWith.parentField,
					wrapWith.parentIndex,
				);
				if (child !== undefined) {
					path = child;
					continue;
				}
			}
			// Replacing this if with a ternary makes the documentation harder to include and hurts readability.
			// eslint-disable-next-line unicorn/prefer-ternary
			if (path === wrapWith.parent && !(wrapWith instanceof PathNode)) {
				// path is safe to reuse from input path, so use it to avoid allocating another object.
				path = wrapWith;
			} else {
				path = {
					parent: path,
					parentField: wrapWith.parentField,
					parentIndex: wrapWith.parentIndex,
				};
			}
		}

		return path ?? fail(0xaea /* internalize path must be a path */);
	}

	/**
	 * Recursively marks the given `nodes` and their descendants as disposed and pointing to a deleted node.
	 * Note that this does NOT detach the nodes.
	 */
	private deepDelete(nodes: readonly PathNode[]): void {
		const stack = [...nodes];
		while (stack.length > 0) {
			const node = stack.pop()!;
			assert(node.status === Status.Alive, 0x408 /* PathNode must be alive */);
			node.status = Status.Dangling;
			node.events.emit("afterDestroy", node);
			for (const children of node.children.values()) {
				stack.push(...children);
			}
		}
	}

	/**
	 * Decouple nodes from their parent.
	 * This removes the reference from the parent to the decoupled children, and updates the indexes of the remaining children accordingly.
	 * This does NOT update the decoupled children: both their index and parent are left at their existing values.
	 * To decouple and fixup the children, see `removeChildren` and `moveChildren`.
	 * @param startPath - The path to the first node that is being decoupled.
	 * @param count - number of siblings that are decoupled from the original tree.
	 *
	 * TODO: tests
	 */
	private decoupleNodes(startPath: UpPath, count: number): PathNode[] {
		assert(count > 0, 0x681 /* count must be positive */);

		const sourceParent = this.find(startPath.parent ?? this.root);
		const sourceChildren = sourceParent?.children?.get(startPath.parentField);
		let nodes: PathNode[] = [];

		if (sourceChildren !== undefined) {
			let numberBeforeDecouple = 0;
			let numberToDecouple = 0;
			let index = 0;
			while (
				index < sourceChildren.length &&
				sourceChildren[index]!.parentIndex < startPath.parentIndex
			) {
				numberBeforeDecouple++;
				index++;
			}
			while (
				index < sourceChildren.length &&
				sourceChildren[index]!.parentIndex < startPath.parentIndex + count
			) {
				numberToDecouple++;
				index++;
			}
			while (index < sourceChildren.length) {
				// Fix indexes in source after moved items (subtract count).
				sourceChildren[index]!.parentIndex -= count;
				index++;
			}
			// Sever the parent -> child connections
			nodes = sourceChildren.splice(numberBeforeDecouple, numberToDecouple);
			if (sourceChildren.length === 0) {
				sourceParent!.afterEmptyField(startPath.parentField);
			}
		}

		return nodes;
	}

	/**
	 * Couple nodes to a parent.
	 * @param destination - where the siblings are coupled to.
	 * @param count - number of siblings that are coupled in the original tree.
	 * @param coupleInfo - this object contains the nodes to couple and the parent index of the first node that is coupled in the original tree.
	 *
	 * TODO: tests
	 */
	private coupleNodes(
		destination: UpPath,
		count: number,
		coupleInfo: { startParentIndex: number; nodes: PathNode[] },
	): void {
		assert(coupleInfo.nodes.length > 0, 0x682 /* coupleInfo must have nodes to couple */);

		// The destination needs to be created if it does not exist yet.
		const destinationPath = this.trackInner(destination.parent ?? this.root);

		// Update nodes for new parent.
		for (const node of coupleInfo.nodes) {
			node.parentIndex += destination.parentIndex - coupleInfo.startParentIndex;
			node.parentPath = destinationPath;
			node.parentField = destination.parentField;
			// If the destination is a detached root, propagate its detachedNodeId, otherwise remove any existing one
			node.detachedNodeId = isDetachedUpPathRoot(destination)
				? offsetDetachIdOpt(
						destination.detachedNodeId,
						node.parentIndex - destination.parentIndex,
					)
				: undefined;
		}

		// Update new parent to add children
		const field = destinationPath.children.get(destination.parentField);
		if (field === undefined) {
			destinationPath.children.set(destination.parentField, coupleInfo.nodes);
		} else {
			// Update existing field contents
			const numberBeforeCouple = this.increaseParentIndexes(
				field,
				destination.parentIndex,
				count,
			);

			replaceArrayRange(field, numberBeforeCouple, numberBeforeCouple, coupleInfo.nodes);
		}

		destinationPath.removeRef();
	}

	/**
	 * Updates the parent indexes within `field` to account for `count` children being inserted at `fromParentIndex`. Note that
	 * `fromParentIndex` is the logical position within the field, not the index with the sparse PathNode array.
	 *
	 * @param field - the field to update.
	 * @param fromParentIndex - the logical index within the field to start updating from.
	 * @param count - the number to increase parent indexes.
	 * @returns the number of items in the field that are not increased.
	 *
	 * TODO: tests
	 */
	private increaseParentIndexes(
		field: PathNode[],
		fromParentIndex: number,
		count: number,
	): number {
		let index = 0;
		while (index < field.length && field[index]!.parentIndex < fromParentIndex) {
			index++;
		}
		const numberBeforeIncrease = index;
		while (index < field.length) {
			field[index]!.parentIndex += count;
			index++;
		}

		return numberBeforeIncrease;
	}

	/**
	 * Updates paths for a range move (including re-parenting path items and updating indexes).
	 * @param sourceStart - where the siblings are removed from.
	 * @param destination - where the siblings are moved to.
	 * @param count - number of siblings to move.
	 *
	 * TODO:
	 * How should anchors that become invalid, then valid again (ex: into content that was deleted, then undone) work?
	 * Add an API to resurrect them? Store them in special detached fields? Store them in special non-detached fields?
	 *
	 * TODO:
	 * How should custom anchors work (ex: ones not just tied to a specific Node)?
	 * This design assumes they can be expressed in terms of a Node anchor + some extra stuff,
	 * but we don't have an API for the extra stuff yet.
	 *
	 * TODO: tests
	 */
	private moveChildren(sourceStart: UpPath, destination: UpPath, count: number): void {
		const nodes = this.decoupleNodes(sourceStart, count);
		if (nodes.length > 0) {
			this.coupleNodes(destination, count, {
				startParentIndex: sourceStart.parentIndex,
				nodes,
			});
		} else {
			// If there are no nodes to move, we still need to update the parent indexes of the nodes
			// affected in the move in.
			this.offsetChildren(destination, count);
		}
	}

	private removeChildren(path: UpPath, count: number): void {
		const nodes = this.decoupleNodes(path, count);
		this.deepDelete(nodes);
	}

	/**
	 * Updates the parent indexes of all the nodes located at right side of the given path by the given offset.
	 * @param firstSiblingToOffset - the path to offset children of.
	 * @param offset - the offset to apply to the children.
	 *
	 */
	private offsetChildren(firstSiblingToOffset: UpPath, offset: number): void {
		const nodePath = this.find(firstSiblingToOffset.parent ?? this.root);
		const field = nodePath?.children.get(firstSiblingToOffset.parentField);
		if (field !== undefined) {
			this.increaseParentIndexes(field, firstSiblingToOffset.parentIndex, offset);
		}
	}

	/**
	 * Provides a visitor that can be used to mutate this {@link AnchorSet}.
	 *
	 * @returns A visitor that can be used to mutate this {@link AnchorSet}.
	 *
	 * @remarks
	 * Mutating the {@link AnchorSet} does NOT update the forest.
	 * The visitor must be released after use by calling {@link DeltaVisitor.free} on it.
	 * It is invalid to acquire a visitor without releasing the previous one,
	 * and this method will throw an error if this is attempted.
	 */
	public acquireVisitor(): DeltaVisitor {
		assert(
			this.activeVisitor === undefined,
			0x767 /* Must release existing visitor before acquiring another */,
		);

		const referencedPathNodes: PathNode[] = [];
		const visitor = {
			anchorSet: this,
			// Run `withNode` on anchorNode for parent if there is such an anchorNode.
			// If at root, run `withRoot` instead.
			maybeWithNode(withNode: (anchorNode: PathNode) => void, withRoot?: () => void) {
				if (this.parent === undefined && withRoot !== undefined) {
					withRoot();
				} else {
					assert(this.parent !== undefined, 0x5b0 /* parent must exist */);
					// TODO:Perf:
					// When traversing to a depth D when there are not anchors in that subtree, this goes O(D^2).
					// Delta traversal should early out in this case because no work is needed (and all move outs are known to not contain anchors).
					this.parent = this.anchorSet.internalizePath(this.parent);
					if (this.parent instanceof PathNode) {
						this.parent.addRef();
						referencedPathNodes.push(this.parent);
						withNode(this.parent);
					}
				}
			},
			parentField: undefined as FieldKey | undefined,
			parent: undefined as UpPath | undefined,

			/**
			 * Events collected during the visit which get sent as a batch during "free".
			 */
			bufferedEvents: [] as BufferedEvent[],

			/**
			 * Field marks delivered via {@link DeltaVisitor.fieldMarks}, keyed by (PathNode, FieldKey).
			 * @remarks Populated during the first (detach) pass and consumed during "free" when emitting events.
			 */
			storedFieldMarks: new Map<PathNode, Map<FieldKey, readonly Delta.Mark[]>>(),

			/**
			 * 'currentDepth' and 'depthThresholdForSubtreeChanged' serve to keep track of when do we need to emit
			 * subtreeChangedAfterBatch events.
			 * The algorithm works as follows:
			 *
			 * - Initialize both to 0.
			 * - As we walk the tree from the root towards the leaves, when we enter a node increment currentDepth by 1.
			 * - When we edit a node, set depthThresholdForSubtreeChanged = currentDepth.
			 * Intuitively, depthThresholdForSubtreeChanged means "as you walk the tree towards the root, when you exit a
			 * node at this depth you should emit a subtreeChangedAfterBatch event".
			 * - When we exit a node, if d === currentDepth then emit a subtreeChangedAfterBatch and decrement d by 1.
			 * Then decrement currentDepth unconditionally.
			 *
			 * Note that the event will be emitted when exiting a node that was edited (depthThresholdForSubtreeChanged will
			 * have been set to the current depth when the edit happened), it will be emitted when exiting a node that is the
			 * parent of a node that already emitted the event (because both depthThresholdForSubtreeChanged and currentDepth
			 * get decremented when exiting a node so they stay in sync), and if we're already emitting the event but start
			 * walking the tree back towards the leaves in a path where no edits happen, currentDepth will be increased again
			 * as we walk that path, depthThresholdForSubtreeChanged will not, and thus no event will be emitted when walking
			 * back up that path, until we get back to the depth where we were already emitting the event, and will continue
			 * emitting it on the way to the root.
			 */
			currentDepth: 0,
			/**
			 * See {@link visitor.currentDepth}.
			 */
			depthThresholdForSubtreeChanged: 0,

			free() {
				assert(
					this.anchorSet.activeVisitor !== undefined,
					0x768 /* Multiple free calls for same visitor */,
				);
				for (const node of referencedPathNodes) {
					node.removeRef();
				}
				this.anchorSet.activeVisitor = undefined;

				// Aggregate changedFields and fieldMarks by node.
				const eventsByNode: Map<PathNode, Set<FieldKey>> = new Map();
				const marksByNode: Map<PathNode, Map<FieldKey, readonly Delta.Mark[]>> = new Map();
				for (const { node, event, changedField, fieldMarks } of this.bufferedEvents) {
					if (event === "childrenChangedAfterBatch") {
						const resolvedField: FieldKey =
							changedField ??
							fail(0xb57 /* childrenChangedAfterBatch events should have a changedField */);
						const keys = getOrCreate(eventsByNode, node, () => new Set());
						keys.add(resolvedField);
						if (fieldMarks !== undefined) {
							const nodeMarks = getOrCreate(marksByNode, node, () => new Map());
							// First-wins is safe here because `fieldMarks` is called at most once per
							// field per delta visit (the hook fires during the detach pass only).
							// Within a single delta a field therefore produces at most one marks entry,
							// so there is never a legitimate second entry to prefer over the first.
							// If the same field is touched by two separate deltas before the buffer is
							// flushed (e.g. because a schema change forced a second delta in the same
							// batch), `KernelEventBuffer` detects the collision and removes the entry
							// for that field entirely, so the consumer receives `undefined` rather than
							// stale marks.
							if (!nodeMarks.has(resolvedField)) {
								nodeMarks.set(resolvedField, fieldMarks);
							}
						}
					}
				}

				const alreadyEmitted = new Map<PathNode, (keyof AnchorEvents)[]>();
				for (const { node, event } of this.bufferedEvents) {
					const emittedEvents = getOrAddEmptyToMap(alreadyEmitted, node);
					if (emittedEvents.includes(event)) {
						continue;
					}
					emittedEvents.push(event);
					if (event === "childrenChangedAfterBatch") {
						const changedFields =
							eventsByNode.get(node) ??
							fail(0xaeb /* childrenChangedAfterBatch events should have changedFields */);
						const fieldMarks: ReadonlyMap<FieldKey, readonly Delta.Mark[]> =
							marksByNode.get(node) ?? new Map();
						node.events.emit(event, { changedFields, fieldMarks });
					} else {
						node.events.emit(event);
					}
				}
			},
			notifyChildrenChanging(): void {
				this.maybeWithNode(
					(p) => p.events.emit("childrenChanging", p),
					() => this.anchorSet.#events.emit("childrenChanging", this.anchorSet),
				);
			},
			notifyChildrenChanged(): void {
				const parentField = this.parentField;
				this.maybeWithNode(
					(p) => {
						assert(
							parentField !== undefined,
							0xa24 /* Must be in a field to modify its contents */,
						);
						p.events.emit("childrenChanged", p);
						const fieldMarks = this.storedFieldMarks.get(p)?.get(parentField);
						this.bufferedEvents.push({
							node: p,
							event: "childrenChangedAfterBatch",
							changedField: parentField,
							fieldMarks,
						});
					},
					() => {},
				);
			},
			attach(source: FieldKey, sourceRange: Range, destination: PlaceIndex): void {
				this.notifyChildrenChanging();
				this.attachEdit(source, sourceRange, destination);
				this.notifyChildrenChanged();
			},
			attachEdit(source: FieldKey, sourceRange: Range, destination: PlaceIndex): void {
				assert(
					this.parentField !== undefined,
					0x7a2 /* Must be in a field in order to attach */,
				);
				const sourcePath = {
					parent: this.anchorSet.root,
					parentField: source,
					parentIndex: sourceRange.start,
				};
				const destinationPath = {
					parent: this.parent,
					parentField: this.parentField,
					parentIndex: destination,
				};
				this.anchorSet.moveChildren(
					sourcePath,
					destinationPath,
					sourceRange.end - sourceRange.start,
				);
				this.depthThresholdForSubtreeChanged = this.currentDepth;
			},
			detach(
				source: Range,
				destination: FieldKey,
				detachedNodeId: Delta.DetachedNodeId,
			): void {
				this.notifyChildrenChanging();
				this.detachEdit(source, destination, detachedNodeId);
				this.notifyChildrenChanged();
			},
			detachEdit(
				source: Range,
				destination: FieldKey,
				detachedNodeId: Delta.DetachedNodeId,
			): void {
				assert(
					this.parentField !== undefined,
					0x7a5 /* Must be in a field in order to detach */,
				);
				const sourcePath: UpPath = {
					parent: this.parent,
					parentField: this.parentField,
					parentIndex: source.start,
				};
				const destinationPath: NormalizedUpPath = {
					parent: this.anchorSet.root,
					parentField: destination,
					parentIndex: 0,
					detachedNodeId,
				};
				this.anchorSet.moveChildren(sourcePath, destinationPath, source.end - source.start);
				this.depthThresholdForSubtreeChanged = this.currentDepth;
			},
			replace(
				newContentSource: FieldKey,
				sourceRange: Range,
				range: Range,
				oldContentDestination: FieldKey,
				destinationDetachedNodeId: Delta.DetachedNodeId,
			): void {
				assert(
					sourceRange.end - sourceRange.start === range.end - range.start,
					0xe23 /* Replacement lengths must match */,
				);
				this.notifyChildrenChanging();
				this.detachEdit(range, oldContentDestination, destinationDetachedNodeId);
				this.attachEdit(newContentSource, sourceRange, range.start);
				this.notifyChildrenChanged();
			},
			destroy(detachedField: FieldKey, range: Range): void {
				this.anchorSet.removeChildren(
					{
						parent: undefined,
						parentField: detachedField,
						parentIndex: range.start,
					},
					range.end - range.start,
				);
			},
			create(content: ITreeCursorSynchronous[], destination: FieldKey): void {
				// Nothing to do since content can only be created in a new detached field,
				// which cannot contain any anchors.
			},
			enterNode(index: number): void {
				assert(this.parentField !== undefined, 0x3ab /* Must be in a field to enter node */);

				this.parent = {
					parent: this.parent,
					parentField: this.parentField,
					parentIndex: index,
				};
				this.parentField = undefined;
				this.maybeWithNode((p) => {
					p.events.emit("subtreeChanging", p);
				});
				this.currentDepth++;
			},
			exitNode(index: number): void {
				assert(this.parent !== undefined, 0x3ac /* Must have parent node */);
				if (this.depthThresholdForSubtreeChanged === this.currentDepth) {
					this.maybeWithNode((p) => {
						p.events.emit("subtreeChanged", p);

						this.bufferedEvents.push({
							node: p,
							event: "subtreeChangedAfterBatch",
						});
					});
					this.depthThresholdForSubtreeChanged--;
				}
				const parent = this.parent;
				this.parentField = parent.parentField;
				this.parent = parent.parent;
				this.currentDepth--;
			},
			enterField(key: FieldKey): void {
				this.parentField = key;
			},
			exitField(key: FieldKey): void {
				this.parentField = undefined;
			},
			fieldMarks(marks: readonly Delta.Mark[]): void {
				assert(
					this.parentField !== undefined,
					0xce4 /* fieldMarks called outside of a field */,
				);
				if (this.parent !== undefined) {
					const interned = this.anchorSet.internalizePath(this.parent);
					if (interned instanceof PathNode) {
						getOrCreate(this.storedFieldMarks, interned, () => new Map()).set(
							this.parentField,
							marks,
						);
						// Queue childrenChangedAfterBatch for array sequence fields that have
						// only retain marks with deep changes (no shallow changes such as
						// insert/remove/move). Only EmptyKey fields are array sequence fields;
						// object/map fields use string keys and retain the existing contract
						// that nodeChanged does not fire for deep descendant changes.
						// Shallow changes (insert/remove/move) already queue it via notifyChildrenChanged.
						// The alreadyEmitted deduplication in free() prevents double-firing for
						// transactions that have both shallow and deep changes.
						if (this.parentField === EmptyKey) {
							const hasShallowChange = marks.some(
								(m) => m.attach !== undefined || m.detach !== undefined,
							);
							const hasDeepChanges = marks.some(
								(m) => m.fields !== undefined && m.fields.size > 0,
							);
							const onlyDeepChanges = !hasShallowChange && hasDeepChanges;
							if (onlyDeepChanges) {
								this.bufferedEvents.push({
									node: interned,
									event: "childrenChangedAfterBatch",
									changedField: this.parentField,
									fieldMarks: marks,
								});
							}
						}
					}
				}
			},
		};
		this.#events.emit("treeChanging", this);
		const combined = combineVisitors([createSourceValidationVisitor(), visitor]);
		this.activeVisitor = combined;
		return combined;
	}
}

/**
 * Indicates the status of a `NodePath`.
 */
const enum Status {
	/**
	 * Indicates the `NodePath` is being maintained and corresponds to a valid
	 * (i.e., not removed) node in the document.
	 */
	Alive,
	/**
	 * Indicates the `NodePath` is not being maintained by the `AnchorSet`.
	 * The `NodePath` may or may not correspond to a valid node in the document.
	 *
	 * Accessing such a node is invalid.
	 * Nodes in this state are retained to detect use-after-free bugs.
	 */
	Disposed,
	/**
	 * Indicates the `NodePath` corresponds to a removed node in the document.
	 * Such `NodePath`s are not maintained by the `AnchorSet` (other than updating
	 * their status to `Disposed` when appropriate).
	 *
	 * Accessing such a node is invalid.
	 * Nodes in this state are retained to detect use-after-free bugs.
	 */
	Dangling,
}

/**
 * Tree of anchors.
 *
 * Contains both child and parent pointers, which are kept in sync.
 *
 * Each anchor is equivalent to a path through the tree.
 * This tree structure stores a collection of these paths, but deduplicating the common prefixes of the tree
 * prefix-tree style.
 *
 * These anchors are used instead of just holding onto the node objects in forests for several reasons:
 *
 * - Update policy might be more complex than just tracking a node object in the forest.
 *
 * - Not all forests will have node objects: some may use compressed binary formats with no objects to reference.
 *
 * - Anchors are needed even when not using forests, and for nodes that are outside the currently loaded part of the
 * forest.
 *
 * - Forest in general do not need to support up pointers, but they are needed for anchors.
 *
 * Thus this can be thought of as a sparse copy of the subset of trees which are used as anchors,
 * plus the parent paths for them.
 *
 * ReferenceCountedBase tracks the number of references to this from external sources (`Anchors` via `AnchorSet`.).
 * Kept alive as if any of the follow are true:
 * 1. there are children.
 * 2. refcount is non-zero.
 * 3. events are registered.
 */
class PathNode extends ReferenceCountedBase implements AnchorNode {
	public status: Status = Status.Alive;
	/**
	 * Event emitter for this anchor.
	 */
	public readonly events = createEmitter<AnchorEvents>(this.considerDispose.bind(this));

	/**
	 * PathNode arrays are kept sorted the PathNode's parentIndex for efficient search.
	 * Users of this field must take care to maintain invariants (correct parent pointers, not empty child arrays etc.)
	 *
	 * Performance Note:
	 * Large child lists could be updated more efficiently here using a data-structure optimized
	 * for efficient prefix sum updates, such as a Fenwick tree or Finger tree.
	 * This would be complicated by the need for parent pointers (including indexes),
	 * but is possible to do.
	 */
	public readonly children: Map<FieldKey, PathNode[]> = new Map();

	// See note on BrandedKey.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	public readonly slots: BrandedMapSubset<AnchorSlot<any>> = new Map();

	/**
	 * {@inheritdoc UpPath.detachedNodeId}
	 */
	public detachedNodeId: Delta.DetachedNodeId | undefined;

	/**
	 * Construct a PathNode with refcount 1.
	 * @param anchorSet - used to determine if this PathNode is already part of a specific anchorSet
	 * to early out UpPath walking.
	 */
	public constructor(
		public readonly anchorSet: AnchorSet,
		public parentField: FieldKey,
		public parentIndex: number,
		/**
		 * The parent of this `PathNode` (an up pointer in the `PathNode` tree).
		 * If the status of this node is `Alive`, then there must be a corresponding down pointer from the
		 * `parentPath` node to this node.
		 * When undefined, this node is the {@link AnchorSet.root} for `this.anchorSet` and thus has no parent.
		 *
		 * When updating the tree, `AnchorSet` may transiently leave the up and down pointers inconsistent
		 * (updating down pointers first), but must ensure they are consistent before the editing operation returns
		 * to non-`AnchorSet` code.
		 * This consistency guarantee only applies to nodes that are `Alive`.
		 */
		public parentPath: PathNode | undefined,
	) {
		super(1);
	}

	public child(key: FieldKey, index: number): UpPath<AnchorNode> {
		// Fast path: if child exists, return it.
		return (
			this.childIfAnchored(key, index) ?? {
				parent: this,
				parentField: key,
				parentIndex: index,
			}
		);
	}

	public getOrCreateChildRef(key: FieldKey, index: number): [Anchor, AnchorNode] {
		const anchor = this.anchorSet.track(this.child(key, index));
		const node =
			this.anchorSet.locate(anchor) ??
			fail(0xaec /* cannot reference child that does not exist */);
		return [anchor, node];
	}

	/**
	 * Whether or not this `PathNode` is the special root node that sits above all the detached fields.
	 * @remarks
	 * In this case, the fields are detached sequences.
	 * Note that the special root node should never appear in an UpPath
	 * since UpPaths represent this root as `undefined`.
	 */
	private isRoot(): boolean {
		return this.parentPath === undefined;
	}

	public get parent(): PathNode | undefined {
		assert(this.status !== Status.Disposed, 0x409 /* PathNode must not be disposed */);
		assert(
			this.parentPath !== undefined,
			0x355 /* PathNode.parent is an UpPath API and thus should never be called on the root PathNode. */,
		);
		// Root PathNode corresponds to the undefined root for UpPath API.
		if (this.parentPath.isRoot()) {
			return undefined;
		}
		return this.parentPath;
	}

	public addRef(count = 1): void {
		assert(this.status === Status.Alive, 0x40a /* PathNode must be alive */);
		this.referenceAdded(count);
	}

	public removeRef(count = 1): void {
		assert(this.status !== Status.Disposed, 0x40b /* PathNode must not be disposed */);
		this.referenceRemoved(count);
	}

	// Called when refcount is set to 0.
	// Node may be kept alive by children or events after this point.
	protected onUnreferenced(): void {
		this.considerDispose();
	}

	/**
	 * Gets a child, adding a ref to it.
	 * Creates child (with 1 ref) if needed.
	 */
	public getOrCreateChild(key: FieldKey, index: number): PathNode {
		assert(this.status === Status.Alive, 0x40c /* PathNode must be alive */);
		let field = this.children.get(key);
		if (field === undefined) {
			field = [];
			this.children.set(key, field);
		}
		let child = binaryFind(field, index);
		if (child === undefined) {
			child = new PathNode(this.anchorSet, key, index, this);
			field.push(child);
			// Keep list sorted by index.
			field.sort((a, b) => a.parentIndex - b.parentIndex);
		} else {
			child.addRef();
		}
		return child;
	}

	public childIfAnchored(key: FieldKey, index: number): PathNode | undefined {
		assert(this.status === Status.Alive, 0x40d /* PathNode must be alive */);
		const field = this.children.get(key);

		return field === undefined ? undefined : binaryFind(field, index);
	}

	public *anchoredChildren(): Iterable<PathNode> {
		assert(this.status === Status.Alive, "PathNode must be alive");
		for (const field of this.children.values()) {
			yield* field;
		}
	}

	/**
	 * Removes reference from this to `child`.
	 * Since PathNodes are doubly linked,
	 * the caller must ensure that the reference from child to parent is also removed (or the child is no longer used).
	 */
	public removeChild(child: PathNode): void {
		assert(this.status === Status.Alive, 0x40e /* PathNode must be alive */);
		const key = child.parentField;
		const field = this.children.get(key);
		// Note that this is the index in the list of child paths, not the index within the field
		const childIndex = field === undefined ? -1 : positionOfChild(field, child);
		assert(childIndex !== -1, 0x35c /* child must be parented to be removed */);
		field?.splice(childIndex, 1);
		if (field?.length === 0) {
			this.afterEmptyField(key);
		}
	}

	/**
	 * Call this after directly editing the child array for a field to be empty.
	 * Handles cleaning up unneeded data
	 * (like the field in the map, and possibly this entire PathNode and its parents if they are no longer needed.)
	 */
	public afterEmptyField(key: FieldKey): void {
		assert(this.status === Status.Alive, 0x40f /* PathNode must be alive */);
		this.children.delete(key);
		this.considerDispose();
	}

	/**
	 * If node is no longer needed (has no references, no children and no events):
	 * removes this from parent if alive, and sets this to disposed.
	 * Must only be called when .
	 *
	 * Allowed when dangling (but not when disposed).
	 */
	private considerDispose(): void {
		assert(this.status !== Status.Disposed, 0x41d /* PathNode must not be disposed */);
		if (this.isUnreferenced() && this.children.size === 0 && !this.events.hasListeners()) {
			if (this.status === Status.Alive) {
				// eslint-disable-next-line unicorn/prefer-dom-node-remove -- Custom tree structure, not DOM
				this.parentPath?.removeChild(this);
			}
			this.status = Status.Disposed;
		}
	}
}

/**
 * Finds the position of `child` in `children`, the children of a field, which are normally sorted by parentIndex.
 * @returns The position, or -1 if `child` is not in `children`.
 * @remarks
 * Looks for `child` by its parentIndex, then searches the whole array if `children` are not sorted.
 */
function positionOfChild(children: readonly PathNode[], child: PathNode): number {
	const index = child.parentIndex;
	// When every node of the field is anchored, each child's position is its index.
	if (children[index] === child) {
		return index;
	}
	let min = 0;
	let max = children.length;
	while (min < max) {
		const mid = Math.floor((min + max) / 2);
		if ((children[mid] ?? oob()).parentIndex < index) {
			min = mid + 1;
		} else {
			max = mid;
		}
	}
	return children[min] === child ? min : children.indexOf(child);
}

/**
 * Find a child PathNode by index using a binary search.
 * @param sorted - array of PathNode's sorted by parentIndex.
 * @param index - index being looked for.
 * @returns child with the requested parentIndex, or undefined.
 * @privateRemarks
 * This function is very commonly used with small arrays (length 0 or one for all non sequence fields),
 * and is currently a hot path due to how flex tree leaves to excessive cursor to anchor and anchor to cursor translations,
 * both of which walk paths down the AnchorSet.
 * Additionally current usages tends to fully populate the anchor tree leading the correct array index to be the requested parent index.
 * This makes the performance of this performance both important in small cases and easy to overly tune to the current usage patterns.
 * This lead to not implementing a general purpose reusable binary search.
 * Once this function is not so heavily overused due to inefficient patterns in flex-tree,
 * replacing it with a standard binary search is likely fine.
 * Until then, care and benchmarking should be used when messing with this function.
 */
function binaryFind(sorted: readonly PathNode[], index: number): PathNode | undefined {
	// Try guessing the list is not sparse as a starter:
	const guess = sorted[index];
	// eslint-disable-next-line @typescript-eslint/prefer-optional-chain -- using ?. could change behavior
	if (guess !== undefined && guess.parentIndex === index) {
		return guess;
	}

	// inclusive
	let min = 0;
	// exclusive
	let max = sorted.length;

	while (min !== max) {
		const mid = Math.floor((min + max) / 2);
		const item = sorted[mid]!;
		const found = item.parentIndex;
		if (found === index) {
			return item; // Found the target, return it.
		} else if (found > index) {
			max = mid; // Continue search on lower half.
		} else {
			min = mid + 1; // Continue search on left half.
		}
	}
	return undefined; // If we reach here, target is not in array (or array was not sorted)
}

interface BufferedEvent {
	node: PathNode;
	event: keyof AnchorEvents;
	/**
	 * The key for the impacted field, if the event is associated with a key.
	 * Some events, such as afterDestroy, do not involve a key, and thus leave this undefined.
	 */
	changedField?: FieldKey;
	/**
	 * The sequential delta marks for the impacted field, if available.
	 * Populated from {@link DeltaVisitor.fieldMarks} during the first (detach) pass.
	 */
	fieldMarks?: readonly Delta.Mark[];
}
