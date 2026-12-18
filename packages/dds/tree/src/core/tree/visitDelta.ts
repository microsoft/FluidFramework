/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";

import {
	type NestedMap,
	deleteFromNestedMap,
	setInNestedMap,
	tryGetFromNestedMap,
} from "../../util/index.js";
import type { RevisionTag } from "../rebase/index.js";
import type { FieldKey } from "../schema-stored/index.js";

import type { TreeChunk } from "./chunk.js";
import { mapCursorField, type ITreeCursorSynchronous } from "./cursor.js";
import type * as Delta from "./delta.js";
import {
	areDetachedNodeIdsEqual,
	deltaFieldMapHasChanges,
	offsetDetachId,
} from "./deltaUtil.js";
import type { DetachedFieldIndex } from "./detachedFieldIndex.js";
import type { ForestRootId, Major, Minor } from "./detachedFieldIndexTypes.js";
import type { NodeIndex, PlaceIndex, Range } from "./pathTree.js";

/**
 * Implementation notes:
 *
 * The visit is organized into four phases:
 * 1. a detach pass
 * 2. root transfers
 * 3. an attach pass
 * 4. root destructions
 *
 * The core idea is that before content can be attached, it must first exist and be in a detached field.
 *
 * While the detach pass makes moved content available in detached fields, it does not necessarily assign
 * the detached node IDs used by subsequent attaches. The root transfers phase applies these renames.
 *
 * The attach phase carries out attaches.
 * Replacements whose incoming roots are available and have no pending nested changes can run in the detach pass.
 * These replacements retain their positions through the remainder of that pass and are skipped in the attach pass.
 * Replacements with nested edits on outgoing content or with scheduled root transfers use separate detach and attach calls.
 * Although more incoming roots are available in the attach pass, deferring replacements to that pass would also defer their detaches.
 * Their outgoing roots may be needed by root transfers or by attaches visited before the replacement.
 * Replacement cycles (such as swapping two nodes) cannot all wait for their incoming roots to become available.
 * Keeping detaches specified by delta marks in the first pass avoids dependency analysis and backtracking.
 * Fields with completed replacements and no remaining attaches or nested edits are not revisited in the attach pass.
 * Nodes with nothing left to attach in their fields or below them are not revisited in the attach pass either.
 *
 * Both passes also visit pending changes beneath nodes that remain detached.
 * Before descending into such a node, {@link fixedPointVisitOfRoots} isolates it in its own detached field
 * if it shares its field with other nodes and its nested field map contains changes.
 * This storage relocation preserves the detached node ID and satisfies the source-field preconditions
 * of {@link DeltaVisitor.attach} and {@link DeltaVisitor.replace}.
 * Specifically, move sources cannot come from the same field their destination resides in, even if the source node
 * is a sibling of the destination's ancestor which is part of the same field.
 * These isolation detaches can occur in either pass, even when grouped field creation is disabled.
 * Note: failure to properly enforce this precondition would in practice result in hitting `0xe32` in `createSourceValidationVisitor`.
 *
 * Operations consume contiguous spans within a detached field, subject to pending-edit and rename dependencies.
 * Attaches stop before a node with pending nested changes, attach that node individually,
 * and visit its changes before continuing with subsequent nodes.
 * Operations that create detached fields use singleton destinations unless `allowGroupedDetaches` permits multiple nodes.
 *
 * After the attach phase, roots destruction is carried out.
 * This needs to happen last to allow modifications to detached roots to be applied before they are destroyed.
 * Attachments that would close a cycle in a detached tree are omitted.
 * Their now-unreachable roots are destroyed after traversal, instead of consuming an entered ancestor.
 *
 * The details of the delta visit algorithm can impact how/when events are emitted by the objects that own the visitors.
 * For example, as of 2024-03-27, the subtreeChanged event of an AnchorNode is emitted when exiting a node during a
 * delta visit, and thus the two-pass nature of the algorithm can cause the event to fire in both passes.
 */

/**
 * Crawls the given `delta`, calling `visitor`'s callback for each change encountered.
 * Each successive call to the visitor callbacks assumes that the change described by earlier calls have been applied
 * to the document tree. For example, for a change that removes the first and third node of a field, the visitor calls
 * will first call detach with a range from indices 0 to 1 then call detach with a range from indices 1 to 2.
 *
 * @param delta - The delta to be crawled.
 * @param visitor - The object to notify of the changes encountered.
 * @param detachedFieldIndex - Index responsible for keeping track of the existing detached fields.
 * @param latestRevision - The latest revision tag associated with this delta.
 * @param allowGroupedDetaches - Whether to create detached fields containing multiple nodes.
 * The owner must select this policy consistently with persisted formats permitted by the current client compatibility settings
 * (older client versions may not support encoding grouped detaches).
 */
