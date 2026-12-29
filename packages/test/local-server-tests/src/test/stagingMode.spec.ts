/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { generatePairwiseOptions } from "@fluid-private/test-pairwise-generator";
import { DataObject, DataObjectFactory } from "@fluidframework/aqueduct/internal";
import type {
	IContainer,
	IRuntimeFactory,
} from "@fluidframework/container-definitions/internal";
import {
	ConnectionState,
	createDetachedContainer,
	loadExistingContainer,
} from "@fluidframework/container-loader/internal";
import {
	IContainerRuntimeOptions,
	loadContainerRuntime,
} from "@fluidframework/container-runtime/internal";
import type {
	ConfigTypes,
	FluidObject,
	IConfigProviderBase,
	IErrorBase,
} from "@fluidframework/core-interfaces/internal";
import {
	MessageType,
	type IClientJoin,
	type ISequencedDocumentMessage,
	type ISequencedDocumentSystemMessage,
} from "@fluidframework/driver-definitions/internal";
import type { SessionSpaceCompressedId } from "@fluidframework/id-compressor/internal";
import { SharedMap } from "@fluidframework/map/internal";
import type {
	IContainerRuntimeBase,
	IContainerRuntimeBaseInternal,
	StageControlsInternal,
} from "@fluidframework/runtime-definitions/internal";
import {
	encodeHandleForSerialization,
	isFluidHandle,
	toFluidHandleInternal,
} from "@fluidframework/runtime-utils/internal";
import {
	LocalDeltaConnectionServer,
	type ILocalDeltaConnectionServer,
} from "@fluidframework/server-local-server";
import type { SharedObject } from "@fluidframework/shared-object-base/internal";
import { LoggingError, wrapError } from "@fluidframework/telemetry-utils/internal";
import sinon from "sinon";

import {
	defaultTestOldestSupportedClient,
	toIDeltaManagerFull,
	waitForContainerConnection,
} from "@fluidframework/test-utils/internal";

import { createLoader } from "./utils.js";

const containers = new Set<IContainer>();
const servers = new Set<ILocalDeltaConnectionServer>();

/**
 * A DataObject implementation that is used to test Staging Mode.
 * Supports entering staging mode, adding new DDSes, and concisely enumerating the data store's data.
 */
class DataObjectWithStagingMode extends DataObject {
	private static instanceCount: number = 0;
	private readonly instanceNumber =
		this.context.containerRuntime.clientDetails.capabilities.interactive === false
			? -1
			: DataObjectWithStagingMode.instanceCount++;

	private readonly containerRuntimeExp = this.context
		.containerRuntime as IContainerRuntimeBaseInternal;
	get DataObjectWithStagingMode(): this {
		return this;
	}
	get containerRuntime(): IContainerRuntimeBase {
		return this.context.containerRuntime;
	}

	private generateCompressedId(): SessionSpaceCompressedId {
		const idCompressor = this.runtime.idCompressor;
		assert(idCompressor !== undefined, "IdCompressor must be enabled for these tests.");
		return idCompressor.generateCompressedId();
	}

	/** Add to the root map including prefix in the key name, and a compressed ID in the value (for ID Compressor test coverage) */
	public makeEdit(prefix: string): void {
		const compressedId = this.generateCompressedId();
		this.root.set(`${prefix}-${this.instanceNumber}`, {
			n: this.root.size,
			someId: compressedId,
		});
	}

	public addDDS(prefix: string): void {
		const newMap = SharedMap.create(this.runtime);
		this.root.set(`${prefix}-${this.instanceNumber}`, newMap.handle);
	}

	/**
	 * Enumerate the data store's data, encoding handles to get a synchronously-available representation.
	 */
	public enumerateDataSynchronous(): Record<string, unknown> {
		return [...this.root.keys()].reduce<Record<string, unknown>>((pv, cv) => {
			const value = (pv[cv] = this.root.get(cv));
			if (isFluidHandle(value)) {
				pv[cv] = encodeHandleForSerialization(toFluidHandleInternal(value));
			}
			return pv;
		}, {});
	}

