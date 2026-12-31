/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { Deferred } from "@fluidframework/common-utils";
import type {
	IContextErrorData,
	ILogger,
	IQueuedMessage,
} from "@fluidframework/server-services-core";
import { Lumberjack, TestLumberjack, type Lumber } from "@fluidframework/server-services-telemetry";

import { LocalKafka } from "../localKafka";
import { LocalContext } from "../localContext";

describe("LocalKafka", () => {
	function createMessage(sequenceNumber: number) {
		return {
			sequenceNumber,
		};
	}

	it("works with one subscription", async () => {
		const localKafka = new LocalKafka();

		let sequenceNumber = 0;
		localKafka.subscribe({
			context: new LocalContext(undefined),
			process: (message: IQueuedMessage) => {
				const parsed = JSON.parse(message.value);
				assert.strictEqual(parsed.sequenceNumber, sequenceNumber + 1);
				sequenceNumber++;
				return undefined;
			},
		});

		localKafka.send([createMessage(1), createMessage(2)], "topic");
		assert.strictEqual(sequenceNumber, 2);

		localKafka.send([createMessage(3)], "topic");
		assert.strictEqual(sequenceNumber, 3);

		localKafka.send([createMessage(4)], "topic");
		assert.strictEqual(sequenceNumber, 4);

		assert.strictEqual(localKafka.length, 0);

		localKafka.close();
	});

	it("works with two subscriptions", async () => {
		const localKafka = new LocalKafka();

		let sequenceNumber1 = 0;
		localKafka.subscribe({
			context: new LocalContext(undefined),
			process: (message: IQueuedMessage) => {
				const parsed = JSON.parse(message.value);
				assert.strictEqual(parsed.sequenceNumber, sequenceNumber1 + 1);
				sequenceNumber1++;
				return undefined;
			},
		});

		let sequenceNumber2 = 0;
		localKafka.subscribe({
			context: new LocalContext(undefined),
			process: (message: IQueuedMessage) => {
				const parsed = JSON.parse(message.value);
				assert.strictEqual(parsed.sequenceNumber, sequenceNumber2 + 1);
				sequenceNumber2++;
				return undefined;
			},
		});

		localKafka.send([createMessage(1), createMessage(2)], "topic");
		assert.strictEqual(sequenceNumber1, 2);
		assert.strictEqual(sequenceNumber2, 2);

		localKafka.send([createMessage(3)], "topic");
		assert.strictEqual(sequenceNumber1, 3);
		assert.strictEqual(sequenceNumber2, 3);

		localKafka.send([createMessage(4)], "topic");
		assert.strictEqual(sequenceNumber1, 4);
		assert.strictEqual(sequenceNumber2, 4);

		assert.strictEqual(localKafka.length, 0);

		localKafka.close();
	});

	it("close clears queue", async () => {
		const localKafka = new LocalKafka();

		localKafka.send([createMessage(1), createMessage(2)], "topic");
		assert.strictEqual(localKafka.length, 2);

		localKafka.send([createMessage(3)], "topic");
		assert.strictEqual(localKafka.length, 3);

		localKafka.send([createMessage(4)], "topic");
		assert.strictEqual(localKafka.length, 4);

		localKafka.close();

		assert.strictEqual(localKafka.length, 0);
	});

	it("drains a large synchronous backlog without losing messages", async () => {
		const localKafka = new LocalKafka();
		const messageCount = 25000;
		let processed = 0;
		try {
			await localKafka.send(
				Array.from({ length: messageCount }, (_, index) => createMessage(index + 1)),
				"topic",
			);
			localKafka.subscribe({
				context: new LocalContext(undefined),
				process: (message: IQueuedMessage) => {
					assert.strictEqual(JSON.parse(message.value).sequenceNumber, processed + 1);
					processed++;
					return undefined;
				},
			});

			await localKafka.send([], "topic");

			assert.strictEqual(processed, messageCount);
			assert.strictEqual(localKafka.length, 0);
		} finally {
			await localKafka.close();
		}
	});

	it("preserves ordering with an asynchronous subscriber and reentrant sends", async () => {
		const localKafka = new LocalKafka();
		const releaseFirst = new Deferred<void>();
		const finished = new Deferred<void>();
		const firstOffsets: number[] = [];
		const secondOffsets: number[] = [];
		const reentrantSends: Promise<unknown>[] = [];
		try {
			localKafka.subscribe({
				context: new LocalContext(undefined),
				process: (message) => {
					firstOffsets.push(message.offset);
					if (message.offset === 0) {
						return releaseFirst.promise;
					}
					if (message.offset === 3) {
						finished.resolve();
					}
					return undefined;
				},
			});
			localKafka.subscribe({
				context: new LocalContext(undefined),
				process: (message) => {
					secondOffsets.push(message.offset);
					if (message.offset === 1) {
						reentrantSends.push(localKafka.send([createMessage(4)], "topic"));
					}
					return undefined;
				},
			});

			await localKafka.send([createMessage(1), createMessage(2), createMessage(3)], "topic");
			assert.deepStrictEqual(firstOffsets, [0]);
			assert.deepStrictEqual(secondOffsets, [0, 1, 2, 3]);
			releaseFirst.resolve();
			await finished.promise;
			await Promise.all(reentrantSends);

			assert.deepStrictEqual(firstOffsets, [0, 1, 2, 3]);
			assert.strictEqual(localKafka.length, 0);
		} finally {
			releaseFirst.resolve();
			await localKafka.close();
		}
	});

	it("retries a failed message before processing the next one", async () => {
		const localKafka = new LocalKafka();
		const finished = new Deferred<void>();
		const attempts: number[] = [];
		const errors: [unknown, IContextErrorData][] = [];
		const context = new LocalContext(undefined);
		context.error = (error, errorData) => {
			errors.push([error, errorData]);
		};
		const failure = new Error("subscriber failed");
		try {
			localKafka.subscribe({
				context,
				process: (message) => {
					attempts.push(message.offset);
					if (attempts.length === 1) {
						throw failure;
					}
					if (message.offset === 1) {
						finished.resolve();
					}
					return undefined;
				},
			});
			await localKafka.send([createMessage(1), createMessage(2)], "topic");
			assert.deepStrictEqual(attempts, [0]);
			assert.strictEqual(localKafka.length, 2);

			await finished.promise;

			assert.deepStrictEqual(attempts, [0, 0, 1]);
			assert.deepStrictEqual(errors, [[failure, { restart: false }]]);
			assert.strictEqual(localKafka.length, 0);
		} finally {
			await localKafka.close();
		}
	});

	it("stops draining when a subscriber closes the queue", async () => {
		const localKafka = new LocalKafka();
		const offsets: number[] = [];
		let closePromise: Promise<void> | undefined;
		try {
			localKafka.subscribe({
				context: new LocalContext(undefined),
				process: (message) => {
					offsets.push(message.offset);
					closePromise = localKafka.close();
					return undefined;
				},
			});
			await localKafka.send([createMessage(1), createMessage(2)], "topic");
			await closePromise;
			assert.deepStrictEqual(offsets, [0]);
			assert.strictEqual(localKafka.length, 0);
		} finally {
			await localKafka.close();
		}
	});
});

