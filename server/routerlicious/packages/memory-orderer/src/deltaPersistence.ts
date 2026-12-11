/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// This module is private to the package: it is not exported from the package index.

import {
	convertSortedNumberArrayToRanges,
	isNetworkError,
} from "@fluidframework/server-services-client";
import {
	calculateRetryIntervalForNetworkError,
	type ICollection,
	type ILogger,
	type IProducer,
	isRetryEnabled,
	SequencedOperationType,
	shouldRetryNetworkError,
} from "@fluidframework/server-services-core";
import { getLumberBaseProperties, Lumberjack } from "@fluidframework/server-services-telemetry";
import { isEqual } from "lodash";

/**
 * Failed store requests allowed per batch for errors not declared retryable by their producer.
 * Matches the attempts that scriptorium's own retries allowed.
 */
const genericFailureBudget = 4;

/**
 * Base interval of the exponential backoff between retries.
 */
const baseRetryIntervalMs = 1000;

/**
 * Upper bound of locally computed backoff. A longer `retryAfterMs` given by the error is honored.
 */
const maxComputedRetryIntervalMs = 30_000;

/**
 * How long closing waits for accepted ops to be persisted before giving up on them.
 */
export const closeDrainLimitMs = 2000;

const maxReportedRanges = 20;

/**
 * Timer functions used for retry waits and the close drain limit.
 */
export interface IPersistenceTimers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

// Looks up the global timer functions on every call so that test fakes installed later apply.
const globalTimers: IPersistenceTimers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

/**
 * Why persistence of sequenced ops stopped or a write was refused.
 * - exhausted: errors not declared retryable used up the failure budget.
 * - permanent: an error that must not be retried.
 * - conflict: the store holds a different row with the identity of an op.
 * - corrupt: the store holds more than one row with the identity of an op.
 * - halted: refused because an earlier batch failed for good.
 * - closed: refused or abandoned because persistence was closed.
 */
export type DeltaPersistenceFailure =
	| "exhausted"
	| "permanent"
	| "conflict"
	| "corrupt"
	| "halted"
	| "closed";

/**
 * Error raised when sequenced ops cannot be persisted.
 *
 * @remarks
 * The message never includes the underlying error's message, which is kept in {@link DeltaPersistenceError.cause}.
 * This keeps callers that match on message text, such as scriptorium's duplicate key check, from
 * mistaking a failure for success.
 */
export class DeltaPersistenceError extends Error {
	public constructor(
		message: string,
		public readonly failure: DeltaPersistenceFailure,
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "DeltaPersistenceError";
	}
}

