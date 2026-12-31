/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";

import {
	SchemaFactoryAlpha,
	StagedSchemaUpgradePolicy,
	TreeViewConfigurationAlpha,
	type SchemaUpgrade,
} from "../../../simple-tree/index.js";
import { brand, type JsonCompatibleReadOnly } from "../../../util/index.js";
import {
	ComposedSchemaHistory,
	exploreComposedSchema,
	type ComposedSchemaModel,
	type ComposedSchemaStep,
} from "../../snapshots/index.js";
import { testSrcPath } from "../../testSrcPath.cjs";

describe("composed schema exploration", () => {
	const sf = new SchemaFactoryAlpha("composedSnapshots");
	const stagedX = sf.staged(sf.string);
	const stagedY = sf.staged(sf.boolean);
	const x = stagedX.metadata.stagedSchemaUpgrade;
	const y = stagedY.metadata.stagedSchemaUpgrade;
	assert(x !== undefined && y !== undefined);
	const config = (...upgrades: SchemaUpgrade[]) =>
		new TreeViewConfigurationAlpha({
			schema: sf.optional(sf.types([sf.number, stagedX, stagedY])),
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(...upgrades),
		});
	const initial = ComposedSchemaHistory.initialize(config());
	const start = { id: "initial", snapshot: initial.snapshot(), completedSteps: [] };
	const stepX: ComposedSchemaStep = {
		id: "x",
		client: config(x),
		postcondition: (stored) => {
			assert(stored.rootFieldSchema.types.has(brand(sf.string.identifier)), "X is missing.");
		},
	};
	const stepY: ComposedSchemaStep = {
		id: "y",
		client: config(y),
		postcondition: (stored) => {
			assert(stored.rootFieldSchema.types.has(brand(sf.boolean.identifier)), "Y is missing.");
		},
	};
	const model: ComposedSchemaModel = {
		starts: [start],
		steps: [stepX, stepY],
		clients: [{ id: "current", config: config(), expect: () => "view-or-upgrade" }],
	};

	it("checks every intermediate state and independent ordering, including convergent histories", () => {
		const paths: string[] = [];
		const coverage = exploreComposedSchema(
			{
				...model,
				clients: [
					{
						id: "current",
						config: config(),
						expect: (state) => {
							paths.push(state.steps.join(","));
							return "view";
						},
					},
				],
			},
			{ maxStates: 5 },
		);
		assert.deepEqual(coverage, {
			mode: "exhaustive",
			complete: true,
			visitedStates: 5,
			pendingPaths: 0,
		});
		assert.deepEqual(paths.sort(), ["", "x", "x,y", "y", "y,x"]);
	});

	it("makes dependents eligible only after successful prerequisites", () => {
		const paths: string[][] = [];
		exploreComposedSchema(
			{
				...model,
				steps: [stepX, { ...stepY, requires: ["x"] }],
				clients: [
					{
						id: "current",
						config: config(),
						expect: (state) => {
							paths.push([...state.steps]);
							return "view";
						},
					},
				],
			},
			{ maxStates: 3 },
		);
		assert.deepEqual(paths, [[], ["x"], ["x", "y"]]);
	});

	it("fails immediately on incomplete upgrades with path and original cause, without running dependents", () => {
		let dependentChecks = 0;
		assert.throws(
			() =>
				exploreComposedSchema(
					{
						...model,
						steps: [
							{ ...stepX, client: config() },
							{
								...stepY,
								requires: ["x"],
								postcondition: () => {
									dependentChecks++;
								},
							},
						],
					},
					{ maxStates: 10 },
				),
			(error: unknown) => {
				assert(error instanceof Error);
				assert.match(error.message, /"startId":"initial","steps":\["x"\].*X is missing/u);
				assert(error.cause instanceof assert.AssertionError);
				return true;
			},
		);
		assert.equal(dependentChecks, 0);
	});

	it("fails on rejected eligible upgrades in both exploration modes", () => {
		const rejected = {
			...model,
			steps: [{ ...stepX, client: { schema: sf.optional(sf.string) } }],
		};
		for (const mode of ["exhaustive", "sampled"] as const) {
			assert.throws(
				() => exploreComposedSchema(rejected, { mode, maxStates: 10, seed: 42 }),
				/"startId":"initial","steps":\["x"\].*viewIncompatibleAfterUpgrade/u,
			);
		}
	});

	it("continues from saved completion provenance and checks each new postcondition once", () => {
		const saved = JSON.parse(
			fs.readFileSync(
				path.join(
					testSrcPath,
					"snapshotCompatibilityCheckerExample",
					"composed-schema-snapshots",
					"y-without-x.json",
				),
				"utf8",
			),
		) as { snapshot: JsonCompatibleReadOnly };
		const contexts: { steps: readonly string[]; completed: readonly string[] }[] = [];
		let xChecks = 0;
		let yChecks = 0;
		exploreComposedSchema(
			{
				...model,
				starts: [{ id: "released-y", snapshot: saved.snapshot, completedSteps: ["y"] }],
				steps: [
					{
						...stepX,
						requires: ["y"],
						postcondition: (stored) => {
							xChecks++;
							stepX.postcondition(stored);
						},
					},
					{
						...stepY,
						postcondition: (stored) => {
							yChecks++;
							stepY.postcondition(stored);
						},
					},
				],
				clients: [
					{
						id: "current",
						config: config(),
						expect: (state) => {
							assert.equal(state.startId, "released-y");
							contexts.push({ steps: state.steps, completed: state.completedSteps });
							return "view";
						},
					},
				],
			},
			{ maxStates: 2 },
		);
		assert.deepEqual(contexts, [
			{ steps: [], completed: ["y"] },
			{ steps: ["x"], completed: ["y", "x"] },
		]);
		assert.equal(xChecks, 1);
		assert.equal(yChecks, 1);
	});

	it("validates all saved completion postconditions before even a bounded sample starts", () => {
		let clientChecks = 0;
		assert.throws(
			() =>
				exploreComposedSchema(
					{
						...model,
						starts: [start, { ...start, id: "false-claim", completedSteps: ["x"] }],
						clients: [
							{
								id: "current",
								config: config(),
								expect: () => {
									clientChecks++;
									return "view";
								},
							},
						],
					},
					{ mode: "sampled", maxStates: 1, seed: 42 },
				),
			/"startId":"false-claim","steps":\[\].*X is missing/u,
		);
		assert.equal(clientChecks, 0);
	});

	it("honors state-dependent client expectations and distinguishes upgrade-only access from viewing or rejection", () => {
		exploreComposedSchema(
			{
				...model,
				clients: [
					{ id: "current", config: config(), expect: () => "view" },
					{ id: "upgrade", config: config(x, y), expect: () => "upgrade" },
					{
						id: "numeric",
						config: { schema: sf.optional(sf.number) },
						expect: (state) =>
							state.completedSteps.length === 0 ? "view-or-upgrade" : "reject",
					},
				],
			},
			{ maxStates: 5 },
		);
		const required: ComposedSchemaModel = {
			starts: [
				{
					...start,
					snapshot: ComposedSchemaHistory.initialize({ schema: sf.number }).snapshot(),
				},
			],
			steps: [],
			clients: [],
		};
		for (const expected of ["view", "view-or-upgrade", "upgrade", "reject"] as const) {
			const check = () =>
				exploreComposedSchema(
					{
						...required,
						clients: [
							{
								id: "optional",
								config: { schema: sf.optional(sf.number) },
								expect: () => expected,
							},
						],
					},
					{ mode: "sampled", maxStates: 1, seed: 42 },
				);
			if (expected === "view" || expected === "reject") {
				assert.throws(
					check,
					/"startId":"initial","steps":\[\],"clientId":"optional".*canView":false.*canUpgrade":true/u,
				);
			} else {
				assert.equal(check().complete, true);
			}
		}
	});

	it("fails exhausted exhaustive budgets but returns honest, reproducible sampled coverage", () => {
		assert.throws(
			() => exploreComposedSchema(model, { maxStates: 2 }),
			/Incomplete exploration.*maxStates=2.*pending paths/u,
		);
		const sample = (maxStates = 3) => {
			const paths: string[] = [];
			const coverage = exploreComposedSchema(
				{
					...model,
					clients: [
						{
							id: "current",
							config: config(),
							expect: (state) => {
								paths.push(state.steps.join(","));
								return "view";
							},
						},
					],
				},
				{ mode: "sampled", maxStates, seed: 42 },
			);
			return { coverage, paths };
		};
		const sampled = sample();
		assert.equal(sampled.coverage.mode, "sampled");
		assert.equal(sampled.coverage.complete, false);
		assert.equal(sampled.coverage.visitedStates, 3);
		assert(sampled.coverage.pendingPaths > 0);
		assert.deepEqual(sampled, sample());
		assert.equal(sample(5).coverage.complete, true);
	});

	it("rejects invalid IDs, dependency graphs, and ordered historical provenance", () => {
		for (const [invalid, message] of [
			[{ steps: [stepX, stepX] }, /Duplicate step/u],
			[{ starts: [start, start] }, /Duplicate start/u],
			[{ clients: [...model.clients, ...model.clients] }, /Duplicate client/u],
			[{ steps: [{ ...stepX, id: "" }] }, /must not be empty/u],
			[{ steps: [{ ...stepX, requires: ["absent"] }] }, /Unknown prerequisite/u],
			[{ steps: [{ ...stepX, requires: ["x"] }] }, /Cyclic prerequisites/u],
			[
				{
					steps: [
						{ ...stepX, requires: ["y"] },
						{ ...stepY, requires: ["x"] },
					],
				},
				/Cyclic prerequisites/u,
			],
			[{ starts: [{ ...start, completedSteps: ["absent"] }] }, /Unknown completed step/u],
			[{ starts: [{ ...start, completedSteps: ["x", "x"] }] }, /Duplicate completed step/u],
			[
				{
					steps: [stepX, { ...stepY, requires: ["x"] }],
					starts: [{ ...start, completedSteps: ["y", "x"] }],
				},
				/Missing prior completion/u,
			],
			[{ starts: [] }, /historical start/u],
			[{ clients: [] }, /configured client/u],
		] satisfies readonly (readonly [Partial<ComposedSchemaModel>, RegExp])[]) {
			assert.throws(
				() => exploreComposedSchema({ ...model, ...invalid }, { maxStates: 10 }),
				message,
			);
		}
	});

	it("validates explicit resource and sampling settings", () => {
		for (const maxStates of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
			assert.throws(() => exploreComposedSchema(model, { maxStates }), /maxStates/u);
		}
		assert.throws(
			() => exploreComposedSchema(model, { mode: "sampled", maxStates: 1, seed: Number.NaN }),
			/seed/u,
		);
	});
});
