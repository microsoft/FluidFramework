/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail, unreachableCase } from "@fluidframework/core-utils/internal";
import type { BTree } from "@tylerbu/sorted-btree-es6";
import {
	areEqualChangeAtomIds,
	makeChangeAtomId,
	newChangeAtomIdTransform,
	offsetChangeAtomId,
	revisionMetadataSourceFromInfo,
	strictRebaseValidation,
	type ChangeAtomId,
	type ChangeAtomIdRangeMap,
	type FieldKindIdentifier,
	type RevisionInfo,
	type RevisionMetadataSource,
	type TaggedChange,
} from "../../core/index.js";
import {
	RangeMap,
	balancedReduce,
	brand,
	idAllocatorFromState,
	mergeTupleBTrees,
	type IdAllocationState,
	type IdAllocator,
	type Mutable,
	type RangeQueryResult,
} from "../../util/index.js";
import {
	getFromChangeAtomIdMap,
	newChangeAtomIdBTree,
	rangeQueryChangeAtomIdMap,
	setInChangeAtomIdMap,
	type ChangeAtomIdBTree,
} from "../changeAtomIdBTree.js";
import {
	chunkFieldRange,
	defaultChunkPolicy,
	type TreeChunk,
} from "../chunked-forest/index.js";
import { NodeMoveType, type ComposeNodeManager } from "./crossFieldQueries.js";
import type { FlexFieldKind } from "./fieldKind.js";
import {
	newCrossFieldRangeTable,
	type CrossFieldKey,
	type CrossFieldKeyTable,
	type CrossFieldRangeTable,
	type FieldChange,
	type FieldChangeMap,
	type FieldChangeset,
	type FieldId,
	type ModularChangeset,
	type NodeChangeset,
	type NodeId,
	type NodeLocation,
	type RebaseVersion,
	type RootNodeTable,
} from "./modularChangeTypes.js";
import {
	RenameCollisionPolicy,
	RenameCollisionType,
	assignRootChange,
	cloneNodeChangeset,
	cloneRootTable,
	fieldChangeFromId,
	fieldIdFromFieldIdKey,
	fieldIdKeyFromFieldId,
	firstAttachIdFromDetachId,
	firstDetachIdFromAttachId,
	getChangeHandler,
	getDetachFieldForAttach,
	getEffectiveChange,
	getFirstAttachField,
	getFirstDetachField,
	getFirstFieldForAttach,
	getNodeParent,
	getRevInfoFromTaggedChanges,
	hasChunkForIdRange,
	insertRootRename,
	isChangesetValid,
	makeModularChangeset,
	newFieldIdKeyBTree,
	nodeChangeFromId,
	normalizeFieldChanges,
	normalizeNodeId,
	removeUnnecessaryDetachLocations,
	type FieldIdKey,
} from "./modularChangeUtils.js";

export function composeModularChange(
	changes: TaggedChange<ModularChangeset>[],
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): ModularChangeset {
	const { maxId } = getRevInfoFromTaggedChanges(changes);
	const idState: IdAllocationState = { maxId };

	const pairwiseDelegate = (
		left: ModularChangeset,
		right: ModularChangeset,
	): ModularChangeset => {
		return composePair(left, right, idState, fieldKinds);
	};

	const innerChanges = changes.map((change) => change.change);
	return balancedReduce(innerChanges, pairwiseDelegate, makeModularChangeset);
}

function composePair(
	change1: ModularChangeset,
	change2: ModularChangeset,
	idState: IdAllocationState,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): ModularChangeset {
	strictRebaseValidation("Malformed composePair input1", () =>
		isChangesetValid(change1, fieldKinds),
	);
	strictRebaseValidation("Malformed composePair input2", () =>
		isChangesetValid(change2, fieldKinds),
	);

	const revInfos = composeRevInfos(change1.revisions, change2.revisions);
	const { fieldChanges, nodeChanges, nodeToParent, nodeAliases, crossFieldKeys, rootNodes } =
		composeAllEdits(change1, change2, revInfos, idState, fieldKinds);

	const { allBuilds, allDestroys, allRefreshers } = composeBuildsDestroysAndRefreshers(
		change1,
		change2,
	);

	// The composed changeset has a "no change" constraint if either change has one
	const noChangeConstraint = change1.noChangeConstraint ?? change2.noChangeConstraint;
	const noChangeConstraintOnRevert =
		change1.noChangeConstraintOnRevert ?? change2.noChangeConstraintOnRevert;

	const composed = makeModularChangeset({
		rebaseVersion: Math.max(change1.rebaseVersion, change2.rebaseVersion) as RebaseVersion,
		fieldChanges,
		nodeChanges,
		nodeToParent,
		nodeAliases,
		crossFieldKeys,
		maxId: idState.maxId,
		revisions: revInfos,
		rootNodes,
		builds: allBuilds,
		destroys: allDestroys,
		refreshers: allRefreshers,
		noChangeConstraint,
		noChangeConstraintOnRevert,
	});

	removeUnnecessaryDetachLocations(composed.rootNodes, composed.rebaseVersion);
	strictRebaseValidation("Malformed composePair output", () =>
		isChangesetValid(composed, fieldKinds),
	);
	return composed;
}