export function visitDelta(
	delta: Delta.Root,
	visitor: DeltaVisitor,
	detachedFieldIndex: DetachedFieldIndex,
	latestRevision: RevisionTag | undefined,
	allowGroupedDetaches: boolean = false,
): void {
	const detachPassRoots: RootChanges = new Map();
	const attachPassRoots: RootChanges = new Map();
	const rootTransfers: Delta.DetachedNodeRename[] = [];
	const rootDestructions: Delta.DetachedNodeDestruction[] = [];
	const cyclicRoots: ForestRootId[] = [];
	const replacedMarks: Set<Delta.Mark> = new Set();
	const replacedFields: Set<Delta.FieldChanges> = new Set();
	const withoutAttaches: Set<Delta.FieldMap> = new Set();
	const refreshers: NestedMap<Major, Minor, ITreeCursorSynchronous> = new Map();
	for (const {
		id: { major, minor },
		trees,
	} of delta.refreshers ?? []) {
		const treeCursors = nodeCursorsFromChunk(trees);
		for (let i = 0; i < trees.topLevelLength; i += 1) {
			const offsettedId = minor + i;
			setInNestedMap(refreshers, major, offsettedId, treeCursors[i]);
		}
	}
	const detachConfig: PassConfig = {
		func: detachPass,
		allowGroupedDetaches,
		latestRevision,
		refreshers,
		detachedFieldIndex,
		detachPassRoots,
		attachPassRoots,
		rootTransfers,
		rootDestructions,
		cyclicRoots,
		currentRoot: undefined,
		replacedMarks,
		replacedFields,
		withoutAttaches,
	};
	processBuilds(delta.build, detachConfig, visitor);
	processGlobal(delta.global, detachConfig, visitor);
	processRename(delta.rename, detachConfig);
	visitFieldMarks(delta.fields, visitor, detachConfig);
	fixedPointVisitOfRoots(visitor, detachPassRoots, detachConfig);
	transferRoots(
		rootTransfers,
		attachPassRoots,
		detachedFieldIndex,
		visitor,
		refreshers,
		detachConfig,
	);
	const attachConfig: PassConfig = {
		func: attachPass,
		allowGroupedDetaches,
		latestRevision,
		refreshers,
		detachedFieldIndex,
		detachPassRoots,
		attachPassRoots,
		rootTransfers,
		rootDestructions,
		cyclicRoots,
		currentRoot: undefined,
		replacedMarks,
		replacedFields,
		withoutAttaches,
	};
	visitFieldMarks(delta.fields, visitor, attachConfig);
	fixedPointVisitOfRoots(visitor, attachPassRoots, attachConfig);
	collectDestroys(delta.destroy, attachConfig);
	for (const { id, count } of rootDestructions) {
		destroyDetachedRange(id, count, visitor, detachedFieldIndex);
	}
	// TODO: AB#89314: Recover cycle content correctly for undo/redo and concurrent edits.
	// Destroying content that is concurrently made cyclic allows the common case to proceed
	// and cleans up resources associated with that cycle, but subsequent edits that attempt
	// to resurrect that content do not behave correctly with this implementation. See work item
	// for more details.
	// Destroying the nodes also invalidates retained node references, which can help avoid document
	// corruption as invalidated nodes will reject edits locally before any ops are submitted.
	for (const root of cyclicRoots) {
		visitor.destroy(detachedFieldIndex.toFieldKey(root), { start: 0, end: 1 });
	}
}

/**
 * Destroys a detached node ID range and removes its index entries.
 *
 * @remarks
 * All IDs must be registered, and no affected field may contain a node entered by the visitor.
 */
export function destroyDetachedRange(
	id: Delta.DetachedNodeId,
	count: number,
	visitor: DeltaVisitor,
	detachedFieldIndex: DetachedFieldIndex,
): void {
	for (let offset = 0; offset < count; ) {
		// Earlier deletions can shift surviving nodes within the same forest field.
		const span = detachedFieldIndex.getFirst(offsetDetachId(id, offset), count - offset);
		assert(span.value !== undefined, 0xea2 /* Destroyed detached nodes must exist */);
		const { root, index } = span.value;
		const range = { start: index, end: index + span.length };
		visitor.destroy(detachedFieldIndex.toFieldKey(root), range);
		detachedFieldIndex.deleteRange(root, range);
		offset += span.length;
	}
}

/**
 * Tracks pending changes to fields beneath detached roots during a delta pass.
 *
 * @remarks
 * Entries are removed as their changes are visited.
 * Visiting one root can add pending changes for other roots, so traversal continues until none remain.
 * Entries are keyed by detached node ID because forest locations can change before a visit.
 * Visit order follows the pending maps and rename processing, not a global detached node ID order.
 */
