/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert/strict";
import { describe, it } from "mocha";
import type { BuildPackage } from "../fluidBuild/buildGraph.js";
import { normalizeTsBuildInfo, TscTask } from "../fluidBuild/tasks/leaf/tscTask.js";
import { TaskFactory } from "../fluidBuild/tasks/taskFactory.js";

describe("TscTask", () => {
	it("rejects build mode during task creation, before cache checks or execution", () => {
		const packageNode = {
			pkg: {
				name: "test-tsc",
				nameColored: "test-tsc",
				directory: process.cwd(),
			},
			context: { taskStats: { leafTotalCount: 0 } },
		};
		const node = packageNode as BuildPackage;
		for (const command of ["tsc -b", "fluid-tsc module --build tsconfig.json"]) {
			assert.throws(
				() => new TscTask(node, command, node.context, "compile"),
				/TypeScript build mode.*not supported.*--project/,
			);
		}
		assert.doesNotThrow(
			() =>
				new TscTask(
					node,
					"tsc --project tsconfig.json --incremental",
					node.context,
					"compile",
				),
		);
	});

	it("rejects build mode through task-handler lookup despite command whitespace", () => {
		const packageNode = {
			pkg: {
				name: "test-tsc",
				nameColored: "test-tsc",
				directory: process.cwd(),
				packageJson: { scripts: {} },
			},
			context: { taskStats: { leafTotalCount: 0 } },
		};
		const node = packageNode as BuildPackage;
		for (const command of [
			"tsc\t--build",
			" tsc --build",
			"\t tsc \t-b ",
			"fluid-tsc\tmodule\t--build",
			" fluid-tsc commonjs -b",
		]) {
			assert.throws(
				() => TaskFactory.Create(node, command, node.context, [], "compile"),
				/TypeScript build mode.*not supported.*--project/,
				JSON.stringify(command),
			);
		}
		const command = " \ttsc\t--project tsconfig.json --incremental ";
		const task = TaskFactory.Create(node, command, node.context, [], "compile");
		assert.ok(task instanceof TscTask);
		assert.equal(task.command, command);
	});
});

