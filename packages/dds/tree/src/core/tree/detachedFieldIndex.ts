/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, oob } from "@fluidframework/core-utils/internal";
import {
	type IdAllocator,
	type RangeQueryResult,
	MapOfSets,
	RangeMap,
	areAdjacentIntegerRanges,
	brand,
	createCoalescableRanges,
	idAllocatorFromMaxId,
} from "../../util/index.js";
import type { RevisionTag } from "../rebase/index.js";
import type { FieldKey } from "../schema-stored/index.js";

import type * as Delta from "./delta.js";
import type {
	DetachedFieldIndexRecord,
	DetachedFieldSummaryData,
	DetachedFieldSummary,
	DetachedNodeLocation,
	DetachedNodeRange,
	ForestRootId,
} from "./detachedFieldIndexTypes.js";
import { makeDetachedNodeId, offsetDetachId, subtractDetachedNodeId } from "./deltaUtil.js";
import type { Range } from "./pathTree.js";

/**
 * Readonly view of the detached-node identity and forest-location mapping described by {@link DetachedFieldIndex}.
 * Queries use either detached node IDs or forest field IDs and node indices; these are distinct coordinate systems.
 */
export interface ReadOnlyDetachedFieldIndex {
	/**
	 * Creates a deep clone of this `DetachedFieldIndex`.
	 */
	clone(): DetachedFieldIndex;

	/**
	 * Returns a field key for the given ID.
	 * This does not save the field key on the index. To do so, call {@link DetachedFieldIndex.createRange}.
	 */
	toFieldKey(id: ForestRootId): FieldKey;

	/**
	 * Returns the forest field ID and node index for a detached node ID, or undefined if the ID is unknown.
	 * Use this when the caller expects that the ID might not be registered.
	 */
	tryGetLocation(id: Delta.DetachedNodeId): DetachedNodeLocation | undefined;

	/**
	 * Returns the forest field ID and node index for a detached node ID. Fails if the ID is unknown.
	 * Use this when a missing ID should throw.
	 */
	getLocation(id: Delta.DetachedNodeId): DetachedNodeLocation;

	/**
	 * Returns the number of nodes in a registered forest field, including nonconsecutive ID runs.
	 * Fails if the field is unknown.
	 */
	getFieldLength(root: ForestRootId): number;

	/**
	 * Returns the maximal prefix of the query at consecutive node indices in one forest field,
	 * or the maximal missing prefix if the first ID is unknown.
	 * Lifetime boundaries do not split the result.
	 * Within a present prefix, incrementing the detached node ID's minor component increments the node index by the same amount.
	 * @param id - The first detached node ID to query.
	 * @param count - The number of detached node IDs to query. Must be a positive integer.
	 */
	getFirst(
		id: Delta.DetachedNodeId,
		count: number,
	): RangeQueryResult<DetachedNodeLocation | undefined>;

	/**
	 * Returns runs of detached node IDs for a range of node indices in a forest field, in field order.
	 * Empty intervals return an empty array without validating the field or bounds.
	 * Nonempty intervals fail for unknown fields, out-of-bounds intervals, or untracked nodes.
	 * Run lengths sum to the interval's length, and adjacent runs with consecutive detached node IDs are combined.
	 */
	getFieldRanges(root: ForestRootId, range: Range): readonly DetachedNodeRange[];

	/**
	 * Enumerates the detached nodes tracked by this index as range records.
	 *
	 * @returns Records that cover every tracked node exactly once, in unspecified order.
	 *
	 * @remarks
	 * Each record maps consecutive detached node IDs to consecutive node indices within one forest field.
	 * All nodes in a record have the same latest relevant revision.
	 * A record need not cover the entire field.
	 *
	 * Enumeration is lazy. Do not mutate the index during enumeration.
	 * To access nodes after mutations that can change their locations, retain their detached node IDs
	 * and resolve their locations again with {@link ReadOnlyDetachedFieldIndex.getLocation}.
	 *
	 * Use {@link expandDetachedFieldRanges} to enumerate individual nodes.
	 */
	ranges(): Iterable<DetachedFieldIndexRecord>;
}