type RootChanges = NestedMap<Major, Minor, Delta.FieldMap>;

function takeRootChanges(
	roots: RootChanges,
	id: Delta.DetachedNodeId,
): Delta.FieldMap | undefined {
	const fields = tryGetFromNestedMap(roots, id.major, id.minor);
	deleteFromNestedMap(roots, id.major, id.minor);
	return fields;
}

/**
 * Finds the first pending edit in a detached node ID range without visiting its unmodified nodes.
 * @returns The offset of the first pending edit, or `count` if the range has none.
 */
export function firstRootChangeOffset(
	roots: RootChanges,
	id: Delta.DetachedNodeId,
	count: number,
): number {
	const changes = roots.get(id.major);
	// A pending first node is consumed individually. Don't rescan the remaining edits for each node.
	if (changes?.has(id.minor) === true) {
		return 0;
	}
	// Avoid quadratic scans when processing singleton ranges.
	if (count === 1 || changes === undefined) {
		return count;
	}
	let offset = count;
	for (const minor of changes.keys()) {
		if (minor >= id.minor) {
			offset = Math.min(offset, minor - id.minor);
		}
	}
	return offset;
}

function renameRootChanges(
	roots: RootChanges,
	oldId: Delta.DetachedNodeId,
	newId: Delta.DetachedNodeId,
	count: number,
): void {
	// Avoid quadratic copying when renaming singleton ranges.
	if (count === 1) {
		const fields = takeRootChanges(roots, oldId);
		if (fields !== undefined) {
			setInNestedMap(roots, newId.major, newId.minor, fields);
		}
		return;
	}
	const changes = [...(roots.get(oldId.major) ?? [])].filter(
		([minor]) => minor >= oldId.minor && minor < oldId.minor + count,
	);
	for (const [minor] of changes) {
		deleteFromNestedMap(roots, oldId.major, minor);
	}
	for (const [minor, fields] of changes) {
		setInNestedMap(roots, newId.major, newId.minor + minor - oldId.minor, fields);
	}
}

/**
 * Visits all nodes in `roots` until none are left.
 * This function tolerates entries being added to and removed from `roots` as part of visits.
 * @param visitor - The visitor to visit the roots with.
 * @param roots - The initial set of roots to visit.
 * Individual entries are removed prior to being visited.
 * @param config - The configuration to use for visits.
 */
function fixedPointVisitOfRoots(
	visitor: DeltaVisitor,
	roots: RootChanges,
	config: PassConfig,
): void {
	while (roots.size > 0) {
		for (const [major, changes] of roots) {
			for (const [minor, modifications] of changes) {
				deleteFromNestedMap(roots, major, minor);
				const id = { major, minor };
				config.currentRoot = id;
				let { root, index } = config.detachedFieldIndex.getLocation(id);
				if (
					deltaFieldMapHasChanges(modifications) &&
					config.detachedFieldIndex.getFieldLength(root) > 1
				) {
					// Nested edits can consume siblings, even indirectly through other pending roots.
					// Move the edited root before descending so its active field cannot be a sibling source.
					const source = config.detachedFieldIndex.toFieldKey(root);
					const range = { start: index, end: index + 1 };
					config.detachedFieldIndex.deleteRange(root, range);
					// Every pending root was created, modified, or renamed at latestRevision.
					root = config.detachedFieldIndex.createRange(id, config.latestRevision);
					visitor.enterField(source);
					visitor.detach(range, config.detachedFieldIndex.toFieldKey(root), id, false);
					visitor.exitField(source);
					index = 0;
				}
				const field = config.detachedFieldIndex.toFieldKey(root);
				visitor.enterField(field);
				// Note: each visit may lead to `roots` being populated with new entries or having some entries removed.
				visitNode(index, modifications, visitor, config);
				visitor.exitField(field);
				config.currentRoot = undefined;
			}
		}
	}
}

/**
 * Transfers roots from one detached field to another.
 * This occurs in the following circumstances:
 * - A changeset moves then removes a node
 * - A changeset restores then moves a node
 * - A changeset restores then removes a node
 * TODO#5481: update the DetachedFieldIndex instead of moving the nodes around.
 *
 * @param rootTransfers - The transfers to perform.
 * @param mapToUpdate - A map to update based on the transfers being performed.
 * @param detachedFieldIndex - The index to update based on the transfers being performed.
 * @param visitor - The visitor to inform of the transfers being performed.
 * @param config - The revision and detached-field creation policy for these transfers.
 */
