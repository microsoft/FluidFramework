/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IContainer } from "@fluidframework/container-definitions/internal";
import { MockDeltaManager } from "@fluidframework/test-runtime-utils/internal";

import { LoaderContainerTracker } from "../loaderContainerTracker.js";

describe("LoaderContainerTracker teardown", () => {
	it("disposes summarizers excluded from synchronization only once", async () => {
		const deltaManager = new MockDeltaManager();
		deltaManager.clientDetails.capabilities = { interactive: false };
		const calls: string[] = [];
		const container: Partial<IContainer> = {
			deltaManager,
			close: () => calls.push("close"),
			dispose: () => calls.push("dispose"),
		};
		const summarizerContainer = container as IContainer;
		const tracker = new LoaderContainerTracker();
		tracker.addContainer(summarizerContainer);
		tracker.addContainer(summarizerContainer);

		await tracker.ensureSynchronized();
		assert.deepEqual(calls, []);

		tracker.reset();
		assert.deepEqual(calls, ["close", "dispose"]);

		tracker.reset();
		assert.deepEqual(calls, ["close", "dispose"]);
	});
});
