/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";
import sinon from "sinon";
import { TestEngine1, Lumberjack } from "@fluidframework/server-services-telemetry";
import { TestRedisClientConnectionManager } from "@fluidframework/server-test-utils";
import { RedisCollaborationSessionManager } from "../redisSessionManager";
import { ICollaborationSession } from "@fluidframework/server-services-core";

const lumberjackEngine = new TestEngine1();
if (!Lumberjack.isSetupCompleted()) {
	Lumberjack.setup([lumberjackEngine]);
}

describe("RedisCollaborationSessionManager", () => {
	let testRedisClientConnectionManager: TestRedisClientConnectionManager;
	beforeEach(() => {
		testRedisClientConnectionManager = new TestRedisClientConnectionManager();
	});
	afterEach(() => {
		testRedisClientConnectionManager.getRedisClient().flushall();
		testRedisClientConnectionManager.getRedisClient().quit();
	});

	it("Creates and retrieves session", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);

		const session: ICollaborationSession = {
			documentId: "test-doc-id",
			tenantId: "test-tenant-id",
			firstClientJoinTime: Date.now(),
			latestClientJoinTime: Date.now(),
			lastClientLeaveTime: undefined,
			telemetryProperties: {
				hadWriteClient: true,
				totalClientsJoined: 2,
				maxConcurrentClients: 1,
				sessionOpCount: 5,
				sessionSignalCount: 10,
			},
		};

		await sessionManager.addOrUpdateSession(session);
		const retrievedSession = await sessionManager.getSession({
			documentId: session.documentId,
			tenantId: session.tenantId,
		});
		assert.deepStrictEqual(retrievedSession, session);
	});

	it("Creates and overwrites session", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);

		const session: ICollaborationSession = {
			documentId: "test-doc-id",
			tenantId: "test-tenant-id",
			firstClientJoinTime: Date.now(),
			latestClientJoinTime: Date.now(),
			lastClientLeaveTime: undefined,
			telemetryProperties: {
				hadWriteClient: false,
				totalClientsJoined: 2,
				maxConcurrentClients: 1,
				sessionOpCount: 5,
				sessionSignalCount: 10,
			},
		};

		await sessionManager.addOrUpdateSession(session);
		const updatedSession = {
			...session,
			telemetryProperties: {
				hadWriteClient: true,
				totalClientsJoined: 3,
				maxConcurrentClients: 2,
				sessionOpCount: 15,
				sessionSignalCount: 20,
			},
		};
		await sessionManager.addOrUpdateSession(updatedSession);
		const retrievedSession = await sessionManager.getSession({
			documentId: session.documentId,
			tenantId: session.tenantId,
		});
		assert.deepStrictEqual(retrievedSession, updatedSession);
	});

	it("Returns undefined when session does not exist", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);

		const session = await sessionManager.getSession({
			documentId: "test-doc-id",
			tenantId: "test-tenant-id",
		});
		assert.strictEqual(session, undefined);
	});

	it("Gets all sessions", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);
		const session1: ICollaborationSession = {
			documentId: "test-doc-id-1",
			tenantId: "test-tenant-id",
			firstClientJoinTime: Date.now(),
			latestClientJoinTime: Date.now(),
			lastClientLeaveTime: undefined,
			telemetryProperties: {
				hadWriteClient: true,
				totalClientsJoined: 10,
				maxConcurrentClients: 5,
				sessionOpCount: 100,
				sessionSignalCount: 200,
			},
		};
		const session2: ICollaborationSession = {
			documentId: "test-doc-id-2",
			tenantId: "test-tenant-id",
			firstClientJoinTime: Date.now(),
			latestClientJoinTime: Date.now(),
			lastClientLeaveTime: undefined,
			telemetryProperties: {
				hadWriteClient: false,
				totalClientsJoined: 2,
				maxConcurrentClients: 1,
				sessionOpCount: 5,
				sessionSignalCount: 10,
			},
		};
		await sessionManager.addOrUpdateSession(session1);
		await sessionManager.addOrUpdateSession(session2);

		const retrievedSessions = await sessionManager.getAllSessions();
		assert.strictEqual(retrievedSessions.length, 2);
		for (const session of [session1, session2]) {
			const retrievedSession = retrievedSessions.find(
				(s) => s.documentId === session.documentId,
			);
			assert(retrievedSession, `Session for ${session1} not found`);
			assert.deepStrictEqual(retrievedSession, session);
		}
	});

	it("Gets all sessions when there are more sessions than batch size", async () => {
		// Set maxScanBatchSize to 2 to test multiple scan batches
		const sessionScanBatchSize = 10;
		const sessionsToCreate = 20;
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
			undefined,
			{ maxScanBatchSize: sessionScanBatchSize },
		);

		const sessions: ICollaborationSession[] = [];
		const writeSessionPs: Promise<void>[] = [];
		// Create sessions with enough variety to verify that all sessions are retrieved correctly
		for (let i = 0; i < sessionsToCreate; i++) {
			const session: ICollaborationSession = {
				documentId: `test-doc-id-${i}`,
				tenantId: `test-tenant-id-${i % 3}`,
				firstClientJoinTime: Date.now() - 100 * i,
				latestClientJoinTime: Date.now() - 50 * i,
				lastClientLeaveTime: i % 4 === 0 ? Date.now() : undefined,
				telemetryProperties: {
					hadWriteClient: i % 2 === 0,
					totalClientsJoined: 2,
					maxConcurrentClients: 1,
					sessionOpCount: i * 10,
					sessionSignalCount: i * 20,
				},
			};
			sessions.push(session);
			writeSessionPs.push(sessionManager.addOrUpdateSession(session));
		}
		await Promise.all(writeSessionPs);

		const retrievedSessions = await sessionManager.getAllSessions();
		assert.strictEqual(retrievedSessions.length, sessions.length);
		for (const session of sessions) {
			const retrievedSession = retrievedSessions.find(
				(s) => s.documentId === session.documentId,
			);
			assert(retrievedSession, "Session not found");
			assert.deepStrictEqual(retrievedSession, session);
		}
	});

	it("Gets all sessions within limit", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);
		const sessionsToCreate = 5;
		const sessions: ICollaborationSession[] = [];
		const writeSessionPs: Promise<void>[] = [];
		// Create sessions with enough variety to verify that all sessions are retrieved correctly
		for (let i = 0; i < sessionsToCreate; i++) {
			const session: ICollaborationSession = {
				documentId: `test-doc-id-${i}`,
				tenantId: `test-tenant-id`,
				firstClientJoinTime: Date.now() - 100 * i,
				latestClientJoinTime: Date.now() - 50 * i,
				lastClientLeaveTime: i % 4 === 0 ? Date.now() : undefined,
				telemetryProperties: {
					hadWriteClient: i % 2 === 0,
					totalClientsJoined: 2,
					maxConcurrentClients: 1,
					sessionOpCount: i * 10,
					sessionSignalCount: i * 20,
				},
			};
			sessions.push(session);
			writeSessionPs.push(sessionManager.addOrUpdateSession(session));
		}
		await Promise.all(writeSessionPs);

		const limit = 3;
		const retrievedSessions = await sessionManager.getAllSessions(limit);
		assert.strictEqual(retrievedSessions.length, limit);
	});

	it("iterates over all sessions within limit", async () => {
		const sessionManager = new RedisCollaborationSessionManager(
			testRedisClientConnectionManager,
		);
		const sessionsToCreate = 5;
		const sessions: ICollaborationSession[] = [];
		const writeSessionPs: Promise<void>[] = [];
		// Create sessions with enough variety to verify that all sessions are retrieved correctly
		for (let i = 0; i < sessionsToCreate; i++) {
			const session: ICollaborationSession = {
				documentId: `test-doc-id-${i}`,
				tenantId: `test-tenant-id`,
				firstClientJoinTime: Date.now() - 100 * i,
				latestClientJoinTime: Date.now() - 50 * i,
				lastClientLeaveTime: i % 4 === 0 ? Date.now() : undefined,
				telemetryProperties: {
					hadWriteClient: i % 2 === 0,
					totalClientsJoined: 2,
					maxConcurrentClients: 1,
					sessionOpCount: i * 10,
					sessionSignalCount: i * 20,
				},
			};
			sessions.push(session);
			writeSessionPs.push(sessionManager.addOrUpdateSession(session));
		}
		await Promise.all(writeSessionPs);

		const limit = 3;
		const iteratedSessions: ICollaborationSession[] = [];
		await sessionManager.iterateAllSessions(async (session) => {
			iteratedSessions.push(session);
		}, limit);
		assert.strictEqual(iteratedSessions.length, limit);
	});

	describe("paced scans", () => {
		let clock: sinon.SinonFakeTimers;
		let hscan: sinon.SinonStub;
		let manager: RedisCollaborationSessionManager;

		function entry(documentId: string): string[] {
			return [
				`tenant:${documentId}`,
				JSON.stringify({ fjt: 0, ljt: 0, llt: 1, tp: { hwc: true, tlj: 1, mcc: 1 } }),
			];
		}

		beforeEach(() => {
			clock = sinon.useFakeTimers();
			const client = testRedisClientConnectionManager.getRedisClient();
			sinon.stub(testRedisClientConnectionManager, "getRedisClient").returns(client);
			hscan = sinon.stub(client, "hscan");
			manager = new RedisCollaborationSessionManager(
				testRedisClientConnectionManager,
				undefined,
				{ scanBatchDelayMs: 25 },
			);
		});

		afterEach(() => sinon.restore());

		it("waits for page callbacks and the delay before issuing the next scan", async () => {
			hscan.onFirstCall().resolves(["7", [...entry("a"), ...entry("b")]]);
			hscan.onSecondCall().resolves(["0", entry("c")]);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const scan = manager.iterateAllSessions(async (session) => {
				await gate;
				return session.documentId;
			});
			await clock.tickAsync(100);
			assert.equal(hscan.callCount, 1);
			release();
			await clock.tickAsync(24);
			assert.equal(hscan.callCount, 1);
			await clock.tickAsync(1);
			assert.deepEqual(await scan, ["a", "b", "c"]);
			assert.deepEqual(hscan.args, [
				["collaboration-session", "0", "COUNT", 800],
				["collaboration-session", "7", "COUNT", 800],
			]);
		});

		it("continues after an empty page with a nonzero cursor", async () => {
			hscan.onFirstCall().resolves(["9", []]);
			hscan.onSecondCall().resolves(["0", entry("a")]);
			const scan = manager.getAllSessions();
			await clock.tickAsync(25);
			assert.deepEqual(
				(await scan).map((session) => session.documentId),
				["a"],
			);
		});

		it("stops at the processing limit without issuing another scan", async () => {
			hscan.resolves(["9", [...entry("a"), ...entry("b")]]);
			const sessions = await manager.getAllSessions(1);
			assert.equal(sessions.length, 1);
			assert.equal(sessions[0].documentId, "a");
			assert.equal(hscan.callCount, 1);
			assert.equal(clock.countTimers(), 0);
		});

		it("propagates scan and callback failures without reading another page", async () => {
			hscan.rejects(new Error("Redis unavailable"));
			await assert.rejects(manager.getAllSessions(), /Redis unavailable/);
			hscan.resetHistory();
			hscan.resolves(["9", entry("a")]);
			await assert.rejects(
				manager.iterateAllSessions(async () => {
					throw new Error("Callback failed");
				}),
				/Callback failed/,
			);
			assert.equal(hscan.callCount, 1);
		});

		it("rejects malformed scan pages", async () => {
			hscan.resolves(["9", ["tenant:a"]]);
			await assert.rejects(manager.getAllSessions(), /Invalid scan result/);
			assert.equal(hscan.callCount, 1);
		});

		it("rejects negative and non-finite pacing delays", () => {
			for (const scanBatchDelayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
				assert.throws(
					() =>
						new RedisCollaborationSessionManager(
							testRedisClientConnectionManager,
							undefined,
							{ scanBatchDelayMs },
						),
					RangeError,
				);
			}
		});
	});
});
