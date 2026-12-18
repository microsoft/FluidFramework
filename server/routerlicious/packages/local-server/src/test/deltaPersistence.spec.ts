/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import {
	type IClient,
	type IConnected,
	type IDocumentMessage,
	type ISequencedDocumentMessage,
	type ITokenClaims,
	MessageType,
	ScopeType,
} from "@fluidframework/protocol-definitions";
import { NetworkError } from "@fluidframework/server-services-client";
import type { IDb, IWebSocket } from "@fluidframework/server-services-core";
import { LocalOrderer } from "@fluidframework/server-memory-orderer";
import { type ITestDbFactory, TestCollection, TestDb } from "@fluidframework/server-test-utils";
import { KJUR as jsrsasign } from "jsrsasign";
import Sinon from "sinon";

import {
	type ILocalDeltaConnectionServer,
	LocalDeltaConnectionServer,
} from "../localDeltaConnectionServer";

/**
 * Store calls after which the fault-injecting collection stops cooperating, to bound runaway retries.
 */
const storeCallCap = 200;

type InsertHook = (values: any[], call: number) => Promise<void> | void;

/**
 * The deltas collection that scriptorium writes to, with injectable faults and call counting.
 */
class FaultInjectingDeltas extends TestCollection {
	public insertCalls = 0;
	public findCalls = 0;
	public outstandingInserts = 0;
	public maxOutstandingInserts = 0;
	public hook: InsertHook | undefined;

	public async insertMany(values: any[], ordered: boolean): Promise<void> {
		this.insertCalls++;
		if (this.insertCalls + this.findCalls > storeCallCap) {
			throw new NetworkError(500, "Store call cap exceeded", false, true);
		}
		const hook = this.hook;
		if (hook === undefined) {
			return super.insertMany(values, ordered);
		}
		this.outstandingInserts++;
		this.maxOutstandingInserts = Math.max(this.maxOutstandingInserts, this.outstandingInserts);
		try {
			await hook(values, this.insertCalls);
		} finally {
			this.outstandingInserts--;
		}
	}

	/**
	 * Inserts rows, bypassing the hook.
	 */
	public async insertRows(values: any[]): Promise<void> {
		return super.insertMany(values, false);
	}

	public async find(query: any, sort: any): Promise<any[]> {
		this.findCalls++;
		if (this.insertCalls + this.findCalls > storeCallCap) {
			throw new NetworkError(500, "Store call cap exceeded", false, true);
		}
		return super.find(query, sort);
	}
}

class FaultInjectingDbFactory implements ITestDbFactory {
	public readonly testDatabase: IDb;
	public readonly deltaRows: any[] = [];
	public readonly deltas = new FaultInjectingDeltas(this.deltaRows);
	private readonly db: IDb;

	constructor() {
		const testDb = new TestDb({ deltas: this.deltaRows });
		this.testDatabase = testDb;
		this.db = {
			close: async () => testDb.close(),
			on: (event, listener) => testDb.on(event, listener),
			collection: <T>(name: string) =>
				name === "deltas" ? (this.deltas as any) : testDb.collection<T>(name),
			dropCollection: async (name: string) => testDb.dropCollection(name),
		};
	}

	public async connect(): Promise<IDb> {
		return this.db;
	}
}

/**
 * Runs macrotask turns (setImmediate, which fake timers leave alone) until the condition holds.
 */