	/**
	 * Enumerate the data store's data, traversing handles to other DDSes and including their data as nested keys.
	 */
	public async enumerateDataWithHandlesResolved(): Promise<Record<string, unknown>> {
		const state: Record<string, unknown> = {};
		const loadStateInt = async (map): Promise<void> => {
			for (const key of map.keys()) {
				const value = (state[key] = map.get(key));
				if (isFluidHandle(value)) {
					state[key] = await loadStateInt(await value.get());
				}
			}
		};
		await loadStateInt(this.root);
		return state;
	}

	public enterStagingMode(): StageControlsInternal {
		assert(
			this.containerRuntimeExp.enterStagingMode !== undefined,
			"enterStagingMode must be defined",
		);
		return this.containerRuntimeExp.enterStagingMode();
	}
}

const dataObjectFactory = new DataObjectFactory({
	type: "TheDataObject",
	ctor: DataObjectWithStagingMode,
});

// a simple container runtime factory with a single datastore aliased as default.
// the default datastore is also returned as the entrypoint
const runtimeFactory: IRuntimeFactory = {
	get IRuntimeFactory() {
		return this;
	},
	instantiateRuntime: async (context, existing) => {
		const runtimeOptions: IContainerRuntimeOptions = {
			enableRuntimeIdCompressor: "on",
		};
		return loadContainerRuntime({
			context,
			existing,
			oldestSupportedClient: defaultTestOldestSupportedClient,
			registryEntries: [[dataObjectFactory.type, Promise.resolve(dataObjectFactory)]],
			runtimeOptions,
			provideEntryPoint: async (rt) => {
				const maybeRoot = await rt.getAliasedDataStoreEntryPoint("default");
				if (maybeRoot === undefined) {
					const ds = await rt.createDataStore(dataObjectFactory.type);
					await ds.trySetAlias("default");
				}
				const root = await rt.getAliasedDataStoreEntryPoint("default");
				assert(root !== undefined, "default must exist");
				return root.get();
			},
		});
	},
};

async function getDataObject(container: IContainer): Promise<DataObjectWithStagingMode> {
	const entrypoint: FluidObject<DataObjectWithStagingMode> = await container.getEntryPoint();
	const dataObject = entrypoint.DataObjectWithStagingMode;
	assert(dataObject !== undefined, "dataObject must be defined");
	return dataObject;
}

interface Client {
	container: IContainer;
	dataObject: DataObjectWithStagingMode;
}

/** Returns the max sequence number from the clients once each has had its local state saved */
const waitForSave = async (clients: Client[] | Record<string, Client>): Promise<number> =>
	Promise.all(
		Object.entries(clients).map(
			async ([key, { container }]) =>
				new Promise<number>((resolve, reject) => {
					if (container.closed || container.disposed) {
						reject(
							new Error(
								`Container ${key} already closed or disposed when waitForSave was called`,
							),
						);
						return;
					}

					if (!container.isDirty) {
						resolve(container.deltaManager.lastSequenceNumber);
						return;
					}

					const rejectHandler = (error?: IErrorBase | undefined): void => {
						reject(
							wrapError(
								error,
								(message) =>
									new LoggingError(`Container "${key}" closed or disposed: ${message}`),
							),
						);
						off();
					};

					const resolveHandler = (): void => {
						resolve(container.deltaManager.lastSequenceNumber);
						off();
					};
					const off = (): void => {
						container.off("closed", rejectHandler);
						container.off("disposed", rejectHandler);
						container.off("saved", resolveHandler);
					};
					container.on("saved", resolveHandler);
					container.on("closed", rejectHandler);
					container.on("disposed", rejectHandler);
				}),
		),
	).then((sequenceNumbers) => Math.max(...sequenceNumbers));

/** Wait for all clients to process the given sequenceNumber */
const catchUp = async (
	clients: Client[] | Record<string, Client>,
	sequenceNumber: number,
): Promise<void[]> => {
	return Promise.all(
		Object.entries(clients).map(
			async ([key, { container }]) =>
				new Promise<void>((resolve, reject) => {
					if (container.closed || container.disposed) {
						reject(
							new Error(
								`Container ${key} already closed or disposed when waitForCaughtUp was called`,
							),
						);
						return;
					}

					if (container.deltaManager.lastSequenceNumber >= sequenceNumber) {
						resolve();
						return;
					}

					const rejectHandler = (error?: IErrorBase | undefined): void => {
						reject(
							wrapError(
								error,
								(message) =>
									new LoggingError(`Container "${key}" closed or disposed: ${message}`),
							),
						);
						off();
					};
					const opHandler = (message): void => {
						if (message.sequenceNumber >= sequenceNumber) {
							resolve();
							off();
						}
					};
					const off = (): void => {
						container.off("op", opHandler);
						container.off("closed", rejectHandler);
						container.off("disposed", rejectHandler);
					};
					container.on("op", opHandler);
					container.on("closed", rejectHandler);
					container.on("disposed", rejectHandler);
				}),
		),
	);
};

