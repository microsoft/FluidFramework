/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export { createMemoryService } from "./memory.js";
export { openWebTransport, type SeaWebTransportOptions } from "./webtransport.js";
export { openRemote, type SeaRemoteOptions } from "./websocket.js";
export {
	createSeaFactories,
	type SeaFactories,
	type SeaLoaderOptions,
	type SeaLoaderPreset,
} from "./presets.js";

/** Stable SEA failure categories, plus wrapper-local rejection after close.
 * @internal
 */
export type SeaErrorKind =
	| "InvalidPosition"
	| "StalePosition"
	| "Conflict"
	| "Rejected"
	| "Ambiguous"
	| "Unavailable"
	| "Corrupt"
	| "Closed";

/** Classified session or factory failure; artifact import/initialization can also throw platform errors.
 * @internal
 */
export interface SeaError extends Error {
	/** Backend classification, or Closed when the wrapper refuses a call after close. */
	readonly kind: SeaErrorKind;
}

/** Immutable content identity, not availability evidence or a WASM-owned object.
 * @internal
 */
export interface SeaTreeId {
	/** Content kind. */
	readonly kind: "blob" | "node";
	/** Fixed-size content digest. */
	readonly bytes: Uint8Array;
}

/** Explicit session membership and decorator configuration.
 * @internal
 */
export interface SeaSessionOptions {
	/** Maximum complete remote blob frame in bytes, including framing. Defaults to 4 MiB. Does not affect memory sessions. */
	readonly maxBlobFrameBytes?: number;
	/** Advisory content selection for the initial load; repeat it when calling load. */
	readonly loadingHint?: SeaBlobTreeHint;
	/** Skip speculative remote snapshot and replay delivery when using explicit reads. */
	readonly skipOpeningLoad?: boolean;
	/** Latest incorporated event. */
	readonly reference?: bigint;
	/** Enables compression only when the loaded bundle supports it. */
	readonly compression?: boolean;
}

/** Advisory bounded prefetch; completion does not guarantee descendant coverage.
 * @internal
 */
export interface SeaBlobTreeHint {
	/**
	 * At each node, prefetch blobs in the first N positions, counting children of both kinds.
	 * Node children always qualify. Defaults to zero. Use 0xffffffff to include all blobs.
	 */
	readonly blobChildPrefix?: number;
	/** Maximum additional unique items across all roots. Defaults to zero. */
	readonly maxExtraItems?: number;
}

/** Verified immutable content, decoded by the selected decorators.
 * Stored identities remain unchanged by decoding.
 * @internal
 */
export type SeaBlobTreeItem =
	| { readonly kind: "blob"; readonly id: SeaTreeId; readonly bytes: Uint8Array }
	| {
			readonly kind: "node";
			readonly id: SeaTreeId;
			readonly children: readonly SeaTreeId[];
	  };

/** Independent streams from one snapshot selection.
 * Consumers must cancel both streams and must observe content failures.
 * @internal
 */
export interface SeaSessionLoad {
	/** Selected snapshot followed by its gap-free event suffix. */
	readonly events: SeaStream<SeaLoadResult>;
	/** Finite advisory content for that same selected snapshot. */
	readonly content: SeaStream<SeaBlobTreeItem>;
}

/** Selected or published snapshot.
 * @internal
 */
export interface SeaSnapshot {
	/** Snapshot result discriminant. */
	readonly kind: "snapshot";
	/** Included committed event. */
	readonly atEvent: bigint;
	/** Immutable snapshot root. */
	readonly root: SeaTreeId;
}

/** One committed opaque event.
 * @internal
 */
export interface SeaEvent {
	/** Event result discriminant. */
	readonly kind: "event";
	/** Service-authored membership transition or explicit application submission. */
	readonly eventType: "application" | "joined" | "left";
	/** Committed archive position. */
	readonly position: bigint;
	/** Decoded application payload. */
	readonly payload: Uint8Array;
	/** Referenced content, if present. */
	readonly blobTree?: SeaTreeId;
	/** Membership identity. */
	readonly session: Uint8Array;
	/** Latest event incorporated by this author. */
	readonly reference?: bigint;
	/** Minimum reference observed by the sequencer. */
	readonly minimumReference?: bigint;
}

/** Monitored history progress, separate from application events.
 * @internal
 */
export interface SeaProgress {
	/** Progress result discriminant. */
	readonly kind: "progress";
	/** Last delivered position. */
	readonly previous?: bigint;
	/** Latest known position. */
	readonly latestKnown?: bigint;
	/** Current delivery state. */
	readonly status: "StreamingBacklog" | "AwaitingNewItems" | "FallenBehind";
}

/** Closed history/load result cases.
 * @internal
 */
export type SeaLoadResult = SeaSnapshot | SeaEvent | SeaProgress;

/** Latest snapshot and optional publisher authority.
 * @internal
 */
export interface SeaSnapshotCoordination {
	/** Latest publication position. */
	readonly latest?: bigint;
	/** Current Sea-selected publisher fence. */
	readonly fence?: bigint;
}

/** Cancellation-owned stream; concurrent reads are rejected.
 * @internal
 */
export interface SeaStream<Item> {
	/** Reads one item or returns undefined at completion. */
	next(): Promise<Item | undefined>;
	/** Cancels pending reads and releases owned resources. */
	cancel(): void;
}

/** Non-Fluid-specific session operations with explicit membership lifetime.
 * @internal
 */
export interface SeaSignalMember {
	/** Document-scoped live connection identity. */
	readonly id: Uint8Array;
	/** Opaque public metadata. */
	readonly metadata: Uint8Array;
}

/** Requested delivery semantics; best effort permits reliable fallback.
 * @internal
 */
