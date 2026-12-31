/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import {
	ObjectNodeStoredSchema,
	type JsonableTree,
	type TreeFieldStoredSchema,
	type TreeNodeSchemaIdentifier,
	type TreeStoredSchema,
} from "../../../core/index.js";
import { cursorForJsonableTreeNode } from "../../../feature-libraries/index.js";
import { exportSimpleSchema } from "../../../shared-tree/index.js";
import { brand } from "../../../util/index.js";
import {
	checkSchemaCompatibility,
	checkStoredSchemaCompatibility,
	createTreeSchema,
	encodeSchemaCompatibilitySnapshot,
	exportCompatibilitySchemaSnapshot,
	exportStoredSchemaSnapshot,
	importStoredSchemaSnapshot,
	SchemaFactoryAlpha,
	StagedSchemaUpgradePolicy,
	TreeViewConfigurationAlpha,
	identifySchema,
	toInitialSchema,
	type ITreeViewConfigurationAlpha,
	type SchemaUpgrade,
	type SimpleNodeSchema,
} from "../../../simple-tree/index.js";
import {
	ComposedSchemaHistory,
	snapshotComposedSchema,
	regenerateSnapshots,
} from "../../snapshots/index.js";
import { testSrcPath } from "../../testSrcPath.cjs";
import { checkoutWithContent, expectSchemaEqual, viewCheckout } from "../../utils.js";

/**
 * Compare the accepted helper result with an actual view upgrade, starting from the same schema.
 */
function upgradeWithRuntime(
	history: ComposedSchemaHistory,
	config: ITreeViewConfigurationAlpha,
	initialTree: readonly JsonableTree[] = [],
): ComposedSchemaHistory {
	const checkout = checkoutWithContent({
		schema: history.stored,
		initialTree: initialTree.map((node) => cursorForJsonableTreeNode(node)),
	});
	const view = viewCheckout(checkout, new TreeViewConfigurationAlpha(config));
	const status = history.compare(config);
	assert.equal(view.compatibility.canView, status.canView);
	assert.equal(view.compatibility.canUpgrade, status.canUpgrade);
	const upgraded = history.upgrade(config);
	view.upgradeSchema();
	expectSchemaEqual(checkout.storedSchema, upgraded.stored);
	view.dispose();
	return upgraded;
}

/**
 * Reads a stored object's fields without relying on generated simple-schema view declarations.
 */
function objectFields(
	stored: TreeStoredSchema,
	identifier: string,
): ReadonlyMap<string, TreeFieldStoredSchema> {
	const node = [...stored.nodeSchema].find(([id]) => id === identifier)?.[1];
	assert(node instanceof ObjectNodeStoredSchema);
	return new Map([...node.objectNodeFields].map(([key, field]) => [String(key), field]));
}

