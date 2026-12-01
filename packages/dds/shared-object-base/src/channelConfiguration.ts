/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ReadonlyJsonTypeWith } from "@fluidframework/core-interfaces/internal/exposedUtilityTypes";
import { assert } from "@fluidframework/core-utils/internal";

import {
	parseChannelConfigurationSnapshot,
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
 * {@link ChannelConfigurationDefinition.validateConfiguration} rejects unsupported configurations.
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
export interface ChannelConfigurationSnapshot<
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
	validateConfiguration(values: ChannelConfiguration): asserts values is TConfig;
	/**
	 * Validates that replacing the current configuration preserves the channel's invariants and data.
	 * Called after support validation, before submitting a proposal and before applying a winning proposal.
	 * Not called when creating or loading a channel.
	 *
	 * This function must be pure and deterministic.
	 * Throwing before submission rejects only that request; receive-side validation failures are fatal.
	 * Use the changed event to update channel state after a replacement is applied.
	 *
	 * @param previous - The current supported configuration.
	 * @param next - The proposed supported configuration.
	 */
	validateTransition(previous: TConfig, next: TConfig): void;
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
 * Listeners run synchronously after the current snapshot changes and before the next channel op
 * is delivered. There is no notification for a conflicting proposal or for the initial snapshot.
 * @internal
 */
export type ChannelConfigurationChange<TConfig extends ChannelConfiguration> = {
	readonly previous: ChannelConfigurationSnapshot<TConfig>;
	readonly current: ChannelConfigurationSnapshot<TConfig>;
} & ChannelConfigurationChangeContext;

/**
 * The outcome of a request to replace a channel's configuration.
 *
 * An applied request replaces all values. A conflict means another request changed the revision
 * first, so this request did not change the configuration. Unattached local changes cannot conflict.
 * The result contains the snapshot at the time the request was processed. Another replacement can
 * be accepted before the caller resumes after awaiting the result.
 * @internal
 */
export type ConfigurationChangeResult<TConfig extends ChannelConfiguration> =
	| ({
			readonly status: "applied";
			readonly current: ChannelConfigurationSnapshot<TConfig>;
	  } & ChannelConfigurationChangeContext)
	| ({
			readonly status: "conflict";
			readonly current: ChannelConfigurationSnapshot<TConfig>;
	  } & ChannelConfigurationAttachedContext);

/**
 * The channel author's API for managing one instance's configuration.
 * @internal
 */
export interface ChannelConfigurationFacet<TConfig extends ChannelConfiguration> {
	/**
	 * The latest accepted configuration. Attached requests do not update it optimistically.
	 */
	readonly current: ChannelConfigurationSnapshot<TConfig>;
	/**
	 * Proposes a full replacement of the configuration.
	 * Compare-and-swap accepts the first sequenced proposal based on the current revision.
	 * Other proposals based on that revision conflict and are not automatically retried.
	 * An applied proposal does not imply that all clients have acknowledged it.
	 * Proposals made reentrantly during submission are unsupported.
	 *
	 * @param next - The complete set of configuration values.
	 * @returns The applied or conflicting outcome. Rejects if validation or submission fails,
	 * or the channel closes before the request completes.
	 */
	set(next: TConfig): Promise<ConfigurationChangeResult<TConfig>>;

	/**
	 * Registers a synchronous listener for accepted replacements.
	 * Listeners must not submit channel ops or request another configuration change.
	 */
	on(event: "changed", listener: (change: ChannelConfigurationChange<TConfig>) => void): void;
	/**
	 * Removes a previously registered change listener.
	 */
	off(event: "changed", listener: (change: ChannelConfigurationChange<TConfig>) => void): void;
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
	 * The initial snapshot, from default values, explicit creation settings, or persisted attributes.
	 * All sources receive the same format and reader-support validation.
	 */
	readonly snapshot: unknown;
	/**
	 * Whether the channel is attached.
	 *
	 * @remarks While detached, configuration changes can be applied immediately.
	 */
	readonly isAttached: () => boolean;
	readonly verifyCanChange: () => void;
	readonly submit: (message: ChannelConfigurationMessageV1, localOpMetadata: unknown) => void;
}

interface PendingChange<TConfig extends ChannelConfiguration> {
	readonly resolve: (result: ConfigurationChangeResult<TConfig>) => void;
	readonly reject: (error: unknown) => void;
}

/**
 * Maintains a channel's committed configuration and completes local requests.
 *
 * Matching the committed revision wins and commits immediately, without a distributed pending phase.
 * See the README for a future PactMap extension that preserves current and changed semantics.
 *
 * @internal
 */
export class ChannelConfigurationController<TConfig extends ChannelConfiguration>
	implements ChannelConfigurationFacet<TConfig>
{
	#snapshot: ChannelConfigurationSnapshot<TConfig>;
	readonly #listeners = new Set<(change: ChannelConfigurationChange<TConfig>) => void>();

	/**
	 * Local requests awaiting sequenced outcomes, not distributed pending pacts.
	 */
	readonly #pending = new Map<unknown, PendingChange<TConfig>>();
	#processing = false;

	#disposed = false;
	#disposalError: unknown;

	public constructor(
		private readonly options: ChannelConfigurationControllerOptions<TConfig>,
	) {
		const snapshot = parseChannelConfigurationSnapshot(options.snapshot);
		this.options.definition.validateConfiguration(snapshot.values);
		this.#snapshot = { revision: snapshot.revision, values: snapshot.values };
	}

	public get current(): ChannelConfigurationSnapshot<TConfig> {
		return this.#snapshot;
	}

	/**
	 * Captures the revision and replacement synchronously. Unattached changes also apply
	 * synchronously; attached changes complete only after their sequenced outcome.
	 */
	public async set(next: TConfig): Promise<ConfigurationChangeResult<TConfig>> {
		this.verifyCanSubmit();
		this.options.verifyCanChange();
		const previous = this.#snapshot;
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
			this.#checkOverflow();
			this.options.definition.validateConfiguration(values);
			this.options.definition.validateTransition(previous.values, values);
		} finally {
			this.#processing = false;
		}
		this.verifyCanSubmit();
		if (!this.options.isAttached()) {
			this.#processing = true;
			try {
				return this.#commit(values, { source: "local", local: true });
			} catch (error) {
				this.dispose(error);
				throw error;
			} finally {
				this.#processing = false;
			}
		}
		return new Promise<ConfigurationChangeResult<TConfig>>((resolve, reject) => {
			const metadata = {};
			this.#pending.set(metadata, { resolve, reject });
			this.#submitPendingChange(message, metadata);
		});
	}

	#submitPendingChange(message: ChannelConfigurationMessageV1, metadata: unknown): void {
		try {
			this.verifyCanSubmit();
			this.options.verifyCanChange();
			this.options.submit(message, metadata);
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	public on(
		event: "changed",
		listener: (change: ChannelConfigurationChange<TConfig>) => void,
	): void {
		this.#listeners.add(listener);
	}

	public off(
		event: "changed",
		listener: (change: ChannelConfigurationChange<TConfig>) => void,
	): void {
		this.#listeners.delete(listener);
	}

	/**
	 * Processes exactly one configuration envelope before the next ordinary DDS message.
	 * Receive-side failures are fatal and reject all outstanding requests.
	 */
	public process(
		content: unknown,
		context: ChannelConfigurationAttachedContext,
		localOpMetadata?: unknown,
	): ConfigurationChangeResult<TConfig> {
		try {
			this.#verifyNotDisposed();
			this.#processing = true;
			const message = parseChannelConfigurationMessage(content);
			assert(
				message.expectedRevision <= this.#snapshot.revision,
				"Channel configuration proposal has a future revision",
			);
			let result: ConfigurationChangeResult<TConfig>;
			if (message.expectedRevision < this.#snapshot.revision) {
				result = { ...context, status: "conflict", current: this.#snapshot };
			} else {
				const values = message.values;
				this.#checkOverflow();
				this.options.definition.validateConfiguration(values);
				this.options.definition.validateTransition(this.#snapshot.values, values);
				result = this.#commit(values, context);
			}
			if (context.local) {
				const pending = this.#pending.get(localOpMetadata);
				this.#pending.delete(localOpMetadata);
				pending?.resolve(result);
			}
			return result;
		} catch (error) {
			this.dispose(error);
			throw error;
		} finally {
			this.#processing = false;
		}
	}

	/**
	 * Resubmits unchanged compare-and-swap intent, without interpreting it against newer state.
	 */
	public reSubmit(content: unknown, localOpMetadata: unknown): void {
		this.#replay(content, localOpMetadata);
	}

	/**
	 * Reconstructs restored intent through the runtime's stashed-op submission capture,
	 * without activating it or recreating process-local promises.
	 * The caller must call this during stashed-op capture, not ordinary submission.
	 */
	public applyStashedOp(content: unknown): void {
		this.#replay(content, undefined);
	}

	#replay(content: unknown, localOpMetadata: unknown): void {
		this.verifyCanSubmit();
		try {
			const message = parseChannelConfigurationMessage(content);
			this.options.submit(message, localOpMetadata);
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	/**
	 * Cancels an unsent staged proposal without changing authoritative configuration.
	 */
	public rollback(content: unknown, localOpMetadata: unknown): void {
		try {
			parseChannelConfigurationMessage(content);
			const pending = this.#pending.get(localOpMetadata);
			this.#pending.delete(localOpMetadata);
			pending?.reject(new Error("Channel configuration request was rolled back"));
		} catch (error) {
			this.dispose(error);
			throw error;
		}
	}

	/**
	 * Rejects live promises. Rejection does not assert that uncertain delivery cannot commit.
	 */
	public dispose(
		error: unknown = new Error("Channel configuration controller disposed"),
	): void {
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		this.#disposalError = error;
		for (const pending of this.#pending.values()) {
			pending.reject(error);
		}
		this.#pending.clear();
		this.#listeners.clear();
	}

	/**
	 * Can also be used by the caller to prohibit ordinary submission from configuration callbacks.
	 */
	public verifyCanSubmit(): void {
		this.#verifyNotDisposed();
		assert(!this.#processing, "Cannot submit during a channel configuration callback");
	}

	#verifyNotDisposed(): void {
		if (this.#disposed) {
			throw this.#disposalError;
		}
	}

	#checkOverflow(): void {
		assert(
			this.#snapshot.revision !== Number.MAX_SAFE_INTEGER,
			"Channel configuration revision overflow",
		);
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
		const previous = this.#snapshot;
		this.#snapshot = {
			revision: previous.revision + 1,
			values,
		};
		const change = { ...context, previous, current: this.#snapshot };
		for (const listener of [...this.#listeners]) {
			listener(change);
			if (this.#disposed) {
				throw this.#disposalError;
			}
		}
		return { ...context, status: "applied", current: this.#snapshot };
	}
}