function composeAllEdits(
	potentiallyConflictedChange1: ModularChangeset,
	potentiallyConflictedChange2: ModularChangeset,
	revInfos: readonly RevisionInfo[],
	idState: IdAllocationState,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): ModularChangesetContent {
	// Our current cell ordering scheme in sequences depends on being able to rebase over a change with conflicts.
	// This means that compose must preserve declarations (e.g., new cells) made by conflicted changes (so that we can rebase over the composition).
	// TODO: remove once AB#46104 is completed
	const change1 = getEffectiveChange(potentiallyConflictedChange1, fieldKinds);
	const change2 = getEffectiveChange(potentiallyConflictedChange2, fieldKinds);

	const genId: IdAllocator = idAllocatorFromState(idState);
	const revisionMetadata: RevisionMetadataSource = revisionMetadataSourceFromInfo(revInfos);

	// We merge nodeChanges, nodeToParent, and nodeAliases from the two changesets.
	// The merged tables will have correct entries for all nodes which are only referenced in one of the input changesets.
	// During composeFieldMaps and composeInvalidatedElements we will find all nodes referenced in both input changesets
	// and adjust these tables as necessary.
	// Note that when merging these tables we may encounter key collisions and will arbitrarily drop values in that case.
	// A collision for a node ID means that that node is referenced in both changesets
	// (since we assume that if two changesets use the same node ID they are referring to the same node),
	// therefore all collisions will be addressed when processing the intersection of the changesets.
	const composedNodeChanges: ChangeAtomIdBTree<NodeChangeset> = brand(
		mergeTupleBTrees(change1.nodeChanges, change2.nodeChanges),
	);

	const composedNodeToParent: ChangeAtomIdBTree<NodeLocation> = brand(
		mergeTupleBTrees(change1.nodeToParent, change2.nodeToParent),
	);

	const crossFieldTable = newComposeTable(change1, change2);

	addPendingCompositionsForRoots(change1, change2, crossFieldTable);

	const composedFields = composeFieldMaps(
		change1.fieldChanges,
		change2.fieldChanges,
		undefined,
		genId,
		crossFieldTable,
		revisionMetadata,
		fieldKinds,
	);

	composeInvalidatedElements(
		crossFieldTable,
		composedFields,
		composedNodeChanges,
		composedNodeToParent,
		genId,
		revisionMetadata,
		fieldKinds,
	);

	const composedRoots = composeRootTables(
		change1,
		change2,
		crossFieldTable.attachDetachRenames,
		crossFieldTable.baseAttachIdToNewNodeId,
		crossFieldTable.newToBaseNodeId,
		composedNodeToParent,
	);

	const composedNodeAliases = composeNodeAliases(
		change1.nodeAliases,
		change2.nodeAliases,
		crossFieldTable.newToBaseNodeId,
	);

	// A nested transaction can constrain a node inserted earlier in the same transaction.
	// The node is detached in the composed input (including on redo), so constrain its
	// insertion parent instead. A concurrent removal of that parent must still block the edit.
	for (const newId of crossFieldTable.baseAttachIdToNewNodeId.values()) {
		const id = normalizeNodeId(newId, composedNodeAliases);
		const node = getFromChangeAtomIdMap(composedNodeChanges, id);
		if (
			node?.nodeExistsConstraint === undefined ||
			getFromChangeAtomIdMap(composedNodeToParent, id)?.root === undefined
		) {
			continue;
		}

		const { nodeExistsConstraint, ...rest } = node;
		setInChangeAtomIdMap(composedNodeChanges, id, rest);
		const parent = getNodeParent(change2, newId).field?.nodeId;
		if (parent !== undefined) {
			const parentId = normalizeNodeId(parent, composedNodeAliases);
			setInChangeAtomIdMap(composedNodeChanges, parentId, {
				...getFromChangeAtomIdMap(composedNodeChanges, parentId),
				nodeExistsConstraint,
			});
		}
	}

	return {
		fieldChanges: composedFields,
		nodeChanges: composedNodeChanges,
		nodeToParent: composedNodeToParent,
		nodeAliases: composedNodeAliases,
		crossFieldKeys: composeCrossFieldKeyTables(
			change1.crossFieldKeys,
			change2.crossFieldKeys,
			crossFieldTable.removedCrossFieldKeys,
			crossFieldTable.addedCrossFieldKeys,
		),
		rootNodes: composedRoots,
	};
}

function composeInvalidatedField(
	fieldChange: FieldChange,
	crossFieldTable: ComposeTable,
	genId: IdAllocator,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const context = crossFieldTable.fieldToContext.get(fieldChange);
	assert(context !== undefined, 0x8cc /* Should have context for every invalidated field */);
	const { change1: fieldChange1, change2: fieldChange2, composedChange } = context;

	crossFieldTable.pendingCompositions.affectedBaseFields.delete(
		fieldIdKeyFromFieldId(context.fieldId),
	);

	const rebaser = getChangeHandler(fieldKinds, composedChange.fieldKind).rebaser;
	const composeNodes = (child1: NodeId | undefined, child2: NodeId | undefined): NodeId => {
		if (child1 !== undefined && child2 !== undefined) {
			addNodesToCompose(crossFieldTable, child1, child2);
		}

		return child1 ?? child2 ?? fail(0xb22 /* Should not compose two undefined nodes */);
	};

	const amendedChange = rebaser.compose(
		fieldChange1,
		fieldChange2,
		composeNodes,
		genId,
		new ComposeNodeManagerI(crossFieldTable, context.fieldId, false),
		revisionMetadata,
	);
	composedChange.change = brand(amendedChange);
}

/**
 * Updates everything in the composed output which may no longer be valid.
 * This could be due to
 * - discovering that two node changesets refer to the same node (`nodeIdsToCompose`)
 * - a previously composed field being invalidated by a cross field effect (`invalidatedFields`)
 * - a field which was copied directly from an input changeset being invalidated by a cross field effect
 * (`affectedBaseFields`)
 *
 * Updating an element may invalidate further elements. This function runs until there is no more invalidation.
 */
function composeInvalidatedElements(
	table: ComposeTable,
	composedFields: FieldChangeMap,
	composedNodes: ChangeAtomIdBTree<NodeChangeset>,
	composedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
	genId: IdAllocator,
	metadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const pending = table.pendingCompositions;
	while (pending.nodeIdsToCompose.length > 0 || pending.affectedBaseFields.length > 0) {
		processPendingNodeCompositions(
			table,
			composedNodes,
			composedNodeToParent,
			genId,
			metadata,
			fieldKinds,
		);

		composeAffectedFields(
			table,
			table.baseChange,
			pending.affectedBaseFields,
			composedFields,
			composedNodes,
			genId,
			metadata,
			fieldKinds,
		);
	}
}

function processPendingNodeCompositions(
	table: ComposeTable,
	composedNodes: ChangeAtomIdBTree<NodeChangeset>,
	composedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
	genId: IdAllocator,
	metadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	// Note that the call to `composeNodesById` can add entries to `crossFieldTable.nodeIdPairs`.
	for (const [id1, id2] of table.pendingCompositions.nodeIdsToCompose) {
		composeNodesById(
			table.baseChange,
			table.newChange,
			composedNodes,
			composedNodeToParent,
			id1,
			id2,
			genId,
			table,
			metadata,
			fieldKinds,
		);
	}

	table.pendingCompositions.nodeIdsToCompose.length = 0;
}

/**
 * Ensures that each field in `affectedFields` has been updated in the composition output.
 * Any field which has already been composed is ignored.
 * All other fields are optimistically assumed to not have any changes in the other input changeset.
 *
 * @param change - The changeset which contains the affected fields.
 * This should be one of the two changesets being composed.
 * @param areBaseFields - Whether the affected fields are part of the base changeset.
 * If not, they are assumed to be part of the new changeset.
 * @param affectedFields - The set of fields to process.
 */
