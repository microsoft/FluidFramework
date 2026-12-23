/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { IChannelAttributes } from "@fluidframework/datastore-definitions/internal";
import type { TelemetryLoggerExt } from "@fluidframework/telemetry-utils/internal";

import {
	ChannelConfigurationController,
	type ChannelConfiguration,
	type ChannelConfigurationAttachedContext,
	type ChannelConfigurationDefinition,
} from "./channelConfiguration.js";
import type { SharedObjectTransport } from "./sharedObject.js";
import type { SharedObjectConfigurationOptions } from "./sharedObjectConfiguration.js";
import type {
	SharedKernelConfiguration,
	SharedKernelConfigurationFactory,
	SharedKernelConfigurationFactoryArgs,
} from "./sharedObjectKernel.js";

/**
 * State available before services are connected, without exposing the runtime or subclass hooks.
 */
export interface ChannelConfigurationHost {
	readonly attributes: IChannelAttributes;
	readonly logger: TelemetryLoggerExt;
	isDisposed(): boolean;
	isReadOnly(): boolean;
	onDispose(listener: () => void): void;
}

/**
 * Creates injected persisted-configuration support for a kernel-backed shared object.
 * @internal
 */
export function makeSharedKernelConfiguration<TConfig extends ChannelConfiguration>(
	definition: ChannelConfigurationDefinition<TConfig>,
	initialConfiguration?: TConfig,
): SharedKernelConfigurationFactory<TConfig> {
	return {
		create: (args) => makeConfiguredKernelSupport(definition, initialConfiguration, args),
	};
}

function makeConfiguredKernelSupport<TConfig extends ChannelConfiguration>(
	definition: ChannelConfigurationDefinition<TConfig>,
	initialConfiguration: TConfig | undefined,
	args: SharedKernelConfigurationFactoryArgs,
): SharedKernelConfiguration<TConfig> {
	const initialization: SharedObjectConfigurationOptions<TConfig>["initialization"] =
		args.initializationKind === "load"
			? { kind: "load" }
			: initialConfiguration === undefined
				? { kind: "create" }
				: { kind: "create", initialConfiguration };
	const handler = new ChannelConfigurationHandler(
		{ definition, initialization },
		args.transport,
		{
			attributes: args.attributes,
			logger: args.logger,
			isDisposed: args.isDisposed,
			isReadOnly: args.isReadOnly,
			onDispose: args.onDispose,
		},
	);
	handler.beginInitialization(args.initializationKind);
	return {
		configuration: handler.controller,
		initialConfigurationSource: handler.initialConfigurationSource,
		assertCanSubmit: () => handler.assertCanSubmit(),
		processMessage: (content, context) => handler.processMessage(content, context),
		applyStashedOp: (content) => handler.applyStashedOp(content),
		reSubmit: (content, localOpMetadata) => handler.reSubmit(content, localOpMetadata),
		rollback: (content) => handler.rollback(content),
		completeInitialization: () => handler.completeInitialization(),
		close: (error) => handler.close(error),
	};
}

/**
 * Owns persisted configuration initialization, control operations, and disposal.
 */
class ChannelConfigurationHandler<TConfig extends ChannelConfiguration> {
	#initialized = false;
	readonly #initializationKind: "create" | "load";
	public readonly controller: ChannelConfigurationController<TConfig>;
	public readonly initialConfigurationSource: "explicit" | "default";

	public constructor(
		{ definition, initialization }: SharedObjectConfigurationOptions<TConfig>,
		private readonly transport: SharedObjectTransport,
		private readonly host: ChannelConfigurationHost,
	) {
		this.#initializationKind = initialization.kind;
		this.initialConfigurationSource =
			initialization.kind === "load"
				? "configuration" in host.attributes
					? "explicit"
					: "default"
				: initialization.initialConfiguration === undefined
					? "default"
					: "explicit";
		const controller = new ChannelConfigurationController({
			definition,
			state:
				initialization.kind === "load" && "configuration" in host.attributes
					? host.attributes.configuration
					: {
							version: 1,
							revision: 0,
							values:
								initialization.kind === "create"
									? (initialization.initialConfiguration ?? definition.defaultConfiguration)
									: definition.defaultConfiguration,
						},
			isAttached: () => transport.isAttached(),
			assertCanChange: () => {
				this.assertCanSubmit();
				assert(
					this.#initialized,
					"Cannot change configuration during shared object initialization",
				);
				assert(!host.isReadOnly(), "Cannot change configuration on a read-only runtime");
			},
			submit: (message, metadata) => this.#submitControlMessage(message, metadata),
		});
		this.controller = controller;
		const offProcessed = controller.events.on("processed", (result) => {
			host.logger.sendTelemetryEvent({
				eventName: "ChannelConfiguration",
				status: result.status,
				source: result.source,
				protocolVersion: 1,
				configurationRevision: result.current.revision,
				...(result.source === "sequenced"
					? {
							sequenceNumber: result.sequenceNumber,
							clientSequenceNumber: result.clientSequenceNumber,
							messageIndex: result.messageIndex,
							local: result.local,
						}
					: {}),
			});
		});
		const offDisposed = controller.events.on("disposed", () => {
			offProcessed();
			offDisposed();
		});
		host.onDispose(() => this.close(new Error("Runtime disposed")));
	}

	public beginInitialization(kind: "create" | "load"): void {
		assert(
			this.#initializationKind === kind && !this.#initialized,
			"Shared object configuration initialization mode does not match its lifecycle",
		);
	}

	public completeInitialization(): void {
		this.#initialized = true;
	}

	public assertCanSubmit(): void {
		this.transport.verifyNotClosed();
		assert(!this.host.isDisposed(), "Cannot submit to a disposed configured channel");
		assert(
			this.#initializationKind !== "load" || this.#initialized,
			"Cannot submit while loading configured shared object state",
		);
		this.controller.assertCanSubmit();
	}

	#submitControlMessage(content: unknown, metadata: unknown): void {
		this.assertCanSubmit();
		if (this.transport.isAttached()) {
			this.transport.submitMessage(this.transport.prepareMessage(content), metadata);
		}
	}

	public processMessage(content: unknown, context: ChannelConfigurationAttachedContext): void {
		this.transport.verifyNotClosed();
		this.controller.assertCanSubmit();
		this.controller.process(content, context);
	}

	public applyStashedOp(content: unknown): void {
		this.controller.applyStashedOp(content);
	}

	public reSubmit(content: unknown, localOpMetadata: unknown): void {
		this.controller.reSubmit(content, localOpMetadata);
	}

	public rollback(content: unknown): void {
		this.controller.rollback(content);
	}

	public close(error: unknown): void {
		this.controller.dispose(error);
	}
}
