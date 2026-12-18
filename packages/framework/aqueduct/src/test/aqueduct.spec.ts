/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IRequest, IResponse } from "@fluidframework/core-interfaces";
import { FluidDataStoreRuntime } from "@fluidframework/datastore/internal";
import type { IFluidDataStoreChannel } from "@fluidframework/runtime-definitions/internal";
import { MockFluidDataStoreContext } from "@fluidframework/test-runtime-utils/internal";

import { PureDataObjectFactory } from "../data-object-factories/index.js";
import { PureDataObject } from "../data-objects/index.js";

describe("PureDataObjectFactory", () => {
	class TestDataObject extends PureDataObject {
		public initializedFromExisting: boolean | undefined;

		protected override async initializingFirstTime(): Promise<void> {
			this.initializedFromExisting = false;
		}

		protected override async initializingFromExisting(): Promise<void> {
			this.initializedFromExisting = true;
		}
	}

	const runtimes: IFluidDataStoreChannel[] = [];

	async function createRuntime(
		factory: PureDataObjectFactory<TestDataObject>,
		id: string,
		existing = false,
	): Promise<IFluidDataStoreChannel> {
		const context = new MockFluidDataStoreContext(id, existing);
		context.scope = {};
		const runtime = await factory.instantiateDataStore(context, existing);
		runtimes.push(runtime);
		return runtime;
	}

	afterEach(() => {
		for (const runtime of runtimes) {
			runtime.dispose();
		}
		runtimes.length = 0;
	});

	it("reuses the runtime class across factories with the same base class", async () => {
		const firstFactory = new PureDataObjectFactory({ type: "first", ctor: TestDataObject });
		const secondFactory = new PureDataObjectFactory({ type: "second", ctor: TestDataObject });
		const first = await createRuntime(firstFactory, "first");
		const second = await createRuntime(secondFactory, "second");

		assert.equal(first.constructor, second.constructor);
	});

	it("keeps custom base runtime classes and their request handlers separate", async () => {
		class CustomRuntime extends FluidDataStoreRuntime {
			public override async request(request: IRequest): Promise<IResponse> {
				return request.url === "/custom"
					? { status: 200, mimeType: "text/plain", value: this.id }
					: super.request(request);
			}
		}

		const defaultFactory = new PureDataObjectFactory({
			type: "default",
			ctor: TestDataObject,
		});
		const customFactory = new PureDataObjectFactory({
			type: "custom",
			ctor: TestDataObject,
			runtimeClass: CustomRuntime,
		});
		const defaultRuntime = await createRuntime(defaultFactory, "default");
		const customRuntime = await createRuntime(customFactory, "custom");
		const otherCustomRuntime = await createRuntime(customFactory, "other-custom");

		assert.notEqual(defaultRuntime.constructor, customRuntime.constructor);
		assert.equal(customRuntime.constructor, otherCustomRuntime.constructor);
		assert(customRuntime instanceof CustomRuntime);
		assert.deepEqual(await customRuntime.request({ url: "/custom" }), {
			status: 200,
			mimeType: "text/plain",
			value: "custom",
		});
		const defaultResponse = await defaultRuntime.request({ url: "/custom" });
		assert.equal(defaultResponse.status, 404);
	});

	for (const existing of [false, true]) {
		it(`routes requests to each runtime's own initialized data object (existing: ${existing})`, async () => {
			const factory = new PureDataObjectFactory({ type: "test", ctor: TestDataObject });
			const first = await createRuntime(factory, "first", existing);
			const second = await createRuntime(factory, "second", existing);
			const firstResponse = await first.request({ url: "/" });
			const secondResponse = await second.request({ url: "/" });

			assert.equal(firstResponse.status, 200);
			assert.equal(secondResponse.status, 200);
			assert(firstResponse.value instanceof TestDataObject);
			assert(secondResponse.value instanceof TestDataObject);
			assert.notEqual(firstResponse.value, secondResponse.value);
			assert.equal(firstResponse.value.id, "first");
			assert.equal(secondResponse.value.id, "second");
			assert.equal(firstResponse.value.initializedFromExisting, existing);
			assert.equal(secondResponse.value.initializedFromExisting, existing);
		});
	}
});
