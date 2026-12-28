/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

describe("replayTool command launcher", () => {
	it("prints usage and rejects missing arguments", function () {
		this.timeout(15_000);
		const result = spawnSync(
			process.execPath,
			[fileURLToPath(new URL("../../bin/replayTool", import.meta.url))],
			{ encoding: "utf8", timeout: 10_000 },
		);

		assert.ifError(result.error);
		// process.exit(-1) uses 32 bits on Windows and 8 bits on POSIX.
		assert.equal(
			result.status,
			process.platform === "win32" ? 0xff_ff_ff_ff : 255,
			result.stderr,
		);
		assert.match(result.stdout, /Usage: replayTool \[options]/);
		assert.equal(result.stderr, "");
	});
});
