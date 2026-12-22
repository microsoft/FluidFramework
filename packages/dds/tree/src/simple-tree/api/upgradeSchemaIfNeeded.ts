/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";

import type { ImplicitFieldSchema } from "../fieldSchema.js";

import type { TreeViewBeta } from "./tree.js";
import type { ViewTreeIncompatibilities } from "./treeViewAlpha.js";

/**
 * Applies a required schema upgrade so an initialized tree can be viewed.
 *
 * @remarks
 * Already-viewable trees and uninitialized trees are left unchanged so callers can handle initialization separately.
 * Errors from the view's upgrade method propagate to the caller.
 *
 * @returns Incompatibility details if no upgrade can make the view usable, or `undefined` if no upgrade is needed or the upgrade succeeds.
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