function transferRoots(
	rootTransfers: readonly Delta.DetachedNodeRename[],
	mapToUpdate: RootChanges,
	detachedFieldIndex: DetachedFieldIndex,
	visitor: DeltaVisitor,
	refreshers: NestedMap<Major, Minor, ITreeCursorSynchronous>,
	config: PassConfig,
): void {
	const revision = config.latestRevision;
	let nextBatch = rootTransfers.filter(({ oldId, newId, count }) => {
		// It's possible for a detached node to be revived transiently such that it ends up back in the same detached field.
		// Making such a transfer wouldn't just be inefficient, it would lead us to mistakenly think we have moved all content
		// out of the source detached field, and would lead us to delete the tree index entry for that source detached field.
		// This would effectively result in the tree index missing an entry for the detached field.
		// This check prevents that from happening.
		return count > 0 && !areDetachedNodeIdsEqual(oldId, newId);
	});
	while (nextBatch.length > 0) {
		const delayed: Delta.DetachedNodeRename[] = [];
		let madeProgress = false;
		for (const rename of nextBatch) {
			for (let offset = 0; offset < rename.count; ) {
				const oldId = offsetDetachId(rename.oldId, offset);
				const newId = offsetDetachId(rename.newId, offset);
				const remaining = rename.count - offset;
				let source = detachedFieldIndex.getFirst(oldId, remaining);
				if (source.value === undefined) {
					const tree = tryGetFromNestedMap(refreshers, oldId.major, oldId.minor);
					if (tree !== undefined) {
						buildTrees(oldId, [tree], detachedFieldIndex, revision, visitor);
						source = detachedFieldIndex.getFirst(oldId, remaining);
					}
				}
				const destination = detachedFieldIndex.getFirst(newId, remaining);
				let count = Math.min(source.length, destination.length);
				if (source.value === undefined) {
					// The source field is not populated.
					// This can happen when another rename needs to be performed first.
					// A singleton cannot be shortened by a later refresher.
					if (count > 1) {
						for (const minor of refreshers.get(oldId.major)?.keys() ?? []) {
							if (minor > oldId.minor) {
								count = Math.min(count, minor - oldId.minor);
							}
						}
					}
					delayed.push({ oldId, newId, count });
				} else if (destination.value === undefined) {
					count = config.allowGroupedDetaches ? count : 1;
					const { root, index } = source.value;
					const newRoot = detachedFieldIndex.createRange(newId, revision, count);
					const range = { start: index, end: index + count };
					const oldField = detachedFieldIndex.toFieldKey(root);
					visitor.enterField(oldField);
					visitor.detach(range, detachedFieldIndex.toFieldKey(newRoot), newId, false);
					visitor.exitField(oldField);
					detachedFieldIndex.deleteRange(root, range);
					renameRootChanges(mapToUpdate, oldId, newId, count);
					madeProgress = true;
				} else {
					// The destination field is already occupied.
					// This can happen when another rename needs to be performed first.
					// A rename can also overlap itself: renaming minor IDs [10, 11, 12] to [11, 12, 13]
					// has to free 12 before reusing it. If this becomes common, a fast path could transfer
					// all three nodes together when they are consecutive in one field and 13 is free.
					delayed.push({ oldId, newId, count });
				}
				offset += count;
			}
		}
		assert(madeProgress, 0x7cf /* transferRoots should make progress */);
		nextBatch = delayed;
	}
}

/**
 * Visitor for changes in a delta.
 * Must be freed after use.
 */
