/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail } from "@fluidframework/core-utils/internal";
import {
	areEqualChangeAtomIds,
	makeChangeAtomId,
	mapTaggedChange,
	newChangeAtomIdRangeMap,
	offsetChangeAtomId,
	revisionMetadataSourceFromInfo,
	strictRebaseValidation,
	subtractChangeAtomIds,
	type ChangeAtomId,
	type ChangeAtomIdRangeMap,
	type FieldKey,
	type FieldKindIdentifier,
	type RevisionInfo,
	type RevisionMetadataSource,
	type RevisionTag,
	type TaggedChange,
} from "../../core/index.js";
import {
	RangeMap,
	brand,
	idAllocatorFromState,
	type IdAllocationState,
	type IdAllocator,
	type Mutable,
	type RangeMapEntry,
	type RangeQueryResult,
	type TupleBTree,
} from "../../util/index.js";
import {
	getFromChangeAtomIdMap,
	newChangeAtomIdBTree,
	rangeQueryChangeAtomIdMap,
	setInChangeAtomIdMap,
	type ChangeAtomIdBTree,
} from "../changeAtomIdBTree.js";
import {
	NodeMoveType,
	setInCrossFieldMap,
	type CrossFieldMap,
	type DetachedNodeEntry,
	type RebaseNodeManager,
} from "./crossFieldQueries.js";
import type { NodeAttachState, RebaseRevisionMetadata } from "./fieldChangeHandler.js";
import type { FlexFieldKind } from "./fieldKind.js";
import type {
	CrossFieldKeyTable,
	FieldChange,
	FieldChangeMap,
	FieldId,
	ModularChangeset,
	NodeChangeset,
	NodeId,
	NodeLocation,
	RebaseVersion,
	RootNodeTable,
} from "./modularChangeTypes.js";
import {
	addNodeRename,
	assignRootChange,
	cloneNodeChangeset,
	fieldChangeFromId,
	fieldIdFromFieldIdKey,
	fieldIdKeyFromFieldId,
	firstAttachIdFromDetachId,
	firstDetachIdFromAttachId,
	getChangeHandler,
	getEffectiveChange,
	getFirstAttachField,
	getFirstFieldForAttach,
	getNodeParent,
	insertRootRename,
	isChangesetValid,
	makeModularChangeset,
	newConstraintState,
	newFieldIdKeyBTree,
	newRootTable,
	nodeChangeFromId,
	normalizeFieldChanges,
	normalizeFieldId,
	normalizeFieldIdOpt,
	normalizeNodeId,
	removeUnnecessaryDetachLocations,
	revisionInfoFromTaggedChange,
	updateConstraints,
	type FieldIdKey,
} from "./modularChangeUtils.js";
import { pruneChangeset } from "./prune.js";

export function rebaseModularChange(
	taggedChange: TaggedChange<ModularChangeset>,
	potentiallyConflictedOver: TaggedChange<ModularChangeset>,
	revisionMetadata: RevisionMetadataSource,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
	ignoreNoChangeViolation: boolean = false,
): ModularChangeset {
	strictRebaseValidation("Malformed rebase input change", () =>
		isChangesetValid(taggedChange.change, fieldKinds),
	);
	strictRebaseValidation("Malformed rebase input base", () =>
		isChangesetValid(potentiallyConflictedOver.change, fieldKinds),
	);

	// Our current cell ordering scheme in sequences depends on being able to rebase over a change with conflicts.
	// This means that we must rebase over a muted version of the conflicted changeset.
	// That is, a version that includes its declarations (e.g., new cells) but not its changes.
	// TODO: remove once AB#46104 is completed
	const over = mapTaggedChange(
		potentiallyConflictedOver,
		getEffectiveChange(potentiallyConflictedOver.change, fieldKinds),
	);

	const change = taggedChange.change;
	const maxId = Math.max(change.maxId ?? -1, over.change.maxId ?? -1);
	const idState: IdAllocationState = { maxId };
	const genId: IdAllocator = idAllocatorFromState(idState);

	const affectedBaseFields: TupleBTree<FieldIdKey, boolean> = newFieldIdKeyBTree();
	const nodesToRebase: [newChangeset: NodeId, baseChangeset: NodeId][] = [];

	const rebasedNodeToParent: ChangeAtomIdBTree<NodeLocation> = brand(
		change.nodeToParent.clone(),
	);

	const rebaseVersion = Math.max(
		change.rebaseVersion,
		over.change.rebaseVersion,
	) as RebaseVersion;

	const rebasedRootNodes = rebaseRoots(
		change,
		over.change,
		affectedBaseFields,
		nodesToRebase,
		rebasedNodeToParent,
		rebaseVersion,
	);
	const crossFieldTable: RebaseTable = {
		rebaseVersion,
		entries: newDetachedEntryMap(),
		newChange: change,
		baseChange: over.change,
		baseFieldToContext: new Map(),
		baseRoots: over.change.rootNodes,
		rebasedRootNodes,
		baseToRebasedNodeId: newChangeAtomIdBTree(),
		rebasedFields: new Set(),
		rebasedNodeToParent,
		rebasedDetachLocations: newChangeAtomIdRangeMap(),
		movedDetaches: newChangeAtomIdRangeMap(),
		nodeIdPairs: [],
		affectedBaseFields,
		fieldsWithUnattachedChild: new Set(),
	};

	const getBaseRevisions = (): RevisionTag[] =>
		revisionInfoFromTaggedChange(over).map((info) => info.revision);

	const rebaseMetadata: RebaseRevisionMetadata = {
		...revisionMetadata,
		getRevisionToRebase: () => taggedChange.revision,
		getBaseRevisions,
	};

	const rebasedNodes: ChangeAtomIdBTree<NodeChangeset> = brand(change.nodeChanges.clone());

	const rebasedFields = rebaseIntersectingFields(
		nodesToRebase,
		crossFieldTable,
		rebasedNodes,
		genId,
		rebaseMetadata,
		fieldKinds,
	);

	rebaseInvalidatedFields(
		rebasedFields,
		rebasedNodes,
		crossFieldTable,
		rebaseMetadata,
		genId,
		fieldKinds,
	);

	fixupRebasedDetachLocations(crossFieldTable);

	const constraintState = newConstraintState(change.constraintViolationCount ?? 0);

	let noChangeConstraint = change.noChangeConstraint;
	if (
		noChangeConstraint !== undefined &&
		!noChangeConstraint.violated &&
		!ignoreNoChangeViolation
	) {
		noChangeConstraint = { violated: true };
		constraintState.violationCount += 1;
	}

	updateConstraints(
		rebasedFields,
		rebasedNodes,
		rebasedRootNodes,
		constraintState,
		fieldKinds,
	);

	removeUnnecessaryDetachLocations(rebasedRootNodes, rebaseVersion);

	const rebased = makeModularChangeset({
		fieldChanges: rebasedFields,
		nodeChanges: rebasedNodes,
		nodeToParent: crossFieldTable.rebasedNodeToParent,
		rootNodes: crossFieldTable.rebasedRootNodes,

		// TODO: Do we need to include aliases for node changesets added during rebasing?
		nodeAliases: change.nodeAliases,
		crossFieldKeys: rebaseCrossFieldKeys(
			change.crossFieldKeys,
			crossFieldTable.movedDetaches,
			crossFieldTable.rebasedDetachLocations,
		),
		maxId: idState.maxId,
		revisions: change.revisions,
		constraintViolationCount: constraintState.violationCount,
		noChangeConstraint,
		noChangeConstraintOnRevert: change.noChangeConstraintOnRevert,
		builds: change.builds,
		destroys: change.destroys,
		refreshers: change.refreshers,
		rebaseVersion,
	});

	// `pruneChangeset` validates its output, so there is no need for validation here.
	return pruneChangeset(rebased, fieldKinds);
}

