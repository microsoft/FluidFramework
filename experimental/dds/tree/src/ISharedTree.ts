/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidHandle, ITelemetryBaseProperties } from '@fluidframework/core-interfaces';
import type { IChannelServices, IFluidDataStoreRuntime } from '@fluidframework/datastore-definitions/internal';
import type { ISummaryTreeWithStats } from '@fluidframework/runtime-definitions/internal';
import type { IFluidSerializer, ISharedObject } from '@fluidframework/shared-object-base/internal';
import type { ITelemetryLoggerExt } from '@fluidframework/telemetry-utils/internal';

import type { Change } from './ChangeTypes.js';
import type { OrderedEditSet } from './EditLog.js';
import type { AttributionId, EditId, NodeId, StableNodeId } from './Identifiers.js';
import type { LogViewer } from './LogViewer.js';
import type { NodeIdContext } from './NodeIdUtilities.js';
import type { RevisionView } from './RevisionView.js';
import type { ISharedTreeEvents } from './SharedTree.js';
import type {
	ChangeInternal,
	Edit,
	InternalizedChange,
	SharedTreeSummaryBase,
	WriteFormat,
} from './persisted-types/index.js';

/**
 * A distributed tree with transactional edits, stable node identities, and revision history.
 *
 * @remarks
 * Use {@link createSharedTree} to create an instance through the factory registered with the data store runtime.
 *
 * @sealed
 * @alpha
 */
export interface ISharedTree extends ISharedObject<ISharedTreeEvents>, NodeIdContext {
	/**
	 * The handle that resolves to this tree.
	 */
	readonly handle: IFluidHandle<ISharedTree>;

	/**
	 * The UUID used for attribution of nodes created by this SharedTree. All shared trees with a write format of 0.1.1 or
	 * greater have a unique attribution ID which may be configured in the constructor. All other shared trees (i.e. those
	 * with a write format of 0.0.2) use the nil UUID as their attribution ID.
	 */
	readonly attributionId: AttributionId;

	/**
	 * Gets the connection state
	 * @returns The state of the connection
	 */
	readonly connected: boolean;

	/**
	 * @returns the current view of the tree.
	 */
	readonly currentView: RevisionView;

	/**
	 * @returns the edit history of the tree.
	 */
	readonly edits: OrderedEditSet<InternalizedChange>;

	/**
	 * logger for SharedTree events.
	 */
	readonly logger: ITelemetryLoggerExt;

	/**
	 * Viewer for trees defined by editLog. This allows access to views of the tree at different revisions (various points in time).
	 */
	readonly logViewer: LogViewer;

	/**
	 * Applies a set of changes to this tree. The result will be reflected in `SharedTree.currentView`.
	 * This method does not allow for snapshot isolation, as the changes are always applied to the most recent revision.
	 * If it is desireable to read from and apply changes to a fixed view that does not change when remote changes arrive, `Checkout`
	 * should be used instead.
	 */
	applyEdit(...changes: readonly Change[]): Edit<InternalizedChange>;
	applyEdit(changes: readonly Change[]): Edit<InternalizedChange>;

	/**
	 * Applies a set of internal changes to this tree. The result will be reflected in `SharedTree.currentView`.
	 * External users should use one of the more specialized functions, like `applyEdit` which handles constructing the actual `Edit`
	 * and uses public Change types.
	 * This is exposed for internal use only.
	 */
	applyEditInternal(editOrChanges: Edit<ChangeInternal> | readonly ChangeInternal[]): Edit<ChangeInternal>;

	/**
	 * Returns the attribution ID associated with the SharedTree that generated the given node ID. This is generally only useful for clients
	 * with a write format of 0.1.1 or greater since older clients cannot be given an attribution ID and will always use the default
	 * `attributionId` of the tree.
	 */
	attributeNodeId(id: NodeId): AttributionId;

	/**
	 * Compares this shared tree to another for equality. Should only be used for internal correctness testing.
	 *
	 * Equality means that the histories as captured by the EditLogs are equivalent.
	 *
	 * Equality does not include:
	 *
	 * - if an edit is open
	 *
	 * - the shared tree's id
	 *
	 * - local vs sequenced status of edits
	 *
	 * - registered event listeners
	 *
	 * - state of caches
	 */
	equals(sharedTree: ISharedTree): boolean;

	getRuntime(): IFluidDataStoreRuntime;

	/**
	 * The write format version currently used by this `SharedTree`. This is always initialized to the write format
	 * passed to the tree's constructor, but it may automatically upgrade over time (e.g. when connected to another
	 * SharedTree with a higher write format, or when loading a summary with a higher write format).
	 */
	getWriteFormat(): WriteFormat;

	/**
	 * Converts a public Change type to an internal representation.
	 * This is exposed for internal use only.
	 */
	internalizeChange(change: Change): ChangeInternal;

	/**
	 * Initializes the object as a local, non-shared object. This object can become shared after
	 * it is attached to the document.
	 */
	initializeLocal(): void;

	/**
	 * A shared object, after construction, can either be loaded in the case that it is already part of
	 * a shared document. Or later attached if it is being newly added.
	 * @param services - Services used by the shared object
	 */
	load(services: IChannelServices): Promise<void>;

	/**
	 * Initialize shared tree with a serialized summary. This is used for testing.
	 * @returns Statistics about the loaded summary.
	 */
	loadSerializedSummary(blobData: string): ITelemetryBaseProperties;

	/**
	 * Initialize shared tree with a deserialized summary.
	 */
	loadSummary(summary: SharedTreeSummaryBase): void;

	/**
	 * Merges `edits` from `other` into this SharedTree.
	 * @param other - Tree containing the edits that should be applied to this one.
	 * @param edits - Iterable of edits from `other` to apply.
	 * @param stableIdRemapper - Optional remapper to translate stable identities from `other` into stable identities on this tree.
	 * Any references that `other` contains to a stable id `foo` will be replaced with references to the id `stableIdRemapper(foo)`.
	 *
	 * Payloads on the edits are left intact.
	 * @returns a list containing `EditId`s for all applied edits.
	 */
	mergeEditsFrom(
		other: ISharedTree,
		edits: Iterable<Edit<InternalizedChange>>,
		stableIdRemapper?: (id: StableNodeId) => StableNodeId
	): EditId[];

	/**
	 * Reverts a previous edit by applying a new edit containing the inverse of the original edit's changes.
	 * @param editId - the edit to revert
	 * @returns the id of the new edit, or undefined if the original edit could not be inverted given the current tree state.
	 */
	revert(editId: EditId): EditId | undefined;

	/**
	 * Revert the given changes
	 * @param changes - the changes to revert
	 * @param before - the revision view before the changes were originally applied
	 * @returns the inverse of `changes` or undefined if the changes could not be inverted for the given tree state.
	 */
	revertChanges(changes: readonly InternalizedChange[], before: RevisionView): ChangeInternal[] | undefined;

	/**
	 * Saves this SharedTree into a serialized summary. This is used for testing.
	 *
	 * @param options - Optional serializer to use. If not passed in, SharedTree's serializer is used.
	 */
	saveSerializedSummary(options?: { serializer?: IFluidSerializer }): string;

	/**
	 * Saves this SharedTree into a deserialized summary.
	 */
	saveSummary(): SharedTreeSummaryBase;

	/**
	 * Gets a form of the object that can be serialized.
	 * @returns A tree representing the snapshot of the shared object.
	 */
	summarizeCore(serializer: IFluidSerializer): ISummaryTreeWithStats;
}
