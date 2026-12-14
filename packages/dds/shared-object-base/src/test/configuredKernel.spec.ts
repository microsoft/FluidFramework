/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";

import { spy, stub, type SinonSpy } from "sinon";

import { stringToBuffer } from "@fluid-internal/client-utils";
import { AttachState } from "@fluidframework/container-definitions";
import type { ITelemetryBaseLogger } from "@fluidframework/core-interfaces";
import { FluidDataStoreRuntime } from "@fluidframework/datastore/internal";
import type {
	IChannel,
	IChannelAttributes,
	IChannelServices,
} from "@fluidframework/datastore-definitions/internal";
import { MessageType } from "@fluidframework/driver-definitions/internal";
import type {
	IRuntimeMessageCollection,
	IRuntimeStorageService,
	ISummarizerNodeWithGC,
} from "@fluidframework/runtime-definitions/internal";
import { SummaryType } from "@fluidframework/driver-definitions";
import { isFluidHandle } from "@fluidframework/runtime-utils/internal";
import { DataProcessingError, MockLogger } from "@fluidframework/telemetry-utils/internal";
import {
	MockDeltaConnection,
	MockFluidDataStoreRuntime,
	MockFluidDataStoreContext,
	MockHandle,
	MockStorage,
	validateAssertionError,
} from "@fluidframework/test-runtime-utils/internal";

import type {
	ChannelConfigurationDefinition,
	ChannelConfigurationFacet,
	ChannelConfigurationChange,
} from "../channelConfiguration.js";
import { makeSharedKernelConfiguration } from "../channelConfigurationDeltaHandler.js";
import type { ChannelConfigurationMessageV1 } from "../channelConfigurationFormat.js";
import type { ISharedObjectKind, SharedObjectKindAlpha } from "../sharedObject.js";
import {
	makeSharedObjectKind,
	type FactoryOut,
	type KernelArgs,
	type SharedKernel,
	type SharedKernelMessageCollection,
	type SharedKernelConfiguration,
} from "../sharedObjectKernel.js";
import type { ISharedObject } from "../types.js";
import { createSingleBlobSummary } from "../utils.js";

type Config = Readonly<{ retain?: boolean }>;

const definition: ChannelConfigurationDefinition<Config> = {
	defaultConfiguration: {},
	assertValidConfiguration: (next): asserts next is Config => {
		assert(
			Object.keys(next).every((key) => key === "retain") &&
				(next.retain === undefined || typeof next.retain === "boolean"),
			"Unsupported channel configuration values",
		);
	},
	assertValidTransition: () => {},
};

interface View {
	readonly config: ChannelConfigurationFacet<Config> | undefined;
	readonly observed: unknown[];
	edit(contents: unknown, metadata?: unknown): void;
}

function makeKind(
	initialConfiguration?: Config,
	injectConfiguration: boolean = true,
	type: string = "configured-test",
	options: {
		processMessages?: () => void;
		configurationDefinition?: ChannelConfigurationDefinition<Config>;
		initialize?: (args: KernelArgs<Config>) => void;
		inspectConfiguration?: (support: SharedKernelConfiguration<Config>) => void;
	} = {},
): ISharedObjectKind<View> & SharedObjectKindAlpha<View> {
	function create(args: KernelArgs<Config>): FactoryOut<View> {
		options.initialize?.(args);
		const observed: unknown[] = [["initial", args.configuration?.current]];
		const configuration = args.configuration;
		if (configuration !== undefined) {
			const offChanged = configuration.events.on("changed", (change) => {
				observed.push(["configuration", change]);
			});
			const offDisposed = configuration.events.on("disposed", () => {
				offChanged();
				offDisposed();
			});
		}
		const edit = (contents: unknown, metadata?: unknown): void => {
			observed.push(["optimistic", contents]);
			args.submitLocalMessage(contents, metadata);
		};
		const kernel: SharedKernel = {
			summarizeCore: () => createSingleBlobSummary("data", JSON.stringify(observed)),
			onDisconnect: () => {},
			processMessagesCore: (messages: SharedKernelMessageCollection) => {
				options.processMessages?.();
				for (const message of messages.messagesContent) {
					observed.push([
						"operation",
						message.contents,
						message.localOpMetadata,
						args.configuration?.current.revision,
						messages.local,
					]);
				}
			},
			reSubmitCore: (contents, metadata) => {
				args.submitLocalMessage({ part: 1, contents }, metadata);
				args.submitLocalMessage({ part: 2, contents }, metadata);
			},
			applyStashedOp: (contents) => {
				edit({ stashed: 1, contents }, "restored-one");
				edit({ stashed: 2, contents }, "restored-two");
			},
			rollback: (contents, metadata) => observed.push(["rollback", contents, metadata]),
		};
		return { kernel, view: { config: args.configuration, observed, edit } };
	}
	return makeSharedObjectKind<View, Config>({
		type,
		attributes: { type, snapshotFormatVersion: "1" },
		telemetryContextPrefix: "configured-test",
		factory: {
			create,
			loadCore: async (args) => create(args),
		},
		...(injectConfiguration
			? {
					configuration: {
						create: (args) => {
							const support = makeSharedKernelConfiguration(
								options.configurationDefinition ?? definition,
								initialConfiguration,
							).create(args);
							options.inspectConfiguration?.(support);
							return support;
						},
					},
				}
			: {}),
	});
}

interface Harness {
	readonly runtime: MockFluidDataStoreRuntime;
	readonly delta: MockDeltaConnection;
	readonly services: IChannelServices;
	readonly submitted: { contents: unknown; metadata: unknown }[];
	readonly dirty: number;
}

function harness(
	attachState: AttachState = AttachState.Attached,
	onSubmit?: () => void,
	logger?: ITelemetryBaseLogger,
): Harness {
	const runtime = new MockFluidDataStoreRuntime({ attachState, logger });
	const submitted: { contents: unknown; metadata: unknown }[] = [];
	let dirty = 0;
	const delta = new MockDeltaConnection(
		(contents: unknown, metadata) => {
			const clientSequenceNumber = submitted.push({ contents, metadata });
			onSubmit?.();
			return clientSequenceNumber;
		},
		() => dirty++,
	);
	const services: IChannelServices = {
		deltaConnection: delta,
		objectStorage: new MockStorage(),
	};
	return {
		runtime,
		delta,
		services,
		submitted,
		get dirty() {
			return dirty;
		},
	};
}

