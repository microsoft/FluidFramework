/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// eslint-disable-next-line import-x/no-internal-modules -- Only this opt-in entry point should import the generated catalog.
import { shortCodeMap } from "./generated/assertionShortCodesMap.js";
import { setUsageErrorLookup } from "./usageError.js";

/**
 * Looks up the static explanation for a Fluid diagnostic code in this release's catalog.
 * Returns `undefined` if the code is unknown. Use the same package version as the emitting client.
 * @beta
 */
export function lookupUsageError(code: string): string | undefined {
	const catalog: Readonly<Record<string, string>> = shortCodeMap;
	return Object.hasOwn(catalog, code) ? catalog[code] : undefined;
}

/**
 * Enables readable messages for subsequent tagged usage errors from this instance of telemetry-utils in development.
 * Production errors keep their codes; use {@link lookupUsageError} to interpret them separately.
 * @beta
 */
export function enableUsageErrorDiagnostics(): void {
	setUsageErrorLookup(lookupUsageError);
}
