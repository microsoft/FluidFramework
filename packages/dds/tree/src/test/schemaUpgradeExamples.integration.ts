/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Executable source for the feature-controlled upgrade and upgrade-testing guides.
 * Application versions live in schemaUpgradeExamples/ so their source can retain the same names.
 * Only this test harness aliases a release to distinguish versions; applications do not rename schemas.
 * Keep snippets synchronized with the website using markdown-magic after changing their line ranges.
 * These examples exercise stored states and policies, not deployment readiness or networking.
 */

import { strict as assert } from "node:assert";

import { TreeViewConfiguration } from "@fluidframework/tree";
import {
	StagedSchemaUpgradePolicy, // Controls new enablement, not already-permitted writes.
	TreeViewConfigurationAlpha,
} from "@fluidframework/tree/alpha";
import {
	createIndependentTreeBeta, // Supports reopening the same tree with another view.
	createIndependentTreeView,
} from "@fluidframework/tree/beta";

import {
	Board,
	createBoardConfiguration,
	createMechanismConfiguration,
	createRolloutCompleteConfiguration,
	Item,
	Note,
	optionalPolicy,
	prepareExistingBoard,
	RgbColor,
	rgbUpgrade,
	RolloutCompleteRgbColor,
} from "./schemaUpgradeExamples/index.js";

// #region Future RGB fixture and restrictive consumer
function readFutureRgbDocument(): void {
	const tree = createIndependentTreeBeta();
	const futureView = tree.viewWith(
		new TreeViewConfigurationAlpha({
			schema: Note,
			stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(rgbUpgrade),
		}),
	);
	futureView.initialize(
		new Note({
			text: "Hello",
			color: new RgbColor({ r: 255, g: 0, b: 0 }),
		}),
	);
	futureView.dispose();

	const consumerView = tree.viewWith(new TreeViewConfiguration({ schema: Note }));
	assert(consumerView.compatibility.canView);
	assert.equal(consumerView.root.text, "Hello");
	const color = consumerView.root.color;
	assert(color instanceof RgbColor);
	assert.equal(color.r, 255);
	consumerView.dispose();
}
// #endregion

// #region Rejection before enablement
function rejectPrematureRgbWrite(): void {
	const view = createIndependentTreeView(new TreeViewConfiguration({ schema: Note }));
	view.initialize(new Note({ text: "Hello", color: "red" }));
	assert.throws(() => {
		view.root.color = new RgbColor({ r: 255, g: 0, b: 0 });
	});
	view.dispose();
}
// #endregion

// #region Future optional fixture and restrictive consumer
function readFutureOptionalDocument(): void {
	const tree = createIndependentTreeBeta();
	const futureView = tree.viewWith(
		new TreeViewConfigurationAlpha({
			schema: Item,
			stagedUpgradePolicy: optionalPolicy,
		}),
	);
	futureView.initialize(new Item({ name: "Test" }));
	futureView.dispose();

	const consumerView = tree.viewWith(new TreeViewConfiguration({ schema: Item }));
	assert(consumerView.compatibility.canView);
	assert.equal(consumerView.root.description, undefined);
	consumerView.dispose();
}
// #endregion

describe("Schema upgrade documentation walkthrough", () => {
	for (const enableStrings of [false, true]) {
		it(`selects upgrade tokens in the minimal example with enablement ${enableStrings}`, () => {
			const view = createIndependentTreeView(createMechanismConfiguration(enableStrings));
			view.initialize(1);
			assert.equal(view.root, 1);
			const write = () => {
				view.root = "text";
			};
			if (enableStrings) {
				write();
				assert.equal(view.root, "text");
			} else {
				assert.throws(write);
			}
			view.dispose();
		});
	}

	it("reads future RGB content with upgrades disabled", readFutureRgbDocument);
	it("rejects staged content before enablement", rejectPrematureRgbWrite);
	it("reads a future absent field with upgrades disabled", readFutureOptionalDocument);

	for (const enableRgbColors of [false, true]) {
		it(`initializes a new board with RGB enablement ${enableRgbColors}`, () => {
			const enabledUpgrades = enableRgbColors ? [rgbUpgrade] : [];
			const view = createIndependentTreeView(createBoardConfiguration(enabledUpgrades));
			view.initialize(new Board({ notes: [new Note({ text: "Hello", color: "red" })] }));
			const write = () => {
				view.root.notes[0].color = new RgbColor({ r: 255, g: 0, b: 0 });
			};
			if (enableRgbColors) {
				write();
				assert(view.root.notes[0].color instanceof RgbColor);
			} else {
				assert.throws(write);
			}
			view.dispose();
		});
	}

	it("enables an existing board and preserves RGB access with the flag off", () => {
		const tree = createIndependentTreeBeta();
		const original = tree.viewWith(createBoardConfiguration([]));
		original.initialize(new Board({ notes: [new Note({ text: "Hello", color: "red" })] }));
		original.dispose();
		const enabled = tree.viewWith(createBoardConfiguration([rgbUpgrade]));
		prepareExistingBoard(enabled);
		enabled.root.notes[0].color = new RgbColor({ r: 255, g: 0, b: 0 });
		enabled.dispose();
		const disabled = tree.viewWith(createBoardConfiguration([]));
		prepareExistingBoard(disabled);
		assert(disabled.root.notes[0].color instanceof RgbColor);
		disabled.root.notes[0].color = new RgbColor({ r: 0, g: 255, b: 0 });
		assert.equal(disabled.root.notes[0].color.g, 255);
		disabled.dispose();
	});

	it("cleanup code upgrades an original board without losing string content", () => {
		const tree = createIndependentTreeBeta();
		const original = tree.viewWith(createBoardConfiguration([]));
		original.initialize(new Board({ notes: [new Note({ text: "Hello", color: "red" })] }));
		original.dispose();
		const finalView = tree.viewWith(createRolloutCompleteConfiguration([]));
		assert(finalView.compatibility.canUpgrade);
		finalView.upgradeSchema();
		assert.equal(finalView.root.notes[0].color, "red");
		finalView.root.notes[0].color = new RolloutCompleteRgbColor({ r: 255, g: 0, b: 0 });
		finalView.dispose();
		const staged = tree.viewWith(createBoardConfiguration([]));
		assert(staged.compatibility.canView);
		assert(staged.root.notes[0].color instanceof RgbColor);
		staged.dispose();
	});

	it("reports an unexpectedly uninitialized existing board", () => {
		const view = createIndependentTreeView(createBoardConfiguration([]));
		assert.throws(() => prepareExistingBoard(view), /already be initialized/);
		view.dispose();
	});
});