function composeAffectedFields(
	table: ComposeTable,
	change: ModularChangeset,
	affectedFields: BTree<FieldIdKey, true>,
	composedFields: FieldChangeMap,
	composedNodes: ChangeAtomIdBTree<NodeChangeset>,
	genId: IdAllocator,
	metadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const fieldsToProcess = affectedFields.clone();
	affectedFields.clear();

	for (const fieldIdKey of fieldsToProcess.keys()) {
		const fieldId = fieldIdFromFieldIdKey(fieldIdKey);
		const fieldChange = fieldChangeFromId(change, fieldId);

		if (table.fieldToContext.has(fieldChange) || table.newFieldToBaseField.has(fieldChange)) {
			composeInvalidatedField(fieldChange, table, genId, metadata, fieldKinds);
		} else {
			composeFieldWithNoNewChange(
				table,
				fieldChange,
				fieldId,
				composedFields,
				composedNodes,
				genId,
				metadata,
				fieldKinds,
			);
		}
	}
}

function composeFieldWithNoNewChange(
	table: ComposeTable,
	baseFieldChange: FieldChange,
	fieldId: FieldId,
	composedFields: FieldChangeMap,
	composedNodes: ChangeAtomIdBTree<NodeChangeset>,
	genId: IdAllocator,
	metadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const emptyChange = createEmptyFieldChange(baseFieldChange.fieldKind, fieldKinds);

	const composedField = composeFieldChanges(
		fieldId,
		baseFieldChange,
		emptyChange,
		genId,
		table,
		metadata,
		fieldKinds,
	);

	if (fieldId.nodeId === undefined) {
		composedFields.set(fieldId.field, composedField);
		return;
	}

	const nodeId = normalizeNodeId(
		getFromChangeAtomIdMap(table.newToBaseNodeId, fieldId.nodeId) ?? fieldId.nodeId,
		table.baseChange.nodeAliases,
	);

	// We clone the node changeset before mutating it, as it may be from one of the input changesets.
	const nodeChangeset: Mutable<NodeChangeset> = cloneNodeChangeset(
		nodeChangeFromId(composedNodes, table.baseChange.nodeAliases, nodeId),
	);
	setInChangeAtomIdMap(composedNodes, nodeId, nodeChangeset);

	nodeChangeset.fieldChanges ??= new Map();

	nodeChangeset.fieldChanges.set(fieldId.field, composedField);
}

function composeFieldMaps(
	change1: FieldChangeMap | undefined,
	change2: FieldChangeMap | undefined,
	parentId: NodeId | undefined,
	genId: IdAllocator,
	crossFieldTable: ComposeTable,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): FieldChangeMap {
	const composedFields: FieldChangeMap = new Map();
	if (change1 === undefined || change2 === undefined) {
		return change1 ?? change2 ?? composedFields;
	}

	for (const [field, fieldChange1] of change1) {
		const fieldId: FieldId = { nodeId: parentId, field };
		const fieldChange2 = change2.get(field);

		const cachedComposedFieldChange =
			crossFieldTable.fieldToContext.get(fieldChange1)?.composedChange;

		if (fieldChange2 === undefined && cachedComposedFieldChange !== undefined) {
			// This can happen if the field was previous processed in `composeFieldWithNoNewChange`.
			// If `change2` does not have a change for this field, then without this check we would
			// lose the composed field change and instead simply have `change1`'s change.
			composedFields.set(field, cachedComposedFieldChange);
			continue;
		}

		const composedField =
			fieldChange2 === undefined
				? fieldChange1
				: composeFieldChanges(
						fieldId,
						fieldChange1,
						fieldChange2,
						genId,
						crossFieldTable,
						revisionMetadata,
						fieldKinds,
					);

		composedFields.set(field, composedField);
	}

	for (const [field, fieldChange2] of change2) {
		if (!change1?.has(field)) {
			composedFields.set(field, fieldChange2);
		}
	}

	return composedFields;
}

/**
 * Returns the composition of the two input fields.
 *
 * Any nodes in this field which were modified by both changesets
 * will be added to `crossFieldTable.pendingCompositions.nodeIdsToCompose`.
 *
 * Any fields which had cross-field information sent to them as part of this field composition
 * will be added to `affectedBaseFields` in `crossFieldTable.pendingCompositions`.
 *
 * Any composed `FieldChange` which is invalidated by new cross-field information will be added to `crossFieldTable.invalidatedFields`.
 */
function composeFieldChanges(
	fieldId: FieldId,
	change1: FieldChange,
	change2: FieldChange,
	idAllocator: IdAllocator,
	crossFieldTable: ComposeTable,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): FieldChange {
	const {
		fieldKind,
		changeHandler,
		change1: change1Normalized,
		change2: change2Normalized,
	} = normalizeFieldChanges(change1, change2, fieldKinds);

	const manager = new ComposeNodeManagerI(crossFieldTable, fieldId);

	const composedChange = changeHandler.rebaser.compose(
		change1Normalized,
		change2Normalized,
		(child1, child2) => {
			if (child1 !== undefined && child2 !== undefined) {
				addNodesToCompose(crossFieldTable, child1, child2);
			}
			return child1 ?? child2 ?? fail(0xb23 /* Should not compose two undefined nodes */);
		},
		idAllocator,
		manager,
		revisionMetadata,
	);

	const composedField: FieldChange = {
		fieldKind,
		change: brand(composedChange),
	};

	crossFieldTable.fieldToContext.set(change1, {
		fieldId,
		change1: change1Normalized,
		change2: change2Normalized,
		composedChange: composedField,
	});

	crossFieldTable.newFieldToBaseField.set(change2, change1);
	return composedField;
}

function composeNodesById(
	change1: ModularChangeset,
	change2: ModularChangeset,
	composedNodes: ChangeAtomIdBTree<NodeChangeset>,
	composedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
	id1: NodeId,
	id2: NodeId,
	idAllocator: IdAllocator,
	crossFieldTable: ComposeTable,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const nodeChangeset1 = nodeChangeFromId(change1.nodeChanges, change1.nodeAliases, id1);
	const nodeChangeset2 = nodeChangeFromId(change2.nodeChanges, change2.nodeAliases, id2);
	const composedNodeChangeset = composeNodeChanges(
		id1,
		nodeChangeset1,
		nodeChangeset2,
		idAllocator,
		crossFieldTable,
		revisionMetadata,
		fieldKinds,
	);

	composedNodes.delete([id2.revision, id2.localId]);
	composedNodeToParent.delete([id2.revision, id2.localId]);
	setInChangeAtomIdMap(composedNodes, id1, composedNodeChangeset);

	const nodeLocation = getNodeParent(crossFieldTable.baseChange, id1);
	setInChangeAtomIdMap(composedNodeToParent, id1, nodeLocation);

	if (!areEqualChangeAtomIds(id1, id2)) {
		composedNodes.delete([id2.revision, id2.localId]);
		composedNodeToParent.delete([id2.revision, id2.localId]);
	}
}

