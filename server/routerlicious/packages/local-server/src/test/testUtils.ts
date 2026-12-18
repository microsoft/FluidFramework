/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { LocalOrderer } from "@fluidframework/server-memory-orderer";
import type Sinon from "sinon";

/**
 * Observable settlement state of a promise, so tests can assert that something is still pending
 * without awaiting it.
 */
export interface ITrackedPromise<T> {
	readonly state: "pending" | "resolved" | "rejected";
	readonly value?: T;
	readonly error?: unknown;
}

export function trackPromise<T>(promise: Promise<T>): ITrackedPromise<T> {
	const tracked: { state: ITrackedPromise<T>["state"]; value?: T; error?: unknown } = {
		state: "pending",
	};
	promise.then(
		(value) => {
			tracked.state = "resolved";
			tracked.value = value;
		},
		(error) => {
			tracked.state = "rejected";
			tracked.error = error;
		},
	);
	return tracked;
}

/**
 * Runs several macrotask turns so that any promptly scheduled work (microtasks, setImmediate) completes.
 */
export async function flushMacrotasks(turns = 10): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

/**
 * Rejects with a descriptive error if the promise does not settle within the given time, instead of
 * hanging until the mocha timeout.
 */
export async function withTimeout<T>(
	promise: Promise<T>,
	description: string,
	timeoutMs = 2000,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Timed out after ${timeoutMs}ms: ${description}`)),
			timeoutMs,
		);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export async function waitFor(condition: () => boolean, description: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!condition()) {
		if (Date.now() >= deadline) {
			throw new Error(`Timed out after 2000ms: ${description}`);
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

/**
 * Asserts that every orderer created through the spied `LocalOrderer.load` was closed.
 */
export async function assertCreatedOrderersClosed(
	loadSpy: Sinon.SinonSpy<Parameters<typeof LocalOrderer.load>, Promise<LocalOrderer>>,
	closeSpy: Sinon.SinonSpy,
): Promise<void> {
	const results = await Promise.allSettled(loadSpy.returnValues);
	for (const result of results) {
		if (result.status === "fulfilled" && !closeSpy.calledOn(result.value)) {
			throw new Error("An orderer created by the server was not closed");
		}
	}
}
