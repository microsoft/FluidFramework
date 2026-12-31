/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { makeRandom } from "@fluid-private/stochastic-test-utils";

import type { TreeStoredSchema } from "../../core/index.js";
import type { ITreeViewConfigurationAlpha } from "../../simple-tree/index.js";
import type { JsonCompatibleReadOnly } from "../../util/index.js";

import { ComposedSchemaHistory } from "./composedSchema.js";

/**
 * A mandatory, successful application upgrade, applied at most once in each modeled history.
 * IDs are test labels, not SchemaUpgrade token identities.
 */
export interface ComposedSchemaStep {
	readonly id: string;
	readonly requires?: readonly string[];
	readonly client: ITreeViewConfigurationAlpha;
	/** Assert the effect at its stored location. Must be pure; throw if completion has not occurred. */
	readonly postcondition: (stored: TreeStoredSchema) => void;
}

/** An accepted state, including completion context which cannot be inferred from its schema. */
export interface ComposedSchemaState {
	readonly history: ComposedSchemaHistory;
	readonly startId: string;
	/** Ordered steps since the historical checkpoint. */
	readonly steps: readonly string[];
	/** Historical completions followed by newly completed steps. */
	readonly completedSteps: readonly string[];
}

/** A finite application model. Production enforcement of its prerequisites is an assumption. */
export interface ComposedSchemaModel {
	readonly starts: readonly {
		readonly id: string;
		readonly snapshot: JsonCompatibleReadOnly;
		/** Ordered provenance: prerequisites must precede dependents; saved postconditions must hold. */
		readonly completedSteps: readonly string[];
	}[];
	readonly steps: readonly ComposedSchemaStep[];
	readonly clients: readonly {
		readonly id: string;
		readonly config: ITreeViewConfigurationAlpha;
		/** Pure, directional expectation. Rejection means neither viewing nor upgrading is supported. */
		readonly expect: (
			state: ComposedSchemaState,
		) => "view" | "view-or-upgrade" | "upgrade" | "reject";
	}[];
}

/** A state-visit budget, not a bound on the number of distinct stored schemas. */
export type ComposedSchemaExplorationOptions =
	| { readonly mode?: "exhaustive"; readonly maxStates: number }
	| { readonly mode: "sampled"; readonly maxStates: number; readonly seed: number };

/** Coverage counts histories separately, even when their final stored schemas are equal. */
export interface ComposedSchemaCoverage {
	readonly mode: "exhaustive" | "sampled";
	readonly complete: boolean;
	/** History visits; excludes starting model validation. */
	readonly visitedStates: number;
	readonly pendingPaths: number;
}

/**
 * Checks all eligible orderings and intermediate states, without assuming commutativity.
 *
 * @remarks
 * This is a repository test utility, not a supported package API.
 * A completed step means an accepted upgrade and a successful postcondition, not a client visit,
 * an enabled token, or canUpgrade alone. Historical provenance is asserted by the application;
 * the snapshot itself cannot prove that a rollout gate was enforced.
 *
 * Exhaustive mode is the default and fails if paths remain at the budget.
 * Sampled mode selects pending paths using a seeded random generator and reports incomplete coverage.
 * Both modes fail immediately with the start, ordered step path, client where applicable, and original cause.
 * Sampling does not prove all combinations safe.
 * No states are deduplicated: completion context, locations, versions, and ordering can matter.
 * Exploration is finite because each step runs at most once per history, but can be exponential.
 * It tests schema constraints under the current runtime, not content or deployed older runtimes.
 */
