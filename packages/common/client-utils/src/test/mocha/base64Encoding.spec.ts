/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { fromBase64ToUtf8, fromUtf8ToBase64, toUtf8 } from "@fluid-internal/client-utils";

import { base64EncodingCases } from "../base64EncodingCases.js";

describe("base64Encoding", () => {
	const helpers = { fromBase64ToUtf8, fromUtf8ToBase64 };
	for (const testCase of base64EncodingCases) {
		it(testCase.name, () => {
			const actual =
				testCase.method === "toUtf8"
					? toUtf8(testCase.input, testCase.encoding)
					: helpers[testCase.method](testCase.input);
			assert.equal(actual, testCase.expected);
		});
	}
});
