/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { NamedFluidDataStoreRegistryEntries } from "@fluidframework/runtime-definitions/internal";
import { validateUsageError } from "@fluidframework/test-runtime-utils/internal";

import { FluidDataStoreRegistry } from "../dataStoreRegistry.js";

describe("Data Store Registry Creation Tests", () => {
	// Define two entries with the same name
	const defaultName = "default";
	const entries = [
		[defaultName, []],
		[defaultName, []],
	];

	it("Validate duplicate name entries", () => {
		assert.throws(
			() => new FluidDataStoreRegistry(entries as NamedFluidDataStoreRegistryEntries),
			validateUsageError("Duplicate entry names exist"),
		);
	});
});
