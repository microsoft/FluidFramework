/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { setUsageErrorLookup } from "@fluidframework/telemetry-utils/internal";

// For this experiment use the existing generated table. A supported catalog should be published
// independently of test-runtime-utils and versioned with the package that produced the error.
import { shortCodeMap } from "./assertionShortCodesMap.js";

/** Decode a code locally, including after an optional dynamic import. @internal */
export function lookupUsageError(code: string): string | undefined {
	const messages: Readonly<Record<string, string>> = shortCodeMap;
	return Object.hasOwn(messages, code) ? messages[code] : undefined;
}

/** Call at development startup to decode usage errors synchronously as they are created. @internal */
export function enableUsageErrorDiagnostics(): void {
	setUsageErrorLookup(lookupUsageError);
}
