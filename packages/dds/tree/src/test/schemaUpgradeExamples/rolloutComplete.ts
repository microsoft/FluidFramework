/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * The application model after retiring the string-only creation mode.
 * This is a later version of staged.ts, not a second model to combine with it in one view.
 */

import { SchemaFactory, type TreeViewConfiguration } from "@fluidframework/tree";
import {
	StagedSchemaUpgradePolicy, // Retained for other staged features and future rollouts.
	TreeViewConfigurationAlpha,
} from "@fluidframework/tree/alpha";
import type { SchemaUpgrade } from "@fluidframework/tree/beta";

const sf = new SchemaFactory("WhiteboardApp");

export class RgbColor extends sf.object("RgbColor", {
	r: sf.number,
	g: sf.number,
	b: sf.number,
}) {}

export class Note extends sf.object("Note", {
	text: sf.string,
	color: sf.required([sf.string, RgbColor]),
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
