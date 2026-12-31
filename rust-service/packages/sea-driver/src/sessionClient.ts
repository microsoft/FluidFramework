/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	SeaEvent,
	SeaLoadResult,
	SeaSession,
	SeaSessionOptions,
	SeaSignalMember,
	SeaSignals,
	SeaSnapshotCoordination,
	SeaStream,
	SeaTreeId,
	SeaBlobTreeHint,
	SeaBlobTreeItem,
} from "@fluidframework/sea-typescript/internal";

import { MessageType } from "@fluidframework/driver-definitions/internal";
import { Deferred } from "@fluidframework/core-utils/internal";

import {
	digestKey,
	finishCleanup,
	hexToBytes,
	sessionError,
	sessionStatus,
	setupAndCloseError,
} from "./lifecycleHelpers.js";
import { SummaryDirectory, SummaryWriter } from "./summaryCodec.js";
import { SummaryReader } from "./summaryReader.js";
import type {
	BlobUpload,
	DriverSnapshot,
	NodeSession,
	ProjectedOperation,
	ProjectedOperationSubscription,
	ProjectedReadPage,
	SeaDriverClient,
	SummaryEntry,
	SummaryPublication,
} from "./wasmClient.js";

/** Opens a concrete neutral session, retaining service ownership and bundle configuration in the closure.
 * @internal
 */
export type SeaSessionFactory = (
	document: Uint8Array | undefined,
	options: SeaSessionOptions,
) => Promise<SeaSession>;

/** Application-owned choice of snapshot election policy.
 * @internal
 */
export type SeaSnapshotParticipation = "readOnly" | "seaSelected" | "clientSelected";

/** Bounded decoded-content retention and opt-in direct-load prefetch.
 * @internal
 */
export interface SeaSessionDriverOptions {
	/** Sent identically to opening and direct load. Without a host policy or hint, only roots are requested. */
	readonly loadingHint?: SeaBlobTreeHint;
	/** Maximum retained decoded bytes, including names blobs and typed identities. Defaults to 16 MiB. */
	readonly contentCacheBytes?: number;
	/** Maximum retained content objects. Defaults to 1024. */
	readonly contentCacheObjects?: number;
}

interface ProjectedReader {
	readonly stream: SeaStream<SeaLoadResult>;
	reject?: (error: unknown) => void;
}

/** Registration, authority and projected readers live and retire with one SEA session. */
class SessionMembership {
	private closeTask: Promise<void> | undefined;
	public readonly stagedSnapshots = new Map<
		string,
		{
			expectedParent: Uint8Array | undefined;
			atEvent: Uint8Array;
			root: Uint8Array;
			fence: bigint | undefined;
		}
	>();
	public closing: Promise<void> | undefined;
	public readonly lost = new Deferred<never>();
	public readonly subscriptions = new Set<ProjectedReader>();
	public snapshots: SeaStream<SeaSnapshotCoordination> | undefined;
	public fence: bigint | undefined;
	public failure: unknown;

	public constructor(
		public readonly session: SeaSession,
		public readonly identity?: Uint8Array,
	) {
		// Direct sessions have no Fluid signal registration waiting on this promise.
		void this.lost.promise.catch(() => {});
	}

	public checkActive(): void {
		if (this.failure !== undefined) throw this.failure;
	}

	public async close(): Promise<void> {
		this.closeTask ??= this.session.close();
		await this.closeTask;
	}

	public takeReaders(): ProjectedReader[] {
		const readers = [...this.subscriptions];
		this.subscriptions.clear();
		return readers;
	}
}

interface PendingContentRead {
	readonly id: SeaTreeId;
	readonly result: Deferred<SeaBlobTreeItem>;
}

interface ContentReadQueue {
	readonly generation: number;
	readonly reads: Map<string, PendingContentRead>;
	readonly pending: PendingContentRead[];
}

/** Projection state at one published snapshot, independent of later stream delivery. */
interface ProjectionCheckpoint {
	readonly version: 1;
	readonly atEvent: string;
	readonly positions: readonly (readonly [string, string])[];
	readonly members: readonly (readonly [string, string, "read" | "write"])[];
}

/** Metadata-only and explicit leaf requests never speculate. */
const noExtras = { blobChildPrefix: 0, maxExtraItems: 0 };
const directoryReadBatchSize = 4096;
const contentReadBatchSize = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Only SEA positions need a hash index. Fluid sequences are dense from the first retained entry. */
class ProjectionIndex {
	private firstSequence = 1n;
	private readonly offsets = new Map<bigint, number>();
	private readonly positions: bigint[] = [];
	private readonly floors: (number | undefined)[] = [];

	public get nextSequence(): bigint {
		return this.firstSequence + BigInt(this.positions.length);
	}

	public position(sequence: bigint): bigint | undefined {
		return this.positions[Number(sequence - this.firstSequence)];
	}

	public sequence(position: bigint): bigint | undefined {
		const offset = this.offsets.get(position);
		return offset === undefined ? undefined : this.firstSequence + BigInt(offset);
	}

	/** Replays reuse the original offset. Only the first entry sets the sequence origin. */
	private ensureOffset(position: bigint, firstSequence: bigint): number {
		const existing = this.offsets.get(position);
		if (existing !== undefined) return existing;
		const last = this.positions.at(-1);
		if (last !== undefined && position < last)
			throw new Error("Cannot project SEA positions out of order");
		const offset = this.positions.length;
		if (offset === 0) this.firstSequence = firstSequence;
		this.offsets.set(position, offset);
		this.positions.push(position);
		this.floors.push(undefined);
		return offset;
	}

	/** Checkpoint validation guarantees contiguous sequences even when the prefix was dropped. */
	public ensureSequence(position: bigint, firstSequence = 1n): bigint {
		const offset = this.ensureOffset(position, firstSequence);
		return this.firstSequence + BigInt(offset);
	}

	public project(item: SeaEvent): { sequenceNumber: bigint; minimumSequenceNumber: bigint } {
		const floor =
			item.minimumReference === undefined
				? undefined
				: this.offsets.get(item.minimumReference);
		if (item.minimumReference !== undefined && floor === undefined) {
			throw new Error("SEA minimum reference is missing from the retained projection");
		}
		const offset = this.ensureOffset(item.position, 1n);
		this.floors[offset] = floor;
		return {
			sequenceNumber: this.firstSequence + BigInt(offset),
			minimumSequenceNumber: floor === undefined ? 0n : this.firstSequence + BigInt(floor),
		};
	}

	public checkpoint(position: bigint): [string, string][] {
		const end = this.offsets.get(position);
		if (end === undefined) throw new Error("snapshot position is not projected");
		const start = this.floors[end] ?? 0;
		return this.positions
			.slice(start, end + 1)
			.map((at, i) => [at.toString(), (this.firstSequence + BigInt(start + i)).toString()]);
	}
}

/** Projects neutral SEA sessions into the Fluid driver contract without owning a WASM loader.
 * @internal
 */
export class SeaSessionDriverClient implements SeaDriverClient {
	/** Reports current publication eligibility without transferring the nomination fence. */
	public get canPublishSnapshot(): boolean {
		return (
			this.session !== undefined &&
			this.membership?.failure === undefined &&
			(this.participation === "clientSelected" ||
				(this.participation === "seaSelected" && this.membership?.fence !== undefined))
		);
	}
	/** Identity assigned to the currently open membership. */
	public get sessionId(): Uint8Array | undefined {
		return this.membership?.identity?.slice();
	}
	/** Membership records already occupy the projected history, without synthetic joins. */
	public readonly applicationSequenceOffset = 0;
	/** Announced modes are retained to distinguish read-only audience from writer quorum. */
	private readonly membershipModes = new Map<string, "read" | "write">();
	private readonly membershipPositions = new Map<string, { joined: bigint; left?: bigint }>();
	private projectionCursor: bigint | undefined;
	private projectionBase: ProjectionCheckpoint | undefined;
	private projectionDocument: string | undefined;
	private direct = false;
	private projection = new ProjectionIndex();
	/** Current document membership, independent of the factory's shared service. */
	private membership: SessionMembership | undefined;

