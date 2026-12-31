/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { clamp } from "@fluidframework/core-utils/internal";

describe("CommonJS consumer", () => {
	it("can require and use the package's ESM entry point", () => {
		assert.equal(clamp(5, 0, 3), 3);
	});
});
