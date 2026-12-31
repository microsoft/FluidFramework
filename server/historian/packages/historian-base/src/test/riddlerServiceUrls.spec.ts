/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { ScopeType } from "@fluidframework/protocol-definitions";
import { BasicRestWrapper, generateToken } from "@fluidframework/server-services-client";
import { TestRedisClientConnectionManager } from "@fluidframework/server-test-utils";
import * as sinon from "sinon";

import { RedisTenantCache } from "../services/redisTenantCache";
import { RiddlerService } from "../services/riddlerService";

describe("RiddlerService tenant URLs", () => {
	const sandbox = sinon.createSandbox();
	const redisClientConnectionManager = new TestRedisClientConnectionManager();
	let service: RiddlerService;

	beforeEach(async () => {
		await redisClientConnectionManager.getRedisClient().flushall();
		service = new RiddlerService(
			"http://riddler",
			new RedisTenantCache(redisClientConnectionManager),
			3600,
		);
	});

	afterEach(() => sandbox.restore());

	for (const { tenantId, encodedTenantId } of [
		{ tenantId: "tenant-123", encodedTenantId: "tenant-123" },
		{
			tenantId: "tenant/part?key=value&other=1#fragment",
			encodedTenantId: "tenant%2Fpart%3Fkey%3Dvalue%26other%3D1%23fragment",
		},
		{ tenantId: "tenant%2Fpart", encodedTenantId: "tenant%252Fpart" },
		{ tenantId: "tenant%part", encodedTenantId: "tenant%25part" },
	]) {
		for (const includeDisabledTenant of [false, true]) {
			it(`encodes ${JSON.stringify(
				tenantId,
			)} with includeDisabledTenant=${includeDisabledTenant}`, async () => {
				const details = { id: tenantId };
				const get = sandbox.stub(BasicRestWrapper.prototype, "get").resolves(details);
				const post = sandbox.stub(BasicRestWrapper.prototype, "post").resolves();
				const token = generateToken(tenantId, "document", "tenant-key", [
					ScopeType.DocRead,
				]);

				assert.strictEqual(
					await service.getTenant(tenantId, token, includeDisabledTenant),
					details,
				);

				sinon.assert.calledOnce(get);
				sinon.assert.calledOnce(post);
				assert.deepStrictEqual(
					{ get: get.firstCall.args, post: post.firstCall.args },
					{
						get: [`/api/tenants/${encodedTenantId}`, { includeDisabledTenant }],
						post: [
							`/api/tenants/${encodedTenantId}/validate`,
							{ token },
							{ includeDisabledTenant },
						],
					},
				);
			});
		}
	}
});
