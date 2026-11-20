/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Brand } from "../../util/index.js";
import type { RevisionTag } from "../rebase/index.js";

import type { DetachedNodeId } from "./delta.js";
import type { NodeIndex } from "./pathTree.js";

export type Major = RevisionTag | undefined;
export type Minor = number;

/**
 * The node-identity mappings and allocator state needed to summarize a detached field index.
 */
export interface DetachedFieldSummaryData {
	/**
	 * The detached fields tracked by the index.
	 * Each forest field appears once. Field order is unspecified.
	 */
	readonly fields: readonly DetachedFieldSummary[];
	/**
	 * The largest forest-field ID allocated so far, or -1 if none have been allocated.
	 *
	 * @remarks
	 * This preserves the allocator state when loading.
	 * It can exceed every ID in {@link DetachedFieldSummaryData.fields | fields} because previously allocated fields may no longer be tracked.
	 */
	readonly maxId: ForestRootId;
}

/**
 * Associates the nodes in one forest field with their detached node IDs.
 *
 * @remarks
 * This describes node identities and their positions, not node contents or lifetime information.
 */
export interface DetachedFieldSummary {
	/**
	 * The ID of the forest field containing the nodes.
	 */
	readonly root: ForestRootId;
	/**
	 * Detached node ID ranges, listed in the order of the nodes they identify in the field.
	 * The array must be nonempty and cover all nodes in the field.
	 * A range's starting node index is the sum of the preceding ranges' counts, so the first range starts at zero.
	 * Ranges can have different major IDs and need not be ordered by minor ID.
	 */
	readonly ranges: readonly DetachedNodeRange[];
}

/**
 * A nonempty sequence of detached node IDs with the same major ID and consecutive minor IDs.
 */
export interface DetachedNodeRange {
	/**
	 * The detached node ID of the first node in the range.
	 */
	readonly id: DetachedNodeId;
	/**
	 * The number of nodes in the range. Must be a positive integer.
	 */
	readonly count: number;
}

/**
 * ID used to create a detached field key for a removed subtree.
 *
 * TODO: Move to Forest once forests can support multiple roots.
 */
export type ForestRootId = Brand<number, "tree.ForestRootId">;

/**
 * The forest field ID and node index of a detached node.
 * @remarks
 * This is a snapshot, not a stable handle across mutations to the forest.
 * Retain detached node IDs and resolve them again after mutations that can move nodes within or between fields.
 */
export interface DetachedNodeLocation {
	/**
	 * Identifies the whole detached forest field containing the node.
	 */
	readonly root: ForestRootId;
	/**
	 * The zero-based node index within that field.
	 */
	readonly index: NodeIndex;
}

/**
 * A run of consecutive detached node IDs at consecutive positions in one field.
 */
export interface DetachedFieldIndexRecord extends DetachedNodeLocation, DetachedNodeRange {
	/**
	 * The latest relevant revision for every node in this run.
	 * See {@link DetachedField.latestRelevantRevision}.
	 */
	readonly latestRelevantRevision?: RevisionTag;
}

/**
 * A field that is detached from the main document tree.
 */
export interface DetachedField {
	/**
	 * The atomic ID that the `DetachedFieldIndex` uses to uniquely identify the first (and only) root in the field.
	 * This ID is scoped to the specific `DetachedFieldIndex` from which this object was retrieved.
	 *
	 * This legacy representation only supports a single root per field.
	 * Use {@link DetachedFieldIndexRecord} for fields that contain multiple roots.
	 */
	readonly root: ForestRootId;
	/**
	 * The revision that last detached the root node or modified its contents (including its descendant's contents).
	 *
	 * Once this revision is trimmed from the ancestry on which a `TreeCheckout` is moored,
	 * the contents of the associated subtree (and the very fact of its past existence) can be erased.
	 *
	 * @remarks
	 * undefined revisions are tolerated but any roots not associated with a revision must be disposed manually.
	 * Current usages of undefined are:
	 * - When loading a {@link DetachedFieldIndex} from a snapshot,
	 * until {@link DetachedFieldIndex.setRevisionsForLoadedData} is called.
	 * - When applying a rollback changeset.
	 * This only occurs within the context of {@link DefaultResubmitMachine} whose repair data is GC-ed when its
	 * `DetachedField` and `Forest` are GC-ed.
	 */
	readonly latestRelevantRevision?: RevisionTag;
}
