/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	type IPubSub,
	type ISubscriber,
	WebSocketSubscriber,
} from "@fluidframework/server-memory-orderer";
import type { IWebSocket, IWebSocketServer } from "@fluidframework/server-services-core";
import events_pkg from "events_pkg";
import { v4 as uuid } from "uuid";

import { throwIfErrors } from "./errors";

const { EventEmitter } = events_pkg;

/**
 * @internal
 */
export class LocalWebSocket implements IWebSocket {
	private readonly events = new EventEmitter();
	private readonly rooms = new Set<string>();
	private readonly subscriber: ISubscriber;

	private _connected = true;
	public get connected() {
		return this._connected;
	}

	constructor(
		public readonly id: string,
		private readonly server: LocalWebSocketServer,
	) {
		this.subscriber = new WebSocketSubscriber(this);
	}

	public get handshake(): any {
		return undefined;
	}

	public on(event: string, listener: (...args: any[]) => void) {
		this.events.on(event, listener);
	}

	public async join(roomId: string): Promise<void> {
		if (!this._connected) {
			throw new Error(`Cannot join room ${roomId} on a disconnected socket`);
		}
		this.server.pubsub.subscribe(roomId, this.subscriber);
		this.rooms.add(roomId);
		return;
	}

	public send(event: string, ...args: any[]) {
		this.events.emit(event, ...args);
	}

	public emit(event: string, ...args: any[]) {
		this.events.emit(event, ...args);
	}

	public emitToRoom(roomId: string, event: string, ...args: any[]) {
		this.server.pubsub.publish(roomId, event, ...args);
	}

	public removeListener(event: string, listener: (...args: any[]) => void) {
		this.events.removeListener(event, listener);
	}

	// Add `off` method the socket which is called by the base class `DocumentDeltaConnection` to remove
	// event listeners.
	// We may have to add more methods from SocketIOClient.Socket if they start getting used.
	public off(event: string, listener: (...args: any[]) => void) {
		this.removeListener(event, listener);
		return this;
	}

	public disconnect(close?: boolean) {
		// Disconnecting is idempotent. The "disconnect" listeners commonly call back into disconnect
		// (e.g. the driver closes its socket when it observes the disconnect).
		if (!this._connected) {
			return;
		}
		this._connected = false;

		const rooms = [...this.rooms];
		this.rooms.clear();
		const errors: unknown[] = [];
		for (const roomId of rooms) {
			try {
				this.server.pubsub.unsubscribe(roomId, this.subscriber);
			} catch (error) {
				errors.push(error);
			}
		}

		try {
			this.emit("disconnect");
		} catch (error) {
			errors.push(error);
		}

		throwIfErrors(errors, "Errors occurred while disconnecting the local web socket");
	}
}

/**
 * @internal
 */
export class LocalWebSocketServer implements IWebSocketServer {
	private readonly events = new EventEmitter();

	/**
	 * Sockets created by this server that have not yet disconnected.
	 */
	private readonly sockets = new Set<LocalWebSocket>();

	private closed = false;
	private closeP: Promise<void> | undefined;

	constructor(public readonly pubsub: IPubSub) {}

	public get handshake(): any {
		return undefined;
	}

	public on(event: string, listener: (...args: any[]) => void) {
		this.events.on(event, listener);
	}

	// Stops accepting connections and disconnects every connected socket.
	// Closing is idempotent: later calls return the result of the first.
	// Every socket is disconnected even if disconnecting another one fails; failures are then rethrown.
	public async close(): Promise<void> {
		if (this.closeP === undefined) {
			this.closed = true;
			this.events.removeAllListeners();
			// Assign closeP before disconnecting sockets, so that a close() call made from a "disconnect" listener
			// returns the same result.
			this.closeP = (async () => {
				// Disconnect sockets asynchronously, as a network transport would, so that the clients' disconnect
				// handling never runs inside the close() call. Callers such as test drivers call close() without
				// awaiting it from synchronous contexts, and client disconnect handling can take arbitrarily long.
				// A microtask still runs before any timer or I/O callback scheduled by the caller.
				await Promise.resolve();

				const errors: unknown[] = [];
				for (const socket of [...this.sockets]) {
					try {
						socket.disconnect();
					} catch (error) {
						errors.push(error);
					}
				}
				this.sockets.clear();

				throwIfErrors(errors, "Errors occurred while closing the local web socket server");
			})();
		}
		return this.closeP;
	}

	public createConnection(): LocalWebSocket {
		const socket = new LocalWebSocket(uuid(), this);

		if (this.closed) {
			// A closed server accepts no connections. Fail the connection handshake the same way a
			// dropped connection does, so clients fail promptly instead of waiting for their handshake
			// timeout.
			socket.disconnect();
			socket.on("connect_document", () => {
				queueMicrotask(() => socket.emit("disconnect"));
			});
			return socket;
		}

		this.sockets.add(socket);
		socket.on("disconnect", () => {
			if (!socket.connected) {
				this.sockets.delete(socket);
			}
		});

		const mockRequest = { url: "TestWebSocket" };
		this.events.emit("connection", socket, mockRequest);
		return socket;
	}
}
