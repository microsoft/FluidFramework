/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IEventTransformer } from "@fluidframework/core-interfaces";
import { Deferred } from "@fluidframework/core-utils/internal";
import type {
	SeaSignals,
	SeaSignalEvent,
	SeaSignalMember,
} from "@fluidframework/sea-typescript/internal";
import { MessageType } from "@fluidframework/driver-definitions/internal";
import type {
	ConnectionMode,
	IClient,
	IClientConfiguration,
	IDocumentDeltaConnection,
	IDocumentDeltaConnectionEvents,
	IDocumentDeltaStorageService,
	IDocumentMessage,
	ISequencedDocumentMessage,
	ISequencedDocumentSystemMessage,
	ISignalClient,
	ISignalMessage,
	IStream,
	ITokenClaims,
} from "@fluidframework/driver-definitions/internal";

import {
	applicationSequenceOffset,
	bytesEqual,
	decoder,
	defaultSubscriptionBatchMaxOperations,
	defaultSubscriptionBatchMaxPayloadBytes,
	encoder,
	Events,
	finishCleanup,
	projectOperation,
	sessionClientId,
	sessionError,
	sessionStatus,
	setupAndCloseError,
	toSequenced,
	type DeltaConnectionLifecycle,
	type Listener,
	type SessionStatus,
} from "./lifecycleHelpers.js";
import type {
	ProjectedOperation,
	ProjectedOperationSubscription,
	SeaDriverClient,
	SubmissionResolution,
} from "./wasmClient.js";

/** Serializes changes of membership, not ordinary reads and writes. */
export class MembershipOwner {
	public archiveOpened = false;
	public client: SeaDriverClient | undefined;
	private tail = Promise.resolve();
	private disposed = false;
	private connection: SeaDeltaConnection | undefined;
	/** A queued replacement may claim the document before the previous open returns. */
	private readonly memberships = new WeakMap<SeaDeltaConnection, DeltaMembership>();

	public checkActive(): void {
		if (this.disposed) throw new Error("SEA document service disposed");
	}

	public async run<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.tail.then(async () => {
			this.checkActive();
			try {
				return await operation();
			} finally {
				if (this.disposed) this.client?.disconnect();
			}
		});
		this.tail = result.then(
			() => {},
			() => {},
		);
		const value = await result;
		this.checkActive();
		return value;
	}

	public claim(connection: SeaDeltaConnection, membership: DeltaMembership): void {
		if (this.connection !== connection) this.connection?.dispose();
		this.checkActive();
		this.connection = connection;
		this.memberships.set(connection, membership);
	}

	public handoff(connection: SeaDeltaConnection): SeaDeltaConnection | Promise<never> {
		this.checkActive();
		const membership = this.memberships.get(connection);
		const failure = membership?.failure ?? membership?.status?.failure;
		if (membership !== undefined && failure !== undefined) {
			if (!connection.disposed)
				connection.dispose(failure instanceof Error ? failure : new Error(String(failure)));
			return membership.rejectSetup(failure);
		}
		if (this.connection === connection) membership?.checkActive();
		return connection;
	}

	public dispose(): void {
		this.disposed = true;
		const connection = this.connection;
		this.connection = undefined;
		try {
			connection?.dispose();
		} finally {
			this.client?.disconnect();
		}
	}
}

/** Delivery state shared by the document's successive delta connections. */
export class DocumentLifecycle implements DeltaConnectionLifecycle {
	public cursor: Uint8Array | undefined;
	public lastPosition: Uint8Array | undefined;
	public remoteClientSequenceNumber = 0;
	public readonly remoteSequenceNumbers = new Map<string, number>();

	public constructor(
		public readonly owner: MembershipOwner,
		public readonly clientId: string,
		public readonly remoteClientId: string,
	) {}
}

/** Resources belonging to exactly one opening of a delta connection. */
class DeltaMembership {
	private ownsSession = false;
	/** Exclusive cursor for replay including this session's join. */
	public beforeJoin: Uint8Array | undefined;
	public ready = false;
	public readonly queued = new Map<
		number,
		{ pending: PendingSubmission; fence: bigint | undefined }
	>();
	public submissions: Promise<void> = Promise.resolve();
	public notificationFailure: { error: unknown } | undefined;
	private finishClose: SessionStatus["finishClose"] | undefined;
	public waitingForListener: Deferred<void> | undefined;
	public subscription: ProjectedOperationSubscription | undefined;
	public status: SessionStatus | undefined;
	public subscriptionPump: Promise<void> | undefined;
	public signals: SeaSignals | undefined;
	public signalPump: Promise<void> | undefined;
	public stopped: Promise<void> | undefined;
	public failure: unknown;

	public constructor(public session: Uint8Array) {}

	public claimSession(client: SeaDriverClient): Uint8Array | undefined {
		const allocated = client.sessionId;
		this.session = allocated ?? this.session;
		this.status = sessionStatus.get(client);
		this.ownsSession = true;
		return allocated;
	}