function composeNodeChanges(
	nodeId: NodeId,
	change1: NodeChangeset,
	change2: NodeChangeset,
	genId: IdAllocator,
	crossFieldTable: ComposeTable,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): NodeChangeset {
	// composeAllEdits handles constraints on nodes attached by the first change.
	const nodeExistsConstraint = change1.nodeExistsConstraint ?? change2.nodeExistsConstraint;

	// WARNING: this composition logic assumes that we never make compositions of the following form:
	// change1: a node-exists-on-revert constraint on a node
	// change2: a changeset that impacts the existence of that node
	// This is currently enforced by the fact that constraints which apply to the revert are included last in the composition.
	// If that weren't the case, we would need to rebase the status of the constraint forward over the changes from change2.
	const nodeExistsConstraintOnRevert =
		change1.nodeExistsConstraintOnRevert ?? change2.nodeExistsConstraintOnRevert;

	const composedFieldChanges = composeFieldMaps(
		change1.fieldChanges,
		change2.fieldChanges,
		nodeId,
		genId,
		crossFieldTable,
		revisionMetadata,
		fieldKinds,
	);

	const composedNodeChange: Mutable<NodeChangeset> = {};

	if (composedFieldChanges.size > 0) {
		composedNodeChange.fieldChanges = composedFieldChanges;
	}

	if (nodeExistsConstraint !== undefined) {
		composedNodeChange.nodeExistsConstraint = nodeExistsConstraint;
	}

	if (nodeExistsConstraintOnRevert !== undefined) {
		composedNodeChange.nodeExistsConstraintOnRevert = nodeExistsConstraintOnRevert;
	}

	return composedNodeChange;
}

function createEmptyFieldChange(
	fieldKind: FieldKindIdentifier,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): FieldChange {
	const emptyChange = getChangeHandler(fieldKinds, fieldKind).createEmpty();
	return { fieldKind, change: brand(emptyChange) };
}

interface BuildsDestroysAndRefreshers {
	readonly allBuilds: ChangeAtomIdBTree<TreeChunk>;
	readonly allDestroys: ChangeAtomIdBTree<number>;
	readonly allRefreshers: ChangeAtomIdBTree<TreeChunk>;
}

function composeBuildsDestroysAndRefreshers(
	change1: ModularChangeset,
	change2: ModularChangeset,
): BuildsDestroysAndRefreshers {
	// Duplicate builds can happen in compositions of commits that needed to include detached tree refreshers (e.g., undos):
	// In that case, it's possible for the refreshers to contain different trees because the latter
	// refresher may already reflect the changes made by the commit that includes the earlier
	// refresher. This composition includes the changes made by the commit that includes the
	// earlier refresher, so we need to include the build for the earlier refresher, otherwise
	// the produced changeset will build a tree one which those changes have already been applied
	// and also try to apply the changes again, effectively applying them twice.
	// Note that it would in principle be possible to adopt the later build and exclude from the
	// composition all the changes already reflected on the tree, but that is not something we
	// care to support at this time.
	const allBuilds: ChangeAtomIdBTree<TreeChunk> = brand(
		mergeTupleBTrees(
			change1.builds ?? newChangeAtomIdBTree(),
			change2.builds ?? newChangeAtomIdBTree(),
			true,
		),
	);

	const allDestroys: ChangeAtomIdBTree<number> = brand(
		mergeTupleBTrees(
			change1.destroys ?? newChangeAtomIdBTree(),
			change2.destroys ?? newChangeAtomIdBTree(),
		),
	);

	const allRefreshers = composeRefreshers(change1.refreshers, change2.refreshers);

	if (change1.destroys !== undefined && change2.builds !== undefined) {
		for (const [key, chunk] of change2.builds.entries()) {
			const destroyCount = change1.destroys.get(key);
			if (destroyCount !== undefined) {
				assert(
					destroyCount === chunk.topLevelLength,
					0x89b /* Expected build and destroy to have the same length */,
				);

				allBuilds.delete(key);
				allDestroys.delete(key);
			}
		}
	}

	if (change1.builds !== undefined && change2.destroys !== undefined) {
		for (const [key, chunk] of change1.builds.entries()) {
			const destroyCount = change2.destroys.get(key);
			if (destroyCount !== undefined) {
				assert(
					destroyCount === chunk.topLevelLength,
					0x9f0 /* Expected build and destroy to have the same length */,
				);

				allBuilds.delete(key);
				allDestroys.delete(key);
			}
		}
	}

	return { allBuilds, allDestroys, allRefreshers };
}

/**
 * Keeps the earliest refresher for each detached node ID.
 * @remarks
 * Each key identifies only the first node in a chunk. {@link mergeTupleBTrees} compares keys,
 * so it misses overlaps between chunks with different start IDs and can discard an uncovered suffix when the start IDs match.
 * On an overlap, the later refresher may already include edits that the composed change will apply.
 */
function composeRefreshers(
	earlier: ChangeAtomIdBTree<TreeChunk> | undefined,
	later: ChangeAtomIdBTree<TreeChunk> | undefined,
): ChangeAtomIdBTree<TreeChunk> {
	if (earlier === undefined || later === undefined) {
		const only = earlier ?? later;
		return only === undefined ? newChangeAtomIdBTree() : brand(only.clone());
	}

	const result: ChangeAtomIdBTree<TreeChunk> = brand(earlier.clone());
	for (const [[revision, localId], chunk] of later.entries()) {
		const start = { revision, localId };
		const count = chunk.topLevelLength;
		for (let offset = 0; offset < count; ) {
			const id = offsetChangeAtomId(start, offset);
			const { value: covered, length } = hasChunkForIdRange(earlier, id, count - offset);
			if (!covered) {
				setInChangeAtomIdMap(
					result,
					id,
					length === count
						? chunk
						: chunkFieldRange(
								chunk.cursor(),
								{ policy: defaultChunkPolicy, idCompressor: undefined },
								{ start: offset, end: offset + length },
							),
				);
			}
			offset += length;
		}
	}
	return result;
}

