/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import { UsageError } from "@fluidframework/telemetry-utils/internal";
import { lt } from "semver-ts";

import {
	FluidClientVersion,
	type CodecWriteOptions,
	type ICodecFamily,
} from "../../codec/index.js";
import {
	EditBuilder,
	isDetachedUpPathRoot,
	makeAnonChange,
	makeDetachedNodeId,
	newChangeAtomIdRangeMap,
	offsetChangeAtomId,
	strictRebaseValidation,
	tagChange,
	type ChangeAtomId,
	type ChangeAtomIdRangeMap,
	type ChangeDecodingContext,
	type ChangeEncodingContext,
	type ChangeFamily,
	type ChangeRebaser,
	type ChangesetLocalId,
	type DeltaDetachedNodeId,
	type DetachedNodeRange,
	type FieldKindIdentifier,
	type NormalizedFieldUpPath,
	type NormalizedUpPath,
	type ProcessChangeFn,
	type RevisionMetadataSource,
	type RevisionReplacer,
	type RevisionTag,
	type TaggedChange,
} from "../../core/index.js";
import {
	brand,
	createCoalescableRanges,
	idAllocatorFromMaxId,
	type IdAllocator,
	type Mutable,
	type RangeQueryResult,
} from "../../util/index.js";
import {
	newChangeAtomIdBTree,
	setInChangeAtomIdMap,
	type ChangeAtomIdBTree,
} from "../changeAtomIdBTree.js";
import type { TreeChunk } from "../chunked-forest/index.js";

import { composeModularChange } from "./compose.js";
import { NodeMoveType } from "./crossFieldQueries.js";
import type { FieldChangeHandler } from "./fieldChangeHandler.js";
import type { FlexFieldKind } from "./fieldKind.js";
import { genericFieldKind } from "./genericFieldKind.js";
import { invertModularChange } from "./invert.js";
import {
	newCrossFieldRangeTable,
	type CrossFieldKey,
	type CrossFieldKeyRange,
	type CrossFieldKeyTable,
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
	addNodeRename,
	debugOnlyChangesetValidator,
	firstDetachIdFromAttachId,
	getChangeHandler,
	isChangesetValid,
	makeModularChangeset,
	newRootTable,
	normalizeFieldId,
	normalizeNodeId,
	normalizeNodeLocation,
} from "./modularChangeUtils.js";
import { rebaseModularChange } from "./rebase.js";

/**
 * Implementation of ChangeFamily which delegates work in a given field to the appropriate FieldKind
 * as determined by the schema.
 */