// This performs a first pass on all fields which have both new and base changes.
// TODO: Can we also handle additional passes in this method?
function rebaseIntersectingFields(
	rootChanges: [newChangeset: NodeId, baseChangeset: NodeId][],
	crossFieldTable: RebaseTable,
	rebasedNodes: ChangeAtomIdBTree<NodeChangeset>,
	genId: IdAllocator,
	metadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): FieldChangeMap {
	const change = crossFieldTable.newChange;
	const baseChange = crossFieldTable.baseChange;
	const rebasedFields = rebaseFieldMap(
		change.fieldChanges,
		baseChange.fieldChanges,
		undefined,
		genId,
		crossFieldTable,
		metadata,
		fieldKinds,
	);

	for (const [newChildChange, baseChildChange] of rootChanges) {
		const rebasedNode = rebaseNodeChange(
			newChildChange,
			baseChildChange,
			genId,
			crossFieldTable,
			metadata,
			fieldKinds,
		);

		setInChangeAtomIdMap(rebasedNodes, newChildChange, rebasedNode);
	}

	// This loop processes all fields which have both base and new changes.
	// Note that the call to `rebaseNodeChange` can add entries to `crossFieldTable.nodeIdPairs`.
	for (const [newId, baseId, _attachState] of crossFieldTable.nodeIdPairs) {
		const rebasedNode = rebaseNodeChange(
			newId,
			baseId,
			genId,
			crossFieldTable,
			metadata,
			fieldKinds,
		);

		setInChangeAtomIdMap(rebasedNodes, newId, rebasedNode);
	}

	return rebasedFields;
}

function rebaseFieldWithoutNewChanges(
	baseFieldChange: FieldChange,
	baseFieldId: FieldId,
	crossFieldTable: RebaseTable,
	rebasedFields: FieldChangeMap,
	rebasedNodes: ChangeAtomIdBTree<NodeChangeset>,
	genId: IdAllocator,
	metadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,

	/**
	 * The ID of a node in `baseFieldChange` which should be included in the rebased field change.
	 */
	baseNodeId?: NodeId,
): void {
	// This field has no changes in the new changeset, otherwise it would have been added to
	// `crossFieldTable.baseFieldToContext` when processing fields with both base and new changes.
	const rebaseChild = (
		child: NodeId | undefined,
		baseChild: NodeId | undefined,
		stateChange: NodeAttachState | undefined,
	): NodeId | undefined => {
		assert(child === undefined, 0x9c3 /* There should be no new changes in this field */);
		if (baseChild === undefined || baseNodeId === undefined) {
			return undefined;
		}

		return areEqualChangeAtomIds(
			normalizeNodeId(baseChild, crossFieldTable.baseChange.nodeAliases),
			baseNodeId,
		)
			? baseNodeId
			: undefined;
	};

	const handler = getChangeHandler(fieldKinds, baseFieldChange.fieldKind);
	const fieldChange: FieldChange = {
		...baseFieldChange,
		change: brand(handler.createEmpty()),
	};

	const rebasedNodeId =
		baseFieldId.nodeId === undefined
			? undefined
			: rebasedNodeIdFromBaseNodeId(crossFieldTable, baseFieldId.nodeId);

	const fieldId: FieldId = { nodeId: rebasedNodeId, field: baseFieldId.field };

	const rebasedField: unknown = handler.rebaser.rebase(
		fieldChange.change,
		baseFieldChange.change,
		rebaseChild,
		genId,
		new RebaseNodeManagerI(crossFieldTable, fieldId),
		metadata,
	);

	const rebasedFieldChange: FieldChange = {
		...baseFieldChange,
		change: brand(rebasedField),
	};

	const context: RebaseFieldContext = {
		newChange: fieldChange,
		baseChange: baseFieldChange,
		rebasedChange: rebasedFieldChange,
		fieldId,
		baseNodeIds: newChangeAtomIdBTree(),
	};

	if (baseNodeId !== undefined) {
		setInChangeAtomIdMap(context.baseNodeIds, baseNodeId, true);
	}

	crossFieldTable.baseFieldToContext.set(baseFieldChange, context);

	crossFieldTable.rebasedFields.add(rebasedFieldChange);

	attachRebasedField(
		rebasedFields,
		rebasedNodes,
		crossFieldTable,
		rebasedFieldChange,
		fieldId,
		genId,
		metadata,
		fieldKinds,
	);
}

