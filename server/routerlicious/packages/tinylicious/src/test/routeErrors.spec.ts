/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, type Mock } from "node:test";

import type { IDocumentStorage, MongoManager } from "@fluidframework/server-services-core";
import { Lumberjack } from "@fluidframework/server-services-telemetry";
import express from "express";
import { Provider } from "nconf";

import { create as createApp } from "../app";
import { handleResponse } from "../routes/storage/utils";

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address !== null && typeof address !== "string");
	return { server, url: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
}

describe("Tinylicious", () => {
	describe("Route errors", () => {
		let errorLog: Mock<typeof Lumberjack.error>;
		const loggedErrors = (): unknown[][] => errorLog.mock.calls.map((call) => call.arguments);

		beforeEach(() => {
			errorLog = mock.method(Lumberjack, "error", () => undefined);
		});

		afterEach(() => {
			errorLog.mock.restore();
		});

		it("logs the original error without changing the storage error response", async () => {
			const error = new Error("storage failure");
			const structuredError = Object.assign(new Error("structured failure"), {
				code: "failure",
			});
			const app = express();
			app.get("/failure", (_request, response) => {
				handleResponse(Promise.reject(error), response);
			});
			app.get("/structured", (_request, response) => {
				handleResponse(Promise.reject(structuredError), response);
			});
			app.get("/success", (_request, response) => {
				handleResponse(Promise.resolve({ ok: true }), response, false, 201);
			});
			const { server, url } = await listen(app);
			try {
				const failure = await fetch(`${url}/failure`);
				assert.equal(failure.status, 400);
				assert.equal(await failure.text(), "{}");

				const structured = await fetch(`${url}/structured`);
				assert.equal(structured.status, 400);
				assert.equal(await structured.text(), '{"code":"failure"}');

				const success = await fetch(`${url}/success`);
				assert.equal(success.status, 201);
				assert.equal(await success.text(), '{"ok":true}');

				assert.deepEqual(loggedErrors(), [
					[
						"Tinylicious storage request failed",
						{ method: "GET", path: "/failure" },
						error,
					],
					[
						"Tinylicious storage request failed",
						{ method: "GET", path: "/structured" },
						structuredError,
					],
				]);
			} finally {
				await close(server);
			}
		});

		describe("app", () => {
			const deltaError = Object.assign(new Error("delta read failed"), {
				code: "deltaReadFailed",
			});
			const readError = Object.assign(new Error("document read failed"), {
				code: "documentReadFailed",
			});
			const createError = Object.assign(new Error("document creation failed"), {
				code: "documentCreationFailed",
			});
			const missingSha = "0".repeat(40);
			let storageDir: string;
			let server: Server;
			let url: string;

			before(async () => {
				storageDir = await mkdtemp(path.join(tmpdir(), "tinylicious-route-errors-"));
				const config = new Provider().defaults({
					alfred: { restJsonSize: "1mb" },
					logger: { morganFormat: "tiny" },
					mongo: { collectionNames: { deltas: "deltas" } },
					storage: storageDir,
				});
				const mongoManager: Pick<MongoManager, "getDatabase"> = {
					getDatabase: async () => Promise.reject(deltaError),
				};
				const storage: Pick<IDocumentStorage, "getDocument" | "createDocument"> = {
					getDocument: async () => Promise.reject(readError),
					createDocument: async () => Promise.reject(createError),
				};
				({ server, url } = await listen(
					createApp(
						config,
						storage as IDocumentStorage,
						mongoManager as MongoManager,
						undefined /* collaborationSessionEventEmitter */,
					),
				));
			});

			after(async () => {
				await close(server);
				await rm(storageDir, { recursive: true, force: true });
			});

			it("does not log successful requests", async () => {
				const response = await fetch(`${url}/`);
				assert.equal(response.status, 200);
				await response.text();
				assert.deepEqual(loggedErrors(), []);
			});

			it("logs delta read failures without changing the response", async () => {
				const response = await fetch(`${url}/deltas/fluid/doc?from=1&to=3`);
				assert.equal(response.status, 500);
				assert.equal(await response.text(), '{"code":"deltaReadFailed"}');
				assert.deepEqual(loggedErrors(), [
					[
						"Tinylicious delta request failed",
						{ tenantId: "fluid", documentId: "doc" },
						deltaError,
					],
				]);
			});

			it("logs document read failures without changing the response", async () => {
				const response = await fetch(`${url}/documents/fluid/doc`);
				assert.equal(response.status, 400);
				assert.equal(await response.text(), '{"code":"documentReadFailed"}');
				assert.deepEqual(loggedErrors(), [
					[
						"Tinylicious document read failed",
						{ tenantId: "fluid", documentId: "doc" },
						readError,
					],
				]);
			});

			it("logs document creation failures without changing the response", async () => {
				const response = await fetch(`${url}/documents/fluid`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: "doc", summary: {}, sequenceNumber: 0, values: [] }),
				});
				assert.equal(response.status, 400);
				assert.equal(await response.text(), '{"code":"documentCreationFailed"}');
				assert.deepEqual(loggedErrors(), [
					[
						"Tinylicious document creation failed",
						{ tenantId: "fluid", documentId: "doc" },
						createError,
					],
				]);
			});

			for (const [route, message] of [
				[`/repos/fluid/git/blobs/${missingSha}`, "Tinylicious storage request failed"],
				[`/repos/fluid/git/blobs/raw/${missingSha}`, "Tinylicious raw blob request failed"],
			]) {
				it(`logs ${route} failures without changing the response`, async () => {
					const response = await fetch(`${url}${route}`);
					assert.equal(response.status, 400);
					assert.equal(response.headers.get("cache-control"), null);
					const body = await response.text();
					const { stack, ...details } = JSON.parse(body) as Record<string, unknown>;
					assert.equal(typeof stack, "string");
					assert.deepEqual(details, {
						code: "NotFoundError",
						data: { what: missingSha },
						caller: "git.readBlob",
						message: `Could not find ${missingSha}.`,
					});

					const logged = loggedErrors();
					assert.equal(logged.length, 1);
					const [loggedMessage, properties, exception] = logged[0];
					assert.equal(loggedMessage, message);
					assert.deepEqual(properties, { method: "GET", path: route });
					assert.equal(body, JSON.stringify(exception));
				});
			}

			it("logs middleware failures without the request body or changing the response", async () => {
				const response = await fetch(`${url}/documents/fluid`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: '{"secret": x}',
				});
				assert.equal(response.status, 400);
				const body = (await response.json()) as { error: string; message: string };
				assert.equal(
					(JSON.parse(body.error) as { type?: unknown }).type,
					"entity.parse.failed",
				);
				assert.match(body.message, /JSON/);

				const logged = loggedErrors();
				assert.equal(logged.length, 1);
				const [loggedMessage, properties, exception] = logged[0];
				assert.equal(loggedMessage, "Tinylicious request failed");
				assert.deepEqual(properties, { method: "POST", path: "/documents/fluid" });
				// Body parser errors include the request body, and their messages can quote it.
				assert(exception instanceof Error);
				assert.deepEqual({ ...exception }, { status: 400, type: "entity.parse.failed" });
				assert(!`${exception.message}\n${exception.stack}`.includes("secret"));
			});

			it("logs unknown routes without changing the response", async () => {
				const response = await fetch(`${url}/missing`);
				assert.equal(response.status, 404);
				assert.equal(
					await response.text(),
					JSON.stringify({ error: '{"status":404}', message: "Not Found" }),
				);

				const logged = loggedErrors();
				assert.equal(logged.length, 1);
				const [loggedMessage, properties, exception] = logged[0];
				assert.equal(loggedMessage, "Tinylicious request failed");
				assert.deepEqual(properties, { method: "GET", path: "/missing" });
				assert(exception instanceof Error);
				assert.equal(exception.message, "Not Found");
			});
		});
	});
});
