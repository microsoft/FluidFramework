/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import {
	type IdAllocator,
	type NestedMap,
	brand,
	deleteFromNestedMap,
	forEachInNestedMap,
	hasSingle,
	idAllocatorFromMaxId,
	populateNestedMap,
	setInNestedMap,
	tryGetFromNestedMap,
} from "../../util/index.js";
import type { RevisionTag } from "../rebase/index.js";
import type { FieldKey } from "../schema-stored/index.js";

import type * as Delta from "./delta.js";
import type {
	DetachedField,
	DetachedFieldIndexRecord,
	DetachedFieldSummaryData,
	DetachedFieldSummary,
	DetachedNodeLocation,
	ForestRootId,
	Major,
	Minor,
} from "./detachedFieldIndexTypes.js";
import { offsetDetachId } from "./deltaUtil.js";

/**
 * Readonly interface for {@link DetachedFieldIndex}.
 */
export interface ReadOnlyDetachedFieldIndex {
	/**
	 * Creates a deep clone of this `DetachedFieldIndex`.
	 */
	clone(): DetachedFieldIndex;

	/**
	 * Returns a field key for the given ID.
	 * This does not save the field key on the index. To do so, call {@link createEntry}.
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
 * The tree index records detached field IDs and associates them with a change atom ID.
 */
export class DetachedFieldIndex implements ReadOnlyDetachedFieldIndex {
	/**
	 * A mapping from detached node ids to detached fields.
	 */
	private detachedNodeToField: NestedMap<Major, Minor, DetachedField> = new Map();
	/**
	 * A map from revisions to all detached fields for which the revision is the latest relevant revision.
	 * See {@link DetachedField.latestRelevantRevision}.
	 *
	 * @remarks
	 * undefined revisions are tolerated but any roots not associated with a revision must be disposed manually
	 */
	private latestRelevantRevisionToFields: NestedMap<
		RevisionTag | undefined,
		ForestRootId,
		Delta.DetachedNodeId
	> = new Map();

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
		populateNestedMap(this.detachedNodeToField, clone.detachedNodeToField, true);
		populateNestedMap(
			this.latestRelevantRevisionToFields,
			clone.latestRelevantRevisionToFields,
			true,
		);
		return clone;
	}

	/**
	 * Creates a restorable checkpoint of the current state of the DetachedFieldIndex.
	 */
	public createCheckpoint(): DetachedFieldIndexCheckpoint {
		const clone = this.clone();
		return () => {
			this.purge();
			populateNestedMap(clone.detachedNodeToField, this.detachedNodeToField, true);
			populateNestedMap(
				clone.latestRelevantRevisionToFields,
				this.latestRelevantRevisionToFields,
				true,
			);
			this.rootIdAllocator = idAllocatorFromMaxId(
				clone.rootIdAllocator.getMaxId(),
			) as IdAllocator<ForestRootId>;
		};
	}

	public *ranges(): Iterable<DetachedFieldIndexRecord> {
		for (const [major, innerMap] of this.detachedNodeToField) {
			if (major === undefined) {
				for (const [minor, { root, latestRelevantRevision }] of innerMap) {
					yield latestRelevantRevision === undefined
						? { id: { minor }, root, index: 0, count: 1 }
						: { id: { minor }, root, index: 0, count: 1, latestRelevantRevision };
				}
			} else {
				for (const [minor, { root, latestRelevantRevision }] of innerMap) {
					yield latestRelevantRevision === undefined
						? { id: { major, minor }, root, index: 0, count: 1 }
						: { id: { major, minor }, root, index: 0, count: 1, latestRelevantRevision };
				}
			}
		}
	}

	/**
	 * Removes all entries from the index.
	 */
	public purge(): void {
		this.detachedNodeToField.clear();
		this.latestRelevantRevisionToFields.clear();
	}

	public toFieldKey(id: ForestRootId): FieldKey {
		return brand(`${this.name}-${id}`);
	}

	public tryGetLocation(id: Delta.DetachedNodeId): DetachedNodeLocation | undefined {
		const entry = tryGetFromNestedMap(this.detachedNodeToField, id.major, id.minor);
		return entry === undefined ? undefined : { root: entry.root, index: 0 };
	}

	public getLocation(id: Delta.DetachedNodeId): DetachedNodeLocation {
		const location = this.tryGetLocation(id);
		assert(location !== undefined, 0x7aa /* Unknown removed node ID */);
		return location;
	}

	/**
	 * Returns the detached root IDs for all the trees that were detached or last modified by the given revision.
	 */
	public *getRootsLastTouchedByRevision(revision: RevisionTag): Iterable<ForestRootId> {
		const roots = this.latestRelevantRevisionToFields.get(revision);
		if (roots !== undefined) {
			yield* roots.keys();
		}
	}

	/**
	 * Removes the detached roots for all the trees that were detached or last modified by the given revision.
	 */
	public deleteRootsLastTouchedByRevision(revision: RevisionTag): void {
		const entries = this.latestRelevantRevisionToFields.get(revision);
		if (entries === undefined) {
			return;
		}

		this.latestRelevantRevisionToFields.delete(revision);
		for (const detachedNodeId of entries.values()) {
			const found = deleteFromNestedMap(
				this.detachedNodeToField,
				detachedNodeId.major,
				detachedNodeId.minor,
			);
			assert(found, 0x9ba /* Unable to delete unknown entry */);
		}
	}