const createClients = async (
	deltaConnectionServer: ILocalDeltaConnectionServer,
): Promise<{
	original: {
		container: IContainer;
		dataObject: DataObjectWithStagingMode;
	};
	loaded: {
		dataObject: DataObjectWithStagingMode;
		container: IContainer;
	};
}> => {
	servers.add(deltaConnectionServer);
	const {
		loaderProps: baseLoaderProps,
		codeDetails,
		urlResolver,
	} = createLoader({
		deltaConnectionServer,
		runtimeFactory,
	});

	const configProvider = (settings: Record<string, ConfigTypes>): IConfigProviderBase => ({
		getRawConfig: (name: string): ConfigTypes =>
			settings[name] ?? baseLoaderProps.configProvider?.getRawConfig(name),
	});

	const loaderProps = {
		...baseLoaderProps,
		configProvider: configProvider({
			"Fluid.SharedObject.AllowStagingModeWithoutSquashing": true,
		}),
	};

	const createContainer = await createDetachedContainer({
		...loaderProps,
		codeDetails,
	});
	containers.add(createContainer);

	const original = {
		container: createContainer,
		dataObject: await getDataObject(createContainer),
	};
	original.dataObject.makeEdit("detached");

	await createContainer.attach(urlResolver.createCreateNewRequest("test"));
	original.dataObject.makeEdit("attached");

	const url = await createContainer.getAbsoluteUrl("");
	assert(url !== undefined, "must have url");

	const loadLoader = createLoader({
		deltaConnectionServer,
		runtimeFactory,
	});

	const loadedContainer = await loadExistingContainer({
		...loadLoader.loaderProps,
		request: { url },
	});
	containers.add(loadedContainer);
	const loaded = {
		dataObject: await getDataObject(loadedContainer),
		container: loadedContainer,
	};
	loaded.dataObject.makeEdit("loaded");

	const clients = { original, loaded };

	await waitForSave(clients);

	assert.deepStrictEqual(
		original.dataObject.enumerateDataSynchronous(),
		loaded.dataObject.enumerateDataSynchronous(),
		"initial states should match after save",
	);

	return clients;
};

/**
 * Verify clients are consistent via their data representation from `enumerateDataWithHandlesResolved`, which
 * loads DDSes created by `addDDS`.
 */
async function assertDeepConsistent(
	clients: Awaited<ReturnType<typeof createClients>>,
	message: string,
): Promise<void> {
	const { original, loaded } = clients;
	assert.deepStrictEqual(
		await original.dataObject.enumerateDataWithHandlesResolved(),
		await loaded.dataObject.enumerateDataWithHandlesResolved(),
		message,
	);
}

/**
 * Verify clients are consistent via their data representation from `enumerateDataSynchronous`.
 */
function assertConsistent(
	clients: Awaited<ReturnType<typeof createClients>>,
	message: string,
): void {
	const { original, loaded } = clients;
	assert.deepStrictEqual(
		original.dataObject.enumerateDataSynchronous(),
		loaded.dataObject.enumerateDataSynchronous(),
		message,
	);
}

/**
 * Verify clients are not consistent via their data representation from `enumerateDataSynchronous`.
 */
function assertNotConsistent(
	clients: Awaited<ReturnType<typeof createClients>>,
	message: string,
): void {
	const { original, loaded } = clients;
	assert.notDeepStrictEqual(
		original.dataObject.enumerateDataSynchronous(),
		loaded.dataObject.enumerateDataSynchronous(),
		message,
	);
}

/**
 * Whether the given client has received an edit from some client (including itself) with the given prefix.
 */
function hasEdit(client: Client, prefix: string): boolean {
	return Object.keys(client.dataObject.enumerateDataSynchronous()).some((k) =>
		k.startsWith(prefix),
	);
}

