/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IClient } from "@fluidframework/driver-definitions";
import {
	DriverErrorTypes,
	type IAnyDriverError,
} from "@fluidframework/driver-definitions/internal";
import { createOdspNetworkError } from "@fluidframework/odsp-doclib-utils/internal";
import {
	type IOdspResolvedUrl,
	OdspErrorTypes,
} from "@fluidframework/odsp-driver-definitions/internal";
import type { TelemetryLoggerExt } from "@fluidframework/telemetry-utils/internal";
import { MockLogger, isFluidError } from "@fluidframework/telemetry-utils/internal";
import type { ITelemetryLoggerExt } from "@fluidframework/telemetry-utils/legacy";
import { type SinonStub, spy, stub } from "sinon";
import type { Socket } from "socket.io-client";
import { v4 as uuid } from "uuid";

import { EpochTracker } from "../../epochTracker.js";
import { mockify } from "../../mockify.js";
import type { LocalPersistentCache } from "../../odspCache.js";
import { OdspDocumentDeltaConnection } from "../../odspDocumentDeltaConnection.js";
import { OdspDocumentServiceFactory } from "../../odspDocumentServiceFactory.js";
import { getHashedDocumentId } from "../../odspPublicUtils.js";
import { pkgVersion } from "../../packageVersion.js";
import { SocketIOClientStatic } from "../../socketModule.js";

import { ClientSocketMock } from "./socketMock.js";

