/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { TestRedisClientConnectionManagerWithInvalidation } from "./testRedisClientConnectionManagerWithInvalidation";
import { Redis, HashMapRedis } from "../utils/redisFs/redis";
import { RedisOptions } from "ioredis-mock";
import { strict as assert } from "assert";
import sinon from "sinon";

type GitRedisFileSystem = "redisfs" | "hashmap-redisfs";

function createRedisFs(
	fileSystem: string,
	redisClientConnectionManager: TestRedisClientConnectionManagerWithInvalidation,
): Redis | HashMapRedis {
	if (fileSystem === "hashmap-redisfs") {
		const key = "test";
		return new HashMapRedis(key, redisClientConnectionManager);
	} else {
		return new Redis(redisClientConnectionManager);
	}
}

const testFileSystems: GitRedisFileSystem[] = ["redisfs", "hashmap-redisfs"];
testFileSystems.forEach((fileSystem) => {
	describe(`RedisFs ${fileSystem} file system`, () => {
		let redis: Redis | HashMapRedis;
		const redisOptions: RedisOptions = {
			host: "localhost",
			port: 6379,
			connectTimeout: 10000,
			maxRetriesPerRequest: 20,
			enableAutoPipelining: false,
			enableOfflineQueue: true,
		};
		let redisClientConnectionManager: TestRedisClientConnectionManagerWithInvalidation;
		beforeEach(() => {
			redisClientConnectionManager = new TestRedisClientConnectionManagerWithInvalidation(
				redisOptions,
			);
			redis = createRedisFs(fileSystem, redisClientConnectionManager);
		});
		afterEach(async () => {
			sinon.restore();
			redisClientConnectionManager.invalidateRedisClient();
			await redis.delAll("");
		});
		function disconnectWithoutRecreation(): sinon.SinonFakeTimers {
			const clock = sinon.useFakeTimers();
			redisClientConnectionManager.invalidateRedisClient(false);
			// ioredis-mock continues to accept commands after disconnect().
			sinon
				.stub(redisClientConnectionManager, "getRedisClient")
				.throws(new Error("Redis disconnected"));
			return clock;
		}
		it("single key CRD operations should succeed", async () => {
			await assert.doesNotReject(async () => await redis.set("foo", "bar"));
			assert.strictEqual(await redis.get<string>("foo"), "bar");
			assert.notStrictEqual(await redis.peek("foo"), -1);
			assert.strictEqual(await redis.peek("foo"), 3);
			assert.strictEqual(await redis.del("foo"), true);
		});
		it("multi key CRD operations should succeed", async () => {
			const keyValuePairs = [
				{ key: "foo", value: "bar" },
				{ key: "foo1", value: "bar1" },
			];
			await assert.doesNotReject(async () => await redis.setMany(keyValuePairs));
			assert.strictEqual(await redis.get<string>("foo1"), "bar1");
			assert.deepStrictEqual(await redis.keysByPrefix("foo"), ["foo", "foo1"]);
			assert.strictEqual(await redis.delAll("foo"), true);
		});
		it("single key CRD operations should succeed with client invalidation", async () => {
			redisClientConnectionManager.invalidateRedisClient();
			await assert.doesNotReject(async () => await redis.set("foo", "bar"));
			redisClientConnectionManager.invalidateRedisClient();
			assert.strictEqual(await redis.get<string>("foo"), "bar");
			redisClientConnectionManager.invalidateRedisClient();
			assert.notStrictEqual(await redis.peek("foo"), -1);
			redisClientConnectionManager.invalidateRedisClient();
			assert.strictEqual(await redis.peek("foo"), 3);
			redisClientConnectionManager.invalidateRedisClient();
			assert.strictEqual(await redis.del("foo"), true);
		});
		it("multi key CRD operations should succeed with client invalidation", async () => {
			redisClientConnectionManager.invalidateRedisClient();
			const keyValuePairs = [
				{ key: "foo", value: "bar" },
				{ key: "foo1", value: "bar1" },
			];
			await assert.doesNotReject(async () => await redis.setMany(keyValuePairs));
			redisClientConnectionManager.invalidateRedisClient();
			assert.strictEqual(await redis.get<string>("foo1"), "bar1");
			redisClientConnectionManager.invalidateRedisClient();
			assert.deepStrictEqual(await redis.keysByPrefix("foo"), ["foo", "foo1"]);
			redisClientConnectionManager.invalidateRedisClient();
			assert.strictEqual(await redis.delAll("foo"), true);
		});
		it("single key CRD operations should not succeed without client recreation", async () => {
			const clock = disconnectWithoutRecreation();
			const failures = Promise.all([
				assert.rejects(async () => await redis.set("foo", "bar")),
				assert.rejects(async () => await redis.get<string>("foo")),
				assert.rejects(async () => await redis.peek("foo")),
				assert.rejects(async () => redis.peek("foo")),
				assert.rejects(async () => await redis.del("foo")),
			]);
			await clock.runAllAsync();
			await failures;
		});
		it("multi key CRD operations should not succeed without client recreation", async () => {
			const clock = disconnectWithoutRecreation();
			const keyValuePairs = [
				{ key: "foo", value: "bar" },
				{ key: "foo1", value: "bar1" },
			];
			const failures = Promise.all([
				assert.rejects(async () => await redis.setMany(keyValuePairs)),
				assert.rejects(async () => await redis.get<string>("foo1")),
				assert.rejects(async () => await redis.keysByPrefix("foo")),
				assert.rejects(async () => await redis.delAll("foo")),
			]);
			await clock.runAllAsync();
			await failures;
		});
	});
});

