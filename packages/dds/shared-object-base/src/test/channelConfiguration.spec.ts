/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/* eslint-disable unicorn/no-null -- JSON null must be accepted, unlike undefined. */
/* eslint-disable unicorn/no-await-expression-member -- Read one field from each request outcome. */

import { strict as assert } from "node:assert";

import { DataProcessingError, UsageError } from "@fluidframework/telemetry-utils/internal";
import { validateAssertionError } from "@fluidframework/test-runtime-utils/internal";

import {
	ChannelConfigurationController,
	type ChannelConfiguration,
	type ChannelConfigurationChange,
	type ChannelConfigurationControllerOptions,
	type ChannelConfigurationDefinition,
	type ChannelConfigurationAttachedContext,
} from "../channelConfiguration.js";
import {
	parseChannelConfigurationSnapshot,
	hasChannelConfigurationMarker,
	parseChannelConfigurationMessage,
	verifyOrdinaryChannelMessage,
	type ChannelConfigurationMessageV1,
	type ChannelConfigurationValuesV1,
} from "../channelConfigurationFormat.js";

const definition: ChannelConfigurationDefinition<ChannelConfiguration> = {
	defaultConfiguration: {},
	validateConfiguration(values): asserts values is ChannelConfiguration {
		assert(!Object.hasOwn(values, "unsupported"), "Unsupported channel configuration values");
	},
	validateTransition(_previous, next) {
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
} {
	const submitted: { message: ChannelConfigurationMessageV1; metadata: unknown }[] = [];
	const changes: ChannelConfigurationChange<ChannelConfiguration>[] = [];
	const controller = new ChannelConfigurationController({
		definition,
		snapshot: { version: 1, revision: 0, values: { enabled: true } },
		isAttached: () => true,
		verifyCanChange: () => {},
		submit: (message, metadata) => submitted.push({ message, metadata }),
		...options,
	});
	controller.on("changed", (change) => changes.push(change));
	return { controller, submitted, changes };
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
	it("resolves one winner and one conflict for competing clients at the same revision", async () => {
		const first = harness();
		const second = harness();
		const firstRequest = first.controller.set({ enabled: false });
		const secondRequest = second.controller.set({ enabled: null });
		const firstOp = first.submitted.at(0);
		const secondOp = second.submitted.at(0);
		assert(firstOp !== undefined);
		assert(secondOp !== undefined);
		assert.equal(firstOp.message.expectedRevision, secondOp.message.expectedRevision);
		assert.equal(first.controller.current.revision, 0);
		assert.equal(second.controller.current.revision, 0);

		first.controller.process(firstOp.message, context(), firstOp.metadata);
		second.controller.process(firstOp.message, context(false));
		first.controller.process(secondOp.message, context(false, 1));
		second.controller.process(secondOp.message, context(true, 1), secondOp.metadata);

		const winner = await firstRequest;
		const loser = await secondRequest;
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

	it("restores a serialized snapshot and converges on subsequent serialized sets", async () => {
		const original = harness();
		const values = { enabled: false, policy: { retained: [true, null] } };
		const request = original.controller.set(values);
		const sent = original.submitted.at(0);
		assert(sent !== undefined);
		const wire: unknown = JSON.parse(JSON.stringify(sent.message));
		original.controller.process(wire, context(), sent.metadata);
		assert.equal((await request).status, "applied");

		const snapshot: unknown = JSON.parse(
			JSON.stringify({ version: 1, ...original.controller.current }),
		);
		const restored = harness({ snapshot });
		assert.deepEqual(restored.controller.current, { revision: 1, values });
		assert.equal(restored.changes.length, 0);

		const advanceRequest = restored.controller.set({ enabled: true });
		const advance = restored.submitted.at(0);
		assert(advance !== undefined);
		assert.equal(advance.message.expectedRevision, 1);
		const nextWire: unknown = JSON.parse(JSON.stringify(advance.message));
		restored.controller.process(nextWire, context(true, 1), advance.metadata);
		original.controller.process(nextWire, context(false, 1));
		assert.equal((await advanceRequest).status, "applied");
		assert.deepEqual(restored.controller.current, { revision: 2, values: { enabled: true } });
		assert.equal(restored.controller.process(wire, context(false, 2)).status, "conflict");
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

	it("tracks multiple live requests by opaque local metadata without optimistic changes", async () => {
		const { controller, submitted, changes } = harness();
		const previous = controller.current;
		const one = controller.set({ enabled: false });
		const two = controller.set({});
		assert.equal(controller.current, previous);
		assert.equal(changes.length, 0);
		const firstOp = submitted.at(0);
		const secondOp = submitted.at(1);
		assert(firstOp !== undefined);
		assert(secondOp !== undefined);
		assert.notEqual(firstOp.metadata, secondOp.metadata);
		assert.deepEqual(JSON.parse(JSON.stringify(firstOp.message)), {
			version: 1,
			isChannelConfigurationOp: true,
			type: "set",
			expectedRevision: 0,
			values: { enabled: false },
		});
		controller.process(secondOp.message, context(), secondOp.metadata);
		controller.process(firstOp.message, context(true, 1), firstOp.metadata);
		assert.equal((await one).status, "conflict");
		assert.equal((await two).status, "applied");
		assert.equal(changes.length, 1);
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
		const { controller, changes } = harness({
			definition: {
				...definition,
				validateConfiguration(next): asserts next is ChannelConfiguration {
					validations++;
					definition.validateConfiguration(next);
				},
				validateTransition(previous, next) {
					validations++;
					definition.validateTransition(previous, next);
				},
			},
		});
		controller.process(proposal(0, {}), context(false));
		const before = validations;
		const result = controller.process(proposal(0, { unsupported: true }), context(false, 1));
		assert.equal(result.status, "conflict");
		assert.equal(validations, before);
		assert.equal(changes.length, 1);
	});

	it("updates the getter and notifies synchronously before request completion", async () => {
		const { controller, submitted } = harness();
		const order: string[] = [];
		controller.on("changed", (change) => {
			assert.equal(controller.current, change.current);
			assert.equal(change.previous.revision, order.length);
			assert.equal(change.current.revision, order.length + 1);
			order.push("callback");
		});
		const request = controller.set({});
		const complete = request.then(() => order.push("promise"));
		const sent = submitted.at(0);
		assert(sent !== undefined);
		controller.process(sent.message, context(), sent.metadata);
		assert.deepEqual(order, ["callback"]);
		controller.process(proposal(1, { enabled: false }), context(false, 1));
		const result = await request;
		assert.equal(result.current.revision, 1);
		assert.equal(controller.current.revision, 2);
		await complete;
		assert.deepEqual(order, ["callback", "callback", "promise"]);
	});

	it("applies repeated detached changes immediately without submit or service sequence fields", async () => {
		const { controller, submitted, changes } = harness({ isAttached: () => false });
		const first = controller.set({ enabled: false });
		assert.deepEqual(controller.current.values, { enabled: false });
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
		const second = controller.set({});
		const third = controller.set({});
		assert.equal(controller.current.revision, 3);
		assert.equal(changes.length, 3);
		assert.equal(submitted.length, 0);
		for (const [index, request] of [first, second, third].entries()) {
			const result = await request;
			assert.equal(result.source, "local");
			assert.equal(result.status, "applied");
			assert.equal(result.current.revision, index + 1);
			assert.equal("sequenceNumber" in result, false);
			assert.equal("messageIndex" in result, false);
			const change = changes.at(index);
			assert(change !== undefined);
			assert.equal("sequenceNumber" in change, false);
		}
	});

	it("uses attachment rather than connection state to choose authority", async () => {
		let attached = false;
		const { controller, submitted, changes } = harness({ isAttached: () => attached });
		assert.equal((await controller.set({})).source, "local");
		attached = true;
		const next = controller.set({ enabled: false });
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
		const sent = submitted.at(0);
		assert(sent !== undefined);
		assert.equal(sent.message.expectedRevision, 1);
		controller.process(sent.message, context(), sent.metadata);
		assert.equal((await next).source, "sequenced");
		assert.equal(controller.current.revision, 2);
	});

	it("rejects local validation without submitting and permits a subsequent valid request", async () => {
		for (const attached of [true, false]) {
			const { controller, submitted } = harness({ isAttached: () => attached });
			await assert.rejects(controller.set({ unsupported: true }), /Unsupported/);
			await assert.rejects(controller.set({ unsafe: true }), /Unsafe transition/);
			assert.equal(controller.current.revision, 0);
			assert.equal(submitted.length, 0);
			const valid = controller.set({});
			if (attached) {
				const sent = submitted.at(0);
				assert(sent !== undefined);
				controller.process(sent.message, context(), sent.metadata);
			}
			assert.equal((await valid).status, "applied");
		}
	});

	it("enforces the injected lifecycle guard for both attached and unattached changes", async () => {
		for (const attached of [true, false]) {
			const { controller, submitted } = harness({
				isAttached: () => attached,
				verifyCanChange: () => {
					throw new Error("Read-only or prohibited phase");
				},
			});
			await assert.rejects(controller.set({}), /Read-only/);
			assert.equal(submitted.length, 0);
			controller.process(proposal(0, {}), context(false));
			assert.equal(controller.current.revision, 1);
		}
	});

	it("treats a failed submission as fatal and rejects all outstanding requests", async () => {
		const failure = new Error("Transport failed");
		let fail = false;
		const sent: { message: ChannelConfigurationMessageV1; metadata: unknown }[] = [];
		const { controller, changes } = harness({
			submit: (message, metadata) => {
				if (fail) {
					throw failure;
				}
				sent.push({ message, metadata });
			},
		});
		const pending = assert.rejects(controller.set({}), (error) => error === failure);
		fail = true;
		const rejected = assert.rejects(
			controller.set({ enabled: false }),
			(error) => error === failure,
		);
		await Promise.all([pending, rejected]);
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
		assert.equal(sent.length, 1);
		fail = false;
		await assert.rejects(controller.set({}), (error) => error === failure);
		assert.equal(sent.length, 1);
	});

	it("rejects submitted requests on disposal and preserves the original close error", async () => {
		const { controller, submitted, changes } = harness();
		const failure = new Error("Runtime closed");
		const pending = [
			assert.rejects(controller.set({}), (error) => error === failure),
			assert.rejects(controller.set({ enabled: false }), (error) => error === failure),
		];
		controller.dispose(failure);
		controller.dispose(new Error("Later close"));
		await Promise.all(pending);
		await assert.rejects(controller.set({}), (error) => error === failure);
		assert.throws(
			() => controller.process(proposal(0, {}), context(false)),
			(error) => error === failure,
		);
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
		assert.equal(submitted.length, 2);
	});

	for (const lifecycle of ["reSubmit", "applyStashedOp"] as const) {
		it(`treats a failed ${lifecycle} submission as fatal and preserves the original error`, async () => {
			const failure = new Error("Replay transport failed");
			let fail = false;
			let submissions = 0;
			const { controller } = harness({
				submit: () => {
					submissions++;
					if (fail) {
						throw failure;
					}
				},
			});
			const pending = [
				assert.rejects(controller.set({}), (error) => error === failure),
				assert.rejects(controller.set({ enabled: false }), (error) => error === failure),
			];
			fail = true;
			assert.throws(
				() => controller[lifecycle](proposal(0, {}), undefined),
				(error) => error === failure,
			);
			await Promise.all(pending);
			fail = false;
			await assert.rejects(controller.set({}), (error) => error === failure);
			assert.equal(submissions, 3);
		});
	}

	it("rejects requests with a default error when disposed without a reason", async () => {
		const { controller } = harness();
		const pending = assert.rejects(controller.set({}), /controller disposed/);
		controller.dispose();
		await pending;
		await assert.rejects(controller.set({}), /controller disposed/);
	});

	it("prohibits reentrant requests and ordinary submission during callbacks", async () => {
		const { controller } = harness({ isAttached: () => false });
		let nested: Promise<unknown> | undefined;
		controller.on("changed", () => {
			nested = assert.rejects(controller.set({}), /configuration callback/);
			assert.throws(() => controller.verifyCanSubmit(), /configuration callback/);
		});
		await controller.set({});
		await nested;
		assert.equal(controller.current.revision, 1);
	});

	it("replays stale state-dependent transitions without validation, activation, or retagging", async () => {
		let validations = 0;
		const { controller, submitted, changes } = harness({
			snapshot: { version: 1, revision: 0, values: { state: "A" } },
			definition: {
				...definition,
				validateConfiguration(_next): asserts _next is ChannelConfiguration {
					validations++;
				},
				validateTransition(previous, next) {
					validations++;
					assert(
						!(previous.state === "C" && next.state === "B"),
						"Cannot transition from C to B",
					);
				},
			},
		});
		const request = controller.set({ state: "B" });
		const original = submitted.at(0);
		assert(original !== undefined);
		controller.process(proposal(0, { state: "C" }), context(false));
		const current = controller.current;
		const beforeReplay = validations;
		controller.reSubmit(original.message, original.metadata);
		const resubmitted = submitted.at(1);
		assert(resubmitted !== undefined);
		assert.equal(resubmitted.message.expectedRevision, 0);
		assert.equal(resubmitted.message, original.message);
		assert.equal(resubmitted.metadata, original.metadata);
		controller.applyStashedOp(original.message);
		assert.equal(submitted.length, 3);
		const restored = submitted.at(2);
		assert(restored !== undefined);
		assert.equal(restored.message, original.message);
		assert.equal(restored.metadata, undefined);
		assert.equal(validations, beforeReplay);
		assert.equal(controller.current, current);
		assert.equal(changes.length, 1);
		controller.process(resubmitted.message, context(), resubmitted.metadata);
		assert.equal((await request).status, "conflict");
		assert.equal(
			controller.process(restored.message, context(true, 1), restored.metadata).status,
			"conflict",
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
		controller.process(restored.message, context(), restored.metadata);
		assert.equal(controller.current.revision, 1);
		assert.equal(changes.length, 1);
	});

	for (const lifecycle of ["reSubmit", "applyStashedOp", "rollback"] as const) {
		it(`rejects an obsolete untyped proposal during ${lifecycle} and closes local requests`, async () => {
			const { controller, changes } = harness();
			const pending = assert.rejects(controller.set({}), /operation kind/);
			const untyped = {
				version: 1,
				isChannelConfigurationOp: true,
				expectedRevision: 0,
				values: {},
			};
			assert.throws(() => controller[lifecycle](untyped, undefined), /operation kind/);
			await pending;
			assert.equal(controller.current.revision, 0);
			assert.equal(changes.length, 0);
		});
	}

	it("rolls back only the associated request and clears it from pending bookkeeping", async () => {
		const { controller, submitted } = harness();
		const rolledBack = assert.rejects(controller.set({}), (error: unknown) => {
			assert(error instanceof Error);
			assert(!(error instanceof UsageError));
			assert(!(error instanceof DataProcessingError));
			assert.match(error.message, /rolled back/);
			return true;
		});
		const surviving = controller.set({ enabled: false });
		const rolledBackOp = submitted.at(0);
		assert(rolledBackOp !== undefined);
		controller.rollback(rolledBackOp.message, rolledBackOp.metadata);
		controller.rollback(rolledBackOp.message, rolledBackOp.metadata);
		await rolledBack;
		assert.equal(controller.current.revision, 0);
		const survivingOp = submitted.at(1);
		assert(survivingOp !== undefined);
		controller.process(survivingOp.message, context(), survivingOp.metadata);
		assert.equal((await surviving).status, "applied");
		controller.dispose();
	});

	it("rejects all pending promises when an committed replacement callback fails", async () => {
		const { controller, submitted } = harness();
		const failure = new Error("Callback failed");
		const first = assert.rejects(controller.set({}), (error) => error === failure);
		const second = assert.rejects(
			controller.set({ enabled: false }),
			(error) => error === failure,
		);
		controller.on("changed", () => {
			throw failure;
		});
		const sent = submitted.at(0);
		assert(sent !== undefined);
		assert.throws(
			() => controller.process(sent.message, context(), sent.metadata),
			(error) => error === failure,
		);
		await Promise.all([first, second]);
		await assert.rejects(controller.set({}), (error) => error === failure);
	});

	it("treats local callback failure as fatal rather than rolling back and continuing", async () => {
		const { controller, submitted } = harness({ isAttached: () => false });
		controller.on("changed", () => {
			throw new Error("Local callback failed");
		});
		await assert.rejects(controller.set({}), /Local callback failed/);
		assert.equal(controller.current.revision, 1);
		await assert.rejects(controller.set({ enabled: false }), /Local callback failed/);
		assert.equal(submitted.length, 0);
	});

	for (const attached of [false, true]) {
		it(`stops ${attached ? "attached" : "detached"} notification when a listener disposes without throwing`, async () => {
			const { controller, submitted } = harness({ isAttached: () => attached });
			const failure = new Error("Disposed during notification");
			let laterListenerCalls = 0;
			controller.on("changed", () => {
				controller.dispose(failure);
			});
			controller.on("changed", () => {
				laterListenerCalls++;
			});
			if (attached) {
				const pending = [
					assert.rejects(controller.set({}), (error) => error === failure),
					assert.rejects(controller.set({ enabled: false }), (error) => error === failure),
				];
				const sent = submitted.at(0);
				assert(sent !== undefined);
				assert.throws(
					() => controller.process(sent.message, context(), sent.metadata),
					(error) => error === failure,
				);
				await Promise.all(pending);
			} else {
				await assert.rejects(controller.set({}), (error) => error === failure);
			}
			assert.equal(laterListenerCalls, 0);
			assert.deepEqual(controller.current, { revision: 1, values: {} });
		});
	}

	it("rejects live requests when validation fails at the current revision", async () => {
		const { controller } = harness();
		const rejected = assert.rejects(controller.set({}), /Unsupported/);
		assert.throws(
			() => controller.process(proposal(0, { unsupported: true }), context(false)),
			/Unsupported/,
		);
		await rejected;
		assert.equal(controller.current.revision, 0);
		await assert.rejects(controller.set({}), /Unsupported/);
	});

	it("rejects a future revision as a fatal processing failure", async () => {
		const { controller, changes } = harness();
		const request = assert.rejects(
			controller.set({}),
			validateAssertionError("Channel configuration proposal has a future revision"),
		);
		assert.throws(
			() => controller.process(proposal(1, {}), context(false)),
			validateAssertionError("Channel configuration proposal has a future revision"),
		);
		await request;
		assert.equal(changes.length, 0);
		assert.equal(controller.current.revision, 0);
	});

	it("rejects revision overflow on requests and incoming proposals, but permits old conflicts", async () => {
		const snapshot = { version: 1, revision: Number.MAX_SAFE_INTEGER, values: {} };
		const { controller, submitted } = harness({ snapshot });
		await assert.rejects(controller.set({}), /overflow/);
		assert.equal(submitted.length, 0);
		assert.equal(
			controller.process(proposal(Number.MAX_SAFE_INTEGER - 1, {}), context(false)).status,
			"conflict",
		);
		assert.throws(
			() => controller.process(proposal(Number.MAX_SAFE_INTEGER, {}), context(false)),
			/overflow/,
		);
		assert.equal(controller.current.revision, Number.MAX_SAFE_INTEGER);
	});

	it("loads supported values without a transition and validates proposals before sending and applying", async () => {
		const snapshot = { version: 1, revision: 4, values: { unsafe: true } };
		for (const attached of [false, true]) {
			const supported: ChannelConfiguration[] = [];
			const transitions: [ChannelConfiguration, ChannelConfiguration][] = [];
			const { controller, submitted, changes } = harness({
				definition: {
					...definition,
					validateConfiguration(next): asserts next is ChannelConfiguration {
						supported.push(next);
						definition.validateConfiguration(next);
					},
					validateTransition(previous, next) {
						transitions.push([previous, next]);
						definition.validateTransition(previous, next);
					},
				},
				snapshot,
				isAttached: () => attached,
			});
			assert.deepEqual(supported, [snapshot.values]);
			assert.deepEqual(transitions, []);
			assert.equal(controller.current.values, snapshot.values);
			assert.equal(changes.length, 0);

			const replacement = { enabled: false };
			const request = controller.set(replacement);
			assert.deepEqual(supported, [snapshot.values, replacement]);
			assert.deepEqual(transitions, [[snapshot.values, replacement]]);
			if (attached) {
				const sent = submitted.at(0);
				assert(sent !== undefined);
				controller.process(sent.message, context(), sent.metadata);
				assert.deepEqual(supported, [snapshot.values, replacement, replacement]);
				assert.deepEqual(transitions, [
					[snapshot.values, replacement],
					[snapshot.values, replacement],
				]);
			}
			assert.equal((await request).status, "applied");
		}
	});

	it("checks support before transition rules and preserves the local configuration on rejection", async () => {
		let transitions = 0;
		const { controller, submitted } = harness({
			definition: {
				...definition,
				validateTransition() {
					transitions++;
				},
			},
		});
		const before = controller.current;
		await assert.rejects(controller.set({ unsupported: true }), /Unsupported/);
		assert.equal(transitions, 0);
		assert.equal(controller.current, before);
		assert.equal(submitted.length, 0);
	});

	it("rejects pending requests when a received supported replacement has an unsafe transition", async () => {
		const { controller } = harness();
		const pending = assert.rejects(controller.set({}), /Unsafe transition/);
		assert.throws(
			() => controller.process(proposal(0, { unsafe: true }), context(false)),
			/Unsafe transition/,
		);
		await pending;
		assert.equal(controller.current.revision, 0);
	});

	it("rejects a future accept operation rather than treating it as an applied proposal", async () => {
		const { controller, changes } = harness();
		const pending = assert.rejects(controller.set({}), /operation kind/);
		assert.throws(
			() =>
				controller.process(
					{ version: 1, isChannelConfigurationOp: true, type: "accept" },
					context(false),
				),
			/operation kind/,
		);
		await pending;
		assert.equal(controller.current.revision, 0);
		assert.equal(changes.length, 0);
	});

	it("validates initial values", () => {
		assert.throws(
			() => harness({ snapshot: { version: 1, revision: 0, values: { unsupported: true } } }),
			/Unsupported/,
		);
	});
});

describe("channel configuration format", () => {
	it("rejects reserved top-level markers in ordinary messages regardless of marker value", () => {
		for (const marker of [true, false, undefined, null, 0, "set", {}]) {
			assert.throws(
				() => verifyOrdinaryChannelMessage({ isChannelConfigurationOp: marker }),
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
			assert.doesNotThrow(() => verifyOrdinaryChannelMessage(contents));
		}
	});

	it("reads versioned snapshots and configuration messages", () => {
		const input = {
			version: 1,
			revision: 2,
			values: { nested: [{ flag: false }], nullable: null },
		};
		assert.deepEqual(parseChannelConfigurationSnapshot(input), input);
		const message = proposal(0, input.values);
		assert.deepEqual(parseChannelConfigurationMessage(message), message);
	});

	it("accepts additional snapshot fields", () => {
		const input = { version: 1, revision: 0, values: {}, extra: true };
		assert.equal(parseChannelConfigurationSnapshot(input), input);
	});

	it("rejects unsupported pending snapshots instead of silently loading committed values", () => {
		const snapshot = {
			version: 1,
			revision: 0,
			values: {},
			pending: { values: { enabled: false }, expectedSignoffs: ["client"] },
		};
		assert.throws(
			() => parseChannelConfigurationSnapshot(snapshot),
			/Pending channel configuration is not supported/,
		);
		assert.throws(
			() => harness({ snapshot }),
			/Pending channel configuration is not supported/,
		);
	});

	it("rejects extra fields and missing or unsupported operation kinds", () => {
		const message = { ...proposal(0, {}), extra: 1 };
		assert.equal(hasChannelConfigurationMarker(message), true);
		assert.throws(() => parseChannelConfigurationMessage(message));
		for (const type of [undefined, "accept", "propose", 0]) {
			assert.throws(
				() => parseChannelConfigurationMessage({ ...proposal(0, {}), type }),
				/operation kind/,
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
			/operation kind/,
		);
	});

	it("accepts negative zero revisions in snapshots and configuration ops", () => {
		const input = { version: 1, revision: -0, values: {} };
		assert.equal(parseChannelConfigurationSnapshot(input), input);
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
		it(`rejects invalid revision ${String(revision)} in snapshots and configuration ops`, () => {
			assert.throws(() =>
				parseChannelConfigurationSnapshot({ version: 1, revision, values: {} }),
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
		for (const snapshot of [
			{ version: 2, revision: 0, values: {} },
			{ version: 1, revision: 0 },
		]) {
			assert.throws(() => parseChannelConfigurationSnapshot(snapshot));
		}
	});
});