/**
 * Restores the originating DetachedFieldIndex to the state it was in when the checkpoint was created.
 * Can be invoked multiple times.
 */
export type DetachedFieldIndexCheckpoint = () => void;

/**
 * A point a {@link DetachedFieldIndex} can be restored to, made by {@link DetachedFieldIndex.createRestorePoint}.
 * @remarks
 * Restore points form a stack: each must be released, and restored at most when it is the newest open one.
 */
export interface DetachedFieldIndexRestorePoint {
	/**
	 * Restores the index to the state it was in when this restore point was created.
	 * This restore point stays open, and can be restored again.
	 */
	restore(): void;
	/**
	 * Closes this restore point. It can no longer be restored.
	 */
	release(): void;
}

/**
 * Tracks the identities, forest locations, and retention revisions of detached root nodes.
 * @remarks
 * A detached node ID combines an optional revision (`major`) with a node identifier scoped to that revision (`minor`).
 * A forest location is a field ID (`root`) and a zero-based node index within that field (`index`).
 * The field ID identifies the entire detached field, not an individual node or chunk.
 * {@link toFieldKey} converts it to the key used by forest visitors and cursors.
 *
 * A range record starting at `id`, with location `(root, index)` and length `count`,
 * maps each `{ major: id.major, minor: id.minor + offset }` to `(root, index + offset)` for `0 <= offset < count`.
 * Every node in a tracked field has exactly one detached node ID, and the records for that field cover its node indices without gaps or overlaps.
 * The index tracks only registered detached fields, not the document's root field or descendants within the detached subtrees.
 *
 * {@link createRange} reserves one new field ID and registers the whole field as one consecutive ID range starting at node index zero.
 * Removing nodes compacts the remaining field indices without renumbering surviving detached node IDs.
 * Consequently, a field can contain several ID runs, such as `[a, d, e]` after removing `[b, c]` from `[a, b, c, d, e]`.
 * Note that those IDs are actually represented as runs.
 * Concretely, this kind of thing can occur in the following user scenario: client A removes 5 nodes from a field,
 * and client B concurrently removes 2 of the nodes in the middle of that range. A's edit is applied first, followed by B's rebased edit.
 * Each edit allocates a new detached field for the removed nodes.
 * The detached field index after A's edit conceptually associates forest location "detachedFieldA" with minor ids [0, 1, 2, 3, 4].
 * This is represented with the range `[{ major: revisionA, minor: 0, count: 5 }]`.
 * B's edit then associates forest location "detachedFieldB" with `[{ major: B, minor: 0, count: 2 }]`, and also updates "detachedFieldA"'s mapping to
 * `[{ major: A, minor: 0, count: 1 }, { major: A, minor: 3, count: 2 }]`
 *
 * Updating retention revisions can also split records without moving nodes.
 * Range records are bookkeeping boundaries, not forest chunk boundaries.
 *
 * This index owns neither forest content nor chunk references and never edits the forest.
 * Callers coordinate forest edits with matching index updates; saved forest locations must be resolved again after edits that can move nodes.
 * This index supports ranges independently of how callers create forest fields.
 * Serialization codecs enforce their own format restrictions.
 *
 * @privateRemarks
 * This range design aims to make DetachedFieldIndex's asymptotics depend on number of edits in the collab window (counting e.g. squashed transactions of many edits as multiple edits rather than 1)
 * rather than the number of nodes edited. It is an improvement over previous implementations that required unique forest ids for each detached node.
 */