	private get session(): SeaSession | undefined {
		return this.membership?.session;
	}
	/** Owned document identity, retained for lazy storage access after delta membership ends. */
	private archiveDocument: Uint8Array | undefined;
	/** Restrict node operations to their session without exposing mutable membership state. */
	private readonly nodeSessions = new WeakMap<SeaSession, NodeSession>();
	/** Unannounced archive session, never used to resume delta author authority. */
	private archiveSession: Promise<SeaSession> | undefined;
	/** Pending close retained so reopening never races prior membership disposal. */
	private closing: Promise<void> = Promise.resolve();
	/** Membership replacement blocks new archive reads until its setup finishes. */
	private transition: Promise<unknown> | undefined;
	/** Admitted finite reads and blob uploads must settle before membership replacement or close. */
	private readonly archiveOperations = new Set<Promise<unknown>>();
	/** Summary preparation spans multiple archive operations and may survive a reconnect. */
	private readonly summaryDocuments = new Set<Uint8Array>();
	/** Event subscription retained until transferred to the driver. */
	private eventStream: SeaStream<SeaLoadResult> | undefined;
	/** Resume position captured when the event stream is opened. */
	private eventResumeAfter: bigint | undefined;
	private openingReference: bigint | undefined;
	private openingLoad: ReturnType<SeaDriverClient["latestSnapshot"]> | undefined;
	private contentStream: SeaStream<SeaBlobTreeItem> | undefined;
	/** Opening recovery belongs to live membership, unlike admitted finite archive operations. */
	private readonly openingReads = new Set<SeaStream<SeaBlobTreeItem>>();
	private contentTask: Promise<void> | undefined;
	private contentFailure: { readonly error: unknown } | undefined;
	private readonly contentObservers = new Set<(error: unknown) => void>();
	private readonly contentCache = new Map<string, { item: SeaBlobTreeItem; size: number }>();
	private readonly contentReadQueues = new Map<SeaSession, ContentReadQueue>();
	/** Isolates one-extra-item requests per distinct root and effective hint. */
	private readonly nodeReads = new Map<
		SeaSession,
		Map<string, ReturnType<SeaDriverClient["fetchNode"]>>
	>();
	private contentBytes = 0;
	private contentGeneration = 0;
	private readonly cacheBytes: number;
	private readonly cacheObjects: number;
	private loadingHint: SeaBlobTreeHint;
	private pendingEventItem: SeaLoadResult | undefined;
	private announcedPosition: bigint | undefined;

	/** Uses a caller-owned factory for every create, open, and reconnect. */
	public constructor(
		private readonly factory: SeaSessionFactory,
		private readonly participation: SeaSnapshotParticipation,
		options: SeaSessionDriverOptions = {},
	) {
		this.loadingHint = { ...options.loadingHint };
		this.cacheBytes = options.contentCacheBytes ?? 16 * 1024 * 1024;
		this.cacheObjects = options.contentCacheObjects ?? 1024;
		for (const limit of [this.cacheBytes, this.cacheObjects]) {
			if (!Number.isSafeInteger(limit) || limit < 0)
				throw new Error("content cache limits must be nonnegative safe integers");
		}
	}

	/** Requires live membership for all archive and author operations. */
	private current(): SeaSession {
		return this.currentMembership().session;
	}

	private currentMembership(): SessionMembership {
		if (this.membership === undefined) throw new Error("SEA session is not open");
		return this.membership;
	}

	private checkPublisher(membership: SessionMembership, fence: bigint | undefined): void {
		if (this.membership !== membership)
			throw new Error("summary publication requires its original session");
		membership.checkActive();
		if (!this.canPublishSnapshot || membership.fence !== fence)
			throw new Error("summary publication requires its original nomination");
	}

	/** Serializes membership changes and drains archive operations admitted before replacement. */
	private replace<Result>(operation: () => Promise<Result>): Promise<Result> {
		const previous = this.transition ?? Promise.resolve();
		const replacement = previous
			.catch(() => {})
			.then(async () => {
				await Promise.allSettled([...this.archiveOperations]);
				return operation();
			});
		this.transition = replacement;
		const settled = (): void => {
			if (this.transition === replacement) this.transition = undefined;
		};
		void replacement.then(settled, settled);
		return replacement;
	}

	/** Pins finite reads and blob uploads to a session without serializing independent operations. */
	private async withArchiveSession<Result>(
		operation: (session: SeaSession) => Promise<Result>,
	): Promise<Result> {
		while (this.transition !== undefined) await this.transition;
		if (this.session === undefined && this.archiveDocument !== undefined) {
			const document = this.archiveDocument;
			this.archiveSession ??= this.closing.then(() => this.openArchiveSession(document));
		}
		const session = this.session ?? this.archiveSession ?? this.current();
		const result = Promise.resolve(session).then(operation);
		this.archiveOperations.add(result);
		try {
			return await result;
		} finally {
			this.archiveOperations.delete(result);
		}
	}

	/** Opens content access without announcing a new Fluid delta membership. */
	private async openArchiveSession(document: Uint8Array): Promise<SeaSession> {
		const session = await this.factory(document, { skipOpeningLoad: true });
		let stream: SeaStream<SeaLoadResult> | undefined;
		try {
			stream = session.read(this.projectionCursor);
			await stream.next();
			return session;
		} catch (error) {
			await session.close();
			throw error;
		} finally {
			stream?.cancel();
		}
	}

	/** Creates backend-assigned document storage after admitted archive reads finish. */
	public create(): Promise<Uint8Array> {
		if (this.summaryDocuments.size !== 0)
			return Promise.reject(new Error("cannot change document during summary publication"));
		return this.replace(() => this.createSession());
	}

	/** Reject cross-document replacement without holding an archive session across nested reads. */
	public async withSummaryDocument<Result>(operation: () => Promise<Result>): Promise<Result> {
		const original = this.archiveDocument;
		if (original === undefined) throw new Error("summary document changed");
		const pin = original.slice();
		this.summaryDocuments.add(pin);
		try {
			while (this.transition !== undefined) await this.transition;
			if (
				this.archiveDocument === undefined ||
				bytesKey(pin) !== bytesKey(this.archiveDocument)
			)
				throw new Error("summary document changed");
			return await operation();
		} finally {
			this.summaryDocuments.delete(pin);
		}
	}

	/** A reconnect may change the transport and its limits, but not a pending summary's destination. */
	private replaceDocument(
		document: Uint8Array,
		operation: (id: Uint8Array) => Promise<void>,
	): Promise<void> {
		// Buffer.slice() aliases caller-owned bytes across the queued replacement.
		const id = Uint8Array.from(document);
		for (const pinned of this.summaryDocuments) {
			if (bytesKey(id) !== bytesKey(pinned))
				return Promise.reject(new Error("cannot change document during summary publication"));
		}
		return this.replace(() => operation(id));
	}

	/** Allocates document storage within the exclusive membership transition. */
	private async createSession(): Promise<Uint8Array> {
		this.disconnect();
		await this.reconnect();
		const session = await this.factory(undefined, { skipOpeningLoad: true });
		this.membership = new SessionMembership(session);
		this.archiveDocument = Uint8Array.from(session.document);
		this.direct = false;
		return this.archiveDocument.slice();
	}

	/** Opens fresh membership and restores the projection before reading the snapshot suffix. */
	public openSession(
		document: Uint8Array,
		session: Uint8Array,
		resumeAfter?: Uint8Array,
		purpose?: "storage" | "delta" | "resume",
	): Promise<void> {
		return this.replaceDocument(document, (id) =>
			this.replaceSession(id, session, resumeAfter, false, purpose),
		);
	}

	/** Opens native-position delivery without reading or projecting the archive. */
	public openDirectSession(
		document: Uint8Array,
		session: Uint8Array,
		resumeAfter?: Uint8Array,
		prefetchBlobs?: boolean,
	): Promise<void> {
		return this.replaceDocument(document, (id) => {
			if (prefetchBlobs !== undefined) {
				this.loadingHint = {
					maxExtraItems: this.loadingHint.maxExtraItems ?? 4096,
					blobChildPrefix: prefetchBlobs ? 0xffff_ffff : 1,
				};
			}
			return this.replaceSession(id, session, resumeAfter, true);
		});
	}