interface ISlice {
	readonly inner: ICollection<any>;
	readonly ordered: boolean;
	/**
	 * Rows not yet confirmed as persisted.
	 */
	remaining: any[];
	/**
	 * Whether a write of {@link ISlice.remaining} may have committed some of its rows.
	 */
	ambiguous: boolean;
	genericFailures: number;
	retryableFailures: number;
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

interface IRetryDecision {
	readonly retry: true;
	readonly delayMs: number;
	readonly errorClass: string;
}

interface ITerminalDecision {
	readonly retry: false;
	readonly failure: "exhausted" | "permanent";
	readonly errorClass: string;
}

function sequenceNumberOf(row: any): number {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-return
	return row.operation.sequenceNumber;
}

function identityOf(row: any): string {
	return JSON.stringify([row.tenantId, row.documentId, row.operation?.sequenceNumber]);
}

// _id is assigned by the store, and mongoTimestamp derives from operation.timestamp but some stores
// return it as a string.
function persistedContents(row: any): unknown {
	return JSON.parse(
		JSON.stringify({
			tenantId: row.tenantId,
			documentId: row.documentId,
			type: row.type,
			operation: row.operation,
		}),
	);
}

function isDuplicateKeyError(error: any): boolean {
	return (
		error?.code === 11000 || error?.message?.toString()?.indexOf("E11000 duplicate key") >= 0
	);
}

function describeError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function formatRanges(sequenceNumbers: Iterable<number>): string {
	const sorted = [...sequenceNumbers].sort((a, b) => a - b);
	if (sorted.length === 0) {
		return "none";
	}
	const ranges = convertSortedNumberArrayToRanges(sorted).map(([first, last]) =>
		first === last ? `${first}` : `${first}-${last}`,
	);
	if (ranges.length <= maxReportedRanges) {
		return ranges.join(", ");
	}
	return `${ranges.slice(0, maxReportedRanges).join(", ")}, and ${
		ranges.length - maxReportedRanges
	} more ranges`;
}

/**
 * Persists the sequenced ops of one document through scriptorium, and tracks which ops accepted during
 * this lifetime are not yet confirmed in storage.
 *
 * @remarks
 * Scriptorium writes through {@link DeltaPersistence.wrapCollection}, which reports itself as retrying
 * so that scriptorium does not retry on its own. This class then:
 *
 * - writes one batch at a time, in the order scriptorium submits them;
 *
 * - after a failed request, reads back the batch's rows to find which are already persisted, and
 * writes only the missing ones;
 *
 * - retries errors that their producer declares retryable until they succeed or persistence closes,
 * and gives other errors a finite budget;
 *
 * - stops persisting the document after a failure that it must not retry, and keeps reporting the
 * ops it did not persist.
 *
 * Accepted ops wait in memory until they are confirmed, so memory grows during a storage outage.
 * Nothing slows down sequencing in the meantime.
 */
export class DeltaPersistence {
	/**
	 * Sequence numbers of ops accepted during this lifetime that are not yet confirmed in storage.
	 */
	private readonly unconfirmed = new Set<number>();

	/**
	 * Sequence numbers whose last write failed and was not verified when persistence halted.
	 */
	private readonly unknown = new Set<number>();

	private readonly queue: ISlice[] = [];
	private running: ISlice | undefined;
	private outstandingRequests = 0;
	private retryWait: { readonly handle: unknown; readonly resume: () => void } | undefined;
	private haltedBy: DeltaPersistenceError | undefined;
	private closed = false;
	private readonly listeners = new Set<() => void>();

	public constructor(
		private readonly tenantId: string,
		private readonly documentId: string,
		private readonly logger?: ILogger,
		private readonly timers: IPersistenceTimers = globalTimers,
	) {}

	/**
	 * Wraps the producer that deli forwards sequenced ops to, so that every op it sends is recorded as
	 * accepted before it reaches scriptorium.
	 */
	public trackProducer(producer: IProducer): IProducer {
		const tracked: IProducer = {
			isConnected: () => producer.isConnected(),
			send: async (messages, tenantId, documentId, partitionId) => {
				this.accept(messages);
				return producer.send(messages, tenantId, documentId, partitionId);
			},
			close: async () => producer.close(),
			on: (event, listener) => {
				producer.on(event, listener);
				return tracked;
			},
			once: (event, listener) => {
				producer.once(event, listener);
				return tracked;
			},
			off: (event, listener) => {
				producer.off(event, listener);
				return tracked;
			},
		};
		return tracked;
	}

