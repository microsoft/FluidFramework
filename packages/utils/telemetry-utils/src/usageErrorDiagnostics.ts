/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// eslint-disable-next-line import-x/no-internal-modules -- Explicit decoding needs the catalog even in production.
import { lookupDiagnosticCode } from "@fluidframework/core-utils/internal/diagnosticCodeLookup";

/**
 * Looks up the static explanation for a Fluid diagnostic code in this release's catalog.
 * @param code - The diagnostic code reported by the client.
 * @returns The explanation from this package version, or `undefined` if the code is unknown.
 * @beta
 */
export function lookupUsageError(code: string): string | undefined {
	return lookupDiagnosticCode(code);
}