function newComposeTable(
	baseChange: ModularChangeset,
	newChange: ModularChangeset,
): ComposeTable {
	return {
		rebaseVersion: Math.max(
			baseChange.rebaseVersion,
			newChange.rebaseVersion,
		) as RebaseVersion,
		baseChange,
		newChange,
		fieldToContext: new Map(),
		newFieldToBaseField: new Map(),
		newToBaseNodeId: newChangeAtomIdBTree(),
		composedNodes: new Set(),
		attachDetachRenames: newChangeAtomIdTransform(),
		addedCrossFieldKeys: newCrossFieldRangeTable(),
		baseAttachIdToNewNodeId: newChangeAtomIdBTree(),
		removedCrossFieldKeys: newCrossFieldRangeTable(),
		pendingCompositions: {
			nodeIdsToCompose: [],
			affectedBaseFields: newFieldIdKeyBTree(),
		},
	};
}

interface ComposeTable {
	readonly rebaseVersion: RebaseVersion;
	readonly baseChange: ModularChangeset;
	readonly newChange: ModularChangeset;

	/**
	 * Maps from an input changeset for a field (from change1 if it has one, from change2 otherwise) to the context for that field.
	 */
	readonly fieldToContext: Map<FieldChange, ComposeFieldContext>;
	readonly newFieldToBaseField: Map<FieldChange, FieldChange>;
	readonly newToBaseNodeId: ChangeAtomIdBTree<NodeId>;
	readonly composedNodes: Set<NodeChangeset>;

	/**
	 * Maps from attach ID in change1 to a corresponding detach ID in change2.
	 */
	readonly attachDetachRenames: ChangeAtomIdRangeMap<ChangeAtomId>;
	readonly baseAttachIdToNewNodeId: ChangeAtomIdBTree<NodeId>;
	readonly removedCrossFieldKeys: CrossFieldRangeTable<boolean>;
	readonly addedCrossFieldKeys: CrossFieldRangeTable<FieldId>;
	readonly pendingCompositions: PendingCompositions;
}

interface PendingCompositions {
	/**
	 * Each entry in this list represents a node with both base and new changes which have not yet been composed.
	 * Entries are of the form [baseId, newId].
	 */
	readonly nodeIdsToCompose: [NodeId, NodeId][];

	/**
	 * The set of fields in the base changeset which have been affected by a cross field effect.
	 */
	readonly affectedBaseFields: BTree<FieldIdKey, true>;
}

interface ComposeFieldContext {
	/**
	 * The field ID for this field in the composed changeset.
	 */
	fieldId: FieldId;
	change1: FieldChangeset;
	change2: FieldChangeset;
	composedChange: FieldChange;
}

class ComposeNodeManagerI implements ComposeNodeManager {
	public constructor(
		private readonly table: ComposeTable,
		private readonly fieldId: FieldId,
		private readonly allowInval: boolean = true,
	) {}

	public getNewChangesForBaseDetach(
		baseDetachId: ChangeAtomId,
		count: number,
	): RangeQueryResult<NodeId | undefined> {
		let countToProcess = count;

		const newIdEntry = firstAttachIdFromDetachId(
			this.table.baseChange.rootNodes,
			baseDetachId,
			count,
		);
		countToProcess = newIdEntry.length;

		const baseAttachEntry = getFirstFieldForAttach(
			this.table.baseChange,
			newIdEntry.value,
			countToProcess,
		);

		countToProcess = baseAttachEntry.length;

		let result: RangeQueryResult<NodeId | undefined>;
		if (baseAttachEntry.value === undefined) {
			// The detached nodes are still detached in the new change's input context.
			result = rangeQueryChangeAtomIdMap(
				this.table.newChange.rootNodes.nodeChanges,
				newIdEntry.value,
				countToProcess,
			);

			countToProcess = result.length;
		} else {
			// The base detach was part of a move.
			// We check if we've previously seen a node change at the move destination.
			result = rangeQueryChangeAtomIdMap(
				this.table.baseAttachIdToNewNodeId,
				newIdEntry.value,
				countToProcess,
			);
			countToProcess = result.length;
		}

		return result;
	}

	public composeAttachDetach(
		baseAttachId: ChangeAtomId,
		newDetachId: ChangeAtomId,
		count: number,
	): void {
		let countToProcess = count;

		const newAttachIdEntry = firstAttachIdFromDetachId(
			this.table.newChange.rootNodes,
			newDetachId,
			countToProcess,
		);
		countToProcess = newAttachIdEntry.length;

		const newAttachEntry = getFirstAttachField(
			this.table.newChange.crossFieldKeys,
			newAttachIdEntry.value,
			countToProcess,
		);

		countToProcess = newAttachEntry.length;

		const baseRootIdEntry = firstDetachIdFromAttachId(
			this.table.baseChange.rootNodes,
			baseAttachId,
			countToProcess,
		);
		countToProcess = baseRootIdEntry.length;

		const baseDetachId = baseRootIdEntry.value;

		if (!areEqualChangeAtomIds(newDetachId, baseAttachId)) {
			this.table.attachDetachRenames.set(baseAttachId, countToProcess, newDetachId);
		}

		// Both changes can have the same ID if they came from inverse changesets
		const hasNewAttachWithBaseAttachId =
			newAttachEntry.value !== undefined &&
			areEqualChangeAtomIds(baseAttachId, newAttachIdEntry.value);

		if (!hasNewAttachWithBaseAttachId) {
			// The new attach may still exist in the composed changeset so we do not remove it here.
			this.table.removedCrossFieldKeys.set(
				{ ...baseAttachId, target: NodeMoveType.Attach },
				countToProcess,
				true,
			);
		}

		const baseDetachEntry = getFirstDetachField(
			this.table.baseChange.crossFieldKeys,
			baseDetachId,
			countToProcess,
		);

		countToProcess = baseDetachEntry.length;

		const hasBaseDetachWithNewDetachId =
			baseDetachEntry.value !== undefined && areEqualChangeAtomIds(newDetachId, baseDetachId);

		if (!hasBaseDetachWithNewDetachId) {
			// The base detach may still exist in the composed changeset so we do not remove it here.
			this.table.removedCrossFieldKeys.set(
				{ ...newDetachId, target: NodeMoveType.Detach },
				countToProcess,
				true,
			);
		}

		if (newAttachEntry.value === undefined) {
			const newOutputDetachLocationEntry =
				this.table.newChange.rootNodes.outputDetachLocations.getFirst(
					newDetachId,
					countToProcess,
				);

			countToProcess = newOutputDetachLocationEntry.length;
		}

		if (countToProcess < count) {
			const remainingCount = count - countToProcess;
			this.composeAttachDetach(
				offsetChangeAtomId(baseAttachId, countToProcess),
				offsetChangeAtomId(newDetachId, countToProcess),
				remainingCount,
			);
		}
	}