	/** Establishes delivery and snapshot coordination inside an exclusive membership transition. */
	private async replaceSession(
		document: Uint8Array,
		_session: Uint8Array,
		resumeAfter?: Uint8Array,
		direct = false,
		purpose?: "storage" | "delta" | "resume",
	): Promise<void> {
		this.disconnect();
		await this.reconnect();
		const reference = decodePosition(resumeAfter);
		const session = await this.factory(document, {
			...(reference === undefined ? {} : { reference }),
			...(direct && reference === undefined
				? { loadingHint: this.loadingHint }
				: { skipOpeningLoad: true }),
		});
		this.archiveDocument = Uint8Array.from(session.document);
		const membership = new SessionMembership(session, Uint8Array.from(session.sessionId));
		this.membership = membership;
		try {
			const sameDocument =
				this.projectionDocument === bytesKey(document) && this.direct === direct;
			const resume =
				sameDocument &&
				purpose === "resume" &&
				reference !== undefined &&
				this.projection.sequence(reference) !== undefined;
			if (!sameDocument) {
				this.projectionBase = undefined;
				this.projectionDocument = bytesKey(document);
			}
			this.direct = direct;
			this.openingReference = reference;
			if (!resume) {
				this.projection = new ProjectionIndex();
				this.membershipModes.clear();
				this.membershipPositions.clear();
				this.projectionCursor = undefined;
			}
			let openingPage: ProjectedReadPage | undefined;
			if (!direct && !resume) {
				if (this.projectionBase === undefined) {
					const snapshot = await this.current().getSnapshot(reference);
					if (snapshot !== undefined) {
						if (snapshot.root.kind !== "node") throw new Error("invalid Fluid snapshot root");
						const { metadata, prefetched } = await this.resolveWrapper(
							this.current(),
							snapshot.root.bytes,
							0,
						);
						this.projectionBase = parseCheckpoint(
							prefetched?.kind === "blob"
								? prefetched.bytes
								: await this.current().getBlob(metadata),
							snapshot.atEvent,
						);
					}
				}
				if (this.projectionBase !== undefined) {
					for (const [position, sequence] of this.projectionBase.positions) {
						this.projection.ensureSequence(BigInt(position), BigInt(sequence));
					}
					for (const [id, joined, mode] of this.projectionBase.members) {
						this.membershipModes.set(id, mode);
						this.membershipPositions.set(id, { joined: BigInt(joined) });
					}
					this.projectionCursor = BigInt(this.projectionBase.atEvent);
				}
				const page = await this.readProjectedFrom(session);
				const start = this.readStart(reference);
				if (purpose === "delta") {
					openingPage = page;
				} else if (purpose === undefined) {
					this.eventStream = session.read(start);
					this.eventResumeAfter = start;
				}
			}
			await this.registerSnapshots(membership);
			sessionStatus.set(this, {
				get fence() {
					return membership.fence;
				},
				get failure() {
					return membership.failure;
				},
				lost: membership.lost.promise,
				readSetup: async (after) => {
					const prefix = openingPage;
					openingPage = undefined;
					if (prefix === undefined) return this.readProjectedFrom(session, after, membership);
					// Catch up through the announcement without re-reading the opening history.
					const tail = await this.readProjectedFrom(session, prefix.cursor, membership);
					return { ...tail, operations: [...prefix.operations, ...tail.operations] };
				},
				finishClose: async () => this.awaitClose(membership.closing),
			});
		} catch (error) {
			this.disconnect();
			try {
				await this.reconnect();
			} catch (closeError) {
				throw setupAndCloseError(error, closeError);
			}
			throw error;
		}
	}

	private async registerSnapshots(membership: SessionMembership): Promise<void> {
		try {
			const stream = await membership.session.coordinateSnapshots(this.participation);
			if (membership !== this.membership) {
				stream.cancel();
				membership.checkActive();
			}
			membership.snapshots = stream;
			const state = await stream.next();
			membership.checkActive();
			if (state === undefined) {
				throw Object.assign(new Error("SEA snapshot registration ended"), { canRetry: true });
			}
			membership.fence = state.fence;
			void this.watchSnapshots(membership, stream);
		} catch (error) {
			throw sessionError(error, "SEA snapshot registration");
		}
	}

	/** Continuously observes nomination changes without blocking publication on a notification read. */
	private async watchSnapshots(
		membership: SessionMembership,
		stream: SeaStream<SeaSnapshotCoordination>,
	): Promise<void> {
		try {
			while (this.membership === membership) {
				const state = await stream.next();
				if (this.membership !== membership) return;
				if (state === undefined) {
					throw Object.assign(new Error("SEA snapshot registration ended"), {
						canRetry: true,
					});
				}
				membership.fence = state.fence;
			}
		} catch (error) {
			if (this.membership !== membership) return;
			membership.failure ??= sessionError(error, "SEA snapshot registration");
			const readers = membership.takeReaders();
			for (const reader of readers) {
				try {
					reader.stream.cancel();
				} catch (closeError) {
					membership.failure = setupAndCloseError(membership.failure, closeError);
				}
			}
			for (const reader of readers) reader.reject?.(membership.failure);
			membership.lost.reject(membership.failure);
		}
	}

	/** Announces Fluid metadata while keeping its interpretation above the neutral session API. */
	public async announceMembership(metadata: Uint8Array): Promise<void> {
		const session = this.current();
		const position = await session.announceMembership(metadata);
		if (session === this.session) this.announcedPosition = position;
	}

	/** Forwards the canonical reference to the current author without projecting a Fluid operation. */
	public async reportProgress(reference: Uint8Array): Promise<void> {
		const position = decodePosition(reference);
		if (position === undefined) throw new Error("progress requires a SEA position");
		await this.current().reportProgress(position);
	}

	/** Keeps reconstruction local to this handoff. The memoized opening retains only metadata. */
	public async loadDirectSnapshot(): Promise<
		| (DriverSnapshot & {
				entries: readonly SummaryEntry[];
				emptyDirectories: readonly string[];
		  })
		| undefined
	> {
		const session = this.current();
		const reader = new SummaryReader();
		const snapshot = await this.prepareOpeningLoad(session, reader);
		if (snapshot === undefined) return undefined;
		await this.contentTask;
		if (this.session !== session) throw new Error("SEA opening load was cancelled");
		await this.loadDirectories(session, snapshot.publishedRoot, reader, true);
		if (this.session !== session) throw new Error("SEA opening load was cancelled");
		const emptyDirectories: string[] = [];
		const entries = reader.entries(snapshot.publishedRoot, (path) =>
			emptyDirectories.push(path),
		);
		return { ...snapshot, entries, emptyDirectories };
	}

	/** Starts the independent event and content streams only once, including for event-only callers. */
	private prepareOpeningLoad(
		session: SeaSession,
		reader?: SummaryReader,
	): ReturnType<SeaDriverClient["latestSnapshot"]> {
		if (!this.direct || session !== this.session)
			throw new Error("opening snapshot requires a live direct session");
		this.openingLoad ??= (async () => {
			if (this.openingReference !== undefined) {
				// Recovery retains the tree. Transfer this same suffix reader to live delivery.
				this.eventStream = session.read(this.openingReference);
				this.eventResumeAfter = this.openingReference;
				return undefined;
			}
			const loaded = await session.load(undefined, this.loadingHint);
			if (session !== this.session) {
				loaded.events.cancel();
				loaded.content.cancel();
				throw new Error("SEA opening load was cancelled");
			}
			const stream = loaded.events;
			this.startContent(loaded.content, reader);
			this.eventStream = stream;
			const first = await this.observeContent(stream.next());
			if (session !== this.session) throw new Error("SEA opening load was cancelled");
			if (first === undefined)
				throw new Error("SEA opening load ended before its initial state");
			const snapshot = first.kind === "snapshot" ? first : undefined;
			if (snapshot !== undefined && snapshot.root.kind !== "node")
				throw new Error("invalid direct snapshot root");
			this.pendingEventItem = snapshot === undefined ? first : undefined;
			this.eventResumeAfter = snapshot?.atEvent;
			return snapshot === undefined
				? undefined
				: {
						id: encodePosition(snapshot.atEvent),
						publishedRoot: snapshot.root.bytes,
						projected: false,
						atEvent: encodePosition(snapshot.atEvent),
					};
		})().catch((error: unknown) => {
			if (session === this.session) {
				this.contentStream?.cancel();
				this.eventStream?.cancel();
			}
			throw error;
		});
		return this.openingLoad;
	}

