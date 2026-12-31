/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { afterEach, describe, it } from "mocha";
import type * as Generated from "../../../../packages/sea-typescript/generated/memory/node/sea_wasm.js";

const bindings = createRequire(import.meta.url)(
	"../../../../packages/sea-typescript/generated/memory/node/sea_wasm.js",
) as typeof Generated;

describe("Generated Rust binding ownership", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** Opens raw generated sessions so TypeScript wrapper guards cannot satisfy these assertions. */
	async function fixture() {
		const service = new bindings.SeaMemoryService();
		const options = new bindings.SeaSessionOptions(undefined, false, 0, 0);
		const sessions: Generated.SeaSession[] = [];
		cleanups.push(async () => {
			for (const session of sessions) {
				await session.close();
				session.free();
			}
			options.free();
			service.free();
		});
		const open = async (document?: Uint8Array): Promise<Generated.SeaSession> => {
			const session = await service.open(document, options);
			sessions.push(session);
			return session;
		};
		return { open };
	}

	it("rejects concurrent raw event reads and cancels the pending borrow", async () => {
		const { open } = await fixture();
		const session = await open();
		const stream = session.read(undefined, undefined);
		let pending: Promise<unknown> | undefined;
		try {
			for (;;) {
				const progress = await stream.next();
				assert.equal(progress.kind, "progress");
				if (progress.status === "AwaitingNewItems") break;
			}
			pending = stream.next();
			await assert.rejects(stream.next(), { kind: "Rejected" });
			stream.cancel();
			assert.equal(await pending, undefined);
			assert.equal(await stream.next(), undefined);
		} finally {
			stream.cancel();
			await pending;
			stream.free();
		}
	});

	it("session close releases raw signals and wakes their pending borrow without closing peers", async () => {
		const { open } = await fixture();
		const session = await open();
		const peer = await open(session.document);
		const signals = await session.openSignals(new Uint8Array([1]), new Uint8Array([2]));
		let pending: Promise<unknown> | undefined;
		try {
			const initial = await signals.next();
			assert.equal(initial.kind, "members");
			assert.deepEqual(initial.members, [
				{ id: new Uint8Array([1]), metadata: new Uint8Array([2]) },
			]);
			pending = signals.next();
			await session.close();
			assert.equal(await pending, undefined);
			assert.equal(
				typeof (await peer.submit(undefined, new Uint8Array([3]), undefined)),
				"bigint",
			);
		} finally {
			await signals.close();
			await pending;
			signals.free();
		}
	});

	it("raw submit closes the author on invalid tree conversion", async () => {
		const { open } = await fixture();
		const session = await open();
		const malformed = { kind: "blob", bytes: new Uint8Array() };
		// @ts-expect-error Exercise invalid JavaScript input without a TypeScript wrapper.
		await assert.rejects(session.submit(undefined, new Uint8Array(), malformed), {
			kind: "Rejected",
		});
		await assert.rejects(session.submit(undefined, new Uint8Array(), undefined), {
			kind: "Rejected",
		});
	});

	it("raw batch copies only the validated child extent even if a getter grows it", async () => {
		const { open } = await fixture();
		const session = await open();
		const leaf = await session.putBlob(new Uint8Array([1]));
		const root = session.nodeId([leaf]);
		try {
			const children = [leaf];
			Object.defineProperty(children, 0, {
				get() {
					children.push(leaf);
					return leaf;
				},
			});
			const pending = session.putNodes([children]);
			assert.equal(children.length, 2);
			assert.deepEqual(await pending, []);
			const stored: Generated.SeaTreeId[] = await session.getNode(root);
			try {
				assert.deepEqual(
					stored.map((child) => child.bytes),
					[leaf.bytes],
				);
			} finally {
				for (const child of stored) child.free();
			}
		} finally {
			root.free();
			leaf.free();
		}
	});

	it("rejects malformed raw node inputs before publishing content", async () => {
		const { open } = await fixture();
		const session = await open();
		const blob = await session.putBlob(new Uint8Array([7]));
		try {
			const missing = bindings.SeaTreeId.node(new Uint8Array(32).fill(0xff));
			try {
				await assert.rejects(session.putNode([blob, missing]), { kind: "Rejected" });
			} finally {
				missing.free();
			}
			await assert.rejects(session.getNode(blob), { kind: "Rejected" });
			assert.throws(() => bindings.SeaTreeId.blob(new Uint8Array()), { kind: "Rejected" });
			assert.throws(() => bindings.SeaTreeId.node(blob.bytes), { kind: "Rejected" });
			assert.deepEqual(await session.getBlob(blob), new Uint8Array([7]));
		} finally {
			blob.free();
		}
	});
});
