/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export { debugAssert } from "./assert.js";

/** Runs the callback when package resolution selects development behavior. */
export function skipInProductionInner(conditional: () => void): void {
	conditional();
}
