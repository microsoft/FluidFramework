/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { AttachState } from "@fluidframework/container-definitions";
import type {
	IContainer,
	IFluidModuleWithDetails,
} from "@fluidframework/container-definitions/internal";
import {
	createDetachedContainer,
	loadExistingContainer,
	type ILoaderProps,
} from "@fluidframework/container-loader/internal";
import type {
	IConfigProviderBase,
	IRequest,
	ITelemetryBaseLogger,
} from "@fluidframework/core-interfaces";
import type { IClient } from "@fluidframework/driver-definitions";
import type { IDocumentServiceFactory } from "@fluidframework/driver-definitions/internal";
import type { ContainerAttachProps, ContainerSchema } from "@fluidframework/fluid-static";
import {
	createDOProviderContainerRuntimeFactory,
	createFluidContainer,
	isInternalFluidContainer,
} from "@fluidframework/fluid-static/internal";
import {
	OdspDocumentServiceFactory,
	OdspDriverUrlResolver,
	createOdspCreateContainerRequestFromOptions,
	createOdspUrl,
	isOdspResolvedUrl,
} from "@fluidframework/odsp-driver/internal";
import type { OdspResourceTokenFetchOptions } from "@fluidframework/odsp-driver-definitions/internal";
import type { OldestSupportedClientVersion } from "@fluidframework/runtime-definitions";
import {
	UsageError,
	wrapConfigProviderWithDefaults,
} from "@fluidframework/telemetry-utils/internal";
import { v4 as uuid } from "uuid";

import type {
	TokenResponse,
	OdspClientProps,
	OdspConnectionConfig,
	OdspContainerAttachProps,
	OdspContainerServices as IOdspContainerServices,
	IOdspFluidContainer,
} from "./interfaces.js";
import { OdspContainerServices } from "./odspContainerServices.js";
import type { IOdspTokenProvider } from "./token.js";

async function getStorageToken(
	options: OdspResourceTokenFetchOptions,
	tokenProvider: IOdspTokenProvider,
): Promise<TokenResponse> {
	const tokenResponse: TokenResponse = await tokenProvider.fetchStorageToken(
		options.siteUrl,
		options.refresh,
	);
	return tokenResponse;
}

async function getWebsocketToken(
	options: OdspResourceTokenFetchOptions,
	tokenProvider: IOdspTokenProvider,
): Promise<TokenResponse> {
	const tokenResponse: TokenResponse = await tokenProvider.fetchWebsocketToken(
		options.siteUrl,
		options.refresh,
	);
	return tokenResponse;
}

/**
 * Default feature gates.
 * These values will only be used if the feature gate is not already set by the supplied config provider.
 */
const odspClientFeatureGates = {
	// None yet
};

/**
 * Wrap the config provider to fall back on the appropriate defaults for ODSP Client.
 * @param baseConfigProvider - The base config provider to wrap
 * @returns A new config provider with the appropriate defaults applied underneath the given provider
 */
function wrapConfigProvider(baseConfigProvider?: IConfigProviderBase): IConfigProviderBase {
	return wrapConfigProviderWithDefaults(baseConfigProvider, odspClientFeatureGates);
}

/**
 * OdspClient provides the ability to have a Fluid object backed by the ODSP service within the context of Microsoft 365 (M365) tenants.
 * @sealed
 * @beta
 */
export class OdspClient {
	private readonly documentServiceFactory: IDocumentServiceFactory;
	private readonly urlResolver: OdspDriverUrlResolver;
	private readonly configProvider: IConfigProviderBase | undefined;
	private readonly connectionConfig: OdspConnectionConfig;
	private readonly logger: ITelemetryBaseLogger | undefined;

	public constructor(properties: OdspClientProps) {
		this.connectionConfig = properties.connection;
		this.logger = properties.logger;
		this.documentServiceFactory = new OdspDocumentServiceFactory(
			async (options) => getStorageToken(options, this.connectionConfig.tokenProvider),
			async (options) => getWebsocketToken(options, this.connectionConfig.tokenProvider),
		);

		this.urlResolver = new OdspDriverUrlResolver();
		this.configProvider = wrapConfigProvider(properties.configProvider);
	}

	/**
	 * Creates a new detached container instance backed by ODSP.
	 * @param containerSchema - Container schema for the new container.
	 * @param oldestSupportedClient - Oldest Fluid Framework client version that must be able to
	 * open and process documents written by this client. Choosing an older version may limit
	 * available features and write formats. Prefer the current Fluid Framework version so the
	 * container opts into the latest defaults.
	 * @returns New detached container instance along with associated services.
	 */
	public async createContainer<T extends ContainerSchema>(
		containerSchema: T,
		oldestSupportedClient: OldestSupportedClientVersion,
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}>;
	/**
	 * Creates a new detached container instance backed by ODSP.
	 * @param containerSchema - Container schema for the new container.
	 * @returns New detached container instance along with associated services.
	 * @deprecated Pass an `OldestSupportedClientVersion` SemVer string (e.g. `"2.0.0"`) as a second argument.
	 * The previous behavior was equivalent to passing `"2.0.0"`.
	 */
	public async createContainer<T extends ContainerSchema>(
		containerSchema: T,
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}>;
	public async createContainer<T extends ContainerSchema>(
		containerSchema: T,
		oldestSupportedClient: OldestSupportedClientVersion = "2.0.0",
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}> {
		const loaderProps = this.getLoaderProps(containerSchema, oldestSupportedClient);

		const container = await createDetachedContainer({
			...loaderProps,
			codeDetails: {
				package: "no-dynamic-package",
				config: {},
			},
		});

		const fluidContainer = await this.createFluidContainer<T>(
			container,
			this.connectionConfig,
		);

		const services = await this.getContainerServices(container);

		return { container: fluidContainer, services };
	}