export class ModularChangeFamily
	implements
		ChangeFamily<ModularEditBuilder, ModularChangeset, ModularChangeFamily>,
		ChangeRebaser<ModularChangeset>
{
	public static readonly emptyChange: ModularChangeset = makeModularChangeset();

	public readonly fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>;

	public readonly validator = (change: ModularChangeset): true | string => {
		return debugOnlyChangesetValidator(change, this.fieldKinds);
	};

	public constructor(
		fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
		public readonly codecs: ICodecFamily<
			ModularChangeset,
			ChangeEncodingContext,
			ChangeDecodingContext
		>,
		public readonly codecOptions: CodecWriteOptions,
	) {
		this.fieldKinds = fieldKinds;
	}

	public get rebaser(): ChangeRebaser<ModularChangeset> {
		return this;
	}

	public hasSchemaChange(_change: ModularChangeset): boolean {
		return false;
	}

	public buildProcessor(
		processFn: ProcessChangeFn<ModularChangeset, ModularChangeFamily>,
	): (change: ModularChangeset) => ModularChangeset {
		return (change: ModularChangeset) => {
			strictRebaseValidation("Malformed processor input", () =>
				isChangesetValid(change, this.fieldKinds),
			);
			const processed = processFn(change, this);
			strictRebaseValidation("Malformed processor output", () =>
				isChangesetValid(processed, this.fieldKinds),
			);
			return processed;
		};
	}

	public compose(changes: TaggedChange<ModularChangeset>[]): ModularChangeset {
		return composeModularChange(changes, this.fieldKinds);
	}

	public invert(
		change: TaggedChange<ModularChangeset>,
		isRollback: boolean,
		revisionForInvert: RevisionTag,
	): ModularChangeset {
		return invertModularChange(change, isRollback, revisionForInvert, this.fieldKinds);
	}

	public rebase(
		taggedChange: TaggedChange<ModularChangeset>,
		potentiallyConflictedOver: TaggedChange<ModularChangeset>,
		revisionMetadata: RevisionMetadataSource,
		ignoreNoChangeViolation: boolean = false,
	): ModularChangeset {
		return rebaseModularChange(
			taggedChange,
			potentiallyConflictedOver,
			revisionMetadata,
			this.fieldKinds,
			ignoreNoChangeViolation,
		);
	}

	public getRevisions(change: ModularChangeset): Set<RevisionTag | undefined> {
		if (change.revisions === undefined || change.revisions.length === 0) {
			return new Set([undefined]);
		}
		const aggregated: Set<RevisionTag | undefined> = new Set();
		for (const revInfo of change.revisions) {
			aggregated.add(revInfo.revision);
		}
		return aggregated;
	}

	public ensureCompatibility(change: ModularChangeset): ModularChangeset {
		const getInputRootId = (id: ChangeAtomId, count: number): RangeQueryResult<ChangeAtomId> =>
			firstDetachIdFromAttachId(change.rootNodes, id, count);

		return {
			...change,
			fieldChanges: this.#ensureCompatForFieldChanges(
				change.fieldChanges,
				change.rebaseVersion,
				getInputRootId,
			),
			nodeChanges: brand(
				change.nodeChanges.mapValues((nodeChange) =>
					this.#ensureCompatForNodeChangeset(nodeChange, change.rebaseVersion, getInputRootId),
				),
			),
		};
	}

	#ensureCompatForFieldChanges(
		change: FieldChangeMap,
		rebaseVersion: RebaseVersion,
		getInputRootId: (id: ChangeAtomId, count: number) => RangeQueryResult<ChangeAtomId>,
	): FieldChangeMap {
		const updated: FieldChangeMap = new Map();
		for (const [field, fieldChange] of change.entries()) {
			updated.set(
				field,
				this.#ensureCompatForFieldChange(fieldChange, rebaseVersion, getInputRootId),
			);
		}

		return updated;
	}

	#ensureCompatForFieldChange(
		change: FieldChange,
		rebaseVersion: RebaseVersion,
		getInputRootId: (id: ChangeAtomId, count: number) => RangeQueryResult<ChangeAtomId>,
	): FieldChange {
		const updatedChange = this.#getChangeHandler(change.fieldKind).ensureCompatibility(
			change.change,
			rebaseVersion,
			getInputRootId,
		);
		return { ...change, change: brand(updatedChange) };
	}

	#ensureCompatForNodeChangeset(
		change: NodeChangeset,
		rebaseVersion: RebaseVersion,
		getInputRootId: (id: ChangeAtomId, count: number) => RangeQueryResult<ChangeAtomId>,
	): NodeChangeset {
		return change.fieldChanges === undefined
			? change
			: {
					...change,
					fieldChanges: this.#ensureCompatForFieldChanges(
						change.fieldChanges,
						rebaseVersion,
						getInputRootId,
					),
				};
	}

	public changeRevision(
		change: ModularChangeset,
		replacer: RevisionReplacer,
	): ModularChangeset {
		strictRebaseValidation("Malformed changeRevision input", () =>
			isChangesetValid(change, this.fieldKinds),
		);

		const updatedFields = this.#replaceFieldMapRevisions(change.fieldChanges, replacer);
		const updatedNodes = replaceIdMapRevisions(change.nodeChanges, replacer, (nodeChangeset) =>
			this.#replaceNodeChangesetRevisions(nodeChangeset, replacer),
		);
		const updatedNodeToParent = replaceIdMapRevisions(
			change.nodeToParent,
			replacer,
			(location) =>
				replaceNodeLocationRevision(
					normalizeNodeLocation(location, change.nodeAliases),
					replacer,
				),
		);

		const updated: Mutable<ModularChangeset> = {
			...change,
			fieldChanges: updatedFields,
			nodeChanges: updatedNodes,
			nodeToParent: updatedNodeToParent,
			rootNodes: replaceRootTableRevision(change.rootNodes, replacer, change.nodeAliases),

			// We've updated all references to old node IDs, so we no longer need an alias table.
			nodeAliases: newChangeAtomIdBTree(),
			crossFieldKeys: replaceCrossFieldKeyTableRevisions(
				change.crossFieldKeys,
				replacer,
				change.nodeAliases,
			),
		};

		if (change.builds !== undefined) {
			updated.builds = replaceIdMapRevisions(change.builds, replacer);
		}

		if (change.destroys !== undefined) {
			updated.destroys = replaceIdMapRevisions(change.destroys, replacer);
		}

		if (change.refreshers !== undefined) {
			updated.refreshers = replaceIdMapRevisions(change.refreshers, replacer);
		}

		updated.revisions = [{ revision: replacer.updatedRevision }];

		strictRebaseValidation("Malformed changeRevision output", () =>
			isChangesetValid(updated, this.fieldKinds),
		);
		return updated;
	}

	#getChangeHandler(fieldKind: FieldKindIdentifier): FieldChangeHandler<unknown> {
		return getChangeHandler(this.fieldKinds, fieldKind);
	}

	#replaceNodeChangesetRevisions(
		nodeChangeset: NodeChangeset,
		replacer: RevisionReplacer,
	): NodeChangeset {
		const updated = { ...nodeChangeset };
		if (nodeChangeset.fieldChanges !== undefined) {
			updated.fieldChanges = this.#replaceFieldMapRevisions(
				nodeChangeset.fieldChanges,
				replacer,
			);
		}

		return updated;
	}

	#replaceFieldMapRevisions(
		fields: FieldChangeMap,
		replacer: RevisionReplacer,
	): FieldChangeMap {
		const updatedFields: FieldChangeMap = new Map();
		for (const [field, fieldChange] of fields) {
			const updatedFieldChange = getChangeHandler(
				this.fieldKinds,
				fieldChange.fieldKind,
			).rebaser.replaceRevisions(fieldChange.change, replacer);

			updatedFields.set(field, { ...fieldChange, change: brand(updatedFieldChange) });
		}

		return updatedFields;
	}

	public buildEditor(
		mintRevisionTag: () => RevisionTag,
		changeReceiver: (change: TaggedChange<ModularChangeset>) => void,
		rebaseVersion: RebaseVersion = 1,
	): ModularEditBuilder {
		return new ModularEditBuilder(
			this.rebaser,
			this.fieldKinds,
			changeReceiver,
			this.codecOptions,
			rebaseVersion,
		);
	}
}

