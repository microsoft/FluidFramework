/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ITelemetryBaseProperties } from "@fluidframework/core-interfaces";
import { skipInProduction } from "@fluidframework/core-utils/internal";

import { UsageError } from "./error.js";

let lookup: ((code: string) => string | undefined) | undefined;
let details: WeakMap<UsageError, string> | undefined;

/** Install the matching diagnostic catalog for synchronous development messages. @internal */
export function setUsageErrorLookup(resolve: typeof lookup): void {
	lookup = resolve;
}

/**
 * Creates a usage error. Pass a telemetry-safe string literal; the assert tagger replaces it with a stable numeric code.
 * The optional detail builder is for local debugging only. It must not throw or have side effects:
 * production builds do not run it. Do not copy its result into telemetry properties.
 * @internal
 */
export function usageError(
	message: number | string,
	detail?: () => string,
	props?: ITelemetryBaseProperties,
): UsageError {
	const code =
		typeof message === "number" ? `0x${message.toString(16).padStart(3, "0")}` : undefined;
	let explanation = code ?? String(message);
	skipInProduction(() => {
		if (code !== undefined) {
			explanation = lookup?.(code) ?? code;
		}
	});
	const error = new UsageError(explanation, { ...props, diagnosticCode: code });
	skipInProduction(() => {
		if (detail !== undefined) {
			(details ??= new WeakMap()).set(error, detail());
		}
	});
	return error;
}

/** Read potentially private diagnostic detail for local inspection only. Never log the result. @internal */
export function getUsageErrorDebugDetail(error: UsageError): string | undefined {
	return details?.get(error);
}