	/** Drains prefetch independently of event delivery; errors remain observable after startup. */
	private startContent(stream: SeaStream<SeaBlobTreeItem>, reader?: SummaryReader): void {
		this.contentStream = stream;
		this.contentTask = (async () => {
			try {
				for (;;) {
					const item = await stream.next();
					if (this.contentStream !== stream || item === undefined) return;
					reader?.accept(item);
					this.cacheContent(item);
				}
			} catch (error) {
				if (this.contentStream === stream) {
					this.contentFailure = { error };
					for (const observer of this.contentObservers) observer(error);
					this.contentObservers.clear();
					throw error;
				}
			} finally {
				stream.cancel();
				if (this.contentStream === stream) {
					this.contentStream = undefined;
					this.contentObservers.clear();
				}
			}
		})();
		void this.contentTask.catch(() => {});
	}

	private observeContent<Result>(
		result: Promise<Result>,
		reader?: ProjectedReader,
	): Promise<Result> {
		if (this.contentFailure !== undefined) {
			void result.catch(() => {});
			return Promise.reject(this.contentFailure.error);
		}
		if (this.contentStream === undefined && reader === undefined) return result;
		return new Promise<Result>((resolve, reject) => {
			const failed = (error: unknown): void => {
				this.contentObservers.delete(failed);
				reject(error);
			};
			if (reader !== undefined) reader.reject = failed;
			if (this.contentStream !== undefined) this.contentObservers.add(failed);
			void result.then((value) => {
				this.contentObservers.delete(failed);
				resolve(value);
			}, failed);
		});
	}

	private checkContentFailure(): void {
		if (this.contentFailure !== undefined) throw this.contentFailure.error;
	}

	/** Bounds both retained bytes and objects without assuming unique stream items or coverage. */
	private cacheContent(item: SeaBlobTreeItem): void {
		const key = contentKey(item.id);
		const previous = this.contentCache.get(key);
		if (previous !== undefined) {
			this.contentBytes -= previous.size;
			this.contentCache.delete(key);
		}
		const size =
			item.id.bytes.length +
			(item.kind === "blob" ? item.bytes.length : item.children.length * 32);
		if (size > this.cacheBytes || this.cacheObjects === 0) return;
		while (
			this.contentBytes + size > this.cacheBytes ||
			this.contentCache.size >= this.cacheObjects
		) {
			const oldest = this.contentCache.entries().next().value;
			if (oldest === undefined) break;
			this.contentCache.delete(oldest[0]);
			this.contentBytes -= oldest[1].size;
		}
		this.contentCache.set(key, { item: copyContent(item), size });
		this.contentBytes += size;
	}

	/** Coalesces concurrent readers while returning independently owned content to each caller. */
	private async readContent(session: SeaSession, id: SeaTreeId): Promise<SeaBlobTreeItem> {
		this.checkContentFailure();
		const key = contentKey(id);
		const cached = this.contentCache.get(key);
		if (cached !== undefined) return copyContent(cached.item);
		let queue = this.contentReadQueues.get(session);
		if (queue === undefined) {
			queue = {
				generation: this.contentGeneration,
				reads: new Map(),
				pending: [],
			};
			this.contentReadQueues.set(session, queue);
			const scheduled = queue;
			queueMicrotask(() => {
				void this.drainContentReads(session, scheduled);
			});
		}
		let read = queue.reads.get(key);
		if (read === undefined) {
			read = { id, result: new Deferred<SeaBlobTreeItem>() };
			queue.reads.set(key, read);
			queue.pending.push(read);
		}
		return copyContent(await read.result.promise);
	}

	private async drainContentReads(
		session: SeaSession,
		queue: ContentReadQueue,
	): Promise<void> {
		while (queue.pending.length > 0) {
			const batch = queue.pending.splice(0, contentReadBatchSize);
			try {
				const items = await this.readContents(
					session,
					batch.map((read) => read.id),
					{ generation: queue.generation },
				);
				for (const [index, read] of batch.entries()) {
					const item = items[index];
					if (item === undefined)
						throw new Error("SEA content response omitted its requested root");
					read.result.resolve(item);
				}
			} catch (error) {
				for (const read of batch) read.result.reject(error);
			} finally {
				for (const read of batch) queue.reads.delete(contentKey(read.id));
			}
		}
		this.contentReadQueues.delete(session);
	}

	/** Retains requested roots independently of the cache and retries roots omitted by response limits. */
	private async readContents(
		session: SeaSession,
		ids: readonly SeaTreeId[],
		options: {
			generation?: number;
			hint?: SeaBlobTreeHint;
			accept?: (item: SeaBlobTreeItem) => void;
		} = {},
	): Promise<SeaBlobTreeItem[]> {
		const found = new Map<string, SeaBlobTreeItem>();
		await this.consumeContents(session, ids, {
			...options,
			accept: (item, requested) => {
				options.accept?.(item);
				if (requested) found.set(contentKey(item.id), copyContent(item));
			},
		});
		return ids.map((id) => {
			const item = found.get(contentKey(id));
			if (item === undefined)
				throw new Error("SEA content response omitted its requested root");
			return item;
		});
	}

	/** Delivers borrowed items as they arrive and tracks only outstanding identities across batches. */
	private async consumeContents(
		session: SeaSession,
		ids: readonly SeaTreeId[],
		{
			generation = this.contentGeneration,
			hint = noExtras,
			accept,
			opening = false,
		}: {
			generation?: number;
			hint?: SeaBlobTreeHint;
			accept: (item: SeaBlobTreeItem, requested: boolean) => void;
			opening?: boolean;
		},
	): Promise<void> {
		this.checkContentFailure();
		if (
			ids.some((id) => !this.contentCache.has(contentKey(id))) &&
			this.contentTask !== undefined
		) {
			await this.contentTask;
		}
		this.checkContentFailure();
		const missing = new Map(ids.map((id) => [contentKey(id), id]));
		for (const key of missing.keys()) {
			const cached = this.contentCache.get(key);
			if (cached !== undefined) {
				missing.delete(key);
				accept(cached.item, true);
			}
		}
		while (missing.size > 0) {
			if (opening && session !== this.session)
				throw new Error("SEA opening load was cancelled");
			const roots: SeaTreeId[] = [];
			for (const id of missing.values()) {
				roots.push(id);
				if (roots.length === directoryReadBatchSize) break;
			}
			const pendingRoots = new Set(roots.map(contentKey));
			const onlyBlobs = roots.every((root) => root.kind === "blob");
			const firstRoot = roots[0];
			if (firstRoot === undefined) throw new Error("SEA content request has no roots");
			const stream = session.getBlobTrees(roots, hint);
			if (opening) this.openingReads.add(stream);
			try {
				let first = true;
				for (;;) {
					const item = await this.observeContent(stream.next());
					if (opening && session !== this.session)
						throw new Error("SEA opening load was cancelled");
					if (first && (item === undefined || contentKey(item.id) !== contentKey(firstRoot))) {
						throw new Error("SEA content response omitted its requested root");
					}
					if (item === undefined) break;
					if (item.kind !== item.id.kind) throw new Error("SEA content has an incorrect kind");
					first = false;
					const key = contentKey(item.id);
					accept(item, missing.delete(key));
					if (generation === this.contentGeneration) this.cacheContent(item);
					pendingRoots.delete(key);
					if (onlyBlobs && pendingRoots.size === 0) {
						break;
					}
				}
			} finally {
				if (opening) this.openingReads.delete(stream);
				stream.cancel();
			}
		}
	}