	public sendNewChangesToBaseSourceLocation(
		baseAttachId: ChangeAtomId,
		newChanges: NodeId,
	): void {
		const { value: baseDetachId } = firstDetachIdFromAttachId(
			this.table.baseChange.rootNodes,
			baseAttachId,
			1,
		);

		const detachField = getFirstDetachField(
			this.table.baseChange.crossFieldKeys,
			baseDetachId,
			1,
		).value;

		setInChangeAtomIdMap(this.table.baseAttachIdToNewNodeId, baseAttachId, newChanges);

		if (detachField === undefined) {
			const baseNodeId = getFromChangeAtomIdMap(
				this.table.baseChange.rootNodes.nodeChanges,
				baseDetachId,
			);

			if (baseNodeId !== undefined) {
				addNodesToCompose(this.table, baseNodeId, newChanges);
			}
		} else if (newChanges !== undefined) {
			this.#invalidateBaseFields([detachField]);
		}
	}

	#invalidateBaseFields(fields: FieldId[]): void {
		if (this.allowInval) {
			for (const fieldId of fields) {
				this.table.pendingCompositions.affectedBaseFields.set(
					fieldIdKeyFromFieldId(fieldId),
					true,
				);
			}
		}
	}
}

interface ModularChangesetContent {
	fieldChanges: FieldChangeMap;
	nodeChanges: ChangeAtomIdBTree<NodeChangeset>;
	nodeToParent: ChangeAtomIdBTree<NodeLocation>;
	rootNodes: RootNodeTable;
	nodeAliases: ChangeAtomIdBTree<NodeId>;
	crossFieldKeys: CrossFieldKeyTable;
}

function addNodesToCompose(table: ComposeTable, id1: NodeId, id2: NodeId): void {
	const normalizedId1 = normalizeNodeId(id1, table.baseChange.nodeAliases);
	const normalizedId2 = normalizeNodeId(id2, table.newChange.nodeAliases);
	if (getFromChangeAtomIdMap(table.newToBaseNodeId, normalizedId2) === undefined) {
		setInChangeAtomIdMap(table.newToBaseNodeId, normalizedId2, normalizedId1);
		table.pendingCompositions.nodeIdsToCompose.push([normalizedId1, normalizedId2]);
	}
}

function composeRevInfos(
	revisions1: readonly RevisionInfo[] | undefined,
	revisions2: readonly RevisionInfo[] | undefined,
): readonly RevisionInfo[] {
	if (
		revisions1?.length === 1 &&
		revisions2?.length === 1 &&
		revisions1[0]?.revision === revisions2[0]?.revision
	) {
		// This is a special case where we are composing two changesets from the same transaction.
		// We return one of the input arrays to avoid duplicating revision entries.
		return revisions1;
	}
	const result: RevisionInfo[] = [...(revisions1 ?? []), ...(revisions2 ?? [])];
	return result;
}

function composeCrossFieldKeyTables(
	table1: CrossFieldKeyTable,
	table2: CrossFieldKeyTable,
	removedCrossFieldKeys: CrossFieldRangeTable<boolean>,
	addedCrossFieldKeys: CrossFieldRangeTable<FieldId>,
): CrossFieldKeyTable {
	// If change1 contains a rollback inverse of a move from change2,
	// may both have the same cross-field keys.
	// The colliding keys represent moves of the same nodes.
	// Composition preserves the first detach (from change1) and last attach (from change2).
	const mergeEntries = (key: CrossFieldKey, value1: FieldId, value2: FieldId): FieldId =>
		key.target === NodeMoveType.Detach ? value1 : value2;

	const composedTable = RangeMap.union(table1, table2, mergeEntries);

	for (const entry of removedCrossFieldKeys.entries()) {
		composedTable.delete(entry.start, entry.length);
	}

	for (const entry of addedCrossFieldKeys.entries()) {
		composedTable.set(entry.start, entry.length, entry.value);
	}

	return composedTable;
}

/**
 * Adds to `pendingCompositions` based on root node information which might not otherwise be found
 * during the field composition walk.
 */
function addPendingCompositionsForRoots(
	change1: ModularChangeset,
	change2: ModularChangeset,
	composeTable: ComposeTable,
): void {
	for (const [[revision2, id2], nodeId2] of change2.rootNodes.nodeChanges.entries()) {
		const detachId2 = { revision: revision2, localId: id2 };
		const detachId1 = firstDetachIdFromAttachId(change1.rootNodes, detachId2, 1).value;
		const nodeId1 = getFromChangeAtomIdMap(change1.rootNodes.nodeChanges, detachId1);

		if (nodeId1 === undefined) {
			const fieldId = getFirstDetachField(change1.crossFieldKeys, detachId1, 1).value;
			if (fieldId !== undefined) {
				// In this case, this node is attached in the input context of `change1`,
				// and is represented in `fieldId`, so we must ensure composition visits that field.
				composeTable.pendingCompositions.affectedBaseFields.set(
					[fieldId.nodeId?.revision, fieldId.nodeId?.localId, fieldId.field],
					true,
				);
			}
		} else {
			addNodesToCompose(composeTable, nodeId1, nodeId2);
		}
	}
}

/**
 * Updates `composedRoots` and `composedNodeToParent` to reflect root node changes from `change2`.
 * `composedRoots.nodeChanges` is assumed to start with a clone of `change1.rootNodes.nodeChanges`.
 */