	/**
	 * Accesses an existing container by its unique ID in ODSP.
	 * @param id - Unique ID of the container in ODSP.
	 * @param containerSchema - Container schema used to access data objects in the container.
	 * @param oldestSupportedClient - Oldest Fluid Framework client version that must be able to
	 * open and process documents written by this client. Choosing an older version may limit
	 * available features and write formats. Prefer the current Fluid Framework version so the
	 * container opts into the latest defaults.
	 * @returns Existing container instance along with associated services.
	 */
	public async getContainer<T extends ContainerSchema>(
		id: string,
		containerSchema: T,
		oldestSupportedClient: OldestSupportedClientVersion,
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}>;
	/**
	 * Accesses an existing container by its unique ID in ODSP.
	 * @param id - Unique ID of the container in ODSP.
	 * @param containerSchema - Container schema used to access data objects in the container.
	 * @returns Existing container instance along with associated services.
	 * @deprecated Pass an `OldestSupportedClientVersion` SemVer string (e.g. `"2.0.0"`) as a third argument.
	 * The previous behavior was equivalent to passing `"2.0.0"`.
	 */
	public async getContainer<T extends ContainerSchema>(
		id: string,
		containerSchema: T,
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}>;
	public async getContainer<T extends ContainerSchema>(
		id: string,
		containerSchema: T,
		oldestSupportedClient: OldestSupportedClientVersion = "2.0.0",
	): Promise<{
		container: IOdspFluidContainer<T>;
		services: IOdspContainerServices;
	}> {
		const loaderProps = this.getLoaderProps(containerSchema, oldestSupportedClient);
		const url = createOdspUrl({
			siteUrl: this.connectionConfig.siteUrl,
			driveId: this.connectionConfig.driveId,
			itemId: id,
			dataStorePath: "",
		});
		const container = await loadExistingContainer({ ...loaderProps, request: { url } });

		const fluidContainer = await createFluidContainer<T>({
			container,
		});
		if (!isInternalFluidContainer(fluidContainer)) {
			throw new Error("Fluid container is not internal");
		}
		const services = await this.getContainerServices(container);
		return { container: fluidContainer, services };
	}

	private getLoaderProps(
		schema: ContainerSchema,
		oldestSupportedClient: OldestSupportedClientVersion,
	): ILoaderProps {
		const runtimeFactory = createDOProviderContainerRuntimeFactory({
			schema,
			oldestSupportedClient,
		});
		const load = async (): Promise<IFluidModuleWithDetails> => {
			return {
				module: { fluidExport: runtimeFactory },
				details: { package: "no-dynamic-package", config: {} },
			};
		};

		const codeLoader = { load };
		const client: IClient = {
			details: {
				capabilities: { interactive: true },
			},
			permission: [],
			scopes: [],
			user: { id: "" },
			mode: "write",
		};

		return {
			urlResolver: this.urlResolver,
			documentServiceFactory: this.documentServiceFactory,
			codeLoader,
			logger: this.logger,
			options: { client },
			configProvider: this.configProvider,
		};
	}

	private async createFluidContainer<T extends ContainerSchema>(
		container: IContainer,
		connection: OdspConnectionConfig,
	): Promise<IOdspFluidContainer<T>> {
		/**
		 * See {@link FluidContainer.attach}
		 */
		const attach = async (
			odspProps?: ContainerAttachProps<OdspContainerAttachProps>,
		): Promise<string> => {
			const filePath = odspProps?.filePath;
			const specialFolder = odspProps?.specialFolder;
			if (filePath !== undefined && specialFolder !== undefined) {
				throw new UsageError("Only one of filePath or specialFolder can be provided");
			}
			const createNewRequest: IRequest = createOdspCreateContainerRequestFromOptions({
				siteUrl: connection.siteUrl,
				driveId: connection.driveId,
				fileName: odspProps?.fileName ?? uuid(),
				...(specialFolder === undefined
					? { filePath: filePath ?? "" }
					: { specialFolder }),
			});
			if (container.attachState !== AttachState.Detached) {
				throw new Error("Cannot attach container. Container is not in detached state");
			}
			await container.attach(createNewRequest);

			const resolvedUrl = container.resolvedUrl;

			if (resolvedUrl === undefined || !isOdspResolvedUrl(resolvedUrl)) {
				throw new Error("Resolved Url not available on attached container");
			}

			/**
			 * A unique identifier for the file within the provided SharePoint Embedded container ID. When you attach a container,
			 * a new `itemId` is created in the user's drive, which developers can use for various operations
			 * like updating, renaming, moving the Fluid file, changing permissions, and more. `itemId` is used to load the container.
			 */
			return resolvedUrl.itemId;
		};
		const fluidContainer = await createFluidContainer<T>({ container });
		if (!isInternalFluidContainer(fluidContainer)) {
			throw new Error("Fluid container is not internal");
		}
		fluidContainer.attach = attach;
		return fluidContainer;
	}

	private async getContainerServices(container: IContainer): Promise<IOdspContainerServices> {
		return new OdspContainerServices(container);
	}
}