async function ensureDisconnected(client: Client): Promise<void> {
	return new Promise<void>((resolve) => {
		if (client.container.connectionState === ConnectionState.Disconnected) {
			resolve();
		} else {
			client.container.once("disconnected", () => resolve());
			client.container.disconnect();
		}
	});
}

async function ensureConnected(client: Client): Promise<void> {
	return new Promise<void>((resolve) => {
		if (client.container.connectionState === ConnectionState.Connected) {
			resolve();
		} else {
			client.container.once("connected", () => resolve());
			client.container.connect();
		}
	});
}

/**
 * Waits for an inbound op matching the predicate to be queued by the client, and verifies that it is held unprocessed
 * because the inbound queue is paused.
 * @returns The sequence number of the held op.
 */
async function waitForHeldInboundOp(
	client: Client,
	predicate: (op: ISequencedDocumentMessage) => boolean,
): Promise<number> {
	const { deltaManager } = client.container;
	const { inbound } = toIDeltaManagerFull(deltaManager);
	const op =
		inbound.toArray().find(predicate) ??
		(await new Promise<ISequencedDocumentMessage>((resolve) => {
			const onPush = (pushed: ISequencedDocumentMessage): void => {
				if (predicate(pushed)) {
					inbound.off("push", onPush);
					resolve(pushed);
				}
			};
			inbound.on("push", onPush);
		}));

	// Queued ops are processed asynchronously, so yield before checking that the op is still held.
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	assert.equal(inbound.paused, true, "Inbound queue should still be paused");
	assert(
		deltaManager.lastSequenceNumber < op.sequenceNumber,
		"Inbound op should not be processed while paused",
	);
	return op.sequenceNumber;
}

function isJoinOpForClient(op: ISequencedDocumentMessage, clientId: string): boolean {
	if (op.type !== MessageType.ClientJoin) {
		return false;
	}
	const join = JSON.parse((op as ISequencedDocumentSystemMessage).data) as IClientJoin;
	return join.clientId === clientId;
}