function rebaseInvalidatedFields(
	rebasedFields: FieldChangeMap,
	rebasedNodes: ChangeAtomIdBTree<NodeChangeset>,
	crossFieldTable: RebaseTable,
	rebaseMetadata: RebaseRevisionMetadata,
	genId: IdAllocator,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	while (crossFieldTable.affectedBaseFields.size > 0) {
		const baseFields = crossFieldTable.affectedBaseFields.clone();
		crossFieldTable.affectedBaseFields.clear();

		for (const baseFieldIdKey of baseFields.keys()) {
			const baseFieldId = normalizeFieldId(
				fieldIdFromFieldIdKey(baseFieldIdKey),
				crossFieldTable.baseChange.nodeAliases,
			);

			const baseField = fieldChangeFromId(crossFieldTable.baseChange, baseFieldId);

			assert(baseField !== undefined, 0x9c2 /* Cross field key registered for empty field */);

			const context = crossFieldTable.baseFieldToContext.get(baseField);
			if (context === undefined) {
				rebaseFieldWithoutNewChanges(
					baseField,
					baseFieldId,
					crossFieldTable,
					rebasedFields,
					rebasedNodes,
					genId,
					rebaseMetadata,
					fieldKinds,
				);
			} else {
				rebaseInvalidatedField(
					baseField,
					crossFieldTable,
					context,
					rebaseMetadata,
					genId,
					fieldKinds,
				);
			}
		}
	}
}

function rebaseInvalidatedField(
	baseField: FieldChange,
	crossFieldTable: RebaseTable,
	context: RebaseFieldContext,
	rebaseMetadata: RebaseRevisionMetadata,
	genId: IdAllocator,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	const {
		changeHandler,
		change1: fieldChangeset,
		change2: baseChangeset,
	} = normalizeFieldChanges(context.newChange, context.baseChange, fieldKinds);

	const rebaseChild = (
		curr: NodeId | undefined,
		base: NodeId | undefined,
	): NodeId | undefined => {
		if (curr !== undefined) {
			return curr;
		}

		if (base !== undefined && getFromChangeAtomIdMap(context.baseNodeIds, base) === true) {
			return base;
		}

		return undefined;
	};

	let allowInval = false;
	if (crossFieldTable.fieldsWithUnattachedChild.has(baseField)) {
		crossFieldTable.fieldsWithUnattachedChild.delete(baseField);
		allowInval = true;
	}

	context.rebasedChange.change = brand(
		changeHandler.rebaser.rebase(
			fieldChangeset,
			baseChangeset,
			rebaseChild,
			genId,
			new RebaseNodeManagerI(crossFieldTable, context.fieldId, allowInval),
			rebaseMetadata,
		),
	);
}

function attachRebasedField(
	rebasedFields: FieldChangeMap,
	rebasedNodes: ChangeAtomIdBTree<NodeChangeset>,
	table: RebaseTable,
	rebasedField: FieldChange,
	{ nodeId, field: fieldKey }: FieldId,
	idAllocator: IdAllocator,
	metadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	if (nodeId === undefined) {
		rebasedFields.set(fieldKey, rebasedField);
		return;
	}
	const rebasedNode = getFromChangeAtomIdMap(rebasedNodes, nodeId);
	if (rebasedNode !== undefined) {
		const updatedRebasedNode: Mutable<NodeChangeset> = cloneNodeChangeset(rebasedNode);
		setInChangeAtomIdMap(rebasedNodes, nodeId, updatedRebasedNode);

		if (updatedRebasedNode.fieldChanges === undefined) {
			updatedRebasedNode.fieldChanges = new Map([[fieldKey, rebasedField]]);
			return;
		}

		assert(
			!updatedRebasedNode.fieldChanges.has(fieldKey),
			0x9c4 /* Expected an empty field */,
		);
		updatedRebasedNode.fieldChanges.set(fieldKey, rebasedField);
		return;
	}

	const newNode: NodeChangeset = {
		fieldChanges: new Map([[fieldKey, rebasedField]]),
	};

	setInChangeAtomIdMap(rebasedNodes, nodeId, newNode);
	setInChangeAtomIdMap(table.baseToRebasedNodeId, nodeId, nodeId);

	const parentBase = getNodeParent(table.baseChange, nodeId);

	attachRebasedNode(
		rebasedFields,
		rebasedNodes,
		table,
		nodeId,
		parentBase,
		idAllocator,
		metadata,
		fieldKinds,
	);
}