describe("composed schema snapshots", () => {
	const directory = path.join(
		testSrcPath,
		"snapshotCompatibilityCheckerExample",
		"composed-schema-snapshots",
	);
	const sf = new SchemaFactoryAlpha("composedSnapshots");
	const stagedX = sf.staged(sf.string);
	const stagedY = sf.staged(sf.boolean);
	const x = stagedX.metadata.stagedSchemaUpgrade;
	const y = stagedY.metadata.stagedSchemaUpgrade;
	assert(x !== undefined && y !== undefined);
	const root = sf.optional(sf.types([sf.number, stagedX, stagedY]));
	const config = (...upgrades: SchemaUpgrade[]) =>
		new TreeViewConfigurationAlpha({
			schema: root,
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(...upgrades),
		});

	it("preserves X while adding Y and persists different histories for the same view and release", () => {
		const withX = ComposedSchemaHistory.initialize(config(x));
		const withoutX = ComposedSchemaHistory.initialize(config());
		const current = config(y);
		const xy = upgradeWithRuntime(withX, current);
		const onlyY = upgradeWithRuntime(withoutX, current);
		assert.deepEqual(
			xy.stored.rootFieldSchema.types,
			new Set([sf.number.identifier, sf.string.identifier, sf.boolean.identifier]),
		);
		assert.deepEqual(
			onlyY.stored.rootFieldSchema.types,
			new Set([sf.number.identifier, sf.boolean.identifier]),
		);
		assert.notDeepEqual(xy.snapshot(), onlyY.snapshot());
		for (const [id, history] of [
			["x-then-y", xy],
			["y-without-x", onlyY],
		] as const) {
			const reloaded = snapshotComposedSchema(
				directory,
				id,
				"2.0.0",
				history,
				regenerateSnapshots,
			);
			expectSchemaEqual(reloaded.stored, history.stored);
			assert.deepEqual(reloaded.compare(current), history.compare(current));
			assert.equal(reloaded.compare(config()).canView, true);
		}
		const numericClient = { schema: sf.optional(sf.number) };
		assert.equal(xy.compare(numericClient).canView, false);
		assert.equal(xy.compare(numericClient).canUpgrade, false);
		assert.throws(() => xy.upgrade(numericClient), /viewIncompatibleAfterUpgrade/u);
		const checkout = checkoutWithContent({ schema: xy.stored, initialTree: [] });
		const rejectedView = viewCheckout(checkout, new TreeViewConfigurationAlpha(numericClient));
		assert.throws(() => rejectedView.upgradeSchema());
		expectSchemaEqual(checkout.storedSchema, xy.stored);
		expectSchemaEqual(ComposedSchemaHistory.load(xy.snapshot()).stored, xy.stored);
	});

	it("preserves shared-token changes only at their stored locations", () => {
		class Partial extends sf.object("Partial", {
			first: [sf.number, sf.string],
			second: sf.number,
		}) {}
		const staged = sf.types([sf.number, stagedX]);
		class Current extends sf.object("Partial", {
			first: staged,
			second: staged,
			added: sf.optional(sf.boolean),
		}) {}
		const initial = ComposedSchemaHistory.initialize({ schema: Partial });
		const upgraded = upgradeWithRuntime(initial, { schema: Current }, [
			{
				type: brand(Partial.identifier),
				fields: {
					first: [{ type: brand(sf.number.identifier), value: 1 }],
					second: [{ type: brand(sf.number.identifier), value: 2 }],
				},
			},
		]);
		const fields = objectFields(
			ComposedSchemaHistory.load(upgraded.snapshot()).stored,
			Current.identifier,
		);
		assert(fields.get("first")?.types.has(brand(sf.string.identifier)));
		assert.equal(fields.get("second")?.types.has(brand(sf.string.identifier)), false);
		assert(fields.has("added"));
	});

	it("retains reachable definitions behind supported unknown optional fields", () => {
		class Child extends sf.object("Child", { value: sf.string }) {}
		class Hidden extends sf.object("Hidden", { child: Child }) {}
		class Before extends sf.object("Unknown", {
			value: sf.number,
			hidden: sf.optional(Hidden),
		}) {}
		class After extends sf.object("Unknown", {
			value: sf.number,
			added: sf.optional(sf.boolean),
		}) {}
		const initial = ComposedSchemaHistory.initialize({ schema: Before });
		const upgraded = upgradeWithRuntime(initial, { schema: After }, [
			{
				type: brand(Before.identifier),
				fields: { value: [{ type: brand(sf.number.identifier), value: 1 }] },
			},
		]);
		const reloaded = ComposedSchemaHistory.load(upgraded.snapshot());
		expectSchemaEqual(reloaded.stored, upgraded.stored);
		for (const node of [Child, Hidden, sf.string]) {
			assert(reloaded.stored.nodeSchema.has(brand(node.identifier)));
		}
		assert(objectFields(reloaded.stored, After.identifier).has("hidden"));
		class Unsupported extends sf.object(
			"Unknown",
			{
				value: sf.number,
			},
			{ allowUnknownOptionalFields: false },
		) {}
		assert.equal(reloaded.compare({ schema: Unsupported }).canView, false);
		assert.equal(reloaded.compare({ schema: Unsupported }).canUpgrade, false);
		assert.throws(() => reloaded.upgrade({ schema: Unsupported }));
	});

	it("round trips fields with stored key __proto__ through JSON", () => {
		class Renamed extends sf.object("Renamed", {
			value: sf.required(sf.number, { key: "__proto__" }),
		}) {}
		const stored = toInitialSchema(Renamed);
		const snapshot = exportStoredSchemaSnapshot(exportSimpleSchema(stored));
		const reloaded = ComposedSchemaHistory.load(JSON.parse(JSON.stringify(snapshot)));
		assert(objectFields(reloaded.stored, Renamed.identifier).has("__proto__"));
		expectSchemaEqual(reloaded.stored, stored);
	});

	it("round trips prototype-sensitive schema identifiers and allowed-type references", () => {
		const unscoped = new SchemaFactoryAlpha(undefined);
		class Prototype extends unscoped.object("__proto__", { value: unscoped.number }) {}
		const stored = toInitialSchema(Prototype);
		const snapshot = JSON.parse(
			JSON.stringify(exportStoredSchemaSnapshot(exportSimpleSchema(stored))),
		);
		const imported = importStoredSchemaSnapshot(snapshot);
		assert(imported.definitions.has(Prototype.identifier));
		assert(imported.root.simpleAllowedTypes.has(Prototype.identifier));
		expectSchemaEqual(ComposedSchemaHistory.load(snapshot).stored, stored);
	});

	for (const optional of [false, true]) {
		it(`preserves detached-content definitions for ${optional ? "an optional" : "a required"} numeric client`, () => {
			const numeric = toInitialSchema(sf.number);
			const stored: TreeStoredSchema = {
				...numeric,
				nodeSchema: new Map([...numeric.nodeSchema, ...toInitialSchema(sf.string).nodeSchema]),
			};
			const client = new TreeViewConfigurationAlpha({
				schema: optional ? sf.optional(sf.number) : sf.number,
			});
			const original = checkSchemaCompatibility(client, stored, client.stagedUpgradePolicy);
			assert.equal(original.canView, !optional);
			assert.equal(original.canUpgrade, false);
			assert(!original.upgrade.isCompatible);
			assert.equal(original.upgrade.incompatibilities[0].mismatch, "missingNodeSchema");

			const simple = exportSimpleSchema(stored);
			// An independently encoded input isolates the import boundary from the exporter.
			const unpruned = {
				format: "StoredSchemaCompatibilitySnapshot",
				version: 1,
				schema: encodeSchemaCompatibilitySnapshot(simple),
			};
			for (const snapshot of [exportStoredSchemaSnapshot(simple), unpruned]) {
				assert.deepEqual(
					new Set(importStoredSchemaSnapshot(snapshot).definitions.keys()),
					new Set([sf.number.identifier, sf.string.identifier]),
				);
				const history = ComposedSchemaHistory.load(JSON.parse(JSON.stringify(snapshot)));
				expectSchemaEqual(history.stored, stored);
				const roundTripped = history.compare(client);
				assert.equal(roundTripped.canView, original.canView);
				assert.equal(roundTripped.canUpgrade, original.canUpgrade);
				assert.deepEqual(roundTripped.upgrade, original.upgrade);
				assert.throws(() => history.upgrade(client), /missingNodeSchema/u);
			}

			const checkout = checkoutWithContent({
				schema: stored,
				initialTree: [
					cursorForJsonableTreeNode({ type: brand(sf.number.identifier), value: 1 }),
				],
			});
			const view = viewCheckout(checkout, client);
			assert.equal(view.compatibility.canView, original.canView);
			assert.equal(view.compatibility.canUpgrade, original.canUpgrade);
			assert.deepEqual(view.compatibility.upgrade, original.upgrade);
			assert.throws(() => view.upgradeSchema());
			expectSchemaEqual(checkout.storedSchema, stored);
		});
	}

	it("preserves allowed-type references without definitions at both snapshot boundaries", () => {
		const numeric = toInitialSchema(sf.optional(sf.number));
		const missing: TreeNodeSchemaIdentifier = brand("composedSnapshots.Absent");
		const stored: TreeStoredSchema = {
			...numeric,
			rootFieldSchema: {
				...numeric.rootFieldSchema,
				types: new Set([...numeric.rootFieldSchema.types, missing]),
			},
		};
		const simple = exportSimpleSchema(stored);
		const unpruned = {
			format: "StoredSchemaCompatibilitySnapshot",
			version: 1,
			schema: encodeSchemaCompatibilitySnapshot(simple),
		};
		const client = new TreeViewConfigurationAlpha({ schema: sf.optional(sf.number) });
		const original = checkSchemaCompatibility(client, stored, client.stagedUpgradePolicy);
		assert.equal(original.canView, false);
		assert.equal(original.canUpgrade, false);
		assert(!original.view.isCompatible);
		assert.equal(original.view.incompatibilities[0].mismatch, "allowedTypes");

		for (const snapshot of [exportStoredSchemaSnapshot(simple), unpruned]) {
			const imported = importStoredSchemaSnapshot(snapshot);
			assert(imported.root.simpleAllowedTypes.has(missing));
			assert.equal(imported.definitions.has(missing), false);
			const history = ComposedSchemaHistory.load(JSON.parse(JSON.stringify(snapshot)));
			expectSchemaEqual(history.stored, stored);
			const status = history.compare(client);
			assert.deepEqual(status.view, original.view);
			assert.deepEqual(status.upgrade, original.upgrade);
			assert.throws(() => history.upgrade(client), /viewIncompatibleAfterUpgrade/u);
		}
		const checkout = checkoutWithContent({ schema: stored, initialTree: [] });
		const view = viewCheckout(checkout, client);
		assert.deepEqual(view.compatibility.view, original.view);
		assert.deepEqual(view.compatibility.upgrade, original.upgrade);
		assert.throws(() => view.upgradeSchema());
		expectSchemaEqual(checkout.storedSchema, stored);
	});

	it("validates unreachable declarations and rejects view-only or malformed input", () => {
		const simple = exportSimpleSchema(toInitialSchema(sf.number));
		class ViewOnly extends sf.object("ViewOnly", {}) {}
		const viewDefinition = createTreeSchema(ViewOnly).definitions.get(ViewOnly.identifier);
		assert(viewDefinition !== undefined);
		const viewOnly = {
			...simple,
			definitions: new Map<string, SimpleNodeSchema>([
				...simple.definitions,
				[ViewOnly.identifier, viewDefinition],
			]),
		};
		assert.throws(
			() => exportStoredSchemaSnapshot(viewOnly),
			validateUsageError(/view-only schema information/u),
		);
		assert.throws(
			() =>
				importStoredSchemaSnapshot({
					format: "StoredSchemaCompatibilitySnapshot",
					version: 1,
					schema: encodeSchemaCompatibilitySnapshot(viewOnly),
				}),
			validateUsageError(/view-only schema information/u),
		);
		assert.throws(
			() =>
				exportStoredSchemaSnapshot({
					...simple,
					root: { ...simple.root, isStagedOptional: false },
				}),
			validateUsageError(/view-only staged optionality/u),
		);
		assert.throws(
			() =>
				importStoredSchemaSnapshot({
					format: "StoredSchemaCompatibilitySnapshot",
					version: 1,
					schema: { version: 1, root: null, definitions: {} },
				}),
			validateUsageError(/not valid according to the schema format/u),
		);
	});

	it("uses explicit client policies when comparing reloaded document states", () => {
		class Before extends sf.object("Policy", {}) {}
		const optional = sf.stagedOptional(sf.number);
		assert(optional.isStagedOptional !== false && optional.isStagedOptional !== undefined);
		class After extends sf.object("Policy", { added: optional }) {}
		const initial = ComposedSchemaHistory.initialize({ schema: Before });
		const restrictive = new TreeViewConfigurationAlpha({ schema: After });
		const enabled = new TreeViewConfigurationAlpha({
			schema: After,
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(
				optional.isStagedOptional,
			),
		});
		const snapshot = initial.snapshot();
		assert.equal(checkStoredSchemaCompatibility(snapshot, restrictive).canUpgrade, false);
		assert.equal(checkStoredSchemaCompatibility(snapshot, enabled).canUpgrade, true);
		assert.throws(() => initial.upgrade(restrictive));
		const upgraded = upgradeWithRuntime(initial, enabled, [
			{ type: brand(Before.identifier) },
		]);
		const reloaded = ComposedSchemaHistory.load(upgraded.snapshot());
		expectSchemaEqual(reloaded.stored, upgraded.stored);
		assert.equal(reloaded.compare(restrictive).canView, true);
		assert.equal(reloaded.compare(restrictive).canUpgrade, true);
		assert.equal(checkStoredSchemaCompatibility(snapshot, enabled).canView, false);
	});

	it("detects incompatible evolution of an enabled experimental object but allows finalization", () => {
		class Experimental extends sf.object("Experimental", { value: sf.number }) {}
		const stagedObject = sf.staged(Experimental);
		const upgrade = stagedObject.metadata.stagedSchemaUpgrade;
		assert(upgrade !== undefined);
		const stagedSchema = sf.optional(sf.types([sf.number, stagedObject]));
		const initial = ComposedSchemaHistory.initialize({ schema: stagedSchema });
		const enabled = upgradeWithRuntime(
			initial,
			{
				schema: stagedSchema,
				stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(upgrade),
			},
			[{ type: brand(sf.number.identifier), value: 1 }],
		);
		const saved = snapshotComposedSchema(
			directory,
			"enabled-experimental-object",
			"2.1.0",
			enabled,
			regenerateSnapshots,
		);
		const historicalSnapshot = JSON.stringify(saved.snapshot());
		const objectContent: JsonableTree[] = [
			{
				type: brand(Experimental.identifier),
				fields: { value: [{ type: brand(sf.number.identifier), value: 1 }] },
			},
		];

		// The same type identifier now has an incompatible field, even though its root reference is still staged.
		class Incompatible extends sf.object("Experimental", { value: sf.string }) {}
		const incompatibleClient = new TreeViewConfigurationAlpha({
			schema: sf.optional(sf.types([sf.number, sf.staged(Incompatible)])),
		});
		const originalStatus = checkSchemaCompatibility(
			incompatibleClient,
			enabled.stored,
			incompatibleClient.stagedUpgradePolicy,
		);
		const savedStatus = saved.compare(incompatibleClient);
		assert.equal(savedStatus.canView, false);
		assert.equal(savedStatus.canUpgrade, false);
		assert.deepEqual(savedStatus.view, originalStatus.view);
		assert.deepEqual(savedStatus.upgrade, originalStatus.upgrade);
		assert(!savedStatus.view.isCompatible);
		assert(
			savedStatus.view.incompatibilities.some(
				(issue) =>
					issue.mismatch === "allowedTypes" &&
					typeof issue.location === "object" &&
					issue.location.nodeType === Experimental.identifier &&
					issue.location.fieldKey === "value",
			),
		);
		assert.throws(() => saved.upgrade(incompatibleClient), /viewIncompatibleAfterUpgrade/u);
		const checkout = checkoutWithContent({
			schema: enabled.stored,
			initialTree: objectContent.map((node) => cursorForJsonableTreeNode(node)),
		});
		const incompatibleView = viewCheckout(checkout, incompatibleClient);
		assert.equal(incompatibleView.compatibility.canView, savedStatus.canView);
		assert.equal(incompatibleView.compatibility.canUpgrade, savedStatus.canUpgrade);
		assert.deepEqual(incompatibleView.compatibility.upgrade, savedStatus.upgrade);
		assert.throws(() => incompatibleView.upgradeSchema());
		expectSchemaEqual(checkout.storedSchema, enabled.stored);

		const finalizedClient = new TreeViewConfigurationAlpha({
			schema: sf.optional([sf.number, Experimental]),
		});
		const finalizedStatus = saved.compare(finalizedClient);
		assert.equal(finalizedStatus.canView, true);
		assert.equal(finalizedStatus.canUpgrade, true);
		const finalized = upgradeWithRuntime(saved, finalizedClient, objectContent);
		expectSchemaEqual(finalized.stored, enabled.stored);
		assert.equal(JSON.stringify(saved.snapshot()), historicalSnapshot);
	});

	it("round trips application versions and retains them for older clients", () => {
		const versioned = (version: number) => ({
			schema: sf.optional(sf.number),
			schemaIdentity: identifySchema({ schemaVersion: { app: version } }),
		});
		const initial = ComposedSchemaHistory.initialize(versioned(2));
		const reloaded = snapshotComposedSchema(
			directory,
			"app-version-two",
			"2.0.0",
			initial,
			regenerateSnapshots,
		);
		assert.deepEqual(reloaded.stored.schemaVersion, new Map([["app", 2]]));
		for (const client of [versioned(1), { schema: sf.optional(sf.number) }]) {
			const result = reloaded.compare(client);
			assert.equal(result.canView, true);
			assert.equal(result.canUpgrade, true);
			const upgraded = upgradeWithRuntime(reloaded, client);
			assert.deepEqual(upgraded.stored.schemaVersion, new Map([["app", 2]]));
		}
		const increased = upgradeWithRuntime(reloaded, versioned(3));
		assert.deepEqual(
			ComposedSchemaHistory.load(increased.snapshot()).stored.schemaVersion,
			new Map([["app", 3]]),
		);
		const empty = ComposedSchemaHistory.initialize({
			schema: sf.number,
			schemaIdentity: identifySchema({ schemaVersion: {} }),
		});
		assert.deepEqual(
			ComposedSchemaHistory.load(empty.snapshot()).stored.schemaVersion,
			new Map(),
		);
	});

	it("requires an explicit version increase for version-gated upgrades after reloading", () => {
		const initial = ComposedSchemaHistory.initialize({
			schema: sf.identifier,
			schemaIdentity: identifySchema({ schemaVersion: { app: 2 } }),
		});
		const reloaded = ComposedSchemaHistory.load(initial.snapshot());
		const content: JsonableTree[] = [
			{ type: brand(sf.string.identifier), value: "00000000-0000-4000-8000-000000000001" },
		];
		for (const version of [undefined, 1, 3]) {
			const client = new TreeViewConfigurationAlpha({
				schema: sf.string,
				...(version === undefined
					? {}
					: { schemaIdentity: identifySchema({ schemaVersion: { app: version } }) }),
			});
			const original = checkSchemaCompatibility(client, initial.stored);
			const status = reloaded.compare(client);
			assert.deepEqual(status.upgrade, original.upgrade);
			assert.equal(status.canUpgrade, version === 3);
			if (version === 3) {
				const upgraded = upgradeWithRuntime(reloaded, client, content);
				assert.deepEqual(upgraded.stored.schemaVersion, new Map([["app", 3]]));
			} else {
				assert.throws(() => reloaded.upgrade(client), /fieldKind/u);
				const checkout = checkoutWithContent({
					schema: initial.stored,
					initialTree: content.map((node) => cursorForJsonableTreeNode(node)),
				});
				const view = viewCheckout(checkout, client);
				assert.deepEqual(view.compatibility.upgrade, status.upgrade);
				assert.throws(() => view.upgradeSchema());
				expectSchemaEqual(checkout.storedSchema, initial.stored);
			}
		}
	});

	it("rejects view snapshots and does not change historical scenario states during updates", () => {
		const viewSnapshot = exportCompatibilitySchemaSnapshot(config());
		assert.throws(() => importStoredSchemaSnapshot(viewSnapshot), /stored schema/u);
		assert.throws(
			() => exportStoredSchemaSnapshot(config()),
			validateUsageError(/view-only staged optionality/u),
		);
		assert.throws(
			() =>
				importStoredSchemaSnapshot({
					format: "StoredSchemaCompatibilitySnapshot",
					version: 1,
					schema: viewSnapshot,
				}),
			/view schema/u,
		);
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "composed-schema-"));
		try {
			const initial = ComposedSchemaHistory.initialize(config());
			snapshotComposedSchema(temp, "initial", "1.0.0", initial, true);
			const contents = fs.readFileSync(path.join(temp, "initial.json"), "utf8");
			assert.throws(() =>
				snapshotComposedSchema(temp, "initial", "1.0.0", initial.upgrade(config(x)), true),
			);
			assert.equal(fs.readFileSync(path.join(temp, "initial.json"), "utf8"), contents);
			snapshotComposedSchema(temp, "with-x", "1.0.0", initial.upgrade(config(x)), true);
			assert.equal(fs.readdirSync(temp).length, 2);
			assert.throws(() => snapshotComposedSchema(temp, "../invalid", "1.0.0", initial, true));
			assert.throws(() =>
				snapshotComposedSchema(temp, "invalid-version", "latest", initial, true),
			);
		} finally {
			fs.rmSync(temp, { recursive: true });
		}
	});
});
