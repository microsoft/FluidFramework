/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	IContainer,
	IRuntimeFactory,
} from "@fluidframework/container-definitions/internal";
import {
	createDetachedContainer,
	loadExistingContainer,
	type ILoadExistingContainerProps,
} from "@fluidframework/container-loader/internal";
import { loadContainerRuntime } from "@fluidframework/container-runtime/internal";
import type { FluidObject, IFluidHandle } from "@fluidframework/core-interfaces/internal";
import { assert } from "@fluidframework/core-utils/internal";
import { FluidDataStoreRuntime } from "@fluidframework/datastore/internal";
import type {
	IChannelFactory,
	IFluidDataStoreRuntime,
} from "@fluidframework/datastore-definitions/internal";
import { SharedMap, ISharedMap } from "@fluidframework/map/internal";
import type { IFluidDataStoreFactory } from "@fluidframework/runtime-definitions/internal";
import {
	LocalDeltaConnectionServer,
	type ILocalDeltaConnectionServer,
} from "@fluidframework/server-local-server";

import { defaultTestOldestSupportedClient } from "@fluidframework/test-utils/internal";

import { createLoader } from "./utils.js";

const containers = new Set<IContainer>();
const servers = new Set<ILocalDeltaConnectionServer>();

const mapFactory = SharedMap.getFactory();
const sharedObjectRegistry = new Map<string, IChannelFactory>([[mapFactory.type, mapFactory]]);

class DefaultDataStore {
	public static create(runtime: IFluidDataStoreRuntime): DefaultDataStore {
		const root = SharedMap.create(runtime, "root");
		root.bindToContext();
		return new DefaultDataStore(runtime, root);
	}

	public static async load(runtime: IFluidDataStoreRuntime): Promise<DefaultDataStore> {
		const root = (await runtime.getChannel("root")) as unknown as ISharedMap;
		return new DefaultDataStore(runtime, root);
	}

	public readonlyEventCount = 0;

	private constructor(
		private readonly runtime: IFluidDataStoreRuntime,
		sharedMap: SharedMap,
	) {
		this.runtime.on("readonly", () => this.readonlyEventCount++);
	}

	get DefaultDataStore(): this {
		return this;
	}
	isReadOnly(): boolean {
		return this.runtime.isReadOnly();
	}

	get handle(): IFluidHandle<FluidObject> {
		return this.runtime.entryPoint;
	}
}

class DefaultDataStoreFactory implements IFluidDataStoreFactory {
	static readonly instance = new DefaultDataStoreFactory();
	private constructor() {}

	get IFluidDataStoreFactory(): this {
		return this;
	}

	public readonly type = "DefaultDataStore";

	async instantiateDataStore(context, existing): Promise<FluidDataStoreRuntime> {
		const runtime: FluidDataStoreRuntime = new FluidDataStoreRuntime(
			context,
			sharedObjectRegistry,
			existing,
			async () => dataStore,
		);
		const dataStore = existing
			? DefaultDataStore.load(runtime)
			: DefaultDataStore.create(runtime);

		return runtime;
	}
}
// a simple container runtime factory with a single datastore aliased as default.
// the default datastore is also returned as the entrypoint
const runtimeFactory: IRuntimeFactory = {
	get IRuntimeFactory() {
		return this;
	},
	instantiateRuntime: async (context, existing) => {
		return loadContainerRuntime({
			context,
			existing,
			oldestSupportedClient: defaultTestOldestSupportedClient,
			registryEntries: [
				[
					DefaultDataStoreFactory.instance.type,
					// the parent is still async in the container registry
					// this allows things like code splitting for dynamic loading
					Promise.resolve(DefaultDataStoreFactory.instance),
				],
			],
			provideEntryPoint: async (rt) => {
				const maybeRoot = await rt.getAliasedDataStoreEntryPoint("default");
				if (maybeRoot === undefined) {
					const ds = await rt.createDataStore(DefaultDataStoreFactory.instance.type);
					await ds.trySetAlias("default");
				}
				const root = await rt.getAliasedDataStoreEntryPoint("default");
				assert(root !== undefined, "default must exist");
				return root.get();
			},
		});
	},
};

