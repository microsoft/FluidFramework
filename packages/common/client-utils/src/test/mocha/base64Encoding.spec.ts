/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { fromBase64ToUtf8, fromUtf8ToBase64, toUtf8 } from "@fluid-internal/client-utils";

describe("base64Encoding", () => {
	it("round-trips correctly", () => {
		const original = "hello world";
		const base64 = "aGVsbG8gd29ybGQ=";
		assert.equal(fromUtf8ToBase64(original), base64);
		assert.equal(fromBase64ToUtf8(base64), original);
		assert.equal(toUtf8(base64, "base64"), original);
	});

	it("preserves UTF-8 input", () => {
		const original = "hello world";
		assert.equal(toUtf8(original, "utf8"), original);
		// eslint-disable-next-line unicorn/text-encoding-identifier-case -- Verify the supported alias.
		assert.equal(toUtf8(original, "utf-8"), original);
	});

	it("preserves handling of malformed base64 and unpaired surrogates", () => {
		// Tolerate whitespace and trailing data after base64 padding.
		assert.equal(fromBase64ToUtf8("Y Q=ignored"), "a");

		// Replace a lone UTF-16 surrogate with U+FFFD, whose UTF-8 bytes encode as "77+9".
		assert.equal(fromUtf8ToBase64("\uD800"), "77+9");
	});
});
