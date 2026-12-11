/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { isFluidHandle } from "@fluidframework/runtime-utils/internal";

import {
	type ChangeEncodingContext,
	RebaseValidation,
	type RebaseValidationLevel,
} from "../../core/index.js";

import type { ModularChangeset } from "./modularChangeTypes.js";

/**
 * An encoding of a {@link ModularChangeset} which passed encode-output validation,
 * along with the parts of the {@link ChangeEncodingContext} that affect decoding it.
 * @remarks
 * `schema` is omitted because it only affects encoding, and the encoded output is compared directly.
 */
interface ValidatedEncoding {
	level: RebaseValidationLevel;
	readonly originatorId: ChangeEncodingContext["originatorId"];
	readonly revision: ChangeEncodingContext["revision"];
	readonly idCompressor: ChangeEncodingContext["idCompressor"];
	readonly isSummary: ChangeEncodingContext["isSummary"];
	readonly encoded: unknown;
}

/**
 * Remembers which encodings of each {@link ModularChangeset} have already passed encode-output validation.
 * @remarks
 * The same change is often encoded repeatedly with identical results.
 * For example, every commit in the collaboration window is encoded once to compute garbage collection data and again for the summary itself,
 * and both happen for every summary for as long as the commit stays in the collaboration window.
 * Changesets are immutable and decoding is deterministic,
 * so repeating validation at the same or a lower level for an identical encoding in an equivalent context provides no additional coverage.
 *
 * This should only be used from within rebase validation predicates
 * so that it is tree-shaken out of production builds along with the validation itself.
 */
export class EncodeValidationMemo {
	private readonly validated = new WeakMap<ModularChangeset, ValidatedEncoding[]>();

	/**
	 * Runs `validate` unless an identical encoding of `change` in an equivalent context has already passed at the current level or higher.
	 * @param change - The change which was encoded.
	 * @param encoded - The result of encoding `change` with `context`.
	 * @param context - The context `change` was encoded with.
	 * @param validate - Checks that `encoded` is a valid encoding of `change`.
	 * @returns `true` if the encoding is valid, otherwise an error message.
	 */
	public validate(
		change: ModularChangeset,
		encoded: unknown,
		context: ChangeEncodingContext,
		validate: () => true | string,
	): true | string {
		const level = RebaseValidation.currentLevel;
		const entries = this.validated.get(change);
		const match = entries?.find((entry) => matches(entry, encoded, context));
		if (match !== undefined && match.level >= level) {
			return true;
		}
		const result = validate();
		if (result !== true) {
			return result;
		}
		if (match === undefined) {
			const entry: ValidatedEncoding = {
				level,
				originatorId: context.originatorId,
				revision: context.revision,
				idCompressor: context.idCompressor,
				isSummary: context.isSummary,
				// The caller may mutate the encoded output once it is returned, so keep a copy.
				encoded: snapshot(encoded),
			};
			if (entries === undefined) {
				this.validated.set(change, [entry]);
			} else {
				entries.push(entry);
			}
		} else {
			match.level = level;
		}
		return true;
	}
}

function matches(
	entry: ValidatedEncoding,
	encoded: unknown,
	context: ChangeEncodingContext,
): boolean {
	return (
		entry.originatorId === context.originatorId &&
		entry.revision === context.revision &&
		entry.idCompressor === context.idCompressor &&
		entry.isSummary === context.isSummary &&
		isEquivalent(entry.encoded, encoded)
	);
}

function isPlainObject(value: object): boolean {
	const prototype: unknown = Object.getPrototypeOf(value);
	return (prototype === Object.prototype || prototype === null) && !isFluidHandle(value);
}

/**
 * Copies the arrays and plain objects in `value`.
 * Other objects (such as handles) are not copied.
 */
function snapshot(value: unknown): unknown {
	if (typeof value !== "object" || value === null) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(snapshot);
	}
	if (!isPlainObject(value)) {
		return value;
	}
	const result: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		result[key] = snapshot(child);
	}
	return result;
}

/**
 * Compares arrays and plain objects structurally, and everything else (such as handles) by identity.
 */
function isEquivalent(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
		return false;
	}
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		for (let i = 0; i < a.length; i++) {
			if (!isEquivalent(a[i], b[i])) {
				return false;
			}
		}
		return true;
	}
	if (!isPlainObject(a) || !isPlainObject(b)) {
		return false;
	}
	const aRecord = a as Record<string, unknown>;
	const bRecord = b as Record<string, unknown>;
	const keys = Object.keys(aRecord);
	if (keys.length !== Object.keys(bRecord).length) {
		return false;
	}
	for (const key of keys) {
		if (!Object.hasOwn(bRecord, key) || !isEquivalent(aRecord[key], bRecord[key])) {
			return false;
		}
	}
	return true;
}