describe("LocalContext", () => {
	for (const restart of [false, true]) {
		it(`logs errors and restart requests through the supplied logger (restart: ${restart})`, () => {
			const entries: { message: string; metadata: unknown }[] = [];
			const logger: ILogger = {
				info: () => assert.fail("Expected error-level logging"),
				warn: () => assert.fail("Expected error-level logging"),
				error: (message, metadata) => {
					entries.push({ message, metadata });
				},
			};
			const error = new Error("lambda failed");
			const errorData = { restart, tenantId: "tenant", documentId: "document" };

			new LocalContext(logger).error(error, errorData);

			assert.strictEqual(entries.length, 1);
			assert(entries[0].message.includes(error.message));
			assert(entries[0].message.includes(`restart requested: ${restart}`));
			assert.deepStrictEqual(entries[0].metadata, { ...errorData, error });
		});
	}

	it("logs through Lumberjack when no logger is supplied", () => {
		const entries: Lumber<string>[] = [];
		TestLumberjack.reset();
		try {
			Lumberjack.setup([{ emit: (entry) => entries.push(entry) }]);
			const error = new Error("lambda startup failed");
			new LocalContext(undefined).error(error, {
				restart: true,
				documentId: "document",
			});

			assert.strictEqual(entries.length, 1);
			assert.strictEqual(entries[0].exception, error);
			assert.strictEqual(entries[0].properties.get("restart"), true);
			assert.strictEqual(entries[0].properties.get("documentId"), "document");
			assert(entries[0].message?.includes(error.message));
		} finally {
			TestLumberjack.reset();
		}
	});
});
