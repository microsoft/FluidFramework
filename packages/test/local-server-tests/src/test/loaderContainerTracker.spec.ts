/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { createDetachedContainer, Loader } from "@fluidframework/container-loader/internal";
import {
	createSummarizerCore,
	LoaderContainerTracker,
} from "@fluidframework/test-utils/internal";

import { createLoader, LocalServerTestResources } from "./utils.js";

describe("LoaderContainerTracker teardown", () => {
	const resources = new LocalServerTestResources();

	afterEach(async () => {
		await resources.dispose();
	});

	it("disposes summarizers excluded from synchronization", async () => {
		const deltaConnectionServer = resources.createServer();
		const { loaderProps, codeDetails, urlResolver } = createLoader({
			deltaConnectionServer,
		});
		const container = await createDetachedContainer({ ...loaderProps, codeDetails });
		resources.addContainer(container);
		await container.attach(urlResolver.createCreateNewRequest("tracker-teardown"));

		const { container: summarizerContainer } = await createSummarizerCore(
			container,
			new Loader(loaderProps),
		);
		resources.addContainer(summarizerContainer);
		const tracker = new LoaderContainerTracker();
		tracker.addContainer(summarizerContainer);
		tracker.addContainer(summarizerContainer);
		await tracker.ensureSynchronized();

		tracker.reset();
		assert.equal(summarizerContainer.disposed, true);
	});
});