export function exploreComposedSchema(
	model: ComposedSchemaModel,
	options: ComposedSchemaExplorationOptions,
): ComposedSchemaCoverage {
	assert(
		Number.isSafeInteger(options.maxStates) && options.maxStates > 0,
		"maxStates must be a positive safe integer.",
	);
	if (options.mode === "sampled") {
		assert(Number.isSafeInteger(options.seed), "seed must be a safe integer.");
	}
	const mode = options.mode ?? "exhaustive";
	const steps = new Map(model.steps.map((step) => [step.id, step]));
	const validateIds = (ids: readonly string[], label: string): void => {
		assert(
			ids.every((id) => id.length > 0),
			`${label} IDs must not be empty.`,
		);
		assert.equal(new Set(ids).size, ids.length, `Duplicate ${label} IDs.`);
	};
	validateIds(
		model.steps.map((step) => step.id),
		"step",
	);
	validateIds(
		model.starts.map((start) => start.id),
		"start",
	);
	validateIds(
		model.clients.map((client) => client.id),
		"client",
	);
	assert(model.starts.length > 0, "At least one historical start is required.");
	assert(model.clients.length > 0, "At least one configured client is required.");
	for (const step of model.steps) {
		validateIds(step.requires ?? [], `prerequisite for ${step.id}`);
		for (const id of step.requires ?? []) {
			assert(steps.has(id), `Unknown prerequisite ${id} for ${step.id}.`);
		}
	}
	const checked = new Set<string>();
	const checking = new Set<string>();
	const checkCycles = (step: ComposedSchemaStep): void => {
		assert(!checking.has(step.id), `Cyclic prerequisites at ${step.id}.`);
		if (!checked.has(step.id)) {
			checking.add(step.id);
			for (const id of step.requires ?? []) {
				const prerequisite = steps.get(id);
				assert(prerequisite !== undefined);
				checkCycles(prerequisite);
			}
			checking.delete(step.id);
			checked.add(step.id);
		}
	};
	for (const step of model.steps) {
		checkCycles(step);
	}
	const pending: { state: ComposedSchemaState; step?: ComposedSchemaStep }[] = [];
	// Validate all starting claims, including starts a bounded sample might never visit.
	for (const start of model.starts) {
		const context = { startId: start.id, steps: [] };
		const history = withContext(context, () => {
			validateIds(start.completedSteps, `completed step for ${start.id}`);
			const completed = new Set<string>();
			for (const id of start.completedSteps) {
				const step = steps.get(id);
				assert(step !== undefined, `Unknown completed step ${id} for ${start.id}.`);
				assert(
					(step.requires ?? []).every((required) => completed.has(required)),
					`Missing prior completion for ${id} in ${start.id}.`,
				);
				completed.add(id);
			}
			const loaded = ComposedSchemaHistory.load(start.snapshot);
			for (const id of start.completedSteps) {
				const step = steps.get(id);
				assert(step !== undefined);
				step.postcondition(loaded.stored);
			}
			return loaded;
		});
		pending.push({ state: { history, ...context, completedSteps: start.completedSteps } });
	}
	const random = options.mode === "sampled" ? makeRandom(options.seed) : undefined;
	let visitedStates = 0;
	while (pending.length > 0 && visitedStates < options.maxStates) {
		const index =
			random === undefined ? pending.length - 1 : random.integer(0, pending.length - 1);
		const next = pending.splice(index, 1)[0];
		assert(next !== undefined);
		const { state: previous, step: nextStep } = next;
		const context = {
			startId: previous.startId,
			steps: nextStep === undefined ? previous.steps : [...previous.steps, nextStep.id],
		};
		const state = withContext(context, () => {
			if (nextStep === undefined) {
				return previous;
			}
			const history = previous.history.upgrade(nextStep.client);
			nextStep.postcondition(history.stored);
			return {
				history,
				...context,
				completedSteps: [...previous.completedSteps, nextStep.id],
			};
		});
		visitedStates++;
		for (const client of model.clients) {
			withContext({ ...context, clientId: client.id }, () => {
				const expected = client.expect(state);
				const status = state.history.compare(client.config);
				const compatible = {
					view: status.canView,
					"view-or-upgrade": status.canView || status.canUpgrade,
					upgrade: status.canUpgrade,
					reject: !status.canView && !status.canUpgrade,
				};
				assert(compatible[expected], `Expected ${expected}: ${JSON.stringify(status)}`);
			});
		}
		for (const step of model.steps) {
			if (
				!state.completedSteps.includes(step.id) &&
				(step.requires ?? []).every((required) => state.completedSteps.includes(required))
			) {
				pending.push({ state, step });
			}
		}
	}
	assert(
		pending.length === 0 || mode === "sampled",
		`Incomplete exploration: maxStates=${options.maxStates}, ${pending.length} pending paths.`,
	);
	return {
		mode,
		complete: pending.length === 0,
		visitedStates,
		pendingPaths: pending.length,
	};
}

/** Adds a reproducible path without discarding the original exception. */
function withContext<T>(context: object, action: () => T): T {
	try {
		return action();
	} catch (error: unknown) {
		throw new Error(
			`${JSON.stringify(context)}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}
