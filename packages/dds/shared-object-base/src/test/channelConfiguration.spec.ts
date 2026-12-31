/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/* eslint-disable unicorn/no-null -- JSON null must be accepted, unlike undefined. */

import { strict as assert } from "node:assert";

import { DataProcessingError } from "@fluidframework/telemetry-utils/internal";
import {
	MockFluidDataStoreRuntime,
	validateAssertionError,
} from "@fluidframework/test-runtime-utils/internal";

import {
	ChannelConfigurationController,
	type ChannelConfiguration,
	type ChannelConfigurationChange,
	type ChannelConfigurationControllerOptions,
	type ChannelConfigurationDefinition,
	type ChannelConfigurationAttachedContext,
	type ConfigurationChangeResult,
} from "../channelConfiguration.js";
import {
	parseChannelConfigurationState,
	hasChannelConfigurationMarker,
	parseChannelConfigurationMessage,
	assertOrdinaryChannelMessage,
	type ChannelConfigurationMessageV1,
	type ChannelConfigurationValuesV1,
} from "../channelConfigurationFormat.js";

const definition: ChannelConfigurationDefinition<ChannelConfiguration> = {
	defaultConfiguration: {},
	assertValidConfiguration(values): asserts values is ChannelConfiguration {
		assert(!Object.hasOwn(values, "unsupported"), "Unsupported channel configuration values");
	},
	assertValidTransition(_previous, next) {
		if (next.unsafe === true) {
			throw new Error("Unsafe transition");
		}
	},
};

function harness(
	options: Partial<ChannelConfigurationControllerOptions<ChannelConfiguration>> = {},
): {
	controller: ChannelConfigurationController<ChannelConfiguration>;
	submitted: { message: ChannelConfigurationMessageV1; metadata: unknown }[];
	changes: ChannelConfigurationChange<ChannelConfiguration>[];
	disposals: unknown[];
	outcomes: ConfigurationChangeResult<ChannelConfiguration>[];
} {
	const submitted: { message: ChannelConfigurationMessageV1; metadata: unknown }[] = [];
	const changes: ChannelConfigurationChange<ChannelConfiguration>[] = [];
	const disposals: unknown[] = [];
	const outcomes: ConfigurationChangeResult<ChannelConfiguration>[] = [];
	const controller = new ChannelConfigurationController({
		definition,
		state: { version: 1, revision: 0, values: { enabled: true } },
		isAttached: () => true,
		assertCanChange: () => {},
		submit: (message, metadata) => submitted.push({ message, metadata }),
		...options,
	});
	const offChanged = controller.events.on("changed", (change) => changes.push(change));
	const offProcessed = controller.events.on("processed", (result) => outcomes.push(result));
	const offDisposed = controller.events.on("disposed", (error) => {
		disposals.push(error);
		offChanged();
		offProcessed();
		offDisposed();
	});
	return { controller, submitted, changes, disposals, outcomes };
}

function context(
	local: boolean = true,
	messageIndex: number = 0,
): ChannelConfigurationAttachedContext {
	return {
		source: "sequenced",
		sequenceNumber: 10,
		clientSequenceNumber: messageIndex + 1,
		messageIndex,
		local,
	};
}

function proposal(
	expectedRevision: number,
	values: ChannelConfigurationValuesV1,
): ChannelConfigurationMessageV1 {
	return {
		version: 1,
		isChannelConfigurationOp: true,
		type: "set",
		expectedRevision,
		values,
	};
}