	/**
	 * Wraps the deltas collection given to scriptorium.
	 * Every member other than `insertMany` and `retryEnabled` is forwarded to the collection.
	 */
	public wrapCollection<T>(inner: ICollection<T>): ICollection<T> {
		const insertMany = async (values: T[], ordered: boolean): Promise<void> =>
			this.insertMany(inner, values, ordered);
		return new Proxy(inner, {
			get: (target, property) => {
				if (property === "insertMany") {
					return insertMany;
				}
				if (property === "retryEnabled") {
					return true;
				}
				const value = Reflect.get(target, property, target);
				// eslint-disable-next-line @typescript-eslint/no-unsafe-return
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	/**
	 * Whether accepted ops are not yet confirmed, or a store request is queued or outstanding.
	 *
	 * @remarks
	 * After a terminal failure this stays true until close.
	 * After close it is true only while a store request made before close is still outstanding.
	 */
	public hasPendingWork(): boolean {
		if (this.closed) {
			return this.outstandingRequests > 0;
		}
		return (
			this.haltedBy !== undefined ||
			this.unconfirmed.size > 0 ||
			this.running !== undefined ||
			this.queue.length > 0 ||
			this.outstandingRequests > 0
		);
	}

	/**
	 * Waits until every accepted op is confirmed, persistence is halted or waiting to retry, or the
	 * limit passes. Never fails.
	 */
	public async drain(limitMs: number = closeDrainLimitMs): Promise<void> {
		if (this.isSettled()) {
			return;
		}
		return new Promise<void>((resolve) => {
			const finish = (): void => {
				this.listeners.delete(listener);
				this.timers.clearTimeout(handle);
				resolve();
			};
			const listener = (): void => {
				if (this.isSettled()) {
					finish();
				}
			};
			const handle = this.timers.setTimeout(() => {
				this.log("warn", "Stopped waiting for sequenced ops to be persisted before close", {
					drainLimitMs: limitMs,
					unconfirmedOps: this.unconfirmed.size,
				});
				finish();
			}, limitMs);
			this.listeners.add(listener);
		});
	}

	/**
	 * Stops persisting: cancels any retry wait, and rejects queued and running batches without
	 * making further store requests. Idempotent.
	 *
	 * @remarks
	 * A store request that is already outstanding is not cancelled; its rows are reported as having
	 * an unknown outcome, and its eventual result is only logged.
	 *
	 * @returns An error describing the accepted ops that are not confirmed, or undefined if every
	 * accepted op is confirmed.
	 */
	public close(): DeltaPersistenceError | undefined {
		if (this.closed) {
			return undefined;
		}
		this.closed = true;

		if (this.retryWait !== undefined) {
			const { handle, resume } = this.retryWait;
			this.retryWait = undefined;
			this.timers.clearTimeout(handle);
			resume();
		}

		const closedError = new DeltaPersistenceError(
			"Delta persistence is closed",
			"closed",
			this.haltedBy,
		);
		const running = this.running;
		this.running = undefined;
		if (running !== undefined) {
			if (running.ambiguous) {
				for (const row of running.remaining) {
					this.unknown.add(sequenceNumberOf(row));
				}
			}
			running.reject(closedError);
		}
		for (const queued of this.queue.splice(0)) {
			queued.reject(closedError);
		}

		let report: DeltaPersistenceError | undefined;
		if (this.unconfirmed.size > 0) {
			const notPersisted = [...this.unconfirmed].filter(
				(sequenceNumber) => !this.unknown.has(sequenceNumber),
			);
			const unknown = [...this.unconfirmed].filter((sequenceNumber) =>
				this.unknown.has(sequenceNumber),
			);
			report = new DeltaPersistenceError(
				`Closed before sequenced ops were persisted. Not persisted: ${formatRanges(
					notPersisted,
				)}. Outcome unknown: ${formatRanges(unknown)}.`,
				this.haltedBy?.failure ?? "closed",
				this.haltedBy,
			);
			this.log("error", report.message, {
				notPersistedOps: notPersisted.length,
				unknownOps: unknown.length,
			});
		}

		this.unconfirmed.clear();
		this.unknown.clear();
		this.notify();
		return report;
	}

	private accept(messages: readonly unknown[]): void {
		for (const message of messages as any[]) {
			if (
				message?.type !== SequencedOperationType ||
				typeof message.operation?.sequenceNumber !== "number"
			) {
				continue;
			}
			if (this.closed) {
				this.log("warn", "A sequenced op was accepted after delta persistence closed", {
					sequenceNumber: message.operation.sequenceNumber,
				});
				continue;
			}
			this.unconfirmed.add(message.operation.sequenceNumber);
		}
	}

	private async insertMany(
		inner: ICollection<any>,
		rows: any[],
		ordered: boolean,
	): Promise<void> {
		if (this.closed) {
			throw new DeltaPersistenceError("Delta persistence is closed", "closed");
		}
		if (this.haltedBy !== undefined) {
			throw new DeltaPersistenceError(
				"Delta persistence halted after an earlier failure",
				"halted",
				this.haltedBy,
			);
		}
		if (rows.length === 0) {
			return;
		}
		// The executor runs synchronously, so an idle store receives the first batch during this call.
		return new Promise<void>((resolve, reject) => {
			this.queue.push({
				inner,
				ordered,
				remaining: [...rows],
				ambiguous: false,
				genericFailures: 0,
				retryableFailures: 0,
				resolve,
				reject,
			});
			this.pump();
		});
	}

	private pump(): void {
		if (this.running !== undefined || this.closed || this.haltedBy !== undefined) {
			return;
		}
		const slice = this.queue.shift();
		if (slice === undefined) {
			this.notify();
			return;
		}
		this.running = slice;
		// The rejection handler is the second argument to then().
		// eslint-disable-next-line promise/catch-or-return
		this.persist(slice).then(
			(persisted) => {
				if (!persisted) {
					// Close already rejected the batch.
					return;
				}
				this.running = undefined;
				slice.resolve();
				this.pump();
			},
			(error: unknown) => {
				this.halt(
					slice,
					error instanceof DeltaPersistenceError
						? error
						: new DeltaPersistenceError(
								"Persisting sequenced ops failed unexpectedly",
								"permanent",
								error,
						  ),
				);
			},
		);
	}

	/**
	 * Writes the slice until every row is confirmed.
	 * @returns True when every row is confirmed, or false when persistence closed first.
	 * @throws A {@link DeltaPersistenceError} when the slice fails for good.
	 */
	private async persist(slice: ISlice): Promise<boolean> {
		let failures = 0;
		while (slice.remaining.length > 0) {
			const verifying = slice.ambiguous;
			let stored: any[] = [];
			try {
				if (verifying) {
					stored = await this.request(async () => this.readBack(slice));
				} else {
					slice.ambiguous = true;
					await this.request(async () =>
						slice.inner.insertMany(slice.remaining, slice.ordered),
					);
				}
			} catch (error) {
				if (this.closed) {
					this.logLateSettlement(slice, verifying, error);
					return false;
				}
				failures++;
				const decision = this.classify(slice, error);
				this.log(
					"warn",
					verifying
						? "Reading back sequenced ops failed"
						: "Persisting sequenced ops failed",
					{
						...this.sliceProperties(slice),
						errorClass: decision.errorClass,
						genericFailures: slice.genericFailures,
						retryableFailures: slice.retryableFailures,
						nextDelayMs: decision.retry ? decision.delayMs : undefined,
						terminal: !decision.retry,
					},
					error,
				);
				if (!decision.retry) {
					return this.finishTerminal(slice, verifying, decision, error);
				}
				await this.wait(decision.delayMs);
				if (this.closed) {
					return false;
				}
				continue;
			}
			if (this.closed) {
				this.logLateSettlement(slice, verifying, undefined);
				return false;
			}
			if (verifying) {
				this.applyReadBack(slice, stored);
			} else {
				this.confirm(slice.remaining);
				slice.remaining = [];
				slice.ambiguous = false;
			}
		}
		if (failures > 0) {
			this.log("info", "Persisted sequenced ops after failures", {
				failures,
			});
		}
		return true;
	}

	/**
	 * Handles a failure that must not be retried: reads the slice back once, if the failed request was
	 * a write, to report which rows are missing.
	 */
	private async finishTerminal(
		slice: ISlice,
		verifying: boolean,
		decision: ITerminalDecision,
		cause: unknown,
	): Promise<boolean> {
		if (!verifying) {
			let stored: any[];
			try {
				stored = await this.request(async () => this.readBack(slice));
			} catch (error) {
				if (this.closed) {
					this.logLateSettlement(slice, true, error);
					return false;
				}
				this.log(
					"warn",
					"Reading back sequenced ops failed",
					{ ...this.sliceProperties(slice), terminal: true },
					error,
				);
				throw this.terminalError(decision.failure, cause);
			}
			if (this.closed) {
				this.logLateSettlement(slice, true, undefined);
				return false;
			}
			this.applyReadBack(slice, stored);
			if (slice.remaining.length === 0) {
				this.log("info", "Sequenced ops were persisted despite the reported failure", {
					...this.sliceProperties(slice),
					errorClass: decision.errorClass,
				});
				return true;
			}
		}
		throw this.terminalError(decision.failure, cause);
	}

	private classify(slice: ISlice, error: unknown): IRetryDecision | ITerminalDecision {
		if (isRetryEnabled(slice.inner)) {
			return { retry: false, failure: "permanent", errorClass: "storeRetried" };
		}
		if (isDuplicateKeyError(error)) {
			slice.genericFailures++;
			return slice.genericFailures >= genericFailureBudget
				? { retry: false, failure: "exhausted", errorClass: "duplicateKey" }
				: { retry: true, delayMs: 0, errorClass: "duplicateKey" };
		}
		if (shouldRetryNetworkError(error)) {
			const retries = slice.retryableFailures++;
			const explicitDelayMs = (error as { retryAfterMs?: number }).retryAfterMs;
			const intervalMs = calculateRetryIntervalForNetworkError(
				error,
				Math.min(retries, 30),
				baseRetryIntervalMs,
			);
			return {
				retry: true,
				delayMs:
					explicitDelayMs === undefined
						? Math.min(intervalMs, maxComputedRetryIntervalMs)
						: intervalMs,
				errorClass: "retryableNetworkError",
			};
		}
		if (isNetworkError(error) || (error as Error | undefined)?.name === "NetworkError") {
			return { retry: false, failure: "permanent", errorClass: "networkError" };
		}
		slice.genericFailures++;
		return slice.genericFailures >= genericFailureBudget
			? { retry: false, failure: "exhausted", errorClass: "generic" }
			: {
					retry: true,
					delayMs: baseRetryIntervalMs * 2 ** (slice.genericFailures - 1),
					errorClass: "generic",
			  };
	}

	private async readBack(slice: ISlice): Promise<any[]> {
		let lowest = Number.POSITIVE_INFINITY;
		let highest = Number.NEGATIVE_INFINITY;
		for (const row of slice.remaining) {
			lowest = Math.min(lowest, sequenceNumberOf(row));
			highest = Math.max(highest, sequenceNumberOf(row));
		}
		const [first] = slice.remaining;
		return slice.inner.find(
			{
				"tenantId": first.tenantId,
				"documentId": first.documentId,
				// Exclusive bounds behave the same on every store that local servers use.
				"operation.sequenceNumber": { $gt: lowest - 1, $lt: highest + 1 },
			},
			{},
		);
	}

	/**
	 * Confirms rows found identical in storage, and leaves only missing rows to write.
	 * @throws A {@link DeltaPersistenceError} if storage holds a different or a duplicated row for any
	 * of the slice's ops.
	 */
	private applyReadBack(slice: ISlice, stored: readonly any[]): void {
		const expected = new Map<string, any>();
		for (const row of slice.remaining) {
			expected.set(identityOf(row), row);
		}
		const found = new Map<string, number>();
		const conflicting: number[] = [];
		for (const storedRow of stored) {
			const identity = identityOf(storedRow);
			const row = expected.get(identity);
			if (row === undefined) {
				continue;
			}
			found.set(identity, (found.get(identity) ?? 0) + 1);
			if (!isEqual(persistedContents(storedRow), persistedContents(row))) {
				conflicting.push(sequenceNumberOf(row));
			}
		}
		slice.ambiguous = false;
		if (conflicting.length > 0) {
			throw new DeltaPersistenceError(
				`Storage holds different ops with the same sequence numbers: ${formatRanges(
					conflicting,
				)}`,
				"conflict",
			);
		}
		const duplicated = [...found]
			.filter(([, count]) => count > 1)
			.map(([identity]) => sequenceNumberOf(expected.get(identity)));
		if (duplicated.length > 0) {
			throw new DeltaPersistenceError(
				`Storage holds more than one row for sequence numbers: ${formatRanges(duplicated)}`,
				"corrupt",
			);
		}
		const persisted = slice.remaining.filter((row) => found.has(identityOf(row)));
		this.confirm(persisted);
		slice.remaining = slice.remaining.filter((row) => !found.has(identityOf(row)));
	}

	private terminalError(
		failure: "exhausted" | "permanent",
		cause: unknown,
	): DeltaPersistenceError {
		return new DeltaPersistenceError(
			failure === "exhausted"
				? `Persisting sequenced ops failed ${genericFailureBudget} times`
				: "Persisting sequenced ops failed with an error that is not retried",
			failure,
			cause,
		);
	}

	private halt(slice: ISlice, error: DeltaPersistenceError): void {
		if (this.closed) {
			return;
		}
		this.running = undefined;
		this.haltedBy = error;
		if (slice.ambiguous) {
			for (const row of slice.remaining) {
				this.unknown.add(sequenceNumberOf(row));
			}
		}
		this.log(
			"error",
			"Persisting sequenced ops stopped for this document; later ops are not persisted",
			{ ...this.sliceProperties(slice), failure: error.failure },
			error,
		);
		slice.reject(error);
		const haltedError = new DeltaPersistenceError(
			"Delta persistence halted after an earlier failure",
			"halted",
			error,
		);
		for (const queued of this.queue.splice(0)) {
			queued.reject(haltedError);
		}
		this.notify();
	}

	private confirm(rows: readonly any[]): void {
		for (const row of rows) {
			this.unconfirmed.delete(sequenceNumberOf(row));
		}
	}

	private async request<T>(send: () => Promise<T>): Promise<T> {
		this.outstandingRequests++;
		try {
			return await send();
		} finally {
			this.outstandingRequests--;
		}
	}

	private async wait(delayMs: number): Promise<void> {
		if (delayMs <= 0) {
			return;
		}
		return new Promise<void>((resolve) => {
			const handle = this.timers.setTimeout(() => {
				this.retryWait = undefined;
				resolve();
			}, delayMs);
			this.retryWait = { handle, resume: resolve };
			this.notify();
		});
	}

	private isSettled(): boolean {
		return (
			this.closed ||
			this.haltedBy !== undefined ||
			this.retryWait !== undefined ||
			(this.unconfirmed.size === 0 &&
				this.running === undefined &&
				this.queue.length === 0 &&
				this.outstandingRequests === 0)
		);
	}

	private notify(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}

	private logLateSettlement(slice: ISlice, verifying: boolean, error: unknown): void {
		this.log(
			error === undefined ? "info" : "warn",
			`A store request outstanding at close ${error === undefined ? "succeeded" : "failed"}`,
			{ ...this.sliceProperties(slice), request: verifying ? "readBack" : "write" },
			error,
		);
	}

	private sliceProperties(slice: ISlice): Record<string, unknown> {
		return {
			sequenceNumberRanges: formatRanges(slice.remaining.map(sequenceNumberOf)),
			batchSize: slice.remaining.length,
		};
	}

	private log(
		level: "info" | "warn" | "error",
		message: string,
		properties: Record<string, unknown>,
		error?: unknown,
	): void {
		const fullMessage = `Delta persistence: ${message}`;
		const allProperties: Record<string, unknown> = {
			...getLumberBaseProperties(this.documentId, this.tenantId),
			...properties,
		};
		// Error messages are not enumerable, so loggers that serialize metadata would drop them.
		if (error !== undefined) {
			allProperties.errorMessage = describeError(error);
			if (error instanceof DeltaPersistenceError && error.cause !== undefined) {
				allProperties.causeMessage = describeError(error.cause);
			}
		}
		if (this.logger !== undefined) {
			this.logger[level](fullMessage, { ...allProperties, error });
			return;
		}
		if (level === "info") {
			Lumberjack.info(fullMessage, allProperties);
		} else if (level === "warn") {
			Lumberjack.warning(fullMessage, allProperties, error);
		} else {
			Lumberjack.error(fullMessage, allProperties, error);
		}
	}
}
