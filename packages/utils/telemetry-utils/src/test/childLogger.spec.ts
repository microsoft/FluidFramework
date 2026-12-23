/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	type ITelemetryBaseEvent,
	type ITelemetryBaseLogger,
	LogLevel,
} from "@fluidframework/core-interfaces";

import { ChildLogger, createChildLogger, createMultiSinkLogger } from "../logger.js";
import { MockLogger } from "../mockLogger.js";
import type { ITelemetryGenericEventExt } from "../telemetryTypes.js";

describe("ChildLogger", () => {
	it("Properties & Getters Propagate", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.testProperty !== true || event.testGetter !== true) {
					throw new Error("expected testProperty and testGetter on event");
				}
				sent = true;
			},
		};
		const childLogger1 = ChildLogger.create(logger, "test1", {
			all: {
				testProperty: true,
				testGetter: () => true,
			},
		});

		childLogger1.send({ category: "generic", eventName: "test1" }, LogLevel.essential);
		assert(sent, "event should be sent");

		sent = false;
		const childLogger2 = createChildLogger({ logger: childLogger1, namespace: "test2" });

		childLogger2.send({ category: "generic", eventName: "test2" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Undefined initial Properties and Getter", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.testProperty !== true || event.testGetter !== true) {
					throw new Error("expected testProperty and testGetter on event");
				}
				if (event.eventName !== "test1:test2:testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = createChildLogger({ logger, namespace: "test1" });

		sent = false;
		const childLogger2 = ChildLogger.create(childLogger1, "test2", {
			all: {
				testProperty: true,
				testGetter: () => true,
			},
		});

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Properties Are Combined", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.testProperty1 !== true || event.testProperty2 !== true) {
					throw new Error("expected testProperty1 and testProperty2 on event");
				}
				if (event.eventName !== "test1:test2:testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = ChildLogger.create(logger, "test1", {
			all: {
				testProperty1: true,
			},
		});

		const childLogger2 = ChildLogger.create(childLogger1, "test2", {
			all: {
				testProperty2: true,
			},
		});

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Getters Are Combined", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.testGetter1 !== true || event.testGetter2 !== true) {
					throw new Error("expected testGetter1 and testGetter2 on event");
				}
				if (event.eventName !== "test1:test2:testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = ChildLogger.create(logger, "test1", {
			all: {
				testGetter1: () => true,
			},
		});

		const childLogger2 = ChildLogger.create(childLogger1, "test2", {
			all: {
				testGetter2: () => true,
			},
		});

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Undefined initial namespace", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "test2:testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = createChildLogger({ logger });

		sent = false;
		const childLogger2 = createChildLogger({ logger: childLogger1, namespace: "test2" });

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Undefined second child namespace", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "test1:testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = createChildLogger({ logger, namespace: "test1" });

		sent = false;
		const childLogger2 = createChildLogger({ logger: childLogger1 });

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("Undefined namespace", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "testEvent") {
					throw new Error("expected combined namespace");
				}
				sent = true;
			},
		};
		const childLogger1 = createChildLogger({ logger });

		sent = false;
		const childLogger2 = createChildLogger({ logger: childLogger1 });

		childLogger2.send({ category: "generic", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "event should be sent");
	});

	it("should not send events with log level less than minloglevel", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "testEvent") {
					throw new Error("unexpected event");
				}
				sent = true;
			},

			minLogLevel: LogLevel.essential,
		};
		const childLogger1 = createChildLogger({ logger });

		childLogger1.send({ category: "error", eventName: "testEvent" }, LogLevel.essential);
		assert(sent, "essential event should be sent");

		sent = false;
		childLogger1.send({ category: "generic", eventName: "testEvent" }, LogLevel.info);
		assert(!sent, "info event should not be sent");

		sent = false;
		// @ts-expect-error - Testing with undefined logLevel for back-compat.
		childLogger1.send({ category: "generic", eventName: "testEvent" });
		assert(sent, "event with undefined logLevel should be sent");
	});

	it("should receive verbose events with min loglevel set as verbose", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "testEvent") {
					throw new Error("unexpected event");
				}
				sent = true;
			},

			minLogLevel: LogLevel.verbose,
		};
		const childLogger1 = createChildLogger({ logger });

		childLogger1.send({ category: "generic", eventName: "testEvent" }, LogLevel.verbose);
		assert(sent, "verbose event should be sent");

		sent = false;
		// @ts-expect-error - Testing with undefined logLevel for back-compat.
		childLogger1.send({ category: "error", eventName: "testEvent" });
		assert(sent, "event with undefined logLevel should be sent");
	});

	it("should not receive verbose events with no min loglevel", () => {
		let sent = false;
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "testEvent") {
					throw new Error("unexpected event");
				}
				sent = true;
			},
		};
		const childLogger1 = createChildLogger({ logger });

		// @ts-expect-error - Testing with undefined logLevel for back-compat.
		childLogger1.send({ category: "error", eventName: "testEvent" });
		assert(sent, "event with undefined logLevel should be sent");

		sent = false;
		childLogger1.send({ category: "generic", eventName: "testEvent" }, LogLevel.verbose);
		assert(!sent, "event should not be sent");
	});

	it("should be able to send events correctly according to loglevel if multisink logger is used inside childlogger", () => {
		let sent = false;
		const logger1: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				if (event.eventName !== "testEvent") {
					throw new Error("unexpected event");
				}
				sent = true;
			},
			minLogLevel: LogLevel.info,
		};
		const multiSinkLogger = createMultiSinkLogger({
			loggers: [logger1, new MockLogger(LogLevel.essential)],
		});
		const childLogger1 = createChildLogger({
			logger: multiSinkLogger,
		});

		childLogger1.send({ category: "generic", eventName: "testEvent" }, LogLevel.verbose);
		assert(!sent, "verbose event should not be sent");

		childLogger1.send({ category: "generic", eventName: "testEvent" }, LogLevel.info);
		assert(sent, "info event should be sent");
	});

	it("does not see changes made to property bags after it was created", () => {
		const events: ITelemetryBaseEvent[] = [];
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				events.push(event);
			},
		};
		const parentProperties = { all: { parentProp: 1 } };
		const parent = createChildLogger({ logger, properties: parentProperties });
		const inheritsParentProperties = createChildLogger({ logger: parent, namespace: "test" });
		const childProperties = { all: { childProp: 1 } };
		const hasChildProperties = createChildLogger({
			logger: createChildLogger({ logger }),
			properties: childProperties,
		});

		parentProperties.all.parentProp = 2;
		childProperties.all.childProp = 2;
		inheritsParentProperties.sendTelemetryEvent({ eventName: "inherits" });
		hasChildProperties.sendTelemetryEvent({ eventName: "has" });

		assert.strictEqual(events[0].parentProp, 1);
		assert.strictEqual(events[1].childProp, 1);
	});

	it("does not let a __proto__ event property set the prototype of sent events", () => {
		const events: ITelemetryBaseEvent[] = [];
		const logger: ITelemetryBaseLogger = {
			send(event: ITelemetryBaseEvent): void {
				events.push(event);
			},
		};
		const childLogger = createChildLogger({
			logger,
			properties: { all: { tag: "default", value: "default" } },
		});

		childLogger.sendTelemetryEvent(
			JSON.parse(
				'{"eventName":"test","__proto__":{"tag":"UserData","value":"private"}}',
			) as ITelemetryGenericEventExt,
		);

		const [sent] = events;
		assert.strictEqual(Object.getPrototypeOf(sent), Object.prototype);
		assert.deepStrictEqual(Object.keys(sent), ["category", "eventName", "tag", "value"]);
		assert.strictEqual(sent.tag, "default");
		assert.strictEqual(sent.value, "default");
	});
});
describe("logLevel forwarding", () => {
	function createRecordingSink(minLogLevel?: LogLevel): {
		sink: ITelemetryBaseLogger;
		recorded: { event: ITelemetryBaseEvent; logLevel: LogLevel | undefined }[];
	} {
		const recorded: { event: ITelemetryBaseEvent; logLevel: LogLevel | undefined }[] = [];
		const sink: ITelemetryBaseLogger = {
			send: (event, logLevel): void => {
				recorded.push({ event, logLevel });
			},
			minLogLevel,
		};
		return { sink, recorded };
	}

	it("Forwards LogLevel.essential to the sink when `sendTelemetryEvent` omits logLevel", () => {
		const { sink, recorded } = createRecordingSink();
		const child = createChildLogger({ logger: sink });

		child.sendTelemetryEvent({ eventName: "chainDefault" });

		assert.strictEqual(recorded[0]?.logLevel, LogLevel.essential);
	});

	it("Forwards explicit LogLevel.info to the sink via `sendTelemetryEvent`", () => {
		const { sink, recorded } = createRecordingSink();
		const child = createChildLogger({ logger: sink });

		child.sendTelemetryEvent({ eventName: "chainExplicit" }, undefined, LogLevel.info);

		assert.strictEqual(recorded[0]?.logLevel, LogLevel.info);
	});

	it("Forwards LogLevel.verbose to the sink via `sendTelemetryEvent`", () => {
		// You have to add a minLogLevel of verbose to the sink to receive verbose events, otherwise they will be dropped.
		const { sink, recorded } = createRecordingSink(LogLevel.verbose);
		const child = createChildLogger({ logger: sink });

		child.sendTelemetryEvent({ eventName: "chainDefault" }, undefined, LogLevel.verbose);

		assert.strictEqual(recorded[0]?.logLevel, LogLevel.verbose);
	});
});