describe("ChannelConfigurationController", () => {
	it("applies one winner and one conflict for competing clients at the same revision", () => {
		const first = harness();
		const second = harness();
		first.controller.set({ enabled: false });
		second.controller.set({ enabled: null });
		const firstOp = first.submitted.at(0);
		const secondOp = second.submitted.at(0);
		assert(firstOp !== undefined);
		assert(secondOp !== undefined);
		assert.equal(firstOp.message.expectedRevision, secondOp.message.expectedRevision);
		assert.equal(first.controller.current.revision, 0);
		assert.equal(second.controller.current.revision, 0);

		assert.equal(first.controller.process(firstOp.message, context()), undefined);
		second.controller.process(firstOp.message, context(false));
		first.controller.process(secondOp.message, context(false, 1));
		second.controller.process(secondOp.message, context(true, 1));
		const winner = first.outcomes[0];
		const loser = second.outcomes[1];
		assert(winner !== undefined);
		assert(loser !== undefined);
		assert.equal(winner.status, "applied");
		assert.equal(loser.status, "conflict");
		assert.equal(winner.source, "sequenced");
		assert.equal(loser.source, "sequenced");
		assert.deepEqual(first.controller.current, second.controller.current);
		assert.equal(first.changes.length, 1);
		assert.equal(second.changes.length, 1);
		assert.equal(winner.current.revision, 1);
		assert.deepEqual(loser.current.values, { enabled: false });
	});

	it("restores a serialized state and converges on subsequent serialized sets", () => {
		const original = harness();
		const values = { enabled: false, policy: { retained: [true, null] } };
		original.controller.set(values);
		const sent = original.submitted.at(0);
		assert(sent !== undefined);
		const wire: unknown = JSON.parse(JSON.stringify(sent.message));
		original.controller.process(wire, context());
		assert.equal(original.outcomes.at(-1)?.status, "applied");

		const state: unknown = JSON.parse(
			JSON.stringify({ version: 1, ...original.controller.current }),
		);
		const restored = harness({ state });
		assert.deepEqual(restored.controller.current, { revision: 1, values });
		assert.equal(restored.changes.length, 0);

		restored.controller.set({ enabled: true });
		const advance = restored.submitted.at(0);
		assert(advance !== undefined);
		assert.equal(advance.message.expectedRevision, 1);
		const nextWire: unknown = JSON.parse(JSON.stringify(advance.message));
		restored.controller.process(nextWire, context(true, 1));
		assert.equal(restored.outcomes.at(-1)?.status, "applied");
		original.controller.process(nextWire, context(false, 1));
		assert.deepEqual(restored.controller.current, { revision: 2, values: { enabled: true } });
		restored.controller.process(wire, context(false, 2));
		assert.equal(restored.outcomes.at(-1)?.status, "conflict");
		assert.deepEqual(restored.controller.current, original.controller.current);
		assert.deepEqual(
			restored.changes.map((change) => change.current.revision),
			[2],
		);
		assert.deepEqual(
			original.changes.map((change) => change.current.revision),
			[1, 2],
		);
	});

	it("submits multiple proposals without completion metadata or optimistic changes", () => {
		const { controller, submitted, changes, outcomes } = harness();
		const previous = controller.current;
		assert.equal(controller.set({ enabled: false }), undefined);
		assert.equal(controller.set({}), undefined);
		assert.equal(controller.current, previous);
		assert.equal(changes.length, 0);
		const firstOp = submitted.at(0);
		const secondOp = submitted.at(1);
		assert(firstOp !== undefined);
		assert(secondOp !== undefined);
		assert.equal(firstOp.metadata, undefined);
		assert.equal(secondOp.metadata, undefined);
		assert.deepEqual(JSON.parse(JSON.stringify(firstOp.message)), {
			version: 1,
			isChannelConfigurationOp: true,
			type: "set",
			expectedRevision: 0,
			values: { enabled: false },
		});
		controller.process(secondOp.message, context());
		controller.process(firstOp.message, context(true, 1));
		assert.deepEqual(
			outcomes.map((result) => result.status),
			["applied", "conflict"],
		);
		assert.equal(changes.length, 1);
		assert.equal(submitted.length, 2);
	});

	it("increments every committed replacement, including identical, removed, disabled, and repeated values", () => {
		const { controller, changes } = harness();
		const replacements: ChannelConfigurationValuesV1[] = [
			{ enabled: true },
			{ enabled: false },
			{},
			{ enabled: null },
			{ enabled: true },
		];
		for (const [index, values] of replacements.entries()) {
			controller.process(proposal(index, values), context(false, index));
			assert.equal(controller.current.revision, index + 1);
			assert.deepEqual(controller.current.values, values);
			const change = changes.at(index);
			assert(change !== undefined);
			assert.equal(change.source, "sequenced");
			assert.equal(change.current, controller.current);
		}
		assert.equal(changes.length, replacements.length);
		const firstChange = changes.at(0);
		assert(firstChange !== undefined);
		assert.equal(firstChange.previous.revision, 0);
	});

	it("does not interpret unsupported obsolete values on a conflict", () => {
		let validations = 0;
		const { controller, changes, outcomes } = harness({
			definition: {
				...definition,
				assertValidConfiguration(next): asserts next is ChannelConfiguration {
					validations++;
					definition.assertValidConfiguration(next);
				},
				assertValidTransition(previous, next) {
					validations++;
					definition.assertValidTransition(previous, next);
				},
			},
		});
		controller.process(proposal(0, {}), context(false));
		const before = validations;
		controller.process(proposal(0, { unsupported: true }), context(false, 1));
		const result = outcomes.at(-1);
		assert(result !== undefined);
		assert.equal(result.status, "conflict");
		assert.equal(validations, before);
		assert.equal(changes.length, 1);
	});

	it("updates the getter and notifies synchronously during processing, not submission", () => {
		const { controller, submitted, outcomes } = harness();
		const order: string[] = [];
		controller.events.on("changed", (change) => {
			assert.equal(controller.current, change.current);
			assert.equal(change.previous.revision, order.length);
			assert.equal(change.current.revision, order.length + 1);
			order.push("callback");
		});
		controller.set({});
		assert.deepEqual(order, []);
		const sent = submitted.at(0);
		assert(sent !== undefined);
		controller.process(sent.message, context());
		const result = outcomes[0];
		assert(result !== undefined);
		assert.deepEqual(order, ["callback"]);
		controller.process(proposal(1, { enabled: false }), context(false, 1));
		assert.equal(result.current.revision, 1);
		assert.equal(controller.current.revision, 2);
		assert.deepEqual(order, ["callback", "callback"]);
	});

	it("emits complete processing outcomes after changed and before returning, including conflicts", () => {
		const { controller, outcomes } = harness();
		const order: string[] = [];
		controller.events.on("changed", () => {
			order.push("changed");
			assert.throws(
				() => controller.assertCanSubmit(),
				validateAssertionError(/configuration callback/),
			);
		});
		controller.events.on("processed", (result) => {
			assert.equal(result.current, controller.current);
			assert.doesNotThrow(() => controller.assertCanSubmit());
			order.push(result.status);
		});
		const appliedContext = context(false, 3);
		controller.process(proposal(0, {}), appliedContext);
		order.push("returned");
		const accepted = controller.current;
		const conflictContext = context(true, 4);
		controller.process(proposal(0, { unsupported: true }), conflictContext);
		order.push("returned");
		assert.deepEqual(order, ["changed", "applied", "returned", "conflict", "returned"]);
		assert.deepEqual(outcomes, [
			{ ...appliedContext, status: "applied", current: accepted },
			{ ...conflictContext, status: "conflict", current: accepted },
		]);
	});

	for (const conflict of [false, true]) {
		it(`propagates a ${conflict ? "conflict" : "applied"} outcome observer error without closing the controller`, () => {
			const { controller, outcomes, disposals } = harness();
			if (conflict) {
				controller.process(proposal(0, {}), context(false));
			}
			const before = outcomes.length;
			const failure = new Error("Telemetry observer failed");
			const offProcessed = controller.events.on("processed", () => {
				throw failure;
			});
			let laterObserverCalls = 0;
			const offLater = controller.events.on("processed", () => {
				laterObserverCalls++;
			});
			assert.throws(
				() => controller.process(proposal(0, {}), context()),
				(error) => error === failure,
			);
			assert.equal(outcomes.length, before + 1);
			assert.equal(outcomes.at(-1)?.status, conflict ? "conflict" : "applied");
			assert.equal(laterObserverCalls, 0);
			assert.equal(disposals.length, 0);
			assert.doesNotThrow(() => controller.assertCanSubmit());
			offProcessed();
			offLater();
			controller.process(proposal(1, { enabled: false }), context(false, 1));
			assert.equal(controller.current.revision, 2);
			assert.equal(outcomes.at(-1)?.status, "applied");
		});
	}

	it("uses standard duplicate registration and in-flight subscription semantics", () => {
		const { controller } = harness();
		const calls: string[] = [];
		const late = (): void => {
			calls.push("late");
		};
		const second = (): void => {
			calls.push("second");
		};
		const offFirst = controller.events.on("changed", () => {
			calls.push("first");
			offSecond();
			controller.events.on("changed", late);
			offFirst();
		});
		const offSecond = controller.events.on("changed", second);
		assert.throws(
			() => controller.events.on("changed", second),
			/register the same listener object twice/,
		);
		controller.process(proposal(0, {}), context(false));
		assert.deepEqual(calls, ["first"]);
		offFirst();
		offSecond();
		controller.process(proposal(1, {}), context(false, 1));
		assert.deepEqual(calls, ["first", "late"]);
		controller.events.off("changed", late);
		controller.events.off("changed", late);
		controller.process(proposal(2, {}), context(false, 2));
		assert.deepEqual(calls, ["first", "late"]);
	});

	it("applies repeated detached changes immediately without submit or service sequence fields", () => {
		const { controller, submitted, changes, outcomes } = harness({ isAttached: () => false });
		assert.equal(controller.set({ enabled: false }), undefined);
		assert.deepEqual(controller.current.values, { enabled: false });
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
		controller.set({});
		controller.set({});
		assert.equal(controller.current.revision, 3);
		assert.equal(changes.length, 3);
		assert.equal(submitted.length, 0);
		assert.equal(outcomes.length, 0);
		for (const [index, change] of changes.entries()) {
			assert.equal(change.source, "local");
			assert.equal(change.current.revision, index + 1);
			assert.equal("sequenceNumber" in change, false);
			assert.equal("messageIndex" in change, false);
		}
	});

	it("uses attachment rather than connection state to choose authority", () => {
		let attached = false;
		const { controller, submitted, changes, outcomes } = harness({
			isAttached: () => attached,
		});
		controller.set({});
		assert.equal(changes[0]?.source, "local");
		attached = true;
		controller.set({ enabled: false });
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
		const sent = submitted.at(0);
		assert(sent !== undefined);
		assert.equal(sent.message.expectedRevision, 1);
		controller.process(sent.message, context());
		assert.equal(outcomes.at(-1)?.source, "sequenced");
		assert.equal(controller.current.revision, 2);
	});

	it("throws local validation errors without submitting and permits a subsequent valid proposal", () => {
		for (const attached of [true, false]) {
			const { controller, submitted, outcomes } = harness({ isAttached: () => attached });
			assert.throws(() => controller.set({ unsupported: true }), /Unsupported/);
			assert.throws(() => controller.set({ unsafe: true }), /Unsafe transition/);
			assert.equal(controller.current.revision, 0);
			assert.equal(submitted.length, 0);
			controller.set({});
			if (attached) {
				const sent = submitted.at(0);
				assert(sent !== undefined);
				controller.process(sent.message, context());
				assert.equal(outcomes.at(-1)?.status, "applied");
			}
			assert.equal(controller.current.revision, 1);
		}
	});

	it("enforces the injected lifecycle guard for both attached and unattached changes", () => {
		for (const attached of [true, false]) {
			const { controller, submitted } = harness({
				isAttached: () => attached,
				assertCanChange: () => {
					throw new Error("Read-only or prohibited phase");
				},
			});
			assert.throws(() => controller.set({}), /Read-only/);
			assert.equal(submitted.length, 0);
			controller.process(proposal(0, {}), context(false));
			assert.equal(controller.current.revision, 1);
		}
	});

	it("throws a failed submission and closes the controller", () => {
		const failure = new Error("Transport failed");
		let fail = false;
		const sent: { message: ChannelConfigurationMessageV1; metadata: unknown }[] = [];
		const { controller, changes, disposals } = harness({
			submit: (message, metadata) => {
				if (fail) {
					throw failure;
				}
				sent.push({ message, metadata });
			},
		});
		controller.set({});
		fail = true;
		assert.throws(
			() => controller.set({ enabled: false }),
			(error) => error === failure,
		);
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
		assert.equal(sent.length, 1);
		fail = false;
		assert.throws(
			() => controller.set({}),
			(error) => error === failure,
		);
		assert.equal(sent.length, 1);
		assert.equal(disposals.length, 1);
		assert.equal(disposals[0], failure);
	});

	it("blocks new proposals on disposal and preserves the original close error", () => {
		const { controller, submitted, changes, disposals } = harness();
		const failure = new Error("Runtime closed");
		controller.set({});
		controller.set({ enabled: false });
		controller.dispose(failure);
		controller.dispose(new Error("Later close"));
		assert.throws(
			() => controller.set({}),
			(error) => error === failure,
		);
		assert.throws(
			() => controller.process(proposal(0, {}), context(false)),
			(error) => error === failure,
		);
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
		assert.equal(submitted.length, 2);
		assert.equal(disposals.length, 1);
		assert.equal(disposals[0], failure);
	});

	for (const lifecycle of ["reSubmit", "applyStashedOp"] as const) {
		it(`treats a failed ${lifecycle} submission as fatal and preserves the original error`, () => {
			const failure = new Error("Replay transport failed");
			let fail = false;
			let submissions = 0;
			const { controller, disposals } = harness({
				submit: () => {
					submissions++;
					if (fail) {
						throw failure;
					}
				},
			});
			controller.set({});
			controller.set({ enabled: false });
			fail = true;
			assert.throws(
				() => controller[lifecycle](proposal(0, {}), undefined),
				(error) => error === failure,
			);
			fail = false;
			assert.throws(
				() => controller.set({}),
				(error) => error === failure,
			);
			assert.equal(submissions, 3);
			assert.equal(disposals.length, 1);
			assert.equal(disposals[0], failure);
		});
	}

	it("throws a default error when disposed without a reason", () => {
		const { controller, disposals } = harness();
		controller.set({});
		controller.dispose();
		assert.equal(disposals.length, 1);
		assert(disposals[0] instanceof Error);
		assert.throws(
			() => controller.set({}),
			(error) => error === disposals[0],
		);
	});

	it("prohibits reentrant proposals and ordinary submission during callbacks", () => {
		const { controller } = harness({ isAttached: () => false });
		controller.events.on("changed", () => {
			assert.throws(
				() => controller.set({}),
				validateAssertionError(/configuration callback/),
			);
			assert.throws(
				() => controller.assertCanSubmit(),
				validateAssertionError(/configuration callback/),
			);
		});
		controller.set({});
		assert.equal(controller.current.revision, 1);
	});

	it("replays stale state-dependent transitions without validation, activation, or retagging", () => {
		let validations = 0;
		const { controller, submitted, changes, outcomes } = harness({
			state: { version: 1, revision: 0, values: { state: "A" } },
			definition: {
				...definition,
				assertValidConfiguration(_next): asserts _next is ChannelConfiguration {
					validations++;
				},
				assertValidTransition(previous, next) {
					validations++;
					assert(
						!(previous.state === "C" && next.state === "B"),
						"Cannot transition from C to B",
					);
				},
			},
		});
		controller.set({ state: "B" });
		const original = submitted.at(0);
		assert(original !== undefined);
		controller.process(proposal(0, { state: "C" }), context(false));
		const current = controller.current;
		const beforeReplay = validations;
		const replayMetadata = { restored: true };
		controller.reSubmit(original.message, replayMetadata);
		const resubmitted = submitted.at(1);
		assert(resubmitted !== undefined);
		assert.equal(resubmitted.message.expectedRevision, 0);
		assert.equal(resubmitted.message, original.message);
		assert.equal(resubmitted.metadata, replayMetadata);
		controller.applyStashedOp(original.message);
		assert.equal(submitted.length, 3);
		const restored = submitted.at(2);
		assert(restored !== undefined);
		assert.equal(restored.message, original.message);
		assert.equal(restored.metadata, undefined);
		assert.equal(validations, beforeReplay);
		assert.equal(controller.current, current);
		assert.equal(changes.length, 1);
		controller.process(resubmitted.message, context());
		controller.process(restored.message, context(true, 1));
		assert.deepEqual(
			outcomes.map((result) => result.status),
			["applied", "conflict", "conflict"],
		);
		assert.equal(controller.current, current);
		assert.equal(changes.length, 1);
	});

	it("reconstructs a stashed configuration for acknowledgement without activating it", () => {
		const { controller, submitted, changes } = harness();
		const initial = controller.current;
		const stashed = {
			version: 1,
			isChannelConfigurationOp: true,
			type: "set",
			expectedRevision: 0,
			values: {},
		};
		controller.applyStashedOp(stashed);
		assert.equal(submitted.length, 1);
		const restored = submitted.at(0);
		assert(restored !== undefined);
		assert.equal(restored.message, stashed);
		assert.equal(restored.metadata, undefined);
		assert.equal(controller.current, initial);
		assert.equal(changes.length, 0);
		controller.process(restored.message, context());
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
	});

	for (const lifecycle of ["reSubmit", "applyStashedOp", "rollback"] as const) {
		it(`rejects an obsolete untyped proposal during ${lifecycle} and closes the controller`, () => {
			const { controller, changes, disposals } = harness();
			controller.set({});
			const untyped = {
				version: 1,
				isChannelConfigurationOp: true,
				expectedRevision: 0,
				values: {},
			};
			assert.throws(
				() => {
					if (lifecycle === "rollback") {
						controller.rollback(untyped);
					} else {
						controller[lifecycle](untyped, undefined);
					}
				},
				validateAssertionError(/operation kind/),
			);
			assert.throws(
				() => controller.set({}),
				(error) => error === disposals[0],
			);
			assert.equal(controller.current.revision, 0);
			assert.equal(changes.length, 0);
		});
	}

	it("validates rolled-back proposals without changing accepted state or preventing later changes", () => {
		const { controller, submitted, changes, disposals, outcomes } = harness();
		const initial = controller.current;
		controller.set({});
		controller.set({ enabled: false });
		const rolledBackOp = submitted.at(0);
		assert(rolledBackOp !== undefined);
		controller.rollback(rolledBackOp.message);
		controller.rollback(rolledBackOp.message);
		assert.equal(controller.current, initial);
		assert.equal(changes.length, 0);
		assert.equal(disposals.length, 0);
		const survivingOp = submitted.at(1);
		assert(survivingOp !== undefined);
		controller.process(survivingOp.message, context());
		assert.equal(outcomes.at(-1)?.status, "applied");
		assert.equal(controller.current.values.enabled, false);
		controller.dispose();
	});

	it("closes and propagates an accepted replacement callback failure", () => {
		const { controller, submitted, disposals, outcomes } = harness();
		const failure = new Error("Callback failed");
		controller.set({});
		controller.set({ enabled: false });
		controller.events.on("changed", () => {
			throw failure;
		});
		const sent = submitted.at(0);
		assert(sent !== undefined);
		assert.throws(
			() => controller.process(sent.message, context()),
			(error) => error === failure,
		);
		assert.throws(
			() => controller.set({}),
			(error) => error === failure,
		);
		assert.equal(disposals.length, 1);
		assert.equal(disposals[0], failure);
		assert.equal(outcomes.length, 0);
	});

	it("treats local callback failure as fatal rather than rolling back and continuing", () => {
		const { controller, submitted, disposals } = harness({ isAttached: () => false });
		const failure = new Error("Local callback failed");
		controller.events.on("changed", () => {
			throw failure;
		});
		assert.throws(
			() => controller.set({}),
			(error) => error === failure,
		);
		assert.equal(controller.current.revision, 1);
		assert.throws(() => controller.set({ enabled: false }), /Local callback failed/);
		assert.equal(submitted.length, 0);
		assert.equal(disposals.length, 1);
		assert.equal(disposals[0], failure);
	});

	for (const attached of [false, true]) {
		it(`throws during ${attached ? "attached" : "detached"} application after runtime disposal and allows subscriber cleanup`, () => {
			const { controller, submitted, disposals, outcomes } = harness({
				isAttached: () => attached,
			});
			const runtime = new MockFluidDataStoreRuntime();
			const failure = new Error("Disposed during notification");
			runtime.once("dispose", () => controller.dispose(failure));
			const order: string[] = [];
			let laterListenerCalls = 0;
			const offClosing = controller.events.on("changed", () => {
				order.push("closing");
				runtime.dispose();
				order.push("closed");
			});
			const offUnsubscribed = controller.events.on("changed", () => {
				order.push("unsubscribed");
			});
			const offDisposed = controller.events.on("disposed", (error) => {
				assert.equal(error, failure);
				offClosing();
				offUnsubscribed();
				offDisposed();
				order.push("disposed");
			});
			const offRemaining = controller.events.on("changed", () => {
				laterListenerCalls++;
			});
			if (attached) {
				controller.set({});
				controller.set({ enabled: false });
				const sent = submitted.at(0);
				assert(sent !== undefined);
				assert.throws(
					() => controller.process(sent.message, context()),
					(error) => error === failure,
				);
			} else {
				assert.throws(
					() => controller.set({}),
					(error) => error === failure,
				);
			}
			assert.deepEqual(order, ["closing", "disposed", "closed"]);
			assert.equal(laterListenerCalls, 1);
			assert.equal(outcomes.length, 0);
			offRemaining();
			assert.equal(disposals.length, 1);
			assert.equal(disposals[0], failure);
			assert.deepEqual(controller.current, { revision: 1, values: {} });
			assert.throws(
				() => controller.process(proposal(1, {}), context(false, 1)),
				(error) => error === failure,
			);
			assert.throws(
				() => controller.set({}),
				(error) => error === failure,
			);
			assert.equal(laterListenerCalls, 1);
		});
	}

	it("finishes core disposal before propagating a throwing disposal subscriber", () => {
		const { controller, submitted, disposals } = harness();
		const failure = new Error("Configuration callback failed");
		const cleanupFailure = new Error("Disposal subscriber failed");
		controller.set({});
		controller.events.on("changed", () => {
			throw failure;
		});
		controller.events.on("disposed", () => {
			throw cleanupFailure;
		});
		let laterCleanupCalls = 0;
		controller.events.on("disposed", () => {
			laterCleanupCalls++;
		});
		const sent = submitted.at(0);
		assert(sent !== undefined);
		assert.throws(
			() => controller.process(sent.message, context()),
			(error) => error === cleanupFailure,
		);
		controller.dispose(new Error("Later close"));
		assert.equal(disposals.length, 1);
		assert.equal(disposals[0], failure);
		assert.equal(laterCleanupCalls, 0);
		assert.throws(
			() => controller.set({}),
			(error) => error === failure,
		);
	});

	it("closes when validation fails at the current revision", () => {
		const { controller, disposals, outcomes } = harness();
		controller.set({});
		assert.throws(
			() => controller.process(proposal(0, { unsupported: true }), context(false)),
			/Unsupported/,
		);
		assert.equal(controller.current.revision, 0);
		assert.equal(outcomes.length, 0);
		assert.throws(
			() => controller.set({}),
			(error) => error === disposals[0],
		);
	});

	it("rejects a future revision as a fatal processing failure", () => {
		const { controller, changes, disposals } = harness();
		controller.set({});
		assert.throws(
			() => controller.process(proposal(1, {}), context(false)),
			validateAssertionError("Channel configuration proposal has a future revision"),
		);
		assert.throws(
			() => controller.set({}),
			(error) => error === disposals[0],
		);
		assert.equal(changes.length, 0);
		assert.equal(controller.current.revision, 0);
	});

	it("preserves accepted state for a stale proposal at the highest valid revision", () => {
		const state = { version: 1, revision: Number.MAX_SAFE_INTEGER, values: {} };
		const { controller, changes, outcomes } = harness({ state });
		const initial = controller.current;
		controller.process(proposal(Number.MAX_SAFE_INTEGER - 1, {}), context(false));
		assert.equal(outcomes.at(-1)?.status, "conflict");
		assert.equal(controller.current, initial);
		assert.equal(changes.length, 0);
	});

	it("loads supported values without a transition and validates proposals before sending and applying", () => {
		const state = { version: 1, revision: 4, values: { unsafe: true } };
		for (const attached of [false, true]) {
			const supported: ChannelConfiguration[] = [];
			const transitions: [ChannelConfiguration, ChannelConfiguration][] = [];
			const { controller, submitted, changes, outcomes } = harness({
				definition: {
					...definition,
					assertValidConfiguration(next): asserts next is ChannelConfiguration {
						supported.push(next);
						definition.assertValidConfiguration(next);
					},
					assertValidTransition(previous, next) {
						transitions.push([previous, next]);
						definition.assertValidTransition(previous, next);
					},
				},
				state,
				isAttached: () => attached,
			});
			assert.deepEqual(supported, [state.values]);
			assert.deepEqual(transitions, []);
			assert.equal(controller.current.values, state.values);
			assert.equal(changes.length, 0);

			const replacement = { enabled: false };
			controller.set(replacement);
			assert.deepEqual(supported, [state.values, replacement]);
			assert.deepEqual(transitions, [[state.values, replacement]]);
			if (attached) {
				const sent = submitted.at(0);
				assert(sent !== undefined);
				controller.process(sent.message, context());
				assert.equal(outcomes.at(-1)?.status, "applied");
				assert.deepEqual(supported, [state.values, replacement, replacement]);
				assert.deepEqual(transitions, [
					[state.values, replacement],
					[state.values, replacement],
				]);
			}
			assert.equal(controller.current.revision, 5);
		}
	});

	it("checks support before transition rules and preserves the local configuration on rejection", () => {
		let transitions = 0;
		const { controller, submitted } = harness({
			definition: {
				...definition,
				assertValidTransition() {
					transitions++;
				},
			},
		});
		const before = controller.current;
		assert.throws(() => controller.set({ unsupported: true }), /Unsupported/);
		assert.equal(transitions, 0);
		assert.equal(controller.current, before);
		assert.equal(submitted.length, 0);
	});

	it("closes when a received supported replacement has an unsafe transition", () => {
		const { controller, disposals } = harness();
		controller.set({});
		assert.throws(
			() => controller.process(proposal(0, { unsafe: true }), context(false)),
			/Unsafe transition/,
		);
		assert.throws(
			() => controller.set({}),
			(error) => error === disposals[0],
		);
		assert.equal(controller.current.revision, 0);
	});

	it("rejects a future accept operation rather than treating it as an applied proposal", () => {
		const { controller, changes, disposals } = harness();
		controller.set({});
		assert.throws(
			() =>
				controller.process(
					{ version: 1, isChannelConfigurationOp: true, type: "accept" },
					context(false),
				),
			validateAssertionError(/operation kind/),
		);
		assert.throws(
			() => controller.set({}),
			(error) => error === disposals[0],
		);
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
	});

	it("validates initial values", () => {
		assert.throws(
			() => harness({ state: { version: 1, revision: 0, values: { unsupported: true } } }),
			/Unsupported/,
		);
	});
});