export class DetachedFieldIndex implements ReadOnlyDetachedFieldIndex {
	/**
	 * A mapping from detached node IDs to forest locations.
	 * Values are offset to the queried node's index within its forest field.
	 */
	private readonly detachedNodeToField = new RangeMap<
		Delta.DetachedNodeId,
		DetachedNodeLocation
	>(offsetDetachId, subtractDetachedNodeId, (location, offset) => ({
		root: location.root,
		index: location.index + offset,
	}));

	/**
	 * The contents of each tracked forest field, described by concatenating its immutable runs in array order.
	 * The runs are in node-index order and cover the field without gaps.
	 *
	 * @remarks
	 * This reverse mapping supports {@link getFieldRanges} and identifies the IDs whose locations in
	 * {@link detachedNodeToField} must shift when earlier nodes are removed from a field.
	 */
	private readonly fieldToRanges = new Map<
		ForestRootId,
		readonly DetachedFieldIndexRecord[]
	>();

	/**
	 * A map from revisions to all detached spans for which the revision is the latest relevant revision.
	 * See {@link DetachedFieldIndexRecord.latestRelevantRevision}.
	 *
	 * @remarks
	 * These sets contain the same immutable record instances as {@link fieldToRanges}.
	 * `#replaceField` removes those instances before inserting their replacements; queries return copies.
	 *
	 * undefined revisions are tolerated but any roots not associated with a revision must be disposed manually
	 */
	private readonly latestRelevantRevisionToFields = new MapOfSets<
		RevisionTag | undefined,
		DetachedFieldIndexRecord
	>();

	/**
	 * The process for loading `DetachedFieldIndex` data from a summary is split into two steps:
	 * 1. Call {@link loadData}
	 * 2. Call {@link setRevisionsForLoadedData}
	 *
	 * This flag is only set to `false` after calling `loadData` and is set back to `true` after calling `setRevisionsForLoadedData`.
	 * This helps ensure that `setRevisionsForLoadedData` is only called after `loadData` and only called once.
	 */
	private isFullyLoaded = true;

	/**
	 * Records which undo the changes made to the index since the oldest open restore point, oldest first,
	 * or undefined if no restore point is open (see {@link DetachedFieldIndex.createRestorePoint}).
	 */
	#undoLog: (() => void)[] | undefined;

	/**
	 * The positions in {@link DetachedFieldIndex.#undoLog} at which the open restore points start.
	 */
	readonly #restorePointStarts: number[] = [];

	/**
	 * Whether the index is being restored to a restore point, in which case its changes are not recorded.
	 */
	#restoring = false;

	/**
	 * The record in {@link DetachedFieldIndex.#undoLog} which restores the order of the fields in {@link DetachedFieldIndex.fieldToRanges}, if any.
	 * @remarks
	 * One such record, made after the newest open restore point started, is enough to undo the removal of any number of fields:
	 * the records of later changes are undone first.
	 */
	#fieldOrderRestore: { readonly index: number; readonly undo: () => void } | undefined;

	/**
	 * @param name - A name for the index, used as a prefix for the generated field keys.
	 * @param rootIdAllocator - An ID allocator used to generate unique field keys.
	 */
	public constructor(
		private readonly name: string,
		private rootIdAllocator: IdAllocator<ForestRootId>,
	) {}

	public clone(): DetachedFieldIndex {
		const clone = new DetachedFieldIndex(
			this.name,
			idAllocatorFromMaxId(this.rootIdAllocator.getMaxId()) as IdAllocator<ForestRootId>,
		);
		clone.#copyFrom(this);
		return clone;
	}

	/**
	 * Creates a restorable checkpoint of the current state of the DetachedFieldIndex.
	 */
	public createCheckpoint(): DetachedFieldIndexCheckpoint {
		const clone = this.clone();
		return () => {
			this.#copyFrom(clone);
		};
	}

