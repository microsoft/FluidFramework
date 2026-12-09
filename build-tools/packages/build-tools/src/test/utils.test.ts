/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert/strict";
import { describe, it } from "mocha";
import { getExecutableFromCommand } from "../common/utils.js";

describe("getExecutableFromCommand", () => {
	it("normalizes whitespace in multi-command handler names", () => {
		for (const command of [
			" flub\tcheck  policy ",
			"\tflub check\tpolicy --fix ",
			" flub\tcheck policy . ",
		]) {
			assert.equal(getExecutableFromCommand(command, []), "flub check policy");
		}
		assert.equal(getExecutableFromCommand(" biome\tcheck ", []), "biome check");
		assert.equal(
			getExecutableFromCommand(" custom\tcheck  files ", ["custom"]),
			"custom check files",
		);
	});
});
