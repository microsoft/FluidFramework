/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { Deferred } from "@fluidframework/common-utils";
import * as sinon from "sinon";

import { MemFsManagerFactory } from "../utils";
import { createGitDirectoryDiscoveryView } from "../utils/gitDirectoryDiscovery";

describe("git directory discovery view", () => {
	afterEach(() => sinon.restore());

	it("reuses a confirmed exact-root directory without caching other storage stats", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.mkdir("/repo/objects", { recursive: true });
		const stat = sinon.spy(fs.promises, "stat");
		const view = createGitDirectoryDiscoveryView(fs, "/repo");

		assert((await view.promises.stat("/repo")).isDirectory());
		assert((await view.promises.stat("/repo")).isDirectory());
		assert.strictEqual(stat.callCount, 1);
		await view.promises.stat("/repo/objects");
		await view.promises.stat("/repo/objects");
		await view.promises.stat("/repo", { bigint: true });
		await view.promises.stat("/repo", { bigint: true });
		await fs.promises.stat("/repo");
		await fs.promises.stat("/repo");
		assert.strictEqual(stat.callCount, 7);
	});

	it("invalidates root discovery when the Git view removes and recreates the root", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.mkdir("/repo");
		const stat = sinon.spy(fs.promises, "stat");
		const view = createGitDirectoryDiscoveryView(fs, "/repo");
		assert((await view.promises.stat("/repo")).isDirectory());

		await view.promises.rmdir("/repo");
		await assert.rejects(view.promises.stat("/repo"), { code: "ENOENT" });
		await view.promises.mkdir("/repo");
		assert((await view.promises.stat("/repo")).isDirectory());
		assert.strictEqual(stat.callCount, 3);
	});

	it("shares concurrent root reads and keeps the confirmed result", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.mkdir("/repo");
		const originalStat = fs.promises.stat.bind(fs.promises);
		const gate = new Deferred<void>();
		const stat = sinon.stub(fs.promises, "stat").callsFake(async (...args) => {
			await gate.promise;
			return originalStat(...args);
		});
		const view = createGitDirectoryDiscoveryView(fs, "/repo");
		const requests = Array.from({ length: 8 }, async () => view.promises.stat("/repo"));
		assert.strictEqual(stat.callCount, 1);
		gate.resolve();
		for (const result of await Promise.all(requests)) {
			assert(result.isDirectory());
		}
		await view.promises.stat("/repo");
		assert.strictEqual(stat.callCount, 1);
	});

	it("retries missing roots and permission errors instead of retaining failures", async () => {
		const fs = new MemFsManagerFactory().create();
		const originalStat = fs.promises.stat.bind(fs.promises);
		const permissionError = Object.assign(new Error("denied"), { code: "EACCES" });
		const stat = sinon.stub(fs.promises, "stat").callsFake(originalStat);
		const view = createGitDirectoryDiscoveryView(fs, "/repo");
		await assert.rejects(view.promises.stat("/repo"), { code: "ENOENT" });
		await assert.rejects(view.promises.stat("/repo"), { code: "ENOENT" });
		assert.strictEqual(stat.callCount, 2);

		await fs.promises.mkdir("/repo");
		stat.onCall(2).rejects(permissionError);
		stat.onCall(3).rejects(permissionError);
		await assert.rejects(view.promises.stat("/repo"), (error) => error === permissionError);
		await assert.rejects(view.promises.stat("/repo"), (error) => error === permissionError);
		assert((await view.promises.stat("/repo")).isDirectory());
		await view.promises.stat("/repo");
		assert.strictEqual(stat.callCount, 5);
	});

	it("does not retain directory-pointer file results or contents", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.writeFile("/repo", "gitdir: /first\n");
		const stat = sinon.spy(fs.promises, "stat");
		const view = createGitDirectoryDiscoveryView(fs, "/repo");
		assert((await view.promises.stat("/repo")).isFile());
		assert.strictEqual(await view.promises.readFile("/repo", "utf8"), "gitdir: /first\n");
		await fs.promises.writeFile("/repo", "gitdir: /second\n");
		assert((await view.promises.stat("/repo")).isFile());
		assert.strictEqual(await view.promises.readFile("/repo", "utf8"), "gitdir: /second\n");
		assert.strictEqual(stat.callCount, 2);
	});

	it("isolates separate request views and repository roots", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.mkdir("/repo");
		await fs.promises.mkdir("/other");
		const stat = sinon.spy(fs.promises, "stat");
		const first = createGitDirectoryDiscoveryView(fs, "/repo");
		const nextRequest = createGitDirectoryDiscoveryView(fs, "/repo");
		const other = createGitDirectoryDiscoveryView(fs, "/other");
		await first.promises.stat("/repo");
		await nextRequest.promises.stat("/repo");
		await other.promises.stat("/other");
		await first.promises.stat("/repo");
		await other.promises.stat("/other");
		assert.strictEqual(stat.callCount, 3);
		await first.promises.stat("/other");
		await first.promises.stat("/other");
		assert.strictEqual(stat.callCount, 5);
	});

	it("does not let an older pending stat survive an observed ancestor deletion", async () => {
		const fs = new MemFsManagerFactory().create();
		await fs.promises.mkdir("/parent/repo", { recursive: true });
		const originalStat = fs.promises.stat.bind(fs.promises);
		const oldResult = await originalStat("/parent/repo");
		const gate = new Deferred<void>();
		const stat = sinon.stub(fs.promises, "stat").callsFake(originalStat);
		stat.onFirstCall().callsFake(async () => {
			await gate.promise;
			return oldResult;
		});
		const view = createGitDirectoryDiscoveryView(fs, "/parent/repo");
		const pending = view.promises.stat("/parent/repo");
		await view.promises.rm("/parent", { recursive: true });
		await assert.rejects(view.promises.stat("/parent/repo"), { code: "ENOENT" });
		gate.resolve();
		assert((await pending).isDirectory());
		await assert.rejects(view.promises.stat("/parent/repo"), { code: "ENOENT" });
		await fs.promises.mkdir("/parent/repo", { recursive: true });
		assert((await view.promises.stat("/parent/repo")).isDirectory());
		assert.strictEqual(stat.callCount, 4);
	});
});