function attachRebasedNode(
	rebasedFields: FieldChangeMap,
	rebasedNodes: ChangeAtomIdBTree<NodeChangeset>,
	table: RebaseTable,
	baseNodeId: NodeId,
	parentBase: NodeLocation,
	idAllocator: IdAllocator,
	metadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): void {
	if (parentBase.root !== undefined) {
		const renamedRoot = firstAttachIdFromDetachId(
			table.baseChange.rootNodes,
			parentBase.root,
			1,
		).value;

		const attachField = table.baseChange.crossFieldKeys.getFirst(
			{ ...renamedRoot, target: NodeMoveType.Attach },
			1,
		).value;

		if (attachField === undefined) {
			const baseDetachLocation = normalizeFieldIdOpt(
				table.baseChange.rootNodes.detachLocations.getFirst(parentBase.root, 1).value,
				table.baseChange.nodeAliases,
			);

			const rebasedDetachLocation =
				baseDetachLocation === undefined
					? undefined
					: rebasedFieldIdFromBaseId(table, baseDetachLocation);

			assignRootChange(
				table.rebasedRootNodes,
				table.rebasedNodeToParent,
				renamedRoot,
				baseNodeId,
				rebasedDetachLocation,
				table.rebaseVersion,
			);

			// We need to make sure the rebased changeset includes the detach location,
			// so we add that field to `affectedBaseFields` unless it's already been processed.
			if (
				baseDetachLocation !== undefined &&
				!table.baseFieldToContext.has(fieldChangeFromId(table.baseChange, baseDetachLocation))
			) {
				table.affectedBaseFields.set(fieldIdKeyFromFieldId(baseDetachLocation), true);
			}
		} else {
			// The base change inserts this node into `attachField`, so the rebased change should represent this node there.
			const normalizedAttachField = normalizeFieldId(
				attachField,
				table.baseChange.nodeAliases,
			);

			const entry: DetachedNodeEntry = table.entries.getFirst(renamedRoot, 1).value ?? {};
			table.entries.set(renamedRoot, 1, { ...entry, nodeChange: baseNodeId });
			table.affectedBaseFields.set(fieldIdKeyFromFieldId(normalizedAttachField), true);
			attachRebasedNode(
				rebasedFields,
				rebasedNodes,
				table,
				baseNodeId,
				{ field: normalizedAttachField },
				idAllocator,
				metadata,
				fieldKinds,
			);
		}

		return;
	}

	const parentFieldIdBase = parentBase.field;
	const baseFieldChange = fieldChangeFromId(table.baseChange, parentFieldIdBase);

	const rebasedFieldId = rebasedFieldIdFromBaseId(table, parentFieldIdBase);
	setInChangeAtomIdMap(table.rebasedNodeToParent, baseNodeId, { field: rebasedFieldId });

	const context = table.baseFieldToContext.get(baseFieldChange);
	if (context !== undefined) {
		// We've already processed this field.
		// The new child node will be attached in the next pass.
		// Note that adding to `fieldsWithUnattachedChild` allows that field to generate new invalidations,
		// so to avoid invalidation cycles we make sure we only add to it once per new unattached child.
		// This is done by checking whether `context.baseNodeIds` already contained `baseNodeId`.
		if (setInChangeAtomIdMap(context.baseNodeIds, baseNodeId, true)) {
			table.fieldsWithUnattachedChild.add(baseFieldChange);
			table.affectedBaseFields.set(fieldIdKeyFromFieldId(parentFieldIdBase), true);
		}
		return;
	}

	rebaseFieldWithoutNewChanges(
		baseFieldChange,
		parentFieldIdBase,
		table,
		rebasedFields,
		rebasedNodes,
		idAllocator,
		metadata,
		fieldKinds,
		baseNodeId,
	);
}

function rebaseFieldMap(
	change: FieldChangeMap,
	over: FieldChangeMap,
	parentId: NodeId | undefined,
	genId: IdAllocator,
	crossFieldTable: RebaseTable,
	revisionMetadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): FieldChangeMap {
	const rebasedFields: FieldChangeMap = new Map();
	const rebaseChild = (
		child: NodeId | undefined,
		baseChild: NodeId | undefined,
		stateChange: NodeAttachState | undefined,
	): NodeId | undefined => {
		if (child !== undefined && baseChild !== undefined) {
			crossFieldTable.nodeIdPairs.push([child, baseChild, stateChange]);
		}
		return child;
	};

	for (const [field, fieldChange] of change) {
		const fieldId: FieldId = { nodeId: parentId, field };
		const baseChange = over.get(field);
		if (baseChange === undefined) {
			rebasedFields.set(field, fieldChange);
			continue;
		}

		const {
			fieldKind,
			changeHandler,
			change1: fieldChangeset,
			change2: baseChangeset,
		} = normalizeFieldChanges(fieldChange, baseChange, fieldKinds);

		const manager = new RebaseNodeManagerI(crossFieldTable, fieldId);

		const rebasedField = changeHandler.rebaser.rebase(
			fieldChangeset,
			baseChangeset,
			rebaseChild,
			genId,
			manager,
			revisionMetadata,
		);

		const rebasedFieldChange: FieldChange = {
			fieldKind,
			change: brand(rebasedField),
		};

		rebasedFields.set(field, rebasedFieldChange);

		crossFieldTable.baseFieldToContext.set(baseChange, {
			baseChange,
			newChange: fieldChange,
			rebasedChange: rebasedFieldChange,
			fieldId,
			baseNodeIds: newChangeAtomIdBTree(),
		});

		crossFieldTable.rebasedFields.add(rebasedFieldChange);
	}

	return rebasedFields;
}