	/** Opens the neutral relay without adding signal traffic to event history. */
	public openSignals(member: SeaSignalMember): Promise<SeaSignals> {
		return this.current().openSignals(member);
	}

	/** Submits serialized Fluid data as a new event.
	 * Published summary proposals receive a separate durable adapter-owned acknowledgment.
	 * An interrupted acknowledgment is never retried implicitly.
	 */
	public async submitEvent(
		payload: Uint8Array,
		referencePosition?: Uint8Array,
		blobTree?: Uint8Array,
	): Promise<Uint8Array> {
		const membership = this.currentMembership();
		const { session, fence } = membership;
		try {
			if (this.direct)
				return encodePosition(
					await session.submit(
						decodePosition(referencePosition),
						payload,
						blobTree === undefined ? undefined : { kind: "node", bytes: blobTree },
					),
				);
			if (blobTree !== undefined)
				throw new Error("Application blob references require direct delivery");
			const message = JSON.parse(decoder.decode(payload)) as {
				type?: string;
				contents?: string | { handle?: string };
			};
			const isSummary = message.type === MessageType.Summarize;
			const proposal =
				isSummary && typeof message.contents === "string"
					? (JSON.parse(message.contents) as { handle?: string })
					: message.contents;
			const handle = typeof proposal === "object" ? proposal?.handle : undefined;
			const staged =
				isSummary && typeof handle === "string"
					? membership.stagedSnapshots.get(handle)
					: undefined;
			if (isSummary) {
				if (typeof handle !== "string")
					throw new Error("summary proposal requires a snapshot handle");
				const position = staged === undefined ? decodePosition(hexToBytes(handle)) : undefined;
				if (
					staged === undefined &&
					(await session.getSnapshot(position))?.atEvent !== position
				) {
					throw new Error("summary proposal must reference a published snapshot");
				}
				this.checkPublisher(membership, staged === undefined ? fence : staged.fence);
			}
			const position = await session.submit(decodePosition(referencePosition), payload);
			if (isSummary) {
				this.checkPublisher(membership, fence);
				const acknowledgedHandle =
					staged === undefined
						? handle
						: bytesKey(
								await this.publishSnapshotRoot(
									staged.expectedParent,
									staged.atEvent,
									staged.root,
								),
							);
				this.checkPublisher(membership, fence);
				if (handle !== undefined) membership.stagedSnapshots.delete(handle);
				await this.readProjectedFrom(
					session,
					this.projectionCursor === undefined
						? undefined
						: encodePosition(this.projectionCursor),
					membership,
				);
				this.checkPublisher(membership, fence);
				const proposalSequence = Number(this.projection.ensureSequence(position));
				await session.submit(
					position,
					encoder.encode(
						JSON.stringify({
							seaFluid: "summaryAck",
							type: MessageType.SummaryAck,
							clientSequenceNumber: -1,
							referenceSequenceNumber: proposalSequence,
							contents: {
								handle: acknowledgedHandle,
								summaryProposal: { summarySequenceNumber: proposalSequence },
							},
						}),
					),
				);
			}
			return encodePosition(position);
		} catch (error) {
			if (this.membership === membership) {
				// Closing the author can wake delivery before submitEvent rejects.
				membership.failure ??= sessionError(error, "SEA submission");
				try {
					await membership.close();
				} catch (closeError) {
					throw setupAndCloseError(error, closeError);
				}
			}
			throw error;
		}
	}

	/** Returns the latest SEA snapshot in the driver's byte-position representation. */
	public async latestSnapshot(): ReturnType<SeaDriverClient["latestSnapshot"]> {
		return this.lookupSnapshot();
	}

	/** Looks up an exact snapshot rather than accepting an earlier bounded selection. */
	public async snapshot(id: Uint8Array): ReturnType<SeaDriverClient["snapshot"]> {
		if (id.length === 32) return undefined;
		return this.lookupSnapshot(decodePosition(id));
	}

	/** Snapshot probes and version listing do not read wrapper or summary content. */
	private lookupSnapshot(position?: bigint): Promise<DriverSnapshot | undefined> {
		return this.withArchiveSession(async (session) => {
			const snapshot = await session.getSnapshot(position);
			if (snapshot === undefined || (position !== undefined && snapshot.atEvent !== position))
				return undefined;
			if (snapshot.root.kind !== "node") throw new Error("invalid SEA snapshot root");
			return {
				id: encodePosition(snapshot.atEvent),
				publishedRoot: snapshot.root.bytes,
				projected: !this.direct,
				atEvent: encodePosition(snapshot.atEvent),
			};
		});
	}

	/** Retains an upload without advancing the latest snapshot before a matching proposal. */
	public async stageSnapshotRoot(
		expectedParent: Uint8Array | undefined,
		atEvent: Uint8Array | undefined,
		root: Uint8Array,
	): Promise<Uint8Array> {
		const membership = this.currentMembership();
		membership.checkActive();
		if (atEvent === undefined)
			throw new Error("summary proposal requires a reference position");
		const handle = crypto.getRandomValues(new Uint8Array(16));
		membership.stagedSnapshots.set(bytesKey(handle), {
			fence: membership.fence,
			expectedParent:
				expectedParent === undefined ? undefined : Uint8Array.from(expectedParent),
			atEvent: Uint8Array.from(atEvent),
			root: Uint8Array.from(root),
		});
		return handle;
	}

	/** Publishes a Fluid snapshot, reserving sequence zero for the document initialization event. */
	public async publishSnapshotRoot(
		expectedParent: Uint8Array | undefined,
		atEvent: Uint8Array | undefined,
		root: Uint8Array,
	): Promise<Uint8Array> {
		const membership = this.currentMembership();
		const { session, fence } = membership;
		membership.checkActive();
		if (this.direct) {
			const position = decodePosition(atEvent);
			if (position === undefined) throw new Error("direct snapshot requires a SEA position");
			const snapshot = await session.publishSnapshot(
				decodePosition(expectedParent),
				fence,
				position,
				{ kind: "node", bytes: root },
			);
			return encodePosition(snapshot.atEvent);
		}
		this.checkPublisher(membership, fence);
		let position = decodePosition(atEvent) ?? this.projection.position(0n);
		if (position === undefined) {
			if (expectedParent !== undefined || this.projection.nextSequence !== 1n) {
				throw new Error("a snapshot must reference a known application position");
			}
			position = await session.submit(
				undefined,
				encoder.encode(JSON.stringify({ seaFluid: "initialize", version: 1 })),
				{ kind: "node", bytes: root },
			);
			this.checkPublisher(membership, fence);
			this.projection.ensureSequence(position, 0n);
		}
		const checkpoint: ProjectionCheckpoint = {
			version: 1,
			atEvent: position.toString(),
			positions: this.projection.checkpoint(position),
			members: [...this.membershipPositions]
				.filter(
					([, member]) =>
						member.joined <= position && (member.left === undefined || member.left > position),
				)
				.map(([id, member]) => [
					id,
					member.joined.toString(),
					this.membershipModes.get(id) ?? "write",
				]),
		};
		const metadata = await session.putBlob(encoder.encode(JSON.stringify(checkpoint)));
		this.checkPublisher(membership, fence);
		const snapshotRoot = await session.putNode([metadata, { kind: "node", bytes: root }]);
		this.checkPublisher(membership, fence);
		const snapshot = await session.publishSnapshot(
			decodePosition(expectedParent),
			fence,
			position,
			snapshotRoot,
		);
		return encodePosition(snapshot.atEvent);
	}

	/** Reads until caught up while preserving the continuation position of initialization events. */
	public async readProjected(after?: Uint8Array): Promise<ProjectedReadPage> {
		return this.withArchiveSession(async (session) => {
			await this.projectThrough(session, after);
			return this.readProjectedFrom(session, after);
		});
	}

