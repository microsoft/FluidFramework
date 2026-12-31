/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

describe("fluid-fetch command launcher", () => {
	it("prints help and exits successfully", function () {
		this.timeout(15_000);
		const result = spawnSync(
			process.execPath,
			[fileURLToPath(new URL("../../bin/fluid-fetch", import.meta.url)), "--help"],
			{ encoding: "utf8", timeout: 10_000 },
		);

		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /Usage: fluid-fetch \[options] URL/);
		assert.equal(result.stderr, "");
	});
});
