/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import type { IContext, IPartitionLambda } from "@fluidframework/server-services-core";

import { LocalKafka } from "../localKafka";
import { LocalLambdaController } from "../localLambdaController";

interface IScheduledTimer {
	readonly callback: () => void;
	readonly ms: number;
}

describe("LocalLambdaController", () => {
	// Replaces the global timer functions, so that restart timers are recorded instead of run.
	const scheduled = new Map<number, IScheduledTimer>();
	const originalSetTimeout = global.setTimeout;
	const originalClearTimeout = global.clearTimeout;
	let nextHandle = 1;

	beforeEach(() => {
		scheduled.clear();
		global.setTimeout = ((callback: () => void, ms: number) => {
			const handle = nextHandle++;
			scheduled.set(handle, { callback, ms });
			return handle;
		}) as unknown as typeof setTimeout;
		global.clearTimeout = ((handle: number) => {
			scheduled.delete(handle);
		}) as unknown as typeof clearTimeout;
	});

	afterEach(() => {
		global.setTimeout = originalSetTimeout;
		global.clearTimeout = originalClearTimeout;
	});

	function createController(
		starter: () => Promise<IPartitionLambda>,
		onError?: (controller: LocalLambdaController<undefined>) => void,
	): { controller: LocalLambdaController<undefined>; errors: unknown[] } {
		const errors: unknown[] = [];
		const context: IContext = {
			checkpoint: () => {},
			error: (error) => {
				errors.push(error);
				onError?.(controller);
			},
			log: undefined,
			pause: () => {},
			resume: () => {},
		};
		const controller = new LocalLambdaController<undefined>(
			new LocalKafka(),
			undefined,
			context,
			starter,
		);
		return { controller, errors };
	}

	function createLambda(): IPartitionLambda {
		return { handler: () => undefined, close: () => {} };
	}

	it("retries a lambda that fails to start while open", async () => {
		const failure = new Error("Injected start failure");
		let attempts = 0;
		const { controller, errors } = createController(async () => {
			attempts++;
			if (attempts === 1) {
				throw failure;
			}
			return createLambda();
		});

		await controller.start();
		assert.deepEqual(errors, [failure]);
		assert.deepEqual(
			[...scheduled.values()].map((timer) => timer.ms),
			[5000],
		);

		const [[, restart]] = scheduled;
		scheduled.clear();
		restart.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(attempts, 2);
		assert.equal(controller.state, "started");
		controller.close();
	});

	it("does not schedule a restart when the lambda fails to start after close", async () => {
		let rejectStart: (error: Error) => void = () => {};
		const { controller, errors } = createController(
			async () =>
				new Promise<IPartitionLambda>((resolve, reject) => {
					rejectStart = reject;
				}),
		);

		const start = controller.start();
		controller.close();
		const failure = new Error("Injected start failure after close");
		rejectStart(failure);
		await start;

		assert.deepEqual(errors, [failure]);
		assert.equal(controller.state, "closed");
		assert.equal(scheduled.size, 0, "no restart timer outlives the closed controller");
	});

	it("does not schedule a restart when the error handler closes the controller", async () => {
		const failure = new Error("Injected start failure");
		const { controller, errors } = createController(
			async () => {
				throw failure;
			},
			(closing) => closing.close(),
		);

		await controller.start();

		assert.deepEqual(errors, [failure]);
		assert.equal(controller.state, "closed");
		assert.equal(scheduled.size, 0);
	});
});
