/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Application model during the staged RGB rollout.
 * rolloutComplete.ts shows the same module in a later release; names and persisted identities stay stable.
 * The feature-flag and upgrade-testing guides include this source, tested by schemaUpgradeExamples.integration.ts.
 */

import type { TreeView, TreeViewConfiguration } from "@fluidframework/tree";
import {
	StagedSchemaUpgradePolicy, // Controls new enablement, not already-permitted writes.
	TreeViewConfigurationAlpha,
} from "@fluidframework/tree/alpha";
import { SchemaFactoryBeta, type SchemaUpgrade } from "@fluidframework/tree/beta";

const sf = new SchemaFactoryBeta("WhiteboardApp");

export class RgbColor extends sf.object("RgbColor", {
	r: sf.number,
	g: sf.number,
	b: sf.number,
}) {}

const stagedRgbColor = sf.staged(RgbColor);
const token = stagedRgbColor.metadata.stagedSchemaUpgrade;
if (token === undefined) {
	throw new Error("Expected a staged RGB upgrade token.");
}
export const rgbUpgrade: SchemaUpgrade = token;

export class Note extends sf.object("Note", {
	text: sf.string,
	color: sf.required(sf.types([sf.string, stagedRgbColor])),
}) {}

export class Board extends sf.object("Board", {
	notes: sf.array(Note),
}) {}

export function createBoardConfiguration(
	enabledUpgrades: readonly SchemaUpgrade[],
): TreeViewConfiguration<typeof Board> {
	return new TreeViewConfigurationAlpha({
		schema: Board,
		stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(...enabledUpgrades),
	});
}

export function prepareExistingBoard(view: TreeView<typeof Board>): void {
	if (view.compatibility.canInitialize) {
		throw new Error("The existing tree should already be initialized.");
	}
	if (view.compatibility.canUpgrade) {
		view.upgradeSchema();
	}
	if (!view.compatibility.canView) {
		throw new Error("Update the application to open this document's schema.");
	}
}
