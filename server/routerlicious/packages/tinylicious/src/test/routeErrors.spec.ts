/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { once } from "node:events";

import { Lumberjack } from "@fluidframework/server-services-telemetry";
import express from "express";

import { handleResponse } from "../routes/storage/utils";

describe("Tinylicious", () => {
	describe("Route errors", () => {
		const logError = Lumberjack.error;
		afterEach(() => {
			Lumberjack.error = logError;
		});

		it("logs the original error without changing the storage error response", async () => {
			const error = new Error("storage failure");
			const structuredError = Object.assign(new Error("structured failure"), {
				code: "failure",
			});
			const logged: unknown[] = [];
			Lumberjack.error = (_message, _properties, exception) => {
				logged.push(exception);
			};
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
			const server = app.listen(0);
			try {
				await once(server, "listening");
				const address = server.address();
				assert(address !== null && typeof address !== "string");
				const url = `http://127.0.0.1:${address.port}`;

				const failure = await fetch(`${url}/failure`);
				assert.equal(failure.status, 400);
				assert.equal(await failure.text(), "{}");
				assert.equal(logged[0], error);

				const structured = await fetch(`${url}/structured`);
				assert.equal(structured.status, 400);
				assert.equal(await structured.text(), '{"code":"failure"}');
				assert.equal(logged[1], structuredError);

				const success = await fetch(`${url}/success`);
				assert.equal(success.status, 201);
				assert.equal(await success.text(), '{"ok":true}');
				assert.equal(logged.length, 2);
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((closeError) => (closeError ? reject(closeError) : resolve())),
				);
			}
		});
	});
});
