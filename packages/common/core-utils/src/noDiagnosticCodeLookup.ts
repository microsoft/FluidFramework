/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { lookupDiagnosticCode as lookup } from "./diagnosticCodeLookup.js";

/** The default runtime does not depend on the catalog, even without tree shaking. @internal */
export const lookupDiagnosticCode: typeof lookup | undefined = undefined;
