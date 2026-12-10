/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

// This import style is necessary to ensure the emitted JS code works in both CJS and ESM.
import debugPkg from "debug";

import { mixinDebugLogger } from "../debugLogger.js";

const { debug: registerDebug } = debugPkg;

describe("DebugLogger", () => {
	let output: string[];
	let enabledNamespaces: string;
	let debugLog: typeof registerDebug.log;
	let consoleError: typeof console.error;

	beforeEach(() => {
		output = [];
		const capture = (...args: unknown[]): void => {
			output.push(args.join(" "));
		};
		enabledNamespaces = registerDebug.disable();
		debugLog = registerDebug.log;
		registerDebug.log = capture;
		consoleError = console.error;
		console.error = capture;
	});

	afterEach(() => {
		registerDebug.log = debugLog;
		console.error = consoleError;
		registerDebug.enable(enabledNamespaces);
	});

	it("outputs events only for enabled namespaces", () => {
		const logger = mixinDebugLogger("debugLoggerTest");
		// The debug namespace of an event is the logger's namespace extended by the event name's prefix.
		registerDebug.enable("debugLoggerTest:debugLoggerTest:Enabled");

		logger.sendTelemetryEvent({ eventName: "Enabled:First" });
		logger.sendTelemetryEvent({ eventName: "Disabled:Second" });

		assert.equal(output.length, 1);
		assert(output[0].includes("First"));
	});

	it("outputs errors regardless of namespace", () => {
		const logger = mixinDebugLogger("debugLoggerTest");

		logger.sendTelemetryEvent({ eventName: "Disabled:First" });
		logger.sendErrorEvent({ eventName: "Disabled:Second" });

		assert.equal(output.length, 1);
		assert(output[0].includes("Second"));
	});
});