describe("normalizeTsBuildInfo", () => {
	it("parses TS5.x format with program wrapper", () => {
		const ts5BuildInfo = {
			program: {
				fileNames: ["../lib.d.ts", "./src/index.ts"],
				fileInfos: ["abc123", { version: "def456", affectsGlobalScope: true }],
				options: {
					target: 1,
					module: 1,
					strict: true,
				},
				changeFileSet: [1],
				affectedFilesPendingEmit: undefined,
				emitDiagnosticsPerFile: undefined,
				semanticDiagnosticsPerFile: undefined,
			},
			version: "5.4.5",
		};

		const result = normalizeTsBuildInfo(ts5BuildInfo);

		assert.notEqual(result, undefined, "Expected a defined result");
		assert.ok(result);
		assert.deepEqual(result.program.fileNames, ["../lib.d.ts", "./src/index.ts"]);
		assert.deepEqual(result.program.fileInfos, [
			"abc123",
			{ version: "def456", affectsGlobalScope: true },
		]);
		assert.deepEqual(result.program.options, { target: 1, module: 1, strict: true });
		assert.deepEqual(result.program.changeFileSet, [1]);
		assert.equal(result.version, "5.4.5");
	});

	it("parses TS6 format with top-level keys (no program wrapper)", () => {
		const ts6BuildInfo = {
			fileNames: ["../lib.d.ts", "./src/index.ts"],
			fileIdsList: [[1, 2]],
			fileInfos: [
				{ version: "abc123", affectsGlobalScope: true, impliedFormat: 1 },
				{ version: "def456", impliedFormat: 99 },
			],
			root: [2],
			options: {
				composite: true,
				declaration: true,
				module: 100,
				target: 8,
				tsBuildInfoFile: "./tsconfig.tsbuildinfo",
			},
			referencedMap: [],
			affectedFilesPendingEmit: [2],
			emitSignatures: [],
			version: "6.0.3",
		};

		const result = normalizeTsBuildInfo(ts6BuildInfo);

		assert.notEqual(result, undefined, "Expected a defined result");
		assert.ok(result);
		assert.deepEqual(result.program.fileNames, ["../lib.d.ts", "./src/index.ts"]);
		assert.deepEqual(result.program.fileInfos, [
			{ version: "abc123", affectsGlobalScope: true, impliedFormat: 1 },
			{ version: "def456", impliedFormat: 99 },
		]);
		assert.deepEqual(result.program.options, {
			composite: true,
			declaration: true,
			module: 100,
			target: 8,
			tsBuildInfoFile: "./tsconfig.tsbuildinfo",
		});
		assert.deepEqual(result.program.affectedFilesPendingEmit, [2]);
		assert.equal(result.version, "6.0.3");
	});

	it("returns undefined for invalid input missing required keys", () => {
		const invalid = {
			someRandomKey: true,
			version: "5.4.5",
		};

		const result = normalizeTsBuildInfo(invalid);
		assert.equal(result, undefined);
	});

	it("returns undefined for partial TS5 format missing fileInfos", () => {
		const partial = {
			program: {
				fileNames: ["./src/index.ts"],
				options: { strict: true },
			},
			version: "5.4.5",
		};

		const result = normalizeTsBuildInfo(partial);
		assert.equal(result, undefined);
	});

	it("returns undefined for partial TS6 format missing options", () => {
		const partial = {
			fileNames: ["./src/index.ts"],
			fileInfos: ["abc123"],
			version: "6.0.3",
		};

		const result = normalizeTsBuildInfo(partial);
		assert.equal(result, undefined);
	});

	it("returns undefined for non-object input", () => {
		// The raw value comes from JSON.parse of a file on disk, so it can be any JSON value.
		assert.equal(normalizeTsBuildInfo(undefined), undefined);
		assert.equal(normalizeTsBuildInfo(null), undefined);
		assert.equal(normalizeTsBuildInfo("not an object"), undefined);
		assert.equal(normalizeTsBuildInfo(42), undefined);
	});

	it("returns undefined when the program wrapper is not an object", () => {
		const invalid = {
			program: "not an object",
			version: "5.4.5",
		};

		assert.equal(normalizeTsBuildInfo(invalid), undefined);
	});

	it("returns undefined for malformed required fields", () => {
		const malformedPrograms = [
			{ fileNames: "not an array", fileInfos: ["abc123"], options: {} },
			{ fileNames: ["./src/index.ts"], fileInfos: "not an array", options: {} },
			{ fileNames: ["./src/index.ts"], fileInfos: [42], options: {} },
			{ fileNames: ["./src/index.ts"], fileInfos: ["abc123"], options: "not an object" },
		];

		for (const program of malformedPrograms) {
			assert.equal(normalizeTsBuildInfo({ ...program, version: "6.0.3" }), undefined);
			assert.equal(normalizeTsBuildInfo({ program, version: "5.4.5" }), undefined);
		}
	});

	it("returns undefined for malformed optional array fields", () => {
		const optionalFields = [
			"affectedFilesPendingEmit",
			"emitDiagnosticsPerFile",
			"semanticDiagnosticsPerFile",
			"changeFileSet",
		] as const;

		for (const field of optionalFields) {
			const malformed = {
				fileNames: ["./src/index.ts"],
				fileInfos: ["abc123"],
				options: {},
				[field]: "not an array",
				version: "6.0.3",
			};
			assert.equal(normalizeTsBuildInfo(malformed), undefined);
		}
	});

	it("returns undefined for missing or malformed versions", () => {
		const program = {
			fileNames: ["./src/index.ts"],
			fileInfos: ["abc123"],
			options: {},
		};

		assert.equal(normalizeTsBuildInfo({ program }), undefined);
		assert.equal(normalizeTsBuildInfo({ program, version: 123 }), undefined);
		assert.equal(normalizeTsBuildInfo(program), undefined);
		assert.equal(normalizeTsBuildInfo({ ...program, version: 123 }), undefined);
	});

	it("handles TS6 format with semanticDiagnosticsPerFile errors", () => {
		const ts6WithErrors = {
			fileNames: ["./src/index.ts"],
			fileInfos: ["abc123"],
			options: { strict: true },
			semanticDiagnosticsPerFile: [[1, [{ code: 2322, message: "Type error" }]]],
			version: "6.0.3",
		};

		const result = normalizeTsBuildInfo(ts6WithErrors);

		assert.notEqual(result, undefined, "Expected a defined result");
		assert.ok(result);
		const diagnostics = result.program.semanticDiagnosticsPerFile;
		assert.ok(Array.isArray(diagnostics));
		assert.equal(diagnostics.length, 1);
		// The entry is an array (indicating errors), which the caller uses to detect issues
		assert.ok(Array.isArray(diagnostics[0]));
	});
});
