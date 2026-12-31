/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Separate required-to-optional field example for the upgrade-testing guide.
 * This is not a version of the whiteboard model.
 */

import { strict as assert } from "node:assert";

import { SchemaFactoryAlpha, StagedSchemaUpgradePolicy } from "@fluidframework/tree/alpha";

const sf = new SchemaFactoryAlpha("MyApp");
const description = sf.stagedOptional(sf.string);
const optionalUpgrade = description.isStagedOptional;
assert(optionalUpgrade !== undefined && optionalUpgrade !== false);
export const optionalPolicy = StagedSchemaUpgradePolicy.enabledStagedUpgrades(optionalUpgrade);

export class Item extends sf.objectAlpha("Item", {
	name: sf.string,
	description,
}) {}
