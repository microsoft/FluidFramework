/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	IContainerContext,
	IRuntime,
	IRuntimeFactory,
} from "@fluidframework/container-definitions/internal";
import type { IContainerRuntime } from "@fluidframework/container-runtime-definitions/internal";
import { createChildLogger, normalizeError } from "@fluidframework/telemetry-utils/internal";

/**
 * Creates a container runtime through separate creation and initialization hooks.
 *
 * @legacy @beta
 */
export abstract class RuntimeFactoryHelper<T = IContainerRuntime> implements IRuntimeFactory {
	public get IRuntimeFactory(): this {
		return this;
	}

	/**
	 * Creates and initializes a runtime for a new or existing container.
	 * @remarks
	 * If an initialization hook fails after {@link RuntimeFactoryHelper.preInitialize} returns,
	 * attempts to dispose the runtime before propagating the original failure.
	 * Disposal exceptions are logged without replacing the initialization failure.
	 * @returns The initialized runtime. The caller takes ownership of its lifetime.
	 */
	public async instantiateRuntime(
		context: IContainerContext,
		existing: boolean,
	): Promise<IRuntime> {
		const runtime = await this.preInitialize(context, existing);
		try {
			await (existing
				? this.instantiateFromExisting(runtime)
				: this.instantiateFirstTime(runtime));
			await this.hasInitialized(runtime);
			return runtime;
		} catch (error) {
			// The loader cannot dispose this runtime until the factory returns it.
			try {
				runtime.dispose(normalizeError(error));
			} catch (disposalError) {
				createChildLogger({ logger: context.taggedLogger }).sendErrorEvent(
					{ eventName: "RuntimeFactoryHelperDisposeException" },
					disposalError,
				);
			}
			throw error;
		}
	}

	/**
	 * Called at the start of initializing a container, to create the container runtime instance.
	 * @param context - The context for the container being initialized
	 * @param existing - Whether the container already exists and is being loaded (else it's being created new just now)
	 */
	public abstract preInitialize(
		context: IContainerContext,
		existing: boolean,
	): Promise<IRuntime & T>;
	/**
	 * Called the one time the container is created, and not on any subsequent load.
	 * i.e. only when it's initialized on the client that first created it
	 * @param runtime - The runtime for the container being initialized
	 */
	public async instantiateFirstTime(_runtime: T): Promise<void> {}
	/**
	 * Called every time the container runtime is loaded for an existing container.
	 * i.e. every time it's initialized _except_ for when it is first created
	 * @param runtime - The runtime for the container being initialized
	 */
	public async instantiateFromExisting(_runtime: T): Promise<void> {}
	/**
	 * Called at the end of initializing a container, after the runtime has been created or loaded.
	 * @param runtime - The runtime for the container being initialized
	 */
	public async hasInitialized(_runtime: T): Promise<void> {}
}