	/** A submission receipt can be ahead of delivery. Assign dense numbers before seeking past it. */
	private async projectThrough(
		session: SeaSession,
		after?: Uint8Array,
		setup?: SessionMembership,
	): Promise<void> {
		if (this.direct || after === undefined) return;
		const end = this.readStart(decodePosition(after));
		if (end === undefined || this.projection.sequence(end) !== undefined) return;
		const start = this.projection.position(this.projection.nextSequence - 1n);
		await this.readProjectedFrom(
			session,
			start === undefined ? undefined : encodePosition(start),
			setup,
			{ through: end },
		);
		if (this.projection.sequence(end) === undefined)
			throw new Error("Unknown SEA projection cursor");
	}

	/** Uses the retained projection to bound delta storage reads. */
	public readProjectedRange(from: number, to: number | undefined): Promise<ProjectedReadPage> {
		if (!Number.isSafeInteger(from) || (to !== undefined && !Number.isSafeInteger(to)))
			return this.readProjected();
		return this.withArchiveSession((session) => this.readRange(session, from, to));
	}

	/** SEA excludes the start and includes the end. Only seek to positions already mapped. */
	private async readRange(
		session: SeaSession,
		from: number,
		to: number | undefined,
	): Promise<ProjectedReadPage> {
		if (this.direct) return this.readProjectedFrom(session);
		const base = this.readStart(undefined);
		const baseSequence = base === undefined ? 0n : (this.projection.sequence(base) ?? 0n);
		const last = to === undefined ? undefined : BigInt(to) - 1n;
		if (last !== undefined && last <= baseSequence) return { operations: [] };
		// For a future interval, project the gap so new events receive dense sequence numbers.
		const previous = BigInt(from) - 1n;
		const next = this.projection.nextSequence;
		const after =
			previous <= baseSequence
				? base
				: this.projection.position(previous < next ? previous : next - 1n);
		return this.readProjectedFrom(
			session,
			after === undefined ? undefined : encodePosition(after),
			undefined,
			{ from: BigInt(from), last },
		);
	}

	/** Reads through one captured session, including during exclusive projection initialization. */
	private async readProjectedFrom(
		session: SeaSession,
		after?: Uint8Array,
		setup?: SessionMembership,
		range?: { from: bigint; last: bigint | undefined } | { through: bigint },
	): Promise<ProjectedReadPage> {
		setup?.checkActive();
		if (this.direct && session === this.session) await this.prepareOpeningLoad(session);
		const start = this.readStart(decodePosition(after));
		const openingStream =
			this.direct && session === this.session && start === this.eventResumeAfter
				? this.eventStream
				: undefined;
		const opening = openingStream !== undefined;
		const stopAfter =
			range !== undefined && "through" in range
				? range.through
				: range?.last === undefined
					? undefined
					: this.projection.position(range.last);
		const stream = openingStream ?? session.read(start, stopAfter);
		const reader: ProjectedReader = { stream };
		setup?.subscriptions.add(reader);
		const cancel = (): void => {
			if (!opening && (setup === undefined || setup.subscriptions.delete(reader)))
				stream.cancel();
		};
		const operations: ProjectedOperation[] = [];
		let cursor = start === undefined ? undefined : encodePosition(start);
		let caughtUpThrough: bigint | undefined;
		try {
			for (;;) {
				const item =
					opening && this.pendingEventItem !== undefined
						? this.pendingEventItem
						: await this.observeContent(
								stream.next(),
								setup === undefined ? undefined : reader,
							);
				setup?.checkActive();
				if (opening) this.pendingEventItem = undefined;
				if (item?.kind === "progress" && item.status === "AwaitingNewItems") {
					const announced = opening ? (this.announcedPosition ?? -1n) : -1n;
					caughtUpThrough = item.latestKnown ?? -1n;
					if (announced > caughtUpThrough) caughtUpThrough = announced;
				}
				if (item?.kind === "event") {
					const operation = this.project(item);
					cursor = encodePosition(item.position);
					if (operation !== undefined && (range === undefined || "from" in range)) {
						if (range === undefined || operation.sequenceNumber >= range.from)
							operations.push(operation);
						if (range?.last !== undefined && operation.sequenceNumber >= range.last) break;
					}
				}
				// Progress can precede buffered events. Drain through its advertised cursor.
				if (
					item === undefined ||
					(caughtUpThrough !== undefined && (decodePosition(cursor) ?? -1n) >= caughtUpThrough)
				) {
					if (opening) this.eventResumeAfter = decodePosition(cursor);
					break;
				}
			}
		} catch (error) {
			try {
				cancel();
			} catch (closeError) {
				throw setupAndCloseError(error, closeError);
			}
			throw error;
		}
		cancel();
		return cursor === undefined ? { operations } : { operations, cursor };
	}

	/** A snapshot replaces its prefix; explicit older cursors cannot be served by this projection. */
	private readStart(after: bigint | undefined): bigint | undefined {
		if (this.direct) return after;
		const base =
			this.projectionBase === undefined ? undefined : BigInt(this.projectionBase.atEvent);
		if (base !== undefined && after !== undefined && after < base)
			throw new Error("requested history precedes the loaded Fluid snapshot");
		return after ?? base;
	}

	/** Transfers the pre-opened stream once; later subscriptions open independent readers. */
	public async subscribeProjected(
		after?: Uint8Array,
	): Promise<ProjectedOperationSubscription> {
		const membership = this.membership;
		if (membership === undefined) throw new Error("SEA session is not open");
		membership.checkActive();
		await this.projectThrough(membership.session, after, membership);
		membership.checkActive();
		const start = this.readStart(decodePosition(after));
		if (this.eventStream === undefined || start !== this.eventResumeAfter) {
			const previous = this.eventStream;
			this.eventStream = undefined;
			this.pendingEventItem = undefined;
			previous?.cancel();
			this.eventStream = this.current().read(start);
			this.eventResumeAfter = start;
		}
		const stream = this.eventStream;
		const content = this.contentStream;
		if (stream === undefined) throw new Error("SEA event stream is not open");
		this.eventStream = undefined;
		const reader: ProjectedReader = { stream };
		membership.subscriptions.add(reader);
		let pending = this.pendingEventItem;
		this.pendingEventItem = undefined;
		return {
			next: async () => {
				for (;;) {
					membership.checkActive();
					const item = pending ?? (await this.observeContent(stream.next(), reader));
					pending = undefined;
					membership.checkActive();
					if (item === undefined)
						throw Object.assign(new Error("SEA subscription ended"), { canRetry: true });
					if (item.kind === "event") {
						const operation = this.project(item);
						if (operation !== undefined) return operation;
					}
				}
			},
			cancel: () => {
				try {
					if (membership.subscriptions.delete(reader)) {
						reader.reject?.(new Error("SEA subscription ended"));
						stream.cancel();
					}
				} finally {
					if (this.contentStream === content) content?.cancel();
				}
			},
		};
	}

	/** Uploads an immutable blob without claiming backend deduplication measurements. */
	public async uploadBlob(payload: Uint8Array): Promise<BlobUpload> {
		const id = await this.withArchiveSession((session) => session.putBlob(payload));
		return { digest: id.bytes, sizeBytes: BigInt(payload.length), deduplicated: false };
	}

	/** Fetches a blob through the configured session stack. */
	public fetchBlob(digest: Uint8Array): Promise<Uint8Array> {
		return this.withArchiveSession(async (session) => {
			const item = await this.readContent(session, { kind: "blob", bytes: digest });
			if (item.kind !== "blob") throw new Error("SEA content is not a blob");
			return item.bytes;
		});
	}

	/** Fetches all requested blobs, retaining results independently of cache eviction. */
	public fetchBlobs(digests: readonly Uint8Array[]): Promise<readonly Uint8Array[]> {
		return this.withArchiveSession(async (session) => {
			const items = await this.readContents(
				session,
				digests.map((bytes) => ({ kind: "blob", bytes })),
			);
			return items.map((item) => {
				if (item.kind !== "blob") throw new Error("SEA content is not a blob");
				return item.bytes.slice();
			});
		});
	}