	#copyFrom(source: DetachedFieldIndex): void {
		this.purge();
		for (const [root, records] of source.fieldToRanges) {
			this.#replaceField(
				root,
				records.map((record) => ({ ...record, id: { ...record.id } })),
			);
		}
		this.rootIdAllocator = idAllocatorFromMaxId(
			source.rootIdAllocator.getMaxId(),
		) as IdAllocator<ForestRootId>;
		this.isFullyLoaded = source.isFullyLoaded;
	}

	/**
	 * Creates a point which the index can be restored to, which must be released when no longer needed.
	 * @remarks
	 * Unlike {@link DetachedFieldIndex.createCheckpoint}, this does not copy the index:
	 * while a restore point is open, each change to the index records how to undo it,
	 * so the cost is proportional to the changes made, not to the size of the index.
	 * Restore points form a stack (see {@link DetachedFieldIndexRestorePoint}).
	 */
	public createRestorePoint(): DetachedFieldIndexRestorePoint {
		const log = (this.#undoLog ??= []);
		const start = log.length;
		const maxId = this.rootIdAllocator.getMaxId();
		this.#restorePointStarts.push(start);
		let open = true;
		return {
			restore: () => {
				assert(open, "A released restore point cannot be restored");
				const current = this.#undoLog;
				assert(
					current !== undefined && current.length >= start,
					"Restore points must be restored in the reverse order of their creation",
				);
				this.#restoring = true;
				try {
					for (let index = current.length - 1; index >= start; index--) {
						(current[index] ?? oob())();
					}
				} finally {
					this.#restoring = false;
				}
				current.length = start;
				this.rootIdAllocator = idAllocatorFromMaxId(maxId) as IdAllocator<ForestRootId>;
			},
			release: () => {
				assert(open, "A restore point can only be released once");
				open = false;
				const starts = this.#restorePointStarts;
				starts.splice(starts.lastIndexOf(start), 1);
				if (starts.length === 0) {
					this.#undoLog = undefined;
					this.#fieldOrderRestore = undefined;
				}
			},
		};
	}

	/**
	 * The log to record how to undo a change to the index in, or undefined if the change need not be recorded.
	 */
	#recordingLog(): (() => void)[] | undefined {
		return this.#restoring ? undefined : this.#undoLog;
	}

	/**
	 * Records how to undo {@link DetachedFieldIndex.#replaceField}, while a restore point is open.
	 */
	#recordFieldChange(root: ForestRootId, records: readonly DetachedFieldIndexRecord[]): void {
		const log = this.#recordingLog();
		if (log === undefined) {
			return;
		}
		const previous = this.fieldToRanges.get(root);
		if (previous === undefined) {
			if (records.length > 0) {
				log.push(() => this.#replaceField(root, []));
			}
		} else {
			if (records.length === 0) {
				// The field is removed from `fieldToRanges`, so its position there must be restored too.
				this.#recordFieldOrder(log);
			}
			log.push(() => this.#replaceField(root, previous));
		}
	}

	/**
	 * Records how to restore the order of the fields in {@link DetachedFieldIndex.fieldToRanges}, which summaries follow,
	 * unless that is already recorded since the newest open restore point started.
	 * @remarks
	 * Recording the order for each removed field would make removing many fields quadratic.
	 */
	#recordFieldOrder(log: (() => void)[]): void {
		const restore = this.#fieldOrderRestore;
		const newestStart = Math.max(...this.#restorePointStarts);
		if (
			restore !== undefined &&
			restore.index >= newestStart &&
			log[restore.index] === restore.undo
		) {
			return;
		}
		const roots = [...this.fieldToRanges.keys()];
		const undo = (): void => {
			// The records of later changes have been undone, so the same fields are present, possibly in a different order.
			const fields = new Map(this.fieldToRanges);
			assert(fields.size === roots.length, "Restored fields must match the recorded fields");
			this.fieldToRanges.clear();
			for (const root of roots) {
				this.fieldToRanges.set(root, fields.get(root) ?? oob());
			}
		};
		this.#fieldOrderRestore = { index: log.length, undo };
		log.push(undo);
	}

	/**
	 * Records how to undo a change to the index which clears it, while a restore point is open.
	 */
	#recordWholeIndexChange(): void {
		const log = this.#recordingLog();
		if (log === undefined) {
			return;
		}
		const fields = [...this.fieldToRanges];
		const isFullyLoaded = this.isFullyLoaded;
		log.push(() => {
			this.purge();
			for (const [root, records] of fields) {
				this.#replaceField(root, records);
			}
			this.isFullyLoaded = isFullyLoaded;
		});
	}

	public *ranges(): Iterable<DetachedFieldIndexRecord> {
		for (const records of this.fieldToRanges.values()) {
			for (const { id, latestRelevantRevision, ...range } of records) {
				// Copy the record and its ID to avoid exposing index-owned objects.
				// The conditional only omits the optional revision property when undefined.
				const record = { ...range, id: { ...id } };
				yield latestRelevantRevision === undefined
					? record
					: { ...record, latestRelevantRevision };
			}
		}
	}

	/**
	 * Removes all entries from the index.
	 */
	public purge(): void {
		this.#recordWholeIndexChange();
		this.detachedNodeToField.clear();
		this.fieldToRanges.clear();
		this.latestRelevantRevisionToFields.clear();
	}

	public toFieldKey(id: ForestRootId): FieldKey {
		return brand(`${this.name}-${id}`);
	}

	public tryGetLocation(id: Delta.DetachedNodeId): DetachedNodeLocation | undefined {
		return this.detachedNodeToField.getFirst(id, 1).value;
	}

	public getLocation(id: Delta.DetachedNodeId): DetachedNodeLocation {
		const location = this.tryGetLocation(id);
		assert(location !== undefined, 0x7aa /* Unknown removed node ID */);
		return location;
	}

	public getFirst(
		id: Delta.DetachedNodeId,
		count: number,
	): RangeQueryResult<DetachedNodeLocation | undefined> {
		this.#assertValidCount(count);
		const first = this.detachedNodeToField.getFirst(id, count);
		if (first.value === undefined) {
			return { value: undefined, length: first.length };
		}
		const location = first.value;
		let length = first.length;
		while (length < count) {
			const nextId = offsetDetachId(id, length);
			const next = this.detachedNodeToField.getFirst(nextId, count - length);
			if (next.value?.root !== location.root || next.value.index !== location.index + length) {
				break;
			}
			length += next.length;
		}
		return { value: location, length };
	}

	public getFieldRanges(root: ForestRootId, range: Range): readonly DetachedNodeRange[] {
		if (range.start === range.end) {
			return [];
		}

		// Records with consecutive IDs can be split when they have different retention revisions.
		// That doesn't matter for this API, thus combining them in this case can be more efficient.
		const result = createCoalescableRanges<DetachedNodeRange>((previous, next) =>
			areAdjacentIdRanges(previous.id, previous.count, next.id),
		);
		let position = range.start;
		for (const record of this.#getCheckedField(root, range)) {
			const recordEnd = record.index + record.count;
			if (recordEnd <= range.start) {
				continue;
			}
			if (record.index >= range.end) {
				break;
			}

			const start = Math.max(range.start, record.index);
			const end = Math.min(range.end, recordEnd);
			const count = end - start;
			assert(start === position, 0xe95 /* Forest field range contains untracked nodes */);
			const startId = offsetDetachId(record.id, start - record.index);
			result.append({ id: startId, count });

			position = end;
		}
		assert(position === range.end, 0xe96 /* Forest field range contains untracked nodes */);
		return result.data;
	}

	public getFieldLength(root: ForestRootId): number {
		const records = this.fieldToRanges.get(root);
		assert(records !== undefined, 0xe97 /* Unknown detached field */);
		const last = records[records.length - 1];
		assert(last !== undefined, 0xe98 /* Registered detached fields must not be empty */);
		return last.index + last.count;
	}

	#getCheckedField(root: ForestRootId, range: Range): readonly DetachedFieldIndexRecord[] {
		const records = this.fieldToRanges.get(root);
		assert(records !== undefined, 0xe99 /* Unknown detached field */);
		const last = records[records.length - 1];
		assert(
			range.start >= 0 &&
				range.end >= range.start &&
				last !== undefined &&
				range.end <= last.index + last.count,
			0xe9a /* Detached field range is out of bounds */,
		);
		return records;
	}

	/**
	 * Returns a snapshot array of detached node ID ranges last detached or modified by the given revision.
	 * Detached node IDs remain valid when earlier ranges are removed from the same forest field.
	 */
	public getRangesLastTouchedByRevision(revision: RevisionTag): readonly DetachedNodeRange[] {
		return Array.from(this.latestRelevantRevisionToFields.get(revision) ?? [], (record) => ({
			id: { ...record.id },
			count: record.count,
		}));
	}

	/**
	 * Registers consecutive detached node IDs under one newly allocated forest field ID.
	 * This only registers the mapping; the caller must create or transfer the corresponding forest content.
	 * @param id - The first detached node ID. The next `count - 1` IDs have the same major component and increasing minor components.
	 * None of these IDs may already be registered.
	 * @param revision - The latest relevant revision for every registered node, used for retention.
	 * This is independent of the major component of `id`.
	 * If omitted, the nodes are not associated with a retention revision.
	 * @param count - The positive integer number of nodes in the new field.
	 * @returns The new field ID. Its nodes occupy indices `[0, count)` in detached node ID order.
	 * This does not append to an existing field or allocate new detached node IDs; the caller supplies those IDs.
	 */
	public createRange(
		id: Delta.DetachedNodeId,
		revision?: RevisionTag,
		count: number = 1,
	): ForestRootId {
		this.#assertAvailableIdRange(id, count);
		const root = this.rootIdAllocator.allocate(1);
		this.#replaceField(root, [
			{
				id: makeDetachedNodeId(id.major, id.minor),
				count,
				root,
				index: 0,
				latestRelevantRevision: revision,
			},
		]);
		return root;
	}

	#assertValidCount(count: number): void {
		assert(count > 0, 0xe9b /* A range must contain a positive count */);
	}

	#assertAvailableIdRange(id: Delta.DetachedNodeId, count: number): void {
		this.#assertValidCount(count);
		const first = this.detachedNodeToField.getFirst(id, count);
		assert(
			first.value === undefined && first.length === count,
			0xe9c /* Detached node ID already exists in index */,
		);
	}

	/**
	 * Records the removal of nodes from a forest field, using pre-removal node indices.
	 * Surviving nodes keep their detached node IDs and lifetimes, but suffix positions shift left.
	 * This does not edit the forest.
	 * @param root - The ID of the tracked field from which nodes are removed.
	 * @param range - The half-open interval of node indices before removal, not a detached node ID range.
	 * The interval must be within the tracked field and can cross several ID runs or retention revisions.
	 * @remarks
	 * Removes the mappings and retention records for the selected nodes.
	 * Each surviving node at or after `range.end` has its index reduced by `range.end - range.start`.
	 * Removing the entire field removes its records from the index; an empty interval leaves the index unchanged.
	 */
	public deleteRange(root: ForestRootId, range: Range): void {
		const records = this.#getCheckedField(root, range);
		const count = range.end - range.start;
		if (count === 0) {
			return;
		}
		const remaining: DetachedFieldIndexRecord[] = [];
		for (const record of records) {
			const end = record.index + record.count;
			if (record.index < range.start) {
				remaining.push({ ...record, count: Math.min(end, range.start) - record.index });
			}
			if (end > range.end) {
				const start = Math.max(record.index, range.end);
				remaining.push({
					...record,
					id: offsetDetachId(record.id, start - record.index),
					count: end - start,
					index: start - count,
				});
			}
		}
		this.#replaceField(root, remaining);
	}

	/**
	 * Updates the latest revision that is relevant to exactly the provided detached node ID range.
	 * Fails without changing the index if any ID in the interval is unknown.
	 */
	public updateLatestRevision(
		id: Delta.DetachedNodeId,
		revision: RevisionTag | undefined,
		count: number = 1,
	): void {
		this.#assertValidCount(count);
		const roots = new Set<ForestRootId>();
		for (const fragment of this.detachedNodeToField.getAll(id, count)) {
			assert(
				fragment.value !== undefined,
				0xe9d /* Detached node ID does not exist in the index */,
			);
			roots.add(fragment.value.root);
		}
		const range = { id, count };
		for (const root of roots) {
			const records = this.fieldToRanges.get(root);
			assert(records !== undefined, 0xe9e /* Unknown detached field */);
			const updated: DetachedFieldIndexRecord[] = [];
			for (const record of records) {
				const parts = splitRecordByIdRange(record, range);
				if (parts === undefined) {
					updated.push(record);
					continue;
				}
				if (parts.before !== undefined) {
					updated.push(parts.before);
				}
				updated.push({ ...parts.overlap, latestRelevantRevision: revision });
				if (parts.after !== undefined) {
					updated.push(parts.after);
				}
			}
			this.#replaceField(root, updated);
		}
	}

	/**
	 * Replaces one field's records in every index view, coalescing compatible neighbors.
	 *
	 * @remarks
	 * Work is proportional to the field's fragmentation, not its node count.
	 */
	#replaceField(root: ForestRootId, records: readonly DetachedFieldIndexRecord[]): void {
		this.#recordFieldChange(root, records);
		const previousRecords = this.fieldToRanges.get(root);
		for (const previous of previousRecords ?? []) {
			this.detachedNodeToField.delete(previous.id, previous.count);
			const removed = this.latestRelevantRevisionToFields.delete(
				previous.latestRelevantRevision,
				previous,
			);
			assert(removed, 0xe9f /* Missing detached field lifetime */);
		}
		const coalesced = createCoalescableRanges<DetachedFieldIndexRecord>(
			(previous, next) =>
				areAdjacentIdRanges(previous.id, previous.count, next.id) &&
				areAdjacentIntegerRanges(previous.index, previous.count, next.index) &&
				previous.latestRelevantRevision === next.latestRelevantRevision,
		);
		for (const record of records) {
			coalesced.append(record);
		}
		if (coalesced.data.length === 0) {
			assert(previousRecords !== undefined, 0xea0 /* Unknown detached field */);
			this.fieldToRanges.delete(root);
		} else {
			this.fieldToRanges.set(root, coalesced.data);
		}
		for (const record of coalesced.data) {
			const { id, count, root: recordRoot, index, latestRelevantRevision } = record;
			this.detachedNodeToField.set(id, count, {
				root: recordRoot,
				index,
			});
			this.latestRelevantRevisionToFields.add(latestRelevantRevision, record);
		}
	}

	/**
	 * Returns compact summary records without persisting lifetime boundaries.
	 * Field order is unspecified; ranges within each field are in node-index order.
	 */
	public getSummaryData(): DetachedFieldSummaryData {
		const fields: DetachedFieldSummary[] = [];
		for (const [root, records] of this.fieldToRanges) {
			const last = records[records.length - 1];
			assert(last !== undefined, 0xea1 /* Detached field must not be empty */);
			fields.push({
				root,
				ranges: this.getFieldRanges(root, {
					start: 0,
					end: last.index + last.count,
				}),
			});
		}
		return {
			fields,
			maxId: this.rootIdAllocator.getMaxId(),
		};
	}

	/**
	 * Loads the tree index from summary data, this overrides any existing data.
	 * @remarks
	 * Summary data must come from a codec or {@link getSummaryData}.
	 */
	public loadData(detachedFieldIndex: DetachedFieldSummaryData): void {
		this.rootIdAllocator = idAllocatorFromMaxId(
			detachedFieldIndex.maxId,
		) as IdAllocator<ForestRootId>;

		this.purge();
		this.isFullyLoaded = false;
		for (const { root, ranges } of detachedFieldIndex.fields) {
			const records: DetachedFieldIndexRecord[] = [];
			let index = 0;
			for (const { id, count } of ranges) {
				records.push({
					id: makeDetachedNodeId(id.major, id.minor),
					root,
					index,
					count,
				});
				index += count;
			}
			this.#replaceField(root, records);
		}
	}

	/**
	 * Sets the latest relevant revision for any roots that have an undefined latest relevant revision.
	 * This occurs when the detached field index is loaded from a summary and can only be called once after
	 * the summary has been loaded.
	 */
	public setRevisionsForLoadedData(latestRevision: RevisionTag): void {
		assert(
			!this.isFullyLoaded,
			0x9bd /* revisions should only be set once using this function after loading data from a summary */,
		);

		for (const [root, records] of this.fieldToRanges) {
			this.#replaceField(
				root,
				records.map((record) => ({ ...record, latestRelevantRevision: latestRevision })),
			);
		}
		this.#recordingLog()?.push(() => {
			this.isFullyLoaded = false;
		});
		this.isFullyLoaded = true;
	}
}

