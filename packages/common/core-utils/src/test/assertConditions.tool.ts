/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict } from "node:assert";
import { argv } from "node:process";

import { assert, debugAssert } from "@fluidframework/core-utils/internal";

const calls: string[] = [];
debugAssert(() => {
	calls.push("predicate");
	return true;
});
strict.throws(
	() =>
		assert(false, "ordinary assertion", () => {
			calls.push("message builder");
			return "details";
		}),
	/ordinary assertion/,
);
strict.deepEqual(calls, argv[2] === "production" ? [] : ["predicate", "message builder"]);
