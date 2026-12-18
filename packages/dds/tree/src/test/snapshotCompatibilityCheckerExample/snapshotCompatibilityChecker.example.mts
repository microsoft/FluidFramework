/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";

import { snapshotSchemaCompatibility } from "../../index.js";
// import { snapshotSchemaCompatibility } from "@fluidframework/tree/beta";
import {
	SchemaFactoryAlpha,
	StagedSchemaUpgradePolicy,
	type SchemaUpgrade,
} from "../../simple-tree/index.js";
import { brand, type JsonCompatibleReadOnly } from "../../util/index.js";
// Repository-internal test helper, not a supported package API.
import { exploreComposedSchema, type ComposedSchemaModel } from "../snapshots/index.js";

import { treeViewConfiguration } from "./schema.js";
import { packageVersion } from "./version.js";

const regenerateSnapshots = process.argv.includes("--snapshot");
const exampleDirectory = path.join(
	import.meta.dirname,
	"../../../src/test/snapshotCompatibilityCheckerExample",
);

describe("schema", () => {
	it("checks view-configuration release baselines", () => {
		snapshotSchemaCompatibility({
			snapshotDirectory: path.join(exampleDirectory, "schema-snapshots"),
			fileSystem: { ...fs, ...path },
			version: packageVersion,
			minVersionForCollaboration: "2.0.0",
			schema: treeViewConfiguration,
			mode: regenerateSnapshots ? "update" : "assert",
		});
	});

	// Composed documents need actual stored checkpoints, not just view-configuration baselines.
	// Capture them with exportStoredSchemaSnapshot(tree.exportSimpleSchema()) or use an accepted
	// ComposedSchemaHistory. Keep immutable named states separate from semver-named view snapshots.
	// Generate combinations in memory; snapshotComposedSchema can save selected states under new IDs.
	describe("composed document schema", () => {
		const sf = new SchemaFactoryAlpha("composedSnapshots");
		const stagedX = sf.staged(sf.string);
		const stagedY = sf.staged(sf.boolean);
		const x = stagedX.metadata.stagedSchemaUpgrade;
		const y = stagedY.metadata.stagedSchemaUpgrade;
		assert(x !== undefined && y !== undefined);
		const config = (...upgrades: SchemaUpgrade[]) => ({
			schema: sf.optional(sf.types([sf.number, stagedX, stagedY])),
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(...upgrades),
		});
		const model: ComposedSchemaModel = {
			starts: [
				{ id: "x-then-y", completedSteps: ["x", "y"] },
				{ id: "y-without-x", completedSteps: ["y"] },
			].map((start) => {
				const saved = JSON.parse(
					fs.readFileSync(
						path.join(exampleDirectory, "composed-schema-snapshots", `${start.id}.json`),
						"utf8",
					),
				) as { snapshot: JsonCompatibleReadOnly };
				return { ...start, snapshot: saved.snapshot };
			}),
			steps: [
				{
					id: "x",
					client: config(x),
					postcondition: (stored) => {
						assert(stored.rootFieldSchema.types.has(brand(sf.string.identifier)));
					},
				},
				{
					id: "y",
					client: config(y),
					postcondition: (stored) => {
						assert(stored.rootFieldSchema.types.has(brand(sf.boolean.identifier)));
					},
				},
				{
					id: "finalize",
					requires: ["x", "y"],
					client: { schema: sf.optional([sf.number, sf.string, sf.boolean]) },
					postcondition: (stored) => {
						assert(stored.rootFieldSchema.types.has(brand(sf.string.identifier)));
						assert(stored.rootFieldSchema.types.has(brand(sf.boolean.identifier)));
					},
				},
			],
			// Check every visited state against all clients. Use "view" or "upgrade" when required;
			// collaboration permits either, while "reject" requires neither to be supported.
			clients: [
				{ id: "supported", config: config(), expect: () => "view-or-upgrade" },
				{
					id: "unsupported-numeric",
					config: { schema: sf.optional(sf.number) },
					expect: () => "reject",
				},
			],
		};

		it("checks every eligible history within an explicit budget", () => {
			assert.equal(exploreComposedSchema(model, { maxStates: 20 }).complete, true);
		});

		it("reports explicit seeded sampling as incomplete", () => {
			const coverage = exploreComposedSchema(model, {
				mode: "sampled",
				maxStates: 2,
				seed: 42,
			});
			assert.equal(coverage.complete, false);
			assert(coverage.pendingPaths > 0);
		});
	});
});

// Prerequisites assume production migration gates: finalization requires successful X and Y.
// Visiting a release, enabling a token, or canUpgrade alone is not completion at every stored location.
// Assert each relevant location: a shared token may have been enabled only at some locations.
// completedSteps is application-asserted provenance checked against order and saved postconditions,
// not inferred from fixture appVersion metadata. Include offline/imported/skipped-release documents
// unless a real application gate excludes them.
//
// Each step runs at most once per history; all eligible orderings and intermediate states are tested.
// Exhaustive mode fails if its budget leaves paths. Sampling can miss failures and is not pairwise proof.
// Independent combinations can still be exponential; both modes fail immediately on discovered errors.
// Tests use today's runtime, inspect no content, and do not test deployed older client runtimes.
// View snapshots do not restore staged optionality, policies, callbacks, or upgrade token identity.