	/** Interrupt waits that are not themselves woken by projected reader cancellation. */
	public untilLoss(operation: Promise<void>): Promise<void> {
		const status = this.status;
		if (status === undefined) return operation;
		return Promise.race([operation, status.lost]).catch((error: unknown) => {
			if (error === status.failure) this.checkActive();
			throw error;
		});
	}

	public checkActive(): void {
		if (this.failure !== undefined) throw this.failure;
		if (this.stopped !== undefined)
			throw new Error("delta connection disposed or disconnected");
	}

	public async stopProjected(): Promise<void> {
		const subscription = this.subscription;
		const pump = this.subscriptionPump;
		this.subscription = undefined;
		this.subscriptionPump = undefined;
		this.waitingForListener?.resolve();
		this.waitingForListener = undefined;
		// A failed cancel need not wake the detached pump. Only drain after success.
		await subscription?.cancel();
		await pump;
	}

	public withSessionFailure(error: unknown): unknown {
		const recorded = this.status?.failure;
		return recorded !== undefined && recorded !== error
			? setupAndCloseError(error, recorded)
			: error;
	}

	public async rejectSetup(error: unknown): Promise<never> {
		try {
			await finishCleanup([this.stop(), this.finishClose?.()]);
		} catch (closeError) {
			throw setupAndCloseError(error, closeError);
		}
		throw error;
	}

	public disconnect(client: SeaDriverClient): void {
		const release = this.ownsSession && this.status === sessionStatus.get(client);
		this.ownsSession = false;
		void this.stop();
		// Session IDs are document-local. A replacement in another document can reuse one.
		if (release) client.disconnect(this.session);
	}

	public stop(): Promise<void> {
		if (this.stopped !== undefined) return this.stopped;
		this.failure ??= this.status?.failure;
		this.finishClose = this.status?.finishClose;
		this.status = undefined;
		const signals = this.signals;
		this.signals = undefined;
		const stopSignals = async (): Promise<void> => {
			await signals?.close();
			await this.signalPump;
		};
		this.stopped = finishCleanup([this.stopProjected(), stopSignals()]);
		// Synchronous disposal cannot await cleanup; the next open observes its result.
		void this.stopped.catch(() => {});
		return this.stopped;
	}
}

/** Finite stream used by Fluid delta storage reads. */
class ProjectedMessageStream implements IStream<ISequencedDocumentMessage[]> {
	/** Whether the service reported its final projected page. */
	private done = false;

	/** Creates a bounded view over projected operations in the requested sequence range. */
	public constructor(
		private readonly client: SeaDriverClient,
		private readonly from: number,
		private readonly to: number | undefined,
		private readonly project: (operation: ProjectedOperation) => ISequencedDocumentMessage,
	) {}

	/** Reads the next filtered projected page, ending after the service's final page. */
	public async read(): Promise<
		{ done: true } | { done: false; value: ISequencedDocumentMessage[] }
	> {
		if (this.done || (this.to !== undefined && this.to <= this.from)) {
			return { done: true };
		}
		const page = await (this.client.readProjectedRange?.(this.from, this.to) ??
			this.client.readProjected());
		this.done = true;
		const messages = page.operations
			.filter(
				(operation) =>
					Number(operation.sequenceNumber) +
						(operation.eventType === undefined ? applicationSequenceOffset : 0) >=
						this.from &&
					(this.to === undefined ||
						Number(operation.sequenceNumber) +
							(operation.eventType === undefined ? applicationSequenceOffset : 0) <
							this.to),
			)
			.map(this.project);
		return messages.length === 0 ? { done: true } : { done: false, value: messages };
	}
}

/**
 * Bounded projected-operation history adapter for Fluid delta storage.
 * @internal
 */
export class SeaDeltaStorage implements IDocumentDeltaStorageService {
	/** Creates delta storage for one document and projection policy. */
	public constructor(
		private readonly client: SeaDriverClient,
		private readonly project: (
			operation: ProjectedOperation,
		) => ISequencedDocumentMessage = toSequenced,
	) {}

	/** Returns a finite stream filtered to Fluid's half-open sequence interval. */
	public fetchMessages(
		from: number,
		to: number | undefined,
	): IStream<ISequencedDocumentMessage[]> {
		return new ProjectedMessageStream(this.client, from, to, this.project);
	}
}

/**
 * Session and message retained until submission outcome is known.
 * @internal
 */
export interface PendingSubmission {
	/** Original session whose terminal prefix determines acceptance. */
	readonly session: Uint8Array;
	/** Original Fluid message supplied to the application's suffix transformation. */
	readonly message: IDocumentMessage;
}

/**
 * Minimal Fluid delta connection with explicit reconnect and ambiguity recovery.
 * @internal
 */
