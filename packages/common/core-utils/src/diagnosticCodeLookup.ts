/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// eslint-disable-next-line import-x/no-internal-modules -- The generated table belongs only in the catalog module.
import { shortCodeMap } from "./generated/assertionShortCodesMap.js";

/** Returns the explanation for a code in this release's diagnostic catalog, if known. @internal */
export function lookupDiagnosticCode(code: string): string | undefined {
	const catalog: Readonly<Record<string, string>> = shortCodeMap;
	return Object.hasOwn(catalog, code) ? catalog[code] : undefined;
}