function replaceCrossFieldKeyTableRevisions(
	table: CrossFieldKeyTable,
	replacer: RevisionReplacer,
	nodeAliases: ChangeAtomIdBTree<NodeId>,
): CrossFieldKeyTable {
	const updated: CrossFieldKeyTable = newCrossFieldRangeTable();
	for (const entry of table.entries()) {
		const key = entry.start;
		const updatedKey: CrossFieldKey = replacer.getUpdatedAtomId(key, entry.length);

		const field = entry.value;
		const normalizedFieldId = normalizeFieldId(field, nodeAliases);
		const updatedNodeId =
			normalizedFieldId.nodeId === undefined
				? undefined
				: replacer.getUpdatedAtomId(normalizedFieldId.nodeId);

		const updatedValue: FieldId = {
			...normalizedFieldId,
			nodeId: updatedNodeId,
		};

		updated.set(updatedKey, entry.length, updatedValue);
	}

	return updated;
}

function replaceIdMapRevisions<T>(
	map: ChangeAtomIdBTree<T>,
	replacer: RevisionReplacer,
	valueMapper: (value: T) => T = (value) => value,
): ChangeAtomIdBTree<T> {
	const updated = newChangeAtomIdBTree<T>();
	for (const [[revision, localId], value] of map.entries()) {
		const newAtom = replacer.getUpdatedAtomId({ revision, localId });
		updated.set([newAtom.revision, newAtom.localId], valueMapper(value));
	}

	return updated;
}

/**
 * Returns ranges of detached node IDs that should be in memory for the given change to be applied.
 * A removed root is relevant if any of the following is true:
 * - It is being inserted
 * - It is being restored
 * - It is being edited
 * - The ID it is associated with is being changed
 *
 * May be conservative by returning more removed roots than strictly necessary.
 *
 * Will never return IDs for non-root trees, even if they are removed.
 *
 * @param change - The change to be applied.
 */
export function relevantRemovedRoots(change: ModularChangeset): Iterable<DetachedNodeRange> {
	const rootIds: ChangeAtomIdRangeMap<boolean> = newChangeAtomIdRangeMap();
	addAttachesToSet(change, rootIds);
	addRenamesToSet(change, rootIds);

	for (const [[revision, localId]] of change.rootNodes.nodeChanges.entries()) {
		rootIds.set({ revision, localId }, 1, true);
	}

	const ranges = createCoalescableRanges<DetachedNodeRange>(
		(previous, next) =>
			previous.id.major === next.id.major &&
			previous.id.minor + previous.count === next.id.minor,
	);
	for (const { start, length } of rootIds.entries()) {
		ranges.append({ id: makeDetachedNodeId(start.revision, start.localId), count: length });
	}
	return ranges.data;
}

