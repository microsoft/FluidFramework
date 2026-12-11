/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import sinon from "sinon";
import { TestRedisClientConnectionManager } from "@fluidframework/server-test-utils";
import { ClientManager } from "../redisClientManager";

describe("Redis ClientManager", () => {
	const details = {
		mode: "write" as const,
		details: { capabilities: { interactive: true } },
		permission: [],
		user: { id: "test-user" },
		scopes: [],
	};
	let connectionManager: TestRedisClientConnectionManager;
	let clientManager: ClientManager;

	beforeEach(() => {
		connectionManager = new TestRedisClientConnectionManager();
		clientManager = new ClientManager(connectionManager);
	});

	afterEach(async () => {
		sinon.restore();
		const client = connectionManager.getRedisClient();
		await client.flushall();
		await client.quit();
	});

	it("counts clients without retrieving details and preserves full membership reads", async () => {
		const client = connectionManager.getRedisClient();
		sinon.stub(connectionManager, "getRedisClient").returns(client);
		const getDetails = sinon.spy(client, "hgetall");
		await clientManager.addClient("tenant", "document", "client", details);

		assert.equal(await clientManager.getClientCount("tenant", "document"), 1);
		assert.equal(getDetails.called, false);
		assert.deepEqual(await clientManager.getClients("tenant", "document"), [
			{ clientId: "client", client: details },
		]);
	});

	it("isolates counts by tenant and document and reflects removals", async () => {
		await clientManager.addClient("tenant", "document", "client", details);
		await clientManager.addClient("tenant", "other-document", "client", details);
		await clientManager.addClient("other-tenant", "document", "client", details);

		assert.equal(await clientManager.getClientCount("tenant", "document"), 1);
		await clientManager.removeClient("tenant", "document", "client");
		assert.equal(await clientManager.getClientCount("tenant", "document"), 0);
		assert.equal(await clientManager.getClientCount("tenant", "other-document"), 1);
		assert.equal(await clientManager.getClientCount("other-tenant", "document"), 1);
	});
});
