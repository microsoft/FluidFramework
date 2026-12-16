/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ReadonlyJsonTypeWith } from "@fluidframework/core-interfaces/internal/exposedUtilityTypes";
import { assert, isObject } from "@fluidframework/core-utils/internal";
import { DataProcessingError } from "@fluidframework/telemetry-utils/internal";

/**
 * JSON values in version 1 of the persisted channel configuration protocol.
 *
 * Keep the persisted format independent of changes to the DDS-facing configuration API.
 * @internal
 */
export type ChannelConfigurationValueV1 = ReadonlyJsonTypeWith<never>;

/**
 * A version 1 configuration property bag.
 * @internal
 */
export interface ChannelConfigurationValuesV1 {
	readonly [key: string]: ChannelConfigurationValueV1;
}

/**
 * The configuration stored with a channel instance's attributes.
 *
 * The version identifies the encoding format. The revision counts accepted replacements,
 * including replacements with unchanged values. It is not the channel's op sequence number.
 * @internal
 */
export interface ChannelConfigurationStateV1 {
	/**
	 * Encoding version, separate from the configuration revision exposed to the DDS.
	 * Change this when the persisted format requires a backward-incompatible change.
	 */
	readonly version: 1;
	readonly revision: number;
	readonly values: ChannelConfigurationValuesV1;
}

/**
 * Proposes a full replacement of a channel's configuration.
 *
 * A matching `expectedRevision` commits immediately when sequenced; an older revision conflicts.
 * This is not an all-client acknowledgment barrier.
 * The README describes a future `accept` action on the sole pending slot, including persistence and reader requirements.
 * @internal
 */
export interface ChannelConfigurationMessageV1 {
	readonly version: 1;
	readonly isChannelConfigurationOp: true;
	readonly type: "set";
	readonly expectedRevision: number;
	readonly values: ChannelConfigurationValuesV1;
}

/**
 * Detects the reserved top-level key without interpreting ordinary DDS payloads.
 * A present but invalid marker must fail validation, not fall through to the DDS.
 */
export function hasChannelConfigurationMarker(value: unknown): boolean {
	return isObject(value) && Object.hasOwn(value, "isChannelConfigurationOp");
}

/**
 * Prevents ordinary ops on participating channels from using the reserved configuration key.
 * Channels that do not opt in retain their ordinary message dispatch.
 */
export function assertOrdinaryChannelMessage(value: unknown): void {
	if (hasChannelConfigurationMarker(value)) {
		throw DataProcessingError.create(
			"Ordinary DDS ops cannot use the reserved isChannelConfigurationOp key",
			"SharedObjectReservedConfigurationKey",
		);
	}
}

/**
 * Rejects invalid revision identities.
 * @internal
 */
export function assertConfigurationRevision(revision: unknown): asserts revision is number {
	assert(
		typeof revision === "number" && revision >= 0 && Number.isSafeInteger(revision),
		0xe8e /* Channel configuration revision must be a non-negative safe integer */,
	);
}

function readRecord(value: unknown): Record<string, unknown> {
	assert(
		isObject(value) && !Array.isArray(value),
		0xe8f /* Channel configuration must use a JSON object */,
	);
	return value as Record<string, unknown>;
}

/**
 * Validates a marked configuration op without interpreting obsolete configuration values.
 * @internal
 */
export function parseChannelConfigurationMessage(
	value: unknown,
): ChannelConfigurationMessageV1 {
	const record = readRecord(value);
	assert(record.version === 1, 0xe90 /* Unsupported channel configuration protocol version */);
	assert(record.type === "set", 0xe91 /* Unsupported channel configuration operation kind */);
	assertConfigurationRevision(record.expectedRevision);
	assert(
		record.isChannelConfigurationOp === true &&
			Object.keys(record).length === 5 &&
			Object.hasOwn(record, "values") &&
			isObject(record.values) &&
			!Array.isArray(record.values),
		0xe92 /* Invalid channel configuration message */,
	);
	return value as ChannelConfigurationMessageV1;
}

/**
 * Reads a version 1 state, allowing additional fields. Reader-specific validation is separate.
 * The reserved future `pending` field is not supported: ignoring it could lose an unfinished pact.
 * @internal
 */
export function parseChannelConfigurationState(value: unknown): ChannelConfigurationStateV1 {
	const record = readRecord(value);
	assert(record.version === 1, 0xe93 /* Invalid channel configuration state version */);
	assert(
		!Object.hasOwn(record, "pending"),
		0xe94 /* Pending channel configuration is not supported */,
	);
	assertConfigurationRevision(record.revision);
	readRecord(record.values);
	return value as ChannelConfigurationStateV1;
}
