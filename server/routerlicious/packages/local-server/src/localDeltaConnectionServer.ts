/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	IClient,
	IConnect,
	IConnected,
	ISequencedDocumentMessage,
	ISignalMessage,
} from "@fluidframework/protocol-definitions";
import { configureWebSocketServices } from "@fluidframework/server-lambdas";
import { type IPubSub, PubSub } from "@fluidframework/server-memory-orderer";
import {
	DefaultMetricClient,
	type IDatabaseManager,
	type IDocumentRepository,
	type IDocumentStorage,
	type ILogger,
	type IServiceConfiguration,
	type IWebSocket,
	type IWebSocketServer,
	MongoDatabaseManager,
	MongoManager,
} from "@fluidframework/server-services-core";
import { Lumberjack, TestEngine1 } from "@fluidframework/server-services-telemetry";
import {
	DebugLogger,
	type ITestDbFactory,
	TestClientManager,
	TestDbFactory,
	TestDocumentStorage,
	TestHistorian,
	TestTenantManager,
} from "@fluidframework/server-test-utils";

import { throwIfErrors } from "./errors";
import { LocalOrdererManager } from "./localOrdererManager";
import { LocalWebSocketServer } from "./localWebSocketServer";

/**
 * Items needed for handling deltas.
 * @alpha
 */
export interface ILocalDeltaConnectionServer {
	webSocketServer: IWebSocketServer;
	databaseManager: IDatabaseManager;
	testDbFactory: ITestDbFactory;
	close(): Promise<void>;
	hasPendingWork(): Promise<boolean>;
	connectWebSocket(
		tenantId: string,
		documentId: string,
		token: string,
		client: IClient,
		protocolVersions: string[],
	): [IWebSocket, Promise<IConnected>];
}

/**
 * Implementation of local delta connection server.
 * @internal
 */
export class LocalDeltaConnectionServer implements ILocalDeltaConnectionServer {
	/**
	 * Creates and returns a local delta connection server.
	 */
	public static create(
		testDbFactory: ITestDbFactory = new TestDbFactory({}),
		serviceConfiguration?: Partial<IServiceConfiguration>,
		documentRepository?: IDocumentRepository,
	): ILocalDeltaConnectionServer {
		if (!Lumberjack.isSetupCompleted()) {
			Lumberjack.setup([new TestEngine1()]);
		}

		const nodesCollectionName = "nodes";
		const documentsCollectionName = "documents";
		const checkpointsCollectionName = "checkpoints";
		const deltasCollectionName = "deltas";
		const scribeDeltasCollectionName = "scribeDeltas";

		const pubsub: IPubSub = new PubSub();
		const webSocketServer = new LocalWebSocketServer(pubsub);
		const mongoManager = new MongoManager(testDbFactory);
		const testTenantManager = new TestTenantManager(
			undefined,
			undefined,
			testDbFactory.testDatabase,
		);

		const databaseManager = new MongoDatabaseManager(
			false,
			mongoManager,
			mongoManager,
			nodesCollectionName,
			documentsCollectionName,
			checkpointsCollectionName,
			deltasCollectionName,
			scribeDeltasCollectionName,
		);

		const testStorage = new TestDocumentStorage(databaseManager, testTenantManager);

		const logger = DebugLogger.create("fluid-server:LocalDeltaConnectionServer");

		const ordererManager = new LocalOrdererManager(
			testStorage,
			databaseManager,
			async () => new TestHistorian(testDbFactory.testDatabase),
			logger,
			serviceConfiguration,
			pubsub,
			documentRepository,
		);

		configureWebSocketServices(
			webSocketServer,
			ordererManager,
			testTenantManager,
			testStorage,
			new TestClientManager(),
			new DefaultMetricClient(),
			logger,
		);

		return new LocalDeltaConnectionServer(
			webSocketServer,
			databaseManager,
			ordererManager,
			testDbFactory,
			testStorage,
			logger,
		);
	}

	private closeP: Promise<void> | undefined;

