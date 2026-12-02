/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/** The default runtime does not depend on the catalog, even without tree shaking. @internal */
export const lookupUsageError: ((code: string) => string | undefined) | undefined = undefined;
