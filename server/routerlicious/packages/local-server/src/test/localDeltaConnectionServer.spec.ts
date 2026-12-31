/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { Deferred } from "@fluidframework/common-utils";
import {
	type ConnectionMode,
	type IClient,
	type IConnected,
	type IDocumentMessage,
	type ISequencedDocumentMessage,
	type ISequencedDocumentSystemMessage,
	type ITokenClaims,
	type IUser,
	MessageType,
	ScopeType,
} from "@fluidframework/protocol-definitions";
import type { IWebSocket } from "@fluidframework/server-services-core";
import { LocalOrderer } from "@fluidframework/server-memory-orderer";
import { TestNotImplementedDocumentRepository } from "@fluidframework/server-test-utils";
import { KJUR as jsrsasign } from "jsrsasign";
import Sinon from "sinon";

import {
	type ILocalDeltaConnectionServer,
	LocalDeltaConnectionServer,
} from "../localDeltaConnectionServer";
import type { LocalWebSocket, LocalWebSocketServer } from "../localWebSocketServer";

import {
	assertCreatedOrderersClosed,
	flushMacrotasks,
	trackPromise,
	waitFor,
	withTimeout,
} from "./testUtils";

describe("LocalDeltaConnectionServer", () => {
	let deltaConnectionServer: ILocalDeltaConnectionServer;

	// Function to connect a new client in the given mode.
	function connectNewClient(
		mode: ConnectionMode,
		userId: string,
	): [IWebSocket, Promise<IConnected>] {
		const user: IUser = { id: userId };
		const client: IClient = {
			details: { capabilities: { interactive: true } },
			mode,
			permission: [],
			scopes: [],
			user,
		};

		const now = Math.round(new Date().getTime() / 1000);

		const claims: ITokenClaims = {
			documentId: "document",
			scopes: [ScopeType.DocRead, ScopeType.DocWrite, ScopeType.SummaryWrite],
			tenantId: "tenant",
			user,
			iat: now,
			exp: now + 60 * 60,
			ver: "1.0",
		};

		const utf8Key = { utf8: "key" };
		const token = jsrsasign.jws.JWS.sign(
			null,
			JSON.stringify({ alg: "HS256", typ: "JWT" }),
			claims,
			utf8Key,
		);

		return deltaConnectionServer.connectWebSocket("tenant", "document", token, client, [
			"^0.4.0",
		]);
	}

	// Function to add a handler that listens for "join" message on the given socket. It returns a promise that
	// will be resolved with the join message's data.
	async function addJoinHandler(socket: IWebSocket): Promise<any> {
		const joinP = new Deferred<any>();

		const joinHandler = (msgs: ISequencedDocumentSystemMessage[]) => {
			for (const msg of msgs) {
				if (joinP.isCompleted === false) {
					if (msg.type !== MessageType.ClientJoin) {
						joinP.reject(`expected join msg:\n${JSON.stringify(msg, undefined, 1)}`);
					} else {
						joinP.resolve(JSON.parse(msg.data));
					}
				}
			}
		};

		socket.on("op", (id: string, msgs: ISequencedDocumentSystemMessage[]) => joinHandler(msgs));

		return joinP.promise;
	}

	// Function to add a handler that listens for "op" message on the given socket. It returns a promise that
	// will be resolved with the op's contents. It will reject if the socket is disconnected.
	async function addMessagehandler(socket: IWebSocket): Promise<any> {
		const messageP = new Deferred<any>();

		const messageHandler = (msgs: ISequencedDocumentMessage[]) => {
			for (const msg of msgs) {
				if (messageP.isCompleted === false) {
					if (msg.type === MessageType.Operation) {
						messageP.resolve(msg.contents);
					}
				}
			}
		};

		socket.on("op", (id: string, msgs: ISequencedDocumentMessage[]) => messageHandler(msgs));

		socket.on("disconnect", () => messageP.reject("socket was disconnected"));

		return messageP.promise;
	}

	function createServer(): ILocalDeltaConnectionServer {
		const testDocumentRepository = new TestNotImplementedDocumentRepository();
		Sinon.replace(testDocumentRepository, "updateOne", Sinon.fake.resolves(undefined));
		return LocalDeltaConnectionServer.create(undefined, undefined, testDocumentRepository);
	}

	beforeEach(() => {
		deltaConnectionServer = createServer();
	});

	afterEach(async () => {
		await deltaConnectionServer.close();
		Sinon.restore();
	});

	it("can connect to web socket and join client", async () => {
		// Connect the first client.
		const [socket1, connected1P] = connectNewClient("write", "userId1");

		// Add a handler to listen for join message on the first client.
		const join1P = addJoinHandler(socket1);

		// Wait for the first client to be connected and joined.
		const connected1 = await connected1P;
		assert.equal(
			connected1.existing,
			true,
			"The document should be existing for the first client",
		);

		const join1 = await join1P;
		assert.equal(
			connected1.clientId,
			join1.clientId,
			"The clientId in the join message should be same as the one in connected message",
		);

		// Connect the second client
		const [socket2, connected2P] = connectNewClient("write", "userId2");

		// Add a handler to listen for join message on the second client.
		const join2P = addJoinHandler(socket2);

		// Wait for the second client to be connected and joined.
		const connected2 = await connected2P;
		assert.equal(
			connected2.existing,
			true,
			"The document should be existing for the second client",
		);

		const join2 = await join2P;
		assert.equal(
			connected2.clientId,
			join2.clientId,
			"The clientId in the join message should be same as the one in connected message",
		);

		assert.notEqual(
			connected2.clientId,
			connected1.clientId,
			"The clientIds for the two clients should be different",
		);

		socket1.disconnect();
		socket2.disconnect();
	});

	it("can send and receive ops on client in write mode", async () => {
		// Connect the first client.
		const [socket1, connected1P] = connectNewClient("write", "userId1");

		// Add a handler to listen for join message on the first client.
		const join1P = addJoinHandler(socket1);

		// Wait for the first client to be connected and joined.
		const connected1 = await connected1P;
		assert.equal(
			connected1.mode,
			"write",
			"The first client should be connected in write mode",
		);

		await join1P;

		// Connect the second client.
		const [socket2, connected2P] = connectNewClient("write", "userId2");

		// Add a handler to listen for join message on the first client.
		const join2P = addJoinHandler(socket2);

		// Wait for the second client to be connected and joined.
		const connected2 = await connected2P;
		assert.equal(
			connected2.mode,
			"write",
			"The second client should be connected in write mode",
		);

		await join2P;

		// Send a message of type "MessageType.Operation" on the second client's socket.
		const content = "writeModeClient";
		const message: IDocumentMessage = {
			clientSequenceNumber: 1,
			contents: content,
			metadata: undefined,
			referenceSequenceNumber: 0,
			traces: [],
			type: MessageType.Operation,
		};
		socket2.emit("submitOp", connected2.clientId, [message]);

		// Add message handlers on both the clients that listen for ops of type "MessageType.Operation".
		const message1P = addMessagehandler(socket1);
		const message2P = addMessagehandler(socket2);

		// Verify that the first client receives the message with the right content.
		const content1 = await message1P;
		assert.equal(content1, content, "The content received on first client is not as expected");

		// Verify that the second client receives the message with the right content.
		const content2 = await message2P;
		assert.equal(content2, content, "The content received on second client is not as expected");

		socket1.disconnect();
		socket2.disconnect();
	});

	it("reports the latest persisted Deli checkpoint to read clients", async () => {
		const initialDeltaConnectionServer = deltaConnectionServer;
		const allowCheckpointWrites = new Deferred<void>();
		const sequenceNumberTwoPersisted = new Deferred<void>();
		const testDocumentRepository = new TestNotImplementedDocumentRepository();
		Sinon.replace(
			testDocumentRepository,
			"updateOne",
			Sinon.fake(
				async (
					...args: Parameters<typeof testDocumentRepository.updateOne>
				): Promise<void> => {
					await allowCheckpointWrites.promise;
					const update = args[1] as { deli?: unknown };
					const deli = update.deli;
					assert(typeof deli === "string", "Expected a stringified Deli checkpoint");
					const checkpoint = JSON.parse(deli) as { sequenceNumber: number };
					if (
						checkpoint.sequenceNumber === 2 &&
						!sequenceNumberTwoPersisted.isCompleted
					) {
						sequenceNumberTwoPersisted.resolve();
					}
				},
			),
		);
		deltaConnectionServer = LocalDeltaConnectionServer.create(
			undefined,
			undefined,
			testDocumentRepository,
		);
		await initialDeltaConnectionServer.close();

		const [writeSocket, writeConnectedP] = connectNewClient("write", "writer");
		const joinP = addJoinHandler(writeSocket);
		const writeConnected = await writeConnectedP;
		await joinP;

		const messageP = addMessagehandler(writeSocket);
		writeSocket.emit("submitOp", writeConnected.clientId, [
			{
				clientSequenceNumber: 1,
				contents: "content",
				metadata: undefined,
				referenceSequenceNumber: 0,
				traces: [],
				type: MessageType.Operation,
			},
		]);
		await messageP;

		const [firstReadSocket, firstReadConnectedP] = connectNewClient("read", "firstReader");
		const firstReadConnected = await firstReadConnectedP;
		assert.equal(firstReadConnected.checkpointSequenceNumber, 0);

		allowCheckpointWrites.resolve();
		await sequenceNumberTwoPersisted.promise;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		const [secondReadSocket, secondReadConnectedP] = connectNewClient("read", "secondReader");
		const secondReadConnected = await secondReadConnectedP;
		assert.equal(secondReadConnected.checkpointSequenceNumber, 2);

		writeSocket.disconnect();
		firstReadSocket.disconnect();
		secondReadSocket.disconnect();
	});

	it("can receive ops on client in read mode", async () => {
		// Connect the first client in "write" mode.
		const [socket1, connected1P] = connectNewClient("write", "userId1");

		// Add a handler to listen for join message on the first client.
		const join1P = addJoinHandler(socket1);

		// Wait for the first client to be connected and joined.
		const connected1 = await connected1P;
		assert.equal(
			connected1.mode,
			"write",
			"The first client should be connected in write mode",
		);

		await join1P;

		// Connect the second client in "read" mode.
		const [socket2, connected2P] = connectNewClient("read", "userId2");

		// Wait for the second client to be connected. It won't join because it is read-only.
		const connected2 = await connected2P;
		assert.equal(connected2.mode, "read", "The second client should be connected in read mode");

		// Send a message of type "MessageType.Operation" on the first client's socket.
		const content = "readModeClient";
		const message: IDocumentMessage = {
			clientSequenceNumber: 1,
			contents: content,
			metadata: undefined,
			referenceSequenceNumber: 0,
			traces: [],
			type: MessageType.Operation,
		};
		socket1.emit("submitOp", connected1.clientId, [message]);

		// Add message handlers on both the clients that listen for ops of type "MessageType.Operation".
		const message1P = addMessagehandler(socket1);
		const message2P = addMessagehandler(socket2);

		// Verify that the first client in "read" mdoe receives the message with the right content.
		const content1 = await message1P;
		assert.equal(content1, content, "The content received on first client is not as expected");

		// Verify that the second client receives the message with the right content.
		const content2 = await message2P;
		assert.equal(content2, content, "The content received on second client is not as expected");

		socket1.disconnect();
		socket2.disconnect();
	});

	it("disconnects on message over 1mb", async () => {
		const [socket1, connected1P] = connectNewClient("write", "userId1");
		const join1P = addJoinHandler(socket1);

		await join1P;

		// Wait for the first client to be connected and joined.
		const connected1 = await connected1P;
		assert.equal(
			connected1.mode,
			"write",
			"The first client should be connected in write mode",
		);

		const message1P = addMessagehandler(socket1);

		const content = new Array(1e6).join("0");
		const message: IDocumentMessage = {
			clientSequenceNumber: 1,
			contents: content,
			metadata: undefined,
			referenceSequenceNumber: 0,
			traces: [],
			type: MessageType.Operation,
		};
		socket1.emit("submitOp", connected1.clientId, [message]);
		try {
			await message1P;
		} catch (error) {
			assert.equal(error, "socket was disconnected");
		}
	});

	describe("lifecycle", () => {
		const documentRoomId = "tenant/document";

		function spyOnOrderers(): {
			loadSpy: Sinon.SinonSpy<Parameters<typeof LocalOrderer.load>, Promise<LocalOrderer>>;
			closeSpy: Sinon.SinonSpy;
		} {
			return {
				loadSpy: Sinon.spy(LocalOrderer, "load"),
				closeSpy: Sinon.spy(LocalOrderer.prototype, "close"),
			};
		}

		function publishToDocumentRoom(): void {
			(deltaConnectionServer.webSocketServer as LocalWebSocketServer).pubsub.publish(
				documentRoomId,
				"op",
				"document",
				[],
			);
		}

		it("disconnect is idempotent and safe to call from a disconnect listener", async () => {
			const [socket, connectedP] = connectNewClient("write", "userId1");
			await connectedP;

			let disconnectEvents = 0;
			let laterListenerRan = false;
			socket.on("disconnect", () => {
				disconnectEvents++;
				// Mirrors driver-base, which disconnects the socket from its own "disconnect" listener.
				socket.disconnect();
			});
			socket.on("disconnect", () => {
				laterListenerRan = true;
			});

			socket.disconnect();
			socket.disconnect();

			assert.equal(disconnectEvents, 1, "disconnect should be emitted exactly once");
			assert(laterListenerRan, "later disconnect listeners should still run");
			assert.equal((socket as LocalWebSocket).connected, false);

			let opsAfterDisconnect = 0;
			socket.on("op", () => opsAfterDisconnect++);
			publishToDocumentRoom();
			assert.equal(opsAfterDisconnect, 0, "a disconnected socket should not receive ops");

			await assert.rejects(
				socket.join(documentRoomId),
				"a disconnected socket should not be able to join rooms",
			);
		});

		it("close disconnects connected clients and closes their orderers", async () => {
			const { loadSpy, closeSpy } = spyOnOrderers();
			const [socket1, connected1P] = connectNewClient("write", "userId1");
			const [socket2, connected2P] = connectNewClient("read", "userId2");
			await Promise.all([connected1P, connected2P]);

			let disconnects = 0;
			socket1.on("disconnect", () => disconnects++);
			socket2.on("disconnect", () => disconnects++);

			await deltaConnectionServer.close();

			assert.equal(disconnects, 2, "every connected client should observe a disconnect");
			assert.equal((socket1 as LocalWebSocket).connected, false);
			assert.equal((socket2 as LocalWebSocket).connected, false);

			let opsAfterClose = 0;
			socket1.on("op", () => opsAfterClose++);
			socket2.on("op", () => opsAfterClose++);
			publishToDocumentRoom();
			assert.equal(opsAfterClose, 0, "closed server should not deliver ops");

			assert(loadSpy.called, "the write client should have created an orderer");
			await assertCreatedOrderersClosed(loadSpy, closeSpy);

			// Closing again is a no-op.
			await deltaConnectionServer.close();
		});

		it("close does not run client disconnect handling inside the close call", async () => {
			// Test drivers call close() without awaiting it from synchronous Mocha hooks, so any client work that
			// close() runs synchronously counts against the hook's timeout.
			const { loadSpy, closeSpy } = spyOnOrderers();
			const clientCount = 50;
			const clients = Array.from({ length: clientCount }, (_, i) =>
				connectNewClient(i % 2 === 0 ? "write" : "read", `userId${i}`),
			);
			await Promise.all(clients.map(async ([, connectedP]) => connectedP));

			let closeReturned = false;
			let disconnectsDuringClose = 0;
			let disconnects = 0;
			for (const [socket] of clients) {
				socket.on("disconnect", () => {
					disconnects++;
					if (!closeReturned) {
						disconnectsDuringClose++;
					}
				});
			}

			const closeP = deltaConnectionServer.close();
			closeReturned = true;

			assert.equal(
				disconnectsDuringClose,
				0,
				"close() should return before running any client disconnect handling",
			);

			await closeP;

			assert.equal(disconnects, clientCount, "every client should observe a disconnect");
			for (const [socket] of clients) {
				assert.equal((socket as LocalWebSocket).connected, false);
			}
			let opsAfterClose = 0;
			for (const [socket] of clients) {
				socket.on("op", () => opsAfterClose++);
			}
			publishToDocumentRoom();
			assert.equal(opsAfterClose, 0, "closed server should not deliver ops");
			await assertCreatedOrderersClosed(loadSpy, closeSpy);
		});

		it("fails connections attempted after close promptly", async () => {
			await deltaConnectionServer.close();

			const [, connectedP] = connectNewClient("write", "userId1");
			await withTimeout(
				assert.rejects(connectedP),
				"connectWebSocket after close should reject",
			);

			// The local driver creates sockets directly and waits for the connect_document handshake.
			const socket = (
				deltaConnectionServer.webSocketServer as LocalWebSocketServer
			).createConnection();
			const disconnectedP = new Promise<void>((resolve) =>
				socket.on("disconnect", () => resolve()),
			);
			socket.emit("connect_document", {});
			await withTimeout(disconnectedP, "handshake after close should observe a disconnect");
			assert.equal(socket.connected, false);
		});

		it("close during a pending connection rejects it and releases its resources", async () => {
			const { loadSpy, closeSpy } = spyOnOrderers();
			const [socket, connectedP] = connectNewClient("write", "userId1");
			const connected = trackPromise(connectedP);

			// Close before the connect_document handshake has completed.
			await deltaConnectionServer.close();

			await waitFor(
				() => connected.state !== "pending",
				"pending connection should settle after close",
			);
			assert.equal(connected.state, "rejected");

			// Let the in-flight connect_document handling finish.
			await flushMacrotasks();

			let opsAfterClose = 0;
			socket.on("op", () => opsAfterClose++);
			publishToDocumentRoom();
			assert.equal(opsAfterClose, 0, "the pending socket should not remain in the room");
			await assertCreatedOrderersClosed(loadSpy, closeSpy);
		});

		it("close completes cleanup and reports failures when a disconnect listener throws", async () => {
			const { loadSpy, closeSpy } = spyOnOrderers();
			const [socket1, connected1P] = connectNewClient("write", "userId1");
			const [socket2, connected2P] = connectNewClient("write", "userId2");
			await Promise.all([connected1P, connected2P]);

			const failure = new Error("disconnect listener failure");
			socket1.on("disconnect", () => {
				throw failure;
			});
			let socket2Disconnected = false;
			socket2.on("disconnect", () => {
				socket2Disconnected = true;
			});

			await assert.rejects(deltaConnectionServer.close(), (error) => error === failure);

			assert.equal((socket1 as LocalWebSocket).connected, false);
			assert.equal((socket2 as LocalWebSocket).connected, false);
			assert(socket2Disconnected, "other clients should still be disconnected");
			await assertCreatedOrderersClosed(loadSpy, closeSpy);

			// Closing again reports the same result without repeating the cleanup.
			const closeCount = closeSpy.callCount;
			await assert.rejects(deltaConnectionServer.close(), (error) => error === failure);
			assert.equal(closeSpy.callCount, closeCount);

			// Let afterEach close a server that closes cleanly.
			// eslint-disable-next-line require-atomic-updates -- Tests in this suite run sequentially.
			deltaConnectionServer = createServer();
		});
	});
});