export class SeaDeltaConnection extends Events implements IDocumentDeltaConnection {
	/** Registers a Fluid delta-connection event listener. */
	public readonly on = ((event: string, listener: Listener) => {
		if (event === "op") this.attachOperationListener();
		if (event === "disconnect") this.consumerActive = true;
		if (event === "signal") this.signalListenerAttached = true;
		const result = this.addListener(event, listener);
		if (event === "pong") {
			this.pongListenerAttached = true;
			this.startLatencyTracking();
		}
		return result;
	}) as unknown as IEventTransformer<this, IDocumentDeltaConnectionEvents>;
	/** Registers a one-shot Fluid delta-connection event listener. */
	public readonly once = ((event: string, listener: Listener) => {
		if (event === "op") this.attachOperationListener();
		if (event === "disconnect") this.consumerActive = true;
		if (event === "signal") this.signalListenerAttached = true;
		const result = this.onceListener(event, listener);
		if (event === "pong") {
			this.pongListenerAttached = true;
			this.startLatencyTracking();
		}
		return result;
	}) as unknown as IEventTransformer<this, IDocumentDeltaConnectionEvents>;
	/** Removes a Fluid delta-connection event listener. */
	public readonly off = this.removeListener as unknown as IEventTransformer<
		this,
		IDocumentDeltaConnectionEvents
	>;
	/** Synthetic claims sufficient for the isolated Fluid harness. */
	public readonly claims: ITokenClaims;
	/** Indicates that the document already exists when a connection is opened. */
	public readonly existing = true;
	/** Minimal protocol version exposed to Fluid's loader. */
	public readonly version = "^0.1.0";
	/** Synthetic join messages that establish local and remote membership. */
	public readonly initialMessages: ISequencedDocumentMessage[];
	/** Initial audience is supplied through initialClients; no application signals are retained. */
	public readonly initialSignals: ISignalMessage[] = [];
	/** No Routerlicious service configuration is exposed by this adapter. */
	public readonly serviceConfiguration = {} as IClientConfiguration;
	/** Highest projected Fluid sequence number observed by this connection. */
	public checkpointSequenceNumber = 0;
	/** Submissions whose authoritative outcome is not yet known. */
	public readonly pending = new Map<number, PendingSubmission>();
	/** Attempts are contiguous. Keep the old range across reconnects until the suffix is resolved. */
	private attempts:
		| {
				readonly session: Uint8Array;
				readonly beforeJoin: Uint8Array | undefined;
				readonly first: number;
				count: number;
		  }
		| undefined;
	/** Exact pending suffix proven against terminal history in the current fresh session. */
	private recoveredPending: ReadonlyMap<number, PendingSubmission> | undefined;
	/** Next local sequence number eligible for submission. */
	private nextClientSequenceNumber = 1;
	private reconnects = 0;
	private readonly owner: MembershipOwner;
	private membership: DeltaMembership;

	private get session(): Uint8Array {
		return this.membership.session;
	}
	/** Keeps setup-time signals in the loader's initial batch until its first listener. */
	private signalListenerAttached = false;
	private opListenerAttached = false;
	private earlyOperations = 0;
	private earlyCursor: Uint8Array | undefined;

	private attachOperationListener(): void {
		if (!this.disposed && this.earlyCursor !== undefined) {
			this.lifecycle.cursor = this.earlyCursor;
			this.earlyCursor = undefined;
		}
		this.opListenerAttached = true;
		this.consumerActive = true;
		this.membership.waitingForListener?.resolve();
		this.membership.waitingForListener = undefined;
		this.earlyOperations = 0;
	}

	private get cursor(): Uint8Array | undefined {
		return this.earlyCursor ?? this.lifecycle.cursor;
	}

	private get buffering(): boolean {
		return this.lifecycle instanceof DocumentLifecycle && !this.opListenerAttached;
	}

	private set cursor(position: Uint8Array | undefined) {
		// Only this connection owns the buffered batch until the loader listens.
		if (this.buffering) this.earlyCursor = position;
		else this.lifecycle.cursor = position;
	}

	private consumerActive = false;
	/** Enables read-only round-trip measurements after a pong listener attaches. */
	private pongListenerAttached = false;
	/** Identity suppressing late measurements from disconnected or replaced streams. */
	private latencyTracking: object | undefined;
	/** Next latency measurement; no overlapping requests are scheduled. */
	private latencyTimer: ReturnType<typeof setTimeout> | undefined;
	/** Reopened connections deliver catch-up through listeners instead of a second initial batch. */
	private opened = false;
	/** Whether the Fluid connection has been synchronously disposed. */
	public disposed = false;
	/** Number of projected-operation batches delivered to Fluid. */
	public subscriptionBatchCount = 0;
	/** Largest projected-operation batch delivered to Fluid. */
	public peakSubscriptionBatchOperations = 0;