function composeRootNodeChanges(
	change1: ModularChangeset,
	change2: ModularChangeset,
	baseAttachIdToNewNodeId: ChangeAtomIdBTree<ChangeAtomId>,
	newToBaseNodeId: ChangeAtomIdBTree<NodeId>,
	composedRoots: RootNodeTable,
	composedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
): void {
	const rebaseVersion = Math.max(
		change1.rebaseVersion,
		change2.rebaseVersion,
	) as RebaseVersion;
	for (const [[revision2, id2], rawNodeId2] of change2.rootNodes.nodeChanges.entries()) {
		const nodeId2 = normalizeNodeId(rawNodeId2, change2.nodeAliases);
		const detachId2 = { revision: revision2, localId: id2 };
		const detachId1 = firstDetachIdFromAttachId(change1.rootNodes, detachId2, 1).value;
		const nodeId1 = getFromChangeAtomIdMap(newToBaseNodeId, nodeId2);

		// If `nodeId1` is defined, then the composed change represents the node with `nodeId1`,
		// so we shouldn't add an entry for `nodeId2`.
		if (nodeId1 === undefined) {
			const detachField = getFirstDetachField(change1.crossFieldKeys, detachId1, 1).value;

			if (detachField === undefined) {
				// This node was already detached in `change1`'s input context,
				// so it should be represented as detached in the composed change.
				const detachLocation =
					change1.rootNodes.detachLocations.getFirst(detachId1, 1).value ??
					change2.rootNodes.detachLocations.getFirst(detachId2, 1).value;

				assignRootChange(
					composedRoots,
					composedNodeToParent,
					detachId1,
					nodeId2,
					detachLocation,
					rebaseVersion,
				);
			} else {
				// `nodeId2` was detached by the base change,
				// so in the composed input context it is located in `detachField`.
				setInChangeAtomIdMap(composedNodeToParent, nodeId2, { field: detachField });
			}
		}
	}

	for (const [[revision1, id1], rawNodeId2] of baseAttachIdToNewNodeId.entries()) {
		const nodeId2 = normalizeNodeId(rawNodeId2, change2.nodeAliases);
		const baseAttachId = { revision: revision1, localId: id1 };
		const baseInputId = firstDetachIdFromAttachId(change1.rootNodes, baseAttachId, 1).value;
		const detachField = getFirstDetachField(change1.crossFieldKeys, baseInputId, 1).value;
		const nodeId1 = getFromChangeAtomIdMap(newToBaseNodeId, nodeId2);
		if (nodeId1 !== undefined) {
			continue;
		}

		if (detachField === undefined) {
			// `nodeId2` was attached, but not detached by the base change,
			// and so is detached in the base and composed changes' input context.
			const attachField =
				getFirstAttachField(change1.crossFieldKeys, baseAttachId, 1).value ??
				fail(0xdb6 /* Expected attach field for base attach ID */);

			const detachLocation =
				change1.rootNodes.detachLocations.getFirst(baseInputId, 1).value ?? attachField;

			assignRootChange(
				composedRoots,
				composedNodeToParent,
				baseInputId,
				nodeId2,
				detachLocation,
				rebaseVersion,
			);
		} else {
			// `nodeId2` was detached by the base change,
			// so in the composed input context it is located in `detachField`.
			setInChangeAtomIdMap(composedNodeToParent, nodeId2, { field: detachField });
		}
	}
}

function composeRootTables(
	change1: ModularChangeset,
	change2: ModularChangeset,
	composedAttachToDetach: ChangeAtomIdRangeMap<ChangeAtomId>,
	baseAttachIdToNewNodeId: ChangeAtomIdBTree<ChangeAtomId>,
	newToBaseNodeId: ChangeAtomIdBTree<NodeId>,
	composedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
): RootNodeTable {
	const composedRoots = cloneRootTable(change1.rootNodes);
	composeRootNodeChanges(
		change1,
		change2,
		baseAttachIdToNewNodeId,
		newToBaseNodeId,
		composedRoots,
		composedNodeToParent,
	);
	composeRootRenames(change1, change2, composedAttachToDetach, composedRoots);

	return composedRoots;
}

function composeRootRenames(
	change1: ModularChangeset,
	change2: ModularChangeset,
	composedAttachToDetach: ChangeAtomIdRangeMap<ChangeAtomId>,
	composedRoots: RootNodeTable,
): void {
	for (const renameEntry of change2.rootNodes.oldToNewId.entries()) {
		composeRootRename(
			composedRoots,
			renameEntry.start,
			renameEntry.value,
			renameEntry.length,
			change1,
			change2,
			RenameSource.Change2,
			handleComposeRenameCollision,
		);
	}

	applyAttachDetachRenames(change1, change2, composedAttachToDetach, composedRoots);
}

function handleComposeRenameCollision(
	collisionType: RenameCollisionType,
): RenameCollisionPolicy {
	// It is possible for `change1` and `change2` to both have a rename from the same root ID,
	// or for both to have a rename to the same root ID.
	// These cases should only be possible when `change1` contains a rollback of a revision in `change2`,
	// as otherwise detach IDs are not reused across changesets.
	// The conflicting renames can either either be renames of the same node or renames of different nodes.
	// If the renames refer to the same node, the node must be attached in the document state between `change1` and `change2`,
	// as if it were detached, `change1`'s output ID would have to match `change2`'s input ID.
	// So we can assume `change1` attaches the node after its rename, and `change2` detaches it before its rename.
	// Therefore `composeAttachDetach` will be called for this node, and we will compose the renames correctly in `applyPendingComposeRenames`.
	// Either rename can be safely used here, as it will be overwritten later.

	// The case where both renames target the same node can happen when both changes contains a composite move,
	// and the detach of `change1`'s move is a rollback of the detach part of `change2`'s composite move.
	// The moves in both `change1` and `change2` will have the same detach ID, but different renames for that ID.
	// For an example of the above scenario,
	// see the ModularChangeFamily integration composition test "[return2, move1] and [move2, move3]".

	// Since either rename can be safely dropped if the conflicting renames refer to the same nodes,
	// the following comments assume that the conflicting renames are referring to different nodes,
	// with `change1` renaming node A, and `change2` renaming node B.
	switch (collisionType) {
		case RenameCollisionType.Source: {
			// The case where the renames refer to different nodes can only occur when `change1` contains
			// a rollback of a revision R which deattaches of node A using ID 1, and `change2`` contains a rebased version
			// of R which instead detaches node B with ID 1.
			// If `change1` does not contain a rename or attach of B, then the composition would have to represent
			// R's detach of B with ID 1, the rename of B from ID 1, and the rename of A from ID 1.
			// This is not representable in our format, so rebasing policy must avoid this scenario by
			// requiring that R only change its detach target when rebasing over an attach of B.
			// `change1` will contain the revision which did this attach, and so will have either an attach or rename for B.
			// If `change1` also had a rename for B, it would have composed with `change2`'s rename, and we would not have a collision.
			// If `change1` has an attach for B, then it will compose with `change2`'s detach,
			// and we will create the correct rename for B in `composeAttachDetach`.
			// Therefore it is safe to discard the rename for B here.
			return RenameCollisionPolicy.DropNew;
		}
		case RenameCollisionType.Destination: {
			// If the renames target different nodes, then `change2` must also rename node A to some other ID.
			// If we process `change2`'s rename of node A before its rename of node B, we will not encounter a conflict.
			// If we process the rename of node B first, we can safely overwrite change1's rename of node A,
			// as it will be recovered when processing `change2`'s rename of node A.
			return RenameCollisionPolicy.OverwriteOld;
		}
		default: {
			unreachableCase(collisionType);
		}
	}
}

