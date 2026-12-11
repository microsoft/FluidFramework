/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { fluidHandleSymbol, type IFluidHandle } from "@fluidframework/core-interfaces";
import { MockHandle } from "@fluidframework/test-runtime-utils/internal";

import { type ChangeEncodingContext, RebaseValidation } from "../../../core/index.js";
import type { ModularChangeset } from "../../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules -- Testing an internal helper directly.
import { EncodeValidationMemo } from "../../../feature-libraries/modular-schema/encodeValidationMemo.js";
import { createSnapshotCompressor, mintRevisionTag, testIdCompressor } from "../../utils.js";

import { empty } from "./modularChangesetUtil.js";

type ValidateCall = readonly [ModularChangeset, unknown, ChangeEncodingContext];

/**
 * Stands in for objects, such as handles, which are compared by identity rather than structurally.
 */
class FakeHandle {
	public readonly isFakeHandle = true;
}

describe("EncodeValidationMemo", () => {
	const context: ChangeEncodingContext = {
		originatorId: testIdCompressor.localSessionId,
		revision: mintRevisionTag(),
		idCompressor: testIdCompressor,
		isSummary: true,
	};
	const handle = new FakeHandle();
	const makeEncoded = (): { builds: unknown[]; changes: { a: string }[] } => ({
		builds: [[1, handle]],
		changes: [{ a: "x" }],
	});

	/**
	 * Validates each call with `memo` and returns how many times the validation callback ran.
	 */
	function countValidations(
		memo: EncodeValidationMemo,
		calls: readonly ValidateCall[],
	): number {
		let count = 0;
		for (const [change, encoded, callContext] of calls) {
			const result = memo.validate(change, encoded, callContext, () => {
				count += 1;
				return true;
			});
			assert.equal(result, true);
		}
		return count;
	}

	it("skips revalidating an identical encoding of the same change", () => {
		const change = empty();
		const memo = new EncodeValidationMemo();
		const validations = countValidations(memo, [
			[change, makeEncoded(), context],
			// The schema only affects encoding, so it does not need to match.
			[change, makeEncoded(), { ...context, schema: undefined }],
		]);
		assert.equal(validations, 1);
	});

	it("revalidates when raising the validation level until the stricter check passes", () => {
		const memo = new EncodeValidationMemo();
		const call: ValidateCall = [empty(), makeEncoded(), context];
		RebaseValidation.runWithLevel(RebaseValidation.Level.Cheap, () => {
			assert.equal(countValidations(memo, [call]), 1);
		});
		RebaseValidation.runWithLevel(RebaseValidation.Level.Strict, () => {
			assert.equal(
				memo.validate(...call, () => "strict failure"),
				"strict failure",
			);
			assert.equal(countValidations(memo, [call, call]), 1);
		});
		RebaseValidation.runWithLevel(RebaseValidation.Level.Cheap, () => {
			assert.equal(countValidations(memo, [call]), 0);
		});
	});

	it("revalidates when the change, encoding or decoding context differs", () => {
		const change = empty();
		const memo = new EncodeValidationMemo();
		const differentEncodings: unknown[] = [
			{ builds: [[1, handle]], changes: [{ a: "y" }] },
			{ builds: [[1, new FakeHandle()]], changes: [{ a: "x" }] },
			{ builds: [[1, handle]], changes: [{ a: "x" }], extra: undefined },
			{ builds: [[1, handle]], changes: { 0: { a: "x" }, length: 1 } },
		];
		const differentContexts: ChangeEncodingContext[] = [
			{ ...context, originatorId: createSnapshotCompressor().localSessionId },
			{ ...context, revision: mintRevisionTag() },
			{ ...context, idCompressor: createSnapshotCompressor() },
			{ ...context, isSummary: false },
		];
		const validations = countValidations(memo, [
			[change, makeEncoded(), context],
			[empty(), makeEncoded(), context],
			...differentEncodings.map((encoded): ValidateCall => [change, encoded, context]),
			...differentContexts.map((other): ValidateCall => [change, makeEncoded(), other]),
		]);
		assert.equal(validations, 2 + differentEncodings.length + differentContexts.length);
	});

	it("compares plain-object Fluid handles by identity", () => {
		const target = new MockHandle(0);
		const get = async (): Promise<number> => target.get();
		const makeHandle = () => ({
			get IFluidHandle(): IFluidHandle<number> {
				return this;
			},
			[fluidHandleSymbol]: target[fluidHandleSymbol],
			isAttached: target.isAttached,
			get,
		});
		const change = empty();
		const memo = new EncodeValidationMemo();
		const plainHandle = makeHandle();
		assert.equal(countValidations(memo, [[change, [plainHandle], context]]), 1);
		assert.equal(countValidations(memo, [[change, [plainHandle], context]]), 0);
		assert.equal(countValidations(memo, [[change, [makeHandle()], context]]), 1);
	});

	it("is not affected by mutations of a validated encoding", () => {
		const change = empty();
		const memo = new EncodeValidationMemo();
		const encoded = makeEncoded();
		let validations = countValidations(memo, [[change, encoded, context]]);
		(encoded.changes[0] ?? assert.fail()).a = "y";
		const mutated = makeEncoded();
		(mutated.changes[0] ?? assert.fail()).a = "y";
		validations += countValidations(memo, [[change, mutated, context]]);
		assert.equal(validations, 2);
	});

	it("does not remember failed validations", () => {
		const change = empty();
		const memo = new EncodeValidationMemo();
		let validations = 0;
		for (let i = 0; i < 2; i++) {
			const result = memo.validate(change, makeEncoded(), context, () => {
				validations += 1;
				return "failure";
			});
			assert.equal(result, "failure");
		}
		assert.equal(validations, 2);
	});
});