	/** Creates a connection over document-scoped lifecycle state and one client. */
	public constructor(
		public clientId: string,
		private readonly lifecycle: DeltaConnectionLifecycle,
		session: Uint8Array,
		private readonly document: Uint8Array,
		private readonly client: SeaDriverClient,
		private readonly fluidClient: IClient,
		public readonly mode: ConnectionMode,
		public readonly initialClients: ISignalClient[],
		private readonly onSynchronizationError?: (error: unknown) => void,
		private readonly onSynchronized?: (
			clientId: string,
			messages: readonly ISequencedDocumentMessage[],
		) => void,
		private readonly subscriptionBatchMaxOperations = defaultSubscriptionBatchMaxOperations,
		private readonly subscriptionBatchMaxPayloadBytes = defaultSubscriptionBatchMaxPayloadBytes,
	) {
		super();
		if (
			!Number.isSafeInteger(subscriptionBatchMaxOperations) ||
			subscriptionBatchMaxOperations < 1
		)
			throw new RangeError("subscriptionBatchMaxOperations must be a positive safe integer");
		this.owner =
			lifecycle instanceof DocumentLifecycle ? lifecycle.owner : new MembershipOwner();
		this.membership = new DeltaMembership(session);
		const remoteFluidClient = { ...fluidClient, mode: "write" } satisfies IClient;
		this.initialMessages =
			this.client.announceMembership === undefined
				? [
						{
							sequenceNumber: 1,
							minimumSequenceNumber: 0,
							clientSequenceNumber: 0,
							type: MessageType.ClientJoin,
							clientId: null,
							referenceSequenceNumber: 0,
							contents: "",
							timestamp: 0,
							data: JSON.stringify({
								clientId: lifecycle.clientId,
								detail: remoteFluidClient,
							}),
						} satisfies ISequencedDocumentSystemMessage,
						{
							sequenceNumber: 2,
							minimumSequenceNumber: 0,
							clientSequenceNumber: 0,
							type: MessageType.ClientJoin,
							clientId: null,
							referenceSequenceNumber: 0,
							contents: "",
							timestamp: 0,
							data: JSON.stringify({
								clientId: lifecycle.remoteClientId,
								detail: remoteFluidClient,
							}),
						},
					]
				: [];
		this.checkpointSequenceNumber =
			this.client.applicationSequenceOffset ?? applicationSequenceOffset;
		this.claims = {
			documentId: decoder.decode(document),
			scopes: ["doc:read", "doc:write", "summary:write"],
			tenantId: "minimal-wasm-driver",
			user: { id: clientId },
			iat: 0,
			exp: Number.MAX_SAFE_INTEGER,
			ver: "1.0",
		};
	}

	/** Opens delivery after the consumed cursor, independently of the last submitted event. */
	public async open(sessionOpened = false): Promise<void> {
		return this.owner.run(() => {
			if (this.opened && !this.disposed)
				throw new Error("use reconnect to replace an open delta connection");
			return this.establish(sessionOpened);
		});
	}

	private async establish(sessionOpened: boolean): Promise<void> {
		if (this.disposed) throw new Error("delta connection disposed");
		const membership = this.membership;
		this.owner.claim(this, membership);
		membership.checkActive();
		try {
			if (!sessionOpened) {
				await this.client.openSession(
					this.document,
					this.session,
					this.cursor,
					this.opened ? "resume" : "delta",
				);
			}
			const allocated = membership.claimSession(this.client);
			this.owner.checkActive();
			membership.checkActive();
			if (this.client.announceMembership !== undefined) {
				if (allocated !== undefined) {
					this.clientId = sessionClientId(allocated);
					this.claims.user.id = this.clientId;
				}
				await membership.untilLoss(
					this.client.announceMembership(encoder.encode(JSON.stringify(this.fluidClient))),
				);
				membership.checkActive();
				const after = this.opened ? this.cursor : undefined;
				const page = await (membership.status?.readSetup(after) ??
					this.client.readProjected(after));
				membership.checkActive();
				const messages = page.operations.map((operation, index) => {
					if (
						operation.eventType === "joined" &&
						bytesEqual(operation.session, membership.session)
					)
						membership.beforeJoin = page.operations[index - 1]?.position ?? after;
					return projectOperation(this.lifecycle, operation);
				});
				if (!this.opened || this.buffering) {
					if (!this.opened) this.initialMessages.length = 0;
					for (const message of messages) this.initialMessages.push(message);
				} else if (messages.length > 0) {
					this.emit("op", decoder.decode(this.document), messages);
				}
				if (this.opened) this.onSynchronized?.(this.clientId, messages);
				this.projectAudience(page.operations, !this.opened);
				this.cursor = page.cursor;
				this.checkpointSequenceNumber =
					messages.at(-1)?.sequenceNumber ?? this.checkpointSequenceNumber;
			}
			await membership.untilLoss(this.openSignals(membership));
			await membership.untilLoss(this.openSubscription(membership));
			membership.checkActive();
			membership.ready = true;
			this.opened = true;
			this.owner.archiveOpened = true;
			this.startLatencyTracking();
		} catch (error) {
			const failure = membership.withSessionFailure(error);
			membership.disconnect(this.client);
			return membership.rejectSetup(failure);
		}
	}

	/** Starts one measurement loop for the current live delta stream. */
	private startLatencyTracking(): void {
		if (
			!this.pongListenerAttached ||
			this.disposed ||
			this.membership.subscription === undefined ||
			this.latencyTracking !== undefined
		)
			return;
		const tracking = {};
		this.latencyTracking = tracking;
		void this.measureLatency(tracking);
	}