function applyAttachDetachRenames(
	change1: ModularChangeset,
	change2: ModularChangeset,
	attachDetachRenames: ChangeAtomIdRangeMap<ChangeAtomId>,
	composedRoots: RootNodeTable,
): void {
	for (const entry of attachDetachRenames.entries()) {
		composeRootRename(
			composedRoots,
			entry.start,
			entry.value,
			entry.length,
			change1,
			change2,
			RenameSource.AttachDetach,
			(collisionType: RenameCollisionType) => fail(0xdb7 /* Unexpected rename collision */),
		);
	}
}

const enum RenameSource {
	Change2,
	AttachDetach,
}

function composeRootRename(
	composedTable: RootNodeTable,
	oldId: ChangeAtomId,
	newId: ChangeAtomId,
	count: number,
	change1: ModularChangeset,
	change2: ModularChangeset,
	renameSource: RenameSource,
	getCollisionPolicy: (collisionType: RenameCollisionType) => RenameCollisionPolicy,
): void {
	// If the rename is from change2, we don't want to compose it with other renames from change2.
	// Note that a single changeset can have renames which would appear to compose with each other.
	// If a changeset has renames [A -> B] and [B -> C], they represent renames of two different nodes,
	// with the [B -> C] rename taking place first.
	// They do not represent the rename [A -> C].
	const renamesAfter = renameSource === RenameSource.Change2 ? undefined : change2.rootNodes;

	const getDetachLocation = (
		composedOldId: ChangeAtomId,
		countQueried: number,
	): RangeQueryResult<FieldId | undefined> => {
		let countProcessed = countQueried;
		const detachEntry = getFirstDetachField(
			change1.crossFieldKeys,
			composedOldId,
			countProcessed,
		);
		countProcessed = detachEntry.length;

		if (detachEntry.value !== undefined) {
			// The renamed nodes are attached in the input context of the composed change.
			return { value: undefined, length: detachEntry.length };
		}

		const detachLocationEntry1 = change1.rootNodes.detachLocations.getFirst(
			composedOldId,
			countProcessed,
		);
		countProcessed = detachLocationEntry1.length;

		if (detachLocationEntry1.value !== undefined) {
			return detachLocationEntry1;
		}

		// If `change1` may have no detach location entry if `composedOldId` is a build in `change1`.
		const attachLocationEntry1 = getFirstAttachField(
			change1.crossFieldKeys,
			composedOldId,
			countProcessed,
		);
		countProcessed = attachLocationEntry1.length;

		// These nodes may be detached in `change1`'s input context, but not have a detach location entry
		// if they are built and attached without a rename in `change1`.
		// In that case, their detach location is the first place they are attached.
		if (attachLocationEntry1.value !== undefined) {
			return attachLocationEntry1;
		}

		return change2.rootNodes.detachLocations.getFirst(oldId, countProcessed);
	};

	const getOutputDetachLocation = (
		composedOldId: ChangeAtomId,
		composedNewId: ChangeAtomId,
		length: number,
	): RangeQueryResult<FieldId | undefined> => {
		let countProcessed = length;
		const outputDetachEntry2 = change2.rootNodes.outputDetachLocations.getFirst(
			composedNewId,
			countProcessed,
		);
		countProcessed = outputDetachEntry2.length;

		if (outputDetachEntry2.value !== undefined) {
			return outputDetachEntry2;
		}

		const attachEntry = getFirstAttachField(
			change2.crossFieldKeys,
			composedNewId,
			countProcessed,
		);
		countProcessed = attachEntry.length;

		if (attachEntry.value !== undefined) {
			// These nodes are reattached, so there is no output detach location.
			return { value: undefined, length: countProcessed };
		}

		const detachEntry = getDetachFieldForAttach(
			change2.crossFieldKeys,
			change2.rootNodes,
			composedNewId,
			countProcessed,
		);
		countProcessed = detachEntry.length;

		if (detachEntry.value !== undefined) {
			return detachEntry;
		}

		const outputIdEntry1 = firstAttachIdFromDetachId(
			change1.rootNodes,
			composedOldId,
			countProcessed,
		);
		countProcessed = outputIdEntry1.length;

		return change1.rootNodes.outputDetachLocations.getFirst(
			outputIdEntry1.value,
			outputIdEntry1.length,
		);
	};

	for (const intermediateRenameEntry of change2.rootNodes.firstIntermediateRenames.getAll(
		oldId,
		count,
	)) {
		const offsetOldId = offsetChangeAtomId(oldId, intermediateRenameEntry.offset);
		const offsetNewId = offsetChangeAtomId(newId, intermediateRenameEntry.offset);

		insertRootRename(
			composedTable,
			offsetOldId,
			offsetNewId,
			intermediateRenameEntry.value,
			getOutputDetachLocation,
			intermediateRenameEntry.length,
			change1.rootNodes,
			renamesAfter,
			getDetachLocation,
			getCollisionPolicy,
		);
	}
}

/**
 * Composes the node aliases for two changesets.
 * @param aliases1 - The node aliases from the first changeset.
 * @param aliases2 - The node aliases from the second changeset.
 * @param nodeId2ToId1 - A mapping from canonical node ID in the second changeset to the corresponding canonical ID in the first changeset.
 */
function composeNodeAliases(
	aliases1: ChangeAtomIdBTree<NodeId>,
	aliases2: ChangeAtomIdBTree<NodeId>,
	nodeId2ToId1: ChangeAtomIdBTree<NodeId>,
): ChangeAtomIdBTree<NodeId> {
	const composedNodeAliases: ChangeAtomIdBTree<NodeId> = brand(
		mergeTupleBTrees(aliases1, aliases2),
	);

	for (const [id2Key, id1] of nodeId2ToId1.entries()) {
		const id2 = makeChangeAtomId(id2Key[1], id2Key[0]);
		if (!areEqualChangeAtomIds(id2, id1)) {
			setInChangeAtomIdMap(composedNodeAliases, id2, id1);
			composedNodeAliases.delete([id1.revision, id1.localId]);
		}
	}
	return composedNodeAliases;
}
