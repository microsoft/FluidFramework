/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";

import express from "express";
import { Provider } from "nconf";

import { create } from "../routes/storage";
import { gitFs } from "../routes/storage/gitFs";

async function withOtherProcess(
	directory: string,
	run: (url: string) => Promise<void>,
	useRename: boolean,
): Promise<void> {
	const child = spawn(
		process.execPath,
		[
			"-e",
			`
			const { createRequire } = require("node:module");
			const fromStorage = createRequire(process.argv[2]);
			const express = fromStorage("express");
			const { Provider } = fromStorage("nconf");
			if (process.argv[3] === "rename") {
				require("node:fs").promises.link = async () => {
					throw Object.assign(new Error("unsupported link"), { code: "ENOTSUP" });
				};
			}
			const app = express();
			app.use(express.json());
			app.use(fromStorage(process.argv[2]).create(new Provider().defaults({ storage: process.argv[1] })));
			const server = app.listen(0, () => process.send(server.address().port));
			process.on("message", () => server.close(() => process.disconnect()));
			`,
			directory,
			require.resolve("../routes/storage"),
			useRename ? "rename" : "link",
		],
		{ stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exited = once(child, "exit");
	try {
		const [port] = await Promise.race([
			once(child, "message"),
			exited.then(() => {
				throw new Error(`Storage child exited before listening: ${stderr}`);
			}),
		]);
		assert.equal(typeof port, "number");
		await run(`http://127.0.0.1:${port}/repos/tinylicious/git`);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.send("stop");
		}
		await exited;
	}
}

describe("Tinylicious", () => {
	describe("Git objects", function () {
		this.timeout(10000);
		let directory: string;
		let server: Server;
		let repoUrl: string;
		let url: string;

		const post = async (type: string, body: unknown, baseUrl = url): Promise<Response> =>
			fetch(`${baseUrl}/${type}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const postJson = async (type: string, body: unknown): Promise<{ sha: string }> => {
			const response = await post(type, body);
			assert.equal(response.status, 201);
			return (await response.json()) as { sha: string };
		};
		const objectPath = (sha: string): string =>
			path.join(directory, "tinylicious", ".git", "objects", sha.slice(0, 2), sha.slice(2));

		const createContentSummary = async () => {
			const blob = await postJson("blobs", { content: "contents", encoding: "utf-8" });
			const protocol = await postJson("trees", {
				tree: [{ path: "attributes", mode: "100644", type: "blob", sha: blob.sha }],
			});
			const unrelated = await postJson("trees", {
				tree: [{ path: "other", mode: "100644", type: "blob", sha: blob.sha }],
			});
			const root = await postJson("trees", {
				tree: [
					{ path: ".protocol", mode: "040000", type: "tree", sha: protocol.sha },
					{ path: ".other", mode: "040000", type: "tree", sha: unrelated.sha },
				],
			});
			const commit = await postJson("commits", {
				tree: root.sha,
				parents: [],
				message: "summary",
				author: {
					name: "test",
					email: "test@example.com",
					date: "2020-01-01T00:00:00.000Z",
				},
			});
			await postJson("refs", { ref: "refs/heads/content-doc", sha: commit.sha });
			return { blob, root, commit, unrelated };
		};

		beforeEach(async () => {
			directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tinylicious-git-"));
			const app = express();
			app.use(express.json());
			app.use(create(new Provider().defaults({ storage: directory })));
			server = app.listen(0);
			await once(server, "listening");
			const address = server.address();
			assert(address !== null && typeof address !== "string");
			repoUrl = `http://127.0.0.1:${address.port}/repos/tinylicious`;
			url = `${repoUrl}/git`;
		});

		afterEach(async () => {
			mock.restoreAll();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
			await fs.promises.rm(directory, { recursive: true, force: true });
		});

		for (const useRename of [false, true]) {
			for (const type of ["blobs", "trees", "commits"]) {
				it(`publishes complete ${type} via ${
					useRename ? "rename" : "link"
				} while identical and unrelated HTTP operations continue`, async () => {
					if (useRename) {
						mock.method(fs.promises, "link", async () => {
							throw Object.assign(new Error("unsupported link"), { code: "ENOTSUP" });
						});
					}
					const blobParams = { content: "payload", encoding: "utf-8" };
					const blob = await postJson("blobs", blobParams);
					const treeParams = {
						tree: [{ path: "value", mode: "100644", type: "blob", sha: blob.sha }],
					};
					const tree = await postJson("trees", treeParams);
					const params =
						type === "blobs"
							? blobParams
							: type === "trees"
							? treeParams
							: {
									tree: tree.sha,
									parents: [],
									message: "summary",
									author: {
										name: "test",
										email: "test@example.com",
										date: "2020-01-01T00:00:00.000Z",
									},
							  };
					const expected = await postJson(type, params);
					const expectedRead: unknown = await (
						await fetch(`${url}/${type}/${expected.sha}`)
					).json();
					const filename = objectPath(expected.sha);
					const bytes = await fs.promises.readFile(filename);
					await fs.promises.unlink(filename);

					let release!: () => void;
					const gate = new Promise<void>((resolve) => {
						release = resolve;
					});
					let signalOpened!: () => void;
					const opened = new Promise<void>((resolve) => {
						signalOpened = resolve;
					});
					const writeFile = fs.promises.writeFile;
					let paused = false;
					mock.method(
						fs.promises,
						"writeFile",
						async (...args: Parameters<typeof writeFile>) => {
							const [file, data, options] = args;
							if (!paused && data instanceof Uint8Array && bytes.equals(data)) {
								paused = true;
								// Model the write after opening its destination but before writing bytes.
								const handle =
									typeof file === "string"
										? await fs.promises.open(file, "w")
										: file;
								signalOpened();
								await gate;
								try {
									await writeFile(handle, data, options);
								} finally {
									if (typeof file === "string") {
										assert(typeof handle === "object" && "close" in handle);
										await handle.close();
									}
								}
								return;
							}
							await writeFile(...args);
						},
					);

					const first = post(type, params);
					try {
						await opened;
						const unrelated = await post("blobs", {
							content: `unrelated-${type}`,
							encoding: "utf-8",
						});
						assert.equal(unrelated.status, 201);
						await unrelated.json();

						const publishSecond = async (baseUrl: string): Promise<void> => {
							const second = await post(type, params, baseUrl);
							assert.equal(second.status, 201);
							assert.deepEqual(await second.json(), expected);
							const read = await fetch(`${baseUrl}/${type}/${expected.sha}`);
							assert.equal(read.status, 200);
							assert.deepEqual(await read.json(), expectedRead);
						};
						if (type === "trees") {
							await withOtherProcess(directory, publishSecond, useRename);
						} else {
							await publishSecond(url);
						}
						const read = await fetch(`${url}/${type}/${expected.sha}`);
						assert.equal(read.status, 200);
						assert.deepEqual(await read.json(), expectedRead);
					} finally {
						release();
						const completed = await first;
						assert.equal(completed.status, 201);
						assert.deepEqual(await completed.json(), expected);
					}
					assert.deepEqual(await fs.promises.readdir(path.dirname(filename)), [
						expected.sha.slice(2),
					]);
				});
			}
		}

		it("reports HTTP write failures without publishing or leaving a temporary object", async () => {
			const error = Object.assign(new Error("object write failed"), { code: "EIO" });
			const writeFile = fs.promises.writeFile;
			mock.method(fs.promises, "writeFile", async (...args: Parameters<typeof writeFile>) => {
				await writeFile(args[0], Buffer.from("partial"));
				throw error;
			});

			const response = await post("blobs", { content: "failed", encoding: "utf-8" });
			assert.equal(response.status, 400);
			const body = (await response.json()) as { code: string };
			assert.equal(body.code, "EIO");
			const objects = path.join(directory, "tinylicious", ".git", "objects");
			for (const prefix of await fs.promises.readdir(objects)) {
				assert.deepEqual(await fs.promises.readdir(path.join(objects, prefix)), []);
			}
		});

		for (const code of ["EIO", "ENOSPC"]) {
			it(`propagates ${code} without falling back and removes its temporary object`, async () => {
				const filename = objectPath("a".repeat(40));
				await fs.promises.mkdir(path.dirname(filename), { recursive: true });
				const error = Object.assign(new Error("link failed"), { code });
				const rename = mock.method(fs.promises, "rename");
				mock.method(fs.promises, "link", async () => {
					throw error;
				});

				await assert.rejects(
					gitFs.promises.writeFile(filename, Buffer.from("object")),
					(failure) => failure === error,
				);
				assert.deepEqual(await fs.promises.readdir(path.dirname(filename)), []);
				assert.equal(rename.mock.callCount(), 0);
			});
		}

		it("accepts a complete object published during a failed fallback rename", async () => {
			const filename = objectPath("c".repeat(40));
			await fs.promises.mkdir(path.dirname(filename), { recursive: true });
			mock.method(fs.promises, "link", async () => {
				throw Object.assign(new Error("unsupported link"), { code: "EPERM" });
			});
			mock.method(fs.promises, "rename", async () => {
				await fs.promises.writeFile(filename, Buffer.from("complete"));
				throw Object.assign(new Error("destination in use"), { code: "EBUSY" });
			});

			await gitFs.promises.writeFile(filename, Buffer.from("complete"));

			assert.equal((await fs.promises.readFile(filename)).toString(), "complete");
			assert.deepEqual(await fs.promises.readdir(path.dirname(filename)), [
				path.basename(filename),
			]);
		});

		it("reports fallback rename failure when no complete object was published", async () => {
			const filename = objectPath("d".repeat(40));
			await fs.promises.mkdir(path.dirname(filename), { recursive: true });
			const error = Object.assign(new Error("rename failed"), { code: "EBUSY" });
			mock.method(fs.promises, "link", async () => {
				throw Object.assign(new Error("unsupported link"), { code: "EXDEV" });
			});
			mock.method(fs.promises, "rename", async () => {
				throw error;
			});

			await assert.rejects(
				gitFs.promises.writeFile(filename, Buffer.from("object")),
				(failure) => failure === error,
			);
			assert.deepEqual(await fs.promises.readdir(path.dirname(filename)), []);
		});

		it("reports temporary-file cleanup failures instead of reporting success", async () => {
			const filename = objectPath("b".repeat(40));
			await fs.promises.mkdir(path.dirname(filename), { recursive: true });
			const error = Object.assign(new Error("unlink failed"), { code: "EACCES" });
			mock.method(fs.promises, "unlink", async () => {
				throw error;
			});

			await assert.rejects(
				gitFs.promises.writeFile(filename, Buffer.from("object")),
				(failure) => failure === error,
			);
			assert.equal((await fs.promises.readFile(filename)).toString(), "object");
		});

		it("updates a ref whose path ends like a loose object path", async () => {
			const first = await postJson("blobs", { content: "first", encoding: "utf-8" });
			const second = await postJson("blobs", { content: "second", encoding: "utf-8" });
			const ref = `heads/objects/aa/${"b".repeat(38)}`;
			await postJson("refs", { ref: `refs/${ref}`, sha: first.sha });

			const update = await fetch(`${url}/refs/${ref}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sha: second.sha, force: true }),
			});
			assert.equal(update.status, 200);
			await update.json();
			const read = await fetch(`${url}/refs/${ref}`);
			assert.equal(read.status, 200);
			assert.equal(
				((await read.json()) as { object: { sha: string } }).object.sha,
				second.sha,
			);
		});

		it("resolves contents without reading unrelated trees for tree, commit, and branch refs", async () => {
			const { blob, root, commit, unrelated } = await createContentSummary();
			const readFile = mock.method(gitFs.promises, "readFile");
			const contentsUrl = `${repoUrl}/contents/.protocol/attributes`;

			for (const ref of [root.sha, commit.sha, "content-doc"]) {
				const response = await fetch(`${contentsUrl}?ref=${ref}`);
				assert.equal(response.status, 200);
				assert.deepEqual(await response.json(), {
					url: "",
					sha: blob.sha,
					size: 8,
					content: Buffer.from("contents").toString("base64"),
					encoding: "base64",
				});
			}
			const wasRead = (sha: string): boolean =>
				readFile.mock.calls.some(
					(call) =>
						typeof call.arguments[0] === "string" &&
						path.normalize(call.arguments[0]) === objectPath(sha),
				);
			assert(wasRead(root.sha), "contents lookup must read the root tree");
			assert(!wasRead(unrelated.sha), "contents lookup must not read an unrelated subtree");
		});

		it("preserves empty-200 missing contents and invalid-object errors", async () => {
			const { commit } = await createContentSummary();
			const contentsUrl = `${repoUrl}/contents`;
			for (const missing of [
				"",
				"missing",
				".protocol/missing",
				".protocol/attributes/child",
				".protocol//attributes",
				".protocol/attributes/",
			]) {
				const response = await fetch(`${contentsUrl}/${missing}?ref=${commit.sha}`);
				assert.equal(response.status, 200, missing);
				assert.equal(await response.text(), "", missing);
			}
			for (const ref of ["missing-ref", ""]) {
				const missingRef = await fetch(`${contentsUrl}/.protocol/attributes?ref=${ref}`);
				assert.equal(missingRef.status, 200, ref);
				assert.equal(await missingRef.text(), "", ref);
			}
			for (const [filepath, ref, code] of [
				[".protocol", commit.sha, "ObjectTypeError"],
				[".protocol/attributes", "0".repeat(40), "NotFoundError"],
			]) {
				const response = await fetch(`${contentsUrl}/${filepath}?ref=${ref}`);
				assert.equal(response.status, 400, filepath);
				assert.equal(((await response.json()) as { code: string }).code, code, filepath);
			}
		});
	});
});