	/** Measures successful metadata round trips; stream liveness, not probe failure, owns disconnection. */
	private async measureLatency(tracking: object): Promise<void> {
		const start = performance.now();
		try {
			await this.client.latestSnapshot();
			if (this.latencyTracking === tracking) this.emit("pong", performance.now() - start);
		} catch {
		} finally {
			if (this.latencyTracking === tracking) {
				this.latencyTimer = setTimeout(() => void this.measureLatency(tracking), 60_000);
			}
		}
	}

	/** Allocates a new membership identity while retaining the old session's pending messages. */
	private renewSession(): void {
		this.recoveredPending = undefined;
		if (this.client.announceMembership === undefined) {
			this.membership = new DeltaMembership(
				encoder.encode(`${this.clientId}-session-${Date.now()}-${Math.random()}`),
			);
		} else {
			this.clientId = `client-${crypto.randomUUID()}`;
			this.membership = new DeltaMembership(encoder.encode(this.clientId));
		}
	}

	/** Opens projected delivery from the last consumed cursor. */
	private async openSubscription(membership: DeltaMembership): Promise<void> {
		membership.checkActive();
		const reader = await this.client.subscribeProjected(this.cursor);
		if (membership.stopped !== undefined) {
			await reader.cancel();
			membership.checkActive();
		}
		membership.subscription = reader;
		if (membership.signals !== undefined && membership.signalPump === undefined) {
			membership.signalPump = this.consumeSignals(membership.signals);
		}
		membership.subscriptionPump = this.consumeSubscription(reader);
	}

	/** Queues Fluid messages for contiguous ordered submission. */
	public submit(messages: IDocumentMessage[]): void {
		const membership = this.membership;
		if (!membership.ready || this.reconnects !== 0)
			throw new Error("cannot submit before membership is established");
		const first = this.pending.values().next().value;
		if (first !== undefined && first.session !== membership.session)
			throw new Error("recover pending submissions before submitting in a new session");
		this.consumerActive = true;
		this.recoveredPending = undefined;
		if (this.attempts?.session !== membership.session) {
			this.attempts = {
				session: membership.session,
				beforeJoin: membership.beforeJoin,
				first: this.nextClientSequenceNumber,
				count: 0,
			};
		}
		const attempts = this.attempts;
		for (const message of messages) {
			const pending = { message, session: this.session };
			this.pending.set(message.clientSequenceNumber, pending);
			membership.queued.set(message.clientSequenceNumber, {
				pending,
				fence: membership.status?.fence,
			});
		}
		const previous = membership.submissions;
		for (;;) {
			const queued = membership.queued.get(this.nextClientSequenceNumber);
			if (queued === undefined) break;
			const { pending, fence } = queued;
			const { message } = pending;
			membership.queued.delete(this.nextClientSequenceNumber);
			this.nextClientSequenceNumber++;
			membership.submissions = membership.submissions.then(async () => {
				this.checkSubmitter(membership);
				if (message.type === MessageType.Summarize && fence !== membership.status?.fence)
					throw new Error("summary submission requires its original nomination");
				attempts.count++;
				const position = await this.client.submitEvent(
					encoder.encode(JSON.stringify(message)),
					this.client.applicationSequenceOffset === 0
						? this.client.positionForSequence(message.referenceSequenceNumber)
						: this.lifecycle.lastPosition,
				);
				this.checkSubmitter(membership);
				this.lifecycle.lastPosition = position;
				this.pending.delete(message.clientSequenceNumber);
			});
		}
		if (previous !== membership.submissions) {
			// Fluid may never call waitForIdle, so observe rejected writes immediately.
			void membership.submissions.catch((error: unknown) => {
				if (this.membership === membership && membership.stopped === undefined)
					this.failDelivery(error);
			});
		}
	}

	private checkSubmitter(membership: DeltaMembership): void {
		membership.checkActive();
		if (
			!membership.ready ||
			this.reconnects !== 0 ||
			membership.status !== sessionStatus.get(this.client)
		)
			throw new Error("submission requires its original session");
		if (membership.status === undefined) {
			const allocated = this.client.sessionId;
			if (allocated !== undefined && !bytesEqual(allocated, membership.session))
				throw new Error("submission requires its original session");
		}
		if (membership.status?.failure !== undefined) throw membership.status.failure;
	}

	/** Uses reliable live delivery for Fluid, including self echo and optional targeting. */
	public submitSignal(content: string, targetClientId?: string): void {
		const signals = this.membership.signals;
		if (this.disposed || signals === undefined)
			throw new Error("signal connection is not open");
		this.consumerActive = true;
		void signals
			.send(
				encoder.encode(content),
				targetClientId === undefined ? undefined : { target: encoder.encode(targetClientId) },
			)
			.catch((error: unknown) => {
				if (!this.disposed && this.membership.signals === signals) this.failDelivery(error);
			});
	}