function rebaseNodeChange(
	newId: NodeId,
	baseId: NodeId,
	genId: IdAllocator,
	crossFieldTable: RebaseTable,
	revisionMetadata: RebaseRevisionMetadata,
	fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
): NodeChangeset {
	const change = nodeChangeFromId(
		crossFieldTable.newChange.nodeChanges,
		crossFieldTable.newChange.nodeAliases,
		newId,
	);
	const over = nodeChangeFromId(
		crossFieldTable.baseChange.nodeChanges,
		crossFieldTable.baseChange.nodeAliases,
		baseId,
	);

	const baseMap: FieldChangeMap = over?.fieldChanges ?? new Map<FieldKey, FieldChange>();

	const fieldChanges =
		change.fieldChanges !== undefined && over.fieldChanges !== undefined
			? rebaseFieldMap(
					change?.fieldChanges ?? new Map(),
					baseMap,
					newId,
					genId,
					crossFieldTable,
					revisionMetadata,
					fieldKinds,
				)
			: change.fieldChanges;

	const rebasedChange: Mutable<NodeChangeset> = {};

	if (fieldChanges !== undefined && fieldChanges.size > 0) {
		rebasedChange.fieldChanges = fieldChanges;
	}

	if (change?.nodeExistsConstraint !== undefined) {
		rebasedChange.nodeExistsConstraint = change.nodeExistsConstraint;
	}

	if (change?.nodeExistsConstraintOnRevert !== undefined) {
		rebasedChange.nodeExistsConstraintOnRevert = change.nodeExistsConstraintOnRevert;
	}

	setInChangeAtomIdMap(crossFieldTable.baseToRebasedNodeId, baseId, newId);
	return rebasedChange;
}

/**
 * @param revInfos - This should describe the revision being rebased and all revisions in the rebase path,
 * even if not part of the current base changeset.
 * For example, when rebasing change B from a local branch [A, B, C] over a branch [X, Y], the `revInfos` must include
 * the changes [A⁻¹ X, Y, A, B] for each rebase step of B.
 * @param revisionToRebase - The revision of the changeset which is being rebased.
 * @param baseRevisions - The set of revisions in the changeset being rebased over.
 * For example, when rebasing change B from a local branch [A, B, C] over a branch [X, Y], the `baseRevisions` must include
 * revisions [A⁻¹ X, Y, A] if rebasing over the composition of all those changes, or
 * revision [A⁻¹] for the first rebase, then [X], etc. if rebasing over edits individually.
 * @returns RebaseRevisionMetadata to be passed to `FieldChangeRebaser.rebase`*
 */
export function rebaseRevisionMetadataFromInfo(
	revInfos: readonly RevisionInfo[],
	revisionToRebase: RevisionTag | undefined,
	baseRevisions: (RevisionTag | undefined)[],
): RebaseRevisionMetadata {
	const filteredRevisions: RevisionTag[] = [];
	for (const revision of baseRevisions) {
		if (revision !== undefined) {
			filteredRevisions.push(revision);
		}
	}

	const getBaseRevisions = (): RevisionTag[] => filteredRevisions;
	return {
		...revisionMetadataSourceFromInfo(revInfos),
		getRevisionToRebase: () => revisionToRebase,
		getBaseRevisions,
	};
}

interface RebaseTable {
	readonly rebaseVersion: RebaseVersion;

	// Entries are keyed on attach ID
	readonly entries: CrossFieldMap<DetachedNodeEntry>;
	readonly baseChange: ModularChangeset;
	readonly newChange: ModularChangeset;

	/**
	 * Maps from the FieldChange key used for the CrossFieldTable (which is the base FieldChange)
	 * to the context for the field.
	 */
	readonly baseFieldToContext: Map<FieldChange, RebaseFieldContext>;
	readonly baseRoots: RootNodeTable;
	readonly baseToRebasedNodeId: ChangeAtomIdBTree<NodeId>;
	readonly rebasedFields: Set<FieldChange>;
	readonly rebasedNodeToParent: ChangeAtomIdBTree<NodeLocation>;
	readonly rebasedDetachLocations: ChangeAtomIdRangeMap<FieldId>;
	readonly movedDetaches: ChangeAtomIdRangeMap<boolean>;
	readonly rebasedRootNodes: RootNodeTable;

	/**
	 * List of unprocessed (newId, baseId) pairs encountered so far.
	 */
	readonly nodeIdPairs: [NodeId, NodeId, NodeAttachState | undefined][];
	readonly affectedBaseFields: TupleBTree<FieldIdKey, boolean>;

	/**
	 * Set of base fields which contain a node which needs to be attached in the rebased changeset.
	 */
	readonly fieldsWithUnattachedChild: Set<FieldChange>;
}

interface RebaseFieldContext {
	baseChange: FieldChange;
	newChange: FieldChange;
	rebasedChange: FieldChange;
	fieldId: FieldId;

	/**
	 * The set of node IDs in the base changeset which should be included in the rebased field,
	 * even if there is no corresponding node changeset in the new change.
	 */
	baseNodeIds: ChangeAtomIdBTree<boolean>;
}

