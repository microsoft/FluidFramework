/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { TreeStoredSchema } from "../core/index.js";
import { defaultSchemaPolicy } from "../feature-libraries/index.js";

import {
	Context,
	UnhydratedContext,
	type TreeNodeSchema,
	type TreeNodeSchemaInitializedData,
} from "./core/index.js";
import type { ImplicitFieldSchema } from "./fieldSchema.js";
import { getRootSchemaDerivedData, SchemaComponent } from "./treeSchema.js";

/**
 * Utility for creating {@link Context}s for unhydrated nodes.
 * @remarks
 * The resulting context will not allow any unknown optional fields.
 */
export function getUnhydratedContext(schema: ImplicitFieldSchema): Context {
	return getRootSchemaDerivedData(schema).context;
}

/**
 * Creates an unhydrated {@link Context} with the supplied stored schema.
 *
 * @remarks
 * Unlike {@link getUnhydratedContext}, this uses `storedSchema` rather than deriving it from
 * `viewSchema`.
 * Use it when cloning nodes to preserve document schema, including unknown optional fields.
 *
 * @param viewSchema - The view schema to use if `definitions` is omitted.
 * @param storedSchema - The document's stored schema.
 * @param definitions - Runtime schemas, including generated schemas needed to read the nodes.
 * @param knownSchema - Application schemas, excluding generated runtime definitions.
 *
 * @returns A context using `storedSchema` and the selected runtime schemas.
 */
export function getUnhydratedContextWithStoredSchema(
	viewSchema: ImplicitFieldSchema,
	storedSchema: TreeStoredSchema,
	definitions: ReadonlyMap<string, TreeNodeSchema> = getRootSchemaDerivedData(
		viewSchema,
	).definitions,
	knownSchema: ReadonlyMap<string, TreeNodeSchema> = definitions,
): Context {
	return new Context(
		new UnhydratedContext(defaultSchemaPolicy, storedSchema.nodeSchema),
		definitions,
		knownSchema,
	);
}

/**
 * Utility for creating {@link TreeNodeSchemaInitializedData}.
 * @remarks
 * Node-specific conversion handlers belong to this initialization data.
 * Its component owns shared definitions and the lazy default context.
 * Stored-schema generation can access root analysis without invoking node initialization.
 */
export function getTreeNodeSchemaInitializedData(
	schema: TreeNodeSchema,
	handler: Pick<TreeNodeSchemaInitializedData, "toFlexContent" | "shallowCompatibilityTest">,
): TreeNodeSchemaInitializedData {
	return {
		...handler,
		component: SchemaComponent.fromSchema(schema),
	};
}