function addAttachesToSet(
	change: ModularChangeset,
	rootIds: ChangeAtomIdRangeMap<boolean>,
): void {
	// This includes each attach which does not have a corresponding detach.
	for (const entry of change.crossFieldKeys.entries()) {
		if (entry.start.target !== NodeMoveType.Attach) {
			continue;
		}

		for (const detachIdEntry of change.rootNodes.newToOldId.getAll(
			entry.start,
			entry.length,
		)) {
			const detachId =
				detachIdEntry.value ?? offsetChangeAtomId(entry.start, detachIdEntry.offset);
			for (const detachEntry of change.crossFieldKeys.getAll(
				{ ...detachId, target: NodeMoveType.Detach },
				detachIdEntry.length,
			)) {
				if (detachEntry.value === undefined) {
					rootIds.set(
						offsetChangeAtomId(detachId, detachEntry.offset),
						detachEntry.length,
						true,
					);
				}
			}
		}
	}
}

function addRenamesToSet(
	change: ModularChangeset,
	rootIds: ChangeAtomIdRangeMap<boolean>,
): void {
	for (const renameEntry of change.rootNodes.oldToNewId.entries()) {
		for (const detachEntry of change.crossFieldKeys.getAll(
			{ ...renameEntry.start, target: NodeMoveType.Detach },
			renameEntry.length,
		)) {
			// We only want to include renames of nodes which are detached in the input context of the changeset.
			// So if there is a detach for the node, the rename is not relevant.
			if (detachEntry.value === undefined) {
				rootIds.set(
					offsetChangeAtomId(renameEntry.start, detachEntry.offset),
					detachEntry.length,
					true,
				);
			}
		}
	}
}

/**
 * Adds any refreshers missing from the provided change that are relevant to the change and
 * removes any refreshers from the provided change that are not relevant to the change.
 *
 * @param change - The change that possibly has missing or superfluous refreshers. Not mutated by this function.
 * @param getDetachedNodes - Retrieves a nonempty prefix of the requested detached node IDs.
 * The returned length must not exceed the requested count.
 * A defined value transfers one owned chunk reference, whose top-level length must equal the returned length.
 * An undefined value identifies a missing prefix.
 * @param removedRoots - The set of removed roots that should be in memory for the given change to be applied.
 * Can be retrieved by calling {@link relevantRemovedRoots}.
 * @param requireRefreshers - when true, this function enforces that all relevant removed roots have a
 * corresponding build or refresher.
 */
export function updateRefreshers(
	change: ModularChangeset,
	getDetachedNodes: (
		id: DeltaDetachedNodeId,
		count: number,
	) => RangeQueryResult<TreeChunk | undefined>,
	removedRoots: Iterable<DetachedNodeRange>,
	requireRefreshers: boolean = true,
): ModularChangeset {
	const refreshers = newChangeAtomIdBTree<TreeChunk>();
	const coveredRoots = newChangeAtomIdRangeMap<boolean>();

	if (change.builds !== undefined) {
		for (const [[revision, id], chunk] of change.builds.entries()) {
			coveredRoots.set({ revision, localId: id }, chunk.topLevelLength, true);
		}
	}

	for (const { id, count } of removedRoots) {
		let offset = 0;
		while (offset < count) {
			const start = {
				revision: id.major,
				localId: brand<ChangesetLocalId>(id.minor + offset),
			};
			const covered = coveredRoots.getFirst(start, count - offset);
			if (covered.value !== undefined) {
				// Builds and earlier queries already cover this prefix.
				offset += covered.length;
				continue;
			}

			const { value: nodes, length } = getDetachedNodes(
				makeDetachedNodeId(start.revision, start.localId),
				covered.length,
			);
			assert(
				Number.isSafeInteger(length) && length > 0 && length <= covered.length,
				"Detached nodes must cover a nonempty prefix of the requested range",
			);
			if (nodes === undefined) {
				assert(!requireRefreshers, 0x8cd /* detached node should exist */);
			} else {
				assert(
					nodes.topLevelLength === length,
					"Refresher chunk length must match its detached node ID range",
				);
				refreshers.set([start.revision, start.localId], nodes);
			}
			coveredRoots.set(start, length, true);
			offset += length;
		}
	}

	return makeModularChangeset({
		...change,
		maxId: change.maxId,
		refreshers,
	});
}

