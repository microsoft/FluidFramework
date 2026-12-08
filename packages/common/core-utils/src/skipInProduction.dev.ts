/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export { debugAssert } from "./assert.js";

/** Development checks must run even when the development build is minified. */
export function skipInProductionInner(conditional: () => void): void {
	conditional();
}