function collection(
	contents: readonly unknown[],
	local: boolean = false,
	metadata: readonly unknown[] = [],
): IRuntimeMessageCollection {
	return {
		envelope: {
			clientId: "client",
			sequenceNumber: 10,
			referenceSequenceNumber: 0,
			minimumSequenceNumber: 0,
			timestamp: 0,
			type: MessageType.Operation,
		},
		local,
		messagesContent: contents.map((content, index) => ({
			contents: content,
			clientSequenceNumber: index + 1,
			localOpMetadata: metadata[index],
		})),
	};
}

function barrier(expectedRevision: number, retain: boolean): ChannelConfigurationMessageV1 {
	return {
		version: 1,
		isChannelConfigurationOp: true,
		type: "set",
		expectedRevision,
		values: { retain },
	};
}

function requireConfig(view: View): ChannelConfigurationFacet<Config> {
	assert(view.config !== undefined);
	return view.config;
}

function datastoreHarness(
	factory: ReturnType<ReturnType<typeof makeKind>["getFactory"]>,
	persistedAttributes?: string,
): {
	runtime: FluidDataStoreRuntime;
	errors: unknown[];
	readonly shared: IChannel & View;
	process: (contents: unknown) => void;
} {
	const baseline = factory.create(harness(AttachState.Detached).runtime, "baseline");
	const attributes = persistedAttributes ?? JSON.stringify(baseline.attributes);
	const context = new MockFluidDataStoreContext("store", true);
	context.isLocalDataStore = false;
	context.attachState = AttachState.Attached;
	context.baseSnapshot = {
		blobs: {},
		trees: { dds: { blobs: { ".attributes": "attributes" }, trees: {} } },
	};
	const storage: Pick<IRuntimeStorageService, "readBlob"> = {
		readBlob: async (id) => {
			assert.equal(id, "attributes");
			return stringToBuffer(attributes, "utf8");
		},
	};
	context.storage = storage as IRuntimeStorageService;
	context.getCreateChildSummarizerNodeFn = () => () => {
		const node: Pick<ISummarizerNodeWithGC, "invalidate"> = { invalidate: () => {} };
		return node as ISummarizerNodeWithGC;
	};
	const errors: unknown[] = [];
	let shared: (IChannel & View) | undefined;
	const load = factory.load.bind(factory);
	factory.load = async (dataStoreRuntime, id, services, channelAttributes) => {
		const attach = services.deltaConnection.attach.bind(services.deltaConnection);
		services.deltaConnection.attach = (handler) => {
			const rollback = handler.rollback;
			attach({
				setConnectionState: (connected) => handler.setConnectionState(connected),
				reSubmit: (content, metadata, squash) => handler.reSubmit(content, metadata, squash),
				applyStashedOp: (content) => handler.applyStashedOp(content),
				...(rollback === undefined
					? {}
					: { rollback: (content, metadata) => rollback.call(handler, content, metadata) }),
				processMessages: (messages) => {
					try {
						handler.processMessages(messages);
					} catch (error) {
						// Observe the core's error before the real delta connection normalizes it.
						errors.push(error);
						throw error;
					}
				},
			});
		};
		shared = await load(dataStoreRuntime, id, services, channelAttributes);
		return shared;
	};
	const runtime = new FluidDataStoreRuntime(
		context,
		{ get: () => factory },
		true,
		async () => ({}),
	);
	return {
		runtime,
		errors,
		get shared() {
			assert(shared !== undefined);
			return shared;
		},
		process: (contents) => runtime.processMessages(collection([{ address: "dds", contents }])),
	};
}

