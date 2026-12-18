/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { EventEmitter, once } from "node:events";
import * as http from "node:http";

import { Server } from "socket.io";

import { WebServerFactory } from "../services";

describe("Tinylicious", () => {
	describe("WebServer", () => {
		it("closes HTTP once, disconnects WebSockets, and drains in-flight requests", async () => {
			const events = new EventEmitter();
			const io = new Server();
			const server = new WebServerFactory(io).create((request, response) => {
				if (request.url === "/active") {
					events.emit("request", response);
				} else {
					response.end("idle");
				}
			});
			const rawServer = io.httpServer;
			assert(rawServer instanceof http.Server);
			// A keep-alive timeout must not be needed to close an already idle connection.
			rawServer.keepAliveTimeout = 0;
			const agent = new http.Agent({ keepAlive: true });
			let client: WebSocket | undefined;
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
				client = new WebSocket(
					`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`,
				);
				await once(client, "open");
				client.send("40");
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
				client?.close();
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
