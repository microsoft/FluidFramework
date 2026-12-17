/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { unreachableCase } from "@fluidframework/core-utils/internal";
import { v4 as uuid } from "uuid";

import { rootFieldKey } from "../../../core/index.js";
import type { TreeCheckout } from "../../../shared-tree/index.js";
import { brand } from "../../../util/index.js";

import type { SharedTreeTestOperation } from "./changeGeneration.js";
import { Nod, NodArray, nodViewConfiguration } from "./nodTree.js";

/**
 * Serializable edit to the root Nod's optional field or its child's numeric field.
 */
type OptionalFieldEditDescriptor =
	| { readonly type: "set"; readonly id: string }
	| { readonly type: "clear" }
	| { readonly type: "nested" };

/**
 * Apply an optional field edit to the root Nod of the target checkout.
 */
function applyEdit(checkout: TreeCheckout, operation: OptionalFieldEditDescriptor): void {
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		switch (operation.type) {
			case "set": {
				view.root.opt = new Nod({
					id: operation.id,
					number: 1,
					l: new NodArray([]),
					r: new NodArray([]),
				});
				break;
			}
			case "clear": {
				if (view.root.opt === undefined) {
					// The simple-tree setter skips clears of empty fields.
					// Use the editor to submit a commit for this case as well.
					checkout.editor
						.optionalField({
							parent: {
								parent: undefined,
								parentField: rootFieldKey,
								parentIndex: 0,
								detachedNodeId: undefined,
							},
							field: brand("opt"),
						})
						.set(undefined, true);
				} else {
					view.root.opt = undefined;
				}
				break;
			}
			case "nested": {
				const child = view.root.opt;
				assert(child !== undefined, "Optional child must exist to increment its number");
				child.number++;
				break;
			}
			default: {
				unreachableCase(operation);
			}
		}
	} finally {
		view.dispose();
	}
}

/**
 * Generate set and clear edits for the root Nod's `opt` field, regardless of its current content.
 * When the field is populated, also generate an increment of the existing child's `number` field.
 */
export function* optionalFieldEditGenerator(
	checkout: TreeCheckout,
): IterableIterator<SharedTreeTestOperation> {
	const operations: OptionalFieldEditDescriptor[] = [
		{ type: "set", id: uuid() },
		{ type: "clear" },
	];
	const view = checkout.viewWithInternal(nodViewConfiguration, false);
	try {
		if (view.root.opt !== undefined) {
			operations.push({ type: "nested" });
		}
	} finally {
		view.dispose();
	}
	for (const operation of operations) {
		yield {
			description: { ...operation },
			apply: (child) => applyEdit(child, operation),
		};
	}
}
