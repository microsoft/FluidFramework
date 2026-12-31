/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { Deferred } from "@fluidframework/core-utils/internal";

import {
	createMemoryService,
	type SeaBlobTreeHint,
	type SeaBlobTreeItem,
	type SeaStream,
	type SeaTreeId,
} from "@fluidframework/sea-typescript/internal";

import { SeaSessionDriverClient, type SeaSessionDriverOptions } from "../index.js";
import { digestKey } from "../lifecycleHelpers.js";

const hint: SeaBlobTreeHint = { blobChildPrefix: 0xffff_ffff, maxExtraItems: 256 };
const noExtras = { blobChildPrefix: 0, maxExtraItems: 0 };
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("SEA opening content", () => {
	it("keys offset views by all 32 digest bytes without aliasing positions", () => {
		const bytes = new Uint8Array(36).fill(0xff).subarray(3, 35);
		const original = digestKey(bytes);
		const keys = new Set([original]);
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = 0;
			keys.add(digestKey(bytes));
			bytes[i] = 0xff;
		}
		assert.equal(keys.size, 33);
		assert.equal(digestKey(bytes.slice()), original);
		assert.throws(() => digestKey(bytes.subarray(1)), /32 bytes/u);
		assert.throws(() => digestKey(new Uint8Array(33)), /32 bytes/u);
	});

	async function fixture(
		options: SeaSessionDriverOptions = { loadingHint: hint },
		content?: (stream: SeaStream<SeaBlobTreeItem>) => SeaStream<SeaBlobTreeItem>,
		compressedPayload?: Uint8Array,
		extra: {
			width?: number;
			depth?: number;
			distinctNames?: boolean;
			demand?: (stream: SeaStream<SeaBlobTreeItem>) => SeaStream<SeaBlobTreeItem>;
			prefetchBlobs?: boolean;
		} = {},
	) {
		const compression = compressedPayload !== undefined;
		const service = await createMemoryService({
			environment: "node",
			configuration: compression ? "memory-compression" : "memory",
		});
		const writer = await service.open(undefined, { compression });
		const blob = await writer.putBlob(compressedPayload ?? encode("prefetched value"));
		const valueNames = await writer.putBlob(encode('["value"]'));
		const nested = await writer.putNode([valueNames, blob]);
		const children = [{ name: "nested", child: nested }];
		for (let index = 1; index < (extra.width ?? 1); index++) {
			const child = await writer.putBlob(encode(`value ${index}`));
			children.push({
				name: `nested${index}`,
				child: await writer.putNode([
					extra.distinctNames ? await writer.putBlob(encode(`["value${index}"]`)) : valueNames,
					child,
				]),
			});
		}
		children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		let root = await writer.putNode([
			await writer.putBlob(encode(JSON.stringify(children.map(({ name }) => name)))),
			...children.map(({ child }) => child),
		]);
		for (let depth = 0; depth < (extra.depth ?? 0); depth++) {
			root = await writer.putNode([await writer.putBlob(encode('["child"]')), root]);
		}
		const position = await writer.submit(undefined, encode("initial"));
		const coordination = await writer.coordinateSnapshots("clientSelected");
		await coordination.next();
		await writer.publishSnapshot(undefined, undefined, position, root);
		let requests = 0;
		const requestedRoots: (readonly SeaTreeId[])[] = [];
		const requestedHints: (SeaBlobTreeHint | undefined)[] = [];
		let loads = 0;
		let openingHint: SeaBlobTreeHint | undefined;
		const client = new SeaSessionDriverClient(
			async (document, sessionOptions) => {
				openingHint = sessionOptions.loadingHint;
				const session = await service.open(document, { ...sessionOptions, compression });
				return {
					...session,
					getSnapshot: async () => assert.fail("startup must not select another snapshot"),
					getBlobTrees: (roots, requestedHint) => {
						requests++;
						requestedRoots.push(roots);
						requestedHints.push(requestedHint);
						const stream = session.getBlobTrees(roots, requestedHint);
						return extra.demand?.(stream) ?? stream;
					},
					load: async (required, loadingHint) => {
						loads++;
						assert.deepEqual(loadingHint, openingHint);
						const loaded = await session.load(required, loadingHint);
						return { ...loaded, content: content?.(loaded.content) ?? loaded.content };
					},
				};
			},
			"readOnly",
			options,
		);
		await client.openDirectSession(
			writer.document,
			new Uint8Array(),
			undefined,
			extra.prefetchBlobs,
		);
		return {
			client,
			blob,
			nested,
			root,
			requests: () => requests,
			loads: () => loads,
			requestedRoots,
			requestedHints,
			openingHint: () => openingHint,
			reopen: () => client.openDirectSession(writer.document, new Uint8Array()),
			close: async () => {
				client.disconnect();
				await client.reconnect();
				coordination.cancel();
				await writer.close();
				service.close();
			},
		};
	}

	it("skips the unused opening load for projected membership and archive reads", async () => {
		const service = await createMemoryService({ environment: "node" });
		const client = new SeaSessionDriverClient(async (document, options) => {
			assert.equal(options.skipOpeningLoad, true);
			return service.open(document, options);
		}, "readOnly");
		try {
			const document = await client.create();
			await client.openSession(document, new Uint8Array());
			client.disconnect(client.sessionId);
			assert.equal(await client.latestSnapshot(), undefined);
		} finally {
			client.disconnect();
			await client.reconnect();
			service.close();
		}
	});

	it("shares only identical target requests, never one extra item across distinct roots", async () => {
		const test = await fixture({ loadingHint: hint, contentCacheObjects: 0 });
		try {
			const [left, right, nested, summary, rootOnly] = await Promise.all([
				test.client.fetchNode(test.root.bytes, 0),
				test.client.fetchNode(test.root.bytes, 0),
				test.client.fetchNode(test.nested.bytes, 0),
				test.client.fetchNode(test.root.bytes, 1),
				test.client.fetchNode(test.root.bytes),
			]);
			assert.deepEqual(test.requestedRoots, [
				[test.root],
				[test.nested],
				[test.root],
				[test.root],
			]);
			const names = { blobChildPrefix: 1, maxExtraItems: 1 };
			assert.deepEqual(test.requestedHints, [
				names,
				names,
				{ blobChildPrefix: 0, maxExtraItems: 1 },
				noExtras,
			]);
			assert.equal(left.prefetched?.kind, "blob");
			assert.equal(nested.prefetched?.kind, "blob");
			assert.deepEqual(summary.prefetched?.id, test.nested);
			assert.equal(rootOnly.prefetched, undefined);
			assert.deepEqual(left, right);
			assert.notEqual(left.children[0]?.bytes, right.children[0]?.bytes);
		} finally {
			await test.close();
		}
	});

	for (const [width, depth, contentCacheObjects] of [
		[600, 0, 1024],
		[1, 64, 0],
	] as const) {
		it(`uses prefetched nodes and names once with width ${width} and depth ${depth}`, async () => {
			const test = await fixture(
				{ loadingHint: { maxExtraItems: 4096 }, contentCacheObjects },
				undefined,
				undefined,
				{
					width,
					depth,
					distinctNames: true,
					prefetchBlobs: false,
				},
			);
			try {
				assert.equal((await test.client.loadDirectSnapshot())?.entries.length, width);
				assert.equal(test.requests(), 0);
				assert.equal((await test.client.fetchSummary(test.root.bytes)).length, width);
				assert.deepEqual(test.requestedRoots, [[test.root]]);
			} finally {
				await test.close();
			}
		});
	}

	for (const eager of [false, true]) {
		it(`applies the direct host's ${eager ? "eager" : "lazy"} policy to opening and load`, async () => {
			const test = await fixture(
				{ loadingHint: { blobChildPrefix: 2, maxExtraItems: 99 } },
				undefined,
				undefined,
				{ prefetchBlobs: eager },
			);
			try {
				await test.client.loadDirectSnapshot();
				assert.deepEqual(test.openingHint(), {
					blobChildPrefix: eager ? 0xffff_ffff : 1,
					maxExtraItems: 99,
				});
				await test.client.fetchSummary(test.root.bytes);
				const requests = test.requests();
				await test.client.fetchBlob(test.blob.bytes);
				assert.equal(test.requests() - requests, eager ? 0 : 1);
				await test.reopen();
				await test.client.loadDirectSnapshot();
				assert.deepEqual(test.openingHint(), {
					blobChildPrefix: eager ? 0xffff_ffff : 1,
					maxExtraItems: 99,
				});
			} finally {
				await test.close();
			}
		});
	}

	it("uses prefetched directories and decoded blobs without another request", async () => {
		const test = await fixture();
		try {
			assert.deepEqual(
				(await test.client.loadDirectSnapshot())?.publishedRoot,
				test.root.bytes,
			);
			const entries = await test.client.fetchSummary(test.root.bytes);
			assert.equal(new TextDecoder().decode(entries[0]?.path), "nested/value");
			const value = await test.client.fetchBlob(test.blob.bytes);
			assert.deepEqual(value, encode("prefetched value"));
			value.fill(0);
			assert.deepEqual(
				await test.client.fetchBlob(test.blob.bytes),
				encode("prefetched value"),
			);
			assert.equal(test.requests(), 0);
			assert.equal(test.loads(), 1);
		} finally {
			await test.close();
		}
	});

	it("makes progress when the content stream repeats identities", async () => {
		const test = await fixture(undefined, (stream) => {
			let duplicate: SeaBlobTreeItem | undefined;
			return {
				cancel: () => stream.cancel(),
				next: async () => {
					if (duplicate !== undefined) {
						const item = duplicate;
						duplicate = undefined;
						return item;
					}
					duplicate = await stream.next();
					return duplicate;
				},
			};
		});

		try {
			await test.client.loadDirectSnapshot();
			assert.equal((await test.client.fetchSummary(test.root.bytes)).length, 1);
			assert.deepEqual(
				await test.client.fetchBlob(test.blob.bytes),
				encode("prefetched value"),
			);
			assert.equal(test.requests(), 0);
		} finally {
			await test.close();
		}
	});

	it("coalesces concurrent blob misses in bounded batches without sharing returned buffers", async () => {
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{ width: 40 },
		);
		try {
			await test.client.loadDirectSnapshot();
			const entries = await test.client.fetchSummary(test.root.bytes);
			const before = test.requests();
			const blobs = await Promise.all([
				...entries.map(async (entry) => test.client.fetchBlob(entry.blob)),
				test.client.fetchBlob(test.blob.bytes),
			]);
			assert.deepEqual(
				test.requestedRoots.slice(before).map((roots) => roots.length),
				[16, 16, 8],
			);
			for (const [index, entry] of entries.entries()) {
				const path = new TextDecoder().decode(entry.path);
				const number = path.match(/^nested(\d*)\/value$/u)?.[1];
				assert.notEqual(number, undefined);
				assert.deepEqual(
					blobs[index],
					encode(number === "" ? "prefetched value" : `value ${number}`),
				);
			}
			blobs[0]?.fill(0);
			assert.deepEqual(blobs[40], encode("prefetched value"));
		} finally {
			await test.close();
		}
	});

	it("reports a coalesced content failure to every waiting reader", async () => {
		const failure = new Error("batched blob failed");
		let cancelled = 0;
		const test = await fixture({ loadingHint: {} }, undefined, undefined, {
			demand: (stream) => ({
				next: async () => {
					throw failure;
				},
				cancel: () => {
					cancelled++;
					stream.cancel();
				},
			}),
		});
		try {
			const readers = [
				test.client.fetchBlob(test.blob.bytes),
				test.client.fetchBlob(test.blob.bytes),
			];
			await Promise.all(
				readers.map(async (read) => assert.rejects(read, (error) => error === failure)),
			);
			assert.equal(test.requests(), 1);
			assert.equal(cancelled, 1);
		} finally {
			await test.close();
		}
	});

	for (const contentCacheObjects of [0, 1, 1024]) {
		it(`fetches an explicit blob batch with a ${contentCacheObjects}-object cache`, async () => {
			const test = await fixture(
				{ loadingHint: {}, contentCacheObjects },
				undefined,
				undefined,
				{ width: 600 },
			);
			try {
				await test.client.loadDirectSnapshot();
				const entries = await test.client.fetchSummary(test.root.bytes);
				const before = test.requests();
				const blobs = await test.client.fetchBlobs([
					...entries.map((entry) => entry.blob),
					test.blob.bytes,
				]);
				assert.deepEqual(
					test.requestedRoots.slice(before).map((roots) => roots.length),
					[600],
				);
				for (const [index, entry] of entries.entries()) {
					const number = new TextDecoder()
						.decode(entry.path)
						.match(/^nested(\d*)\/value$/u)?.[1];
					assert.notEqual(number, undefined);
					assert.deepEqual(
						blobs[index],
						encode(number === "" ? "prefetched value" : `value ${number}`),
					);
				}
				blobs[0]?.fill(0);
				assert.deepEqual(blobs[600], encode("prefetched value"));
				const after = test.requests();
				if (contentCacheObjects === 1024) {
					assert.deepEqual(await test.client.fetchBlobs([test.blob.bytes]), [
						encode("prefetched value"),
					]);
					assert.equal(test.requests(), after);
				}
				assert.deepEqual(await test.client.fetchBlobs([]), []);
				assert.equal(test.requests(), after);
			} finally {
				await test.close();
			}
		});
	}

	it("consumes names without copying raw bytes across batches and retains explicit blobs", async () => {
		let metadataReads = 0;
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{
				width: 4100,
				distinctNames: true,
				demand: (stream) => ({
					cancel: () => stream.cancel(),
					next: async () => {
						const item = await stream.next();
						if (item?.kind === "blob" && metadataReads < 4101) {
							metadataReads++;
							item.bytes.slice = () => assert.fail("unexpected copy of raw names");
						}
						return item;
					},
				}),
			},
		);
		try {
			const entries = await test.client.fetchSummary(test.root.bytes);
			assert.equal(metadataReads, 4101);
			assert.deepEqual(
				test.requestedRoots.slice(-2).map((roots) => roots.length),
				[4096, 5],
			);
			const before = test.requests();
			assert.equal(
				(await test.client.fetchBlobs(entries.map((entry) => entry.blob))).length,
				4100,
			);
			assert.deepEqual(
				test.requestedRoots.slice(before).map((roots) => roots.length),
				[4096, 4],
			);
		} finally {
			await test.close();
		}
	});

	it("drains an admitted bulk read before disconnect closes its session", async () => {
		const started = new Deferred<void>();
		const release = new Deferred<void>();
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{
				demand: (stream) => ({
					next: async () => {
						started.resolve();
						await release.promise;
						return stream.next();
					},
					cancel: () => stream.cancel(),
				}),
			},
		);
		try {
			const read = test.client.fetchBlobs([test.blob.bytes]);
			await started.promise;
			test.client.disconnect();
			release.resolve();
			assert.deepEqual(await read, [encode("prefetched value")]);
		} finally {
			release.resolve();
			await test.close();
		}
	});

	it("rejects a failed bulk response and cancels its stream", async () => {
		const failure = new Error("bulk read failed");
		let cancelled = false;
		const test = await fixture({ loadingHint: {} }, undefined, undefined, {
			demand: (stream) => ({
				next: async () => {
					throw failure;
				},
				cancel: () => {
					cancelled = true;
					stream.cancel();
				},
			}),
		});
		try {
			await assert.rejects(
				test.client.fetchBlobs([test.blob.bytes]),
				(error) => error === failure,
			);
			assert.equal(cancelled, true);
			assert.equal(test.requests(), 1);
		} finally {
			await test.close();
		}
	});

	it("recovers a wide summary in bounded multi-root requests", async () => {
		const test = await fixture({ loadingHint: {} }, undefined, undefined, {
			width: 600,
			distinctNames: true,
		});
		try {
			assert.equal((await test.client.loadDirectSnapshot())?.entries.length, 600);
			assert.deepEqual(
				test.requestedRoots.map((roots) => roots.length),
				[600, 601],
			);
			assert.deepEqual(test.requestedHints, [{}, noExtras]);
		} finally {
			await test.close();
		}
	});

	it("prefetches descendant blobs when recovering missing directories", async () => {
		const loadingHint = { blobChildPrefix: 0xffff_ffff, maxExtraItems: 2 };
		const test = await fixture({ loadingHint }, undefined, undefined, { width: 4 });
		try {
			const entries = (await test.client.loadDirectSnapshot())?.entries;
			assert.ok(entries);
			assert.equal(entries.length, 4);
			assert.deepEqual(
				test.requestedRoots.map((roots) => roots.length),
				[3],
			);
			assert.deepEqual(test.requestedHints, [loadingHint]);
			const before = test.requests();
			for (const entry of entries) {
				if (new TextDecoder().decode(entry.path).match(/^nested1\//u)) {
					await test.client.fetchBlob(entry.blob);
				}
			}
			assert.equal(test.requests(), before, "recovery must retain descendant payloads");
		} finally {
			await test.close();
		}
	});

	it("loads a deep directory chain without relying on cache retention", async () => {
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{ depth: 40 },
		);
		try {
			const entries = (await test.client.loadDirectSnapshot())?.entries;
			assert.ok(entries);
			assert.equal(entries.length, 1);
			assert.equal(
				new TextDecoder().decode(entries[0]?.path),
				`${"child/".repeat(40)}nested/value`,
			);
			assert.equal(test.requests(), 42);
		} finally {
			await test.close();
		}
	});

	for (const contentCacheObjects of [0, 1]) {
		it(`retains requested batch roots with a ${contentCacheObjects}-object cache`, async () => {
			const test = await fixture(
				{ loadingHint: {}, contentCacheObjects },
				undefined,
				undefined,
				{ width: 10 },
			);
			try {
				assert.equal((await test.client.loadDirectSnapshot())?.entries.length, 10);
				assert.deepEqual(
					test.requestedRoots.map((roots) => roots.length),
					[10, 2],
				);
			} finally {
				await test.close();
			}
		});
	}

	it("continues after truncated, duplicated responses without retrying received roots", async () => {
		let cancelled = 0;
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{
				width: 5,
				demand: (stream) => {
					let reads = 0;
					let item: SeaBlobTreeItem | undefined;
					return {
						next: async () => {
							if (reads++ === 0) {
								item = await stream.next();
								return item;
							}
							return reads === 2 ? item : undefined;
						},
						cancel: () => {
							cancelled++;
							stream.cancel();
						},
					};
				},
			},
		);
		try {
			const entries = (await test.client.loadDirectSnapshot())?.entries;
			assert.equal(entries?.length, 5);
			assert.deepEqual(
				test.requestedRoots.map((roots) => roots.length),
				[5, 4, 3, 2, 1, 2, 1],
			);
			assert.equal(cancelled, 7);
			const before = test.requests();
			const blobs = await test.client.fetchBlobs(entries.map((entry) => entry.blob));
			assert.equal(blobs.length, 5);
			assert.deepEqual(
				test.requestedRoots.slice(before).map((roots) => roots.length),
				[5, 4, 3, 2, 1],
			);
		} finally {
			await test.close();
		}
	});

	it("rejects an empty demand response instead of retrying forever", async () => {
		let cancelled = 0;
		const test = await fixture({ loadingHint: {} }, undefined, undefined, {
			demand: (stream) => ({
				next: async () => undefined,
				cancel: () => {
					cancelled++;
					stream.cancel();
				},
			}),
		});
		try {
			await assert.rejects(test.client.loadDirectSnapshot(), /omitted its requested root/);
			assert.equal(test.requests(), 1);
			assert.equal(cancelled, 1);
		} finally {
			await test.close();
		}
	});

	it("cancels a failed batch and does not issue further requests", async () => {
		const failure = new Error("demand failed");
		let requests = 0;
		let cancelled = 0;
		const test = await fixture({ loadingHint: {} }, undefined, undefined, {
			width: 9000,
			demand: (stream) => {
				const fail = ++requests === 2;
				let first = true;
				return {
					next: async () => {
						if (fail && !first) throw failure;
						first = false;
						return stream.next();
					},
					cancel: () => {
						cancelled++;
						stream.cancel();
					},
				};
			},
		});
		try {
			await assert.rejects(test.client.loadDirectSnapshot(), (error) => error === failure);
			assert.equal(requests, 2);
			assert.equal(cancelled, 2);
		} finally {
			await test.close();
		}
	});
	for (const contentCacheObjects of [0, 1]) {
		it(`falls back for evicted content with a ${contentCacheObjects}-object budget`, async () => {
			const test = await fixture({ loadingHint: hint, contentCacheObjects });
			try {
				await test.client.loadDirectSnapshot();
				assert.equal((await test.client.fetchSummary(test.root.bytes)).length, 1);
				assert.deepEqual(
					await test.client.fetchBlob(test.blob.bytes),
					encode("prefetched value"),
				);
				assert.ok(test.requests() > 0);
			} finally {
				await test.close();
			}
		});
	}

	it("falls back for missing descendants and items above the byte budget", async () => {
		const test = await fixture({ loadingHint: {}, contentCacheBytes: 1 });
		try {
			assert.equal((await test.client.loadDirectSnapshot())?.entries.length, 1);
			await test.client.fetchBlob(test.blob.bytes);
			assert.equal(test.requests(), 3);
		} finally {
			await test.close();
		}
	});

	it("bounds decoded blob bytes even when stored compressed content is small", async () => {
		const payload = encode("compressible content ".repeat(1000));
		const test = await fixture(
			{ loadingHint: hint, contentCacheBytes: 1024 },
			undefined,
			payload,
		);
		try {
			await test.client.loadDirectSnapshot();
			assert.deepEqual(await test.client.fetchBlob(test.blob.bytes), payload);
			assert.deepEqual(await test.client.fetchBlob(test.blob.bytes), payload);
			assert.equal(test.requests(), 2, "oversized decoded blobs must not enter the cache");
		} finally {
			await test.close();
		}
	});

	it("surfaces content failures rather than silently fetching around them", async () => {
		const failure = new Error("prefetch failed");
		const test = await fixture(undefined, (stream) => ({
			cancel: () => stream.cancel(),
			next: async () => {
				throw failure;
			},
		}));
		try {
			await assert.rejects(test.client.loadDirectSnapshot(), (error) => error === failure);
			await assert.rejects(
				test.client.fetchBlob(test.blob.bytes),
				(error) => error === failure,
			);
			assert.equal(test.requests(), 0);
		} finally {
			await test.close();
		}
	});

	it("surfaces a late content failure through a pending live subscription", async () => {
		const failure = new Error("late prefetch failure");
		let reject: (error: Error) => void = () => {};
		const pending = new Promise<undefined>((_resolve, fail) => {
			reject = fail;
		});
		const test = await fixture(undefined, (stream) => ({
			next: () => pending,
			cancel: () => stream.cancel(),
		}));
		try {
			await test.client.readProjected();
			const subscription = await test.client.subscribeProjected();
			const reading = subscription.next();
			reject(failure);
			await assert.rejects(reading, (error) => error === failure);
			subscription.cancel();
		} finally {
			await test.close();
		}
	});

	it("clears retained content when recovery replaces membership", async () => {
		let omitContent = false;
		const test = await fixture(undefined, (stream) => {
			if (!omitContent) return stream;
			stream.cancel();
			return { next: async () => undefined, cancel: () => {} };
		});
		try {
			await test.client.loadDirectSnapshot();
			await test.client.fetchBlob(test.blob.bytes);
			assert.equal(test.requests(), 0);
			omitContent = true;
			await test.reopen();
			await test.client.loadDirectSnapshot();
			assert.deepEqual(
				await test.client.fetchBlob(test.blob.bytes),
				encode("prefetched value"),
			);
			assert.equal(test.requests(), 1);
		} finally {
			await test.close();
		}
	});

	it("does not let stale subscription cancellation stop replacement prefetch", async () => {
		const cancelled: boolean[] = [];
		const test = await fixture(undefined, (stream) => {
			const index = cancelled.length;
			cancelled.push(false);
			let settle: (value: undefined) => void = () => {};
			const pending = new Promise<undefined>((resolve) => {
				settle = resolve;
			});
			return {
				next: () => pending,
				cancel: () => {
					cancelled[index] = true;
					stream.cancel();
					settle(undefined);
				},
			};
		});
		try {
			await test.client.readProjected();
			const old = await test.client.subscribeProjected();
			await test.reopen();
			await test.client.readProjected();
			old.cancel();
			assert.deepEqual(cancelled, [true, false]);
		} finally {
			await test.close();
		}
	});

	it("releases a pending names request when opening membership is replaced", async () => {
		const started = new Deferred<void>();
		const cancelled = new Deferred<void>();
		const test = await fixture(
			{ loadingHint: {}, contentCacheObjects: 0 },
			undefined,
			undefined,
			{
				demand: (stream) => ({
					next: async () => {
						if (test.requests() !== 2) return stream.next();
						started.resolve();
						await cancelled.promise;
						return undefined;
					},
					cancel: () => {
						if (test.requests() === 2) cancelled.resolve();
						stream.cancel();
					},
				}),
			},
		);
		try {
			const opening = assert.rejects(test.client.loadDirectSnapshot(), /cancelled/u);
			await started.promise;
			await test.reopen();
			await opening;
			assert.equal((await test.client.loadDirectSnapshot())?.entries.length, 1);
		} finally {
			cancelled.resolve();
			await test.close();
		}
	});

	it("delivers events while content is pending and cancels content on disconnect", async () => {
		let cancelled = false;
		let settle: (value: undefined) => void = () => {};
		const pending = new Promise<undefined>((resolve) => {
			settle = resolve;
		});
		const test = await fixture(undefined, (stream) => ({
			next: () => pending,
			cancel: () => {
				cancelled = true;
				stream.cancel();
				settle(undefined);
			},
		}));
		try {
			const opening = test.client.loadDirectSnapshot();
			await test.client.readProjected();
			const subscription = await test.client.subscribeProjected();
			test.client.disconnect();
			await assert.rejects(opening, /cancelled/u);
			assert.equal(cancelled, true);
			await assert.rejects(subscription.next(), /subscription ended/u);
		} finally {
			await test.close();
		}
	});
});