describe("Staging Mode", () => {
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

	it("entering staging mode does not change the data model", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);
		clients.original.dataObject.enterStagingMode();
		assertConsistent(clients, "states should match after branch");
	});

	it("blocks outbound changes", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);
		clients.original.dataObject.enterStagingMode();
		clients.original.dataObject.makeEdit("branch-only");

		assertNotConsistent(clients, "should not match before save");

		const seq = await waitForSave([clients.loaded]);
		await catchUp(clients, seq);

		assertNotConsistent(clients, "should not match after save");
		assert.equal(
			hasEdit(clients.original, "branch-only"),
			true,
			"Staging mode client should have its own change",
		);
		assert.equal(
			hasEdit(clients.loaded, "branch-only"),
			false,
			"Loaded client should not have the change",
		);
	});

	it("allows inbound changes to flow", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);
		clients.original.dataObject.enterStagingMode();
		clients.original.dataObject.makeEdit("branch-only");
		clients.loaded.dataObject.makeEdit("after-branch");

		const seq = await waitForSave([clients.loaded]);
		await catchUp(clients, seq);

		assert.equal(
			hasEdit(clients.original, "after-branch"),
			true,
			"Staging mode client should have received remote change",
		);
	});

	for (const exitMethod of ["commitChanges", "discardChanges"] as const) {
		it(`${exitMethod} resumes inbound operations paused through stage controls`, async () => {
			const deltaConnectionServer = LocalDeltaConnectionServer.create();
			const clients = await createClients(deltaConnectionServer);
			const controls = clients.original.dataObject.enterStagingMode();
			await controls.pauseInbound();
			clients.original.dataObject.makeEdit("staged");

			clients.loaded.dataObject.makeEdit("while-paused");
			const remoteSequenceNumber = await waitForSave([clients.loaded]);
			await waitForHeldInboundOp(
				clients.original,
				(op) => op.sequenceNumber >= remoteSequenceNumber,
			);
			assert.equal(
				hasEdit(clients.original, "while-paused"),
				false,
				"Queued remote changes should not be processed while paused",
			);

			controls[exitMethod]();
			const savedSequenceNumber = await waitForSave(clients);
			await catchUp(clients, Math.max(remoteSequenceNumber, savedSequenceNumber));

			assertConsistent(clients, "Clients should converge after staging mode exits");
			assert.equal(
				hasEdit(clients.original, "staged"),
				exitMethod === "commitChanges",
				"Staged changes should only be retained when committed",
			);
		});

		it(`${exitMethod} completes a reconnect waiting on paused inbound operations`, async () => {
			const deltaConnectionServer = LocalDeltaConnectionServer.create();
			const clients = await createClients(deltaConnectionServer);
			const controls = clients.original.dataObject.enterStagingMode();
			await controls.pauseInbound();
			clients.original.dataObject.makeEdit("staged");

			await ensureDisconnected(clients.original);
			const { container } = clients.original;
			const reconnectingClientId = new Promise<string>((resolve) => {
				container.deltaManager.once("connect", (details) => resolve(details.clientId));
			});
			container.connect();
			const clientId = await reconnectingClientId;

			// Staged changes make the container dirty, so it reconnects in write mode and must process its own join op.
			await waitForHeldInboundOp(clients.original, (op) => isJoinOpForClient(op, clientId));
			assert.equal(
				container.connectionState,
				ConnectionState.CatchingUp,
				"Reconnecting should not complete while inbound operations are paused",
			);

			controls[exitMethod]();
			await waitForContainerConnection(container);
			const savedSequenceNumber = await waitForSave(clients);
			await catchUp(clients, savedSequenceNumber);

			assertConsistent(clients, "Clients should converge after reconnecting");
			assert.equal(
				hasEdit(clients.loaded, "staged"),
				exitMethod === "commitChanges",
				"Staged changes should only be sent when committed",
			);
		});
	}

	it("commitChanges sends changes applied to other clients", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);

		const stagingControls = clients.original.dataObject.enterStagingMode();
		clients.original.dataObject.makeEdit("branch-only");
		clients.loaded.dataObject.makeEdit("after-branch");

		const seq = await waitForSave([clients.loaded]);
		await catchUp(clients, seq);

		// Make another change before exiting staging mode
		clients.original.dataObject.makeEdit("branch-second-batch");

		stagingControls.commitChanges();

		await waitForSave(clients);

		assertConsistent(clients, "states should match after save");
		assert.equal(
			hasEdit(clients.original, "branch-only") &&
				hasEdit(clients.original, "branch-second-batch"),
			true,
			"Edit submitted while in staging mode should be committed.",
		);
	});

	it("discardChanges rolls back all changes applied in staging mode", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);

		const stagingControls = clients.original.dataObject.enterStagingMode();
		clients.original.dataObject.makeEdit("branch-only");
		clients.loaded.dataObject.makeEdit("after-branch");

		const seq = await waitForSave([clients.loaded]);
		await catchUp(clients, seq);

		// Make another change before exiting staging mode
		clients.original.dataObject.makeEdit("branch-second-batch");

		stagingControls.discardChanges();

		await waitForSave(clients);

		assertConsistent(clients, "states should match after save");
		assert.equal(
			hasEdit(clients.original, "branch-"), // branch-only or branch-second-batch
			false,
			"Edit submitted while in staging mode should be rolled back.",
		);
	});

	// Analogous to the basic behavioral tests for staging mode above, but is worth testing separately as it involves
	// an attach op for the created DDS.
	it("enter staging mode, create dds, and merge", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);

		const branchData = clients.original.dataObject.enterStagingMode();
		assertConsistent(clients, "states should match after branch");

		clients.original.dataObject.addDDS("branch-only");
		clients.loaded.dataObject.makeEdit("after-branch");

		assertNotConsistent(clients, "should not match before save");

		const seq = await waitForSave([clients.loaded]);
		await catchUp(clients, seq);

		assertNotConsistent(clients, "should not match after save");

		const branchState = clients.original.dataObject.enumerateDataSynchronous();
		assert.notEqual(
			Object.keys(branchState).find((k) => k.startsWith("after-branch")),
			undefined,
			"Expected mainline change to reach branch",
		);

		branchData.commitChanges();

		await waitForSave(clients);

		await assertDeepConsistent(clients, "states should match after save");
	});

	for (const commit of [false, true]) {
		it(`${commit ? "commitChanges" : "discardChanges"} allows subsequent outbound changes to flow`, async () => {
			const deltaConnectionServer = LocalDeltaConnectionServer.create();
			const clients = await createClients(deltaConnectionServer);
			const stagingControls = clients.original.dataObject.enterStagingMode();
			clients.original.dataObject.makeEdit("branch-only");
			if (commit) {
				stagingControls.commitChanges();
			} else {
				stagingControls.discardChanges();
			}

			await waitForSave(clients);
			assertConsistent(clients, "states should match after save");

			clients.original.dataObject.makeEdit("after staging mode");
			await waitForSave(clients);
			assertConsistent(clients, "states should match after second save");
			assert.equal(
				hasEdit(clients.loaded, "after staging mode"),
				true,
				"Edit made after staging mode ends should be sent",
			);
		});
	}

	it("can be exited while disconnected and functionality is preserved", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);
		const stagingControls = clients.original.dataObject.enterStagingMode();
		clients.original.dataObject.makeEdit("branch-only");
		clients.loaded.dataObject.makeEdit("after-branch");

		await waitForSave([clients.loaded]);
		// Wait for the mainline changes to propagate
		await new Promise<void>((resolve) => setTimeout(resolve, 100));

		await ensureDisconnected(clients.original);
		stagingControls.commitChanges();
		await ensureConnected(clients.original);

		await waitForSave(clients);

		assertConsistent(clients, "states should match after save");
		assert.equal(
			hasEdit(clients.original, "branch-only"),
			true,
			"Edit submitted while in staging mode should be committed.",
		);
	});

	for (const { disconnectBeforeCommit, squash } of generatePairwiseOptions({
		disconnectBeforeCommit: [false, true],
		squash: [undefined, false, true],
	})) {
		it(`respects squash=${squash} when exiting staging mode ${disconnectBeforeCommit ? "while disconnected" : ""}`, async () => {
			const deltaConnectionServer = LocalDeltaConnectionServer.create();
			const clients = await createClients(deltaConnectionServer);

			// Use Sinon to spy on the methods
			// eslint-disable-next-line @typescript-eslint/dot-notation
			const rootMap = clients.original.dataObject["root"] as unknown as SharedObject;
			const reSubmitSquashedSpy = sinon.spy(rootMap, "reSubmitSquashed" as keyof SharedObject);
			const reSubmitCoreSpy = sinon.spy(rootMap, "reSubmitCore" as keyof SharedObject);

			const stagingControls = clients.original.dataObject.enterStagingMode();
			clients.original.dataObject.makeEdit("branch-only");

			if (disconnectBeforeCommit) {
				await ensureDisconnected(clients.original);
			}
			stagingControls.commitChanges({ squash });
			if (disconnectBeforeCommit) {
				await ensureConnected(clients.original);
			}

			await waitForSave(clients);

			assertConsistent(clients, "States should match after save");
			assert.equal(
				reSubmitSquashedSpy.callCount,
				squash === true ? 1 : 0,
				"Squashed resubmit should be called iff squash = true.",
			);
			if (squash === true) {
				assert(
					JSON.stringify(reSubmitSquashedSpy.args[0][0]).includes("branch-only"),
					"Squashed op should contain the edit prefix.",
				);
			} else {
				assert.equal(
					reSubmitCoreSpy.callCount,
					// 2 resubmits when disconnected happens because there is one resubmit upon exiting staging mode (to clear staging flags),
					// then another when we eventually reconnect.
					disconnectBeforeCommit ? 2 : 1,
					"Normal resubmit should be called when squash = false.",
				);
				assert(
					JSON.stringify(reSubmitCoreSpy.args[0][0]).includes("branch-only"),
					"Normal resubmit op should contain the edit prefix.",
				);
			}

			// Restore the spied methods
			reSubmitSquashedSpy.restore();
			reSubmitCoreSpy.restore();
		});
	}

	it("Aliasing a datastore not supported in staging mode", async () => {
		const deltaConnectionServer = LocalDeltaConnectionServer.create();
		const clients = await createClients(deltaConnectionServer);

		clients.original.dataObject.enterStagingMode();

		// Create and alias a new datastore in staging mode
		const newDataStore = await clients.original.dataObject.containerRuntime.createDataStore(
			dataObjectFactory.type,
		);

		await assert.rejects(
			async () => newDataStore.trySetAlias("staged-alias"),
			/Cannot set aliases while in staging mode/,
			"Should not be able to set an alias in staging mode",
		);
	});
});
