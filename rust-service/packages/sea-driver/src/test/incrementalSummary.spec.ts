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
import { createMemoryService } from "@fluidframework/sea-typescript/internal";

import { SeaDocumentStorage, SeaSessionDriverClient } from "../index.js";
import { bytesToHex } from "../lifecycleHelpers.js";
import { readDirectory } from "../summaryCodec.js";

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
		const uploadBlob = client.uploadBlob.bind(client);
		client.uploadBlob = async (payload) => {
			blobUploads++;
			return uploadBlob(payload);
		};
		const uploadNode = client.uploadNode.bind(client);
		client.uploadNode = async (entries) => {
			directoryUploads++;
			return uploadNode(entries);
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

	it("sorts pairs by UTF-16, preserves leading BOMs and omits empty paths only when flattening", async () => {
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
		const summary = tree(Object.fromEntries(names.map((name) => [name, blob(name)])));
		const root = await storage.uploadSummaryTree(summary);
		const contents = await readDirectory(client, root);
		assert.deepEqual([...contents.keys()], [...names].sort());
		for (const [name, id] of contents) {
			assert.deepEqual(await client.fetchBlob(id.bytes), new TextEncoder().encode(name));
		}
		await storage.uploadInitialSummary(tree({ ...summary.tree, empty: tree({}) }));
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
		const upload = client.uploadBlob.bind(client);
		let active = 0;
		let peak = 0;
		client.uploadBlob = async (payload) => {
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
		const upload = client.uploadBlob.bind(client);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = 0;
		client.uploadBlob = async (payload) => {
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
		client.uploadBlob = upload;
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