	/** Loads a current membership snapshot before exposing subsequent live notifications. */
	private async openSignals(membership: DeltaMembership): Promise<void> {
		membership.checkActive();
		if (this.client.openSignals === undefined) return;
		const signals = await this.client.openSignals({
			id: encoder.encode(this.clientId),
			metadata: encoder.encode(JSON.stringify(this.fluidClient)),
		});
		if (membership.stopped !== undefined) {
			await signals.close();
			membership.checkActive();
		}
		membership.signals = signals;
		const snapshot = await signals.next();
		membership.checkActive();
		if (snapshot === undefined)
			throw Object.assign(new Error("SEA signal registration ended"), { canRetry: true });
		if (snapshot.kind !== "members")
			throw new Error("signal registration did not provide a membership snapshot");
		const members = snapshot.members.map((member) => this.signalMember(member));
		if (this.opened) {
			this.emitSignal({ clientId: null, content: JSON.stringify({ type: "clear" }) });
			for (const member of members) this.emitMembership(MessageType.ClientJoin, member);
		} else {
			this.initialClients.splice(0, this.initialClients.length, ...members);
		}
	}

	/** Decodes Fluid metadata only at the driver boundary. */
	private signalMember(member: SeaSignalMember): ISignalClient {
		return {
			clientId: decoder.decode(member.id),
			client: JSON.parse(decoder.decode(member.metadata)) as IClient,
		};
	}

	/** Encodes loader system signals; writer audience remains governed by quorum. */
	private emitMembership(type: string, content: ISignalClient | string): void {
		this.emitSignal({ clientId: null, content: JSON.stringify({ type, content }) });
	}

	/** Preserves setup-time messages with the same bounded failure policy as live delivery. */
	private emitSignal(signal: ISignalMessage): void {
		if (this.signalListenerAttached) this.emit("signal", signal);
		else {
			if (this.initialSignals.length >= 256)
				throw new Error("initial signal queue overflowed");
			this.initialSignals.push(signal);
		}
	}

	/** Pumps independent relay traffic and rejects stale observations after replacement. */
	private async consumeSignals(signals: SeaSignals): Promise<void> {
		try {
			while (!this.disposed && this.membership.signals === signals) {
				const event: SeaSignalEvent | undefined = await signals.next();
				if (this.disposed || this.membership.signals !== signals) return;
				if (event === undefined)
					throw Object.assign(new Error("signal connection ended"), { canRetry: true });
				switch (event.kind) {
					case "joined":
						this.emitMembership(MessageType.ClientJoin, this.signalMember(event.member));
						break;
					case "left":
						this.emitMembership(MessageType.ClientLeave, decoder.decode(event.id));
						break;
					case "message":
						this.emitSignal({
							clientId: decoder.decode(event.sender),
							content: decoder.decode(event.payload),
							...(event.target === undefined
								? {}
								: { targetClientId: decoder.decode(event.target) }),
						} satisfies ISignalMessage);
						break;
					case "members":
						throw new Error("unexpected replacement signal snapshot");
				}
			}
		} catch (error) {
			if (!this.disposed && this.membership.signals === signals) this.failDelivery(error);
		}
	}

	private failDelivery(error: unknown): void {
		const classified = sessionError(this.membership.withSessionFailure(error), "SEA delivery");
		const failure = classified instanceof Error ? classified : new Error(String(classified));
		// Let the loader detect failure during handoff. Explicit writers can recover
		// through waitForIdle and reconnect without installing a disconnect listener.
		if (this.lifecycle instanceof DocumentLifecycle && !this.consumerActive) {
			this.dispose(failure);
		} else {
			const membership = this.membership;
			membership.failure = failure;
			try {
				this.disconnectMembership();
				this.emit("disconnect", failure);
			} catch (listenerError) {
				// Delivery pumps and send callbacks have no synchronous caller to notify.
				membership.notificationFailure = { error: listenerError };
			}
		}
	}

	/** Waits for all currently scheduled submissions or their first failure. */
	public async waitForIdle(): Promise<void> {
		const membership = this.membership;
		let failure: unknown;
		try {
			await membership.submissions;
		} catch (error) {
			if (membership.notificationFailure === undefined) throw error;
			failure = error;
		}
		if (membership.notificationFailure !== undefined)
			throw new AggregateError(
				[failure ?? membership.failure, membership.notificationFailure.error],
				"SEA delivery and disconnect notification failed",
			);
	}

	/** Reopens delivery from the consumed cursor without changing membership or signals. */
	public async restartSubscription(): Promise<boolean> {
		if (this.disposed) throw new Error("delta connection disposed");
		const resumedFromCursor = this.cursor !== undefined;
		const membership = this.membership;
		membership.checkActive();
		if (membership.subscription === undefined)
			throw new Error("no active subscription to restart");
		try {
			await membership.untilLoss(membership.stopProjected());
			await membership.untilLoss(this.openSubscription(membership));
			membership.checkActive();
			return resumedFromCursor;
		} catch (error) {
			this.failProjection(membership, error);
			throw error;
		}
	}

