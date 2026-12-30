/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { setImmediate } from "node:timers/promises";

import {
	SummaryType,
	type ISummaryBlob,
	type ISummaryTree,
} from "@fluidframework/driver-definitions";
import { createMemoryService, type SeaTreeId } from "@fluidframework/sea-typescript/internal";

import { SeaDocumentStorage, SeaSessionDriverClient } from "../index.js";
import { bytesToHex } from "../lifecycleHelpers.js";
import { readDirectory, SummaryDirectory, SummaryWriter } from "../summaryCodec.js";

/** Builds a summary tree without widening its discriminant. */
const tree = (entries: ISummaryTree["tree"]): ISummaryTree => ({
	type: SummaryType.Tree,
	tree: entries,
});
const blob = (content: string): ISummaryBlob => ({ type: SummaryType.Blob, content });

describe("SEA direct incremental summary storage", () => {
	let service: Awaited<ReturnType<typeof createMemoryService>>;
	let client: SeaSessionDriverClient;
	let storage: SeaDocumentStorage;
	let blobUploads: number;
	let directoryUploads: number;
	const directoryReads: string[] = [];

	beforeEach(async () => {
		service = await createMemoryService({ environment: "node" });
		client = new SeaSessionDriverClient(service.open, "clientSelected");
		await client.openSession(await client.create(), new Uint8Array());
		storage = new SeaDocumentStorage(client);
		blobUploads = 0;
		directoryUploads = 0;
		directoryReads.length = 0;
		const session = await client.withNodeSession(async (current) => current);
		const uploadBlob = session.putBlob;
		session.putBlob = async (payload) => {
			blobUploads++;
			return uploadBlob(payload);
		};
		const uploadNodes = session.putNodes;
		session.putNodes = async (nodes) => {
			directoryUploads += nodes.length;
			return uploadNodes(nodes);
		};
		const fetchNode = client.fetchNode.bind(client);
		client.fetchNode = async (digest, target) => {
			directoryReads.push(bytesToHex(digest));
			return fetchNode(digest, target);
		};
	});

	afterEach(async () => {
		client.disconnect();
		await client.reconnect();
		service.close();
	});

	it("retains the projected app and protocol layout and preserves empty directories", async () => {
		const summary = tree({
			".app": tree({
				data: blob("application"),
				empty: tree({ nested: tree({}) }),
				".protocol": tree({ extra: blob("extra") }),
			}),
			".protocol": tree({ attributes: blob("metadata") }),
			ignored: blob("outside"),
		});
		const expected = await storage.uploadSummaryTree(
			tree({
				data: blob("application"),
				empty: tree({ nested: tree({}) }),
				".protocol": tree({ attributes: blob("metadata"), extra: blob("extra") }),
			}),
		);
		await storage.uploadInitialSummary(summary);
		const snapshot = await client.latestSnapshot();
		assert.ok(snapshot);
		assert.deepEqual(
			(await client.resolveSnapshot(snapshot.publishedRoot, false)).summaryRoot,
			expected,
		);
		const direct = await readDirectory(client, await storage.uploadSummaryTree(summary));
		const app = direct.get(".app");
		assert.ok(app);
		assert.ok((await readDirectory(client, app.bytes)).has("empty"));
		await assert.rejects(
			storage.uploadSummaryWithContext(
				tree({
					".app": tree({ ".protocol": tree({ attributes: blob("duplicate") }) }),
					".protocol": tree({ attributes: blob("metadata") }),
				}),
				{ referenceSequenceNumber: 0, ackHandle: undefined, proposalHandle: undefined },
			),
			/colliding/u,
		);
	});

	it("skips handle-free parents and reuses projected subtrees without rebuilding them", async () => {
		await storage.uploadInitialSummary(
			tree({ stable: tree({ nested: tree({ value: blob("kept") }) }) }),
		);
		const snapshot = await client.latestSnapshot();
		assert.ok(snapshot);
		const context = {
			referenceSequenceNumber: 0,
			ackHandle: undefined,
			proposalHandle: bytesToHex(snapshot.id),
		};
		const unwrap = client.resolveSnapshot.bind(client);
		let wrappers = 0;
		client.resolveSnapshot = async (...args) => {
			wrappers++;
			return unwrap(...args);
		};
		client.fetchSummary = async () => assert.fail("must not expand the parent manifest");
		await storage.uploadSummaryWithContext(tree({ value: blob("changed") }), context);
		assert.equal(wrappers, 0);
		assert.equal(directoryReads.length, 0);
		directoryUploads = 0;
		await storage.uploadSummaryWithContext(
			tree({
				alias: { type: SummaryType.Handle, handleType: SummaryType.Tree, handle: "/stable" },
			}),
			context,
		);
		assert.equal(wrappers, 1);
		assert.equal(directoryReads.length, 1);
		assert.equal(directoryUploads, 1);
	});

	it("preserves the base of a root handle across split direct publication", async () => {
		const original = await storage.uploadSummaryTree(tree({ value: blob("original") }));
		const replacement = await storage.uploadSummaryTree(tree({ value: blob("replacement") }));
		const base = Buffer.from(original);
		const session = await client.withNodeSession(async (current) => current);
		const size = session.sizeNodeBatch;
		session.sizeNodeBatch = (counts, start = 0) => size(counts.slice(start, start + 1));
		const publish = session.putNodes;
		let batches = 0;
		session.putNodes = async (nodes) => {
			if (++batches === 1) base.set(replacement);
			return publish(nodes);
		};
		const root = await storage.uploadSummaryTree(
			tree({
				alias: { type: SummaryType.Handle, handleType: SummaryType.Tree, handle: "/" },
				sibling: tree({ value: blob("new") }),
			}),
			base,
		);
		assert.equal(batches, 2);
		assert.deepEqual((await readDirectory(client, root)).get("alias")?.bytes, original);
	});

	for (const split of [false, true]) {
		it(`orders aliases of a reconstructed branch before their users (split=${split})`, async () => {
			const branch = tree({ value: blob("content") });
			const base = await storage.uploadSummaryTree(tree({ stable: branch }));
			const expected = await storage.uploadSummaryTree(
				tree({ a: tree({ alias: branch }), z: branch }),
			);
			const session = await client.withNodeSession(async (current) => current);
			const size = session.sizeNodeBatch;
			if (split)
				session.sizeNodeBatch = (counts, start = 0) => size(counts.slice(start, start + 1));
			const batches: string[][] = [];
			const upload = session.putNodes;
			session.putNodes = async (nodes) => {
				batches.push(nodes.map((node) => bytesToHex(session.nodeId(node).bytes)));
				return upload(nodes);
			};
			const root = await storage.uploadSummaryTree(
				tree({
					a: tree({
						alias: {
							type: SummaryType.Handle,
							handleType: SummaryType.Tree,
							handle: "/stable",
						},
					}),
					z: branch,
				}),
				base,
			);
			assert.deepEqual(root, expected);
			assert.deepEqual(directoryReads, [bytesToHex(base)]);
			assert.equal(batches.length, split ? 3 : 1);
			const entries = await readDirectory(client, root);
			const z = entries.get("z");
			const a = entries.get("a");
			assert.ok(z && a);
			assert.deepEqual(batches.flat(), [
				bytesToHex(z.bytes),
				bytesToHex(a.bytes),
				bytesToHex(root),
			]);
			assert.equal((await client.fetchSummary(root)).length, 2);
		});
	}

	it("repairs a missing earlier batch and its missing leaf before retrying the parent", async () => {
		const summary = tree({ sub: tree({ value: blob("payload") }) });
		const expected = await storage.uploadSummaryTree(summary);
		const session = await client.withNodeSession(async (current) => current);
		const size = session.sizeNodeBatch;
		session.sizeNodeBatch = (counts, start = 0) => size(counts.slice(start, start + 1));
		const upload = session.putNodes;
		let attempts = 0;
		session.putNodes = async (nodes) => {
			attempts++;
			const child = nodes[0]?.[1];
			assert.ok(child);
			if (attempts === 2 || attempts === 3) return { kind: "missing", missing: [child] };
			return upload(nodes);
		};
		const root = await storage.uploadSummaryTree(summary);
		assert.equal(attempts, 5);
		assert.deepEqual(root, expected);
		assert.equal((await client.fetchSummary(root)).length, 1);
	});

	it("surfaces missing handles, changed stored identities and repeated misses without looping", async () => {
		const session = await client.withNodeSession(async (current) => current);
		const unknown: SeaTreeId = { kind: "node", bytes: new Uint8Array(32).fill(0xff) };
		const root = new SummaryDirectory();
		root.children.set("handle", unknown);
		await assert.rejects(new SummaryWriter(client).write(root), { missing: [unknown] });
		const empty = new SummaryDirectory();
		let calls = 0;
		session.putNodes = async (nodes) => {
			calls++;
			const first = nodes[0]?.[0];
			assert.ok(first);
			return { kind: "missing", missing: [first] };
		};
		await assert.rejects(new SummaryWriter(client).write(empty), /repeated missing/u);
		assert.equal(calls, 2);
		await assert.rejects(new SummaryWriter(client, 1).write(empty), /budget exhausted/u);
		await assert.rejects(new SummaryWriter(client, 3, 44).write(empty), /budget exhausted/u);
		const putBlob = session.putBlob;
		let uploads = 0;
		session.putBlob = async (payload) =>
			++uploads === 1 ? putBlob(payload) : putBlob(new Uint8Array());
		await assert.rejects(
			new SummaryWriter(client).write(empty),
			/stored blob identity changed/u,
		);
	});

	it("recovers grouped misses and retries a lost acknowledgment using replacement limits", async () => {
		const summary = tree({ a: tree({ value: blob("one") }), b: tree({ value: blob("two") }) });
		const expected = await storage.uploadSummaryTree(summary);
		const first = await client.withNodeSession(async (current) => current);
		const original = first.putNodes;
		const replacements: number[] = [];
		let reopened: Promise<void> | undefined;
		first.putNodes = async (nodes) => {
			assert.equal(nodes.length, 3);
			await original(nodes);
			reopened = client.openSession(first.document, new Uint8Array());
			throw Object.assign(new Error("lost response"), { kind: "Unavailable" });
		};
		const pin = client.withNodeSession.bind(client);
		client.withNodeSession = (operation) =>
			pin(async (session) => {
				if (session !== first && replacements.length === 0) {
					const size = session.sizeNodeBatch;
					session.sizeNodeBatch = (counts, start = 0) => size(counts.slice(start, start + 1));
					const upload = session.putNodes;
					session.putNodes = async (nodes) => {
						replacements.push(nodes.length);
						if (replacements.length === 3) {
							assert.ok(nodes[0]);
							return { kind: "missing", missing: nodes[0].slice(1) };
						}
						return upload(nodes);
					};
				}
				return operation(session);
			});
		const root = await storage.uploadSummaryTree(summary);
		await reopened;
		assert.deepEqual(replacements, [1, 1, 1, 1, 1, 1]);
		assert.deepEqual(root, expected);
		assert.equal((await client.fetchSummary(root)).length, 2);
	});

	it("keeps names and application leaves on the original document during replacement", async () => {
		const other = await service.open(undefined, {});
		const document = other.document;
		await other.close();
		const root = new SummaryDirectory();
		root.children.set("private", { content: "original" });
		const writing = new SummaryWriter(client).write(root);
		const replacement = client.openSession(document, new Uint8Array());
		await assert.rejects(writing, /summary document changed/u);
		await replacement;
		assert.equal(blobUploads, 2);
	});

	it("rejects summaries started during a reconnect with no established destination", async () => {
		let started!: () => void;
		const pending = new Promise<void>((resolve) => {
			started = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const other = await service.open(undefined, {});
		const shared = await other.putBlob(Buffer.from("shared"));
		const reconnecting = new SeaSessionDriverClient(async (document, options) => {
			if (document !== undefined && !Buffer.from(document).equals(other.document)) {
				started();
				await gate;
			}
			return service.open(document, options);
		}, "clientSelected");
		try {
			const destination = await reconnecting.create();
			const opening = reconnecting.openSession(destination, new Uint8Array());
			await pending;
			const writer = new SeaDocumentStorage(reconnecting);
			const summary = tree({ private: blob("original") });
			const projected = assert.rejects(
				writer.uploadInitialSummary(summary),
				/summary document changed/u,
			);
			const direct = assert.rejects(
				writer.uploadSummaryTree(summary),
				/summary document changed/u,
			);
			const flattened = assert.rejects(
				reconnecting.publishSummary([{ path: Buffer.from("flat"), blob: shared.bytes }]),
				/summary document changed/u,
			);
			const replacement = reconnecting.openSession(other.document, new Uint8Array());
			release();
			await Promise.all([opening, replacement, projected, direct, flattened]);
			assert.equal(await other.getSnapshot(), undefined);
			const source = await service.open(destination, {});
			try {
				for (const content of ["original", '["private"]']) {
					const id = await source.putBlob(new TextEncoder().encode(content));
					await assert.rejects(reconnecting.fetchBlob(id.bytes));
				}
				const names = await source.putBlob(Buffer.from('["flat"]'));
				await assert.rejects(reconnecting.fetchBlob(names.bytes));
				await assert.rejects(other.getNode(other.nodeId([names, shared])));
			} finally {
				await source.close();
			}
		} finally {
			release();
			reconnecting.disconnect();
			await other.close();
		}
	});

	it("retains the hashed blob identity across split flattened publication", async () => {
		const session = await client.withNodeSession(async (current) => current);
		const original = await session.putBlob(Buffer.from("original"));
		const replacement = await session.putBlob(Buffer.from("replacement"));
		const digest = Buffer.from(original.bytes);
		const size = session.sizeNodeBatch;
		session.sizeNodeBatch = (counts, start = 0) => size(counts.slice(start, start + 1));
		const publish = session.putNodes;
		let batches = 0;
		session.putNodes = async (nodes) => {
			if (++batches === 1) digest.set(replacement.bytes);
			return publish(nodes);
		};
		const root = await client.publishSummary([
			{ path: Buffer.from("sub/leaf"), blob: original.bytes },
			{ path: Buffer.from("root"), blob: digest },
		]);
		assert.equal(batches, 2);
		const entries = await client.fetchSummary(root.digest);
		assert.equal(entries.length, 2);
		for (const entry of entries) assert.deepEqual(entry.blob, original.bytes);
	});

	it("protects direct preparation and projected leaf waves against a document switch", async () => {
		const other = await service.open(undefined, {});
		const document = other.document;
		await other.close();
		const exposed = await client.withNodeSession(async (session) => session.document);
		const original = Uint8Array.from(exposed);
		exposed.set(document);
		await client.withNodeSession(async (session) =>
			assert.deepEqual(session.document, original),
		);
		const summary = tree(
			Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, blob(`private${i}`)])),
		);
		const writing = storage.uploadSummaryTree(summary);
		await assert.rejects(
			client.openDirectSession(document, new Uint8Array()),
			/cannot change document/u,
		);
		await writing;
		const nodes = await client.withNodeSession(async (current) => current);
		const upload = nodes.putBlob;
		let count = 0;
		nodes.putBlob = async (bytes) => {
			if (++count === 8)
				await assert.rejects(
					client.openSession(document, new Uint8Array()),
					/cannot change document/u,
				);
			return upload(bytes);
		};
		await storage.uploadInitialSummary(summary);
		assert.equal(count, 13);
		const snapshot = await client.latestSnapshot();
		assert.ok(snapshot);
		const { summaryRoot } = await client.resolveSnapshot(snapshot.publishedRoot, false);
		const entries = await client.fetchSummary(summaryRoot);
		await client.openSession(document, new Uint8Array());
		assert.equal(await client.latestSnapshot(), undefined);
		for (const entry of entries) await assert.rejects(client.fetchBlob(entry.blob));
	});

	it("copies a queued reconnect's Buffer before the caller can redirect later leaf waves", async () => {
		const other = await service.open(undefined, {});
		const original = await client.withNodeSession(async (session) => session.document);
		const id = Buffer.from(original);
		const nodes = await client.withNodeSession(async (current) => current);
		const upload = nodes.putBlob;
		let count = 0;
		let replacement: Promise<void> | undefined;
		nodes.putBlob = async (bytes) => {
			if (++count === 8) {
				replacement = client.openSession(id, new Uint8Array());
				id.set(other.document);
			}
			return upload(bytes);
		};
		try {
			const summary = tree(
				Object.fromEntries(
					Array.from({ length: 12 }, (_, i) => [`k${i}`, blob(`private${i}`)]),
				),
			);
			await storage.uploadInitialSummary(summary);
			await replacement;
			assert.equal(count, 13);
			await client.withNodeSession(async (session) =>
				assert.deepEqual(session.document, original),
			);
			assert.equal(await other.getSnapshot(), undefined);
		} finally {
			await other.close();
		}
	});

	it("does not replay an admitted batch on a different document", async () => {
		const other = await service.open(undefined, {});
		const document = other.document;
		await other.close();
		const first = await client.withNodeSession(async (current) => current);
		let reopened: Promise<void> | undefined;
		first.putNodes = async () => {
			reopened = client.openSession(document, new Uint8Array());
			throw Object.assign(new Error("lost response"), { kind: "Unavailable" });
		};
		await assert.rejects(
			new SummaryWriter(client).write(new SummaryDirectory()),
			/summary document changed/u,
		);
		await reopened;
	});

	it("checks strict positional metadata and accepts equivalent JSON", async () => {
		const encoder = new TextEncoder();
		const leaf = {
			kind: "blob",
			bytes: (await client.uploadBlob(encoder.encode("payload"))).digest,
		} as const;
		const empty = { kind: "node", bytes: await client.uploadNode([]) } as const;
		for (const children of [[], [empty, leaf]]) {
			await assert.rejects(
				client.fetchSummary(await client.uploadNode(children)),
				/names blob/u,
			);
		}
		for (const value of [
			"invalid",
			"{}",
			"[1]",
			"[]",
			'["x","x"]',
			'["z","a"]',
			'["\\ud800"]',
			'["\\udc00"]',
			'[""]',
			'["."]',
			'[".."]',
			'["a/b"]',
			'["a\\u0000b"]',
			new Uint8Array([91, 34, 255, 34, 93]),
		]) {
			const names = await client.uploadBlob(
				typeof value === "string" ? encoder.encode(value) : value,
			);
			const children = [leaf];
			if (typeof value === "string" && value.includes(",")) children.push(leaf);
			const root = await client.uploadNode([
				{ kind: "blob", bytes: names.digest },
				...children,
			]);
			await assert.rejects(client.fetchSummary(root));
			await assert.rejects(readDirectory(client, root));
		}
		const names = await client.uploadBlob(encoder.encode(' [ "\\u0078" ] '));
		const root = await client.uploadNode([{ kind: "blob", bytes: names.digest }, leaf]);
		assert.deepEqual(await client.fetchSummary(root), [
			{ path: encoder.encode("x"), blob: leaf.bytes },
		]);
		await assert.rejects(
			client.publishSummary([{ path: new Uint8Array([0xff]), blob: leaf.bytes }]),
		);
	});

	it("rejects illegal names on both publication paths and in handles before any upload", async () => {
		const base = await storage.uploadSummaryTree(tree({ "\ufffd": blob("valid") }));
		blobUploads = 0;
		directoryUploads = 0;
		for (const name of ["", ".", "..", "a/b", "a\0b", "\ud800", "\udc00"]) {
			const summary = tree({ [name]: blob("invalid") });
			await assert.rejects(storage.uploadSummaryTree(summary), /invalid summary/u);
			await assert.rejects(storage.uploadInitialSummary(summary), /invalid summary/u);
			await assert.rejects(
				storage.uploadSummaryTree(
					tree({
						bad: {
							type: SummaryType.Handle,
							handleType: SummaryType.Blob,
							handle: `/${name}`,
						},
					}),
					base,
				),
			);
		}
		assert.equal(blobUploads, 0);
		assert.equal(directoryUploads, 0);
	});

	it("sorts pairs by UTF-16, preserves leading BOMs and omits empty paths only from blob lists", async () => {
		const names = [
			"\uFEFFx",
			"x",
			"\uFFFD",
			"😀",
			"\\",
			'"',
			".sea-fluid-projection",
			"é",
			"e\u0301",
		];
		const summary = tree({
			...Object.fromEntries(names.map((name) => [name, blob(name)])),
			empty: tree({}),
		});
		const root = await storage.uploadSummaryTree(summary);
		const contents = await readDirectory(client, root);
		assert.deepEqual([...contents.keys()], [...names, "empty"].sort());
		for (const [name, id] of contents) {
			if (name === "empty") continue;
			assert.deepEqual(await client.fetchBlob(id.bytes), new TextEncoder().encode(name));
		}
		assert.equal((await client.fetchSummary(root)).length, names.length);
		await storage.uploadInitialSummary(summary);
		const snapshot = await client.latestSnapshot();
		assert.ok(snapshot);
		assert.deepEqual(
			(await client.resolveSnapshot(snapshot.publishedRoot, false)).summaryRoot,
			root,
		);
	});

	it("shares repeated names within each publication and not across concurrent summaries", async () => {
		const summary = tree(
			Object.fromEntries(
				Array.from({ length: 18 }, (_, index) => [`d${index}`, tree({ x: blob(`${index}`) })]),
			),
		);
		const counts = new Map<string, number>();
		const session = await client.withNodeSession(async (current) => current);
		const upload = session.putBlob;
		let active = 0;
		let peak = 0;
		session.putBlob = async (payload) => {
			const content = new TextDecoder().decode(payload);
			counts.set(content, (counts.get(content) ?? 0) + 1);
			peak = Math.max(peak, ++active);
			try {
				return await upload(payload);
			} finally {
				active--;
			}
		};
		await storage.uploadSummaryTree(summary);
		assert.equal(peak, 8);
		assert.equal(counts.get('["x"]'), 1);
		await Promise.all([
			storage.uploadInitialSummary(summary),
			storage.uploadSummaryTree(summary),
		]);
		assert.equal(counts.get('["x"]'), 3);
		assert.deepEqual(directoryReads, []);
	});

	it("drains admitted leaves on a failed names upload without publishing nodes or retaining the failed upload", async () => {
		const summary = tree(
			Object.fromEntries(
				Array.from({ length: 16 }, (_, index) => [`v${index}`, blob("value")]),
			),
		);
		const session = await client.withNodeSession(async (current) => current);
		const upload = session.putBlob;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = 0;
		session.putBlob = async (payload) => {
			started++;
			if (new TextDecoder().decode(payload).startsWith("[")) throw new Error("names failed");
			await gate;
			return upload(payload);
		};
		let settled = false;
		const failure = assert
			.rejects(storage.uploadSummaryTree(summary), /names failed/u)
			.finally(() => {
				settled = true;
			});
		await setImmediate();
		assert.equal(started, 8);
		assert.equal(settled, false);
		release();
		await failure;
		assert.equal(started, 8);
		assert.equal(directoryUploads, 0);
		session.putBlob = upload;
		assert.equal(
			(await client.fetchSummary(await storage.uploadSummaryTree(summary))).length,
			16,
		);
	});

	it("reuses subtree identities without reading descendants or rebuilding directories", async () => {
		const base = await storage.uploadSummaryTree(
			tree({
				stable: tree({ nested: tree({ leaf: blob("retained") }) }),
				single: blob("single"),
				empty: tree({}),
			}),
		);
		const entries = await readDirectory(client, base);
		const attachment = await client.uploadBlob(new TextEncoder().encode("attachment"));
		blobUploads = 0;
		directoryUploads = 0;
		directoryReads.length = 0;
		const root = await storage.uploadSummaryTree(
			tree({
				moved: { type: SummaryType.Handle, handleType: SummaryType.Tree, handle: "/stable" },
				empty: { type: SummaryType.Handle, handleType: SummaryType.Tree, handle: "/empty" },
				copied: { type: SummaryType.Handle, handleType: SummaryType.Blob, handle: "/single" },
				attachment: { type: SummaryType.Attachment, id: bytesToHex(attachment.digest) },
				changed: tree({ leaf: blob("new") }),
			}),
			base,
		);
		assert.equal(blobUploads, 3, "one new leaf and two names lists");
		assert.equal(directoryUploads, 2, "only changed and root directories are composed");
		assert.deepEqual(
			directoryReads,
			[bytesToHex(base)],
			"reuse must not read subtree contents",
		);
		const result = await readDirectory(client, root);
		assert.deepEqual(result.get("moved"), entries.get("stable"));
		assert.deepEqual(result.get("empty"), entries.get("empty"));
		const empty = result.get("empty");
		assert.ok(empty);
		assert.equal((await readDirectory(client, empty.bytes)).size, 0);
		assert.equal((await client.fetchSummary(root)).length, 4);
	});

	it("shares ancestor lookups between nested handles", async () => {
		const base = await storage.uploadSummaryTree(
			tree({ ancestor: tree({ left: blob("left"), right: blob("right") }) }),
		);
		blobUploads = 0;
		directoryUploads = 0;
		await storage.uploadSummaryTree(
			tree({
				a: {
					type: SummaryType.Handle,
					handleType: SummaryType.Blob,
					handle: "/ancestor/left",
				},
				b: {
					type: SummaryType.Handle,
					handleType: SummaryType.Blob,
					handle: "/ancestor/right",
				},
				all: { type: SummaryType.Handle, handleType: SummaryType.Tree, handle: "/" },
			}),
			base,
		);
		assert.equal(directoryReads.length, 2);
		assert.equal(new Set(directoryReads).size, 2);
		assert.equal(blobUploads, 1, "only root names");
		assert.equal(directoryUploads, 1);
	});

	it("validates missing bases, missing paths, and handle kinds before uploading", async () => {
		const base = await storage.uploadSummaryTree(tree({ leaf: blob("value") }));
		for (const [root, handle, handleType] of [
			[undefined, "/leaf", SummaryType.Blob],
			[base, "/missing", SummaryType.Blob],
			[base, "/leaf", SummaryType.Tree],
			[base, "/", SummaryType.Blob],
			[base, "/../leaf", SummaryType.Blob],
		] as const) {
			blobUploads = 0;
			directoryUploads = 0;
			await assert.rejects(
				storage.uploadSummaryTree(
					tree({
						changed: blob("must not upload"),
						bad: { type: SummaryType.Handle, handleType, handle },
					}),
					root,
				),
				/summary handle/u,
			);
			assert.equal(blobUploads, 0);
			assert.equal(directoryUploads, 0);
		}
	});
});