export class ModularEditBuilder extends EditBuilder<ModularChangeset> {
	private transactionDepth: number = 0;
	private idAllocator: IdAllocator;
	private readonly codecOptions: CodecWriteOptions;
	public readonly rebaseVersion: RebaseVersion;

	public constructor(
		private readonly rebaser: ChangeRebaser<ModularChangeset>,
		private readonly fieldKinds: ReadonlyMap<FieldKindIdentifier, FlexFieldKind>,
		changeReceiver: (change: TaggedChange<ModularChangeset>) => void,
		codecOptions: CodecWriteOptions,
		rebaseVersionOverride?: RebaseVersion,
	) {
		super((change: TaggedChange<ModularChangeset>) => {
			strictRebaseValidation("Malformed built change", () =>
				isChangesetValid(change.change, fieldKinds),
			);
			changeReceiver(change);
		});
		this.idAllocator = idAllocatorFromMaxId();
		this.codecOptions = codecOptions;
		// TODO: make this dependent on the CodecWriteOptions
		this.rebaseVersion = rebaseVersionOverride ?? 1;
	}

	public override enterTransaction(): void {
		this.transactionDepth += 1;
		if (this.transactionDepth === 1) {
			this.idAllocator = idAllocatorFromMaxId();
		}
	}

	public override exitTransaction(): void {
		assert(this.transactionDepth > 0, 0x5b9 /* Cannot exit inexistent transaction */);
		this.transactionDepth -= 1;
		if (this.transactionDepth === 0) {
			this.idAllocator = idAllocatorFromMaxId();
		}
	}

	/**
	 * Builds a new tree to use in an edit.
	 *
	 * @param firstId - The ID to associate with the first node
	 * @param content - The node(s) to build.
	 * @param revision - The revision to use for the build.
	 * @returns A description of the edit that can be passed to `submitChanges`.
	 * The returned object may contain an owning reference to the given TreeChunk.
	 */
	public buildTrees(
		firstId: ChangesetLocalId,
		content: TreeChunk,
		revision: RevisionTag,
	): GlobalEditDescription {
		if (content.topLevelLength === 0) {
			return { type: "global", revision };
		}

		// This content will be added to a GlobalEditDescription whose lifetime exceeds the scope of this function.
		content.referenceAdded();

		const builds = newChangeAtomIdBTree<TreeChunk>();
		builds.set([revision, firstId], content);

		return {
			type: "global",
			builds,
			revision,
		};
	}

	/**
	 * Adds a change to the edit builder
	 * @param field - the field which is being edited
	 * @param fieldKind - the kind of the field
	 * @param change - the change to the field
	 * @param revision - the revision of the change
	 */
	public submitChange(
		field: NormalizedFieldUpPath,
		fieldKind: FieldKindIdentifier,
		change: FieldChangeset,
		revision: RevisionTag,
	): void {
		const localCrossFieldKeys = getChangeHandler(this.fieldKinds, fieldKind).getCrossFieldKeys(
			change,
		);

		const modularChange = buildModularChangesetFromField({
			rebaseVersion: this.rebaseVersion,
			path: field,
			fieldChange: { fieldKind, change },
			nodeChanges: newChangeAtomIdBTree(),
			nodeToParent: newChangeAtomIdBTree(),
			crossFieldKeys: newCrossFieldRangeTable(),
			rootNodes: newRootTable(),
			idAllocator: this.idAllocator,
			localCrossFieldKeys,
			revision,
		});
		this.applyChange(tagChange(modularChange, revision));
	}

	public submitChanges(changes: EditDescription[], revision: RevisionTag): void {
		const modularChange = this.buildChanges(changes);
		this.applyChange(tagChange(modularChange, revision));
	}

