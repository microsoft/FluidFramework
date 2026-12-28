/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { SharedTreeFactory, createSharedTree } from "@fluid-experimental/tree";

export function apisToBundle(): {
	createSharedTree: typeof createSharedTree;
	SharedTreeFactory: typeof SharedTreeFactory;
} {
	return { createSharedTree, SharedTreeFactory };
}