export interface DeltaVisitor {
	/**
	 * Frees/releases the visitor.
	 *
	 * Must be called once the visitor finished traversing the delta for a couple of reasons:
	 *
	 * 1. Some visitors, such as those from forests, are put into a special mode while they have a visitor, forbidding some actions (like making more visitors).
	 *
	 * 2. Some visitors, such as those from an anchorSet, defer some events for batching purposes until the visitor is freed.
	 */
	free(): void;
	/**
	 * Creates nodes for the given content in a new detached field.
	 * @param content - The content to create.
	 * @param destination - The key for a new detached field.
	 * A field with this key must not already exist.
	 */
	create(content: readonly ITreeCursorSynchronous[], destination: FieldKey): void;
	/**
	 * Recursively destroys a range of nodes in a detached field.
	 * Removes the field if it becomes empty.
	 * @param detachedField - The key for the detached field containing the nodes to destroy.
	 * Must not contain any node currently entered by the visitor, even outside `range`.
	 * Exit all nodes in this field before destroying its roots; being directly in the field is allowed.
	 * @param range - The half-open range of node indices to destroy, within the detached field.
	 */
	destroy(detachedField: FieldKey, range: Range): void;
	/**
	 * Transfers a range of nodes from a detached field to the current field.
	 * Remaining source nodes keep their order and shift to fill the gap.
	 * Removes the source field if it becomes empty.
	 * @param source - The detached field to transfer the nodes from.
	 * Must differ from the current field.
	 * Must not contain any node currently entered by the visitor, even outside `sourceRange`.
	 * Exit all nodes in this field before consuming its roots.
	 * @param sourceRange - The half-open range of node indices to transfer, within the source field.
	 * @param destination - The index at which to attach the nodes.
	 */
	attach(source: FieldKey, sourceRange: Range, destination: PlaceIndex): void;
	/**
	 * Replaces a range in the current field with a range of nodes from a detached field.
	 * Transfers the replaced nodes to a new detached field.
	 * @param source - The detached field containing the incoming nodes.
	 * Must not contain any node currently entered by the visitor, even outside `sourceRange`.
	 * Exit all nodes in this field before consuming its roots.
	 * @param sourceRange - The half-open range of incoming node indices in `source`.
	 * Its length must equal the length of `range`.
	 * @param range - The range of existing nodes to replace.
	 * @param destination - A new detached field for the outgoing nodes.
	 * @param id - The ID assigned to the first outgoing node.
	 * Remaining outgoing nodes receive consecutive IDs.
	 * @remarks
	 * The source, destination, and current field must be distinct.
	 * This operation has the final effect of detaching `range` to `destination`,
	 * then attaching `sourceRange` from `source` at `range.start`, without an intervening visitor callback.
	 * Remaining source nodes keep their order and shift to fill the gap.
	 * Removes the source field if it becomes empty.
	 */
	replace(
		source: FieldKey,
		sourceRange: Range,
		range: Range,
		destination: FieldKey,
		id: Delta.DetachedNodeId,
	): void;
	/**
	 * Transfers a range of nodes from the current field to a new detached field.
	 * @param source - The bounds of the range of nodes to detach.
	 * @param destination - The key for a new detached field.
	 * A field with this key must not already exist.
	 * @param id - The ID assigned to the first detached node as a result of the detach. The other nodes in the detached range are assigned subsequent IDs.
	 * @param isReplaced - Whether the detached content will be replaced by a later attach.
	 * This is not guaranteed to be true in all cases where it could be true,
	 * but it is guaranteed to be true in all cases where a later attach is needed to keep the data compliant with the schema.
	 */
	detach(
		source: Range,
		destination: FieldKey,
		id: Delta.DetachedNodeId,
		isReplaced: boolean,
	): void;

	/**
	 * Tells the visitor that it should update its "current location" to be the Node at the specified index
	 * within the Field that is the current "current location".
	 * Future calls to methods of {@link DeltaVisitor} will assume that's the location where their effects are happening.
	 * @param index - The index (within the Field) of the node that should become the new "current location".
	 *
	 * @remarks This should only be called when the "current location" is a Field.
	 */
	enterNode(index: NodeIndex): void;

	/**
	 * Tells the visitor that it should update its "current location" to be the Field which contains the Node
	 * that is the current "current location".
	 * Future calls to methods of {@link DeltaVisitor} will assume that's the location where their effects are happening.
	 * @param index - The index (within its Field) of the node that is being exited.
	 *
	 * @remarks This should only be called when the "current location" is a Node.
	 */
	exitNode(index: NodeIndex): void;

	/**
	 * Tells the visitor that it should update its "current location" to be the Field with the specified key,
	 * within the Node that is the current "current location".
	 * Future calls to methods of {@link DeltaVisitor} will assume that's the location where their effects are happening.
	 * @param key - The key of the field that should become the new "current location".
	 *
	 * @remarks This should only be called when the "current location" is a Node.
	 */
	enterField(key: FieldKey): void;

	/**
	 * Tells the visitor that it should update its "current location" to be the Node which contains the Field
	 * that is the current "current location".
	 * Future calls to methods of {@link DeltaVisitor} will assume that's the location where their effects are happening.
	 * @param key - The key of the field that is being exited.
	 *
	 * @remarks This should only be called when the "current location" is a Field.
	 */
	exitField(key: FieldKey): void;

	/**
	 * Optional hook for obtaining the complete ordered change description for a field, suitable
	 * for producing positional deltas for external representations (e.g. a text editor or virtual
	 * list) without needing to diff the old and new states.
	 * @remarks
	 * Called once per field per delta, during the first (detach) pass only, after `enterField` but
	 * before any `attach`, `detach`, `replace`, or `enterNode` calls for the field. Firing only during the
	 * detach pass ensures marks are always relative to the original array positions rather than an
	 * intermediate partially-transformed state.
	 */
	fieldMarks?(marks: readonly Delta.Mark[]): void;
}

interface PassConfig {
	readonly func: Pass;
	readonly allowGroupedDetaches: boolean;

	/**
	 * The detached node ID of the root whose subtree is being visited, if any.
	 *
	 * @remarks
	 * Remains unchanged while visiting descendants, including newly attached nodes.
	 * Used to detect attachments that would place this root beneath itself and close a cycle.
	 * This identifies a node, not a forest field: sharing a field does not itself imply a cycle.
	 * This field is undefined when the pass is not currently in the subtree of a detached root.
	 */
	currentRoot: Delta.DetachedNodeId | undefined;

