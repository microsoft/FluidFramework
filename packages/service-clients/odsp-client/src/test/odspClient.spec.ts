/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { AttachState } from "@fluidframework/container-definitions";
import type { IConfigProviderBase } from "@fluidframework/core-interfaces";
import type { ContainerSchema } from "@fluidframework/fluid-static";
import { isInternalFluidContainer } from "@fluidframework/fluid-static/internal";
import { SharedMap } from "@fluidframework/map/internal";

import type { OdspConnectionConfig, OdspContainerAttachProps } from "../interfaces.js";
import { OdspClient } from "../odspClient.js";

import { OdspTestTokenProvider } from "./odspTestTokenProvider.js";

/**
 * Interface representing the credentials required for testing odsp-client.
 */
export interface OdspTestCredentials {
	clientId: string;
	username: string;
	password: string;
}

/**
 * Default test credentials for odsp-client.
 */
const clientCreds: OdspTestCredentials = {
	clientId: "<client_id>",
	username: "<email_id>",
	password: "<password>",
};

/**
 * Creates an instance of the odsp-client with the specified test credentials.
 *
 * @returns OdspClient - An instance of the odsp-client.
 */
function createOdspClient(props: { configProvider?: IConfigProviderBase } = {}): OdspClient {
	// Configuration for connecting to the ODSP service.
	const connectionProperties: OdspConnectionConfig = {
		tokenProvider: new OdspTestTokenProvider(clientCreds), // Token provider using the provided test credentials.
		siteUrl: "<site_url>",
		driveId: "<sharepoint_embedded_container_id>",
		filePath: "<file_path>",
	};

	return new OdspClient({
		connection: connectionProperties,
		configProvider: props.configProvider,
	});
}

describe("OdspClient", () => {
	// const connectTimeoutMs = 5000;
	let client: OdspClient;
	let schema: ContainerSchema;

	beforeEach(() => {
		client = createOdspClient();
		schema = {
			initialObjects: {
				map: SharedMap,
			},
		};
	});

	/**
	 * Scenario: test when ODSP Client is instantiated correctly, it can create
	 * a container successfully.
	 *
	 * Expected behavior: an error should not be thrown nor should a rejected promise
	 * be returned.
	 */
	it("can create new ODSP container successfully", async () => {
		const resourcesP = client.createContainer(schema, "2.0.0");

		await assert.doesNotReject(resourcesP, () => true, "container cannot be created in ODSP");
	});

	/**
	 * Scenario: test when an ODSP Client container is created,
	 * it is initially detached.
	 *
	 * Expected behavior: an error should not be thrown nor should a rejected promise
	 * be returned.
	 */
	it("created container is detached", async () => {
		const { container } = await client.createContainer(schema, "2.0.0");
		assert.strictEqual(
			container.attachState,
			AttachState.Detached,
			"Container should be detached",
		);
	});

	const attachCases: {
		description: string;
		props?: OdspContainerAttachProps;
		folderParam: "path" | "specialFolder";
		folderValue: string;
	}[] = [
		{
			description: "the drive root by default",
			folderParam: "path",
			folderValue: "",
		},
		{
			description: "a drive-relative folder",
			props: { filePath: "folder name", fileName: "test.fluid" },
			folderParam: "path",
			folderValue: "folder name",
		},
		{
			description: "a special folder without a file path",
			props: { specialFolder: "approot", fileName: "test.fluid" },
			folderParam: "specialFolder",
			folderValue: "approot",
		},
	];
	for (const { description, props, folderParam, folderValue } of attachCases) {
		it(`attaches to ${description}`, async () => {
			const { container } = await client.createContainer(schema, "2.0.0");
			assert(isInternalFluidContainer(container));
			const intercepted = new Error("Attach request intercepted");
			container.container.attach = async (request) => {
				const query = new URLSearchParams(request.url.split("?")[1]);
				assert.strictEqual(query.get(folderParam), folderValue);
				assert.strictEqual(
					query.has(folderParam === "path" ? "specialFolder" : "path"),
					false,
				);
				throw intercepted;
			};
			try {
				await assert.rejects(container.attach(props), (error) => error === intercepted);
			} finally {
				container.dispose();
			}
		});
	}

	for (const props of [
		{ specialFolder: "", fileName: "test.fluid" },
		{ specialFolder: "approot", filePath: "", fileName: "test.fluid" },
	]) {
		it(`rejects invalid special-folder attach props: ${JSON.stringify(props)}`, async () => {
			const { container } = await client.createContainer(schema, "2.0.0");
			try {
				await assert.rejects(container.attach(props), { errorType: "usageError" });
				assert.strictEqual(container.attachState, AttachState.Detached);
			} finally {
				container.dispose();
			}
		});
	}

	it("GC is disabled by default", async () => {
		const { container: container_defaultConfig } = await client.createContainer(
			schema,
			"2.0.0",
		);
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
		const { sweepEnabled, throwOnTombstoneLoad } =
			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
			(container_defaultConfig as any).container._runtime.garbageCollector.configs;

		const expectedConfigs = {
			sweepEnabled: false,
			throwOnTombstoneLoad: false,
		};
		assert.deepStrictEqual(
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
			{ sweepEnabled, throwOnTombstoneLoad },
			expectedConfigs,
			"Expected GC to be disabled by the defaults for oldestSupportedClient",
		);
	});
});