describe("OdspDocumentDeltaConnection tests", () => {
	let tenantId = "tenantId";
	let documentId = "documentId";
	const token = "token";
	const client: IClient = {
		mode: "write",
		scopes: ["doc:read", "doc:write"],
		details: { capabilities: { interactive: true } },
		permission: [],
		user: { id: "userId" },
	};
	const webSocketUrl = "https://webSocketUrl";
	let logger: TelemetryLoggerExt & ITelemetryLoggerExt;
	let mockLogger: MockLogger;
	const socketReferenceKeyPrefix = "prefix";
	const siteUrl = "https://microsoft.sharepoint-df.com/siteUrl";
	const driveId = "driveId";
	const itemId = "itemId";
	let epochTracker: EpochTracker;
	const localCache = undefined as unknown as LocalPersistentCache;
	let hashedDocumentId: string;
	const resolvedUrl = {
		siteUrl,
		driveId,
		itemId,
		odspResolvedUrl: true,
	} as unknown as IOdspResolvedUrl;
	let socket: ClientSocketMock | undefined;

	before(async () => {
		hashedDocumentId = await getHashedDocumentId(driveId, itemId);
	});

	beforeEach(async () => {
		mockLogger = new MockLogger();
		logger = mockLogger.toTelemetryLogger();
		documentId = uuid();
		tenantId = uuid();
		// use null logger here as we expect errors
		epochTracker = new EpochTracker(
			localCache,
			{
				docId: hashedDocumentId,
				resolvedUrl,
			},
			logger,
		);
	});

	const checkListenerCount = (_socket: ClientSocketMock): void => {
		assert(
			_socket.listenerCount("connect_error") === 0,
			"no connect_error listener should exiist",
		);
		assert(
			_socket.listenerCount("connect_document_error") === 0,
			"no connect_document_error listener should exiist",
		);
		assert(
			_socket.listenerCount("connect_timeout") === 0,
			"no connect_timeout listener should exiist",
		);
		assert(
			_socket.listenerCount("connect_document_success") === 0,
			"no connect_document_success listener should exiist",
		);
		assert(
			_socket.listenerCount("server_disconnect") === 0,
			"no server_disconnect listener should exiist",
		);
		assert(
			_socket.listenerCount("get_ops_response") === 0,
			"no get_ops_response listener should exiist",
		);
		assert(
			_socket.listenerCount("flush_ops_response") === 0,
			"no flush_ops_response listener should exiist",
		);
		assert(_socket.listenerCount("error") === 0, "no error listener should exiist");
		assert(_socket.listenerCount("disconnect") === 0, "no disconnect listener should exiist");
	};

	afterEach(async () => {
		socket?.close();
		await epochTracker.removeEntries().catch(() => {});
	});

	async function mockSocket<T>(_response: Socket, callback: () => Promise<T>): Promise<T> {
		const getSocketCreationStub = stub(SocketIOClientStatic, mockify.key);
		getSocketCreationStub.returns(_response);
		try {
			return await callback();
		} finally {
			getSocketCreationStub.restore();
		}
	}

	describe("flush settlement", () => {
		const connections: OdspDocumentDeltaConnection[] = [];
		let now: number;
		let performanceStub: SinonStub;

		function flushEvents(
			eventName: "FlushCancelledOnDisconnect" | "FlushResult",
		): MockLogger["events"] {
			return mockLogger.events.filter(
				(event) => event.eventName === `DeltaConnection:${eventName}`,
			);
		}

		function checkCancellation(reason: IAnyDriverError, duration: number): void {
			const events = flushEvents("FlushCancelledOnDisconnect");
			assert.equal(events.length, 1, "only the pending disconnected flush should be reported");
			assert.equal(events[0].category, "generic");
			assert.equal(events[0].duration, duration);
			assert.equal(events[0].driverVersion, pkgVersion);
			assert.equal(events[0].errorType, reason.errorType);
			assert.equal(events[0].canRetry, reason.canRetry);
		}

		function checkResult(duration: number, code = 200): void {
			const events = flushEvents("FlushResult");
			assert.equal(events.length, 1, "only the matching response should be reported");
			assert.equal(events[0].duration, duration);
			assert.equal(events[0].driverVersion, pkgVersion);
			assert.equal(events[0].code, code);
		}

		async function createConnection(): Promise<OdspDocumentDeltaConnection> {
			setConnectResponse();
			const connection = await mockSocket(socket as unknown as Socket, async () =>
				OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					socketReferenceKeyPrefix,
				),
			);
			connections.push(connection);
			return connection;
		}

		function startFlush(connection: OdspDocumentDeltaConnection): {
			promise: ReturnType<OdspDocumentDeltaConnection["flush"]>;
			nonce: string;
		} {
			assert(socket !== undefined);
			const emitSpy = spy(socket, "emit");
			try {
				const promise = connection.flush();
				const requests = emitSpy.getCalls().filter((call) => call.args[0] === "flush_ops");
				assert.equal(requests.length, 1, "flush should emit exactly one request");
				assert.equal(requests[0].args[1], connection.clientId);
				const { nonce } = requests[0].args[2] as { nonce: string };
				assert.equal(typeof nonce, "string");
				return { promise, nonce };
			} finally {
				emitSpy.restore();
			}
		}

		async function promptly<T>(promise: Promise<T>): Promise<T> {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					promise,
					new Promise<never>((resolve, reject) => {
						timeout = setTimeout(
							() => reject(new Error("flush did not settle promptly")),
							500,
						);
					}),
				]);
			} finally {
				clearTimeout(timeout);
			}
		}

		function setConnectResponse(): void {
			assert(socket !== undefined);
			socket.setMockSocketConnectResponseForReuse({
				connect_document: {
					eventToEmit: "connect_document_success",
					connectMessage: {
						clientId: uuid(),
						existing: true,
						initialClients: [],
						initialMessages: [],
						initialSignals: [],
						maxMessageSize: 1000,
						mode: client.mode,
						version: "^0.4.0",
						serviceConfiguration: { maxMessageSize: 1000, blockSize: 1000 },
						claims: {
							documentId,
							scopes: client.scopes,
							tenantId,
							ver: "1.0.0",
							iat: 10,
							exp: 10,
							user: client.user,
						},
						supportedVersions: ["^0.4.0"],
						supportedFeatures: { api_flush_ops: true },
						epoch: "testEpoch",
					},
				},
			});
		}

		beforeEach(() => {
			socket = new ClientSocketMock();
			now = 0;
			performanceStub = stub(globalThis.performance, "now").callsFake(() => now);
		});

		afterEach(() => {
			try {
				for (const connection of connections.splice(0)) {
					connection.dispose();
				}
				socket?.sendServerDisconnectEvent({ message: "Test cleanup", code: 400 });
				assert(socket !== undefined);
				checkListenerCount(socket);
			} finally {
				performanceStub.restore();
			}
		});

		for (const disconnect of [
			"dispose",
			"dispose without error",
			"server",
			"server-client",
			"socket",
			"error",
		] as const) {
			it(`rejects a pending flush on ${disconnect} disconnect`, async () => {
				const connection = await createConnection();
				assert(socket !== undefined);
				const { promise, nonce } = startFlush(connection);
				const cause =
					disconnect === "dispose"
						? createOdspNetworkError("Not authorized during flush", 401)
						: undefined;
				let disconnectReason: IAnyDriverError | undefined;
				let disconnectCount = 0;
				connection.on("disconnect", (reason: IAnyDriverError) => {
					disconnectReason = reason;
					disconnectCount++;
				});
				const rejected = assert.rejects(
					promise,
					(error: unknown) => error === disconnectReason,
				);
				now = 25;
				switch (disconnect) {
					case "dispose":
					case "dispose without error": {
						connection.dispose(cause);
						break;
					}
					case "server": {
						socket.sendServerDisconnectEvent({ message: "Server disconnect", code: 400 });
						break;
					}
					case "server-client": {
						socket.sendServerDisconnectEvent(
							{ message: "Server disconnect", code: 400 },
							connection.clientId,
						);
						break;
					}
					case "socket": {
						socket.sendDisconnectEvent();
						break;
					}
					case "error": {
						socket.sendErrorEvent();
						break;
					}
					default: {
						assert.fail("Unexpected disconnect type");
					}
				}
				assert(
					disconnectReason !== undefined,
					"connection should report its disconnect reason",
				);
				assert(connection.disposed);
				assert.equal(socket.listenerCount("flush_ops_response"), 0);
				await promptly(rejected);
				assert(isFluidError(disconnectReason));
				assert.equal(
					disconnectReason.getTelemetryProperties().isCleanDeltaConnectionDisposal,
					disconnect === "dispose without error" ? true : undefined,
				);
				if (cause !== undefined) {
					assert.equal(disconnectReason, cause);
					assert.equal(disconnectReason.errorType, DriverErrorTypes.authorizationError);
					assert.equal(disconnectReason.canRetry, false);
				} else if (disconnect === "dispose without error") {
					assert.equal(disconnectReason.errorType, DriverErrorTypes.genericNetworkError);
					assert.equal(disconnectReason.canRetry, true);
				}
				/* eslint-disable @typescript-eslint/dot-notation -- Check that disconnect released the private flush state. */
				assert.equal(connection["flushDeferred"], undefined);
				assert.equal(connection["flushOpNonce"], undefined);
				assert.equal(connection["flushStartTime"], undefined);
				/* eslint-enable @typescript-eslint/dot-notation */
				connection.dispose();
				assert.equal(disconnectCount, 1);
				socket.emit("flush_ops_response", {
					nonce,
					code: 200,
					lastPersistedSequenceNumber: 123,
				});
				checkCancellation(disconnectReason, 25);
				assert.equal(flushEvents("FlushResult").length, 0);
			});
		}

		it("does not mark disposal with a plain error as a clean close", async () => {
			const connection = await createConnection();
			const { promise } = startFlush(connection);
			const error = new Error("Client closing delta connection");
			const rejected = assert.rejects(promise, (cause: unknown) => {
				assert(isFluidError(cause));
				assert.equal(cause.message, error.message);
				assert.equal(cause.errorType, DriverErrorTypes.genericNetworkError);
				const { canRetry, isCleanDeltaConnectionDisposal } = cause.getTelemetryProperties();
				assert.equal(canRetry, false);
				assert.equal(isCleanDeltaConnectionDisposal, undefined);
				return true;
			});
			connection.dispose(error);
			await promptly(rejected);
		});

		it("preserves a successful flush result after repeated disposal and late responses", async () => {
			const connection = await createConnection();
			assert(socket !== undefined);
			const { promise, nonce } = startFlush(connection);
			const response = { nonce, code: 200, lastPersistedSequenceNumber: 123 };
			now = 40;
			socket.emit("flush_ops_response", response);
			assert.deepEqual(await promptly(promise), response);
			connection.dispose();
			connection.dispose();
			socket.emit("flush_ops_response", { ...response, lastPersistedSequenceNumber: 456 });
			assert.deepEqual(await promise, response);
			checkResult(40);
			assert.equal(flushEvents("FlushCancelledOnDisconnect").length, 0);
		});

		it("does not report cancellation without a pending flush", async () => {
			const connection = await createConnection();
			connection.dispose();
			connection.dispose();
			assert.equal(flushEvents("FlushCancelledOnDisconnect").length, 0);
			assert.equal(flushEvents("FlushResult").length, 0);
		});

		for (const completion of ["disconnect", 200, 204, 409, 429, 500] as const) {
			it(`uses the replacement flush timestamp on ${completion}`, async () => {
				const connection = await createConnection();
				assert(socket !== undefined);
				const first = startFlush(connection);
				const replaced = assert.rejects(first.promise);
				now = 100;
				const second = startFlush(connection);
				const outcome = Promise.allSettled([second.promise]);
				await promptly(replaced);
				assert.equal(flushEvents("FlushCancelledOnDisconnect").length, 0);
				now = 110;
				socket.emit("flush_ops_response", {
					nonce: first.nonce,
					code: 200,
					lastPersistedSequenceNumber: 456,
				});
				assert.equal(flushEvents("FlushResult").length, 0);
				now = 125;
				if (completion === "disconnect") {
					let disconnectReason: IAnyDriverError | undefined;
					connection.on("disconnect", (reason: IAnyDriverError) => {
						disconnectReason = reason;
					});
					connection.dispose();
					assert(disconnectReason !== undefined);
					assert.deepEqual(await promptly(outcome), [
						{ status: "rejected", reason: disconnectReason },
					]);
					checkCancellation(disconnectReason, 25);
				} else {
					const response = { nonce: second.nonce, code: completion };
					socket.emit("flush_ops_response", response);
					assert.deepEqual(await promptly(outcome), [
						{ status: "fulfilled", value: response },
					]);
					checkResult(25, completion);
					connection.dispose();
					assert.equal(flushEvents("FlushCancelledOnDisconnect").length, 0);
				}
			});
		}

		for (const disconnect of ["dispose", "server-client"] as const) {
			it(`rejects only the targeted connection's flush on shared-socket ${disconnect}`, async () => {
				const connection = await createConnection();
				const sibling = await createConnection();
				assert(socket !== undefined);
				assert.notEqual(connection.clientId, sibling.clientId);
				let disconnectReason: IAnyDriverError | undefined;
				connection.on("disconnect", (reason: IAnyDriverError) => {
					disconnectReason = reason;
				});
				const first = startFlush(connection);
				const firstResult = Promise.allSettled([first.promise]);
				now = 10;
				const second = startFlush(sibling);
				let siblingSettled = false;
				const siblingResult = Promise.allSettled([second.promise]).then((result) => {
					siblingSettled = true;
					return result;
				});
				now = 25;
				if (disconnect === "dispose") {
					connection.dispose();
				} else {
					socket.sendServerDisconnectEvent(
						{ message: "Server disconnect", code: 400 },
						connection.clientId,
					);
				}
				assert(connection.disposed, "the selected action should disconnect the target");
				assert(disconnectReason !== undefined);
				connection.dispose();
				socket.emit("flush_ops_response", {
					nonce: first.nonce,
					code: 200,
					lastPersistedSequenceNumber: 456,
				});
				assert.deepEqual(await promptly(firstResult), [
					{ status: "rejected", reason: disconnectReason },
				]);
				assert(socket.connected, "disconnecting one client should preserve the shared socket");
				assert(!sibling.disposed);
				assert(!siblingSettled, "a stale response should not settle the sibling's flush");
				assert.equal(socket.listenerCount("flush_ops_response"), 1);
				checkCancellation(disconnectReason, 25);
				assert.equal(flushEvents("FlushResult").length, 0);
				const response = { nonce: second.nonce, code: 200, lastPersistedSequenceNumber: 123 };
				now = 40;
				socket.emit("flush_ops_response", response);
				assert.deepEqual(await promptly(siblingResult), [
					{ status: "fulfilled", value: response },
				]);
				sibling.dispose();
				checkCancellation(disconnectReason, 25);
				checkResult(30);
			});
		}
	});

	it("Connect document success on connection", async () => {
		socket = new ClientSocketMock();
		const connection = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		assert.strictEqual(connection.documentId, documentId, "document id should match");
		assert(!connection.disposed, "connection should not be disposed");
		assert(connection.existing, "doucment should already exist");
		assert.strictEqual(connection.mode, "write", "connection should be write");

		let disconnectedEvent = false;
		connection.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent = true;
		});

		connection.dispose();
		assert(connection.disposed, "connection should be disposed now");
		assert(disconnectedEvent, "disconnect Event should happed");
		assert(socket.connected, "socket should still be connected");
	});

	it("reuses a socket within one header-bearing factory and isolates different factories", async () => {
		const firstHeaders = { "X-Agent-Id": "agent-one" };
		const secondHeaders = { "X-Agent-Id": "agent-two" };
		const firstFactory = new OdspDocumentServiceFactory(
			async () => "token",
			undefined,
			undefined,
			{
				hostProvidedRequestHeaders: firstHeaders,
			},
		);
		const secondFactory = new OdspDocumentServiceFactory(
			async () => "token",
			undefined,
			undefined,
			{ hostProvidedRequestHeaders: secondHeaders },
		);
		const prefixOf = (factory: OdspDocumentServiceFactory): string | undefined =>
			(factory as unknown as { socketReferenceKeyPrefix?: string }).socketReferenceKeyPrefix;
		const sockets = [new ClientSocketMock(), new ClientSocketMock()];
		const socketCreationStub = stub(SocketIOClientStatic, mockify.key);
		socketCreationStub.onFirstCall().returns(sockets[0] as unknown as Socket);
		socketCreationStub.onSecondCall().returns(sockets[1] as unknown as Socket);
		const connections: OdspDocumentDeltaConnection[] = [];

		try {
			connections.push(
				await OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					prefixOf(firstFactory),
					undefined,
					firstHeaders,
				),
			);
			connections.push(
				await OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					prefixOf(firstFactory),
					undefined,
					firstHeaders,
				),
			);
			connections.push(
				await OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					prefixOf(secondFactory),
					undefined,
					secondHeaders,
				),
			);

			assert.strictEqual(socketCreationStub.callCount, 2);
			assert.deepStrictEqual(socketCreationStub.firstCall.args[1]?.extraHeaders, firstHeaders);
			assert.deepStrictEqual(
				socketCreationStub.secondCall.args[1]?.extraHeaders,
				secondHeaders,
			);
		} finally {
			for (const connection of connections) {
				connection.dispose();
			}
			socketCreationStub.restore();
			for (const createdSocket of sockets) {
				createdSocket.close();
			}
		}
	});

	it("Connect document error on connection", async () => {
		const errorToThrow = createOdspNetworkError("TestSocketError", 401);
		socket = new ClientSocketMock({
			connect_document: { eventToEmit: "connect_document_error", errorToThrow },
		});
		let errorhappened = false;
		let connection: OdspDocumentDeltaConnection | undefined;
		try {
			connection = await mockSocket(socket as unknown as Socket, async () =>
				OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					socketReferenceKeyPrefix,
				),
			);
		} catch (error) {
			errorhappened = true;
			assert(isFluidError(error), "should be a Fluid error");
			assert(error.message.includes("TestSocketError"), "error message should match");
			assert(
				error.errorType === OdspErrorTypes.genericNetworkError,
				"errortype should be correct",
			);
		}
		assert(connection === undefined, "connection should not happen");
		assert(errorhappened, "error should occur");
	});

	it("Connect error on connection", async () => {
		const errorToThrow = createOdspNetworkError("TestSocketError", 401);
		socket = new ClientSocketMock({
			connect_document: { eventToEmit: "connect_error", errorToThrow },
		});
		let errorhappened = false;
		try {
			await mockSocket(socket as unknown as Socket, async () =>
				OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					socketReferenceKeyPrefix,
				),
			);
		} catch (error) {
			errorhappened = true;
			assert(isFluidError(error), "should be a Fluid error");
			assert(error.message.includes("TestSocketError"), "error message should match");
			assert(
				error.errorType === OdspErrorTypes.genericNetworkError,
				"errortype should be correct",
			);
		}
		assert(errorhappened, "error should occur");
	});

	it("Connect timeout on connection", async () => {
		socket = new ClientSocketMock({
			connect_document: { eventToEmit: "connect_timeout" },
		});
		let errorhappened = false;
		try {
			await mockSocket(socket as unknown as Socket, async () =>
				OdspDocumentDeltaConnection.create(
					tenantId,
					documentId,
					token,
					client,
					webSocketUrl,
					logger,
					60000,
					epochTracker,
					socketReferenceKeyPrefix,
				),
			);
		} catch (error) {
			errorhappened = true;
			assert(isFluidError(error), "should be a Fluid error");
			assert(error.message.includes("connect_timeout"), "error message should match");
			assert(
				error.errorType === OdspErrorTypes.genericNetworkError,
				"errortype should be correct",
			);
		}
		assert(errorhappened, "error should occur");
	});

	it("Connection object should handle server_disconnect event with clientId", async () => {
		socket = new ClientSocketMock();
		const connection = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		const errorToThrow = { message: "OdspSocketError", code: 400 };
		let errorReceived: IAnyDriverError | undefined;
		connection.on("disconnect", (reason: IAnyDriverError) => {
			errorReceived = reason;
		});
		socket.sendServerDisconnectEvent(errorToThrow, connection.clientId);

		assert(errorReceived !== undefined, "disconnect event should happen");
		assert(
			errorReceived.message.includes("server_disconnect"),
			"should container server disconnect event",
		);
		assert(errorReceived.errorType, OdspErrorTypes.genericNetworkError);
		assert(socket?.connected, "socket should still be connected");
		assert(
			socket.listenerCount("server_disconnect") === 1,
			"server_disconnect listener should still exiist",
		);
	});

	it("Connection object should handle server_disconnect event without clientId", async () => {
		socket = new ClientSocketMock();
		const connection = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		let errorReceived: IAnyDriverError | undefined;
		const errorToThrow = { message: "OdspSocketError", code: 400 };
		connection.on("disconnect", (reason: IAnyDriverError) => {
			errorReceived = reason;
		});
		socket.sendServerDisconnectEvent(errorToThrow);

		assert(errorReceived !== undefined, "disconnect event should happen");
		assert(
			errorReceived.message.includes("server_disconnect"),
			"should container server disconnect event",
		);
		assert(errorReceived.errorType, OdspErrorTypes.genericNetworkError);
		assert(socket !== undefined && !socket.connected, "socket should be disconnected");
		checkListenerCount(socket);
	});

	it("Connection object should handle disconnect event", async () => {
		socket = new ClientSocketMock();
		const connection = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		let errorReceived: IAnyDriverError | undefined;
		const errorToThrow = createOdspNetworkError("TestSocketError", 400);
		const details = { context: { code: 400, type: "badError" } };
		connection.on("disconnect", (reason: IAnyDriverError) => {
			errorReceived = reason;
		});
		socket.sendDisconnectEvent(errorToThrow, details);

		assert(errorReceived !== undefined, "disconnect event should happen");
		assert(
			errorReceived.message.includes("socket.io (disconnect): TestSocketError"),
			"should container disconnect event",
		);
		assert(errorReceived.errorType, OdspErrorTypes.genericNetworkError);
		// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
		assert((errorReceived as any).socketErrorType === details.context.type);
		// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
		assert((errorReceived as any).socketCode === details.context.code);
		assert(socket !== undefined && !socket.connected, "socket should be closed");
		checkListenerCount(socket);
	});

	it("Connection object should handle error event", async () => {
		socket = new ClientSocketMock();
		const connection = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);

		let errorReceived: IAnyDriverError | undefined;
		const errorToThrow = createOdspNetworkError("TestSocketError", 400);
		connection.on("disconnect", (reason: IAnyDriverError) => {
			errorReceived = reason;
		});
		socket.sendErrorEvent(errorToThrow);
		assert(errorReceived !== undefined, "disconnect event should happen");
		assert(
			errorReceived.message.includes("socket.io (error): TestSocketError"),
			"should container disconnect event",
		);
		assert(errorReceived.errorType, OdspErrorTypes.genericNetworkError);
		assert(socket !== undefined && !socket.connected, "socket should be closed");
		checkListenerCount(socket);
	});

	it("Multiple connection objects should handle server_disconnect event without clientId", async () => {
		socket = new ClientSocketMock();
		const connection1 = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);

		const connection2 = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		let disconnectedEvent1 = false;
		let disconnectedEvent2 = false;
		const errorToThrow = { message: "OdspSocketError", code: 400 };
		connection1.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent1 = true;
		});
		connection2.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent2 = true;
		});
		socket.sendServerDisconnectEvent(errorToThrow);

		assert(disconnectedEvent1, "disconnect event should happen on first object");
		assert(disconnectedEvent2, "disconnect event should happen on second object");

		assert(socket !== undefined && !socket.connected, "socket should be disconnected");
		checkListenerCount(socket);
	});

	it("Multiple connection objects should handle server_disconnect event with particular clientId", async () => {
		socket = new ClientSocketMock();
		const connection1 = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);

		const connection2 = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);
		let disconnectedEvent1 = false;
		let disconnectedEvent2 = false;
		const errorToThrow = { message: "OdspSocketError", code: 400 };
		connection1.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent1 = true;
		});
		connection2.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent2 = true;
		});
		socket.sendServerDisconnectEvent(errorToThrow, connection1.clientId);

		assert(disconnectedEvent1, "disconnect event should happen on first object");
		assert(!disconnectedEvent2, "disconnect event should not happen on second object");

		assert(socket.connected, "socket should be connected");
		assert(
			socket.listenerCount("server_disconnect") === 1,
			"server_disconnect listener should still exiist",
		);
		assert(socket.listenerCount("error") === 1, "1 error listener should exiist");
		assert(socket.listenerCount("disconnect") === 1, "1 disconnect listener should exiist");
		assert(
			socket.listenerCount("get_ops_response") === 1,
			"1 get_ops_response listener should exiist",
		);
	});

	it("Multiple connection objects should handle server_disconnect event when the second client is still waiting for connection to complete", async () => {
		socket = new ClientSocketMock();
		const connection1 = await mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		);

		socket.setMockSocketConnectResponseForReuse({
			connect_document: { eventToEmit: undefined },
		});
		let connection2Fails = false;
		let errorReceived: IAnyDriverError | undefined;
		const connection2 = mockSocket(socket as unknown as Socket, async () =>
			OdspDocumentDeltaConnection.create(
				tenantId,
				documentId,
				token,
				client,
				webSocketUrl,
				logger,
				60000,
				epochTracker,
				socketReferenceKeyPrefix,
			),
		).catch((error: IAnyDriverError) => {
			connection2Fails = true;
			errorReceived = error;
		});
		let disconnectedEvent1 = false;

		const errorToThrow = { message: "OdspSocketError", code: 400 };
		connection1.on("disconnect", (reason: IAnyDriverError) => {
			disconnectedEvent1 = true;
		});

		socket.sendServerDisconnectEvent(errorToThrow);

		assert(disconnectedEvent1, "disconnect event should happen on first object");

		assert(socket !== undefined && !socket.connected, "socket should be disconnected");
		checkListenerCount(socket);
		await connection2;
		assert(connection2Fails, "connection2 should fail");
		assert(errorReceived?.message.includes("server_disconnect"), "message should be correct");
	});
});