	/** Reads and emits projected operations that are not yet consumed by the subscription. */
	public async synchronize(): Promise<ISequencedDocumentMessage[]> {
		const membership = this.membership;
		membership.checkActive();
		const preview = this.buffering;
		const page = await this.client.readProjected(this.cursor);
		membership.checkActive();
		const messages = page.operations.map((operation) =>
			projectOperation(this.lifecycle, operation),
		);
		if (preview) return messages;
		this.cursor = page.cursor;
		if (messages.length > 0) {
			this.checkpointSequenceNumber =
				messages.at(-1)?.sequenceNumber ?? this.checkpointSequenceNumber;
			this.emit("op", decoder.decode(this.document), messages);
		}
		this.onSynchronized?.(this.clientId, messages);
		this.projectAudience(page.operations);
		return messages;
	}

	/** Rebuilds the initial audience or emits read-only membership signals from durable records.
	 * Writer audience membership remains controlled by the sequenced quorum operations.
	 */
	private projectAudience(operations: readonly ProjectedOperation[], initial = false): void {
		if (this.client.openSignals !== undefined) return;
		const members = new Map<string, ISignalClient>();
		for (const operation of operations) {
			if (operation.eventType !== "joined" && operation.eventType !== "left") continue;
			const clientId = sessionClientId(operation.session);
			const joined = operation.eventType === "joined";
			const member = joined
				? { clientId, client: JSON.parse(decoder.decode(operation.payload)) as IClient }
				: undefined;
			if (initial) {
				if (member === undefined) members.delete(clientId);
				else members.set(clientId, member);
			} else if (operation.membershipMode === "read") {
				this.emit("signal", {
					clientId: null,
					content: JSON.stringify({
						type: joined ? MessageType.ClientJoin : MessageType.ClientLeave,
						content: member ?? clientId,
					}),
				} satisfies ISignalMessage);
			}
		}
		if (initial)
			this.initialClients.splice(0, this.initialClients.length, ...members.values());
	}

	/** Proves the old accepted prefix through its leave before exposing an unaccepted suffix.
	 * Call after reconnect and before submitting new work; resolution alone never authorizes replay.
	 */
	public async recoverPending(): Promise<ReadonlyMap<number, SubmissionResolution>> {
		const membership = this.membership;
		this.recoveredPending = undefined;
		const resolutions = new Map<number, SubmissionResolution>();
		const oldSession = this.pending.values().next().value?.session;
		if (oldSession === undefined) return resolutions;
		if (this.client.announceMembership === undefined) {
			throw new Error("terminal-prefix recovery requires authoritative membership");
		}
		if (bytesEqual(oldSession, this.session))
			throw new Error("recovery requires a fresh session after the old append stream ends");
		this.checkSubmitter(membership);
		const attempts = this.attempts;
		if (attempts === undefined || !bytesEqual(attempts.session, oldSession))
			throw new Error("missing submission attempts for pending session");
		const page = await this.client.readProjected(attempts.beforeJoin);
		this.checkSubmitter(membership);
		// submit blocks fresh work until the entire old session's suffix is resolved.
		const history = page.operations.filter((operation) =>
			bytesEqual(operation.session, oldSession),
		);
		if (history[0]?.eventType !== "joined" || history.at(-1)?.eventType !== "left") {
			throw new Error("old session has no terminal leave in retained history");
		}
		let ordinal = 0;
		const accepted = new Map<number, ProjectedOperation>();
		for (const operation of history) {
			if (operation.eventType !== "application") continue;
			const sequence = attempts.first + ordinal++;
			if (ordinal > attempts.count || operation.localSequenceNumber !== BigInt(sequence))
				throw new Error("retained application events are not the submitted prefix");
			if (this.pending.has(sequence)) accepted.set(sequence, operation);
		}
		for (const [sequenceNumber, pending] of this.pending) {
			if (!bytesEqual(pending.session, oldSession))
				throw new Error("cannot submit during pending recovery");
			const committed = accepted.get(pending.message.clientSequenceNumber);
			const resolution: SubmissionResolution =
				committed === undefined
					? { kind: "notCommitted" }
					: {
							kind: "committed",
							position: committed.position,
							sequenceNumber: committed.sequenceNumber,
						};
			resolutions.set(sequenceNumber, resolution);
		}
		for (const [sequenceNumber, resolution] of resolutions) {
			if (resolution.kind === "committed") {
				this.lifecycle.lastPosition = resolution.position;
				this.pending.delete(sequenceNumber);
			}
		}
		this.recoveredPending = new Map(this.pending);
		return resolutions;
	}

