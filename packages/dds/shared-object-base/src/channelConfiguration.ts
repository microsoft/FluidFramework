/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { createEmitter } from "@fluid-internal/client-utils";
import type { Listenable } from "@fluidframework/core-interfaces/internal";
import type { ReadonlyJsonTypeWith } from "@fluidframework/core-interfaces/internal/exposedUtilityTypes";
import { assert } from "@fluidframework/core-utils/internal";

import {
	parseChannelConfigurationState,
	parseChannelConfigurationMessage,
	type ChannelConfigurationMessageV1,
} from "./channelConfigurationFormat.js";

/**
 * A readonly JSON property bag without handles.
 *
 * Configuration is owned by Fluid Framework code. Callers must supply values that round-trip
 * through JSON and must not mutate them after submission. The protocol does not copy or freeze them.
 *
 * The channel author defines settings shared by all clients of a channel instance,
 * such as history retention, where inconsistent settings could cause apparent data loss.
 *
 * Consider versioning the channel-defined schema for persisted values.
 * {@link ChannelConfigurationDefinition.assertValidConfiguration} rejects unsupported configurations.
 * The configuration schema version is separate from the shared protocol's encoding version.
 * @internal
 */
export type ChannelConfiguration = Readonly<Record<string, ReadonlyJsonTypeWith<never>>>;

/**
 * A read-only view of a channel's accepted configuration at a specific point in time.
 *
 * The persisted encoding adds a format version to this in-memory view.
 * @internal
 */
export interface ChannelConfigurationState<
	TConfig extends ChannelConfiguration = ChannelConfiguration,
> {
	/**
	 * The compare-and-swap revision, incremented on every accepted replacement, even for unchanged values.
	 */
	readonly revision: number;
	/**
	 * The channel-specific configuration values at this revision.
	 */
	readonly values: TConfig;
}

/**
 * Defines which configuration values a channel can read and which changes it can apply.
 *
 * A factory supplies this definition to load both configured and unconfigured channel instances,
 * even when it does not create configured channels by default.
 * @internal
 */
export interface ChannelConfigurationDefinition<TConfig extends ChannelConfiguration> {
	/**
	 * The configuration used before a channel first persists configuration.
	 * These values must describe the DDS's existing behavior and be the same on all clients.
	 * They are not creation options: loading an unmarked channel always uses these defaults.
	 */
	readonly defaultConfiguration: TConfig;
	/**
	 * Validates that this implementation supports the configuration, including its schema version, keys, and values.
	 * Throws if the values are unsupported.
	 * Called for defaults, explicit creation settings, loaded state, and proposed replacements.
	 * A conflicting proposal's obsolete values are not interpreted.
	 *
	 * This function must be pure and deterministic.
	 * Loading a supported configuration does not imply that a live transition to it is safe.
	 *
	 * @param values - The unvalidated values. On success, asserts that they satisfy `TConfig`.
	 *
	 * @remarks
	 * Consider rejecting unknown properties to prevent older implementations from misinterpreting new settings.
	 */
	assertValidConfiguration(values: ChannelConfiguration): asserts values is TConfig;
	/**
	 * Asserts that replacing the current configuration preserves the channel's invariants and data.
	 * Called after support validation, before submitting a proposal and before applying a winning proposal.
	 * Not called when creating or loading a channel.
	 *
	 * This function must be pure and deterministic.
	 * Throws if the transition is unsafe.
	 * Throwing before submission prevents that proposal; receive-side validation failures are fatal.
	 * Use the changed event to update channel state after a replacement is applied.
	 *
	 * @param previous - The current supported configuration.
	 * @param next - The proposed supported configuration.
	 */
	assertValidTransition(previous: TConfig, next: TConfig): void;
}

/**
 * Identifies where an attached channel's configuration proposal was sequenced.
 *
 * Even local proposals wait for sequencing when attached.
 * @internal
 */
export interface ChannelConfigurationAttachedContext {
	readonly source: "sequenced";
	readonly sequenceNumber: number;
	readonly clientSequenceNumber: number;
	/**
	 * Logical position within the delivered collection; sequence numbers can be shared.
	 * This index is delivery-local, can differ after stash reconstruction, and must not
	 * be persisted as a barrier identity.
	 * Use the channel configuration revision to identify an accepted replacement.
	 */
	readonly messageIndex: number;
	readonly local: boolean;
}

/**
 * Identifies a configuration change applied locally before the channel is attached.
 *
 * The channel applies the change immediately without submitting an op. The change is final,
 * not optimistic: it becomes part of the configuration included in the attach summary.
 * @internal
 */
export interface ChannelConfigurationDetachedContext {
	readonly source: "local";
	readonly local: true;
}

/**
 * Information about the context in which a channel configuration change occurred.
 * @internal
 */
export type ChannelConfigurationChangeContext =
	| ChannelConfigurationDetachedContext
	| ChannelConfigurationAttachedContext;

