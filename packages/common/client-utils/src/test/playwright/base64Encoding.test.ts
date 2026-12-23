/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import type * as base64Encoding from "../../base64Encoding.js";
import { base64EncodingCases } from "../base64EncodingCases.js";

test.beforeEach(async ({ page }) => {
	await page.addScriptTag({
		path: fileURLToPath(new URL("base64Encoding.bundle.js", import.meta.url)),
	});
});

for (const testCase of base64EncodingCases) {
	test(testCase.name, async ({ page }) => {
		const actual = await page.evaluate((c) => {
			const helpers = (
				window as Window & typeof globalThis & { base64Encoding: typeof base64Encoding }
			).base64Encoding;
			return c.method === "toUtf8"
				? helpers.toUtf8(c.input, c.encoding)
				: helpers[c.method](c.input);
		}, testCase);
		expect(actual).toBe(testCase.expected);
	});
}
