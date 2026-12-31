/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { mixinAttributor } from "@fluid-experimental/attributor";
import {
	TestDriverTypes,
	type OdspEndpoint,
	type RouterliciousEndpoint,
} from "@fluid-internal/test-driver-definitions";
import { FluidTestDriverConfig, createFluidTestDriver } from "@fluid-private/test-drivers";
import { FluidObject, IFluidLoadable, IRequest } from "@fluidframework/core-interfaces";
import { IFluidHandleContext, type IResponse } from "@fluidframework/core-interfaces/internal";
import { unreachableCase } from "@fluidframework/core-utils/internal";
import { IFluidDataStoreRuntime } from "@fluidframework/datastore-definitions/internal";
import { ISharedDirectory } from "@fluidframework/map/internal";
import {
	IContainerRuntimeBase,
	IFluidDataStoreContext,
	IFluidDataStoreFactory,
	type OldestSupportedClientVersion,
} from "@fluidframework/runtime-definitions/internal";
import {
	ITestContainerConfig,
	DataObjectFactoryType,
	createTestContainerRuntimeFactory,
	TestObjectProvider,
	TestObjectProviderWithVersionedLoad,
} from "@fluidframework/test-utils/internal";
import * as semver from "semver";

import { pkgVersion } from "./packageVersion.js";
import {
	getLoaderApi,
	getContainerRuntimeApi,
	getDataRuntimeApi,
	getDriverApi,
	CompatApis,
} from "./testApi.js";
import { getRequestedVersion } from "./versionUtils.js";

/**
 * @internal
 */
export const TestDataObjectType = "@fluid-example/test-dataStore";

/**
 * Determines the OldestSupportedClientVersion that should be used for compatibility tests.
 *
 * The OldestSupportedClientVersion returned will be the lesser of the two versions:
 * - runtimeVersion: The version of the runtime that is being used to create the container.
 * - runtimeVersionForLoading: The version of the runtime that is being used to load the container.
 * Outside of cross-client compat tests these two versions are the same, so the result is simply that
 * shared version.
 *
 * Note: The OldestSupportedClientVersion returned will only be used if a minVersionForCollab was not provided
 * in the ITestContainerConfig object.
 *
 * For example, if we are running a cross-client compat test with the following versions:
 * - runtimeVersion: "2.42.0"
 * - runtimeVersionForLoading: "1.4.0"
 * We will return "1.4.0" since it's the lower of the two versions.
 */
export function getOldestSupportedClient(
	runtimeVersion: string,
	runtimeVersionForLoading: string,
): OldestSupportedClientVersion {
	// Represent the current package and all 3.x-or-later packages by their major/minor feature
	// versions. Active compatibility settings at those major versions require patch zero.
	// Preserve stable 1.x/2.x patches needed when compatibility tests run older runtime packages.
	const normalizedRuntimeVersion = normalizeRuntimeVersion(runtimeVersion);
	const normalizedRuntimeVersionForLoading = normalizeRuntimeVersion(runtimeVersionForLoading);
	assertValidOldestSupportedClient(normalizedRuntimeVersion);
	assertValidOldestSupportedClient(normalizedRuntimeVersionForLoading);
	// Use the lower of the two versions to ensure compatibility between the two runtimes.
	// (Outside of cross-client compat the two versions are the same, so this is a no-op.)
	return semver.compare(normalizedRuntimeVersion, normalizedRuntimeVersionForLoading) <= 0
		? normalizedRuntimeVersion
		: normalizedRuntimeVersionForLoading;
}

function normalizeRuntimeVersion(version: string): string {
	const parsed = semver.parse(version);
	if (parsed === null) {
		return version;
	}
	return version === pkgVersion || parsed.major >= 3
		? `${parsed.major}.${parsed.minor}.0`
		: version;
}

/**
 * Asserts the given version is stable, valid semver and is type OldestSupportedClientVersion.
 *
 * @remarks
 * Compatibility tests can exercise older runtime packages whose accepted floor predates the
 * current `OldestSupportedClientVersion` type, so this intentionally does not apply today's floor.
 */
function assertValidOldestSupportedClient(
	version: string,
): asserts version is OldestSupportedClientVersion {
	if (semver.valid(version) === null || semver.prerelease(version) !== null) {
		throw new Error(`Runtime version must be stable, valid semver: ${version}`);
	}
}

/**
 * @internal
 */
export interface ITestDataObject extends IFluidLoadable {
	_context: IFluidDataStoreContext;
	_runtime: IFluidDataStoreRuntime;
	_root: ISharedDirectory;
}

