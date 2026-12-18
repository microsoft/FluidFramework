/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Params } from "express-serve-static-core";
import type { Provider } from "nconf";

/**
 * Default for {@link getCloseTimeoutMs}, matching the default of other routerlicious services.
 */
const defaultCloseTimeoutMs = 30_000;

/**
 * Returns how long to wait for the server, and then the resources it uses, to close when stopping.
 */
export function getCloseTimeoutMs(config: Provider): number {
	return (
		(config.get("shared:runnerServerCloseTimeoutMs") as number | undefined) ??
		defaultCloseTimeoutMs
	);
}

export function getParam(params: Params, key: string): string | undefined {
	return Array.isArray(params) ? undefined : params[key];
}

/**
 * Helper function to convert Request's query param to a number.
 * @param value - The value to be converted to number.
 */
export function queryParamToNumber(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const parsedValue = Number.parseInt(value, 10);
	return Number.isNaN(parsedValue) ? undefined : parsedValue;
}

/**
 * Helper function to convert Request's query param to a string.
 * @param value - The value to be converted to number.
 */
export function queryParamToString(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	return value;
}

/**
 * Waits for a promise, rejecting with an error with the given message if it doesn't settle within `timeoutMs`.
 */
export async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutP = new Promise<never>((resolve, reject) => {
		timer = setTimeout(() => reject(new Error(message)), timeoutMs);
	});
	try {
		return await Promise.race([promise, timeoutP]);
	} finally {
		clearTimeout(timer);
	}
}