/**
 * Describes an accepted configuration replacement.
 *
 * Listeners run synchronously after the current state changes and before the next channel op
 * is delivered. There is no notification for a conflicting proposal or for the initial state.
 * @internal
 */
export type ChannelConfigurationChange<TConfig extends ChannelConfiguration> = {
	readonly previous: ChannelConfigurationState<TConfig>;
	readonly current: ChannelConfigurationState<TConfig>;
} & ChannelConfigurationChangeContext;

/**
 * The outcome of processing a proposal to replace a channel's configuration.
 *
 * An applied proposal replaces all values. A conflict means another proposal changed the revision
 * first, so this proposal did not change the configuration. Unattached local changes cannot conflict.
 * The result contains the state at the time the proposal was processed.
 * @internal
 */
export type ConfigurationChangeResult<TConfig extends ChannelConfiguration> =
	| ({
			readonly status: "applied";
			readonly current: ChannelConfigurationState<TConfig>;
	  } & ChannelConfigurationChangeContext)
	| ({
			readonly status: "conflict";
			readonly current: ChannelConfigurationState<TConfig>;
	  } & ChannelConfigurationAttachedContext);

/**
 * Synchronous notifications for configuration changes, processing outcomes, and closure.
 * @internal
 */
export interface ChannelConfigurationEvents<TConfig extends ChannelConfiguration> {
	/**
	 * Raised after an accepted replacement updates the state.
	 * Listeners must not submit channel ops or request another configuration change.
	 * Removing a listener during notification prevents its later invocation in that emission.
	 */
	changed(change: ChannelConfigurationChange<TConfig>): void;
	/**
	 * Raised for an applied or conflicting sequenced proposal after processing finishes.
	 *
	 * @remarks
	 * Runs after any `changed` notification, before `process` returns, with processing guards reset.
	 * Fatal processing failures do not raise this event. Listener exceptions propagate without
	 * closing the controller and may prevent later listeners from receiving the outcome.
	 * Detached changes raise only `changed`.
	 */
	processed(result: ConfigurationChangeResult<TConfig>): void;
	/**
	 * Raised once after closure, with the original disposal reason.
	 *
	 * @remarks
	 * Subscribers must unsubscribe their listeners, including this one, during cleanup.
	 * Disposal listeners must not throw. Exceptions propagate and can mask the initiating failure
	 * or prevent later subscribers from cleaning up.
	 */
	disposed(error: unknown): void;
}

/**
 * The channel author's API for managing one instance's configuration.
 * @internal
 */
export interface ChannelConfigurationFacet<TConfig extends ChannelConfiguration> {
	/**
	 * The latest accepted configuration. Attached proposals do not update it optimistically.
	 */
	readonly current: ChannelConfigurationState<TConfig>;
	/**
	 * Proposes a full replacement of the configuration.
	 * Compare-and-swap accepts the first sequenced proposal based on the current revision.
	 * Other proposals based on that revision conflict and are not automatically retried.
	 * An applied proposal does not imply that all clients have acknowledged it.
	 * Proposals made reentrantly during submission are unsupported.
	 *
	 * @param next - The complete set of configuration values.
	 * @remarks
	 * Normal return does not mean acceptance. Observe `current` and `events.changed` for accepted state.
	 * Attached proposals wait for sequencing; detached changes apply synchronously.
	 * @throws Throws if validation, a lifecycle precondition, or submission fails.
	 */
	set(next: TConfig): void;

	/**
	 * Configuration and processing notifications. Subscribers own unsubscription.
	 */
	readonly events: Listenable<ChannelConfigurationEvents<TConfig>>;
}

/**
 * Supplies the channel lifecycle and submission functions used by the configuration controller.
 *
 * The caller supplies these functions so the controller does not need a runtime reference.
 * Message-size limits remain the responsibility of the normal submission path, not this protocol.
 * @internal
 */
export interface ChannelConfigurationControllerOptions<TConfig extends ChannelConfiguration> {
	readonly definition: ChannelConfigurationDefinition<TConfig>;
	/**
	 * The initial state, from default values, explicit creation settings, or persisted attributes.
	 * All sources receive the same format and reader-support validation.
	 */
	readonly state: unknown;
	/**
	 * Whether the channel is attached.
	 *
	 * @remarks While detached, configuration changes can be applied immediately.
	 */
	readonly isAttached: () => boolean;
	/**
	 * Throws if the channel lifecycle or permissions prohibit changing configuration.
	 */
	readonly assertCanChange: () => void;
	readonly submit: (message: ChannelConfigurationMessageV1, localOpMetadata: unknown) => void;
}

/**
 * Maintains a channel's committed configuration.
 *
 * Matching the committed revision wins and commits immediately, without a distributed pending phase.
 * See the README for a future PactMap extension that preserves current and changed semantics.
 *
 * @internal
 */
