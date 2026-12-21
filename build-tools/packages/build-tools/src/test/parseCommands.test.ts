/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";
import { parseConcurrentlyCommand } from "../fluidBuild/parseCommands.js";

describe("parseConcurrentlyCommand", () => {
	it("preserves direct commands alongside script aliases and wildcards", () => {
		const scripts: string[] = [];
		const commands: string[] = [];
		parseConcurrentlyCommand(
			`concurrently "tsc --project ./tsconfig.production.json" 'fluid-tsc module --project ./tsconfig.other.json' "echo done" npm:prepare "npm:compile:*"`,
			["prepare", "compile:main", "compile:other", "test"],
			(script) => scripts.push(script),
			(command) => commands.push(command),
		);
		assert.deepStrictEqual(scripts, ["prepare", "compile:main", "compile:other"]);
		assert.deepStrictEqual(commands, [
			"tsc --project ./tsconfig.production.json",
			"fluid-tsc module --project ./tsconfig.other.json",
			"echo done",
		]);
	});

	it("preserves inner quotes and backslashes when removing outer quoting", () => {
		const commands: string[] = [];
		parseConcurrentlyCommand(
			`concurrently ${String.raw`"tsc --project \"./production config.json\"" 'echo "quoted value"' "echo C:\\source"`}`,
			[],
			() => assert.fail("No script aliases expected"),
			(command) => commands.push(command),
		);
		assert.deepStrictEqual(commands, [
			'tsc --project "./production config.json"',
			'echo "quoted value"',
			String.raw`echo C:\source`,
		]);
	});
});
