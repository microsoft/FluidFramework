/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { fail } from "@fluidframework/core-utils/internal";

import type { TreeValue } from "../core/index.js";
import {
	FieldKinds,
	type FlexTreeField,
	isFlexTreeNode,
	type FlexTreeRequiredField,
	type FlexTreeOptionalField,
	type FlexTreeSequenceField,
} from "../feature-libraries/index.js";

import {
	type TreeNode,
	getOrCreateNodeFromInnerNode,
	getOrCreateNodeFromInnerUnboxedNode,
	SimpleContextSlot,
} from "./core/index.js";
import { normalizeUnknownTypeLocation } from "./unknownTypePolicy.js";

/**
 * Returns whether reads from a field must use the boxed, unknown-node-aware materialization path.
 *
 * @remarks
 * This applies only to hydrated fields at locations enabled by the unknown-type policy.
 * Boxed reads preserve the stored node type so an unknown leaf is represented as an unknown node
 * instead of being unboxed to its primitive value.
 */
function requiresUnknownNodeMaterialization(field: FlexTreeField): boolean {
	if (!field.context.isHydrated()) {
		return false;
	}

	const context = field.context.checkout.forest.anchors.slots.get(SimpleContextSlot);
	if (context?.unknownTypePolicy === undefined) {
		return false;
	}

	const parent = field.parent;
	const parentSchema = parent === undefined ? undefined : context.schema.get(parent.type);
	return context.unknownTypePolicy.allowsUnknownTypes(
		normalizeUnknownTypeLocation(parentSchema, parent === undefined ? undefined : field.key),
	);
}

/**
 * Retrieve the associated {@link TreeNode} for the given field's content.
 */
export function tryGetTreeNodeForField(
	field: FlexTreeField,
): TreeNode | TreeValue | undefined {
	function tryToUnboxLeaves(
		flexField: FlexTreeOptionalField | FlexTreeRequiredField,
	): TreeNode | TreeValue | undefined {
		if (!requiresUnknownNodeMaterialization(flexField)) {
			const maybeContent = flexField.content;
			return isFlexTreeNode(maybeContent)
				? getOrCreateNodeFromInnerNode(maybeContent)
				: maybeContent;
		}

		const boxedContent = flexField.boxedAt(0);
		return boxedContent === undefined ? undefined : getOrCreateNodeFromInnerNode(boxedContent);
	}
	switch (field.schema) {
		case FieldKinds.required.identifier: {
			const typedField = field as FlexTreeRequiredField;
			return tryToUnboxLeaves(typedField);
		}
		case FieldKinds.optional.identifier: {
			const typedField = field as FlexTreeOptionalField;
			return tryToUnboxLeaves(typedField);
		}
		case FieldKinds.identifier.identifier: {
			// Identifier fields are just required fields that hold strings
			return (field as FlexTreeRequiredField).content as string;
		}

		default: {
			fail(0xadf /* invalid field kind */);
		}
	}
}

/**
 * Retrieves an array item while preserving opacity for stored-only types.
 */
export function getTreeNodeForFieldAt(
	field: FlexTreeSequenceField,
	index: number,
): TreeNode | TreeValue | undefined {
	if (requiresUnknownNodeMaterialization(field)) {
		const boxedContent = field.boxedAt(index);
		return boxedContent === undefined ? undefined : getOrCreateNodeFromInnerNode(boxedContent);
	}

	const content = field.at(index);
	return content === undefined ? undefined : getOrCreateNodeFromInnerUnboxedNode(content);
}
