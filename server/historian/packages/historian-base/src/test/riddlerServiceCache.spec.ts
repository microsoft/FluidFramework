/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { ScopeType } from "@fluidframework/protocol-definitions";
import { BasicRestWrapper, NetworkError } from "@fluidframework/server-services-client";
import type { ITenantConfig } from "@fluidframework/server-services-core";
import { generateToken } from "@fluidframework/server-services-utils";
import { TestRedisClientConnectionManager } from "@fluidframework/server-test-utils";
import * as sinon from "sinon";

import { RedisTenantCache } from "../services/redisTenantCache";
import { RiddlerService } from "../services/riddlerService";
import { TestCache } from "./utils";

describe("RiddlerService cache categories", () => {
	const sandbox = sinon.createSandbox();
	const tenantId = "tenant-a";
	const maxTokenLifetimeSec = 3600;
	const tenant: ITenantConfig = {
		id: tenantId,
		storage: {
			historianUrl: "http://localhost",
			internalHistorianUrl: "http://localhost",
			url: "http://localhost",
			owner: "owner",
			repository: "repository",
			credentials: { user: "user", password: "password" },
		},
		orderer: { url: "http://localhost", type: "test" },
		customData: { storageName: "storage" },
		enablePrivateKeyAccess: false,
		enableSharedKeyAccess: true,
	};
	let redisClientConnectionManager: TestRedisClientConnectionManager;
	let cache: RedisTenantCache;
	let invalidTokenCache: TestCache;
	let service: RiddlerService;
	let token: string;
	let get: sinon.SinonStub;
	let post: sinon.SinonStub;

	beforeEach(async () => {
		sandbox.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
		redisClientConnectionManager = new TestRedisClientConnectionManager();
		await redisClientConnectionManager.getRedisClient().flushall();
		cache = new RedisTenantCache(redisClientConnectionManager, { expireAfterSeconds: 120 });
		invalidTokenCache = new TestCache();
		service = new RiddlerService(
			"http://localhost",
			cache,
			maxTokenLifetimeSec,
			invalidTokenCache,
		);
		token = generateToken(tenantId, "document", "test-key", [ScopeType.DocRead]);
		get = sandbox.stub(BasicRestWrapper.prototype, "get").resolves(tenant);
		post = sandbox.stub(BasicRestWrapper.prototype, "post").resolves();
	});

	afterEach(async () => {
		await redisClientConnectionManager.getRedisClient().flushall();
		sandbox.restore();
	});

	for (const firstCategory of ["tenant details", "verified token"]) {
		it(`keeps identical tenant and token text separate when caching ${firstCategory} first`, async () => {
			if (firstCategory === "tenant details") {
				assert.equal(await service.getTenantStorageName(token), "storage");
				assert.deepEqual(await service.getTenant(tenantId, token), tenant);
			} else {
				assert.deepEqual(await service.getTenant(tenantId, token), tenant);
				assert.equal(await service.getTenantStorageName(token), "storage");
			}

			assert.deepEqual(await service.getTenant(tenantId, token), tenant);
			assert.equal(await service.getTenantStorageName(token), "storage");
			assert.equal(
				await cache.get({ namespace: "tenantDetails", key: token }),
				JSON.stringify(tenant),
			);
			assert.equal(await cache.get({ namespace: "verifiedToken", key: token }), "");
			sinon.assert.calledTwice(get);
			sinon.assert.calledOnce(post);
		});
	}

	it("reuses tenant details and verified tokens across service instances", async () => {
		await service.getTenant(tenantId, token);
		const otherService = new RiddlerService("http://localhost", cache, maxTokenLifetimeSec);

		assert.deepEqual(await otherService.getTenant(tenantId, token), tenant);

		sinon.assert.calledOnce(get);
		sinon.assert.calledOnce(post);
	});

	it("requires verification when only an uncategorized cache entry exists", async () => {
		await cache.set(token, "");
		const error = new NetworkError(403, "Token rejected");
		post.rejects(error);

		await assert.rejects(service.getTenant(tenantId, token), (actual) => actual === error);

		sinon.assert.calledOnce(post);
	});

	it("requires verification when an uncategorized key includes the token category", async () => {
		await cache.set(`verifiedToken:${token}`, JSON.stringify(tenant));
		const error = new NetworkError(403, "Token rejected");
		post.rejects(error);

		await assert.rejects(service.getTenant(tenantId, token), (actual) => actual === error);

		sinon.assert.calledOnce(post);
	});

	it("fetches details when an uncategorized key includes the tenant-details category", async () => {
		await cache.set(
			`tenantDetails:${tenantId}`,
			JSON.stringify({ ...tenant, customData: { storageName: "other-storage" } }),
		);

		assert.equal(await service.getTenantStorageName(tenantId), "storage");

		sinon.assert.calledOnce(get);
	});

	it("deletes only the requested tenant details and verified token", async () => {
		const otherToken = generateToken(tenantId, "other-document", "test-key", [
			ScopeType.DocRead,
		]);
		await service.getTenant(tenantId, token);
		await service.getTenant("other-tenant", otherToken);
		await service.getTenantStorageName(token);
		await cache.set(tenantId, "legacy tenant");
		await cache.set(token, "legacy token");
		await cache.set(`tenantDetails:${tenantId}`, "category-named tenant");
		await cache.set(`verifiedToken:${token}`, "category-named token");

		assert.equal(await service.deleteFromCache(tenantId, token), true);
		assert.equal(await cache.get(tenantId), "legacy tenant");
		assert.equal(await cache.get(token), "legacy token");
		assert.equal(await cache.get(`tenantDetails:${tenantId}`), "category-named tenant");
		assert.equal(await cache.get(`verifiedToken:${token}`), "category-named token");
		get.resetHistory();
		post.resetHistory();

		await service.getTenant("other-tenant", otherToken);
		assert.equal(await service.getTenantStorageName(token), "storage");
		sinon.assert.notCalled(get);
		sinon.assert.notCalled(post);

		assert.deepEqual(await service.getTenant(tenantId, token), tenant);
		sinon.assert.calledOnce(get);
		sinon.assert.calledOnce(post);
	});

	it("deletes both categories when the tenant and token text are identical", async () => {
		await service.getTenant(token, token);

		assert.equal(await service.deleteFromCache(token, token), true);
		get.resetHistory();
		post.resetHistory();
		await service.getTenant(token, token);

		sinon.assert.calledOnce(get);
		sinon.assert.calledOnce(post);
	});

	for (const prefix of ["tenant", "custom:tenant"]) {
		it(`preserves expiry with cache prefix '${prefix}'`, async () => {
			const configuredCache = new RedisTenantCache(redisClientConnectionManager, {
				prefix,
				expireAfterSeconds: 120,
			});
			const configuredService = new RiddlerService(
				"http://localhost",
				configuredCache,
				maxTokenLifetimeSec,
			);
			await configuredService.getTenant(tenantId, token);
			const redis = redisClientConnectionManager.getRedisClient();

			assert.equal(await redis.ttl(`${prefix}-tenantDetails:${tenantId}`), 120);
			assert.equal(await redis.ttl(`${prefix}-verifiedToken:${token}`), 3420);
		});
	}

	it("keeps invalid-token cache entries authoritative over verified-token entries", async () => {
		await service.getTenant(tenantId, token);
		await invalidTokenCache.set(token, JSON.stringify({ code: 401, message: "Invalid token" }));

		await assert.rejects(
			service.getTenant(tenantId, token),
			(error) => error instanceof NetworkError && error.code === 401,
		);
		sinon.assert.calledOnce(post);
	});

	it("reuses invalid-token cache entries after a verification failure", async () => {
		const error = new NetworkError(403, "Token rejected");
		post.rejects(error);
		await assert.rejects(service.getTenant(tenantId, token), (actual) => actual === error);
		assert.equal(
			await invalidTokenCache.get(token),
			JSON.stringify({ code: 403, message: "Token rejected" }),
		);

		await assert.rejects(
			service.getTenant(tenantId, token),
			(actual) => actual instanceof NetworkError && actual.code === 403,
		);
		sinon.assert.calledOnce(post);
	});
});
