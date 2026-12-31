/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	IDocumentMessage,
	IResolvedUrl,
	ISequencedDocumentMessage,
} from "@fluidframework/driver-definitions/internal";
import { MessageType } from "@fluidframework/driver-definitions/internal";

import type { ProjectedOperation, SeaDriverClient } from "./wasmClient.js";

/** Capture the session's status at open, before either delivery stream is registered. */
export interface SessionStatus {
	readonly failure: unknown;
	readonly fence: bigint | undefined;
	readonly lost: Promise<never>;
	readonly readSetup: SeaDriverClient["readProjected"];
	readonly finishClose: () => Promise<void>;
}

export const sessionStatus = new WeakMap<SeaDriverClient, SessionStatus>();

/** Translate transient SEA transport failures for Fluid's connection retry policy. */
export function sessionError(error: unknown, operation: string): unknown {
	if (error instanceof Error && "canRetry" in error) return error;
	const kind = (error as { kind?: unknown } | undefined)?.kind;
	if (kind === "Unavailable" || kind === "Closed") {
		return Object.assign(new Error(`${operation} lost`, { cause: error }), {
			canRetry: true,
			kind,
		});
	}
	return error ?? new Error(`${operation} failed`);
}

/** Preserve both failures without turning a permanent setup error into a retry. */
export function setupAndCloseError(error: unknown, closeError: unknown): AggregateError {
	const causes = [
		sessionError(error, "SEA connection setup"),
		sessionError(closeError, "SEA connection close"),
	];
	return aggregateFailures(causes, "SEA session setup and close failed");
}

/** Drain all channels, preserving permanent failures even when another close is retryable. */
export async function finishCleanup(
	tasks: readonly (Promise<void> | undefined)[],
): Promise<void> {
	const errors: unknown[] = [];
	for (const result of await Promise.allSettled(tasks)) {
		if (result.status === "rejected")
			errors.push(sessionError(result.reason, "SEA connection close"));
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw aggregateFailures(errors, "Multiple SEA cleanup failures");
}

function aggregateFailures(causes: unknown[], message: string): AggregateError {
	const failures = new AggregateError(causes, message);
	if (
		causes.every(
			(failure) =>
				failure instanceof Error && "canRetry" in failure && failure.canRetry === true,
		)
	) {
		return Object.assign(failures, { canRetry: true });
	}
	return failures;
}

/**
 * UTF-8 encoder for protocol identities, payloads, and summary paths.
 * @internal
 */
export const encoder = new TextEncoder();
/**
 * UTF-8 decoder for Fluid operation and summary payloads.
 * @internal
 */
export const decoder = new TextDecoder();
/**
 * Numeric Fluid summary node kinds accepted by the minimal full-tree adapter.
 * @internal
 */
export const summaryType = { tree: 1, blob: 2 } as const;
/**
 * Synthetic member identity used for read-first service replacement.
 * @internal
 */
export const remoteClientId = "remote-service-client";
/**
 * Synthetic member identity used for independently connected write clients.
 * @internal
 */
export const externalClientId = "external-service-client";
/**
 * Number of initial join messages preceding application operations.
 * @internal
 */
export const applicationSequenceOffset = 2;
export const defaultSubscriptionBatchMaxOperations = 64;
export const defaultSubscriptionBatchMaxPayloadBytes = 1024 * 1024;

/**
 * Listener shape used by the minimal event emitter.
 * @internal
 */
export type Listener = (...args: readonly unknown[]) => void;

/**
 * Minimal event emitter implementing the Fluid driver event methods.
 * @internal
 */
export class Events {
	/** Event listeners grouped by Fluid event name. */
	private readonly listeners = new Map<string, Set<Listener>>();

	/** Registers a persistent listener. */
	protected addListener(event: string, listener: Listener): this {
		const listeners = this.listeners.get(event) ?? new Set<Listener>();
		listeners.add(listener);
		this.listeners.set(event, listeners);
		return this;
	}

	/** Registers a listener that removes itself before invocation. */
	protected onceListener(event: string, listener: Listener): this {
		const once = (...args: readonly unknown[]): void => {
			this.removeListener(event, once);
			listener(...args);
		};
		return this.addListener(event, once);
	}

	/** Removes a previously registered listener. */
	protected removeListener(event: string, listener: Listener): this {
		this.listeners.get(event)?.delete(listener);
		return this;
	}

	/** Invokes the current listener set for an event. */
	protected emit(event: string, ...args: readonly unknown[]): void {
		for (const listener of this.listeners.get(event) ?? []) {
			listener(...args);
		}
	}
}

/**
 * Converts bytes to the lowercase hexadecimal identifiers exposed by Fluid storage.
 * @internal
 */
export function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

// biome-ignore format: Keep eight consecutive bytes per row so the unrolled conversion is easy to audit.
/**
 * Maps a digest to one code unit per byte for internal map lookups only, never for serialization.
 * Explicit arguments avoid the temporary arrays and strings measured with spread and hex conversion.
 */
export function digestKey(bytes: Uint8Array): string {
	if (bytes.length !== 32) throw new Error("SEA digest must contain exactly 32 bytes");
	const b = bytes as Uint8Array & Record<
		| 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7
		| 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15
		| 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23
		| 24 | 25 | 26 | 27 | 28 | 29 | 30 | 31,
		number
	>;
	return String.fromCharCode(
		b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
		b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15],
		b[16], b[17], b[18], b[19], b[20], b[21], b[22], b[23],
		b[24], b[25], b[26], b[27], b[28], b[29], b[30], b[31],
	);
}

