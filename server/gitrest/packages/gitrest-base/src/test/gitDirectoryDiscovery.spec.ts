/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import * as sinon from "sinon";

import { MemFsManagerFactory } from "../utils";
import { createGitDirectoryDiscoveryView } from "../utils/gitDirectoryDiscovery";

describe("git directory discovery view", () => {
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
});