	/**
	 * The latest revision tag associated with the given delta. This is used to keep track
	 * of when repair data should be garbage collected.
	 */
	readonly latestRevision: RevisionTag | undefined;

	readonly detachedFieldIndex: DetachedFieldIndex;
	/**
	 * A mapping between forest root id and trees that represent refresher data. Each entry is only
	 * created in the forest once needed.
	 */
	readonly refreshers: NestedMap<Major, Minor, ITreeCursorSynchronous>;
	/**
	 * Nested changes on roots that need to be visited as part of the detach pass.
	 * Each entry is removed when its associated changes are visited.
	 */
	readonly detachPassRoots: RootChanges;
	/**
	 * Nested changes on roots that need to be visited as part of the attach pass.
	 * Each entry is removed when its associated changes are visited.
	 * Some of these roots will attached during the attach pass, in which case the nested changes are visited after
	 * the node is attached.
	 * Some of these nodes will never be attached, in which case we visit them in their detached fields at the end of
	 * the attach pass. Note that such a visit might lead to more nodes being attached, including nodes were visited as
	 * roots.
	 */
	readonly attachPassRoots: RootChanges;
	/**
	 * Represents transfers of roots from one detached field to another.
	 */
	readonly rootTransfers: Delta.DetachedNodeRename[];
	/**
	 * Represents roots that need to be destroyed.
	 * Collected as part of the detach pass.
	 * Carried out at the end of the attach pass.
	 */
	readonly rootDestructions: Delta.DetachedNodeDestruction[];
	/**
	 * Roots whose cycle-closing attachment was omitted.
	 * Their index entries have already been consumed, but their fields must survive until traversal exits.
	 */
	readonly cyclicRoots: ForestRootId[];
	/**
	 * Marks applied as replacements during the detach pass.
	 * Their incoming nodes remain in the field and must not be attached again in the attach pass.
	 */
	readonly replacedMarks: Set<Delta.Mark>;
	/**
	 * Fields with completed replacements and no remaining attach-pass work.
	 */
	readonly replacedFields: Set<Delta.FieldChanges>;
	/**
	 * Nested changes of nodes with nothing left to attach in their fields or below them after the detach pass.
	 * Populated by the detach pass. The attach pass does not visit these nodes.
	 */
	readonly withoutAttaches: Set<Delta.FieldMap>;
}

/**
 * Visits the changes to a field.
 * @returns For the detach pass, whether the attach pass has anything to attach in the field or below its nodes.
 * The attach pass returns false.
 */
type Pass = (delta: Delta.FieldChanges, visitor: DeltaVisitor, config: PassConfig) => boolean;

/**
 * @returns For the detach pass, whether the attach pass has anything to attach in the fields or below their nodes.
 */
function visitFieldMarks(
	fields: Delta.FieldMap | undefined,
	visitor: DeltaVisitor,
	config: PassConfig,
): boolean {
	let needsAttachPass = false;
	if (fields !== undefined) {
		for (const [key, field] of fields) {
			if (config.func === attachPass && config.replacedFields.has(field)) {
				continue;
			}
			visitor.enterField(key);
			if (config.func(field, visitor, config)) {
				needsAttachPass = true;
			}
			visitor.exitField(key);
		}
	}
	return needsAttachPass;
}

function visitNode(
	index: number,
	fields: Delta.FieldMap | undefined,
	visitor: DeltaVisitor,
	config: PassConfig,
): void {
	if (fields !== undefined) {
		if (config.func === attachPass && config.withoutAttaches.has(fields)) {
			return;
		}
		visitor.enterNode(index);
		const needsAttachPass = visitFieldMarks(fields, visitor, config);
		visitor.exitNode(index);
		if (config.func === detachPass && !needsAttachPass) {
			config.withoutAttaches.add(fields);
		}
	}
}

/**
 * Performs the following:
 * - Collects all roots that may need an attach pass
 * - Executes detaches (bottom-up)
 */
