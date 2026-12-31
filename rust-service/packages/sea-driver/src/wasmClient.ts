/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	SeaBlobTreeItem,
	SeaSession,
	SeaTreeId,
} from "@fluidframework/sea-typescript/internal";

/**
 * Archive operations available during one summary publication attempt.
 * @internal
 */
export type NodeSession = Pick<
	SeaSession,
	"document" | "nodeId" | "putBlob" | "sizeNodeBatch" | "putNodes"
>;

/**
 * A service operation projected into the Fluid driver's sequenced-message model.
 * @internal
 */
export interface ProjectedOperation {
	/** Present for neutral-session projection; summary acknowledgments are adapter-owned, not runtime attempts. */
	readonly eventType?: "application" | "joined" | "left" | "summaryAck";
	/** Membership mode retained from the announcement for departure projection. */
	readonly membershipMode?: "read" | "write";
	/** Minimum reference in the selected sequence space; native delivery uses -1 when absent. */
	readonly minimumSequenceNumber?: bigint;
	/** Opaque service position that can resume projected reads and subscriptions. */
	readonly position: Uint8Array;
	/** Fluid projection sequence, or the native SEA position for direct sessions. */
	readonly sequenceNumber: bigint;
	/** Minimum service position still referenced by this operation, when present. */
	readonly minimumReference?: Uint8Array;
	/** Writer session in which the operation was submitted. */
	readonly session: Uint8Array;
	/** Writer-local sequence number carried by the submission. */
	readonly localSequenceNumber: bigint;
	/** Service position the submission referenced, or the initial position when absent. */
	readonly reference?: Uint8Array;
	/** Serialized Fluid document message. */
	readonly payload: Uint8Array;
}

/**
 * A bounded page of projected operations and its continuation state.
 * @internal
 */
export interface ProjectedReadPage {
	/** Operations returned after the requested cursor. */
	readonly operations: readonly ProjectedOperation[];
	/** Opaque cursor to pass to the next read or subscription. */
	readonly cursor?: Uint8Array;
}

/**
 * A cancellable, push-driven stream of projected operations.
 * @internal
 */
export interface ProjectedOperationSubscription {
	/** Waits for the next projected operation. */
	next(): Promise<ProjectedOperation>;
	/** Cancels the subscription and releases its transport resources. */
	cancel(): void | Promise<void>;
	/** Optionally retrieves a batch of projected operations. */
	nextBatch?(maxOperations: number, maxBytes: number): Promise<readonly ProjectedOperation[]>;
}

/**
 * The authoritative outcome of resolving a possibly ambiguous submission.
 * @internal
 */
export type SubmissionResolution =
	| {
			/** Indicates that terminal history contains the submission's session ordinal. */
			readonly kind: "committed";
			/** Opaque committed position assigned to the submission. */
			readonly position: Uint8Array;
			/** Document-wide sequence number assigned to the submission. */
			readonly sequenceNumber: bigint;
	  }
	| {
			/** Indicates absence, not permission to replay an untransformed payload. */
			readonly kind: "notCommitted";
	  };

/**
 * Receipt returned after uploading an immutable content-addressed blob.
 * @internal
 */
export interface BlobUpload {
	/** Content digest used to fetch the blob. */
	readonly digest: Uint8Array;
	/** Uploaded payload size in bytes. */
	readonly sizeBytes: bigint;
	/** Whether the service already stored the same content. */
	readonly deduplicated: boolean;
}

/**
 * One summary path mapped to an uploaded blob digest.
 * @internal
 */
export interface SummaryEntry {
	/** UTF-8 encoded path within the flattened summary tree. */
	readonly path: Uint8Array;
	/** Digest of the blob stored at the path. */
	readonly blob: Uint8Array;
}

/**
 * Receipt returned after publishing a content-addressed summary manifest.
 * @internal
 */
export interface SummaryPublication {
	/** Digest used to fetch the published summary. */
	readonly digest: Uint8Array;
	/** Number of path-to-blob entries in the manifest. */
	readonly entryCount: number;
	/** Number of manifest bytes newly persisted by the service. */
	readonly persistedBytes: bigint;
	/** Whether an identical manifest was already stored. */
	readonly deduplicated: boolean;
}

/** Snapshot selection, without fetching the published content.
 * @internal
 */
export interface DriverSnapshot {
	/** Canonical snapshot handle. */
	readonly id: Uint8Array;
	/** Wrapper in projected mode, summary itself in direct mode. */
	readonly publishedRoot: Uint8Array;
	/** Whether the published root is a projection wrapper. */
	readonly projected: boolean;
	/** Event incorporated by the snapshot, if exposed by the backend. */
	readonly atEvent?: Uint8Array;
}

/**
 * Minimal generated-client surface consumed by the Fluid driver adapter.
 * @internal
 */