async function waitUntil(condition: () => boolean, description: string): Promise<void> {
	for (let turn = 0; turn < 20000; turn++) {
		if (condition()) {
			return;
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.fail(`Condition not reached: ${description}`);
}

function persistedSequenceNumbers(rows: any[]): number[] {
	return rows.map((row) => row.operation.sequenceNumber as number).sort((a, b) => a - b);
}

function sequenceNumbersIn(message: string, label: string): number[] {
	const match = new RegExp(`${label}: ([^.]*)\\.`).exec(message);
	assert(match !== null, `"${label}" not found in: ${message}`);
	const result: number[] = [];
	if (match[1] === "none") {
		return result;
	}
	for (const range of match[1].split(", ")) {
		const [first, last] = range.split("-").map(Number);
		for (let sequenceNumber = first; sequenceNumber <= (last ?? first); sequenceNumber++) {
			result.push(sequenceNumber);
		}
	}
	return result;
}

describe("LocalDeltaConnectionServer delta persistence", () => {
	const tenantId = "tenant";
	const documentId = "document";
	let dbFactory: FaultInjectingDbFactory;
	let server: ILocalDeltaConnectionServer;
	let loadSpy: Sinon.SinonSpy<Parameters<typeof LocalOrderer.load>, Promise<LocalOrderer>>;
	let clock: Sinon.SinonFakeTimers | undefined;
	let socket: IWebSocket;
	let clientId: string;
	let clientSequenceNumber: number;
	let sequenced: ISequencedDocumentMessage[];

	function connect(): [IWebSocket, Promise<IConnected>] {
		const user = { id: "writer" };
		const client: IClient = {
			details: { capabilities: { interactive: true } },
			mode: "write",
			permission: [],
			scopes: [],
			user,
		};
		const now = Math.round(new Date().getTime() / 1000);
		const claims: ITokenClaims = {
			documentId,
			scopes: [ScopeType.DocRead, ScopeType.DocWrite],
			tenantId,
			user,
			iat: now,
			exp: now + 60 * 60,
			ver: "1.0",
		};
		const token = jsrsasign.jws.JWS.sign(
			null,
			JSON.stringify({ alg: "HS256", typ: "JWT" }),
			claims,
			{ utf8: "key" },
		);
		return server.connectWebSocket(tenantId, documentId, token, client, ["^0.4.0"]);
	}

	function lastSequenceNumber(): number {
		return sequenced.length === 0 ? 0 : sequenced[sequenced.length - 1].sequenceNumber;
	}

	/**
	 * Submits ops in one batch and waits until all of them are sequenced.
	 * @returns The sequence numbers of the submitted ops.
	 */
	async function submitOps(count: number): Promise<number[]> {
		const messages: IDocumentMessage[] = [];
		for (let i = 0; i < count; i++) {
			clientSequenceNumber++;
			messages.push({
				clientSequenceNumber,
				contents: JSON.stringify({ clientSequenceNumber }),
				metadata: undefined,
				referenceSequenceNumber: 0,
				traces: [],
				type: MessageType.Operation,
			});
		}
		const lastClientSequenceNumber = clientSequenceNumber;
		socket.emit("submitOp", clientId, messages);
		const ops = () =>
			sequenced.filter(
				(message) =>
					message.clientId === clientId &&
					message.type === MessageType.Operation &&
					message.clientSequenceNumber > lastClientSequenceNumber - count,
			);
		await waitUntil(() => ops().length === count, `${count} ops sequenced`);
		return ops().map((message) => message.sequenceNumber);
	}

	async function getOrderer(): Promise<LocalOrderer> {
		assert.equal(loadSpy.callCount, 1);
		return loadSpy.returnValues[0];
	}

	async function closeServerWithFailure(): Promise<Error> {
		const error = await server.close().then(
			() => assert.fail("Closing the server should report the ops that were not persisted"),
			(closeError: Error) => closeError,
		);
		return error;
	}

	beforeEach(async () => {
		loadSpy = Sinon.spy(LocalOrderer, "load");
		dbFactory = new FaultInjectingDbFactory();
		server = LocalDeltaConnectionServer.create(dbFactory);
		sequenced = [];
		clientSequenceNumber = 0;
		const [connectedSocket, connectedP] = connect();
		socket = connectedSocket;
		socket.on("op", (id: string, messages: ISequencedDocumentMessage[]) =>
			sequenced.push(...messages),
		);
		clientId = (await connectedP).clientId;
		// Healthy baseline: the join and a first op are persisted before any fault.
		await submitOps(1);
		await waitUntil(
			() => dbFactory.deltaRows.length >= lastSequenceNumber(),
			"baseline ops persisted",
		);
	});

	afterEach(async () => {
		clock?.restore();
		clock = undefined;
		dbFactory.deltas.hook = undefined;
		await server.close().catch(() => {});
		Sinon.restore();
	});

	type LambdaController = NonNullable<LocalOrderer["deliLambda"]>;

	/**
	 * The orderer's lambda controllers whose lambdas have started, by name.
	 */
	function startedLambdas(orderer: LocalOrderer): Map<string, LambdaController> {
		const controllers = new Map<string, LambdaController | undefined>([
			["deli", orderer.deliLambda],
			["scriptorium", orderer.scriptoriumLambda],
			["scribe", orderer.scribeLambda],
			["broadcaster", orderer.broadcasterLambda],
			["moira", orderer.moiraLambda],
		]);
		const started = new Map<string, LambdaController>();
		for (const [name, controller] of controllers) {
			if (controller?.lambda !== undefined) {
				started.set(name, controller);
			}
		}
		for (const name of ["deli", "scriptorium", "scribe", "broadcaster"]) {
			assert(started.has(name), `the ${name} lambda has started`);
		}
		return started;
	}

	/**
	 * Makes a lambda's close throw after closing it, and spies on the other lambdas' closes.
	 */
	function failLambdaClose(
		lambdas: Map<string, LambdaController>,
		failing: string,
		error: Error,
	): Map<string, Sinon.SinonSpy> {
		const closes = new Map<string, Sinon.SinonSpy>();
		for (const [name, controller] of lambdas) {
			const lambda = controller.lambda;
			assert(lambda !== undefined);
			if (name === failing) {
				const close = lambda.close.bind(lambda);
				closes.set(
					name,
					Sinon.stub(lambda, "close").callsFake((closeType) => {
						close(closeType);
						throw error;
					}),
				);
			} else {
				closes.set(name, Sinon.spy(lambda, "close"));
			}
		}
		return closes;
	}

	function assertLambdasClosedOnce(
		lambdas: Map<string, LambdaController>,
		closes: Map<string, Sinon.SinonSpy>,
	): void {
		for (const [name, controller] of lambdas) {
			assert.equal(controller.state, "closed", `the ${name} lambda controller is closed`);
			assert.equal(closes.get(name)?.callCount, 1, `the ${name} lambda is closed once`);
		}
	}

	async function closeOrdererWithFailure(orderer: LocalOrderer): Promise<Error> {
		return orderer.close().then(
			() => assert.fail("Closing the orderer should fail"),
			(closeError: Error) => closeError,
		);
	}

	function useFakeTimers(): Sinon.SinonFakeTimers {
		// Timers created before this point are native; closing must still clear them.
		clock = Sinon.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout"],
			shouldClearNativeTimers: true,
		});
		return clock;
	}

	it("surfaces ops whose writes exhaust the retry budget, and stops writing", async () => {
		const fakeClock = useFakeTimers();
		const persistedBeforeFault = persistedSequenceNumbers(dbFactory.deltaRows);
		const insertsBeforeFault = dbFactory.deltas.insertCalls;
		dbFactory.deltas.hook = () => {
			throw new Error("Injected deltas insertMany failure");
		};

		const faulted = await submitOps(3);
		await fakeClock.tickAsync(20_000);

		assert.equal(
			dbFactory.deltas.insertCalls - insertsBeforeFault,
			4,
			"generic failures keep the existing budget of 4 attempts",
		);
		assert.deepEqual(persistedSequenceNumbers(dbFactory.deltaRows), persistedBeforeFault);
		assert.equal(await server.hasPendingWork(), true, "unpersisted ops are pending work");

		// The database recovers, but the batch already failed for good: nothing restarts the writes.
		dbFactory.deltas.hook = undefined;
		await fakeClock.tickAsync(60_000);
		assert.equal(dbFactory.deltas.insertCalls - insertsBeforeFault, 4);
		assert.equal(await server.hasPendingWork(), true);

		const error = await closeServerWithFailure();
		const notPersisted = sequenceNumbersIn(error.message, "Not persisted");
		for (const sequenceNumber of faulted) {
			assert(notPersisted.includes(sequenceNumber), error.message);
		}

		const callsAtClose = dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls;
		await fakeClock.tickAsync(10 * 60_000);
		assert.equal(dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls, callsAtClose);
	});

	it("retries retryable network errors until the store recovers, keeping ops in order", async () => {
		const fakeClock = useFakeTimers();
		const outageCalls = 10;
		let failedCalls = 0;
		dbFactory.deltas.hook = async (values) => {
			if (failedCalls < outageCalls) {
				failedCalls++;
				throw new NetworkError(503, "Injected transient deltas failure", true, false);
			}
			return dbFactory.deltas.insertRows(values);
		};

		const faulted = await submitOps(3);
		await waitUntil(() => failedCalls === 1, "first failure");
		assert.equal(await server.hasPendingWork(), true, "ops are pending during the outage");

		// Ops sequenced during the outage are persisted after the earlier ones.
		await fakeClock.tickAsync(5000);
		const duringOutage = await submitOps(2);
		await fakeClock.tickAsync(10 * 60_000);

		assert.equal(failedCalls, outageCalls);
		const persisted = persistedSequenceNumbers(dbFactory.deltaRows);
		assert.deepEqual(
			persisted,
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
			"every sequenced op is persisted once, contiguously",
		);
		for (const sequenceNumber of [...faulted, ...duringOutage]) {
			assert(persisted.includes(sequenceNumber));
		}
		assert.equal(await server.hasPendingWork(), false);
		await server.close();
	});

	it("does not duplicate ops when a write commits and then reports failure", async () => {
		const fakeClock = useFakeTimers();
		let failed = false;
		dbFactory.deltas.hook = async (values) => {
			await dbFactory.deltas.insertRows(values);
			if (!failed) {
				failed = true;
				throw new Error("Injected failure after commit");
			}
		};

		await submitOps(3);
		await fakeClock.tickAsync(20_000);

		assert(failed);
		assert.deepEqual(
			persistedSequenceNumbers(dbFactory.deltaRows),
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
		);
		assert.equal(await server.hasPendingWork(), false);
		await server.close();
	});

	it("writes only the missing ops after a partially committed write", async () => {
		const fakeClock = useFakeTimers();
		let partialWriteSize: number | undefined;
		dbFactory.deltas.hook = async (values) => {
			if (partialWriteSize === undefined && values.length >= 3) {
				partialWriteSize = values.length;
				await dbFactory.deltas.insertRows(values.slice(0, 2));
				throw new Error("Injected failure after a partial commit");
			}
			return dbFactory.deltas.insertRows(values);
		};

		await submitOps(5);
		await fakeClock.tickAsync(20_000);

		assert(partialWriteSize !== undefined && partialWriteSize >= 3);
		assert.deepEqual(
			persistedSequenceNumbers(dbFactory.deltaRows),
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
		);
		assert.equal(await server.hasPendingWork(), false);
		await server.close();
	});

	it("reports a conflicting row instead of treating a duplicate key as success", async () => {
		const fakeClock = useFakeTimers();
		const conflictingSequenceNumber = lastSequenceNumber() + 1;
		const conflictingRow = {
			tenantId,
			documentId,
			type: "op",
			operation: { sequenceNumber: conflictingSequenceNumber, contents: "conflicting" },
		};
		await dbFactory.deltas.insertRows([conflictingRow]);
		dbFactory.deltas.hook = async (values) => {
			if (
				values.some((value) => value.operation.sequenceNumber === conflictingSequenceNumber)
			) {
				throw Object.assign(new Error("E11000 duplicate key error collection: deltas"), {
					code: 11000,
				});
			}
			return dbFactory.deltas.insertRows(values);
		};

		const [submitted] = await submitOps(1);
		assert.equal(submitted, conflictingSequenceNumber);
		await fakeClock.tickAsync(20_000);

		const rowsForSequenceNumber = dbFactory.deltaRows.filter(
			(row) => row.operation.sequenceNumber === conflictingSequenceNumber,
		);
		assert.deepEqual(rowsForSequenceNumber, [conflictingRow]);
		assert.equal(await server.hasPendingWork(), true);
		const error = await closeServerWithFailure();
		assert(
			sequenceNumbersIn(error.message, "Not persisted").includes(conflictingSequenceNumber),
			error.message,
		);
	});

	it("reports a write that is still outstanding when close gives up waiting", async () => {
		const fakeClock = useFakeTimers();
		const orderer = await getOrderer();
		let releaseWrite: (() => void) | undefined;
		dbFactory.deltas.hook = async (values) =>
			new Promise<void>((resolve, reject) => {
				releaseWrite = () => {
					dbFactory.deltas.insertRows(values).then(resolve, reject);
				};
			});

		const [hung] = await submitOps(1);
		await waitUntil(() => releaseWrite !== undefined, "write started");
		assert.equal(await server.hasPendingWork(), true, "an outstanding write is pending work");

		// A caller (such as Tinylicious's dispose) may stop waiting before the drain limit.
		let settled = false;
		const close = closeServerWithFailure().finally(() => {
			settled = true;
		});
		const outerTimeout = Promise.race([
			server.close(),
			new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 100)),
		]);
		await fakeClock.tickAsync(100);
		assert.equal(await outerTimeout, "timeout");
		assert(!settled, "the outer timeout does not cancel the close");

		const callsBeforeDrainLimit = dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls;
		await fakeClock.tickAsync(2000);
		const { message } = await close;
		assert(sequenceNumbersIn(message, "Outcome unknown").includes(hung), message);
		assert(!sequenceNumbersIn(message, "Not persisted").includes(hung), message);
		assert.equal(
			orderer.hasPendingWork(),
			true,
			"the store call is still outstanding after close",
		);

		// The store eventually settles the call; the orderer starts no further store work.
		releaseWrite?.();
		await fakeClock.tickAsync(10 * 60_000);
		await waitUntil(() => !orderer.hasPendingWork(), "the late write settles");
		assert.equal(
			dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls,
			callsBeforeDrainLimit,
		);
	});

	it("waits for an in-flight write and the batch queued behind it when closed before they finish", async () => {
		const fakeClock = useFakeTimers();
		const orderer = await getOrderer();
		const persistedBeforeClose = dbFactory.deltaRows.length;
		const writes: number[][] = [];
		let releaseFirst: (() => void) | undefined;
		dbFactory.deltas.hook = async (values) => {
			writes.push(values.map((value) => value.operation.sequenceNumber as number));
			if (writes.length === 1) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			return dbFactory.deltas.insertRows(values);
		};

		const inFlight = await submitOps(2);
		await waitUntil(() => releaseFirst !== undefined, "first write in flight");
		// Sequenced and broadcast to the client while the first write is outstanding.
		const queued = await submitOps(2);
		assert.equal(writes.length, 1, "the second batch waits behind the first");

		let settled = false;
		const close = orderer.close();
		close.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		// Within the 2 second drain limit, close keeps waiting for the outstanding write.
		await fakeClock.tickAsync(1000);
		assert(!settled, "close waits for accepted ops to be persisted");
		assert.equal(writes.length, 1);

		releaseFirst?.();
		await waitUntil(() => settled, "close settles after the writes");
		await close;

		assert.equal(writes.length, 2, JSON.stringify(writes));
		assert.equal(writes[0][0], inFlight[0], JSON.stringify(writes));
		for (const sequenceNumber of queued) {
			assert(writes[1].includes(sequenceNumber), `${sequenceNumber} in the second write`);
		}
		assert.deepEqual(
			writes.flat(),
			Array.from(
				{ length: lastSequenceNumber() - persistedBeforeClose },
				(_, index) => persistedBeforeClose + index + 1,
			),
			"both batches are written in sequence order",
		);
		assert.deepEqual(
			persistedSequenceNumbers(dbFactory.deltaRows),
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
			"every sequenced op is persisted once",
		);
		assert.equal(dbFactory.deltas.findCalls, 0);
		assert.equal(dbFactory.deltas.maxOutstandingInserts, 1);
		assert.equal(orderer.hasPendingWork(), false);
	});

	it("writes a backlog of more than 1000 ops to an asynchronous store one batch at a time", async () => {
		let releaseFirst: (() => void) | undefined;
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let held = false;
		dbFactory.deltas.hook = async (values) => {
			if (!held) {
				held = true;
				await firstHeld;
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
			return dbFactory.deltas.insertRows(values);
		};

		const opCount = 2500;
		const submitted = submitOps(opCount);
		await waitUntil(() => held, "first write held");
		await submitted;
		releaseFirst?.();
		await waitUntil(
			() => dbFactory.deltaRows.length >= lastSequenceNumber(),
			"backlog persisted",
		);

		assert.equal(dbFactory.deltas.maxOutstandingInserts, 1);
		assert.deepEqual(
			persistedSequenceNumbers(dbFactory.deltaRows),
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
		);
		await waitUntil(() => dbFactory.deltas.outstandingInserts === 0, "writes settled");
		assert.equal(await server.hasPendingWork(), false);
		await server.close();
	}).timeout(10_000);

	it("persists a large backlog to a healthy store without verification reads", async () => {
		await submitOps(3000);
		await waitUntil(
			() => dbFactory.deltaRows.length >= lastSequenceNumber(),
			"backlog persisted",
		);

		assert.deepEqual(
			persistedSequenceNumbers(dbFactory.deltaRows),
			Array.from({ length: lastSequenceNumber() }, (_, index) => index + 1),
		);
		assert.equal(dbFactory.deltas.findCalls, 0);
		assert.equal(await server.hasPendingWork(), false);
		await server.close();
	}).timeout(10_000);

	it("closes the other lambdas and cancels write retries when closing a lambda throws", async () => {
		const fakeClock = useFakeTimers();
		const orderer = await getOrderer();
		const insertsBeforeFault = dbFactory.deltas.insertCalls;
		dbFactory.deltas.hook = () => {
			throw new NetworkError(503, "Injected transient deltas failure", true, false);
		};
		const [unpersisted] = await submitOps(1);
		await waitUntil(
			() => dbFactory.deltas.insertCalls > insertsBeforeFault,
			"first failed write",
		);
		assert.equal(orderer.hasPendingWork(), true, "the write is waiting to be retried");

		const lambdas = startedLambdas(orderer);
		const scriptoriumError = new Error("Injected scriptorium close failure");
		const closes = failLambdaClose(lambdas, "scriptorium", scriptoriumError);

		const error = await closeOrdererWithFailure(orderer);
		const { errors } = error as Error & { errors?: unknown[] };
		assert(errors !== undefined, error.message);
		assert.equal(errors.length, 2, error.message);
		assert.strictEqual(errors[0], scriptoriumError);
		assert(errors[1] instanceof Error);
		// The failed write may have committed, so its outcome is unknown rather than not persisted.
		assert(
			sequenceNumbersIn(errors[1].message, "Outcome unknown").includes(unpersisted),
			errors[1].message,
		);
		assertLambdasClosedOnce(lambdas, closes);

		const callsAtClose = dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls;
		await fakeClock.tickAsync(10 * 60_000);
		assert.equal(
			dbFactory.deltas.insertCalls + dbFactory.deltas.findCalls,
			callsAtClose,
			"the write is not retried after close",
		);
		assert.equal(orderer.hasPendingWork(), false);

		assert.strictEqual(await closeOrdererWithFailure(orderer), error);
		assertLambdasClosedOnce(lambdas, closes);
	});

	it("closes deli once, and the other lambdas, when closing deli throws", async () => {
		const orderer = await getOrderer();
		assert.equal(orderer.hasPendingWork(), false);
		const lambdas = startedLambdas(orderer);
		const deliError = new Error("Injected deli close failure");
		const closes = failLambdaClose(lambdas, "deli", deliError);

		assert.strictEqual(
			await closeOrdererWithFailure(orderer),
			deliError,
			"a single failure is surfaced as is",
		);
		assertLambdasClosedOnce(lambdas, closes);

		assert.strictEqual(await closeOrdererWithFailure(orderer), deliError);
		assertLambdasClosedOnce(lambdas, closes);
	});
});