describe("HashMapRedis initialization", () => {
	let clock: sinon.SinonFakeTimers;
	let connectionManager: TestRedisClientConnectionManagerWithInvalidation;
	let client: ReturnType<TestRedisClientConnectionManagerWithInvalidation["getRedisClient"]>;
	let filesystem: HashMapRedis;

	beforeEach(() => {
		clock = sinon.useFakeTimers();
		connectionManager = new TestRedisClientConnectionManagerWithInvalidation();
		client = connectionManager.getRedisClient();
		filesystem = new HashMapRedis("test", connectionManager, {
			expireAfterSeconds: 300,
			enableHashmapRedisFs: true,
			enableRedisMetrics: false,
			redisApiMetricsSamplingPeriod: 0,
		});
	});

	afterEach(async () => {
		sinon.restore();
		await connectionManager.getRedisClient().flushall();
		await connectionManager.getRedisClient().quit();
	});

	it("shares initialization across writes and waits for expiration before storing data", async () => {
		const exists = sinon.spy(client, "exists");
		const originalExpire = client.expire.bind(client);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const expire = sinon.stub(client, "expire").callsFake(async (key, seconds) => {
			await gate;
			return originalExpire(key, seconds);
		});
		const writes = Promise.all([
			filesystem.set("test/a", "a"),
			filesystem.setMany([{ key: "test/b", value: "b" }]),
		]);
		await clock.tickAsync(0);
		assert.equal(exists.callCount, 1);
		assert.equal(expire.callCount, 1);
		assert.equal(await client.hget("fs:test", "/a"), null);
		assert.equal(await client.hget("fs:test", "/b"), null);
		release();
		await writes;
		assert.equal(await filesystem.get("test/a"), "a");
		assert.equal(await filesystem.get("test/b"), "b");
		assert.equal(await client.ttl("fs:test"), 300);
	});

	it("does not refresh an existing filesystem's expiration", async () => {
		await client.hset("fs:test", "", "");
		await client.expire("fs:test", 60);
		const expire = sinon.spy(client, "expire");
		await Promise.all([filesystem.set("test/a", 1), filesystem.set("test/b", 2)]);
		assert.equal(expire.called, false);
		assert.equal(await client.ttl("fs:test"), 60);
	});

	it("uses a replacement connection when the client changes during initialization", async () => {
		const originalHset = client.hset.bind(client);
		sinon.stub(client, "hset").callsFake(async (...args) => {
			const result = await originalHset(...args);
			connectionManager.invalidateRedisClient();
			return result;
		});
		const oldExpire = sinon.stub(client, "expire").rejects(new Error("Connection replaced"));
		const write = filesystem.set("test/a", 1);
		await clock.tickAsync(0);
		assert.equal(oldExpire.called, false);
		await write;
		assert.equal(await filesystem.get("test/a"), 1);
		assert((await connectionManager.getRedisClient().ttl("fs:test")) > 0);
	});

	it("retries expiration after creating the hash instead of accepting a persistent hash", async () => {
		const originalExpire = client.expire.bind(client);
		const expire = sinon.stub(client, "expire").callsFake(originalExpire);
		expire.onFirstCall().rejects(new Error("Temporary expiration failure"));
		const write = filesystem.set("test/a", 1);
		await clock.tickAsync(0);
		assert.equal(await client.hget("fs:test", "/a"), null);
		await clock.tickAsync(10_000);
		await write;
		assert.equal(expire.callCount, 2);
		assert((await client.ttl("fs:test")) > 0);
	});

	it("preserves an expiration that succeeded despite a lost response", async () => {
		const originalExpire = client.expire.bind(client);
		const expire = sinon.stub(client, "expire").callsFake(originalExpire);
		expire.onFirstCall().callsFake(async (key) => {
			await originalExpire(key, 60);
			throw new Error("Response lost");
		});
		const write = filesystem.set("test/a", 1);
		await clock.tickAsync(10_000);
		await write;
		assert.equal(expire.callCount, 1);
		const remaining = await client.ttl("fs:test");
		assert(remaining > 0 && remaining <= 60);
	});

	it("recreates a hash removed before its expiration is set", async () => {
		const originalExpire = client.expire.bind(client);
		const expire = sinon.stub(client, "expire").callsFake(originalExpire);
		expire.onFirstCall().callsFake(async (key) => {
			await client.del(key);
			return 0;
		});
		const write = filesystem.set("test/a", 1);
		await clock.tickAsync(10_000);
		await write;
		assert.equal(expire.callCount, 2);
		assert((await client.ttl("fs:test")) > 0);
		assert.equal(await filesystem.get("test/a"), 1);
	});

	it("rejects waiting writes on failure and permits a later retry", async () => {
		const expire = sinon.stub(client, "expire").rejects(new Error("Expiration unavailable"));
		const failures = [
			assert.rejects(filesystem.set("test/a", 1), /Expiration unavailable/),
			assert.rejects(filesystem.set("test/b", 2), /Expiration unavailable/),
		];
		await clock.runAllAsync();
		await Promise.all(failures);
		assert.equal(await client.hget("fs:test", "/a"), null);
		assert.equal(await client.hget("fs:test", "/b"), null);
		expire.restore();
		await filesystem.set("test/a", 3);
		assert.equal(await filesystem.get("test/a"), 3);
		assert((await client.ttl("fs:test")) > 0);
	});
});