function detachPass(
	fieldChanges: Delta.FieldChanges,
	visitor: DeltaVisitor,
	config: PassConfig,
): boolean {
	visitor.fieldMarks?.(fieldChanges.marks);
	let index = 0;
	let hasReplacements = false;
	let needsAttachPass = false;
	for (const mark of fieldChanges.marks) {
		if (tryReplace(mark, index, visitor, config)) {
			config.replacedMarks.add(mark);
			hasReplacements = true;
			index += mark.count;
			continue;
		}
		needsAttachPass ||= mark.attach !== undefined;
		if (mark.fields !== undefined) {
			assert(
				mark.attach === undefined || mark.detach !== undefined,
				0x7d0 /* Invalid nested changes on an additive mark */,
			);
			visitNode(index, mark.fields, visitor, config);
			// Nested changes of a detached node are visited in the attach pass through `attachPassRoots`, not through this field.
			needsAttachPass ||=
				mark.detach === undefined && !config.withoutAttaches.has(mark.fields);
		}
		if (mark.detach !== undefined) {
			for (let offset = 0; offset < mark.count; ) {
				const count = config.allowGroupedDetaches ? mark.count - offset : 1;
				const id = offsetDetachId(mark.detach, offset);
				const root = config.detachedFieldIndex.createRange(id, config.latestRevision, count);
				if (mark.fields !== undefined) {
					setInNestedMap(config.attachPassRoots, id.major, id.minor, mark.fields);
				}
				const field = config.detachedFieldIndex.toFieldKey(root);
				visitor.detach(
					{ start: index, end: index + count },
					field,
					id,
					mark.attach !== undefined,
				);
				offset += count;
			}
		}
		if (mark.detach === undefined && mark.attach === undefined) {
			index += mark.count;
		}
	}
	if (hasReplacements && !needsAttachPass) {
		config.replacedFields.add(fieldChanges);
	}
	return needsAttachPass;
}

/**
 * Attaching the currently visited detached root beneath itself would close a cycle.
 * {@link fixedPointVisitOfRoots} isolates that root before visiting nested edits,
 * so a source span containing it has just one node.
 */
function wouldCreateAttachCycle(
	firstSourceId: Delta.DetachedNodeId,
	currentRoot: Delta.DetachedNodeId | undefined,
): boolean {
	return currentRoot !== undefined && areDetachedNodeIdsEqual(firstSourceId, currentRoot);
}

/**
 * Checks the entire incoming range before any part of the replacement is applied.
 */
function areReplacementSourcesReady(
	firstId: Delta.DetachedNodeId,
	count: number,
	config: PassConfig,
): boolean {
	for (let offset = 0; offset < count; ) {
		const id = offsetDetachId(firstId, offset);
		const source = config.detachedFieldIndex.getFirst(id, count - offset);
		if (source.value === undefined || wouldCreateAttachCycle(id, config.currentRoot)) {
			return false;
		}
		if (
			firstRootChangeOffset(config.detachPassRoots, id, source.length) < source.length ||
			firstRootChangeOffset(config.attachPassRoots, id, source.length) < source.length
		) {
			return false;
		}
		offset += source.length;
	}
	return true;
}

/**
 * Applies a replacement when its roots are ready and neither side needs further nested edits.
 * Returns false without changing the visitor or detached-field index when separate passes are needed.
 */
function tryReplace(
	mark: Delta.Mark,
	index: number,
	visitor: DeltaVisitor,
	config: PassConfig,
): boolean {
	if (
		mark.detach === undefined ||
		mark.attach === undefined ||
		mark.fields !== undefined ||
		config.rootTransfers.length > 0
	) {
		return false;
	}
	if (!areReplacementSourcesReady(mark.attach, mark.count, config)) {
		return false;
	}
	for (let offset = 0; offset < mark.count; ) {
		const attachId = offsetDetachId(mark.attach, offset);
		const detachId = offsetDetachId(mark.detach, offset);
		const source = config.detachedFieldIndex.getFirst(attachId, mark.count - offset);
		assert(source.value !== undefined, 0xea3 /* Replacement source must remain available */);
		const count = config.allowGroupedDetaches ? source.length : 1;
		const { root, index: sourceIndex } = source.value;
		const sourceRange = { start: sourceIndex, end: sourceIndex + count };
		const destination = config.detachedFieldIndex.createRange(
			detachId,
			config.latestRevision,
			count,
		);
		visitor.replace(
			config.detachedFieldIndex.toFieldKey(root),
			sourceRange,
			{ start: index + offset, end: index + offset + count },
			config.detachedFieldIndex.toFieldKey(destination),
			detachId,
		);
		config.detachedFieldIndex.deleteRange(root, sourceRange);
		offset += count;
	}
	return true;
}

function buildTrees(
	id: Delta.DetachedNodeId,
	trees: readonly ITreeCursorSynchronous[],
	detachedFieldIndex: DetachedFieldIndex,
	latestRevision: RevisionTag | undefined,
	visitor: DeltaVisitor,
): void {
	for (const [i, tree] of trees.entries()) {
		const offsettedId = offsetDetachId(id, i);
		assert(
			detachedFieldIndex.tryGetLocation(offsettedId) === undefined,
			0x929 /* Unable to build tree that already exists */,
		);
		const root = detachedFieldIndex.createRange(offsettedId, latestRevision);
		const field = detachedFieldIndex.toFieldKey(root);
		visitor.create([tree], field);
	}
}

