/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// eslint-disable-next-line import-x/no-deprecated
import { Deferred, type TypedEventEmitter } from "@fluidframework/common-utils";
import {
	configureWebSocketServices,
	type ICollaborationSessionEvents,
} from "@fluidframework/server-lambdas";
import {
	type IDocumentStorage,
	type IOrdererManager,
	type ITenantManager,
	type IWebServer,
	type IWebServerFactory,
	type MongoManager,
	DefaultMetricClient,
	type IRunner,
} from "@fluidframework/server-services-core";
import { TestClientManager } from "@fluidframework/server-test-utils";
import detect from "detect-port";
import type { Provider } from "nconf";
import * as winston from "winston";

import * as app from "./app";
import { getCloseTimeoutMs, withTimeout } from "./utils";

export class TinyliciousRunner implements IRunner {
	private server?: IWebServer;

	// eslint-disable-next-line import-x/no-deprecated
	private runningDeferred?: Deferred<void>;

	private stopP?: Promise<void>;
	private fatalError?: Error;

	constructor(
		private readonly serverFactory: IWebServerFactory,
		private readonly config: Provider,
		private readonly port: string | number,
		private readonly orderManager: IOrdererManager,
		private readonly tenantManager: ITenantManager,
		private readonly storage: IDocumentStorage,
		private readonly mongoManager: MongoManager,
		// eslint-disable-next-line import-x/no-deprecated
		private readonly collaborationSessionEventEmitter?: TypedEventEmitter<ICollaborationSessionEvents>,
	) {}

	public async start(): Promise<void> {
		const version = process.env.npm_package_version;
		winston.info(`Starting tinylicious@${version}`);

		// eslint-disable-next-line import-x/no-deprecated
		this.runningDeferred = new Deferred<void>();
		// Stopping during the port check rejects this before it is returned, so mark that rejection as handled.
		// The promise returned below still rejects.
		this.runningDeferred.promise.catch(() => undefined);

		// Make sure provided port is unoccupied
		try {
			await this.ensurePortIsFree();
		} catch (error) {
			if (this.config.get("exitOnPortConflict")) {
				winston.info(error);
				return;
			}
			throw error;
		}

		if (this.stopP !== undefined) {
			// Stopped while checking the port, so there is nothing to start. Without a server to close, the stop
			// settled immediately, so an uncaught exception may have arrived after it.
			if (this.fatalError !== undefined) {
				throw this.fatalError;
			}
			return this.runningDeferred.promise;
		}

		const alfred = app.create(
			this.config,
			this.storage,
			this.mongoManager,
			this.collaborationSessionEventEmitter,
		);
		alfred.set("port", this.port);

		this.server = this.serverFactory.create(alfred);
		const httpServer = this.server.httpServer;
		if (!this.server.webSocketServer) {
			throw new Error("WebSocket server is not initialized");
		}

		configureWebSocketServices(
			this.server.webSocketServer /* webSocketServer */,
			this.orderManager /* orderManager */,
			this.tenantManager /* tenantManager */,
			this.storage /* storage */,
			new TestClientManager() /* clientManager */,
			new DefaultMetricClient() /* metricLogger */,
			winston /* logger */,
			undefined /* maxNumberOfClientsPerDocument */,
			undefined /* numberOfMessagesPerTrace */,
			undefined /* maxTokenLifetimeSec */,
			undefined /* isTokenExpiryEnabled */,
			undefined /* isClientConnectivityCountingEnabled */,
			undefined /* isSignalUsageCountingEnabled */,
			undefined /* enablePrivateLinkNetworkCheck */,
			undefined /* cache */,
			undefined /* connectThrottlerPerTenant */,
			undefined /* connectThrottlerPerCluster */,
			undefined /* submitOpThrottler */,
			undefined /* submitSignalThrottler */,
			undefined /* throttleAndUsageStorageManager */,
			undefined /* verifyMaxMessageSize */,
			undefined /* socketTracker */,
			undefined /* revokedTokenChecker */,
			this.collaborationSessionEventEmitter /* collaborationSessionEventEmitter  */,
		);

		// Listen on provided port, on all network interfaces.
		httpServer.listen(this.port);
		httpServer.on("error", (error) => this.onError(error));
		httpServer.on("listening", () => this.onListening());

		return this.runningDeferred.promise;
	}

	/**
	 * Stops the server, then settles the promise returned by {@link TinyliciousRunner.start}. That promise rejects
	 * when stopping because of an uncaught exception, so the process exits with an error code.
	 *
	 * @remarks Calls share one close operation. An uncaught exception during close still fails `start()`.
	 *
	 * @param caller - What requested the stop, e.g. a signal name or `"uncaughtException"`.
	 * @param uncaughtException - The uncaught exception, when `caller` is `"uncaughtException"`.
	 * @returns A promise that resolves once the server has closed, and rejects if the server fails to close in time.
	 */
	public stop(caller?: string, uncaughtException?: unknown): Promise<void> {
		if (caller === "uncaughtException") {
			this.fatalError ??=
				uncaughtException instanceof Error
					? uncaughtException
					: new Error(`Uncaught exception: ${String(uncaughtException)}`);
		}
		this.stopP ??= this.stopCore();
		return this.stopP;
	}

	private async stopCore(): Promise<void> {
		if (this.server !== undefined) {
			try {
				const timeoutMs = getCloseTimeoutMs(this.config);
				await withTimeout(
					this.server.close(),
					timeoutMs,
					`Tinylicious did not close within ${timeoutMs}ms`,
				);
			} catch (error) {
				this.runningDeferred?.reject(error);
				throw error;
			}
		}

		if (this.fatalError !== undefined) {
			this.runningDeferred?.reject(this.fatalError);
		} else {
			this.runningDeferred?.resolve();
		}
	}

	/**
	 * Ensure provided port is free
	 */
	private async ensurePortIsFree(): Promise<void> {
		// If port is a named pipe resolve immediately
		if (typeof this.port === "string") {
			return;
		}

		const freePort = await detect(this.port);
		if (this.port === freePort) {
			return;
		}

		throw new Error(`Port: ${this.port} is occupied. Try port: ${freePort}`);
	}

	/**
	 * Event listener for HTTP server "error" event.
	 */
	private onError(error) {
		if (error.syscall !== "listen") {
			throw error;
		}

		const bind = typeof this.port === "string" ? `Pipe ${this.port}` : `Port ${this.port}`;

		// Handle specific listen errors with friendly messages
		switch (error.code) {
			case "EACCES": {
				this.runningDeferred?.reject(new Error(`${bind} requires elevated privileges`));
				break;
			}
			case "EADDRINUSE": {
				this.runningDeferred?.reject(new Error(`${bind} is already in use`));
				break;
			}
			default: {
				throw error;
			}
		}
	}

	/**
	 * Event listener for HTTP server "listening" event.
	 */
	private onListening() {
		const addr = this.server?.httpServer?.address();
		const bind = typeof addr === "string" ? `pipe ${addr}` : `port ${addr?.port}`;
		winston.info(`Listening on ${bind}`);
	}
}
