/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import type { ISummaryTree } from "@fluidframework/driver-definitions";
import {
	createMemoryService,
	type SeaBlobTreeHint,
	type SeaTreeId,
} from "@fluidframework/sea-typescript/internal";
import { SeaDocumentStorage, SeaSessionDriverClient } from "../index.js";
import { bytesToHex } from "../lifecycleHelpers.js";
import { readDirectory } from "../summaryCodec.js";

const summary: ISummaryTree = {
	type: 1,
	tree: {
		["__proto__"]: { type: 1, tree: { x: { type: 2, content: "proto" } } },
		constructor: { type: 1, tree: { x: { type: 2, content: "ctor" } } },
		toString: { type: 2, content: "string" },
	} as const,
};

describe("SEA snapshot layout", () => {
	for (const direct of [false, true]) {
		it(`preserves empty subtrees in ${direct ? "direct" : "projected"} reads and handles`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const client = new SeaSessionDriverClient(service.open, "clientSelected");
			const storage = new SeaDocumentStorage(client);
			try {
				const doc = await client.create();
				if (direct) await client.openDirectSession(doc, new Uint8Array());
				else await client.openSession(doc, new Uint8Array());
				const input: ISummaryTree = {
					type: 1,
					tree: {
						extra: {
							type: 1,
							tree: { x: { type: 1, tree: {} }, y: { type: 2, content: "y" } },
						},
					},
				};
				const root = await storage.uploadSummaryTree(input);
				const position = direct
					? await client.submitEvent(new Uint8Array(), undefined)
					: undefined;
				const id = await client.publishSnapshotRoot(undefined, position, root);
				if (direct) {
					await client.openDirectSession(doc, new Uint8Array());
					const opened = await client.loadDirectSnapshot();
					assert.ok(opened);
					assert.equal(opened.entries.length, 1);
					assert.deepEqual(opened.emptyDirectories, ["extra/x"]);
				}
				const tree = await storage.getSnapshotTree();
				assert.ok(tree?.trees.extra?.trees.x);
				const restored = await storage.downloadSummary({
					type: 3,
					handleType: 1,
					handle: bytesToHex(id),
				});
				assert.deepEqual(await storage.uploadSummaryTree(restored), root);
				if (!direct) {
					const context = {
						referenceSequenceNumber: 0,
						ackHandle: bytesToHex(id),
						proposalHandle: undefined,
					};
					client.stageSnapshotRoot = async (_parent, _at, digest) => digest;
					const alias = await storage.uploadSummaryWithContext(
						{
							type: 1,
							tree: { moved: { type: 3, handleType: 1, handle: "/extra/x" } },
						},
						context,
					);
					assert.ok(
						(await storage.getSnapshotTree({ id: alias, treeId: alias }))?.trees.moved,
					);
					await assert.rejects(
						storage.uploadSummaryWithContext(
							{
								type: 1,
								tree: {
									".app": {
										type: 1,
										tree: { ".protocol": { type: 3, handleType: 1, handle: "/extra" } },
									},
									".protocol": { type: 1, tree: { x: { type: 2, content: "conflict" } } },
								},
							},
							context,
						),
						/colliding/u,
					);
				}
			} finally {
				client.disconnect();
				await client.reconnect();
				service.close();
			}
		});
	}

	it("batches projected nested handles independently of cache retention and prefetch", async () => {
		const service = await createMemoryService({ environment: "node" });
		const widths: number[] = [];
		const client = new SeaSessionDriverClient(
			async (id, options) => {
				const session = await service.open(id, options);
				return {
					...session,
					getBlobTrees: (roots, hint) => {
						widths.push(roots.length);
						return session.getBlobTrees(roots, hint);
					},
				};
			},
			"clientSelected",
			{ contentCacheObjects: 0, loadingHint: { maxExtraItems: 0 } },
		);
		try {
			await client.openSession(await client.create(), new Uint8Array());
			const storage = new SeaDocumentStorage(client);
			await storage.uploadInitialSummary(summary);
			const parent = await client.latestSnapshot();
			assert.ok(parent);
			widths.length = 0;
			let digest: Uint8Array | undefined;
			client.stageSnapshotRoot = async (_expected, _position, root) => {
				digest = root;
				return root;
			};
			await storage.uploadSummaryWithContext(
				{
					type: 1,
					tree: {
						a: { type: 3, handleType: 2, handle: "/constructor/x" },
						b: { type: 3, handleType: 2, handle: "/__proto__/x" },
					},
				},
				{
					referenceSequenceNumber: 0,
					ackHandle: bytesToHex(parent.id),
					proposalHandle: undefined,
				},
			);
			assert.deepEqual(widths, [1, 1, 2, 2], "wrapper, root, child nodes, distinct names");
			assert.ok(digest);
			const expected = await storage.uploadSummaryTree({
				type: 1,
				tree: {
					a: { type: 2, content: "ctor" },
					b: { type: 2, content: "proto" },
				},
			});
			assert.deepEqual(digest, expected);
			widths.length = 0;
			const aliases: ISummaryTree = { type: 1, tree: {} };
			const protocol: ISummaryTree = { type: 1, tree: {} };
			for (const key of ["left", "right"]) {
				aliases.tree[key] = { type: 3, handleType: 1, handle: "/constructor" };
				protocol.tree[key] = { type: 1, tree: { y: { type: 2, content: key } } };
			}
			await storage.uploadSummaryWithContext(
				{
					type: 1,
					tree: {
						".app": { type: 1, tree: { ".protocol": aliases } },
						".protocol": protocol,
					},
				},
				{
					referenceSequenceNumber: 0,
					ackHandle: bytesToHex(parent.id),
					proposalHandle: undefined,
				},
			);
			assert.deepEqual(widths, [1, 1, 2, 2], "overlapping aliases must reuse the index");
			const merged = await client.fetchSummary(digest);
			const contents = await Promise.all(
				merged.map(async (entry) => [
					new TextDecoder().decode(entry.path),
					new TextDecoder().decode(await client.fetchBlob(entry.blob)),
				]),
			);
			assert.deepEqual(contents, [
				[".protocol/left/x", "ctor"],
				[".protocol/left/y", "left"],
				[".protocol/right/x", "ctor"],
				[".protocol/right/y", "right"],
			]);
		} finally {
			client.disconnect();
			await client.reconnect();
			service.close();
		}
	});

	for (const direct of [false, true]) {
		it(`resolves ${direct ? "direct" : "projected"} snapshots and raw digests without inferring wrappers`, async () => {
			const service = await createMemoryService({
				environment: "node",
				configuration: "memory-compression",
			});
			const reads: { roots: readonly SeaTreeId[]; hint: SeaBlobTreeHint | undefined }[] = [];
			const client = new SeaSessionDriverClient(
				async (id, options) => {
					const session = await service.open(id, { ...options, compression: true });
					return {
						...session,
						getBlobTrees: (roots, hint) => {
							reads.push({ roots, hint });
							return session.getBlobTrees(roots, hint);
						},
						getBlob: async () => assert.fail("unexpected single blob fallback"),
					};
				},
				"clientSelected",
				{ loadingHint: { blobChildPrefix: 1, maxExtraItems: 32 }, contentCacheObjects: 0 },
			);
			const storage = new SeaDocumentStorage(client);
			try {
				const document = await client.create();
				if (direct) await client.openDirectSession(document, new Uint8Array());
				else await client.openSession(document, new Uint8Array());
				const root = await storage.uploadSummaryTree(summary);
				const atEvent = direct
					? await client.submitEvent(new Uint8Array(), undefined)
					: undefined;
				const id = await client.publishSnapshotRoot(undefined, atEvent, root);
				const snapshot = await client.latestSnapshot();
				assert.ok(snapshot);
				assert.deepEqual(await client.snapshot(id), snapshot);
				const [version] = await storage.getVersions(null, 1);
				assert.ok(version);
				assert.deepEqual(version, {
					id: bytesToHex(id),
					treeId: `${direct ? "" : "w:"}${bytesToHex(snapshot.publishedRoot)}`,
				});
				assert.deepEqual(await storage.getVersions(version.id, 1), [version]);
				assert.equal(reads.length, 0);
				const tree = await storage.getSnapshotTree(version);
				assert.ok(tree);
				if (!direct) {
					assert.deepEqual(reads[0], {
						roots: [{ kind: "node", bytes: snapshot.publishedRoot }],
						hint: { blobChildPrefix: 0, maxExtraItems: 1 },
					});
					assert.equal(
						reads.filter(({ roots }) =>
							roots.some(
								(item) => item.kind === "node" && bytesToHex(item.bytes) === bytesToHex(root),
							),
						).length,
						0,
					);
					assert.equal(reads.length, 3, "wrapper and summary root, child nodes, root names");
				} else {
					assert.deepEqual(snapshot.publishedRoot, root);
					assert.equal(reads.length, 1);
				}
				for (const name of ["__proto__", "constructor"]) {
					assert.ok(Object.hasOwn(tree.trees, name));
					assert.ok(Object.hasOwn(tree.trees[name]?.blobs ?? {}, "x"));
				}
				assert.ok(Object.hasOwn(tree.blobs, "toString"));
				const raw = bytesToHex(root);
				assert.deepEqual(await storage.getSnapshotTree({ id: version.id, treeId: raw }), tree);
				for (const handle of [version.id, raw]) {
					const downloaded = await storage.downloadSummary({ type: 3, handleType: 1, handle });
					assert.ok(Object.hasOwn(downloaded.tree, "toString"));
					for (const name of ["__proto__", "constructor"]) {
						assert.ok(Object.hasOwn(downloaded.tree, name));
						const child = downloaded.tree[name];
						assert.equal(child?.type, 1);
						assert.ok(Object.hasOwn(child.tree, "x"));
					}
				}
				for (const treeId of [
					"w:",
					"w:00",
					`w:${raw.toUpperCase()}`,
					`v:${raw}`,
					`w:${raw}00`,
				]) {
					await assert.rejects(storage.getSnapshotTree({ id: version.id, treeId }));
				}
				if (!direct) {
					reads.length = 0;
					const position = await client.submitEvent(new TextEncoder().encode("{}"), id);
					await client.readProjected();
					await client.publishSnapshotRoot(id, position, root);
					assert.equal(
						reads.length,
						0,
						"changing only projection does not read the named tree",
					);
					assert.deepEqual(await storage.getVersions(version.id, 1), [version]);
					assert.deepEqual(await storage.getSnapshotTree(version), tree);
					reads.length = 0;
					const observer = new SeaSessionDriverClient(
						async (doc, options) => {
							const session = await service.open(doc, { ...options, compression: true });
							return {
								...session,
								getBlobTrees: (roots, hint) => {
									reads.push({ roots, hint });
									return session.getBlobTrees(roots, hint);
								},
								getBlob: async () => assert.fail("restore should use the extra item"),
							};
						},
						"readOnly",
						{ contentCacheObjects: 0, loadingHint: { maxExtraItems: 1 } },
					);
					try {
						await observer.openSession(document, new Uint8Array());
						assert.equal(reads.length, 1);
						assert.deepEqual(reads[0]?.hint, { blobChildPrefix: 1, maxExtraItems: 1 });
					} finally {
						observer.disconnect();
						await observer.reconnect();
					}
				}
			} finally {
				client.disconnect();
				await client.reconnect();
				service.close();
			}
		});
	}

	for (const budget of [0, 1]) {
		it(`reads only handle ancestors with ${budget} extra item per request`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const hints: (SeaBlobTreeHint | undefined)[] = [];
			let truncate = false;
			const client = new SeaSessionDriverClient(
				async (id, options) => {
					const session = await service.open(id, options);
					return {
						...session,
						getBlobTrees: (roots, hint) => {
							hints.push(hint);
							const stream = session.getBlobTrees(roots, hint);
							let first = true;
							return {
								cancel: () => stream.cancel(),
								next: async () => {
									if (!first && truncate) return undefined;
									first = false;
									return stream.next();
								},
							};
						},
					};
				},
				"readOnly",
				{ loadingHint: { maxExtraItems: budget }, contentCacheBytes: 0 },
			);
			try {
				await client.create();
				const storage = new SeaDocumentStorage(client);
				const root = await storage.uploadSummaryTree(summary);
				await storage.uploadSummaryTree(
					{ type: 1, tree: { alias: { type: 3, handleType: 2, handle: "/constructor/x" } } },
					root,
				);
				const targeted = { blobChildPrefix: 1, maxExtraItems: budget };
				const fallback = { blobChildPrefix: 0, maxExtraItems: 0 };
				assert.deepEqual(
					hints,
					budget === 0 ? [targeted, fallback, targeted, fallback] : [targeted, targeted],
				);
				hints.length = 0;
				truncate = true;
				assert.equal((await readDirectory(client, root)).size, 3);
				assert.deepEqual(hints, [targeted, fallback]);
			} finally {
				client.disconnect();
				await client.reconnect();
				service.close();
			}
		});
	}

	it("rejects invalid wrappers without retrying them as untagged summary roots", async () => {
		const service = await createMemoryService({ environment: "node" });
		const client = new SeaSessionDriverClient(service.open, "clientSelected");
		try {
			await client.create();
			const storage = new SeaDocumentStorage(client);
			const node = { kind: "node", bytes: await storage.uploadSummaryTree(summary) } as const;
			const blob = {
				kind: "blob",
				bytes: (await client.uploadBlob(new Uint8Array())).digest,
			} as const;
			let calls = 0;
			client.fetchSummary = async () => {
				calls++;
				return [];
			};
			for (const children of [[], [blob], [node, blob], [blob, blob], [blob, node, node]]) {
				const publishedRoot = await client.uploadNode(children);
				client.snapshot = async (id) => ({ id, publishedRoot, projected: true });
				await assert.rejects(
					storage.downloadSummary({ type: 3, handleType: 1, handle: "00" }),
					/wrapper/u,
				);
			}
			assert.equal(calls, 0);
		} finally {
			client.disconnect();
			await client.reconnect();
			service.close();
		}
	});
});