function createGetDataStoreFactoryFunction(
	api: ReturnType<typeof getDataRuntimeApi>,
): (containerOptions?: ITestContainerConfig) => IFluidDataStoreFactory {
	class TestDataObject extends api.DataObject implements ITestDataObject {
		public get _context(): IFluidDataStoreContext {
			return this.context;
		}
		public get _runtime(): IFluidDataStoreRuntime {
			return this.runtime;
		}
		public get _root(): ISharedDirectory {
			return this.root;
		}
	}

	return function (containerOptions?: ITestContainerConfig): IFluidDataStoreFactory {
		const registry = containerOptions?.registry ?? [];
		const fluidDataObjectType = containerOptions?.fluidDataObjectType;
		switch (fluidDataObjectType) {
			case undefined:
			case DataObjectFactoryType.Primed:
				return new api.DataObjectFactory(
					TestDataObjectType,
					TestDataObject,
					[...registry].map((r) => r[1]),
					{},
				);
			case DataObjectFactoryType.Test:
				return new api.TestFluidObjectFactory(registry);
			default:
				unreachableCase(
					fluidDataObjectType,
					`Unknown data store factory type ${fluidDataObjectType}`,
				);
		}
	};
}

// Only support current version, not baseVersion support
/**
 * @internal
 */
export const getDataStoreFactory = createGetDataStoreFactoryFunction(
	getDataRuntimeApi(pkgVersion),
);

/**
 * @internal
 */
export async function getVersionedTestObjectProviderFromApis(
	apis: Omit<CompatApis, "dds" | "ddsForLoading" | "mode">,
	driverConfig?: {
		type?: TestDriverTypes;
		config?: FluidTestDriverConfig;
	},
): Promise<TestObjectProvider> {
	const type = driverConfig?.type ?? "local";

	if (
		type === "sea-websocket" &&
		[
			apis.loader,
			apis.loaderForLoading,
			apis.containerRuntime,
			apis.containerRuntimeForLoading,
			apis.dataRuntime,
			apis.dataRuntimeForLoading,
		].some((api) => api.version !== pkgVersion)
	) {
		throw new Error(
			"SEA WebSocket tests require current-version APIs; select --compatKind=None --compatVersion=0",
		);
	}

	const driver = await createFluidTestDriver(type, driverConfig?.config, apis.driver);

	const getDataStoreFactoryFn = createGetDataStoreFactoryFunction(apis.dataRuntime);
	// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Returns anonymous class type
	const containerFactoryFn = (containerOptions?: ITestContainerConfig) => {
		const dataStoreFactory = getDataStoreFactoryFn(containerOptions);
		const runtimeCtor =
			containerOptions?.enableAttribution === true
				? mixinAttributor(apis.containerRuntime.ContainerRuntime)
				: apis.containerRuntime.ContainerRuntime;
		const factoryCtor = createTestContainerRuntimeFactory(runtimeCtor);
		return new factoryCtor(
			TestDataObjectType,
			dataStoreFactory,
			containerOptions?.runtimeOptions,
			containerOptions?.oldestSupportedClient ??
				containerOptions?.minVersionForCollab ??
				getOldestSupportedClient(
					apis.containerRuntime.version,
					apis.containerRuntimeForLoading.version,
				),
		);
	};

	return new TestObjectProvider(apis.loader.Loader, driver, containerFactoryFn);
}

/**
 * @internal
 */
export async function getVersionedTestObjectProvider(
	baseVersion: string,
	loaderVersion?: number | string,
	driverConfig?: {
		type?: TestDriverTypes;
		config?: FluidTestDriverConfig;
		version?: number | string;
	},
	runtimeVersion?: number | string,
	dataRuntimeVersion?: number | string,
): Promise<TestObjectProvider> {
	// This path is not cross-client compat, so the same set of APIs is used for both creating and
	// loading containers; the "ForLoading" APIs mirror the ones used for creating.
	const loader = getLoaderApi(getRequestedVersion({ baseVersion, requested: loaderVersion }));
	const containerRuntime = getContainerRuntimeApi(
		getRequestedVersion({ baseVersion, requested: runtimeVersion }),
	);
	const dataRuntime = getDataRuntimeApi(
		getRequestedVersion({ baseVersion, requested: dataRuntimeVersion }),
	);
	const driver = getDriverApi(
		getRequestedVersion({ baseVersion, requested: driverConfig?.version }),
	);
	return getVersionedTestObjectProviderFromApis(
		{
			loader,
			loaderForLoading: loader,
			containerRuntime,
			containerRuntimeForLoading: containerRuntime,
			dataRuntime,
			dataRuntimeForLoading: dataRuntime,
			driver,
			driverForLoading: driver,
		},
		driverConfig,
	);
}

/**
 * @internal
 */
