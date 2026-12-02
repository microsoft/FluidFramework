/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import * as browser from "../../base64EncodingBrowser.js";
import { stringToBuffer } from "../../bufferBrowser.js";
import { fromBase64ToUtf8, fromUtf8ToBase64, toUtf8 } from "../../indexNode.js";

describe("base64Encoding", () => {
	it("round-trips correctly", async () => {
		const original = "hello world";
		const base64 = fromUtf8ToBase64(original);
		assert.equal(fromBase64ToUtf8(base64), original);
		assert.equal(toUtf8(base64, "base64"), original);
	});

	it("rejects missing browser blob content instead of encoding an empty string", () => {
		const missing = undefined as unknown as string;
		assert.throws(() => stringToBuffer(missing, "utf8"), TypeError);
		assert.throws(() => browser.fromUtf8ToBase64(missing), TypeError);
	});

	it("copies Uint8Array views but shares ArrayBuffer inputs in the browser", () => {
		const source = new Uint8Array([0, 65, 66, 0]);
		const view = source.subarray(1, 3) as unknown as string;
		const copy = new Uint8Array(stringToBuffer(view, "base64"));
		assert.equal(browser.fromUtf8ToBase64(view), "QUI=");
		assert.equal(browser.fromBase64ToUtf8(view), "AB");
		assert.equal(browser.toUtf8(view, "base64"), "AB");

		// For ArrayBuffers the second argument is a byte offset, not an encoding.
		// A string offset produces an empty view backed by the original buffer.
		const buffer = source.buffer as unknown as string;
		assert.equal(stringToBuffer(buffer, "utf8"), source.buffer);
		assert.equal(browser.fromBase64ToUtf8(buffer), "");
		assert.equal(browser.fromUtf8ToBase64(buffer), "");

		source.fill(0);
		assert.deepEqual(copy, new Uint8Array([65, 66]));
	});

	it("preserves browser handling of malformed base64 and unpaired surrogates", () => {
		assert.equal(browser.fromBase64ToUtf8("Y Q=ignored"), "a");
		assert.equal(browser.fromUtf8ToBase64("\uD800"), "77+9");
	});
});
