/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type {
	IContainerContext,
	IRuntime,
} from "@fluidframework/container-definitions/internal";
import type { IContainerRuntime } from "@fluidframework/container-runtime-definitions/internal";
import { MockLogger } from "@fluidframework/telemetry-utils/internal";
import Sinon from "sinon";

import { RuntimeFactoryHelper } from "../runtimeFactoryHelper.js";

class TestRuntimeFactoryHelper extends RuntimeFactoryHelper {
	public constructor(private readonly runtime: IRuntime & IContainerRuntime) {
		super();
	}

	public async preInitialize(
		_context: IContainerContext,
		_existing: boolean,
	): Promise<IRuntime & IContainerRuntime> {
		return this.runtime;
	}
}

describe("RuntimeFactoryHelper", () => {
	const sandbox: Sinon.SinonSandbox = Sinon.createSandbox();
	const context: Partial<IContainerContext> = {};
	let runtime: Partial<IRuntime & IContainerRuntime>;
	let dispose: Sinon.SinonStub;
	let helper: TestRuntimeFactoryHelper;
	let unit: Sinon.SinonMock;
	let preInitialize: Sinon.SinonExpectation;

	beforeEach(() => {
		dispose = sandbox.stub();
		runtime = { dispose };
		helper = new TestRuntimeFactoryHelper(runtime as IRuntime & IContainerRuntime);
		unit = sandbox.mock(helper);
		preInitialize = unit.expects("preInitialize").once();
		preInitialize.resolves(runtime);
	});

	afterEach(() => {
		sandbox.restore();
	});

	it("Instantiate when existing flag is `true`", async () => {
		unit.expects("instantiateFirstTime").never();
		unit.expects("instantiateFromExisting").once();
		unit.expects("hasInitialized").once();
		const result = await helper.instantiateRuntime(
			context as IContainerContext,
			/* existing */ true,
		);

		assert.equal(result, runtime);
		Sinon.assert.notCalled(dispose);
		unit.verify();
	});

	it("Instantiate when existing flag is `false`", async () => {
		unit.expects("instantiateFirstTime").once();
		unit.expects("instantiateFromExisting").never();
		unit.expects("hasInitialized").once();
		const result = await helper.instantiateRuntime(
			context as IContainerContext,
			/* existing */ false,
		);

		assert.equal(result, runtime);
		Sinon.assert.notCalled(dispose);
		unit.verify();
	});

	for (const existing of [false, true]) {
		const initializationHook = existing ? "instantiateFromExisting" : "instantiateFirstTime";
		const unusedHook = existing ? "instantiateFirstTime" : "instantiateFromExisting";

		it(`Disposes the runtime when ${initializationHook} rejects`, async () => {
			const error = new Error("Initialization failed");
			unit.expects(initializationHook).once().withExactArgs(runtime).rejects(error);
			unit.expects(unusedHook).never();
			unit.expects("hasInitialized").never();

			await assert.rejects(
				helper.instantiateRuntime(context as IContainerContext, existing),
				(rejection: unknown) => rejection === error,
			);

			Sinon.assert.calledOnceWithExactly(dispose, Sinon.match({ message: error.message }));
			unit.verify();
		});

		it(`Disposes the runtime when hasInitialized rejects with existing=${existing}`, async () => {
			const error = new Error("Final initialization failed");
			unit.expects(initializationHook).once().withExactArgs(runtime);
			unit.expects(unusedHook).never();
			unit.expects("hasInitialized").once().withExactArgs(runtime).rejects(error);

			await assert.rejects(
				helper.instantiateRuntime(context as IContainerContext, existing),
				(rejection: unknown) => rejection === error,
			);

			Sinon.assert.calledOnceWithExactly(dispose, Sinon.match({ message: error.message }));
			unit.verify();
		});
	}

	it("Preserves non-Error rejections and normalizes the disposal error", async () => {
		const rejection = "Initialization failed";
		// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Hooks can reject with non-Error values.
		unit.expects("instantiateFirstTime").once().returns(Promise.reject(rejection));
		unit.expects("hasInitialized").never();

		await assert.rejects(
			helper.instantiateRuntime(context as IContainerContext, false),
			(error: unknown) => error === rejection,
		);

		Sinon.assert.calledOnceWithExactly(
			dispose,
			Sinon.match.instanceOf(Error).and(Sinon.match({ message: rejection })),
		);
		unit.verify();
	});

	it("Preserves the initialization rejection and logs a disposal failure", async () => {
		const logger = new MockLogger();
		const contextWithLogger: Partial<IContainerContext> = { ...context, taggedLogger: logger };
		const error = new Error("Initialization failed");
		const disposalError = new Error("Disposal failed");
		unit.expects("instantiateFirstTime").once();
		unit.expects("hasInitialized").once().rejects(error);
		dispose.throws(disposalError);

		await assert.rejects(
			helper.instantiateRuntime(contextWithLogger as IContainerContext, false),
			(rejection: unknown) => rejection === error,
		);

		Sinon.assert.calledOnceWithExactly(dispose, Sinon.match({ message: error.message }));
		logger.assertMatch([
			{
				eventName: "RuntimeFactoryHelperDisposeException",
				category: "error",
				error: disposalError.message,
			},
		]);
		unit.verify();
	});

	it("Propagates preInitialize rejection without disposing a runtime", async () => {
		const error = new Error("Runtime creation failed");
		preInitialize.rejects(error);
		unit.expects("instantiateFirstTime").never();
		unit.expects("instantiateFromExisting").never();
		unit.expects("hasInitialized").never();

		await assert.rejects(
			helper.instantiateRuntime(context as IContainerContext, false),
			(rejection: unknown) => rejection === error,
		);

		Sinon.assert.notCalled(dispose);
		unit.verify();
	});
});