	/** Delegates transformation of the entire proven suffix to the application.
	 * The callback must reconcile accepted history and return fresh-session messages numbered from one,
	 * with payloads and reference sequence numbers appropriate to their new context. SEA never rebases them.
	 */
	public async resubmitPending(
		transform: (suffix: readonly PendingSubmission[]) => readonly IDocumentMessage[],
	): Promise<void> {
		const recovered = this.recoveredPending;
		if (
			recovered === undefined ||
			recovered.size !== this.pending.size ||
			[...recovered].some(([sequence, pending]) => this.pending.get(sequence) !== pending) ||
			(this.attempts !== undefined &&
				this.attempts.count > 0 &&
				bytesEqual(this.attempts.session, this.session))
		) {
			throw new Error("resubmission requires a proven suffix and an unused fresh session");
		}
		const suffix = [...recovered.values()].sort(
			(first, second) =>
				first.message.clientSequenceNumber - second.message.clientSequenceNumber,
		);
		const transformed = [...transform(suffix)];
		if (transformed.some((message, index) => message.clientSequenceNumber !== index + 1)) {
			throw new Error("transformed suffix must use contiguous fresh-session sequence numbers");
		}
		this.checkSubmitter(this.membership);
		if (this.recoveredPending !== recovered)
			throw new Error("pending suffix changed during transformation");
		this.pending.clear();
		this.nextClientSequenceNumber = 1;
		this.submit(transformed);
		await this.waitForIdle();
	}

	/** Disconnects transport resources while preserving recoverable lifecycle state. */
	public disconnect(): void {
		this.disconnectMembership();
		this.emit("disconnect", new Error("explicit disconnect"));
	}

	/** Reconnects the generated client and replaces its streams and subscription. */
	public async reconnect(...args: readonly unknown[]): Promise<void> {
		// Admission stays closed across all queued replacements, including their handoffs.
		this.reconnects++;
		try {
			await this.owner.run(async () => {
				if (this.disposed) throw new Error("delta connection disposed");
				try {
					this.disconnectMembership();
					await this.membership.stopped;
				} finally {
					// Report failed cleanup once without making a retired membership active again.
					this.membership.stopped = Promise.resolve();
				}
				if (this.disposed) throw new Error("delta connection disposed");
				await this.client.reconnect(...args);
				this.owner.checkActive();
				if (this.disposed) throw new Error("delta connection disposed");
				this.renewSession();
				await this.establish(false);
			});
		} finally {
			this.reconnects--;
		}
	}

	/** Synchronously marks the Fluid connection disposed and starts resource cleanup. */
	public dispose(error?: Error): void {
		if (!this.disposed) {
			this.disposed = true;
			this.membership.failure ??= error;
			this.disconnectMembership();
			this.emit(
				"disconnect",
				error ?? Object.assign(new Error("delta connection disposed"), { canRetry: true }),
			);
		}
	}

	/** Pumps projected operations until cancellation, replacement, or failure. */
	private async consumeSubscription(
		subscription: ProjectedOperationSubscription,
	): Promise<void> {
		try {
			while (!this.disposed && this.membership.subscription === subscription) {
				const capacity = this.subscriptionBatchMaxOperations - this.earlyOperations;
				if (capacity === 0) {
					const ready = new Deferred<void>();
					this.membership.waitingForListener = ready;
					await this.membership.untilLoss(ready.promise);
					continue;
				}
				const operations =
					subscription.nextBatch === undefined
						? [await subscription.next()]
						: await subscription.nextBatch(capacity, this.subscriptionBatchMaxPayloadBytes);
				if (this.disposed || this.membership.subscription !== subscription) {
					return;
				}
				if (operations.length === 0) {
					throw new Error("projected subscription returned an empty batch");
				}
				const early = this.buffering;
				if (early && operations.length > capacity) {
					throw new Error("initial operation queue overflowed");
				}
				const messages = operations.map((operation) => {
					if (bytesEqual(operation.session, this.session)) {
						this.pending.delete(Number(operation.localSequenceNumber));
					}
					return projectOperation(this.lifecycle, operation);
				});
				this.subscriptionBatchCount++;
				this.peakSubscriptionBatchOperations = Math.max(
					this.peakSubscriptionBatchOperations,
					messages.length,
				);
				this.checkpointSequenceNumber = messages.at(-1)?.sequenceNumber ?? 0;
				this.cursor = operations.at(-1)?.position;
				if (early) {
					this.earlyOperations += messages.length;
					this.initialMessages.push(...messages);
				} else {
					this.emit("op", decoder.decode(this.document), messages);
				}
				this.projectAudience(operations);
				this.onSynchronized?.(this.clientId, messages);
			}
		} catch (error) {
			if (this.membership.subscription === subscription)
				this.failProjection(this.membership, error);
		}
	}

	private failProjection(membership: DeltaMembership, error: unknown): void {
		if (membership !== this.membership || membership.stopped !== undefined) return;
		try {
			this.onSynchronizationError?.(error);
		} finally {
			if (membership.stopped === undefined) this.failDelivery(error);
		}
	}

	/** Stops latency tracking and drains the signal registration and projected subscription. */
	private disconnectMembership(): void {
		this.latencyTracking = undefined;
		clearTimeout(this.latencyTimer);
		this.latencyTimer = undefined;
		this.membership.disconnect(this.client);
	}
}