export interface SeaDriverClient {
	/** Keeps a summary on one document while permitting replacement sessions for that document. */
	withSummaryDocument<Result>(operation: () => Promise<Result>): Promise<Result>;
	/** Keeps sizing and submission on the same archive session until the operation settles. */
	withNodeSession<Result>(
		operation: (session: NodeSession) => Promise<Result>,
	): Promise<Result>;
	/** Publishes raw ordered references without adding Fluid metadata. */
	uploadNode(children: readonly SeaTreeId[]): Promise<Uint8Array>;
	/** Reads an ordered node and optionally requests its metadata (0) or wrapped summary (1). */
	fetchNode(
		digest: Uint8Array,
		target?: 0 | 1,
	): Promise<{
		readonly children: readonly SeaTreeId[];
		readonly prefetched?: SeaBlobTreeItem;
	}>;
	/** Resolves an explicitly projected root, retaining its summary node only for an immediate read. */
	resolveSnapshot(
		publishedRoot: Uint8Array,
		readSummary: boolean,
	): Promise<{
		readonly summaryRoot: Uint8Array;
		readonly prefetchedRoot?: SeaBlobTreeItem;
	}>;
	/** Whether current snapshot coordination permits publication; absent for legacy clients. */
	readonly canPublishSnapshot?: boolean;
	/** Allocated identity when supplied by the neutral session implementation. */
	readonly sessionId?: Uint8Array | undefined;
	/** Opens independent live membership and reliable Fluid signal delivery. */
	openSignals?(
		member: import("@fluidframework/sea-typescript/internal").SeaSignalMember,
	): Promise<import("@fluidframework/sea-typescript/internal").SeaSignals>;
	/** Legacy clients reserve synthetic sequence slots; authoritative clients use zero. */
	readonly applicationSequenceOffset?: number;
	/** Publishes real membership when supported by the supplied session implementation. */
	announceMembership?(metadata: Uint8Array): Promise<void>;
	/** Creates a document and returns the backend-assigned identity used for later opens. */
	create(): Promise<Uint8Array>;
	/** Opens one archive-bound author session. Delta setup can reuse the opening projection. */
	openSession(
		document: Uint8Array,
		session: Uint8Array,
		resumeAfter?: Uint8Array,
		purpose?: "storage" | "delta" | "resume",
	): Promise<void>;
	/**
	 * Opens without Fluid projection or eager history reads.
	 * Reads return native SEA positions as sequence numbers; the caller owns snapshot loading.
	 * The optional prefetchBlobs flag overrides descendant-blob loading while retaining the driver's item budget.
	 */
	openDirectSession?(
		document: Uint8Array,
		session: Uint8Array,
		resumeAfter?: Uint8Array,
		prefetchBlobs?: boolean,
	): Promise<void>;
	/** Returns the opening snapshot, including empty directory paths separately from blob entries, and retains its gap-free suffix. */
	loadDirectSnapshot?(): Promise<
		| (DriverSnapshot & {
				readonly entries: readonly SummaryEntry[];
				readonly emptyDirectories?: readonly string[];
		  })
		| undefined
	>;
	/** Reports a safe lower bound on future submission references as a canonical SEA position, without appending an event. */
	reportProgress?(reference: Uint8Array): Promise<void>;
	/** Submits one opaque event, optionally retaining an attachment node in direct mode, and returns its canonical position. */
	submitEvent(
		payload: Uint8Array,
		referencePosition?: Uint8Array,
		blobTree?: Uint8Array,
	): Promise<Uint8Array>;
	/** Returns the latest snapshot publication and root. */
	latestSnapshot(): Promise<DriverSnapshot | undefined>;
	/** Returns one retained snapshot publication and root. */
	snapshot(id: Uint8Array): Promise<DriverSnapshot | undefined>;
	/** Stages an uploaded summary until its Fluid proposal is submitted. */
	stageSnapshotRoot?(
		expectedParent: Uint8Array | undefined,
		atEvent: Uint8Array | undefined,
		root: Uint8Array,
	): Promise<Uint8Array>;
	/** Conditionally publishes a summary, wrapping it with a checkpoint in projected mode. */
	publishSnapshotRoot(
		expectedParent: Uint8Array | undefined,
		atEvent: Uint8Array | undefined,
		root: Uint8Array,
	): Promise<Uint8Array>;
	/** Resolves the Sea position mapped to one Fluid sequence number. */
	positionForSequence(sequenceNumber: number): Uint8Array | undefined;
	/** Reads a bounded page of projected operations after an optional cursor. */
	readProjected(after?: Uint8Array): Promise<ProjectedReadPage>;
	/** Reads the half-open Fluid sequence interval, projecting any missing gap first. */
	readProjectedRange?(from: number, to: number | undefined): Promise<ProjectedReadPage>;
	/** Subscribes to projected operations after an optional cursor. */
	subscribeProjected(
		after?: Uint8Array,
	): ProjectedOperationSubscription | Promise<ProjectedOperationSubscription>;
	/** Uploads an immutable blob and returns its content digest. */
	uploadBlob(payload: Uint8Array): Promise<BlobUpload>;
	/** Fetches an immutable blob by content digest. */
	fetchBlob(digest: Uint8Array): Promise<Uint8Array>;
	/**
	 * Fetches all requested blobs in input order, including duplicates, with independently owned buffers.
	 * Completes partial service responses and retains results independently of cache budgets.
	 * Optional for clients that only support individual reads.
	 */
	fetchBlobs?(digests: readonly Uint8Array[]): Promise<readonly Uint8Array[]>;
	/** Publishes a flattened summary manifest. */
	publishSummary(entries: readonly SummaryEntry[]): Promise<SummaryPublication>;
	/** Loads directory metadata in batches for nested handles without expanding a flat manifest. */
	fetchSummaryDirectories?(
		root: Uint8Array,
	): Promise<(digest: Uint8Array) => ReadonlyMap<string, SeaTreeId>>;
	/** Fetches blob entries and optionally reports each empty directory by its relative path. */
	fetchSummary(
		digest: Uint8Array,
		prefetchedRoot?: SeaBlobTreeItem,
		onEmptyDirectory?: (path: string) => void,
	): Promise<readonly SummaryEntry[]>;
	/** Disconnects transport without implicit recovery; an optional owner cannot close a replacement. */
	disconnect(session?: Uint8Array): void;
	/** Re-establishes transport access using adapter-specific arguments. */
	reconnect(...args: readonly unknown[]): void | Promise<void>;
}