export type SeaSignalDelivery = "reliable" | "bestEffort";

/** Membership observations and opaque transient messages, without document positions.
 * @internal
 */
export type SeaSignalEvent =
	| { readonly kind: "members"; readonly members: readonly SeaSignalMember[] }
	| { readonly kind: "joined"; readonly member: SeaSignalMember }
	| { readonly kind: "left"; readonly id: Uint8Array }
	| {
			readonly kind: "message";
			readonly sender: Uint8Array;
			readonly target?: Uint8Array;
			readonly payload: Uint8Array;
			readonly delivery: SeaSignalDelivery;
	  };

/** Independent ephemeral messaging connection; no persistence, replay, or ordering with events.
 * @internal
 */
export interface SeaSignals {
	/** Sends to one current member, or broadcasts including self; completion means admission only. */
	send(
		payload: Uint8Array,
		options?: { readonly target?: Uint8Array; readonly delivery?: SeaSignalDelivery },
	): Promise<void>;
	/** Reads one live event; concurrent reads are rejected and close wakes a pending read. */
	next(): Promise<SeaSignalEvent | undefined>;
	/** Ends signal membership without closing archive access. */
	close(): Promise<void>;
}

/** Non-Fluid-specific session operations with explicit membership lifetime.
 * @internal
 */
export interface SeaSession {
	/** Sequencer-allocated identity in canonical eight-byte big-endian form. */
	readonly sessionId: Uint8Array;
	/** Opens independent document messaging; archive compression does not transform signal payloads. */
	openSignals(member: SeaSignalMember): Promise<SeaSignals>;
	/** Backend-assigned identity for reopening on the same service. */
	readonly document: Uint8Array;
	/**
	 * Announces immutable public member metadata, returning its ordered position.
	 * Exact retries are idempotent; changing metadata is rejected.
	 * Close, replacement, and service recovery append an ordered departure.
	 * Payload encryption and compression do not protect this control metadata.
	 */
	announceMembership(metadata: Uint8Array): Promise<bigint>;
	/**
	 * Reports the lowest reference that future submissions can use, in author-call order.
	 * Account for pending edits before reporting. The service can ignore this hint.
	 * Reporting does not append an event or advance the durable floor by itself.
	 */
	reportProgress(reference: bigint): Promise<void>;
	/** Uploads a blob through the selected stack. */
	putBlob(payload: Uint8Array): Promise<SeaTreeId>;
	/** Fetches and decodes a blob. */
	getBlob(id: SeaTreeId): Promise<Uint8Array>;
	/** Publishes an immutable sequence of available children. Empty sequences and repeated references are valid. */
	putNode(children: readonly SeaTreeId[]): Promise<SeaTreeId>;
	/** Computes an ordered node identity locally. This does not establish availability. */
	nodeId(children: readonly SeaTreeId[]): SeaTreeId;
	/** Sizes a fitting prefix from start, including request framing and each node's retrieval constraint. */
	sizeNodeBatch(
		counts: readonly number[],
		start?: number,
	): { readonly count: number; readonly bytes: number };
	/** Publishes one child-first batch. Missing lists are nonempty and need not be exhaustive. */
	putNodes(
		nodes: readonly (readonly SeaTreeId[])[],
	): Promise<
		| { readonly kind: "complete" }
		| { readonly kind: "missing"; readonly missing: readonly SeaTreeId[] }
	>;
	/** Reads all child identities in stored order, including repeated references. */
	getNode(id: SeaTreeId): Promise<readonly SeaTreeId[]>;
	/** Reads roots and bounded advisory descendants; repeated items are permitted. */
	getBlobTrees(
		roots: readonly SeaTreeId[],
		hint?: SeaBlobTreeHint,
	): SeaStream<SeaBlobTreeItem>;
	/** Submits a new opaque event; equal inputs are distinct submissions. */
	submit(
		reference: bigint | undefined,
		payload: Uint8Array,
		blobTree?: SeaTreeId,
	): Promise<bigint>;
	/** Reads bounded or live monitored history. */
	read(after?: bigint, stopAfter?: bigint): SeaStream<SeaLoadResult>;
	/** Loads a snapshot and its gap-free suffix. */
	load(required?: bigint, hint?: SeaBlobTreeHint): Promise<SeaSessionLoad>;
	/** Returns the newest snapshot at or before an inclusive bound, or the latest if absent. */
	getSnapshot(required?: bigint): Promise<SeaSnapshot | undefined>;
	/** Registers explicit snapshot participation. */
	coordinateSnapshots(
		participation: "readOnly" | "seaSelected" | "clientSelected",
	): Promise<SeaStream<SeaSnapshotCoordination>>;
	/** Conditionally publishes by identity. The receiving service checks both dependencies. */
	publishSnapshot(
		parent: bigint | undefined,
		fence: bigint | undefined,
		position: bigint,
		root: SeaTreeId,
	): Promise<SeaSnapshot>;
	/** Closes this membership, leaving other sessions and shared service storage intact. */
	close(): Promise<void>;
}

/** Independent memory namespace, shared only through this explicit object.
 * @internal
 */
export interface SeaMemoryService {
	/** Creates a document when its identity is undefined, otherwise opens it. */
	open(document: Uint8Array | undefined, options: SeaSessionOptions): Promise<SeaSession>;
	/** Releases service ownership; existing sessions retain their own resources. */
	close(): void;
}

/** Build artifact selection, independent of per-session compression settings.
 * @internal
 */
export interface SeaMemoryBundleOptions {
	/** Selects compiled capabilities without enabling decorators implicitly. */
	readonly configuration?: "memory" | "memory-compression";
	/** Browser fetch initialization or Node.js filesystem initialization. */
	readonly environment?: "browser" | "node";
}