class RebaseNodeManagerI implements RebaseNodeManager {
	public constructor(
		private readonly table: RebaseTable,
		private readonly fieldId: FieldId,
		private readonly allowInval: boolean = true,
	) {}

	public getNewChangesForBaseAttach(
		baseAttachId: ChangeAtomId,
		count: number,
	): RangeQueryResult<DetachedNodeEntry> {
		let countToProcess = count;

		const detachEntry = firstDetachIdFromAttachId(
			this.table.baseChange.rootNodes,
			baseAttachId,
			countToProcess,
		);

		countToProcess = detachEntry.length;

		const nodeEntry = rangeQueryChangeAtomIdMap(
			this.table.newChange.rootNodes.nodeChanges,
			detachEntry.value,
			countToProcess,
		);

		countToProcess = nodeEntry.length;
		const newNodeId = nodeEntry.value;

		const newRenameEntry = getFirstRenameId(
			this.table.newChange.rootNodes,
			detachEntry.value,
			countToProcess,
		);

		countToProcess = newRenameEntry.length;

		let result: RangeQueryResult<DetachedNodeEntry>;
		// eslint-disable-next-line unicorn/prefer-ternary
		if (newNodeId !== undefined || newRenameEntry.value !== undefined) {
			result = {
				...newRenameEntry,
				value: { detachId: newRenameEntry.value, nodeChange: newNodeId },
			};
		} else {
			// This handles the case where the base changeset has moved these nodes,
			// meaning they were attached in the input context of the base changeset.
			const entry = this.table.entries.getFirst(baseAttachId, countToProcess);
			result = { ...entry, value: entry.value ?? {} };
		}

		// TODO: Consider moving these two checks into a separate method so that this function has no side effects.
		if (result.value?.detachId !== undefined) {
			this.table.rebasedDetachLocations.set(
				result.value.detachId,
				result.length,
				this.fieldId,
			);
		}

		if (result.value?.nodeChange !== undefined) {
			setInChangeAtomIdMap(this.table.rebasedNodeToParent, result.value.nodeChange, {
				field: this.fieldId,
			});
		}

		return result;
	}

	public rebaseOverDetach(
		baseDetachId: ChangeAtomId,
		count: number,
		newDetachId: ChangeAtomId | undefined,
		nodeChange: NodeId | undefined,
	): void {
		let countToProcess = count;
		const attachIdEntry = firstAttachIdFromDetachId(
			this.table.baseRoots,
			baseDetachId,
			countToProcess,
		);
		const baseAttachId = attachIdEntry.value;
		countToProcess = attachIdEntry.length;

		const attachFieldEntry = getFirstFieldForAttach(
			this.table.baseChange,
			baseAttachId,
			countToProcess,
		);
		countToProcess = attachFieldEntry.length;

		const detachedMoveEntry = this.table.baseChange.rootNodes.outputDetachLocations.getFirst(
			baseAttachId,
			countToProcess,
		);
		countToProcess = detachedMoveEntry.length;

		const destinationField = attachFieldEntry.value ?? detachedMoveEntry.value;
		if (destinationField !== undefined) {
			// The base detach is part of a move (or move of detach location) in the base changeset.
			setInCrossFieldMap(this.table.entries, baseAttachId, countToProcess, {
				nodeChange,
				detachId: newDetachId,
			});

			if (nodeChange !== undefined || newDetachId !== undefined) {
				this.invalidateBaseFields([destinationField]);
			}
		}

		if (attachFieldEntry.value === undefined) {
			const getBaseOutputLocation = (
				id: ChangeAtomId,
				length: number,
			): RangeQueryResult<FieldId | undefined> => {
				let countProcessed = length;
				const renamedIdEntry = firstAttachIdFromDetachId(
					this.table.baseChange.rootNodes,
					id,
					countProcessed,
				);
				countProcessed = renamedIdEntry.length;

				const locationEntry = this.table.baseChange.rootNodes.outputDetachLocations.getFirst(
					renamedIdEntry.value,
					countProcessed,
				);
				countProcessed = locationEntry.length;

				return locationEntry.value === undefined
					? { value: this.fieldId, length: countProcessed }
					: locationEntry;
			};

			// These nodes are detached in the output context of the base changeset.
			if (nodeChange !== undefined) {
				assignRootChange(
					this.table.rebasedRootNodes,
					this.table.rebasedNodeToParent,
					baseAttachId,
					nodeChange,
					getBaseOutputLocation(baseDetachId, 1).value,
					this.table.rebaseVersion,
				);
			}

			if (newDetachId !== undefined) {
				insertRootRename(
					this.table.rebasedRootNodes,
					baseAttachId,
					newDetachId,
					undefined,
					(oldId, newId, length) =>
						this.table.newChange.rootNodes.outputDetachLocations.getFirst(newId, length),
					countToProcess,
					undefined,
					this.table.newChange.rootNodes,
					getBaseOutputLocation,
					() => fail(0xdb5 /* Unexpected rename collision */),
				);
			}
		}

		if (newDetachId !== undefined) {
			this.table.movedDetaches.set(newDetachId, countToProcess, true);
		}

		if (countToProcess < count) {
			const remainingCount = count - countToProcess;

			const nextDetachId =
				newDetachId === undefined
					? undefined
					: offsetChangeAtomId(newDetachId, countToProcess);

			this.rebaseOverDetach(
				offsetChangeAtomId(baseDetachId, countToProcess),
				remainingCount,
				nextDetachId,
				nodeChange,
			);
		}
	}

