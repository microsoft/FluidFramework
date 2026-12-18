/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import assert from "node:assert";
import type { Request } from "express";
import express from "express";
import { Provider } from "nconf";
import request from "supertest";
import { NetworkError } from "@fluidframework/server-services-client";
import { NullExternalStorageManager } from "../externalStorageManager";
import { create as createSummaryRoutes } from "../routes/summaries";
import {
	Constants,
	getFilesystemManagerFactory,
	getRepoManagerParamsFromRequest,
	getRepoManagerFromWriteAPI,
	getRepositoryRoot,
	getRepoPath,
	MemFsManagerFactory,
	IsomorphicGitManagerFactory,
	type IRepositoryManagerFactory,
	parseStorageRoutingId,
	sizeof,
} from "../utils";

describe("helpers", () => {
	describe("per-document write creation", () => {
		it("preserves a missing durable container error for an ordinary write", async () => {
			const failure = new NetworkError(404, "Missing");
			const factory = new IsomorphicGitManagerFactory(
				{ useRepoOwner: false, baseDir: "/" },
				{ defaultFileSystemManagerFactory: new MemFsManagerFactory() },
				new NullExternalStorageManager(),
				true,
			);
			await assert.rejects(
				getRepoManagerFromWriteAPI(
					{
						open: async () => {
							throw failure;
						},
						create: (params) => factory.create(params),
					},
					{
						repoOwner: "owner",
						repoName: "tenant",
						storageRoutingId: { tenantId: "tenant", documentId: "document" },
					},
					true,
				),
				(error: unknown) => error === failure,
			);
		});

		for (const missingStatus of [400, 404]) {
			it(`creates content for ${
				missingStatus === 404 ? "initial" : "legacy"
			} missing storage with ${missingStatus}`, async () => {
				const inner = new IsomorphicGitManagerFactory(
					{ useRepoOwner: false, baseDir: "/" },
					{ defaultFileSystemManagerFactory: new MemFsManagerFactory() },
					new NullExternalStorageManager(),
					true,
				);
				const repository = await getRepoManagerFromWriteAPI(
					{
						open: async () => {
							throw new NetworkError(missingStatus, "Missing");
						},
						create: async (params) => inner.create(params),
					},
					{
						repoOwner: "owner",
						repoName: "tenant",
						storageRoutingId: { tenantId: "tenant", documentId: "document" },
					},
					true,
					false,
					missingStatus === 404,
				);
				const blob = await repository.createBlob({ content: "new", encoding: "utf-8" });
				assert.strictEqual((await repository.getBlob(blob.sha)).content, "bmV3");
			});
		}
		for (const status of [403, 409, 503]) {
			it(`does not create after an ownership or dependency failure ${status}`, async () => {
				const failure = new NetworkError(status, "Denied");
				await assert.rejects(
					getRepoManagerFromWriteAPI(
						{
							open: async () => {
								throw failure;
							},
							create: async () => {
								throw new Error("Unexpected creation");
							},
						},
						{ repoOwner: "owner", repoName: "tenant" },
						true,
					),
					(error: unknown) => error === failure,
				);
			});
		}
		for (const ephemeral of [true, false]) {
			it(`preserves missing-storage failure outside durable per-document writes, ephemeral=${ephemeral}`, async () => {
				const failure = new NetworkError(404, "Missing");
				await assert.rejects(
					getRepoManagerFromWriteAPI(
						{
							open: async () => {
								throw failure;
							},
							create: async () => {
								throw new Error("Unexpected creation");
							},
						},
						{ repoOwner: "owner", repoName: "tenant", isEphemeralContainer: ephemeral },
						ephemeral,
						false,
						true,
					),
					(error: unknown) => error === failure,
				);
			});
		}

		for (const optimized of [false, true]) {
			it(`creates an initial durable summary after missing storage, optimized=${optimized}`, async () => {
				const fileSystem = new MemFsManagerFactory();
				const factory = new IsomorphicGitManagerFactory(
					{ useRepoOwner: false, baseDir: "/" },
					{ defaultFileSystemManagerFactory: fileSystem },
					new NullExternalStorageManager(),
					true,
				);
				const config = new Provider({}).use("memory").defaults({
					git: { repoPerDocEnabled: true, enableOptimizedInitialSummary: optimized },
				});
				const api = request(
					express()
						.use(express.json())
						.use(
							createSummaryRoutes(
								config,
								{ defaultFileSystemManagerFactory: fileSystem },
								{
									open: async () => {
										throw new NetworkError(404, "Missing");
									},
									create: (params) => factory.create(params),
								},
							),
						),
				);
				const response = await api
					.post("/repos/owner/tenant/git/summaries?initial=true")
					.set(Constants.StorageRoutingIdHeader, "tenant:document")
					.send({ type: "container", sequenceNumber: 0, entries: [], message: "Initial" })
					.expect(201);
				const repository = await factory.open({
					repoOwner: "owner",
					repoName: "tenant",
					storageRoutingId: { tenantId: "tenant", documentId: "document" },
				});
				assert.strictEqual(
					(await repository.getCommit(response.body.id)).sha,
					response.body.id,
				);
			});
		}
	});

	describe("filesystem selection", () => {
		const durable = new MemFsManagerFactory();
		const ephemeral = new MemFsManagerFactory();

		it("selects only the dedicated ephemeral filesystem for ephemeral requests", () => {
			assert.strictEqual(
				getFilesystemManagerFactory(
					{
						defaultFileSystemManagerFactory: durable,
						ephemeralFileSystemManagerFactory: ephemeral,
					},
					true,
				),
				ephemeral,
			);
		});

		it("preserves durable filesystem selection without an ephemeral factory", () => {
			assert.strictEqual(
				getFilesystemManagerFactory({ defaultFileSystemManagerFactory: durable }, false),
				durable,
			);
		});

		it("fails closed when the ephemeral filesystem is unavailable", () => {
			assert.throws(
				() =>
					getFilesystemManagerFactory({ defaultFileSystemManagerFactory: durable }, true),
				{ name: "NetworkError", code: 503, canRetry: false },
			);
		});
	});

	describe("getRepoPath", () => {
		it("builds a path from valid components", () => {
			assert.strictEqual(getRepoPath("tenant", "doc"), "tenant/doc");
			assert.strictEqual(getRepoPath("tenant", "doc", "owner"), "owner/tenant/doc");
			assert.strictEqual(getRepoPath("tenant"), "tenant");
		});
		it("rejects a bare upward traversal in documentId", () => {
			// Regression: `parse("..").dir` is "", so the previous check let ".." through.
			assert.throws(() => getRepoPath("tenant", ".."), /Invalid repo name \(documentId\)/);
		});
		it("rejects a bare upward traversal in tenantId", () => {
			assert.throws(() => getRepoPath("..", "doc"), /Invalid repo name \(tenantId\)/);
		});
		it("rejects a bare upward traversal in owner", () => {
			assert.throws(() => getRepoPath("tenant", "doc", ".."), /Invalid repo owner/);
		});
		it("rejects a current-directory reference", () => {
			assert.throws(() => getRepoPath("tenant", "."), /Invalid repo name \(documentId\)/);
		});
		it("rejects separators in components", () => {
			assert.throws(() => getRepoPath("tenant", "a/b"), /Invalid repo name \(documentId\)/);
			assert.throws(() => getRepoPath("tenant", "a\\b"), /Invalid repo name \(documentId\)/);
			assert.throws(() => getRepoPath("tenant", "../x"), /Invalid repo name \(documentId\)/);
		});
		it("rejects absolute paths", () => {
			assert.throws(() => getRepoPath("tenant", "/etc"), /Invalid repo name \(documentId\)/);
		});
		it("rejects Windows-style absolute paths", () => {
			assert.throws(() => getRepoPath("tenant", "\\etc"), /Invalid repo name \(documentId\)/);
			assert.throws(
				() => getRepoPath("tenant", "C:\\etc"),
				/Invalid repo name \(documentId\)/,
			);
			assert.throws(() => getRepoPath("C:\\etc", "doc"), /Invalid repo name \(tenantId\)/);
		});
		it("rejects an empty tenantId", () => {
			assert.throws(() => getRepoPath(""), /Invalid repo name \(tenantId\)/);
		});
		it("rejects pattern characters in components", () => {
			for (const value of ["a*", "a*b", "a?", "[a]", "a]"]) {
				assert.throws(
					() => getRepoPath("tenant", value),
					/Invalid repo name \(documentId\)/,
				);
				assert.throws(() => getRepoPath(value, "doc"), /Invalid repo name \(tenantId\)/);
				assert.throws(() => getRepoPath("tenant", "doc", value), /Invalid repo owner/);
			}
		});
	});

	describe("authorized repository root", () => {
		const physicalContainerName = "pd2-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

		function createRequest(headers: Record<string, string | undefined>): Request {
			return {
				params: {
					owner: "owner",
					repo: "repository",
				},
				get: (name: string) => headers[name],
			} as unknown as Request;
		}

		it("uses an authorized physical container when all proof headers are valid", () => {
			const params = getRepoManagerParamsFromRequest(
				createRequest({
					[Constants.StorageRoutingIdHeader]: "tenant:document",
					[Constants.DocumentContainerNameHeader]: physicalContainerName,
					[Constants.DocumentStorageLayoutHeader]: "v2",
					[Constants.DocumentLifecycleVersionHeader]: "generation-1",
				}),
			);

			assert.strictEqual(getRepositoryRoot(params), `${physicalContainerName}/document`);
			assert.deepStrictEqual(params.fileSystemManagerParams, {
				storageName: undefined,
				simplifiedCustomData: undefined,
				physicalContainerName,
				storageLayoutVersion: "v2",
				storageLifecycleVersion: "generation-1",
			});
		});

		for (const invalidPhysicalContainerName of [
			"../victim",
			"victim/path",
			"victim\\path",
			"victim%2fpath",
			"victim%5cpath",
			"ab",
			"-victim",
			"victim-",
			"victim--container",
			"Victim",
		]) {
			it(`rejects invalid physical container ${invalidPhysicalContainerName}`, () => {
				assert.throws(
					() =>
						getRepositoryRoot(
							getRepoManagerParamsFromRequest(
								createRequest({
									[Constants.StorageRoutingIdHeader]: "tenant:document",
									[Constants.DocumentContainerNameHeader]:
										invalidPhysicalContainerName,
									[Constants.DocumentStorageLayoutHeader]: "v2",
									[Constants.DocumentLifecycleVersionHeader]: "generation-1",
								}),
							),
						),
					/Invalid physical container name/,
				);
			});
		}

		for (const testCase of [
			{
				name: "missing physical container",
				headers: {
					[Constants.DocumentStorageLayoutHeader]: "v2",
					[Constants.DocumentLifecycleVersionHeader]: "generation-1",
				},
			},
			{
				name: "missing storage layout",
				headers: {
					[Constants.DocumentContainerNameHeader]: physicalContainerName,
					[Constants.DocumentLifecycleVersionHeader]: "generation-1",
				},
			},
			{
				name: "invalid storage layout",
				headers: {
					[Constants.DocumentContainerNameHeader]: physicalContainerName,
					[Constants.DocumentStorageLayoutHeader]: "v3",
					[Constants.DocumentLifecycleVersionHeader]: "generation-1",
				},
			},
			{
				name: "missing lifecycle version",
				headers: {
					[Constants.DocumentContainerNameHeader]: physicalContainerName,
					[Constants.DocumentStorageLayoutHeader]: "v2",
				},
			},
		]) {
			it(`rejects ${testCase.name} proof headers`, () => {
				assert.throws(
					() =>
						getRepositoryRoot(
							getRepoManagerParamsFromRequest(
								createRequest({
									[Constants.StorageRoutingIdHeader]: "tenant:document",
									...testCase.headers,
								}),
							),
						),
					/Invalid document storage proof headers/,
				);
			});
		}

		it("preserves the tenant-qualified root when proof headers are absent", () => {
			const params = getRepoManagerParamsFromRequest(
				createRequest({
					[Constants.StorageRoutingIdHeader]: "tenant:document",
				}),
			);

			assert.strictEqual(getRepositoryRoot(params), "tenant/document");
		});
	});

	describe("parseStorageRoutingId", () => {
		it("parses a tenant ID and document ID", () => {
			assert.deepStrictEqual(parseStorageRoutingId("tenant:document"), {
				tenantId: "tenant",
				documentId: "document",
			});
		});

		for (const value of [undefined, ""]) {
			it(`returns undefined for missing value ${JSON.stringify(value)}`, () => {
				assert.strictEqual(parseStorageRoutingId(value), undefined);
			});
		}

		for (const value of [
			"tenant",
			"tenant:",
			":document",
			":",
			"tenant:document:extra",
			"tenant::document",
			"a:b:c:d",
			"tenant:document:",
		]) {
			it(`returns undefined for malformed value ${JSON.stringify(value)}`, () => {
				assert.strictEqual(parseStorageRoutingId(value), undefined);
			});
		}
	});

	describe("summary routes with malformed routing headers", () => {
		for (const repoPerDocEnabled of [false, true]) {
			const received: unknown[] = [];
			const repositoryAccess: IRepositoryManagerFactory = {
				open: async (params) => {
					received.push(params);
					throw new NetworkError(404, "Missing");
				},
				create: async (params) => {
					received.push(params);
					throw new NetworkError(404, "Missing");
				},
			};
			const api = request(
				express()
					.use(express.json())
					.use(
						createSummaryRoutes(
							new Provider({}).use("memory").defaults({ git: { repoPerDocEnabled } }),
							{ defaultFileSystemManagerFactory: new MemFsManagerFactory() },
							repositoryAccess,
						),
					),
			);

			it(`reaches storage for a well-formed header, repoPerDocEnabled=${repoPerDocEnabled}`, async () => {
				received.length = 0;
				await api
					.get("/repos/owner/tenant/git/summaries/latest")
					.set(Constants.StorageRoutingIdHeader, "tenant:document")
					.expect(404);
				assert.strictEqual(received.length, 1);
			});

			for (const header of ["tenant:document:extra", "tenant:", "tenant"]) {
				it(`rejects ${JSON.stringify(
					header,
				)}, repoPerDocEnabled=${repoPerDocEnabled}`, async () => {
					received.length = 0;
					await api
						.get("/repos/owner/tenant/git/summaries/latest")
						.set(Constants.StorageRoutingIdHeader, header)
						.expect(400);
					await api
						.post("/repos/owner/tenant/git/summaries")
						.set(Constants.StorageRoutingIdHeader, header)
						.send({ type: "container", sequenceNumber: 1, entries: [], message: "m" })
						.expect(400);
					await api
						.delete("/repos/owner/tenant/git/summaries")
						.set(Constants.StorageRoutingIdHeader, header)
						.expect(400);
					assert.deepStrictEqual(received, []);
				});
			}
		}
	});

	describe("sizeof", () => {
		const data = "Hello, World!";
		const dataSize = Buffer.byteLength(data, "utf8"); // 13 bytes

		it("should return correct size for string", () => {
			assert.strictEqual(sizeof(data), dataSize);
		});
		it("should return correct size for Buffer", () => {
			const buffer = Buffer.from(data, "utf8");
			assert.strictEqual(sizeof(buffer), dataSize);
		});
		it("should return correct size for ArrayBufferView", () => {
			const uint8Array = new Uint8Array(Buffer.from(data, "utf8"));
			assert.strictEqual(sizeof(uint8Array), dataSize);
		});
		it("should return correct size for Iterable string", () => {
			function* iterator() {
				for (const char of data) {
					yield char;
				}
			}
			const iterable = iterator();
			assert.strictEqual(sizeof(iterable), dataSize);
		});
		it("should return correct size for Iterable ArrayBufferView", () => {
			const uint8Array1 = new Uint8Array(Buffer.from(data.split(" ")[0], "utf8"));
			const uint8Array2 = new Uint8Array(Buffer.from(data.split(" ")[1], "utf8"));
			function* iterator() {
				yield uint8Array1;
				yield uint8Array2;
			}
			const iterable = iterator();
			assert.strictEqual(sizeof(iterable), dataSize - 1); // space is 1 byte
		});
	});
});