export async function getCompatVersionedTestObjectProviderFromApis(
	apis: CompatApis,
	driverConfig: {
		type: TestDriverTypes;
		config: FluidTestDriverConfig;
	},
): Promise<TestObjectProviderWithVersionedLoad> {
	if (driverConfig.type === "sea-websocket") {
		throw new Error(
			"SEA WebSocket cross-client compatibility is not configured; select --compatKind=None --compatVersion=0",
		);
	}
	const driverForCreating = await createFluidTestDriver(
		driverConfig.type,
		driverConfig.config,
		apis.driver,
	);

	const driverConfigForLoading = driverConfig;
	const driverForLoading = await createFluidTestDriver(
		driverConfigForLoading.type,
		driverConfigForLoading.config,
		apis.driverForLoading,
	);

	const innerRequestHandler = async (
		request: IRequest,
		runtime: IContainerRuntimeBase,
	): Promise<IResponse> =>
		(
			runtime as any as Required<FluidObject<IFluidHandleContext>>
		).IFluidHandleContext.resolveHandle(request);

	const getDataStoreFactoryFn = createGetDataStoreFactoryFunction(apis.dataRuntime);
	const getDataStoreFactoryFnForLoading = createGetDataStoreFactoryFunction(
		apis.dataRuntimeForLoading,
	);

	// We want to ensure that we are testing all latest runtime features, but only if both runtimes
	// (one that creates containers and one that loads them) support them.
	//
	// Theoretically it should be fine to use config for apis.containerRuntimeForLoading.version.
	// If it's higher then apis.containerRuntime, then unknown to lower version of apis.containerRuntime
	// would be ignored.
	//
	// But TestObjectProviderWithVersionedLoad.createLoader() implementation is dumb - it resets this.useCreateApi
	// on first call and thus uses apis.containerRuntimeForLoading for any container created after.
	// Many use non-first container instance to send ops, so that screws things up.
	//
	// As result, we absolutly need to use the min between two versions!
	const versionForCreating = apis.containerRuntime.version;
	const versionForLoading = apis.containerRuntimeForLoading.version;

	const minVersion =
		// First, check if any of the versions is current version of the package.
		// Current versions show up in the form of "2.0.0-dev-rc.3.0.0.251800", and semver.compare()
		// incorrectly compares them with prior minors, like "2.0.0-rc.2.0.1"
		versionForLoading === pkgVersion
			? versionForCreating
			: versionForCreating === pkgVersion
				? versionForLoading
				: semver.compare(versionForCreating, versionForLoading) < 0
					? versionForCreating
					: versionForLoading;

	// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Returns anonymous class type
	const createContainerFactoryFn = (containerOptions?: ITestContainerConfig) => {
		const dataStoreFactory = getDataStoreFactoryFn(containerOptions);
		const factoryCtor = createTestContainerRuntimeFactory(
			apis.containerRuntime.ContainerRuntime,
		);
		return new factoryCtor(
			TestDataObjectType,
			dataStoreFactory,
			containerOptions?.runtimeOptions,
			containerOptions?.oldestSupportedClient ??
				containerOptions?.minVersionForCollab ??
				getOldestSupportedClient(
					apis.containerRuntime.version,
					apis.containerRuntimeForLoading.version,
				),
			[innerRequestHandler],
		);
	};
	// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Returns anonymous class type
	const loadContainerFactoryFn = (containerOptions?: ITestContainerConfig) => {
		if (containerOptions?.forceUseCreateVersion === true) {
			return createContainerFactoryFn(containerOptions);
		}

		const dataStoreFactory = getDataStoreFactoryFnForLoading(containerOptions);
		const factoryCtor = createTestContainerRuntimeFactory(
			apis.containerRuntimeForLoading.ContainerRuntime,
		);
		return new factoryCtor(
			TestDataObjectType,
			dataStoreFactory,
			containerOptions?.runtimeOptions,
			containerOptions?.oldestSupportedClient ??
				containerOptions?.minVersionForCollab ??
				getOldestSupportedClient(
					apis.containerRuntime.version,
					apis.containerRuntimeForLoading.version,
				),
			[innerRequestHandler],
		);
	};

	return new TestObjectProviderWithVersionedLoad(
		apis.loader.Loader,
		apis.loaderForLoading.Loader,
		driverForCreating,
		driverForLoading,
		createContainerFactoryFn,
		loadContainerFactoryFn,
		// telemetry props
		{
			all: {
				testType: "TestObjectProviderWithVersionedLoad",
				testCreateVersion: versionForCreating,
				testLoadVersion: versionForLoading,
				testRuntimeOptionsVersion: minVersion,
			},
		},
	);
}

/**
 * Returns an object with `driverType` and `driverEndpointName` properties for use in telemetry.
 * @remarks Mostly exists to have a single place for this logic.
 *
 * @param driver - The driver type according to the config (environment or however it was provided)
 * @param odspEndpointName - The ODSP endpoint name according to the config (environment or however it was provided)
 * @param r11sEndpointName - The R11S endpoint name according to the config (environment or however it was provided)
 */
export function getDriverInformationWhenNoProviderIsAvailable(
	driver: TestDriverTypes,
	odspEndpointName: OdspEndpoint | undefined,
	r11sEndpointName: RouterliciousEndpoint | undefined,
): {
	driverType: TestDriverTypes;
	driverEndpointName: OdspEndpoint | RouterliciousEndpoint | undefined;
} {
	return {
		driverType: driver,
		driverEndpointName:
			driver === "odsp"
				? odspEndpointName
				: driver === "routerlicious" || driver === "r11s"
					? r11sEndpointName
					: undefined,
	};
}
