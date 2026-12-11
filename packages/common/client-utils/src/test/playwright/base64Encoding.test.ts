/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import type * as base64Encoding from "../../base64Encoding.js";

test("base64 helpers work in a browser without Node.js Buffer", async ({ page }) => {
	await page.addScriptTag({
		path: fileURLToPath(new URL("base64Encoding.bundle.js", import.meta.url)),
	});
	const result = await page.evaluate(() => {
		const { fromBase64ToUtf8, fromUtf8ToBase64, toUtf8 } = (
			window as Window & typeof globalThis & { base64Encoding: typeof base64Encoding }
		).base64Encoding;
		return [
			fromBase64ToUtf8(fromUtf8ToBase64("hello world")),
			fromBase64ToUtf8("Y Q=ignored"),
			fromUtf8ToBase64("\uD800"),
			toUtf8("YQ==", "base64"),
			toUtf8("hello world", "utf8"),
			// eslint-disable-next-line unicorn/text-encoding-identifier-case -- Verify the supported alias.
			toUtf8("hello world", "utf-8"),
		];
	});
	expect(result).toEqual(["hello world", "a", "77+9", "a", "hello world", "hello world"]);
});
