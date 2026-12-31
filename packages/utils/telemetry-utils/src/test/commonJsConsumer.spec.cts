/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { formatTick } from "@fluidframework/telemetry-utils/internal";

describe("CommonJS consumer", () => {
	it("can require and use the package's ESM entry point", () => {
		assert.equal(formatTick(1.5), 1);
	});
});