async function createContainerAndGetLoadProps(): Promise<ILoadExistingContainerProps> {
	const deltaConnectionServer = LocalDeltaConnectionServer.create();
	servers.add(deltaConnectionServer);

	const { loaderProps, codeDetails, urlResolver } = createLoader({
		deltaConnectionServer,
		runtimeFactory,
	});

	const container = await createDetachedContainer({ ...loaderProps, codeDetails });
	containers.add(container);
	await container.getEntryPoint();

	await container.attach(urlResolver.createCreateNewRequest("test"));
	const url = await container.getAbsoluteUrl("");
	assert(url !== undefined, "container must have url");
	container.dispose();
	return { ...loaderProps, request: { url } };
}

describe("readonly", () => {
	afterEach(async () => {
		for (const container of containers) {
			container.dispose();
		}
		containers.clear();
		for (const server of servers) {
			await server.close();
		}
		servers.clear();
	});

	it("Readonly is correct across container create", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		servers.add(deltaConnectionServer);

		const { loaderProps, codeDetails, urlResolver } = createLoader({
			deltaConnectionServer,
			runtimeFactory,
		});

		const container = await createDetachedContainer({ ...loaderProps, codeDetails });
		containers.add(container);

		const entrypoint: FluidObject<DefaultDataStore> = await container.getEntryPoint();

		assert(
			entrypoint.DefaultDataStore !== undefined,
			"container entrypoint must be DefaultDataStore",
		);

		assert(entrypoint.DefaultDataStore.isReadOnly() === false, "shouldn't be readonly");
		assert(
			entrypoint.DefaultDataStore.readonlyEventCount === 0,
			"shouldn't be any readonly events",
		);

		await container.attach(urlResolver.createCreateNewRequest("test"));

		assert(entrypoint.DefaultDataStore.isReadOnly() === false, "shouldn't be readonly");
		assert(
			entrypoint.DefaultDataStore.readonlyEventCount === 0,
			"shouldn't be any readonly events",
		);
	});

	it("Readonly is correct after container load", async () => {
		const loadedContainer = await loadExistingContainer(
			await createContainerAndGetLoadProps(),
		);
		containers.add(loadedContainer);

		const entrypoint: FluidObject<DefaultDataStore> = await loadedContainer.getEntryPoint();

		assert(
			entrypoint.DefaultDataStore !== undefined,
			"container entrypoint must be DefaultDataStore",
		);

		assert(entrypoint.DefaultDataStore.isReadOnly() === false, "shouldn't be readonly");
		assert(
			entrypoint.DefaultDataStore.readonlyEventCount === 0,
			"shouldn't be any readonly events",
		);
	});

	it("Readonly is correct after datastore load and forceReadonly", async () => {
		const loadedContainer = await loadExistingContainer(
			await createContainerAndGetLoadProps(),
		);
		containers.add(loadedContainer);

		const entrypoint: FluidObject<DefaultDataStore> = await loadedContainer.getEntryPoint();

		assert(
			entrypoint.DefaultDataStore !== undefined,
			"container entrypoint must be DefaultDataStore",
		);

		loadedContainer.forceReadonly?.(true);

		assert(entrypoint.DefaultDataStore.isReadOnly() === true, "should be readonly");
		assert(
			entrypoint.DefaultDataStore.readonlyEventCount === 1,
			"should be any readonly events",
		);
	});

	it("Readonly is correct after forceReadonly before datastore load", async () => {
		const loadedContainer = await loadExistingContainer(
			await createContainerAndGetLoadProps(),
		);
		containers.add(loadedContainer);

		loadedContainer.forceReadonly?.(true);

		const entrypoint: FluidObject<DefaultDataStore> = await loadedContainer.getEntryPoint();

		assert(
			entrypoint.DefaultDataStore !== undefined,
			"container entrypoint must be DefaultDataStore",
		);

		assert(entrypoint.DefaultDataStore.isReadOnly() === true, "should be readonly");
		assert(
			entrypoint.DefaultDataStore.readonlyEventCount === 0,
			"shouldn't be any readonly events",
		);
	});
});
