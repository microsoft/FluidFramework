/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { mock } from "node:test";
import { setImmediate as yieldToTimers } from "node:timers/promises";

import { Deferred } from "@fluidframework/core-utils/internal";
import type { IDatabaseManager } from "@fluidframework/server-services-core";
import { isILoggingError } from "@fluidframework/telemetry-utils/internal";

import { LocalDeltaStorageService } from "../localDeltaStorageService.js";

type DeltaCollection = Awaited<ReturnType<IDatabaseManager["getDeltaCollection"]>>;
type Delta = Awaited<ReturnType<DeltaCollection["find"]>>[number];

function makeStorage(
	find: (from: number, to: number) => Promise<number[]>,
	collectionReady?: Promise<void>,
): LocalDeltaStorageService {
	const collection: Pick<DeltaCollection, "find"> = {
		find: async (query: { "operation.sequenceNumber": { $gt: number; $lt: number } }) => {
			const { $gt, $lt } = query["operation.sequenceNumber"];
			const sequenceNumbers = await find($gt + 1, $lt);
			// Only the sequence number is read by the service under test.
			return sequenceNumbers.map(
				(sequenceNumber) => ({ operation: { sequenceNumber } }) as unknown as Delta,
			);
		},
	};
	const db: Pick<IDatabaseManager, "getDeltaCollection"> = {
		getDeltaCollection: async () => {
			await collectionReady;
			return collection as DeltaCollection;
		},
	};
	return new LocalDeltaStorageService("tenant", "doc", db as IDatabaseManager);
}

describe("LocalDeltaStorageService", () => {
	afterEach(() => {
		mock.reset();
		mock.timers.reset();
	});

	it("starts a bounded read at the first real op when asked for sequence zero", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const calls: number[] = [];
		const storage = makeStorage(async (from) => {
			calls.push(from);
			return [1, 2];
		});
		const stream = storage.fetchMessages(0, 3);
		const read = stream.read();
		await yieldToTimers();
		assert.deepEqual(calls, [1]);
		assert.deepEqual(await read, {
			done: false,
			value: [{ sequenceNumber: 1 }, { sequenceNumber: 2 }],
		});
		assert.deepEqual(await stream.read(), { done: true });
	});

	it("keeps a bounded gap open and streams each contiguous prefix once", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const calls: number[][] = [];
		let visible = [2];
		const storage = makeStorage(async (from, to) => {
			calls.push([from, to]);
			return visible;
		});
		const stream = storage.fetchMessages(2, 7);
		assert.deepEqual(await stream.read(), { done: false, value: [{ sequenceNumber: 2 }] });
		visible = [2, 4];
		let settled = false;
		const next = stream.read().then((result) => {
			settled = true;
			return result;
		});
		await yieldToTimers();
		assert.equal(settled, false);
		assert.deepEqual(calls, [
			[2, 7],
			[3, 7],
		]);

		visible = [3, 4, 6];
		mock.timers.tick(100);
		assert.deepEqual(await next, {
			done: false,
			value: [{ sequenceNumber: 3 }, { sequenceNumber: 4 }],
		});
		visible = [5, 6];
		assert.deepEqual(await stream.read(), {
			done: false,
			value: [{ sequenceNumber: 5 }, { sequenceNumber: 6 }],
		});
		assert.deepEqual(await stream.read(), { done: true });
		assert.deepEqual(calls, [
			[2, 7],
			[3, 7],
			[3, 7],
			[5, 7],
		]);
	});

	it("preserves duplicate rows for validation, including at the end of a bounded read", async () => {
		const stream = makeStorage(async () => [3, 3, 4, 4]).fetchMessages(3, 5);
		assert.deepEqual(await stream.read(), {
			done: false,
			value: [
				{ sequenceNumber: 3 },
				{ sequenceNumber: 3 },
				{ sequenceNumber: 4 },
				{ sequenceNumber: 4 },
			],
		});
		assert.deepEqual(await stream.read(), { done: true });
	});

	it("does not poll past the available tail for open-ended or cache-only reads", async () => {
		for (const [to, cachedOnly] of [
			[undefined, false],
			[6, true],
		] as const) {
			let calls = 0;
			const stream = makeStorage(async () => {
				calls++;
				return [2];
			}).fetchMessages(2, to, undefined, cachedOnly);
			assert.deepEqual(await stream.read(), { done: false, value: [{ sequenceNumber: 2 }] });
			assert.deepEqual(await stream.read(), { done: true });
			assert.equal(calls, 1);
		}
	});

	it("cancels a required read before the query, during the query, or during backoff", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		for (const phase of ["before", "collection", "query", "backoff"] as const) {
			const controller = new AbortController();
			const collectionReady = new Deferred<void>();
			const gate = new Deferred<number[]>();
			let calls = 0;
			if (phase === "before") {
				controller.abort();
			}
			const stream = makeStorage(
				async () => {
					calls++;
					return phase === "query" ? gate.promise : [];
				},
				phase === "collection" ? collectionReady.promise : undefined,
			).fetchMessages(3, 6, controller.signal);
			const read = stream.read();
			await yieldToTimers();
			controller.abort();
			assert.deepEqual(await read, { done: true });
			collectionReady.resolve();
			if (phase === "query") {
				gate.reject(new Error("Late DB failure"));
			}
			mock.timers.tick(40_000);
			await yieldToTimers();
			assert.deepEqual(await stream.read(), { done: true });
			assert.equal(calls, phase === "before" || phase === "collection" ? 0 : 1);
		}
	});

	it("propagates a database error without treating it as missing ops", async () => {
		const failure = new Error("Storage unavailable");
		const stream = makeStorage(async () => {
			throw failure;
		}).fetchMessages(3, 6);
		await assert.rejects(stream.read(), (error) => error === failure);
	});

	it("reports a sustained missing range as an error rather than EOF", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		let now = 0;
		mock.method(performance, "now", () => now);
		const stream = makeStorage(async () => []).fetchMessages(3, 6);
		const rejected = assert.rejects(stream.read(), (error) => {
			assert.ok(isILoggingError(error) && "canRetry" in error);
			assert.equal(error.canRetry, false);
			assert.equal(error.getTelemetryProperties().opsFetchFailure, "tooManyRetries");
			return true;
		});
		await yieldToTimers();
		now = 30_001;
		mock.timers.tick(100);
		await rejected;
	});
});
