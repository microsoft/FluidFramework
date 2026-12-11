/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/**
 * Throws if any errors were collected while attempting a series of cleanup steps.
 *
 * @remarks
 * A single error is rethrown unchanged.
 * Multiple errors are combined into one error (with the originals on its `errors` property) so that none of them are lost.
 */
export function throwIfErrors(errors: readonly unknown[], message: string): void {
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		const details = errors
			.map((error) => (error instanceof Error ? error.message : String(error)))
			.join("; ");
		throw Object.assign(new Error(`${message}: ${details}`), { errors: [...errors] });
	}
}