	public addDetach(id: ChangeAtomId, count: number): void {
		this.table.rebasedDetachLocations.set(id, count, this.fieldId);
	}

	public removeDetach(id: ChangeAtomId, count: number): void {
		this.table.movedDetaches.set(id, count, true);
	}

	public doesBaseAttachNodes(id: ChangeAtomId, count: number): RangeQueryResult<boolean> {
		const attachEntry = getFirstAttachField(this.table.baseChange.crossFieldKeys, id, count);
		return { value: attachEntry.value !== undefined, length: attachEntry.length };
	}

	public getBaseRename(
		id: ChangeAtomId,
		count: number,
	): RangeQueryResult<ChangeAtomId | undefined> {
		return this.table.baseChange.rootNodes.oldToNewId.getFirst(id, count);
	}

	public getNewRenameForBaseRename(
		baseRenameTo: ChangeAtomId,
		count: number,
	): RangeQueryResult<ChangeAtomId | undefined> {
		let countToProcess = count;
		const inputEntry = firstDetachIdFromAttachId(
			this.table.baseChange.rootNodes,
			baseRenameTo,
			countToProcess,
		);

		const attachEntry = getFirstAttachField(
			this.table.baseChange.crossFieldKeys,
			baseRenameTo,
			countToProcess,
		);

		countToProcess = attachEntry.length;
		if (attachEntry.value !== undefined) {
			// These nodes are attached in the output context of the base changeset.
			return { value: undefined, length: countToProcess };
		}

		countToProcess = inputEntry.length;
		const inputId = inputEntry.value;

		const moveEntry = this.table.entries.getFirst(baseRenameTo, countToProcess);

		countToProcess = moveEntry.length;
		if (moveEntry.value !== undefined) {
			return { ...moveEntry, value: moveEntry.value.detachId };
		}

		return this.table.newChange.rootNodes.oldToNewId.getFirst(inputId, countToProcess);
	}

	private invalidateBaseFields(fields: FieldId[]): void {
		if (this.allowInval) {
			for (const fieldId of fields) {
				this.table.affectedBaseFields.set(fieldIdKeyFromFieldId(fieldId), true);
			}
		}
	}
}

function rebasedFieldIdFromBaseId(table: RebaseTable, baseId: FieldId): FieldId {
	if (baseId.nodeId === undefined) {
		return baseId;
	}

	return { ...baseId, nodeId: rebasedNodeIdFromBaseNodeId(table, baseId.nodeId) };
}

function rebasedNodeIdFromBaseNodeId(table: RebaseTable, baseId: NodeId): NodeId {
	return getFromChangeAtomIdMap(table.baseToRebasedNodeId, baseId) ?? baseId;
}

function rebaseCrossFieldKeys(
	sourceTable: CrossFieldKeyTable,
	movedDetaches: ChangeAtomIdRangeMap<boolean>,
	newDetachLocations: ChangeAtomIdRangeMap<FieldId>,
): CrossFieldKeyTable {
	const rebasedTable = sourceTable.clone();
	for (const entry of movedDetaches.entries()) {
		rebasedTable.delete({ ...entry.start, target: NodeMoveType.Detach }, entry.length);
	}

	for (const entry of newDetachLocations.entries()) {
		rebasedTable.set(
			{ ...entry.start, target: NodeMoveType.Detach },
			entry.length,
			entry.value,
		);
	}

	return rebasedTable;
}

function rebaseRoots(
	change: ModularChangeset,
	base: ModularChangeset,
	affectedBaseFields: TupleBTree<FieldIdKey, boolean>,
	nodesToRebase: [newChangeset: NodeId, baseChangeset: NodeId][],
	rebasedNodeToParent: ChangeAtomIdBTree<NodeLocation>,
	rebaseVersion: RebaseVersion,
): RootNodeTable {
	const rebasedRoots = newRootTable();
	for (const renameEntry of change.rootNodes.oldToNewId.entries()) {
		rebaseRename(change.rootNodes, rebasedRoots, renameEntry, base, affectedBaseFields);
	}

	for (const [detachIdKey, nodeId] of change.rootNodes.nodeChanges.entries()) {
		const changes = base.rootNodes.nodeChanges.get(detachIdKey);
		if (changes !== undefined) {
			nodesToRebase.push([nodeId, changes]);
		}

		const detachId = makeChangeAtomId(detachIdKey[1], detachIdKey[0]);
		const attachId = firstAttachIdFromDetachId(base.rootNodes, detachId, 1).value;
		const baseAttachEntry = base.crossFieldKeys.getFirst(
			{ target: NodeMoveType.Attach, ...attachId },
			1,
		);
		if (baseAttachEntry.value === undefined) {
			const renamedDetachId = firstAttachIdFromDetachId(base.rootNodes, detachId, 1).value;
			const baseOutputDetachLocation = base.rootNodes.outputDetachLocations.getFirst(
				renamedDetachId,
				1,
			).value;

			if (baseOutputDetachLocation !== undefined) {
				affectedBaseFields.set(fieldIdKeyFromFieldId(baseOutputDetachLocation), true);
			}

			const detachLocation =
				baseOutputDetachLocation ??
				change.rootNodes.detachLocations.getFirst(detachId, 1).value;

			// Note that `baseOutputDetachLocation` may contain a node ID from the base changeset.
			// We will replace the detach location entry with the node ID from the rebased changeset in `fixupRebasedDetachLocations`
			assignRootChange(
				rebasedRoots,
				rebasedNodeToParent,
				renamedDetachId,
				nodeId,
				detachLocation,
				rebaseVersion,
			);
		} else {
			affectedBaseFields.set(fieldIdKeyFromFieldId(baseAttachEntry.value), true);
			rebasedNodeToParent.delete(detachIdKey);
		}
	}

	for (const entry of change.rootNodes.outputDetachLocations.entries()) {
		rebasedRoots.outputDetachLocations.set(entry.start, entry.length, entry.value);
	}

	return rebasedRoots;
}