function processBuilds(
	builds: readonly Delta.DetachedNodeBuild[] | undefined,
	config: PassConfig,
	visitor: DeltaVisitor,
): void {
	if (builds !== undefined) {
		for (const { id, trees } of builds) {
			buildTrees(
				id,
				nodeCursorsFromChunk(trees),
				config.detachedFieldIndex,
				config.latestRevision,
				visitor,
			);
		}
	}
}

function processGlobal(
	global: readonly Delta.DetachedNodeChanges[] | undefined,
	config: PassConfig,
	visitor: DeltaVisitor,
): void {
	if (global !== undefined) {
		for (const { id, fields } of global) {
			if (config.detachedFieldIndex.tryGetLocation(id) === undefined) {
				const tree = tryGetFromNestedMap(config.refreshers, id.major, id.minor);
				assert(tree !== undefined, 0x928 /* refresher data not found */);
				buildTrees(id, [tree], config.detachedFieldIndex, config.latestRevision, visitor);
			}
			// the revision is updated for any refresher data included in the delta that is used
			config.detachedFieldIndex.updateLatestRevision(id, config.latestRevision);
			setInNestedMap(config.detachPassRoots, id.major, id.minor, fields);
			setInNestedMap(config.attachPassRoots, id.major, id.minor, fields);
		}
	}
}

function processRename(
	rename: readonly Delta.DetachedNodeRename[] | undefined,
	config: PassConfig,
): void {
	if (rename !== undefined) {
		config.rootTransfers.push(...rename);
	}
}

function collectDestroys(
	destroys: readonly Delta.DetachedNodeDestruction[] | undefined,
	config: PassConfig,
): void {
	if (destroys !== undefined) {
		config.rootDestructions.push(...destroys);
	}
}

/**
 * Preforms the following:
 * - Executes attaches (top-down) applying nested changes on the attached nodes
 */
function attachPass(
	fieldChanges: Delta.FieldChanges,
	visitor: DeltaVisitor,
	config: PassConfig,
): boolean {
	let index = 0;
	for (const mark of fieldChanges.marks) {
		if (config.replacedMarks.has(mark)) {
			index += mark.count;
			continue;
		}
		let omittedAttaches = 0;
		if (mark.attach !== undefined) {
			for (let offset = 0; offset < mark.count; ) {
				const offsetAttachId = offsetDetachId(mark.attach, offset);
				let source = config.detachedFieldIndex.getFirst(offsetAttachId, mark.count - offset);
				if (source.value === undefined) {
					const tree = tryGetFromNestedMap(
						config.refreshers,
						offsetAttachId.major,
						offsetAttachId.minor,
					);
					assert(tree !== undefined, 0x92a /* refresher data not found */);
					buildTrees(
						offsetAttachId,
						[tree],
						config.detachedFieldIndex,
						config.latestRevision,
						visitor,
					);
					source = config.detachedFieldIndex.getFirst(offsetAttachId, mark.count - offset);
				}
				assert(source.value !== undefined, 0xea4 /* Attached detached nodes must exist */);
				const { root, index: sourceIndex } = source.value;
				const pendingOffset = firstRootChangeOffset(
					config.attachPassRoots,
					offsetAttachId,
					source.length,
				);
				const count = pendingOffset === 0 ? 1 : pendingOffset;
				const sourceField = config.detachedFieldIndex.toFieldKey(root);
				const offsetIndex = index + offset - omittedAttaches;
				const range = { start: sourceIndex, end: sourceIndex + count };
				if (wouldCreateAttachCycle(offsetAttachId, config.currentRoot)) {
					assert(
						count === 1 &&
							sourceIndex === 0 &&
							config.detachedFieldIndex.getFieldLength(root) === 1,
						0xea5 /* Cycle-closing attachments must consume an isolated root */,
					);
					config.cyclicRoots.push(root);
					omittedAttaches += count;
				} else {
					visitor.attach(sourceField, range, offsetIndex);
				}
				config.detachedFieldIndex.deleteRange(root, range);
				const fields = takeRootChanges(config.attachPassRoots, offsetAttachId);
				if (fields !== undefined) {
					visitNode(offsetIndex, fields, visitor, config);
				}
				offset += count;
			}
		}
		if (mark.detach === undefined && mark.fields !== undefined) {
			visitNode(index, mark.fields, visitor, config);
		}
		if (mark.detach === undefined || mark.attach !== undefined) {
			index += mark.count - omittedAttaches;
		}
	}
	return false;
}

/**
 * Converts a chunk of trees into an array of cursors.
 *
 * TODO: Update the visitDelta logic and downstream APIs to avoid splitting up sequences into individual nodes.
 */
function nodeCursorsFromChunk(trees: TreeChunk): ITreeCursorSynchronous[] {
	return mapCursorField(trees.cursor(), (c) => c.fork());
}