	private constructor(
		public webSocketServer: LocalWebSocketServer,
		public databaseManager: IDatabaseManager,
		private readonly ordererManager: LocalOrdererManager,
		public testDbFactory: ITestDbFactory,
		public documentStorage: IDocumentStorage,
		private readonly logger: ILogger,
	) {}

	// Disconnects all clients and closes all orderers.
	// Closing is idempotent: later calls return the result of the first.
	// Both the web socket server and the orderers are closed even if closing one of them fails; failures are then
	// rethrown.
	public async close(): Promise<void> {
		this.closeP ??= this.closeCore();
		return this.closeP;
	}

	private async closeCore(): Promise<void> {
		const errors: unknown[] = [];
		// Disconnect clients first so that no new work reaches the orderers while they close.
		try {
			await this.webSocketServer.close();
		} catch (error) {
			errors.push(error);
		}
		try {
			await this.ordererManager.close();
		} catch (error) {
			errors.push(error);
		}
		throwIfErrors(errors, "Errors occurred while closing the local delta connection server");
	}

	/**
	 * Returns true if there are any received ops that are not yet ordered.
	 */
	public async hasPendingWork(): Promise<boolean> {
		return this.ordererManager.hasPendingWork();
	}

	public connectWebSocket(
		tenantId: string,
		documentId: string,
		token: string,
		client: IClient,
		protocolVersions: string[],
	): [IWebSocket, Promise<IConnected>] {
		const socket = this.webSocketServer.createConnection();

		const connectMessage: IConnect = {
			client,
			id: documentId,
			mode: client.mode,
			tenantId,
			token, // Token is going to indicate tenant level information, etc...
			versions: protocolVersions,
		};

		const connectedP = new Promise<IConnected>((resolve, reject) => {
			// Listen for ops sent before we receive a response to connect_document
			const queuedMessages: ISequencedDocumentMessage[] = [];
			const queuedSignals: ISignalMessage[] = [];

			const earlyOpHandler = (docId: string, msgs: ISequencedDocumentMessage[]) => {
				this.logger.info(`Queued early ops: ${msgs.length}`);
				Lumberjack.info(`Queued early ops: ${msgs.length}`);
				queuedMessages.push(...msgs);
			};

			const earlySignalHandler = (msg: ISignalMessage | ISignalMessage[]) => {
				this.logger.info("Queued early signals");
				Lumberjack.info("Queued early signals");
				if (Array.isArray(msg)) {
					queuedSignals.push(...msg);
				} else {
					queuedSignals.push(msg);
				}
			};

			const removeListeners = () => {
				socket.removeListener("op", earlyOpHandler);
				socket.removeListener("signal", earlySignalHandler);
				socket.removeListener("connect_error", fail);
				socket.removeListener("connect_document_success", succeed);
				socket.removeListener("connect_document_error", fail);
				socket.removeListener("disconnect", failOnDisconnect);
			};

			const fail = (error: unknown) => {
				removeListeners();
				reject(error);
			};

			const failOnDisconnect = () => {
				fail(new Error("Socket disconnected before connecting to the document"));
			};

			const succeed = (response: IConnected) => {
				removeListeners();

				if (queuedMessages.length > 0) {
					// Some messages were queued.
					// add them to the list of initialMessages to be processed
					response.initialMessages.push(...queuedMessages);
					response.initialMessages.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
				}

				if (queuedSignals.length > 0) {
					// Some signals were queued.
					// add them to the list of initialSignals to be processed
					response.initialSignals.push(...queuedSignals);
				}

				resolve(response);
			};

			socket.on("op", earlyOpHandler);
			socket.on("signal", earlySignalHandler);
			// Listen for connection issues
			socket.on("connect_error", fail);
			socket.on("connect_document_success", succeed);
			socket.on("connect_document_error", fail);
			socket.on("disconnect", failOnDisconnect);

			socket.emit("connect_document", connectMessage);
		});

		return [socket, connectedP];
	}
}