	public buildChanges(
		changes: EditDescription[],
		maxIdOpt?: ChangesetLocalId,
	): ModularChangeset {
		const fieldEdits = changes.filter(
			(change): change is FieldEditDescription => change.type === "field",
		);
		const [fieldEdit] = fieldEdits;
		if (
			fieldEdits.length === 1 &&
			fieldEdit !== undefined &&
			changes.every((change) => change.type === "field" || (change.renames ?? []).length === 0)
		) {
			// With one field edit, there is nothing to compose: the changeset is built from that edit,
			// together with the content the other edits build.
			const editRevisions: Set<RevisionTag> = new Set();
			const builds = newChangeAtomIdBTree<TreeChunk>();
			for (const change of changes) {
				editRevisions.add(change.revision);
				if (change.type === "global") {
					for (const [key, chunk] of change.builds?.entries() ?? []) {
						// As in composition, the earliest build of an ID is kept.
						if (!builds.has(key)) {
							builds.set(key, chunk);
						}
					}
				}
			}
			const fieldChange: Mutable<ModularChangeset> = buildModularChangesetFromField({
				rebaseVersion: this.rebaseVersion,
				path: fieldEdit.field,
				fieldChange: { fieldKind: fieldEdit.fieldKind, change: fieldEdit.change },
				nodeChanges: newChangeAtomIdBTree(),
				nodeToParent: newChangeAtomIdBTree(),
				crossFieldKeys: newCrossFieldRangeTable(),
				rootNodes: newRootTable(),
				idAllocator: this.idAllocator,
				localCrossFieldKeys: getChangeHandler(
					this.fieldKinds,
					fieldEdit.fieldKind,
				).getCrossFieldKeys(fieldEdit.change),
				revision: fieldEdit.revision,
			});
			if (builds.size > 0) {
				fieldChange.builds = builds;
			}
			fieldChange.revisions = [...editRevisions].map((revision) => ({ revision }));
			const singleMaxId: ChangesetLocalId = maxIdOpt ?? brand(this.idAllocator.getMaxId());
			if (singleMaxId >= 0) {
				fieldChange.maxId = singleMaxId;
			}
			return fieldChange;
		}
		const revisions: Set<RevisionTag> = new Set();
		const changeMaps = changes.map((change) => {
			revisions.add(change.revision);
			return makeAnonChange(
				change.type === "global"
					? makeModularChangeset({
							rebaseVersion: this.rebaseVersion,
							maxId: this.idAllocator.getMaxId(),
							builds: change.builds,
							rootNodes: renameTableFromRenameDescriptions(change.renames ?? []),
							revisions: [{ revision: change.revision }],
						})
					: buildModularChangesetFromField({
							rebaseVersion: this.rebaseVersion,
							path: change.field,
							fieldChange: {
								fieldKind: change.fieldKind,
								change: change.change,
							},
							nodeChanges: newChangeAtomIdBTree(),
							nodeToParent: newChangeAtomIdBTree(),
							crossFieldKeys: newCrossFieldRangeTable(),
							rootNodes: newRootTable(),
							idAllocator: this.idAllocator,
							localCrossFieldKeys: getChangeHandler(
								this.fieldKinds,
								change.fieldKind,
							).getCrossFieldKeys(change.change),
							revision: change.revision,
						}),
			);
		});
		const revInfo = [...revisions].map((revision) => ({ revision }));
		const composedChange: Mutable<ModularChangeset> = {
			...this.rebaser.compose(changeMaps),
			revisions: revInfo,
		};

		const maxId: ChangesetLocalId = maxIdOpt ?? brand(this.idAllocator.getMaxId());
		if (maxId >= 0) {
			composedChange.maxId = maxId;
		}
		return composedChange;
	}

	public generateId(count?: number): ChangesetLocalId {
		return brand(this.idAllocator.allocate(count));
	}

	public addNodeExistsConstraint(path: NormalizedUpPath, revision: RevisionTag): void {
		const nodeChange: NodeChangeset = {
			nodeExistsConstraint: { violated: false },
		};

		this.applyChange(
			tagChange(
				buildModularChangesetFromNode({
					rebaseVersion: this.rebaseVersion,
					path,
					nodeChange,
					nodeChanges: newChangeAtomIdBTree(),
					nodeToParent: newChangeAtomIdBTree(),
					crossFieldKeys: newCrossFieldRangeTable(),
					rootNodes: newRootTable(),
					idAllocator: this.idAllocator,
					revision,
				}),
				revision,
			),
		);
	}

	public addNodeExistsConstraintOnRevert(path: NormalizedUpPath, revision: RevisionTag): void {
		const nodeChange: NodeChangeset = {
			nodeExistsConstraintOnRevert: { violated: false },
		};

		this.applyChange(
			tagChange(
				buildModularChangesetFromNode({
					rebaseVersion: this.rebaseVersion,
					path,
					nodeChange,
					nodeChanges: newChangeAtomIdBTree(),
					nodeToParent: newChangeAtomIdBTree(),
					crossFieldKeys: newCrossFieldRangeTable(),
					rootNodes: newRootTable(),
					idAllocator: this.idAllocator,
					revision,
				}),
				revision,
			),
		);
	}

