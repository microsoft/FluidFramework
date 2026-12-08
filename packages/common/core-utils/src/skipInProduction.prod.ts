/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The no-op disables the callback even if the optimizer does not recognize the purity hint.
/* eslint-disable jsdoc/require-jsdoc, spaced-comment -- Keep the optimizer annotation adjacent to the function. */
/*#__NO_SIDE_EFFECTS__*/
export function skipInProductionInner(_conditional: () => void): void {}

// Mark the function that callers import, not the development implementation that can throw.
/*#__NO_SIDE_EFFECTS__*/
export function debugAssert(predicate: () => true | { toString(): string }): void {
	/*#__PURE__*/ skipInProductionInner(predicate);
}