describe("channel configuration format", () => {
	it("rejects reserved top-level markers in ordinary messages regardless of marker value", () => {
		for (const marker of [true, false, undefined, null, 0, "set", {}]) {
			assert.throws(
				() => assertOrdinaryChannelMessage({ isChannelConfigurationOp: marker }),
				(error: unknown) => {
					assert(error instanceof DataProcessingError);
					assert.match(
						error.message,
						/Ordinary DDS ops cannot use the reserved isChannelConfigurationOp key/,
					);
					return true;
				},
			);
		}
	});

	it("allows ordinary messages and nested configuration markers", () => {
		for (const contents of [
			undefined,
			null,
			false,
			5,
			"data",
			[],
			{},
			{ type: "set", values: {} },
			{ value: { isChannelConfigurationOp: true } },
			[1, { isChannelConfigurationOp: false }],
		]) {
			assert.doesNotThrow(() => assertOrdinaryChannelMessage(contents));
		}
	});

	it("reads versioned states and configuration messages", () => {
		const input = {
			version: 1,
			revision: 2,
			values: { nested: [{ flag: false }], nullable: null },
		};
		assert.deepEqual(parseChannelConfigurationState(input), input);
		const message = proposal(0, input.values);
		assert.deepEqual(parseChannelConfigurationMessage(message), message);
	});

	it("accepts additional state fields", () => {
		const input = { version: 1, revision: 0, values: {}, extra: true };
		assert.equal(parseChannelConfigurationState(input), input);
	});

	it("rejects unsupported pending states instead of silently loading committed values", () => {
		const state = {
			version: 1,
			revision: 0,
			values: {},
			pending: { values: { enabled: false }, expectedSignoffs: ["client"] },
		};
		assert.throws(
			() => parseChannelConfigurationState(state),
			validateAssertionError(/Pending channel configuration is not supported/),
		);
		assert.throws(
			() => harness({ state }),
			validateAssertionError(/Pending channel configuration is not supported/),
		);
	});

	it("rejects extra fields and missing or unsupported operation kinds", () => {
		const message = { ...proposal(0, {}), extra: 1 };
		assert.equal(hasChannelConfigurationMarker(message), true);
		assert.throws(() => parseChannelConfigurationMessage(message));
		for (const type of [undefined, "accept", "propose", 0]) {
			assert.throws(
				() => parseChannelConfigurationMessage({ ...proposal(0, {}), type }),
				validateAssertionError(/operation kind/),
			);
		}
		assert.throws(
			() =>
				parseChannelConfigurationMessage({
					version: 1,
					isChannelConfigurationOp: true,
					expectedRevision: 0,
					values: {},
				}),
			validateAssertionError(/operation kind/),
		);
	});

	it("accepts negative zero revisions in states and configuration ops", () => {
		const input = { version: 1, revision: -0, values: {} };
		assert.equal(parseChannelConfigurationState(input), input);
		const message = proposal(-0, input.values);
		assert.equal(parseChannelConfigurationMessage(message), message);
	});

	it("recognizes the reserved top-level key without interpreting ordinary payloads", () => {
		for (const contents of [
			undefined,
			null,
			false,
			5,
			"data",
			[],
			[1, { isChannelConfigurationOp: true }],
			{ kind: "configuration", version: 1, revision: 5, contents: {} },
			{ value: { isChannelConfigurationOp: true } },
		]) {
			assert.equal(hasChannelConfigurationMarker(contents), false);
		}
		assert.equal(hasChannelConfigurationMarker({ isChannelConfigurationOp: true }), true);
		assert.equal(hasChannelConfigurationMarker({ isChannelConfigurationOp: false }), true);
	});

	it("validates declared configuration ops when parsing rather than detecting them", () => {
		const message = { isChannelConfigurationOp: true };
		assert.equal(hasChannelConfigurationMarker(message), true);
		assert.throws(
			() => parseChannelConfigurationMessage(message),
			validateAssertionError("Unsupported channel configuration protocol version"),
		);
	});

	for (const revision of [
		-1,
		0.5,
		Number.NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
		"0",
		undefined,
	]) {
		it(`rejects invalid revision ${String(revision)} in states and configuration ops`, () => {
			assert.throws(() =>
				parseChannelConfigurationState({ version: 1, revision, values: {} }),
			);
			assert.throws(() =>
				parseChannelConfigurationMessage({
					version: 1,
					isChannelConfigurationOp: true,
					type: "set",
					expectedRevision: revision,
					values: {},
				}),
			);
		});
	}

	it("rejects unknown versions, missing fields, and invalid markers", () => {
		for (const message of [
			{},
			{ version: 1, isChannelConfigurationOp: true, type: "set", expectedRevision: 0 },
			{ version: 1, type: "set", expectedRevision: 0, values: {}, extra: true },
			{ ...proposal(0, {}), version: 2 },
			{ ...proposal(0, {}), values: [] },
			{ ...proposal(0, {}), values: null },
			{ ...proposal(0, {}), isChannelConfigurationOp: false },
		]) {
			assert.throws(() => parseChannelConfigurationMessage(message));
		}
		for (const state of [
			{ version: 2, revision: 0, values: {} },
			{ version: 1, revision: 0 },
		]) {
			assert.throws(() => parseChannelConfigurationState(state));
		}
	});
});
