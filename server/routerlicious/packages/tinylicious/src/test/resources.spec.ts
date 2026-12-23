/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { LocalOrdererManager } from "@fluidframework/server-local-server";
import type { MongoManager } from "@fluidframework/server-services-core";
import { Provider } from "nconf";

import { TinyliciousResources } from "../resources";

function createResources(
	closeOrderers: () => Promise<void>,
	closeDb: () => Promise<void>,
	closeTimeoutMs?: number,
): TinyliciousResources {
	// These are only used by the runner, which these tests don't start.
	const unused = {} as any;
	return new TinyliciousResources(
		new Provider().defaults(
			closeTimeoutMs === undefined
				? {}
				: { shared: { runnerServerCloseTimeoutMs: closeTimeoutMs } },
		),
		{ close: closeOrderers } as unknown as LocalOrdererManager,
		unused,
		unused,
		{ close: closeDb } as unknown as MongoManager,
		0,
		unused,
	);
}

describe("Tinylicious", () => {
	describe("TinyliciousResources", () => {
		it("dispose - closes the orderers before the database", async () => {
			const closed: string[] = [];
			const resources = createResources(
				async () => {
					closed.push("orderers");
				},
				async () => {
					closed.push("database");
				},
			);

			await resources.dispose();

			assert.deepStrictEqual(closed, ["orderers", "database"]);
		});

		it("dispose - closes the database and fails when closing the orderers fails", async () => {
			const orderersError = new Error("orderers");
			let databaseClosed = false;
			const resources = createResources(
				async () => {
					throw orderersError;
				},
				async () => {
					databaseClosed = true;
				},
			);

			await assert.rejects(resources.dispose(), (error) => error === orderersError);
			assert(databaseClosed);
		});

		it("dispose - closes the database and fails when the orderers don't close in time", async () => {
			let databaseClosed = false;
			const resources = createResources(
				async () => new Promise<void>(() => {}),
				async () => {
					databaseClosed = true;
				},
				10,
			);

			await assert.rejects(resources.dispose(), /did not close within 10ms/);
			assert(databaseClosed);
		});

		it("dispose - fails with the first error when closing both the orderers and the database fails", async () => {
			const orderersError = new Error("orderers");
			const resources = createResources(
				async () => {
					throw orderersError;
				},
				async () => {
					throw new Error("database");
				},
			);

			await assert.rejects(resources.dispose(), (error) => error === orderersError);
		});
	});
});
