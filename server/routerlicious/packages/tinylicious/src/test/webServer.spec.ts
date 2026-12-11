/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { EventEmitter, once } from "node:events";
import * as http from "node:http";
import type * as net from "node:net";

import { Server } from "socket.io";

import { WebServerFactory } from "../services";

/**
 * Opens a raw WebSocket connection, as Node 20 has no global WebSocket client.
 * The returned socket acknowledges the server's close frame, so it closes when the server closes the WebSocket.
 */
async function connectWebSocket(port: number, path: string): Promise<net.Socket> {
	const socket = await new Promise<net.Socket>((resolve, reject) => {
		const request = http.request({
			host: "127.0.0.1",
			port,
			path,
			headers: {
				"connection": "Upgrade",
				"upgrade": "websocket",
				"sec-websocket-key": Buffer.alloc(16).toString("base64"),
				"sec-websocket-version": "13",
			},
		});
		request.on("upgrade", (_response, upgraded: net.Socket, head: Buffer) => {
			if (head.length > 0) {
				upgraded.unshift(head);
			}
			resolve(upgraded);
		});
		request.on("response", (response: http.IncomingMessage) =>
			reject(new Error(`WebSocket upgrade failed with status ${response.statusCode}`)),
		);
		request.on("error", reject);
		request.end();
	});
	let received = Buffer.alloc(0);
	socket.on("data", (chunk: Buffer) => {
		received = Buffer.concat([received, chunk]);
		// Server frames are unmasked; find each frame's opcode and skip its payload.
		while (received.length >= 2) {
			const opcode = received[0] % 16;
			let length = received[1] % 128;
			let offset = 2;
			if (length === 126) {
				if (received.length < 4) {
					return;
				}
				length = received.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (received.length < 10) {
					return;
				}
				length = Number(received.readBigUInt64BE(2));
				offset = 10;
			}
			if (received.length < offset + length) {
				return;
			}
			received = received.subarray(offset + length);
			if (opcode === 8) {
				// Reply with a masked close frame (all-zero key) and close the connection.
				socket.end(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
			}
		}
	});
	return socket;
}

/**
 * Sends a short masked text frame. The all-zero masking key leaves the payload unchanged.
 */
function sendWebSocketText(socket: net.Socket, text: string): void {
	const payload = Buffer.from(text);
	assert(payload.length < 126, "Only short frames are supported");
	socket.write(Buffer.concat([Buffer.from([0x81, 0x80 + payload.length, 0, 0, 0, 0]), payload]));
}

describe("Tinylicious", () => {
	describe("WebServer", () => {
		it("closes HTTP once, disconnects WebSockets, and drains in-flight requests", async () => {
			const events = new EventEmitter();
			const io = new Server();
			const server = new WebServerFactory(io).create((request, serverResponse) => {
				if (request.url === "/active") {
					events.emit("request", serverResponse);
				} else {
					serverResponse.end("idle");
				}
			});
			const rawServer = io.httpServer;
			assert(rawServer instanceof http.Server);
			// A keep-alive timeout must not be needed to close an already idle connection.
			rawServer.keepAliveTimeout = 0;
			const agent = new http.Agent({ keepAlive: true });
			let client: net.Socket | undefined;
			let response: http.ServerResponse | undefined;
			let closeCalls = 0;
			const close = rawServer.close.bind(rawServer);
			rawServer.close = (callback) => {
				closeCalls++;
				events.emit("closing");
				return close(callback);
			};
			const listening = once(rawServer, "listening");
			server.httpServer.listen(0);
			await listening;
			const port = server.httpServer.address().port;
			const get = async (pathname: string): Promise<string> =>
				new Promise((resolve, reject) => {
					http.get(
						{
							host: "127.0.0.1",
							port,
							path: pathname,
							agent: pathname === "/active" ? false : agent,
						},
						(res) => {
							let body = "";
							res.setEncoding("utf8");
							res.on("data", (chunk: string) => {
								body += chunk;
							});
							res.on("end", () => resolve(body));
							res.on("error", reject);
						},
					).on("error", reject);
				});
			try {
				const connected = once(io, "connection");
				client = await connectWebSocket(port, "/socket.io/?EIO=4&transport=websocket");
				sendWebSocketText(client, "40");
				const [socket] = await connected;
				assert.equal(io.sockets.sockets.size, 1);
				const disconnected = once(socket, "disconnect");
				const clientClosed = once(client, "close");

				const requestReceived = once(events, "request");
				const activeRequest = get("/active");
				[response] = await requestReceived;
				assert(response !== undefined);
				const idle = once(agent, "free");
				assert.equal(await get("/idle"), "idle");
				await idle;

				const closeStarted = once(events, "closing");
				let closed = false;
				const closing = server.close().then(() => {
					closed = true;
				});
				await closeStarted;
				await disconnected;
				await clientClosed;
				assert.equal(closed, false, "close must wait for the in-flight response");
				assert.equal(io.sockets.sockets.size, 0);

				response.end("completed");
				assert.equal(await activeRequest, "completed");
				await closing;
				assert.equal(closeCalls, 1);
				assert.equal(rawServer.listening, false);
			} finally {
				response?.end();
				client?.destroy();
				agent.destroy();
				if (rawServer.listening) {
					await server.close();
				}
			}
		});

		it("reports HTTP close errors from Socket.IO", async () => {
			const io = new Server();
			const server = new WebServerFactory(io).create((_request, response) => response.end());
			const error = new Error("HTTP close failed");
			const rawServer = io.httpServer;
			assert(rawServer instanceof http.Server);
			rawServer.close = (callback) => {
				callback?.(error);
				return rawServer;
			};

			await assert.rejects(server.close(), (failure) => failure === error);
		});
	});
});