function rebaseRename(
	newRoots: RootNodeTable,
	rebasedRoots: RootNodeTable,
	renameEntry: RangeMapEntry<ChangeAtomId, ChangeAtomId>,
	base: ModularChangeset,
	affectedBaseFields: TupleBTree<FieldIdKey, boolean>,
): void {
	let count = renameEntry.length;
	const baseRenameEntry = firstAttachIdFromDetachId(base.rootNodes, renameEntry.start, count);
	count = baseRenameEntry.length;

	const baseAttachEntry = base.crossFieldKeys.getFirst(
		{
			...baseRenameEntry.value,
			target: NodeMoveType.Attach,
		},
		count,
	);

	count = baseAttachEntry.length;

	const intermediateRenameEntry = newRoots.firstIntermediateRenames.getFirst(
		renameEntry.start,
		count,
	);
	count = intermediateRenameEntry.length;

	if (baseAttachEntry.value === undefined) {
		const baseOutputDetachLocation = base.rootNodes.outputDetachLocations.getFirst(
			baseRenameEntry.value,
			1,
		).value;

		const detachEntry = newRoots.detachLocations.getFirst(renameEntry.start, count);
		count = detachEntry.length;

		const detachLocation = baseOutputDetachLocation ?? detachEntry.value;

		// Note that `baseOutputDetachLocation` may contain a node ID from the base changeset.
		// We will replace the detach location entry with the node ID from the rebased changeset in `fixupRebasedDetachLocations`
		addNodeRename(
			rebasedRoots,
			baseRenameEntry.value,
			renameEntry.value,
			count,
			detachLocation,
		);

		if (intermediateRenameEntry.value !== undefined) {
			rebasedRoots.firstIntermediateRenames.set(
				baseRenameEntry.value,
				count,
				intermediateRenameEntry.value,
			);
		}
	} else {
		// The renamed nodes are attached in the input context of the rebased change.
		// This rename represents an intention to detach these nodes.
		// The rebased change should have a detach in the field where the base change attaches the nodes,
		// so we need to ensure that field is processed.
		const fieldId = normalizeFieldId(baseAttachEntry.value, base.nodeAliases);
		affectedBaseFields.set(fieldIdKeyFromFieldId(fieldId), true);

		if (intermediateRenameEntry.value !== undefined) {
			// The rebased change will detach these nodes with `intermediateRenameEntry.value` as the ID.
			// We still need a rename from that detach ID to the final output ID.
			addNodeRename(
				rebasedRoots,
				intermediateRenameEntry.value,
				renameEntry.value,
				count,
				undefined,
			);
		}
	}

	const countRemaining = renameEntry.length - count;
	if (countRemaining > 0) {
		rebaseRename(
			newRoots,
			rebasedRoots,
			{
				start: offsetChangeAtomId(renameEntry.start, count),
				value: offsetChangeAtomId(renameEntry.value, count),
				length: countRemaining,
			},
			base,
			affectedBaseFields,
		);
	}
}

/**
 * For each root detach location, replaces any node ID from the base changeset
 * with the corresponding ID in the new changeset.
 */
function fixupRebasedDetachLocations(table: RebaseTable): void {
	for (const {
		start,
		length,
		value: detachLocation,
	} of table.rebasedRootNodes.detachLocations.entries()) {
		const normalizedDetachLocation = normalizeFieldId(
			detachLocation,
			table.baseChange.nodeAliases,
		);

		if (normalizedDetachLocation.nodeId !== undefined) {
			const rebasedNodeId = getFromChangeAtomIdMap(
				table.baseToRebasedNodeId,
				normalizedDetachLocation.nodeId,
			);

			if (rebasedNodeId !== undefined) {
				table.rebasedRootNodes.detachLocations.set(start, length, {
					...normalizedDetachLocation,
					nodeId: rebasedNodeId,
				});
			}
		}
	}
}

function newDetachedEntryMap(): ChangeAtomIdRangeMap<DetachedNodeEntry> {
	return new RangeMap(offsetChangeAtomId, subtractChangeAtomIds, offsetDetachedNodeEntry);
}

function offsetDetachedNodeEntry(entry: DetachedNodeEntry, count: number): DetachedNodeEntry {
	assert(
		count <= 1 || entry.nodeChange === undefined,
		0xdb8 /* Cannot split an entry with a node change */,
	);

	return entry.detachId === undefined
		? entry
		: { ...entry, detachId: offsetChangeAtomId(entry.detachId, count) };
}

function getFirstRenameId(
	roots: RootNodeTable,
	inputRootId: ChangeAtomId,
	count: number,
): RangeQueryResult<ChangeAtomId | undefined> {
	const intermediateEntry = roots.firstIntermediateRenames.getFirst(inputRootId, count);
	if (intermediateEntry.value !== undefined) {
		return intermediateEntry;
	}

	return roots.oldToNewId.getFirst(inputRootId, count);
}