	/** Converts a flattened Fluid summary into ordered nodes with ordinary names blobs. */
	public async publishSummary(entries: readonly SummaryEntry[]): Promise<SummaryPublication> {
		const entryCount = entries.length;
		const root = new SummaryDirectory();
		for (const entry of entries) root.insert(entry);
		const digest = await this.withSummaryDocument(() => new SummaryWriter(this).write(root));
		return {
			digest,
			entryCount,
			persistedBytes: 0n,
			deduplicated: false,
		};
	}

	/** Pins node sizing and one publication attempt together across membership transitions. */
	public withNodeSession<Result>(
		operation: (session: NodeSession) => Promise<Result>,
	): Promise<Result> {
		return this.withArchiveSession(async (session) => {
			let nodes = this.nodeSessions.get(session);
			if (nodes === undefined) {
				const document = Uint8Array.from(session.document);
				nodes = {
					get document() {
						return document.slice();
					},
					nodeId: session.nodeId.bind(session),
					putBlob: session.putBlob.bind(session),
					sizeNodeBatch: session.sizeNodeBatch.bind(session),
					putNodes: session.putNodes.bind(session),
				};
				this.nodeSessions.set(session, nodes);
			}
			return operation(nodes);
		});
	}

	/** Publishes only these references, including raw attachment edges. */
	public async uploadNode(children: readonly SeaTreeId[]): Promise<Uint8Array> {
		return (await this.current().putNode(children)).bytes;
	}

	/** Requests only the specified child, never a speculative subtree for a path lookup. */
	public fetchNode(
		digest: Uint8Array,
		target?: 0 | 1,
	): ReturnType<SeaDriverClient["fetchNode"]> {
		return this.withArchiveSession((session) => this.readNode(session, digest, target));
	}

	/** Isolates targeted budgets by root, sharing identical in-flight calls within one session. */
	private async readNode(
		session: SeaSession,
		digest: Uint8Array,
		target?: 0 | 1,
	): ReturnType<SeaDriverClient["fetchNode"]> {
		const hint = {
			blobChildPrefix: target === 0 ? 1 : 0,
			maxExtraItems:
				target === undefined ? 0 : Math.min(1, this.loadingHint.maxExtraItems ?? 0),
		};
		const key = `${bytesKey(digest)}:${hint.blobChildPrefix}:${hint.maxExtraItems}`;
		const reads =
			this.nodeReads.get(session) ??
			new Map<string, ReturnType<SeaDriverClient["fetchNode"]>>();
		this.nodeReads.set(session, reads);
		let result = reads.get(key);
		if (result === undefined) {
			result = (async () => {
				let expected: SeaTreeId | undefined;
				let prefetched: SeaBlobTreeItem | undefined;
				const [node] = await this.readContents(session, [{ kind: "node", bytes: digest }], {
					hint,
					accept: (item) => {
						if (target === undefined) return;
						if (item.kind === "node" && bytesKey(item.id.bytes) === bytesKey(digest)) {
							expected = item.children[target];
						} else if (
							expected !== undefined &&
							contentKey(item.id) === contentKey(expected)
						) {
							prefetched = item;
						}
					},
				});
				if (node?.kind !== "node") throw new Error("SEA content is not a node");
				return {
					children: node.children,
					...(prefetched === undefined ? {} : { prefetched }),
				};
			})();
			reads.set(key, result);
		}
		try {
			const { children, prefetched } = await result;
			return {
				children: children.map(copyId),
				...(prefetched === undefined ? {} : { prefetched: copyContent(prefetched) }),
			};
		} finally {
			reads.delete(key);
			if (reads.size === 0) this.nodeReads.delete(session);
		}
	}

	/** Validates the projected layout before either child is used, including during restore. */
	private async resolveWrapper(session: SeaSession, digest: Uint8Array, target?: 0 | 1) {
		const { children, prefetched } = await this.readNode(session, digest, target);
		const [metadata, summary] = children;
		if (children.length !== 2 || metadata?.kind !== "blob" || summary?.kind !== "node")
			throw new Error("invalid Fluid projection wrapper");
		return { metadata, summaryRoot: summary.bytes, prefetched };
	}

	/** Resolves a tagged root without loading the projection checkpoint. */
	public resolveSnapshot(
		publishedRoot: Uint8Array,
		readSummary: boolean,
	): ReturnType<SeaDriverClient["resolveSnapshot"]> {
		return this.withArchiveSession(async (session) => {
			const { summaryRoot, prefetched } = await this.resolveWrapper(
				session,
				publishedRoot,
				readSummary ? 1 : undefined,
			);
			return {
				summaryRoot,
				...(prefetched === undefined ? {} : { prefetchedRoot: prefetched }),
			};
		});
	}

	/** Loads the directory graph once for a group of nested handle lookups. */
	public fetchSummaryDirectories(
		root: Uint8Array,
	): Promise<(digest: Uint8Array) => ReadonlyMap<string, SeaTreeId>> {
		return this.withArchiveSession(async (session) => {
			const reader = new SummaryReader();
			await this.loadDirectories(session, root, reader, false, {
				blobChildPrefix: 1,
				maxExtraItems: this.loadingHint.maxExtraItems ?? 0,
			});
			return (digest) => {
				const directory = new Map<string, SeaTreeId>();
				for (const [name, id] of reader.directory(digestKey(digest))) {
					directory.set(name, copyId(id));
				}
				return directory;
			};
		});
	}

	/** Reads only a summary root. Wrapper interpretation belongs to explicit snapshot resolution. */
	public fetchSummary(
		digest: Uint8Array,
		prefetchedRoot?: SeaBlobTreeItem,
		onEmptyDirectory?: (path: string) => void,
	): Promise<readonly SummaryEntry[]> {
		return this.withArchiveSession(async (session) => {
			const reader = new SummaryReader();
			if (prefetchedRoot !== undefined) {
				if (
					prefetchedRoot.kind !== "node" ||
					bytesKey(prefetchedRoot.id.bytes) !== bytesKey(digest)
				)
					throw new Error("incorrect prefetched summary root");
				reader.accept(prefetchedRoot);
			}
			await this.loadDirectories(session, digest, reader);
			return reader.entries(digest, onEmptyDirectory);
		});
	}

	/** Completes an opening or demand graph with full policy for nodes and no extras for names. */
	private loadDirectories(
		session: SeaSession,
		digest: Uint8Array,
		reader: SummaryReader,
		opening = false,
		hint = this.loadingHint,
	): Promise<void> {
		const generation = this.contentGeneration;
		return reader.finish(digest, async (roots, metadata) => {
			await this.consumeContents(session, roots, {
				generation,
				opening,
				hint: metadata ? noExtras : hint,
				accept: (item) => reader.accept(item),
			});
		});
	}

	/** Closes membership after admitted work; owned delta disposal retains lazy archive access. */
	public disconnect(owner?: Uint8Array): void {
		if (
			owner !== undefined &&
			(this.membership?.identity === undefined ||
				bytesKey(owner) !== bytesKey(this.membership.identity))
		) {
			return;
		}
		if (owner === undefined) this.archiveDocument = undefined;
		const archiveSession = this.archiveSession;
		this.archiveSession = undefined;
		const membership = this.membership;
		this.membership = undefined;
		sessionStatus.delete(this);
		const streams = [
			this.contentStream,
			...this.openingReads,
			this.eventStream,
			membership?.snapshots,
		];
		this.contentStream = undefined;
		this.openingReads.clear();
		this.contentTask = undefined;
		this.contentFailure = undefined;
		this.contentObservers.clear();
		this.contentCache.clear();
		this.contentBytes = 0;
		this.contentGeneration++;
		this.eventStream = undefined;
		this.eventResumeAfter = undefined;
		this.openingLoad = undefined;
		this.pendingEventItem = undefined;
		this.announcedPosition = undefined;
		const session = membership?.session;
		if (session !== undefined || archiveSession !== undefined) {
			if (membership !== undefined)
				membership.failure ??= new Error("SEA subscription ended: membership retired");
			membership?.lost.reject(membership.failure);
			const close = Promise.allSettled([...this.archiveOperations]).then(() =>
				finishCleanup([
					membership?.close(),
					archiveSession?.then(
						(archive) => archive.close(),
						() => {},
					),
				]),
			);
			this.closing = finishCleanup([
				...(membership?.takeReaders() ?? []).map(async (reader) => {
					reader.reject?.(membership?.failure);
					reader.stream.cancel();
				}),
				...streams.map(async (stream) => stream?.cancel()),
				close,
			]);
			if (membership !== undefined) membership.closing = this.closing;
			void this.closing.catch(() => {});
		}
	}

