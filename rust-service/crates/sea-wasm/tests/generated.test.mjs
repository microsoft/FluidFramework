/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const bindings = createRequire(import.meta.url)(
	"../../../packages/sea-typescript/generated/memory/node/sea_wasm.js",
);

/** Opens a generated session without the TypeScript author's queue or cleanup on failure. */
async function openSession(t) {
	const service = new bindings.SeaMemoryService();
	const options = new bindings.SeaSessionOptions(undefined, false, 0, 0);
	const session = await service.open(undefined, options);
	t.after(async () => {
		await session.close();
		session.free();
		options.free();
		service.free();
	});
	return session;
}

test("raw submit closes the author on invalid tree conversion", async (t) => {
	const session = await openSession(t);
	const malformed = { kind: "blob", bytes: new Uint8Array() };
	await assert.rejects(session.submit(undefined, new Uint8Array(), malformed), {
		kind: "Rejected",
	});
	await assert.rejects(session.submit(undefined, new Uint8Array(), undefined), {
		kind: "Rejected",
	});
});

test("raw batch copies only the validated child extent even if a getter grows it", async (t) => {
	const session = await openSession(t);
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
		const stored = await session.getNode(root);
		try {
			assert.deepEqual(stored.map((child) => child.bytes), [leaf.bytes]);
		} finally {
			for (const child of stored) child.free();
		}
	} finally {
		root.free();
		leaf.free();
	}
});
