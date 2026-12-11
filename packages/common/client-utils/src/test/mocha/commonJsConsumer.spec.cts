/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";

import { IsoBuffer } from "@fluid-internal/client-utils";

describe("CommonJS consumer", () => {
	it("loads the Node.js implementation from the package entrypoint", () => {
		assert.equal(IsoBuffer, Buffer);
	});
});
