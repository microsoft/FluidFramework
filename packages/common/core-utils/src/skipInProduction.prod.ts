/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Package resolution disables the check. The purity hints describe the no-op so optimizers can remove calls to it.
/* eslint-disable jsdoc/require-jsdoc, spaced-comment -- Keep the optimizer annotation adjacent to the function. */
/*#__NO_SIDE_EFFECTS__*/
export function skipInProductionInner(_conditional: () => void): void {}

// Annotate the function callers import here; the development implementation can throw and is not pure.
/*#__NO_SIDE_EFFECTS__*/
export function debugAssert(predicate: () => true | { toString(): string }): void {
	/*#__PURE__*/ skipInProductionInner(predicate);
}