/**
 * Expands range snapshots for consumers that still process one node at a time.
 * The node index is retained; nodes in the same range share a forest field ID.
 * Do not use the yielded locations after mutating the forest or index.
 * Mutation consumers must retain detached node IDs and resolve their locations again.
 */
export function* expandDetachedFieldRanges(
	ranges: Iterable<DetachedFieldIndexRecord>,
): Iterable<Omit<DetachedFieldIndexRecord, "count">> {
	for (const { id, root, index, count, latestRelevantRevision } of ranges) {
		for (let offset = 0; offset < count; offset++) {
			const entry = { id: offsetDetachId(id, offset), root, index: index + offset };
			yield latestRelevantRevision === undefined
				? entry
				: { ...entry, latestRelevantRevision };
		}
	}
}

interface SplitDetachedFieldRecord {
	readonly before?: DetachedFieldIndexRecord;
	readonly overlap: DetachedFieldIndexRecord;
	readonly after?: DetachedFieldIndexRecord;
}

/**
 * Splits a record around its overlap with a detached node ID range without changing the input.
 * @returns The nonempty pieces, or undefined if the ID ranges do not overlap.
 * Empty before and after pieces are undefined.
 * Each piece preserves its nodes' IDs, forest locations, and retention revision.
 */
function splitRecordByIdRange(
	record: DetachedFieldIndexRecord,
	range: DetachedNodeRange,
): SplitDetachedFieldRecord | undefined {
	const recordEnd = record.id.minor + record.count;
	const start = Math.max(range.id.minor, record.id.minor);
	const end = Math.min(range.id.minor + range.count, recordEnd);
	if (record.id.major !== range.id.major || start >= end) {
		return undefined;
	}
	return {
		before:
			record.id.minor < start ? { ...record, count: start - record.id.minor } : undefined,
		overlap: {
			...record,
			id: offsetDetachId(record.id, start - record.id.minor),
			count: end - start,
			index: record.index + start - record.id.minor,
		},
		after:
			end < recordEnd
				? {
						...record,
						id: offsetDetachId(record.id, end - record.id.minor),
						count: recordEnd - end,
						index: record.index + end - record.id.minor,
					}
				: undefined,
	};
}

/**
 * Whether the second ID starts immediately after the first ID range, within the same major ID.
 */
function areAdjacentIdRanges(
	first: Delta.DetachedNodeId,
	count: number,
	second: Delta.DetachedNodeId,
): boolean {
	return (
		first.major === second.major && areAdjacentIntegerRanges(first.minor, count, second.minor)
	);
}