	public addNoChangeConstraint(revision: RevisionTag): void {
		if (lt(this.codecOptions.minVersionForCollab, FluidClientVersion.v2_80)) {
			throw new UsageError(
				`No change constraints require min client version of at least ${FluidClientVersion.v2_80}`,
			);
		}

		const changeset = makeModularChangeset({
			rebaseVersion: this.rebaseVersion,
			maxId: -1,
			noChangeConstraint: { violated: false },
		});

		this.applyChange(tagChange(changeset, revision));
	}

	public addNoChangeConstraintOnRevert(revision: RevisionTag): void {
		if (lt(this.codecOptions.minVersionForCollab, FluidClientVersion.v2_80)) {
			throw new UsageError(
				`No change constraints require min client version of at least ${FluidClientVersion.v2_80}`,
			);
		}

		const changeset = makeModularChangeset({
			rebaseVersion: this.rebaseVersion,
			maxId: -1,
			noChangeConstraintOnRevert: { violated: false },
		});

		this.applyChange(tagChange(changeset, revision));
	}
}

export function buildModularChangesetFromField(props: {
	rebaseVersion: RebaseVersion;
	path: NormalizedFieldUpPath;
	fieldChange: FieldChange;
	nodeChanges: ChangeAtomIdBTree<NodeChangeset>;
	nodeToParent: ChangeAtomIdBTree<NodeLocation>;
	crossFieldKeys: CrossFieldKeyTable;
	rootNodes: RootNodeTable;
	localCrossFieldKeys?: CrossFieldKeyRange[];
	revision: RevisionTag;
	idAllocator?: IdAllocator;
	childId?: NodeId;
}): ModularChangeset {
	const {
		rebaseVersion,
		path,
		fieldChange,
		nodeChanges,
		nodeToParent,
		crossFieldKeys,
		rootNodes,
		idAllocator = idAllocatorFromMaxId(),
		localCrossFieldKeys = [],
		childId,
		revision,
	} = props;
	const fieldChanges: FieldChangeMap = new Map([[path.field, fieldChange]]);

	if (path.parent === undefined) {
		const field = { nodeId: undefined, field: path.field };
		for (const { key, count } of localCrossFieldKeys) {
			crossFieldKeys.set(key, count, field);
		}

		if (childId !== undefined) {
			setInChangeAtomIdMap(nodeToParent, childId, {
				field: {
					nodeId: undefined,
					field: path.field,
				},
			});
		}

		return makeModularChangeset({
			rebaseVersion,
			fieldChanges,
			nodeChanges,
			nodeToParent,
			crossFieldKeys,
			rootNodes,
			maxId: idAllocator.getMaxId(),
			revisions: [{ revision }],
		});
	}

	const nodeChangeset: NodeChangeset = {
		fieldChanges,
	};

	const parentId: NodeId = { localId: brand(idAllocator.allocate()), revision };
	const fieldId = { nodeId: parentId, field: path.field };

	for (const { key, count } of localCrossFieldKeys) {
		crossFieldKeys.set(key, count, { nodeId: parentId, field: path.field });
	}

	if (childId !== undefined) {
		setInChangeAtomIdMap(nodeToParent, childId, {
			field: fieldId,
		});
	}

	return buildModularChangesetFromNode({
		rebaseVersion,
		path: path.parent,
		nodeChange: nodeChangeset,
		nodeChanges,
		nodeToParent,
		crossFieldKeys,
		rootNodes,
		idAllocator,
		revision,
		nodeId: parentId,
	});
}

