/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { ITelemetryBaseEvent } from "@fluidframework/core-interfaces";
import { createChildLogger } from "@fluidframework/telemetry-utils/internal";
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

	it("outputs events unchanged by the base logger, which also receives them", () => {
		const received: ITelemetryBaseEvent[] = [];
		const baseLogger = createChildLogger({
			logger: { send: (event): number => received.push(event) },
			namespace: "base",
			properties: { all: { fromBase: 1 } },
		});
		const logger = mixinDebugLogger("debugLoggerTest", baseLogger);
		registerDebug.enable("debugLoggerTest:debugLoggerTest:Enabled");

		logger.sendTelemetryEvent({ eventName: "Enabled:First" });

		// Had the base logger's namespace been added to the event first, it would not be output.
		assert.equal(output.length, 1);
		assert(output[0].includes("First"));
		assert.equal(received.length, 1);
		assert.equal(received[0].eventName, "base:debugLoggerTest:Enabled:First");
		assert.equal(received[0].fromBase, 1);
	});
});