	public deleteEntry(nodeId: Delta.DetachedNodeId): void {
		const entry = tryGetFromNestedMap(this.detachedNodeToField, nodeId.major, nodeId.minor);
		assert(entry !== undefined, 0x9bb /* Unable to delete unknown entry */);
		deleteFromNestedMap(this.detachedNodeToField, nodeId.major, nodeId.minor);
		deleteFromNestedMap(
			this.latestRelevantRevisionToFields,
			entry.latestRelevantRevision,
			entry.root,
		);
	}

	/**
	 * Associates the DetachedNodeId with a field key and creates an entry for it in the index.
	 * @param nodeId - The ID of the detached node.
	 * @param revision - The revision that last detached the root.
	 * See {@link DetachedField.latestRelevantRevision} for details.
	 * @param count - The number of entries to create. These entries will have consecutive minor IDs.
	 * @returns The atomic ID that the `DetachedFieldIndex` uses to uniquely identify the first root.
	 */
	public createEntry(
		nodeId?: Delta.DetachedNodeId,
		revision?: RevisionTag,
		count: number = 1,
	): ForestRootId {
		const root = this.rootIdAllocator.allocate(count);
		if (nodeId !== undefined) {
			for (let i = 0; i < count; i++) {
				assert(
					tryGetFromNestedMap(this.detachedNodeToField, nodeId.major, nodeId.minor + i) ===
						undefined,
					0x7ce /* Detached node ID already exists in index */,
				);
				setInNestedMap(this.detachedNodeToField, nodeId.major, nodeId.minor + i, {
					root: brand<ForestRootId>(root + i),
					latestRelevantRevision: revision,
				});
				setInNestedMap(this.latestRelevantRevisionToFields, revision, root + i, {
					major: nodeId.major,
					minor: nodeId.minor + i,
				});
			}
		}
		return root;
	}

	/**
	 * Updates the latest revision that is relevant to the provided root
	 */
	public updateLatestRevision(
		id: Delta.DetachedNodeId,
		revision: RevisionTag | undefined,
	): void {
		const fieldEntry = tryGetFromNestedMap(this.detachedNodeToField, id.major, id.minor);
		assert(
			fieldEntry !== undefined,
			0x9bc /* detached node id does not exist in the detached field index */,
		);
		const { root, latestRelevantRevision: previousRevision } = fieldEntry;

		// remove this root from the set of roots for the previous latest revision
		deleteFromNestedMap(this.latestRelevantRevisionToFields, previousRevision, root);

		// add this root to the set of roots for the new latest revision
		setInNestedMap(this.latestRelevantRevisionToFields, revision, root, id);
		setInNestedMap(this.detachedNodeToField, id.major, id.minor, {
			root,
			latestRelevantRevision: revision,
		});
	}

	public getSummaryData(): DetachedFieldSummaryData {
		const fields: DetachedFieldSummary[] = [];
		for (const { id, root, count } of this.ranges()) {
			fields.push({ root, ranges: [{ id, count }] });
		}
		return {
			fields,
			maxId: this.rootIdAllocator.getMaxId(),
		};
	}

	/**
	 * Loads the tree index from summary data, this overrides any existing data.
	 */
	public loadData(detachedFieldIndex: DetachedFieldSummaryData): void {
		const detachedNodeToField: NestedMap<Major, Minor, DetachedField> = new Map();
		const rootMap = new Map<ForestRootId, Delta.DetachedNodeId>();
		for (const { root, ranges } of detachedFieldIndex.fields) {
			assert(
				hasSingle(ranges) && ranges[0].count === 1,
				0xe24 /* Detached field index only supports singleton fields */,
			);
			const { id } = ranges[0];
			assert(!rootMap.has(root), 0xe25 /* Summary contains a duplicate forest field ID */);
			assert(
				tryGetFromNestedMap(detachedNodeToField, id.major, id.minor) === undefined,
				0xe26 /* Summary contains a duplicate detached node ID */,
			);
			setInNestedMap(detachedNodeToField, id.major, id.minor, { root });
			rootMap.set(root, id);
		}

		this.rootIdAllocator = idAllocatorFromMaxId(
			detachedFieldIndex.maxId,
		) as IdAllocator<ForestRootId>;

		this.detachedNodeToField = detachedNodeToField;
		this.latestRelevantRevisionToFields = new Map();
		this.isFullyLoaded = false;
		this.latestRelevantRevisionToFields.set(undefined, rootMap);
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

		const newDetachedNodeToField: NestedMap<Major, Minor, DetachedField> = new Map();
		const rootMap = new Map();
		forEachInNestedMap(this.detachedNodeToField, ({ root }, major, minor) => {
			setInNestedMap(newDetachedNodeToField, major, minor, {
				root,
				latestRelevantRevision: latestRevision,
			});
			rootMap.set(root, { major, minor });
		});

		this.detachedNodeToField = newDetachedNodeToField;
		this.latestRelevantRevisionToFields.delete(undefined);
		this.latestRelevantRevisionToFields.set(latestRevision, rootMap);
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
