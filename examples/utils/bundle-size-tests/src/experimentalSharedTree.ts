/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/* eslint-disable import-x/no-deprecated -- This probe measures the bundle size of the deprecated experimental SharedTree. */

import { SharedTree } from "@fluid-experimental/tree";

export function apisToBundle(): typeof SharedTree {
	return SharedTree;
}
