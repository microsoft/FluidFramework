/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	FlexTreeContext,
	FlexTreeHydratedContext,
} from "../../feature-libraries/index.js";

import type { TreeNodeSchema } from "./treeNodeSchema.js";

/**
 * Additional information about a collection of {@link TreeNode}s.
 * @remarks
 * Each TreeNode provides a way to navigate to a context for it with additional information.
 *
 * For unhydrated nodes, this information is rather limited since the node doesn't know what tree it might get inserted into (if any),
 * and thus is limited to information derived about that particular unhydrated tree and its schema.
 *
 * Hydrated nodes have more contextual information, and thus can provide a single {@link HydratedContext} for all nodes in the document which can have additional information.
 *
 * @privateRemarks
 * This design is the same as {@link FlexTreeContext} with its base type and {@link FlexTreeHydratedContext} extending it.
 */
export class Context {
	/**
	 * Builds the context.
	 * @remarks
	 * Accepts precomputed lookup data without walking or initializing schema.
	 */
	public constructor(
		public readonly flexContext: FlexTreeContext,
		/**
		 * Runtime schemas used to create {@link TreeNode} instances from stored data.
		 *
		 * @remarks
		 * Schemas are looked up by identifier, including generated schemas for types missing from
		 * the application's view schema.
		 * These runtime definitions do not change compatibility checks or the stored schema.
		 * The map contains no document state, so it can be shared across roots and contexts.
		 */
		public readonly schema: ReadonlyMap<string, TreeNodeSchema>,
		/**
		 * Schemas declared by the application, excluding generated runtime definitions.
		 */
		public readonly knownSchema: ReadonlyMap<string, TreeNodeSchema> = schema,
	) {}
}

/**
 * Extends {@link Context} with additional information from the view and/or tree which becomes known when a {@link TreeNode} is hydrated,
 * associating it with the containing {@link TreeView}.
 */
export class HydratedContext extends Context {
	public constructor(
		public override readonly flexContext: FlexTreeHydratedContext,
		schema: ReadonlyMap<string, TreeNodeSchema>,
		knownSchema: ReadonlyMap<string, TreeNodeSchema> = schema,
	) {
		super(flexContext, schema, knownSchema);
	}
}