export class ChannelConfigurationController<TConfig extends ChannelConfiguration>
	implements ChannelConfigurationFacet<TConfig>
{
	#state: ChannelConfigurationState<TConfig>;
	readonly #events = createEmitter<ChannelConfigurationEvents<TConfig>>();
	public readonly events: Listenable<ChannelConfigurationEvents<TConfig>> = this.#events;

	#processing = false;

	#disposed = false;
	#disposalError: unknown;

	public constructor(
		private readonly options: ChannelConfigurationControllerOptions<TConfig>,
	) {
		const state = parseChannelConfigurationState(options.state);
		this.options.definition.assertValidConfiguration(state.values);
		this.#state = { revision: state.revision, values: state.values };
	}

	public get current(): ChannelConfigurationState<TConfig> {
		return this.#state;
	}

	/**
	 * Captures the revision and replacement synchronously. Unattached changes also apply
	 * synchronously; attached proposals await sequencing without an individual completion result.
	 */
	public set(next: TConfig): void {
		this.assertCanSubmit();
		this.options.assertCanChange();
		const previous = this.#state;
		const values = next;
		const message: ChannelConfigurationMessageV1 = {
			version: 1,
			isChannelConfigurationOp: true,
			type: "set",
			expectedRevision: previous.revision,
			values,
		};
		this.#processing = true;
		try {
			this.options.definition.assertValidConfiguration(values);
			this.options.definition.assertValidTransition(previous.values, values);
		} finally {
			this.#processing = false;
		}
		this.assertCanSubmit();
		if (!this.options.isAttached()) {
			this.#processing = true;
			try {
				this.#commit(values, { source: "local", local: true });
			} catch (error) {
				this.dispose(error);
				throw error;
			} finally {
				this.#processing = false;
			}
			return;
		}
		try {
			this.assertCanSubmit();
			this.options.assertCanChange();
			this.options.submit(message, undefined);
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	/**
	 * Processes exactly one configuration envelope before the next ordinary DDS message.
	 * Receive-side failures are fatal; successful processing raises `processed` synchronously.
	 */
	public process(content: unknown, context: ChannelConfigurationAttachedContext): void {
		let result: ConfigurationChangeResult<TConfig>;
		try {
			this.#assertNotDisposed();
			this.#processing = true;
			const message = parseChannelConfigurationMessage(content);
			assert(
				message.expectedRevision <= this.#state.revision,
				0xe8c /* Channel configuration proposal has a future revision */,
			);
			if (message.expectedRevision < this.#state.revision) {
				result = { ...context, status: "conflict", current: this.#state };
			} else {
				const values = message.values;
				this.options.definition.assertValidConfiguration(values);
				this.options.definition.assertValidTransition(this.#state.values, values);
				result = this.#commit(values, context);
			}
		} catch (error) {
			this.dispose(error);
			throw error;
		} finally {
			this.#processing = false;
		}
		this.#events.emit("processed", result);
	}

	/**
	 * Resubmits unchanged compare-and-swap intent, without interpreting it against newer state.
	 */
	public reSubmit(content: unknown, localOpMetadata: unknown): void {
		this.#replay(content, localOpMetadata);
	}

	/**
	 * Reconstructs restored intent through the runtime's stashed-op submission capture,
	 * without activating it.
	 * The caller must call this during stashed-op capture, not ordinary submission.
	 */
	public applyStashedOp(content: unknown): void {
		this.#replay(content, undefined);
	}

	#replay(content: unknown, localOpMetadata: unknown): void {
		this.assertCanSubmit();
		try {
			const message = parseChannelConfigurationMessage(content);
			this.options.submit(message, localOpMetadata);
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	/**
	 * Validates an unsent staged proposal rolled back by the caller without changing authoritative configuration.
	 */
	public rollback(content: unknown): void {
		try {
			parseChannelConfigurationMessage(content);
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	/**
	 * Closes the controller and notifies disposal subscribers once.
	 * Closure does not assert that uncertain delivery cannot commit on another client.
	 */
	public dispose(
		error: unknown = new Error("Channel configuration controller disposed"),
	): void {
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		this.#disposalError = error;
		this.#events.emit("disposed", error);
	}

	/**
	 * Can also be used by the caller to prohibit ordinary submission from configuration callbacks.
	 */
	public assertCanSubmit(): void {
		this.#assertNotDisposed();
		assert(
			!this.#processing,
			0xe8d /* Cannot submit during a channel configuration callback */,
		);
	}

	#assertNotDisposed(): void {
		if (this.#disposed) {
			throw this.#disposalError;
		}
	}

	/**
	 * Commits a selected proposal and notifies listeners of the change.
	 * Call only after conflict resolution and validation; this is not a pending-proposal notification.
	 * @returns the applied {@link ConfigurationChangeResult}
	 */
	#commit(
		values: TConfig,
		context: ChannelConfigurationChangeContext,
	): ConfigurationChangeResult<TConfig> {
		const previous = this.#state;
		this.#state = {
			revision: previous.revision + 1,
			values,
		};
		const change = { ...context, previous, current: this.#state };
		this.#events.emit("changed", change);
		this.#assertNotDisposed();
		return { ...context, status: "applied", current: this.#state };
	}
}
