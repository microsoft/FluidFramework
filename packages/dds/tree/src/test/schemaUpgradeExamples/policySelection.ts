/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Minimal mechanism example for the feature-flag guide, independent of the whiteboard model.
 * The tree initially permits numbers; a staged change adds strings.
 */

import type { TreeViewConfiguration } from "@fluidframework/tree";
import {
	StagedSchemaUpgradePolicy,
	TreeViewConfigurationAlpha,
} from "@fluidframework/tree/alpha";
import { SchemaFactoryBeta, type SchemaUpgrade } from "@fluidframework/tree/beta";

const sf = new SchemaFactoryBeta("example");
const stagedString = sf.staged(sf.string);
const schema = sf.required(sf.types([sf.number, stagedString]));

export function createViewConfiguration(
	enableStrings: boolean,
): TreeViewConfiguration<typeof schema> {
	// The token identifies this declaration when selecting upgrades for a view.
	const upgrade = stagedString.metadata.stagedSchemaUpgrade;
	if (upgrade === undefined) {
		throw new Error("Expected a staged upgrade token.");
	}
	// With the flag off, select no new upgrade. An upgraded document still permits strings.
	const enabledUpgrades: SchemaUpgrade[] = [];
	if (enableStrings) {
		enabledUpgrades.push(upgrade);
	}
	return new TreeViewConfigurationAlpha({
		schema,
		// The policy lets the view enable the selected upgrades on initialization or upgrade.
		stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(...enabledUpgrades),
	});
}