function buildModularChangesetFromNode(props: {
	rebaseVersion: RebaseVersion;
	path: NormalizedUpPath;
	nodeChange: NodeChangeset;
	nodeChanges: ChangeAtomIdBTree<NodeChangeset>;
	nodeToParent: ChangeAtomIdBTree<NodeLocation>;
	crossFieldKeys: CrossFieldKeyTable;
	rootNodes: RootNodeTable;
	idAllocator: IdAllocator;
	revision: RevisionTag;
	nodeId?: NodeId;
}): ModularChangeset {
	const {
		path,
		idAllocator,
		revision,
		nodeChanges,
		nodeChange,
		nodeId = { localId: brand(idAllocator.allocate()), revision },
	} = props;
	setInChangeAtomIdMap(nodeChanges, nodeId, nodeChange);

	if (isDetachedUpPathRoot(path)) {
		const rootId: ChangeAtomId = {
			revision: path.detachedNodeId.major,
			localId: brand(path.detachedNodeId.minor),
		};

		props.rootNodes.nodeChanges.set(
			[path.detachedNodeId.major, brand(path.detachedNodeId.minor)],
			nodeId,
		);

		setInChangeAtomIdMap(props.nodeToParent, nodeId, {
			root: rootId,
		});

		return makeModularChangeset({
			rebaseVersion: props.rebaseVersion,
			rootNodes: props.rootNodes,
			nodeChanges: props.nodeChanges,
			nodeToParent: props.nodeToParent,
			crossFieldKeys: props.crossFieldKeys,
			maxId: props.idAllocator.getMaxId(),
			revisions: [{ revision: props.revision }],
		});
	} else {
		const fieldChangeset = genericFieldKind.changeHandler.editor.buildChildChanges([
			[path.parentIndex, nodeId],
		]);

		const fieldChange: FieldChange = {
			fieldKind: genericFieldKind.identifier,
			change: fieldChangeset,
		};

		return buildModularChangesetFromField({
			...props,
			path: { parent: path.parent, field: path.parentField },
			fieldChange,
			localCrossFieldKeys: [],
			childId: nodeId,
		});
	}
}

export interface FieldEditDescription {
	type: "field";
	field: NormalizedFieldUpPath;
	fieldKind: FieldKindIdentifier;
	change: FieldChangeset;
	revision: RevisionTag;
}

export interface GlobalEditDescription {
	type: "global";
	revision: RevisionTag;
	builds?: ChangeAtomIdBTree<TreeChunk>;
	renames?: RenameDescription[];
}

export interface RenameDescription {
	count: number;
	oldId: ChangeAtomId;
	newId: ChangeAtomId;
	detachLocation: FieldId | undefined;
}

function renameTableFromRenameDescriptions(renames: RenameDescription[]): RootNodeTable {
	const table = newRootTable();
	for (const rename of renames) {
		addNodeRename(table, rename.oldId, rename.newId, rename.count, rename.detachLocation);
	}

	return table;
}

export type EditDescription = FieldEditDescription | GlobalEditDescription;

function replaceNodeLocationRevision(
	location: NodeLocation,
	replacer: RevisionReplacer,
): NodeLocation {
	return location.field === undefined
		? { root: replacer.getUpdatedAtomId(location.root) }
		: { field: replaceFieldIdRevision(location.field, replacer) };
}

function replaceFieldIdRevision(fieldId: FieldId, replacer: RevisionReplacer): FieldId {
	if (fieldId.nodeId === undefined) {
		return fieldId;
	}

	return {
		...fieldId,
		nodeId: replacer.getUpdatedAtomId(fieldId.nodeId),
	};
}

function replaceRootTableRevision(
	table: RootNodeTable,
	replacer: RevisionReplacer,
	nodeAliases: ChangeAtomIdBTree<NodeId>,
): RootNodeTable {
	const oldToNewId = table.oldToNewId.mapEntries(
		(id) => replacer.getUpdatedAtomId(id),
		(id) => replacer.getUpdatedAtomId(id),
	);

	const newToOldId = table.newToOldId.mapEntries(
		(id) => replacer.getUpdatedAtomId(id),
		(id) => replacer.getUpdatedAtomId(id),
	);

	const firstIntermediateRenames = table.firstIntermediateRenames.mapEntries(
		(id) => replacer.getUpdatedAtomId(id),
		(id) => replacer.getUpdatedAtomId(id),
	);

	const nodeChanges: ChangeAtomIdBTree<NodeId> = replaceIdMapRevisions(
		table.nodeChanges,
		replacer,
		(nodeId) => replacer.getUpdatedAtomId(normalizeNodeId(nodeId, nodeAliases)),
	);

	const detachLocations = table.detachLocations.mapEntries(
		(id) => replacer.getUpdatedAtomId(id),
		(fieldId) => replaceFieldIdRevision(normalizeFieldId(fieldId, nodeAliases), replacer),
	);

	const outputDetachLocations = table.outputDetachLocations.mapEntries(
		(id) => replacer.getUpdatedAtomId(id),
		(fieldId) => replaceFieldIdRevision(normalizeFieldId(fieldId, nodeAliases), replacer),
	);

	return {
		oldToNewId,
		newToOldId,
		firstIntermediateRenames,
		nodeChanges,
		detachLocations,
		outputDetachLocations,
	};
}
