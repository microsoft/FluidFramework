/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "mocha";
import { GitRepo } from "../common/gitRepo.js";

describe("GitRepo", () => {
	let repoRoot: string;
	let gitRepo: GitRepo;

	before(() => {
		repoRoot = mkdtempSync(path.join(tmpdir(), "gitRepo-test-"));
		const git = (...args: string[]): void => {
			execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
		};
		git("init", "--quiet");
		mkdirSync(path.join(repoRoot, "dir with space"));
		writeFileSync(path.join(repoRoot, "dir with space", "file.txt"), "content");
		writeFileSync(path.join(repoRoot, "other.txt"), "content");
		git("add", ".");
		git(
			"-c",
			"user.name=test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"initial",
		);
		gitRepo = new GitRepo(repoRoot);
	});

	after(() => {
		rmSync(repoRoot, { recursive: true, force: true });
	});

	it("getFiles returns the files in a directory with a space in its name", async () => {
		const files = await gitRepo.getFiles("dir with space");
		assert.deepEqual(files, ["dir with space/file.txt"]);
	});

	it("getFiles returns all files when the directory is empty", async () => {
		const files = await gitRepo.getFiles("");
		assert.deepEqual(files.sort(), ["dir with space/file.txt", "other.txt"]);
	});

	it("getCurrentSha returns the SHA of HEAD", async () => {
		const sha = await gitRepo.getCurrentSha();
		assert.match(sha, /^[\da-f]{40}$/);
	});

	it("exec gives each argument to git without a shell", async () => {
		const result = await gitRepo.exec(["log", "-1", "--format=%s;$(echo x)"], "get log");
		assert.equal(result.trim(), "initial;$(echo x)");
	});
});
