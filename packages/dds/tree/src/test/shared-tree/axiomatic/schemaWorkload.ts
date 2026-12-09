/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	ObjectNodeStoredSchema,
	type FieldKey,
	type TreeNodeSchemaIdentifier,
} from "../../../core/index.js";
import type { TreeCheckout } from "../../../shared-tree/index.js";

import type { SharedTreeTestOperation } from "./changeGeneration.js";
import { Nod } from "./nodTree.js";
import { booleanSchema, numberSchema } from "../../../simple-tree/index.js";

const evolutions = new Set<TreeNodeSchemaIdentifier>([
	numberSchema.identifier as TreeNodeSchemaIdentifier,
	booleanSchema.identifier as TreeNodeSchemaIdentifier,
]);

/**
 * Generate schema edits that add an allowed type to Nod.evolving.
 * @remarks
 * Each candidate adds one existing node schema to the field's allowed types.
 * The field remains optional, and no content or other field schemas change.
 * Enumeration ends when the field allows every node type in the stored schema.
 */
export function* schemaEditGenerator(
	checkout: TreeCheckout,
): IterableIterator<SharedTreeTestOperation> {
	const { nodeSchema, rootFieldSchema } = checkout.storedSchema;
	const identifier = Nod.identifier as TreeNodeSchemaIdentifier;
	const nodSchema = nodeSchema.get(identifier);
	assert(nodSchema instanceof ObjectNodeStoredSchema, "Nod must have an object schema");
	const fieldKey = "evolving" as FieldKey;
	const fieldSchema = nodSchema.objectNodeFields.get(fieldKey);
	assert(fieldSchema !== undefined, "Nod.evolving schema not found");

	for (const type of evolutions) {
		if (fieldSchema.types.has(type)) {
			continue;
		}
		const fields = new Map(nodSchema.objectNodeFields);
		fields.set(fieldKey, {
			...fieldSchema,
			types: new Set([...fieldSchema.types, type]),
		});
		const updatedNodeSchema = new Map(nodeSchema);
		updatedNodeSchema.set(identifier, new ObjectNodeStoredSchema(fields, nodSchema.metadata));
		yield {
			description: JSON.stringify({ node: identifier, field: fieldKey, allowedType: type }),
			apply: (child) =>
				child.updateSchema({
					nodeSchema: updatedNodeSchema,
					rootFieldSchema,
				}),
		};
	}
}