/**
 * Maps an allocated document-scoped session identity to Fluid's string client identity.
 * @internal
 */
export function sessionClientId(session: Uint8Array): string {
	return `sea-${bytesToHex(session)}`;
}

/**
 * Parses a nonempty even-length hexadecimal identity.
 * @internal
 */
export function hexToBytes(value: string): Uint8Array {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) {
		throw new Error(`invalid hexadecimal identity: ${value}`);
	}
	return Uint8Array.from(value.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16));
}

/**
 * Encodes the resolved Fluid document ID for protocol requests.
 * @internal
 */
export function documentId(resolvedUrl: IResolvedUrl): Uint8Array {
	return hexToBytes(resolvedUrl.id);
}

/**
 * Compares byte strings lexicographically for deterministic summary ordering.
 * @internal
 */
export function compareBytes(left: Uint8Array, right: Uint8Array): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index++) {
		const difference = (left.at(index) ?? 0) - (right.at(index) ?? 0);
		if (difference !== 0) {
			return difference;
		}
	}
	return left.length - right.length;
}

/**
 * Tests byte-string identity without allocating an encoded key.
 * @internal
 */
export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * Document-service state preserved across read-to-write replacement and reconnect.
 * @internal
 */
export interface DeltaConnectionLifecycle {
	/** Logical Fluid client identity represented by this service. */
	readonly clientId: string;
	/** Synthetic identity assigned to operations from other writers. */
	readonly remoteClientId: string;
	/** Last projected cursor consumed by reads or subscriptions. */
	cursor: Uint8Array | undefined;
	/** Last committed local submission position. */
	lastPosition: Uint8Array | undefined;
	/** Next synthetic client sequence number for a remote writer. */
	remoteClientSequenceNumber: number;
	/** Stable synthetic sequence numbers keyed by remote operation position. */
	readonly remoteSequenceNumbers: Map<string, number>;
}

/**
 * Projects a service operation into Fluid's sequenced document-message shape.
 * @internal
 */
export function toSequenced(
	operation: ProjectedOperation,
	localSession?: Uint8Array,
	localClientId?: string,
	projectedRemoteClientId = remoteClientId,
	remoteClientSequenceNumber = Number(operation.sequenceNumber),
): ISequencedDocumentMessage {
	if (operation.eventType !== undefined) {
		const clientId = sessionClientId(operation.session);
		const common = {
			sequenceNumber: Number(operation.sequenceNumber),
			minimumSequenceNumber: Number(operation.minimumSequenceNumber ?? 0n),
			timestamp: 0,
		};
		if (operation.eventType === "application" || operation.eventType === "summaryAck") {
			const message = JSON.parse(decoder.decode(operation.payload)) as IDocumentMessage;
			return {
				...message,
				...common,
				clientId: operation.eventType === "summaryAck" ? null : clientId,
			};
		}
		const readOnly = operation.membershipMode === "read";
		return {
			...common,
			clientId: null,
			clientSequenceNumber: -1,
			referenceSequenceNumber: -1,
			type: readOnly
				? MessageType.NoOp
				: operation.eventType === "joined"
					? MessageType.ClientJoin
					: MessageType.ClientLeave,
			contents: null,
			data:
				operation.eventType === "joined"
					? JSON.stringify({ clientId, detail: JSON.parse(decoder.decode(operation.payload)) })
					: JSON.stringify(clientId),
		};
	}
	const message = JSON.parse(decoder.decode(operation.payload)) as IDocumentMessage;
	const isLocal =
		localSession !== undefined &&
		localClientId !== undefined &&
		bytesEqual(operation.session, localSession);
	return {
		...message,
		clientId: isLocal ? localClientId : projectedRemoteClientId,
		clientSequenceNumber: isLocal ? message.clientSequenceNumber : remoteClientSequenceNumber,
		sequenceNumber: Number(operation.sequenceNumber) + applicationSequenceOffset,
		minimumSequenceNumber: applicationSequenceOffset,
		timestamp: 0,
	};
}

/**
 * Projects an operation using identities and cursors shared by one document service.
 * @internal
 */
export function projectOperation(
	lifecycle: DeltaConnectionLifecycle,
	operation: ProjectedOperation,
): ISequencedDocumentMessage {
	// Authoritative events already carry their own identity and client sequence number.
	if (operation.eventType !== undefined) return toSequenced(operation);
	const isLocal = bytesEqual(operation.session, encoder.encode(lifecycle.clientId));
	let remoteSequenceNumber = lifecycle.remoteClientSequenceNumber;
	if (!isLocal) {
		const position = bytesToHex(operation.position);
		remoteSequenceNumber = lifecycle.remoteSequenceNumbers.get(position) ?? 0;
		if (remoteSequenceNumber === 0) {
			remoteSequenceNumber = ++lifecycle.remoteClientSequenceNumber;
			lifecycle.remoteSequenceNumbers.set(position, remoteSequenceNumber);
		}
	}
	return toSequenced(
		operation,
		encoder.encode(lifecycle.clientId),
		lifecycle.clientId,
		lifecycle.remoteClientId,
		remoteSequenceNumber,
	);
}