describe("configured kernel composition", () => {
	for (const initialization of ["create", "configured load", "legacy load"] as const) {
		it(`validates support before ${initialization} without transitions or configuration submission`, async () => {
			const { runtime, services, submitted } = harness(AttachState.Detached);
			const calls: unknown[] = [];
			const expected =
				initialization === "configured load"
					? { revision: 7, values: { retain: true } }
					: {
							revision: 0,
							values: initialization === "create" ? { retain: false } : {},
						};
			const factory = makeKind({ retain: false }, true, "configured-test", {
				configurationDefinition: {
					...definition,
					assertValidConfiguration: (values): asserts values is Config => {
						definition.assertValidConfiguration(values);
						calls.push(["support", values]);
					},
					assertValidTransition: (previous, next) => {
						calls.push(["transition", previous, next]);
					},
				},
				initialize: (args) => {
					assert.deepEqual(calls, [["support", expected.values]]);
					assert.deepEqual(args.configuration?.current, expected);
					assert(args.configuration !== undefined);
					assert.throws(
						() => args.configuration?.set({ retain: true }),
						/initialization|loading/,
					);
				},
			}).getFactory();
			const attributes = {
				...factory.attributes,
				...(initialization === "configured load"
					? { configuration: { version: 1, ...expected } }
					: {}),
			};
			const shared =
				initialization === "create"
					? factory.create(runtime, "created")
					: await factory.load(runtime, "loaded", services, attributes);
			assert.deepEqual(calls, [["support", expected.values]]);
			assert.deepEqual(requireConfig(shared).current, expected);
			assert.deepEqual(shared.observed, [["initial", expected]]);
			assert.deepEqual(submitted, []);
			assert.equal("configuration" in shared.attributes, initialization !== "legacy load");
			runtime.dispose();
		});
	}

	it("runs support then transition validation before submission and sequenced application", async () => {
		const { runtime, services, delta, submitted } = harness();
		const calls: unknown[] = [];
		const shared = makeKind(undefined, true, "configured-test", {
			configurationDefinition: {
				...definition,
				assertValidConfiguration: (values): asserts values is Config => {
					definition.assertValidConfiguration(values);
					calls.push(["support", values]);
				},
				assertValidTransition: (previous, next) => {
					calls.push(["transition", previous, next]);
				},
			},
		})
			.getFactory()
			.create(runtime, "configured");
		shared.connect(services);
		calls.length = 0;
		requireConfig(shared).set({ retain: true });
		const expectedCalls = [
			["support", { retain: true }],
			["transition", {}, { retain: true }],
		];
		assert.deepEqual(calls, expectedCalls);
		assert.deepEqual(requireConfig(shared).current, { revision: 0, values: {} });
		const proposal = submitted[0];
		assert(proposal !== undefined);
		assert.deepEqual(proposal.contents, barrier(0, true));
		delta.processMessages(collection([proposal.contents], true, [proposal.metadata]));
		assert.deepEqual(calls, [...expectedCalls, ...expectedCalls]);
		assert.deepEqual(requireConfig(shared).current, {
			revision: 1,
			values: { retain: true },
		});
		runtime.dispose();
	});

	it("loads reader-supported snapshot extensions and negative zero through the real runtime", async () => {
		const factory = makeKind({ retain: true }).getFactory();
		// JSON.stringify normalizes -0, so restore it to exercise the persisted reader.
		const attributes = JSON.stringify({
			...factory.attributes,
			configuration: { version: 1, revision: 0, values: { retain: false }, extra: true },
		}).replace('"revision":0', '"revision":-0');
		const test = datastoreHarness(factory, attributes);
		await test.runtime.getChannel("dds");
		const config = requireConfig(test.shared);
		assert.deepEqual(config.current, { revision: -0, values: { retain: false } });
		assert.deepEqual(test.shared.observed, [["initial", config.current]]);
		test.process(barrier(0, true));
		assert.deepEqual(config.current, { revision: 1, values: { retain: true } });
		assert(!("configuration" in factory.attributes));
		assert.deepEqual(test.errors, []);
		test.runtime.dispose();
	});

	it("activates an unmarked snapshot during lazy replay before exposure and summary", async () => {
		const factory = makeKind().getFactory();
		const baseline = factory.create(harness(AttachState.Detached).runtime, "baseline");
		assert(!("configuration" in baseline.attributes));
		const attributes = JSON.stringify(baseline.attributes);
		const context = new MockFluidDataStoreContext("store", true);
		context.isLocalDataStore = false;
		context.attachState = AttachState.Attached;
		context.baseSnapshot = {
			blobs: {},
			trees: { dds: { blobs: { ".attributes": "attributes" }, trees: {} } },
		};
		const storage: Pick<IRuntimeStorageService, "readBlob"> = {
			readBlob: async (id) => {
				assert.equal(id, "attributes");
				return stringToBuffer(attributes, "utf8");
			},
		};
		context.storage = storage as IRuntimeStorageService;
		const invalidated: number[] = [];
		context.getCreateChildSummarizerNodeFn = () => (summarize) => {
			const node: Pick<ISummarizerNodeWithGC, "invalidate" | "summarize"> = {
				invalidate: (sequenceNumber) => invalidated.push(sequenceNumber),
				summarize: async (fullTree, trackState, telemetryContext) =>
					summarize(fullTree, trackState ?? true, telemetryContext),
			};
			return node as ISummarizerNodeWithGC;
		};
		let factoryLookups = 0;
		const runtime = new FluidDataStoreRuntime(
			context,
			{
				get: () => {
					factoryLookups++;
					return factory;
				},
			},
			true,
			async () => ({}),
		);
		const message = collection([
			"snapshot configuration",
			barrier(0, true),
			"authored before configuration changed",
			barrier(1, false),
		]);
		runtime.processMessages({
			...message,
			messagesContent: message.messagesContent.map((item) => ({
				...item,
				contents: { address: "dds", contents: item.contents },
			})),
		});
		assert.equal(factoryLookups, 0);
		assert.deepEqual(invalidated, [10]);
		const replayedSummary = await runtime.summarize(true, false);
		const replayedChannel = replayedSummary.summary.tree.dds;
		assert(replayedChannel?.type === SummaryType.Tree);
		const replayedAttributes = replayedChannel.tree[".attributes"];
		assert(replayedAttributes?.type === SummaryType.Blob);
		assert.equal(
			replayedAttributes.content,
			JSON.stringify({
				...factory.attributes,
				configuration: { version: 1, revision: 2, values: { retain: false } },
			}),
		);
		assert(typeof replayedAttributes.content === "string");
		const restored = datastoreHarness(
			makeKind({ retain: true }).getFactory(),
			replayedAttributes.content,
		);
		await restored.runtime.getChannel("dds");
		assert.deepEqual(requireConfig(restored.shared).current, {
			revision: 2,
			values: { retain: false },
		});
		assert.deepEqual(restored.shared.observed, [
			["initial", { revision: 2, values: { retain: false } }],
		]);
		restored.runtime.dispose();
		const loaded = (await runtime.getChannel("dds")) as IChannel & View;
		assert.equal(factoryLookups, 1);
		assert("configuration" in loaded.attributes);
		assert.equal(requireConfig(loaded).current.revision, 2);
		assert.deepEqual(
			loaded.observed.map((item): unknown => (Array.isArray(item) ? item[0] : item)),
			["initial", "operation", "configuration", "operation", "configuration"],
		);
		const restoredProposal = { address: "dds", contents: barrier(2, true) };
		const proposalMetadata = await runtime.applyStashedOp({
			type: "op",
			content: restoredProposal,
		});
		assert.equal(requireConfig(loaded).current.revision, 2);
		runtime.processMessages(collection([restoredProposal], true, [proposalMetadata]));
		assert.equal(requireConfig(loaded).current.revision, 3);
		assert.equal(runtime.isDirty, false);
	});

	for (const lazy of [false, true]) {
		it(`leaves ${lazy ? "malformed configuration ops" : "DDS processor errors"} to the real delta connection during ${lazy ? "lazy replay" : "live processing"}`, async () => {
			const processorError = new Error("DDS processor failed");
			const factory = makeKind({}, true, "configured-test", {
				processMessages: () => {
					throw processorError;
				},
			}).getFactory();
			const test = datastoreHarness(factory);
			const checkError = (error: unknown): boolean => {
				assert.equal(test.errors.length, 1);
				const rawError = test.errors[0];
				if (lazy) {
					assert(rawError instanceof Error);
					validateAssertionError("Unsupported channel configuration protocol version")(
						rawError,
					);
				} else {
					assert.equal(rawError, processorError);
				}
				assert(error instanceof DataProcessingError);
				assert.notEqual(error, rawError);
				assert.equal(
					error.getTelemetryProperties().dataProcessingCodepath,
					"channelDeltaConnectionFailedToProcessMessages",
				);
				return true;
			};
			if (lazy) {
				test.process({ version: 2, isChannelConfigurationOp: true });
				assert.equal(test.errors.length, 0);
				await assert.rejects(test.runtime.getChannel("dds"), checkError);
			} else {
				await test.runtime.getChannel("dds");
				assert.throws(() => test.process("fail"), checkError);
			}
			test.runtime.dispose();
		});
	}

	it("closes configuration with the original callback error", async () => {
		const failure = new Error("configuration failed");
		const test = datastoreHarness(makeKind({}).getFactory());
		await test.runtime.getChannel("dds");
		const config = requireConfig(test.shared);
		const disposals: unknown[] = [];
		const offChanged = config.events.on("changed", () => {
			throw failure;
		});
		const offDisposed = config.events.on("disposed", (error) => {
			disposals.push(error);
			offChanged();
			offDisposed();
		});
		assert.throws(() => test.process(barrier(0, true)), DataProcessingError);
		assert.equal(test.errors[0], failure);
		assert.deepEqual(disposals, [failure]);
		assert.throws(
			() => test.shared.edit("disposed configuration"),
			(error: unknown) => error === failure,
		);
		test.runtime.dispose();
	});

	it("rejects incoming ordinary messages after configuration submission fails", async () => {
		const { runtime, delta, services } = harness();
		const shared = makeKind({}).getFactory().create(runtime, "configured");
		shared.connect(services);
		const failure = new Error("configuration submission failed");
		delta.submit = () => {
			throw failure;
		};
		assert.throws(
			() => requireConfig(shared).set({ retain: true }),
			(error: unknown) => error === failure,
		);
		assert.throws(
			() => delta.processMessages(collection(["ordinary"])),
			(error: unknown) => error === failure,
		);
		runtime.dispose();
	});

	it("preserves common event-listener wrapping and channel closure", async () => {
		const test = datastoreHarness(makeKind({}).getFactory());
		await test.runtime.getChannel("dds");
		const config = requireConfig(test.shared);
		let closedError: unknown;
		const disposals: unknown[] = [];
		const offDisposed = config.events.on("disposed", (error) => {
			disposals.push(error);
			offDisposed();
		});
		config.set({ retain: true });
		const listenerError = new Error("op listener failed");
		(test.shared as View & ISharedObject).on("op", () => {
			throw listenerError;
		});
		assert.throws(
			() => test.process("trigger listener"),
			(error: unknown) => {
				assert(error instanceof DataProcessingError);
				assert.notEqual(error, listenerError);
				assert.equal(test.errors[0], error);
				assert.equal(
					error.getTelemetryProperties().dataProcessingCodepath,
					"SharedObjectEventListenerException",
				);
				assert.equal(error.getTelemetryProperties().emittedEventName, "op");
				closedError = error;
				return true;
			},
		);
		assert.deepEqual(disposals, [closedError]);
		assert.throws(
			() => test.shared.edit("closed"),
			(error: unknown) => error === closedError,
		);
		test.runtime.dispose();
	});

	it("initializes the facet before create and makes local changes synchronously without ops", async () => {
		const { runtime, submitted } = harness(AttachState.Detached);
		const shared = makeKind({ retain: false }).getFactory().create(runtime, "local");
		const config = requireConfig(shared);
		assert.deepEqual(shared.observed, [["initial", config.current]]);
		config.set({ retain: true });
		assert.equal(config.current.values.retain, true);
		assert.equal(config.current.revision, 1);
		assert.equal(shared.observed.length, 2);
		config.set({});
		config.set({});
		assert.deepEqual(config.current.values, {});
		assert.equal(config.current.revision, 3);
		assert.deepEqual(submitted, []);
	});

	it("keeps an unbound channel local even inside an attached container", async () => {
		const { runtime, services, delta, submitted } = harness();
		const shared = makeKind({}).getFactory().create(runtime, "unbound");
		const config = requireConfig(shared);
		assert.equal(shared.isAttached(), false);
		config.set({ retain: true });
		assert.equal(config.current.revision, 1);
		assert.equal(submitted.length, 0);
		shared.connect(services);
		assert.equal(shared.isAttached(), true);
		config.set({ retain: false });
		assert.equal(config.current.values.retain, true);
		const proposal = submitted[0];
		assert(proposal !== undefined);
		delta.processMessages(collection([proposal.contents], true, [proposal.metadata]));
		assert.deepEqual(config.current, { revision: 2, values: { retain: false } });
	});

	it("allows ordinary use and activation without a document capability", async () => {
		const { runtime, services, delta, submitted } = harness();
		const shared = makeKind().getFactory().create(runtime, "dormant");
		shared.connect(services);
		shared.edit("before activation");
		assert.equal(submitted[0]?.contents, "before activation");
		const config = requireConfig(shared);
		assert.equal(config.current.revision, 0);
		assert(!("configuration" in shared.attributes));
		assert.equal(submitted.length, 1);

		config.set({ retain: true });
		assert(!("configuration" in shared.attributes));
		const proposal = submitted[1];
		assert(proposal !== undefined);
		delta.processMessages(collection([proposal.contents], true, [proposal.metadata]));
		assert("configuration" in shared.attributes);
		assert.equal(config.current.values.retain, true);
	});

	it("keeps connected detached changes local and sequences changes from attaching onward", async () => {
		const { runtime, services, submitted, delta } = harness(AttachState.Detached);
		const shared = makeKind({}).getFactory().create(runtime, "attaching");
		const config = requireConfig(shared);
		config.set({ retain: true });
		shared.getAttachSummary();
		const baseline = JSON.stringify(shared.attributes);
		shared.connect(services);
		assert.equal(shared.isAttached(), false);
		config.set({ retain: false });
		shared.edit("detached after serialization");
		assert.equal(config.current.values.retain, false);
		assert.notEqual(JSON.stringify(shared.attributes), baseline);
		assert.equal(submitted.length, 0);
		runtime.setAttachState(AttachState.Attaching);
		assert.equal(shared.isAttached(), true);
		config.set({ retain: true });
		shared.edit("attaching");
		assert.equal(config.current.values.retain, false);
		assert.equal(submitted.length, 2);
		const proposal = submitted[0];
		assert(proposal !== undefined);
		assert.deepEqual(proposal.contents, barrier(2, true));
		assert.equal(submitted[1]?.contents, "attaching");
		delta.processMessages(collection([proposal.contents], true, [proposal.metadata]));
		assert.equal(config.current.values.retain, true);
		runtime.setAttachState(AttachState.Attached);
		config.set({});
		assert.equal(config.current.revision, 3);
		const attachedProposal = submitted[2];
		assert(attachedProposal !== undefined);
		delta.processMessages(
			collection([attachedProposal.contents], true, [attachedProposal.metadata]),
		);
		assert.equal(config.current.revision, 4);
	});

	for (const replay of ["reconnect", "stash"] as const) {
		it(`preserves original proposal intent through ${replay} conflicts without retries`, async () => {
			const { runtime, delta, services, submitted } = harness();
			const factory = makeKind({}).getFactory();
			const shared = await factory.load(
				runtime,
				"loaded",
				services,
				factory.create(runtime, "base").attributes,
			);
			const config = requireConfig(shared);
			delta.setConnectionState(false);
			const outcomes: string[] = [];
			const offProcessed = config.events.on("processed", (result) =>
				outcomes.push(result.status),
			);
			config.set({ retain: true });
			config.set({ retain: false });
			assert.equal(config.current.revision, 0);
			const proposals = [...submitted];
			assert.equal(proposals.length, 2);
			delta.processMessages(collection([barrier(0, true)]));
			assert.equal(config.current.revision, 1);
			outcomes.length = 0;
			submitted.length = 0;
			const metadata = { resubmitted: true };
			for (const proposal of proposals) {
				if (replay === "reconnect") {
					delta.reSubmit(proposal.contents, metadata, true);
				} else {
					delta.handler?.applyStashedOp(proposal.contents);
				}
			}
			assert.deepEqual(
				submitted,
				proposals.map(({ contents }) => ({
					contents,
					metadata: replay === "reconnect" ? metadata : undefined,
				})),
			);
			delta.processMessages(
				collection(
					submitted.map((item) => item.contents),
					true,
					submitted.map((item) => item.metadata),
				),
			);
			assert.deepEqual(outcomes, ["conflict", "conflict"]);
			assert.equal(config.current.revision, 1);
			assert.equal(config.current.values.retain, true);
			assert.equal(submitted.length, 2);
			offProcessed();
		});
	}

	it("leaves ordinary edits from synchronous dirty listeners unwrapped on an attached channel", async () => {
		const events = new EventEmitter();
		const { runtime, delta, services, submitted } = harness(AttachState.Attached, () =>
			events.emit("dirty"),
		);
		const factory = makeKind({}).getFactory();
		const shared = factory.create(runtime, "reentrant");
		const remote = harness();
		const peer = await factory.load(
			remote.runtime,
			"peer",
			remote.services,
			shared.attributes,
		);
		shared.connect(services);
		const config = requireConfig(shared);
		const contents = { edit: "from dirty event" };
		const metadata = { origin: "dirty listener" };
		events.once("dirty", () => shared.edit(contents, metadata));

		config.set({ retain: true });
		assert.equal(submitted.length, 2);
		assert.deepEqual(submitted[0]?.contents, barrier(0, true));
		assert.deepEqual(submitted[1]?.contents, contents);
		assert.equal(submitted[1]?.metadata, metadata);
		assert.equal(config.current.revision, 0);
		assert.deepEqual(shared.observed.at(-1), ["optimistic", contents]);

		delta.processMessages(
			collection(
				submitted.map((message) => message.contents),
				true,
				submitted.map((message) => message.metadata),
			),
		);
		assert.deepEqual(shared.observed.at(-1), ["operation", contents, metadata, 1, true]);
		remote.delta.processMessages(collection(submitted.map((message) => message.contents)));
		assert.deepEqual(peer.observed.at(-1), ["operation", contents, undefined, 1, false]);
	});

	it("keeps a rehydrated detached channel local until attaching", async () => {
		const { runtime, services, delta, submitted } = harness(AttachState.Detached);
		const factory = makeKind({}).getFactory();
		const base = factory.create(runtime, "base");
		requireConfig(base).set({ retain: true });
		const attributes = JSON.parse(JSON.stringify(base.attributes)) as IChannelAttributes;
		const shared = await makeKind().getFactory().load(runtime, "loaded", services, attributes);
		const config = requireConfig(shared);
		assert.equal(config.current.values.retain, true);
		config.set({ retain: false });
		assert.equal(shared.isAttached(), false);
		assert.equal(config.current.revision, 2);
		assert.equal(submitted.length, 0);
		runtime.setAttachState(AttachState.Attaching);
		config.set({});
		assert.equal(config.current.revision, 2);
		const proposal = submitted[0];
		assert(proposal !== undefined);
		delta.processMessages(collection([proposal.contents], true, [proposal.metadata]));
		assert.equal(config.current.revision, 3);
	});

	it("restores configuration intent without activation and checks rollback, read-only and disposal", async () => {
		const { runtime, delta, services, submitted } = harness();
		const factory = makeKind().getFactory();
		const shared = await factory.load(runtime, "loaded", services, factory.attributes);
		const config = requireConfig(shared);
		delta.applyStashedOp(barrier(0, true));
		assert.equal(config.current.revision, 0);
		assert(!("configuration" in shared.attributes));
		assert.deepEqual(submitted[0]?.contents, barrier(0, true));
		assert.equal(submitted[0]?.metadata, undefined);
		config.set({ retain: true });
		const last = submitted.at(-1);
		assert(last !== undefined);
		delta.rollback?.(last.contents, last.metadata);
		assert.equal(config.current.revision, 0);
		assert(!("configuration" in shared.attributes));
		runtime.notifyReadOnlyState(true);
		assert.throws(() => config.set({}), /read-only/);
		runtime.notifyReadOnlyState(false);
		config.set({});
		runtime.dispose();
		assert.throws(() => config.set({}), /disposed/);
	});

	it("keeps DDSes without injected configuration support on ordinary dispatch", async () => {
		const { runtime, services } = harness(AttachState.Detached);
		const factory = makeKind(undefined, false).getFactory();
		const shared = factory.create(runtime, "unconfigured");
		assert.equal(shared.config, undefined);
		assert.equal(shared.attributes, factory.attributes);
		assert.deepEqual(shared.observed, [["initial", undefined]]);
		assert.equal(Object.isFrozen(factory.attributes), false);
		const loaded = await factory.load(runtime, "loaded", services, factory.attributes);
		for (const instance of [shared, loaded]) {
			assert(!("channelConfigurationProtocolVersion" in instance));
			assert(!("configuration" in instance.attributes));
			assert.equal(instance.config, undefined);
		}
	});

	it("uses defaults without marking instances and persists the first identical local replacement", async () => {
		const { runtime, submitted } = harness(AttachState.Detached);
		const factory = makeKind(undefined, true, "configured-test", {
			configurationDefinition: {
				...definition,
				defaultConfiguration: { retain: false },
			},
		}).getFactory();
		const first = factory.create(runtime, "first");
		const second = factory.create(runtime, "second");
		assert.notEqual(first.attributes, factory.attributes);
		assert.notEqual(first.attributes, second.attributes);
		const config = requireConfig(first);
		assert.deepEqual(config.current, { revision: 0, values: { retain: false } });
		assert.deepEqual(first.observed, [["initial", config.current]]);
		assert(!("configuration" in first.attributes));
		first.getAttachSummary();
		assert(!("configuration" in first.attributes));
		const offChanged = config.events.on("changed", () =>
			assert("configuration" in first.attributes),
		);
		config.set({ retain: false });
		offChanged();
		assert("configuration" in first.attributes);
		config.set({});
		assert("configuration" in first.attributes);
		assert(!("configuration" in second.attributes));
		assert(!("configuration" in factory.attributes));
		assert.equal(requireConfig(second).current.revision, 0);
		assert.deepEqual(submitted, []);
	});

	for (const source of ["explicit", "activated", "disposed"] as const) {
		it(`cleans up attribute persistence listeners for ${source} configuration`, () => {
			const test = harness(AttachState.Detached);
			const subscriptions: { event: string; off: SinonSpy<[], void> }[] = [];
			const kind = makeKind(source === "explicit" ? {} : undefined, true, undefined, {
				inspectConfiguration: ({ configuration }) => {
					const on = configuration.events.on.bind(configuration.events);
					stub(configuration.events, "on").callsFake((event, listener) => {
						const off = spy(on(event, listener));
						subscriptions.push({ event, off });
						return off;
					});
				},
				initialize: () => {
					assert.deepEqual(
						subscriptions.map(({ event }) => event),
						source === "explicit" ? [] : ["changed", "disposed"],
					);
				},
			});
			const shared = kind.getFactory().create(test.runtime, "dds");
			const persistence = source === "explicit" ? [] : subscriptions.slice(0, 2);
			if (source === "activated") {
				requireConfig(shared).set({ retain: true });
				assert("configuration" in shared.attributes);
				assert.deepEqual(shared.attributes.configuration, {
					version: 1,
					revision: 1,
					values: { retain: true },
				});
				assert(persistence.every(({ off }) => off.calledOnce));
			}
			test.runtime.dispose();
			assert(persistence.every(({ off }) => off.calledOnce));
			if (source === "disposed") {
				assert(!("configuration" in shared.attributes));
			}
		});
	}

	it("reports sequenced applied and conflict telemetry after updating persisted state", () => {
		const logger = new MockLogger();
		const test = harness(AttachState.Attached, undefined, logger);
		const unsubscriptions: string[] = [];
		const shared = makeKind({}, true, undefined, {
			inspectConfiguration: ({ configuration }) => {
				const off = configuration.events.off.bind(configuration.events);
				stub(configuration.events, "off").callsFake((event, listener) => {
					unsubscriptions.push(event);
					off(event, listener);
				});
			},
		})
			.getFactory()
			.create(test.runtime, "dds");
		shared.connect(test.services);
		const config = requireConfig(shared);
		config.set({ retain: true });
		config.set({});
		assert(test.submitted.every(({ metadata }) => metadata === undefined));
		test.delta.processMessages(
			collection(
				test.submitted.map(({ contents }) => contents),
				true,
			),
		);
		const sharedObjectId = logger.events[0]?.sharedObjectId;
		assert.equal(typeof sharedObjectId, "string");
		logger.assertMatch([
			{
				eventName: "fluid:MockFluidDataStoreRuntime:ChannelConfiguration",
				sharedObjectId,
				ddsType: { tag: "CodeArtifact", value: "configured-test" },
				status: "applied",
				source: "sequenced",
				protocolVersion: 1,
				configurationRevision: 1,
				sequenceNumber: 10,
				clientSequenceNumber: 1,
				messageIndex: 0,
				local: true,
			},
			{
				eventName: "fluid:MockFluidDataStoreRuntime:ChannelConfiguration",
				sharedObjectId,
				ddsType: { tag: "CodeArtifact", value: "configured-test" },
				status: "conflict",
				source: "sequenced",
				protocolVersion: 1,
				configurationRevision: 1,
				sequenceNumber: 10,
				clientSequenceNumber: 2,
				messageIndex: 1,
				local: true,
			},
		]);
		assert("configuration" in shared.attributes);
		assert.deepEqual(shared.attributes.configuration, {
			version: 1,
			revision: 1,
			values: { retain: true },
		});
		test.runtime.dispose();
		assert.deepEqual(unsubscriptions, ["processed", "disposed", "changed", "disposed"]);
	});

	it("propagates telemetry observer errors without disposing configuration", () => {
		const failure = new Error("Telemetry failed");
		let fail = true;
		const test = harness(AttachState.Attached, undefined, {
			send: (event) => {
				if (fail && event.eventName.endsWith(":ChannelConfiguration")) {
					throw failure;
				}
			},
		});
		const shared = makeKind().getFactory().create(test.runtime, "dds");
		shared.connect(test.services);
		const disposals: unknown[] = [];
		const config = requireConfig(shared);
		const offDisposed = config.events.on("disposed", (error) => disposals.push(error));
		assert.throws(
			() => test.delta.processMessages(collection([barrier(0, true)])),
			(error) => error === failure,
		);
		assert.deepEqual(disposals, []);
		assert.equal(config.current.revision, 1);
		fail = false;
		test.delta.processMessages(collection([barrier(1, false)]));
		assert.equal(config.current.revision, 2);
		offDisposed();
	});
	it("preserves marker-shaped payloads for a nonparticipating DDS", () => {
		const { runtime, services, delta, submitted } = harness();
		const shared = makeKind(undefined, false).getFactory().create(runtime, "ordinary");
		shared.connect(services);
		const contents = { isChannelConfigurationOp: true, applicationValue: "ordinary" };
		shared.edit(contents);
		assert.deepEqual(submitted, [{ contents, metadata: undefined }]);
		delta.processMessages(collection([contents], true));
		assert.deepEqual(shared.observed.at(-1), [
			"operation",
			contents,
			undefined,
			undefined,
			true,
		]);
		assert.equal(shared.config, undefined);
	});

	for (const attachState of [AttachState.Detached, AttachState.Attached]) {
		it(`rejects DDS submissions using the reserved marker (${attachState})`, () => {
			const { runtime, services, submitted } = harness(attachState);
			const shared = makeKind({}).getFactory().create(runtime, "configured");
			shared.connect(services);
			assert.throws(
				() => shared.edit({ isChannelConfigurationOp: false, values: {} }),
				DataProcessingError,
			);
			assert.equal(submitted.length, 0);
			assert.equal(requireConfig(shared).current.revision, 0);
		});
	}

	it("only permits the reserved marker for the controller's own submission", async () => {
		const { runtime, services, delta, submitted } = harness(AttachState.Attached, () => {
			assert.throws(() => shared.edit(barrier(0, false)), DataProcessingError);
		});
		const shared = makeKind({}).getFactory().create(runtime, "configured");
		shared.connect(services);
		requireConfig(shared).set({ retain: true });
		assert.equal(submitted.length, 1);
		const control = submitted[0];
		assert(control !== undefined);
		assert.deepEqual(control.contents, barrier(0, true));
		delta.processMessages(collection([control.contents], true, [control.metadata]));
		assert.deepEqual(requireConfig(shared).current, { revision: 1, values: { retain: true } });
	});

	it("preserves ordinary wire bytes and events for primitive, array and object payloads", () => {
		const { runtime, services, delta, submitted } = harness();
		const shared = makeKind({}).getFactory().create(runtime, "configured");
		shared.connect(services);
		const events: unknown[] = [];
		(shared as View & ISharedObject).on("op", (message) => events.push(message.contents));
		const payloads = [
			"ordinary",
			[1, { isChannelConfigurationOp: true }],
			{ data: { isChannelConfigurationOp: true, expectedRevision: 0 } },
		];
		const metadata = { pending: true };
		for (const contents of payloads) {
			shared.edit(contents, metadata);
			const sent = submitted.at(-1);
			assert(sent !== undefined);
			assert.equal(JSON.stringify(sent.contents), JSON.stringify(contents));
			assert.equal(sent.metadata, metadata);
			delta.processMessages(collection([sent.contents], true, [metadata]));
			assert.deepEqual(shared.observed.at(-1), ["operation", contents, metadata, 0, true]);
		}
		assert.deepEqual(events, payloads);
		assert.equal(requireConfig(shared).current.revision, 0);
	});

	it("stops a mixed batch at invalid configuration and closes the channel", () => {
		const { runtime, services, delta } = harness();
		const shared = makeKind({}).getFactory().create(runtime, "configured");
		shared.connect(services);
		const config = requireConfig(shared);
		config.set({ retain: true });
		assert.throws(
			() =>
				delta.processMessages(
					collection([
						"before",
						{
							version: 1,
							isChannelConfigurationOp: false,
							type: "set",
							expectedRevision: 0,
							values: {},
						},
						"after",
					]),
				),
			/Invalid channel configuration message/,
		);
		assert.throws(
			() => config.set({ retain: false }),
			/Invalid channel configuration message/,
		);
		assert.deepEqual(shared.observed, [
			["initial", { revision: 0, values: {} }],
			["operation", "before", undefined, 0, false],
		]);
	});

	it("loads both protocols with one reader factory and ignores new-instance defaults", async () => {
		const { runtime, services } = harness(AttachState.Detached);
		const original = makeKind({ retain: false }).getFactory().create(runtime, "original");
		requireConfig(original).set({ retain: true });
		const persisted = JSON.parse(JSON.stringify(original.attributes)) as IChannelAttributes;
		const reader = makeKind({ retain: false }).getFactory();
		const loaded = await reader.load(runtime, "loaded", services, persisted);
		assert.notEqual(loaded.attributes, persisted);
		assert.equal(requireConfig(loaded).current.values.retain, true);
		assert.equal(requireConfig(loaded).current.revision, 1);
		requireConfig(loaded).set({});
		assert.equal(requireConfig(loaded).current.revision, 2);
		assert.deepEqual(persisted, JSON.parse(JSON.stringify(original.attributes)));
		const other = harness(AttachState.Detached);
		const legacy = await makeKind({ retain: true }, true, "configured-test", {
			configurationDefinition: {
				...definition,
				defaultConfiguration: { retain: false },
			},
		})
			.getFactory()
			.load(other.runtime, "legacy", other.services, reader.attributes);
		assert.deepEqual(requireConfig(legacy).current, {
			revision: 0,
			values: { retain: false },
		});
		assert(!("configuration" in legacy.attributes));
		assert.notEqual(legacy.attributes, reader.attributes);
	});

	it("rejects unsupported or malformed marked instances before constructing the kernel", async () => {
		const { runtime, services } = harness();
		const reader = makeKind(undefined, false).getFactory();
		const unsupportedAttributes: IChannelAttributes & { configuration: unknown } = {
			...reader.attributes,
			configuration: { version: 1, revision: 0, values: {} },
		};
		await assert.rejects(
			reader.load(runtime, "old", services, unsupportedAttributes),
			/configuration/i,
		);
		let constructed = false;
		const supported = makeKind(undefined, true, "configured-test", {
			initialize: () => {
				constructed = true;
			},
		}).getFactory();
		const invalidAttributes: IChannelAttributes & { configuration: unknown } = {
			...supported.attributes,
			configuration: { version: 2, revision: 0, values: {} },
		};
		await assert.rejects(
			supported.load(runtime, "bad", services, invalidAttributes),
			/configuration/i,
		);
		const unsupportedValues: IChannelAttributes & { configuration: unknown } = {
			...supported.attributes,
			configuration: { version: 1, revision: 3, values: { retain: "unsupported" } },
		};
		await assert.rejects(
			supported.load(runtime, "unsupported-values", services, unsupportedValues),
			/Unsupported channel configuration values/,
		);
		assert.equal(constructed, false);
	});

	it("replays mixed batches in logical order and delivers raw ops and normal events", async () => {
		const { runtime, delta, services } = harness();
		const factory = makeKind().getFactory();
		const original = factory.create(runtime, "original");
		const shared = await factory.load(runtime, "loaded", services, original.attributes);
		assert(!("configuration" in shared.attributes));
		const events: unknown[] = [];
		const changes: ChannelConfigurationChange<Config>[] = [];
		requireConfig(shared).events.on("changed", (change) => changes.push(change));
		(shared as View & ISharedObject).on("op", (message) => events.push(message.contents));
		delta.processMessages(
			collection(["before", barrier(0, true), "older", barrier(1, false), "after"]),
		);
		assert.deepEqual(
			shared.observed.filter((item) => Array.isArray(item) && item[0] === "operation"),
			[
				["operation", "before", undefined, 0, false],
				["operation", "older", undefined, 1, false],
				["operation", "after", undefined, 2, false],
			],
		);
		assert.deepEqual(
			shared.observed.map((item): unknown => (Array.isArray(item) ? item[0] : item)),
			["initial", "operation", "configuration", "operation", "configuration", "operation"],
		);
		assert.deepEqual(events, ["before", "older", "after"]);
		assert.deepEqual(
			changes.map((change) => {
				assert.equal(change.source, "sequenced");
				assert(change.source === "sequenced");
				return [
					change.sequenceNumber,
					change.clientSequenceNumber,
					change.messageIndex,
					change.current.revision,
				];
			}),
			[
				[10, 2, 1, 1],
				[10, 4, 3, 2],
			],
		);
	});

	it("preserves raw DDS payloads through one-to-many replay and ordinary rollback", async () => {
		const { runtime, delta, services, submitted } = harness();
		const factory = makeKind({}).getFactory();
		const shared = await factory.load(
			runtime,
			"loaded",
			services,
			factory.create(runtime, "base").attributes,
		);
		delta.processMessages(collection([barrier(0, true)]));
		const metadata = { pending: true };
		delta.reSubmit("old", metadata, false);
		assert.deepEqual(submitted, [
			{ contents: { part: 1, contents: "old" }, metadata },
			{ contents: { part: 2, contents: "old" }, metadata },
		]);
		submitted.length = 0;
		delta.applyStashedOp("old");
		assert.deepEqual(submitted, [
			{ contents: { stashed: 1, contents: "old" }, metadata: "restored-one" },
			{ contents: { stashed: 2, contents: "old" }, metadata: "restored-two" },
		]);
		delta.rollback?.("old", metadata);
		assert.deepEqual(shared.observed.at(-1), ["rollback", "old", metadata]);
		shared.edit("new", metadata);
		assert.deepEqual(submitted.at(-1), { contents: "new", metadata });
	});

	it("preserves optimistic edits, handle encoding and local acknowledgement metadata", async () => {
		const { runtime, delta, services, submitted } = harness();
		const factory = makeKind({}).getFactory();
		const shared = await factory.load(
			runtime,
			"loaded",
			services,
			factory.create(runtime, "base").attributes,
		);
		const handle = new MockHandle("value");
		const metadata = { local: true };
		shared.edit({ handle }, metadata);
		assert.deepEqual(shared.observed.at(-1), ["optimistic", { handle }]);
		assert.equal(submitted.length, 1);
		delta.processMessages(collection([barrier(0, true)]));
		const submittedOp = submitted[0];
		assert(submittedOp !== undefined);
		delta.processMessages(collection([submittedOp.contents], true, [metadata]));
		const observed = shared.observed.at(-1);
		assert(Array.isArray(observed));
		assert.equal(observed[0], "operation");
		assert.equal(observed[2], metadata);
		assert.equal(observed[3], 1);
		assert.equal(observed[4], true);
		const processed: unknown = observed[1];
		assert(typeof processed === "object" && processed !== null && "handle" in processed);
		assert(isFluidHandle(processed.handle));
	});
});
