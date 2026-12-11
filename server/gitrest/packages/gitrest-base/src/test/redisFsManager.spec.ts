/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { RedisFs, type RedisFsConfig } from "../utils/redisFs/redisFsManager";
import type { RedisParams } from "../utils/redisFs/redis";

import { TestRedisClientConnectionManagerWithInvalidation } from "./testRedisClientConnectionManagerWithInvalidation";

describe("RedisFs directory operations", () => {
	const redisParams = {
		enableHashmapRedisFs: false,
		enableRedisMetrics: false,
		redisApiMetricsSamplingPeriod: 0,
	} as unknown as RedisParams;
	const redisFsConfig: RedisFsConfig = {
		enableRedisFsMetrics: false,
		redisApiMetricsSamplingPeriod: 0,
		enableOptimizedStat: false,
	};
	let redisClientConnectionManager: TestRedisClientConnectionManagerWithInvalidation;
	let redisFs: RedisFs;

	async function writeTree(root: string): Promise<void> {
		await redisFs.mkdir(`${root}/objects`, { recursive: true });
		await redisFs.writeFile(`${root}/objects/file`, "content");
	}

	async function exists(filepath: string): Promise<boolean> {
		return (await redisFs.redisFsClient.peek(filepath)) !== -1;
	}

	async function listDirectory(dirpath: string): Promise<string[]> {
		const readdir = redisFs.readdir.bind(redisFs) as unknown as (
			path: string,
		) => Promise<string[]>;
		return readdir(dirpath);
	}

	beforeEach(() => {
		redisClientConnectionManager = new TestRedisClientConnectionManagerWithInvalidation();
		redisFs = new RedisFs(redisParams, redisFsConfig, redisClientConnectionManager);
	});

	afterEach(async () => {
		await redisFs.redisFsClient.delAll("");
		redisClientConnectionManager.invalidateRedisClient();
	});

	it("rm removes the directory and its contents", async () => {
		await writeTree("/root/a");

		await redisFs.rm("/root/a", { recursive: true });

		assert.strictEqual(await exists("/root/a"), false);
		assert.strictEqual(await exists("/root/a/objects"), false);
		assert.strictEqual(await exists("/root/a/objects/file"), false);
	});

	it("rm keeps directories whose names share a prefix", async () => {
		await writeTree("/root/a");
		await writeTree("/root/ab");
		await writeTree("/root/a-b");

		await redisFs.rm("/root/a", { recursive: true });

		assert.strictEqual(await exists("/root/a/objects/file"), false);
		assert.strictEqual(await exists("/root/ab"), true);
		assert.strictEqual(await exists("/root/ab/objects/file"), true);
		assert.strictEqual(await exists("/root/a-b"), true);
		assert.strictEqual(await exists("/root/a-b/objects/file"), true);
	});

	it("rm treats special characters in the path literally", async () => {
		await writeTree("/root/a");
		await writeTree("/root/b");
		await writeTree("/root/[ab]");

		await redisFs.rm("/root/[ab]", { recursive: true });
		await redisFs.rm("/root/?", { recursive: true });
		await redisFs.rm("/root/*", { recursive: true });

		assert.strictEqual(await exists("/root/[ab]/objects/file"), false);
		assert.strictEqual(await exists("/root/a/objects/file"), true);
		assert.strictEqual(await exists("/root/b/objects/file"), true);
	});

	it("rm with a trailing separator removes only the directory contents", async () => {
		await writeTree("/root/a");
		await writeTree("/root/ab");

		await redisFs.rm("/root/a/", { recursive: true });

		assert.strictEqual(await exists("/root/a/objects/file"), false);
		assert.strictEqual(await exists("/root/ab/objects/file"), true);
	});

	it("readdir lists only entries under the directory", async () => {
		await writeTree("/root/a");
		await writeTree("/root/ab");

		const entries = await listDirectory("/root/a");

		assert.deepStrictEqual(entries.sort(), [
			"/root/a",
			"/root/a/objects",
			"/root/a/objects/file",
		]);
	});

	it("readdir treats special characters in the path literally", async () => {
		await writeTree("/root/a");

		const entries = await listDirectory("/root/*");

		assert.deepStrictEqual(entries, []);
	});

	describe("with a hashmap per repository", () => {
		const rootDir = "/root/ab";

		beforeEach(() => {
			redisFs = new RedisFs(
				{ ...redisParams, enableHashmapRedisFs: true },
				redisFsConfig,
				redisClientConnectionManager,
				{ rootDir },
			);
		});

		it("rm keeps the repository when the path only shares a name prefix", async () => {
			await writeTree(rootDir);

			await redisFs.rm("/root/a", { recursive: true });
			await redisFs.rm("/root/a/", { recursive: true });

			assert.strictEqual(await exists(`${rootDir}/objects/file`), true);
		});

		it("rm removes the repository", async () => {
			await writeTree(rootDir);

			await redisFs.rm(rootDir, { recursive: true });

			assert.strictEqual(await exists(`${rootDir}/objects/file`), false);
		});
	});
});
