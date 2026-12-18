/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { NetworkError } from "@fluidframework/server-services-client";
import {
	type ICollection,
	type ILogger,
	type IProducer,
	isRetryEnabled,
	SequencedOperationType,
} from "@fluidframework/server-services-core";

import {
	closeDrainLimitMs,
	DeltaPersistence,
	DeltaPersistenceError,
	type IPersistenceTimers,
} from "../deltaPersistence";

const tenantId = "tenant";
const documentId = "document";

/**
 * Store requests after which the scripted store fails permanently, to bound runaway retries.
 */
const storeCallCap = 200;

/**
 * Runs all queued microtasks.
 */
async function flush(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

class FakeTimers implements IPersistenceTimers {
	public now = 0;
	public readonly scheduledDelays: number[] = [];
	private nextHandle = 1;
	private readonly timers = new Map<number, { at: number; callback: () => void }>();

	public get pendingCount(): number {
		return this.timers.size;
	}

	public setTimeout(callback: () => void, ms: number): unknown {
		const handle = this.nextHandle++;
		this.scheduledDelays.push(ms);
		this.timers.set(handle, { at: this.now + ms, callback });
		return handle;
	}

	public clearTimeout(handle: unknown): void {
		this.timers.delete(handle as number);
	}

	/**
	 * Advances time, running due timers in order and all microtasks after each.
	 */
	public async advance(ms: number): Promise<void> {
		const end = this.now + ms;
		await flush();
		for (;;) {
			let next: [number, { at: number; callback: () => void }] | undefined;
			for (const entry of this.timers) {
				if (entry[1].at <= end && (next === undefined || entry[1].at < next[1].at)) {
					next = entry;
				}
			}
			if (next === undefined) {
				break;
			}
			this.timers.delete(next[0]);
			this.now = next[1].at;
			next[1].callback();
			await flush();
		}
		this.now = end;
	}
}

type Hook = (values: any[]) => Promise<void> | void;

class ScriptedStore {
	public readonly rows: any[] = [];
	public readonly calls: { kind: "insert" | "find"; sequenceNumbers: number[] }[] = [];
	public insertHook: Hook | undefined;
	public findHook: (() => Promise<void> | void) | undefined;
	public outstanding = 0;
	public maxOutstanding = 0;

	constructor(public readonly retryEnabled?: boolean) {}

	public get inserts(): number {
		return this.calls.filter((call) => call.kind === "insert").length;
	}

	public get finds(): number {
		return this.calls.filter((call) => call.kind === "find").length;
	}

	public get sequenceNumbers(): number[] {
		return this.rows.map((row) => row.operation.sequenceNumber).sort((a, b) => a - b);
	}

	public async insertMany(values: any[], ordered: boolean): Promise<void> {
		this.record("insert", values.map(sequenceNumberOf));
		this.outstanding++;
		this.maxOutstanding = Math.max(this.maxOutstanding, this.outstanding);
		try {
			await (this.insertHook ?? ((rows) => this.commit(rows)))(values);
		} finally {
			this.outstanding--;
		}
	}

	// Filters only on the sequence number range, so that the adapter must check the rest of each identity.
	public async find(query: any, sort: any): Promise<any[]> {
		const range = query["operation.sequenceNumber"];
		this.record("find", [range.$gt + 1, range.$lt - 1]);
		await this.findHook?.();
		return this.rows.filter(
			(row) =>
				row.operation.sequenceNumber > range.$gt &&
				row.operation.sequenceNumber < range.$lt,
		);
	}

	public commit(values: any[]): void {
		this.rows.push(...values.map((value) => JSON.parse(JSON.stringify(value))));
	}

	private record(kind: "insert" | "find", sequenceNumbers: number[]): void {
		this.calls.push({ kind, sequenceNumbers });
		if (this.calls.length > storeCallCap) {
			throw new NetworkError(500, "Store call cap exceeded", false, true);
		}
	}
}

function sequenceNumberOf(row: any): number {
	return row.operation.sequenceNumber;
}

function createRow(sequenceNumber: number, contents: string = `op ${sequenceNumber}`) {
	return {
		tenantId,
		documentId,
		type: SequencedOperationType,
		operation: { sequenceNumber, contents, timestamp: 1000 + sequenceNumber, traces: [] },
		mongoTimestamp: new Date(1000 + sequenceNumber),
	};
}

function createRows(first: number, last: number) {
	return Array.from({ length: last - first + 1 }, (_, index) => createRow(first + index));
}

function retryableError(retryAfterMs?: number): NetworkError {
	return new NetworkError(503, "Injected transient failure", true, false, retryAfterMs);
}

function duplicateKeyError(): Error {
	return Object.assign(new Error("E11000 duplicate key error collection: deltas"), {
		code: 11000,
	});
}

interface ILogEntry {
	level: "info" | "warn" | "error";
	message: string;
	metadata: any;
}

function createHarness(storeRetryEnabled?: boolean) {
	const timers = new FakeTimers();
	const logs: ILogEntry[] = [];
	const logger: ILogger = {
		info: (message, metadata) => logs.push({ level: "info", message, metadata }),
		warn: (message, metadata) => logs.push({ level: "warn", message, metadata }),
		error: (message, metadata) => logs.push({ level: "error", message, metadata }),
	};
	const store = new ScriptedStore(storeRetryEnabled);
	const persistence = new DeltaPersistence(tenantId, documentId, logger, timers);
	const collection = persistence.wrapCollection(store as unknown as ICollection<any>);
	const sent: unknown[][] = [];
	const producer = persistence.trackProducer({
		isConnected: () => true,
		send: async (messages) => {
			sent.push(messages);
		},
		close: async () => {},
		on() {
			return this;
		},
		once() {
			return this;
		},
		off() {
			return this;
		},
	});

	/**
	 * Accepts the rows' ops through the tracked producer, as deli does, then hands them to the adapter,
	 * as scriptorium does.
	 */
	function write(rows: any[]): Promise<void> & { state: "pending" | "resolved" | "rejected" } {
		// Not awaited: deli records an op as accepted synchronously, before scriptorium writes it.
		producer
			.send(
				rows.map((row) => ({ ...row, mongoTimestamp: undefined })),
				tenantId,
				documentId,
			)
			.catch((error) => assert.fail(error));
		const result = collection.insertMany(rows, false) as Promise<void> & {
			state: "pending" | "resolved" | "rejected";
		};
		result.state = "pending";
		result.then(
			() => {
				result.state = "resolved";
			},
			() => {
				result.state = "rejected";
			},
		);
		return result;
	}

	return { timers, logs, store, persistence, collection, producer, sent, write };
}

async function rejection(promise: Promise<unknown>): Promise<DeltaPersistenceError> {
	return promise.then(
		() => assert.fail("Expected a rejection"),
		(error: unknown) => {
			assert(error instanceof DeltaPersistenceError, String(error));
			return error;
		},
	);
}

function reportedRanges(report: Error | undefined, label: string): string {
	assert(report !== undefined, "Expected a close report");
	const match = new RegExp(`${label}: ([^.]*)\\.`).exec(report.message);
	assert(match !== null, report.message);
	return match[1];
}

describe("DeltaPersistence", () => {
	describe("healthy writes", () => {
		it("forwards an idle batch synchronously and confirms it without reading back", async () => {
			const { store, persistence, write } = createHarness();
			const result = write(createRows(1, 3));
			assert.deepEqual(store.calls, [{ kind: "insert", sequenceNumbers: [1, 2, 3] }]);
			assert.equal(persistence.hasPendingWork(), true);

			await result;
			assert.equal(persistence.hasPendingWork(), false);
			assert.deepEqual(store.sequenceNumbers, [1, 2, 3]);
			assert.equal(store.finds, 0);
			assert.equal(persistence.close(), undefined);
		});

		it("writes concurrent batches one at a time, in call order", async () => {
			const { store, persistence, write } = createHarness();
			store.insertHook = async (values) => {
				await flush();
				store.commit(values);
			};
			const results = [
				write(createRows(1, 2)),
				write(createRows(3, 4)),
				write(createRows(5, 6)),
			];
			assert.equal(store.inserts, 1);

			await Promise.all(results);
			assert.equal(store.maxOutstanding, 1);
			assert.deepEqual(
				store.calls.map((call) => call.sequenceNumbers),
				[
					[1, 2],
					[3, 4],
					[5, 6],
				],
			);
			assert.equal(persistence.hasPendingWork(), false);
		});

		it("reports itself as retrying and forwards other members to the collection", async () => {
			const { store, collection } = createHarness();
			assert.equal(isRetryEnabled(collection), true);
			store.commit(createRows(1, 2));
			const found = await collection.find(
				{ "operation.sequenceNumber": { $gt: 0, $lt: 2 } },
				{},
			);
			assert.deepEqual(found.map(sequenceNumberOf), [1]);
		});
	});

	describe("failure classification", () => {
		it("gives errors that are not declared retryable a budget of 4 attempts", async () => {
			const { timers, store, persistence, write, logs } = createHarness();
			const underlying = new Error("Injected generic failure");
			store.insertHook = () => {
				throw underlying;
			};
			const result = write(createRows(1, 2));
			await timers.advance(60_000);

			const error = await rejection(result);
			assert.equal(error.failure, "exhausted");
			assert.equal(error.cause, underlying);
			assert(!error.message.includes(underlying.message), error.message);
			assert.equal((error as { code?: unknown }).code, undefined);
			assert.equal(store.inserts, 4);
			assert.deepEqual(timers.scheduledDelays, [1000, 2000, 4000]);
			// A read-back before each retry, and one to report what is missing.
			assert.equal(store.finds, 4);
			assert.equal(persistence.hasPendingWork(), true);
			assert.equal(logs.filter((entry) => entry.level === "error").length, 1);
			const failureLogs = logs.filter((entry) => entry.level === "warn");
			assert.equal(failureLogs.length, 4);
			assert(failureLogs[0].metadata.errorMessage.includes(underlying.message));
			const haltLog = logs.find((entry) => entry.level === "error");
			assert(haltLog.metadata.causeMessage.includes(underlying.message));

			const report = persistence.close();
			assert.equal(reportedRanges(report, "Not persisted"), "1-2");
			assert.equal(reportedRanges(report, "Outcome unknown"), "none");
		});

		it("retries retryable network errors with capped exponential backoff until they succeed", async () => {
			const { timers, store, persistence, write } = createHarness();
			let failures = 0;
			store.insertHook = (values) => {
				if (failures < 8) {
					failures++;
					throw retryableError();
				}
				store.commit(values);
			};
			const result = write(createRows(1, 2));
			await timers.advance(10 * 60_000);

			await result;
			assert.deepEqual(
				timers.scheduledDelays,
				[1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000],
			);
			assert.deepEqual(store.sequenceNumbers, [1, 2]);
			assert.equal(persistence.hasPendingWork(), false);
		});

		it("yields to shutdown when a retryable error requests zero delay", async () => {
			const { timers, store, persistence, write } = createHarness();
			store.insertHook = () => {
				throw retryableError(0);
			};
			const result = write(createRows(1, 1));
			await timers.advance(0);

			assert.equal(store.inserts, 1);
			assert.equal(store.finds, 0);
			assert.equal(timers.pendingCount, 1);
			persistence.close();
			assert.equal((await rejection(result)).failure, "closed");
			assert.equal(timers.pendingCount, 0);
		});

		it("honors an explicit retryAfterMs longer than the backoff cap", async () => {
			const { timers, store, write } = createHarness();
			let failed = false;
			store.insertHook = (values) => {
				if (!failed) {
					failed = true;
					throw retryableError(45_000);
				}
				store.commit(values);
			};
			const result = write(createRows(1, 1));
			await timers.advance(44_999);
			assert.equal(result.state, "pending");
			assert.equal(store.inserts, 1);
			await timers.advance(1);

			await result;
			assert.deepEqual(timers.scheduledDelays, [45_000]);
		});

		for (const [description, error] of [
			["a network error that cannot be retried", new NetworkError(400, "Bad", false, false)],
			["a fatal network error", new NetworkError(500, "Fatal", true, true)],
		] as const) {
			it(`stops after ${description}`, async () => {
				const { timers, store, persistence, write } = createHarness();
				store.insertHook = () => {
					throw error;
				};
				const result = write(createRows(1, 2));
				await timers.advance(60_000);

				assert.equal((await rejection(result)).failure, "permanent");
				assert.equal(store.inserts, 1);
				assert.equal(store.finds, 1);
				assert.equal(timers.scheduledDelays.length, 0);
				assert.equal(reportedRanges(persistence.close(), "Not persisted"), "1-2");
			});
		}

		it("does not add retries to a collection that retries on its own", async () => {
			const { timers, store, write } = createHarness(true /* storeRetryEnabled */);
			store.insertHook = () => {
				throw retryableError();
			};
			store.findHook = () => {
				throw retryableError();
			};
			const result = write(createRows(1, 1));
			await timers.advance(60_000);

			assert.equal((await rejection(result)).failure, "permanent");
			assert.equal(store.inserts, 1);
			assert.equal(store.finds, 1);
			assert.equal(timers.scheduledDelays.length, 0);
		});

		it("reads back immediately after a duplicate key error, and accepts identical rows", async () => {
			const { timers, store, persistence, write } = createHarness();
			store.commit(createRows(1, 1));
			let failed = false;
			store.insertHook = (values) => {
				if (!failed) {
					failed = true;
					throw duplicateKeyError();
				}
				store.commit(values);
			};
			const result = write(createRows(1, 2));
			await flush();

			await result;
			assert.equal(timers.scheduledDelays.length, 0);
			assert.deepEqual(
				store.calls.map((call) => call.kind),
				["insert", "find", "insert"],
			);
			assert.deepEqual(store.calls[2].sequenceNumbers, [2]);
			assert.deepEqual(store.sequenceNumbers, [1, 2]);
			assert.equal(persistence.hasPendingWork(), false);
		});
	});

	describe("reading back after a failure", () => {
		it("confirms a write that committed before reporting failure, without writing again", async () => {
			const { timers, store, write } = createHarness();
			store.insertHook = (values) => {
				store.commit(values);
				throw new Error("Injected failure after commit");
			};
			const result = write(createRows(1, 3));
			await timers.advance(1000);

			await result;
			assert.equal(store.inserts, 1);
			assert.deepEqual(store.sequenceNumbers, [1, 2, 3]);
		});

		it("writes only the rows missing after a partial commit", async () => {
			const { timers, store, write } = createHarness();
			let partial = false;
			store.insertHook = (values) => {
				if (!partial) {
					partial = true;
					store.commit(values.slice(0, 2));
					throw new Error("Injected failure after a partial commit");
				}
				store.commit(values);
			};
			const result = write(createRows(1, 4));
			await timers.advance(1000);

			await result;
			assert.deepEqual(store.calls[2], { kind: "insert", sequenceNumbers: [3, 4] });
			assert.deepEqual(store.sequenceNumbers, [1, 2, 3, 4]);
		});

		it("ignores rows of other documents with the same sequence numbers", async () => {
			const { timers, store, write } = createHarness();
			store.commit([{ ...createRow(1, "other"), documentId: "other document" }]);
			let failed = false;
			store.insertHook = (values) => {
				if (!failed) {
					failed = true;
					throw new Error("Injected failure");
				}
				store.commit(values);
			};
			const result = write(createRows(1, 1));
			await timers.advance(1000);

			await result;
			assert.equal(store.inserts, 2);
		});

		it("treats a different row with the same identity as a conflict", async () => {
			const { store, persistence, write } = createHarness();
			store.commit([createRow(1), createRow(2, "conflicting")]);
			store.insertHook = () => {
				throw duplicateKeyError();
			};
			const result = write(createRows(1, 3));

			const error = await rejection(result);
			assert.equal(error.failure, "conflict");
			assert(error.message.includes(": 2"), error.message);
			assert.equal(store.inserts, 1);
			assert.equal(reportedRanges(persistence.close(), "Not persisted"), "2-3");
		});

		it("treats more than one row for an identity as corruption", async () => {
			const { store, persistence, write } = createHarness();
			store.commit([createRow(1), createRow(1), createRow(2)]);
			store.insertHook = () => {
				throw duplicateKeyError();
			};

			assert.equal((await rejection(write(createRows(1, 2)))).failure, "corrupt");
			assert.equal(reportedRanges(persistence.close(), "Not persisted"), "1");
		});

		it("accepts a write that reported a permanent failure if every row is found", async () => {
			const { store, persistence, write } = createHarness();
			store.insertHook = (values) => {
				store.commit(values);
				throw new NetworkError(400, "Rejected after commit", false, false);
			};

			await write(createRows(1, 2));
			assert.equal(persistence.hasPendingWork(), false);
		});

		it("retries verification of a terminal write until committed rows are confirmed", async () => {
			const { timers, store, persistence, write } = createHarness();
			store.insertHook = (values) => {
				store.commit(values);
				throw new NetworkError(400, "Rejected after commit", false, false);
			};
			store.findHook = () => {
				if (store.finds <= 5) {
					throw retryableError(10);
				}
			};
			const result = write(createRows(1, 2));
			await timers.advance(49);
			assert.equal(result.state, "pending");
			assert.equal(store.finds, 5);
			await timers.advance(1);

			await result;
			assert.equal(store.finds, 6);
			assert.equal(store.inserts, 1);
			assert.equal(persistence.close(), undefined);
		});

		it("reports only missing rows without replaying a terminal write after a read retry", async () => {
			const { timers, store, persistence, write } = createHarness();
			const failure = new NetworkError(400, "Rejected after partial commit", false, false);
			store.insertHook = (values) => {
				store.commit(values.slice(0, 1));
				throw failure;
			};
			store.findHook = () => {
				if (store.finds === 1) {
					throw retryableError();
				}
			};
			const result = write(createRows(1, 3));
			await timers.advance(1000);

			assert.equal((await rejection(result)).cause, failure);
			assert.equal(store.inserts, 1);
			assert.equal(store.finds, 2);
			const report = persistence.close();
			assert.equal(reportedRanges(report, "Not persisted"), "2-3");
			assert.equal(reportedRanges(report, "Outcome unknown"), "none");
		});

		it("shares the generic failure budget and retains the terminal write error", async () => {
			const { timers, store, persistence, write } = createHarness();
			const failure = new NetworkError(400, "Rejected", false, false);
			store.insertHook = () => {
				throw store.inserts === 1 ? new Error("First insert failed") : failure;
			};
			store.findHook = () => {
				if (store.inserts === 2) {
					throw new Error("Verification failed");
				}
			};
			const result = write(createRows(1, 2));
			await timers.advance(60_000);

			const error = await rejection(result);
			assert.equal(error.failure, "permanent");
			assert.equal(error.cause, failure);
			assert.equal(store.inserts, 2);
			assert.equal(store.finds, 4, "one successful read and three failed reads");
			assert.deepEqual(timers.scheduledDelays, [1000, 2000, 4000]);
			assert.equal(reportedRanges(persistence.close(), "Outcome unknown"), "1-2");
		});

		it("reports rows as outcome unknown when they cannot be read back", async () => {
			const { store, persistence, write } = createHarness();
			store.insertHook = () => {
				throw new NetworkError(400, "Rejected", false, false);
			};
			store.findHook = () => {
				throw new NetworkError(400, "Read rejected", false, false);
			};

			assert.equal((await rejection(write(createRows(1, 2)))).failure, "permanent");
			const report = persistence.close();
			assert.equal(reportedRanges(report, "Not persisted"), "none");
			assert.equal(reportedRanges(report, "Outcome unknown"), "1-2");
		});
	});

	describe("halting", () => {
		it("rejects queued and later batches without store requests after a terminal failure", async () => {
			const { store, persistence, write } = createHarness();
			store.insertHook = () => {
				throw new NetworkError(400, "Rejected", false, false);
			};
			const first = write(createRows(1, 2));
			const queued = write(createRows(3, 4));

			assert.equal((await rejection(first)).failure, "permanent");
			assert.equal((await rejection(queued)).failure, "halted");
			assert.equal((await rejection(write(createRows(5, 5)))).failure, "halted");
			assert.equal(store.inserts, 1);
			assert.equal(persistence.hasPendingWork(), true);

			await persistence.drain();
			assert.equal(reportedRanges(persistence.close(), "Not persisted"), "1-5");
		});
	});

	describe("drain", () => {
		it("resolves at once without a timer when every accepted op is confirmed", async () => {
			const { timers, persistence, write } = createHarness();
			await write(createRows(1, 2));
			await persistence.drain();
			assert.equal(timers.scheduledDelays.length, 0);
		});

		it("resolves when outstanding writes are confirmed, and clears its timer", async () => {
			const { timers, store, persistence, write } = createHarness();
			let release: () => void = () => {};
			store.insertHook = async (values) =>
				new Promise<void>((resolve) => {
					release = () => {
						store.commit(values);
						resolve();
					};
				});
			const result = write(createRows(1, 2));
			let drained = false;
			const drain = persistence.drain().then(() => {
				drained = true;
			});
			await flush();
			assert.equal(drained, false);

			release();
			await drain;
			await result;
			assert.equal(timers.pendingCount, 0);
		});

		it("resolves when the adapter starts waiting to retry", async () => {
			const { timers, store, persistence, write } = createHarness();
			store.insertHook = () => {
				throw retryableError();
			};
			const result = write(createRows(1, 1));
			await flush();

			await persistence.drain();
			assert.deepEqual(timers.scheduledDelays, [1000]);
			const report = persistence.close();
			assert.equal(reportedRanges(report, "Outcome unknown"), "1");
			assert.equal((await rejection(result)).failure, "closed");
		});

		it("gives up at the limit when accepted ops never reach the adapter", async () => {
			const { timers, persistence, producer } = createHarness();
			await producer.send([createRow(1)], tenantId, documentId);
			let drained = false;
			const drain = persistence.drain().then(() => {
				drained = true;
			});
			await timers.advance(closeDrainLimitMs - 1);
			assert.equal(drained, false);
			await timers.advance(1);

			await drain;
			assert.equal(reportedRanges(persistence.close(), "Not persisted"), "1");
		});
	});

	describe("close", () => {
		it("cancels verification of a terminal write without waiting for the retry delay", async () => {
			const { timers, store, persistence, write } = createHarness();
			const failure = new NetworkError(400, "Rejected", false, false);
			store.insertHook = () => {
				throw failure;
			};
			store.findHook = () => {
				throw retryableError(45_000);
			};
			const result = write(createRows(1, 2));
			await flush();
			assert.equal(timers.pendingCount, 1);

			await persistence.drain();
			const report = persistence.close();
			assert.equal((await rejection(result)).failure, "closed");
			assert.equal(reportedRanges(report, "Outcome unknown"), "1-2");
			assert(report.cause instanceof DeltaPersistenceError);
			assert.equal(report.cause.cause, failure);
			assert.equal(timers.pendingCount, 0);
			await timers.advance(60_000);
			assert.equal(store.inserts, 1);
			assert.equal(store.finds, 1);
		});

		it("cancels a retry wait and makes no store request afterwards", async () => {
			const { timers, store, persistence, write } = createHarness();
			store.insertHook = () => {
				throw retryableError();
			};
			const result = write(createRows(1, 2));
			const queued = write(createRows(3, 3));
			await flush();
			assert.equal(timers.pendingCount, 1);

			const report = persistence.close();
			assert.equal(timers.pendingCount, 0);
			assert.equal((await rejection(result)).failure, "closed");
			assert.equal((await rejection(queued)).failure, "closed");
			assert.equal(reportedRanges(report, "Outcome unknown"), "1-2");
			assert.equal(reportedRanges(report, "Not persisted"), "3");
			assert.equal(persistence.hasPendingWork(), false);

			const calls = store.calls.length;
			await timers.advance(10 * 60_000);
			assert.equal(store.calls.length, calls);
			assert.equal(persistence.close(), undefined);
			assert.equal((await rejection(write(createRows(4, 4)))).failure, "closed");
		});

		it("does not cancel an outstanding request, and only logs how it settles", async () => {
			const { timers, store, persistence, write, logs } = createHarness();
			let release: () => void = () => {};
			store.insertHook = async (values) =>
				new Promise<void>((resolve) => {
					release = () => {
						store.commit(values);
						resolve();
					};
				});
			const result = write(createRows(1, 2));

			const report = persistence.close();
			assert.equal(reportedRanges(report, "Outcome unknown"), "1-2");
			assert.equal((await rejection(result)).failure, "closed");
			assert.equal(persistence.hasPendingWork(), true, "the request is still outstanding");

			release();
			await flush();
			assert.equal(persistence.hasPendingWork(), false);
			const lateLogs = logs.filter((entry) => entry.message.includes("outstanding at close"));
			assert.equal(lateLogs.length, 1);
			assert.equal(lateLogs[0].level, "info");
			await timers.advance(10 * 60_000);
			assert.deepEqual(
				store.calls.map((call) => call.kind),
				["insert"],
			);
		});

		it("limits the number of ranges in its report", async () => {
			const { persistence, producer } = createHarness();
			const gappedRows = Array.from({ length: 25 }, (_, index) => createRow(index * 2 + 1));
			await producer.send(gappedRows, tenantId, documentId);

			const report = persistence.close();
			assert(report.message.includes("1, 3, 5"), report.message);
			assert(report.message.includes("and 5 more ranges"), report.message);
		});
	});

	describe("producer tracking", () => {
		it("records only sequenced ops, and forwards every message", async () => {
			const { persistence, producer, sent } = createHarness();
			const messages = [
				{ type: "Nack", tenantId, documentId, operation: { sequenceNumber: 7 } },
				{
					type: SequencedOperationType,
					tenantId,
					documentId,
					operation: { sequenceNumber: 1 },
				},
			];
			await producer.send(messages, tenantId, documentId);

			assert.deepEqual(sent, [messages]);
			assert.equal(persistence.hasPendingWork(), true);
			assert.equal(reportedRanges(persistence.close(), "Not persisted"), "1");
		});

		it("logs ops sent after close instead of recording them", async () => {
			const { persistence, producer, logs } = createHarness();
			persistence.close();
			await producer.send([createRow(1)], tenantId, documentId);

			assert.equal(persistence.hasPendingWork(), false);
			assert.equal(logs.filter((entry) => entry.level === "warn").length, 1);
		});

		it("returns the tracking producer from event registration", () => {
			const { producer } = createHarness();
			const listener = () => {};
			const tracked: IProducer = producer;
			assert.equal(tracked.on("error", listener), tracked);
			assert.equal(tracked.once("error", listener), tracked);
			assert.equal(tracked.off("error", listener), tracked);
		});
	});
});
