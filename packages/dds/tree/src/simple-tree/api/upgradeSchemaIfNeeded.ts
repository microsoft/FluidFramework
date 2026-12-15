/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";

import type { ImplicitFieldSchema } from "../fieldSchema.js";

import type { TreeViewBeta } from "./tree.js";
import type { ViewTreeIncompatibilities } from "./treeViewAlpha.js";

/**
 * Upgrades an initialized tree only when required for viewing, returning diagnostics if impossible.
 */
export function upgradeSchemaIfNeeded(
	view: Pick<TreeViewBeta<ImplicitFieldSchema>, "compatibility" | "upgradeSchema">,
): ViewTreeIncompatibilities | undefined {
	const status = view.compatibility;
	if (!status.canInitialize && !status.view.isCompatible) {
		if (!status.upgrade.isCompatible) {
			return {
				view: status.view.incompatibilities,
				upgrade: status.upgrade.incompatibilities,
			};
		}
		view.upgradeSchema();
		assert(
			view.compatibility.canView,
			0xe89 /* A permitted schema upgrade must make the view usable */,
		);
	}
	return undefined;
}