	/** Resolves a Fluid reference sequence without converting a SEA position through number. */
	public positionForSequence(sequenceNumber: number): Uint8Array | undefined {
		if (this.direct) throw new Error("direct sessions do not use Fluid sequence mappings");
		if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 0)
			throw new RangeError(`invalid Fluid sequence number ${sequenceNumber}`);
		const position = this.projection.position(BigInt(sequenceNumber));
		return position === undefined ? undefined : encodePosition(position);
	}

	/** Waits for prior disposal; the subsequent open obtains a fresh session from the factory. */
	public async reconnect(..._args: readonly unknown[]): Promise<void> {
		await this.awaitClose(this.closing);
	}

	private async awaitClose(closing: Promise<void> | undefined): Promise<void> {
		try {
			await closing;
		} catch (error) {
			throw sessionError(error, "SEA session close");
		} finally {
			// Report a failed close once, but do not let its settled promise block every future open.
			if (this.closing === closing) this.closing = Promise.resolve();
		}
	}

	/** Projects initialization and the durable SEA floor into the same dense sequence space. */
	private project(item: SeaEvent): ProjectedOperation | undefined {
		if (this.direct) {
			return {
				eventType: item.eventType,
				position: encodePosition(item.position),
				sequenceNumber: item.position,
				minimumSequenceNumber: item.minimumReference ?? -1n,
				...(item.minimumReference === undefined
					? {}
					: { minimumReference: encodePosition(item.minimumReference) }),
				session: item.session,
				localSequenceNumber: 0n,
				...(item.reference === undefined ? {} : { reference: encodePosition(item.reference) }),
				payload: item.payload,
			};
		}
		if (this.projectionCursor === undefined || item.position > this.projectionCursor)
			this.projectionCursor = item.position;
		const message = (
			item.eventType === "left" ? {} : JSON.parse(decoder.decode(item.payload))
		) as {
			clientSequenceNumber?: number;
			seaFluid?: string;
			version?: number;
			mode?: "read" | "write";
		};
		if (item.eventType === "application" && message.seaFluid === "initialize") {
			const previous = this.projection.position(0n);
			if (
				message.version !== 1 ||
				item.blobTree?.kind !== "node" ||
				(previous !== undefined
					? previous !== item.position
					: this.projection.nextSequence !== 1n)
			)
				throw new Error("invalid Fluid initialization event");
			this.projection.ensureSequence(item.position, 0n);
			return undefined;
		}
		const membership = bytesKey(item.session);
		if (item.eventType === "joined") {
			this.membershipModes.set(membership, message.mode ?? "write");
			const previous = this.membershipPositions.get(membership);
			this.membershipPositions.set(membership, { ...previous, joined: item.position });
		}
		if (item.eventType === "left") {
			const member = this.membershipPositions.get(membership);
			if (member !== undefined) member.left = item.position;
		}
		const membershipMode = this.membershipModes.get(membership);
		const { sequenceNumber, minimumSequenceNumber } = this.projection.project(item);
		return {
			eventType:
				item.eventType === "application" && message.seaFluid === "summaryAck"
					? "summaryAck"
					: item.eventType,
			...(membershipMode === undefined ? {} : { membershipMode }),
			minimumSequenceNumber,
			position: encodePosition(item.position),
			sequenceNumber,
			...(item.minimumReference === undefined
				? {}
				: { minimumReference: encodePosition(item.minimumReference) }),
			session: item.session,
			localSequenceNumber: BigInt(message.clientSequenceNumber ?? 0),
			...(item.reference === undefined ? {} : { reference: encodePosition(item.reference) }),
			payload: item.payload,
		};
	}
}

/** Converts opaque identity bytes to a stable map key. */
function bytesKey(bytes: Uint8Array): string {
	return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** Rejects incompatible or malformed state before exposing any restored projection. */
function parseCheckpoint(bytes: Uint8Array, atEvent: bigint): ProjectionCheckpoint {
	const value: unknown = JSON.parse(decoder.decode(bytes));
	if (
		typeof value !== "object" ||
		value === null ||
		!("version" in value) ||
		value.version !== 1 ||
		!("atEvent" in value) ||
		value.atEvent !== atEvent.toString() ||
		!("positions" in value) ||
		!Array.isArray(value.positions) ||
		!("members" in value) ||
		!Array.isArray(value.members)
	)
		throw new Error("Unsupported or invalid Fluid projection checkpoint");
	const positions: [string, string][] = [];
	let previousPosition = -1n;
	let previousSequence: bigint | undefined;
	for (const pair of value.positions) {
		if (
			!Array.isArray(pair) ||
			pair.length !== 2 ||
			!isUnsignedInteger(pair[0]) ||
			!isUnsignedInteger(pair[1])
		)
			throw new Error("Invalid Fluid projection position");
		const position = BigInt(pair[0]);
		const sequence = BigInt(pair[1]);
		if (
			position <= previousPosition ||
			position > atEvent ||
			(previousSequence !== undefined && sequence !== previousSequence + 1n)
		)
			throw new Error("Invalid Fluid projection ordering");
		positions.push([pair[0], pair[1]]);
		previousPosition = position;
		previousSequence = sequence;
	}
	if (previousPosition !== atEvent)
		throw new Error("Fluid projection checkpoint does not end at its snapshot");
	const members: [string, string, "read" | "write"][] = [];
	const identities = new Set<string>();
	for (const member of value.members) {
		if (
			!Array.isArray(member) ||
			member.length !== 3 ||
			typeof member[0] !== "string" ||
			!/^(?:[0-9a-f]{2})+$/u.test(member[0]) ||
			!isUnsignedInteger(member[1]) ||
			BigInt(member[1]) > atEvent ||
			(member[2] !== "read" && member[2] !== "write") ||
			identities.has(member[0])
		)
			throw new Error("Invalid Fluid projection membership");
		identities.add(member[0]);
		members.push([member[0], member[1], member[2]]);
	}
	return { version: 1, atEvent: atEvent.toString(), positions, members };
}

/** JSON stores exact unsigned integers as decimal strings. */
function isUnsignedInteger(value: unknown): value is string {
	return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/u.test(value);
}

/** Encodes a canonical SEA position without precision loss. */
function encodePosition(position: bigint): Uint8Array {
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setBigUint64(0, position);
	return bytes;
}

/** Decodes a canonical SEA position, rejecting malformed driver tokens. */
function decodePosition(position?: Uint8Array): bigint | undefined {
	if (position === undefined) return undefined;
	if (position.length !== 8)
		throw new Error("SEA event position must contain exactly eight bytes");
	return new DataView(position.buffer, position.byteOffset, position.byteLength).getBigUint64(
		0,
	);
}

function contentKey(id: SeaTreeId): string {
	return `${id.kind}:${digestKey(id.bytes)}`;
}

/** Keeps mutable typed array storage private to each reader. */
function copyId(id: SeaTreeId): SeaTreeId {
	return { kind: id.kind, bytes: id.bytes.slice() };
}

/** Returns independent payloads and references to callers sharing a read. */
function copyContent(item: SeaBlobTreeItem): SeaBlobTreeItem {
	const id = copyId(item.id);
	return item.kind === "blob"
		? { kind: "blob", id, bytes: item.bytes.slice() }
		: {
				kind: "node",
				id,
				children: item.children.map(copyId),
			};
}
