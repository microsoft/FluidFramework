/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, Deferred } from "@fluidframework/core-utils/internal";

import type {
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IRetriableFailureError,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	SubmitSummaryFailureData,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	SubmitSummaryResult,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	SummarizeResultPart,
} from "../summarizerTypes.js";

import type {
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IAckSummaryResult,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IBroadcastSummaryResult,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	INackSummaryResult,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	ISummarizeResults,
} from "./summaryResultTypes.js";

/**
 * Collects the results and failure telemetry category for one summary attempt.
 */
export class SummarizeResultBuilder {
	/**
	 * The category captured when the attempt fails, before result consumers can observe later cancellation.
	 * Failures without an explicit classification remain errors.
	 */
	public failureCategory: "generic" | "error" = "error";

	public readonly summarySubmitted = new Deferred<
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		SummarizeResultPart<SubmitSummaryResult, SubmitSummaryFailureData>
	>();
	public readonly summaryOpBroadcasted = new Deferred<
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		SummarizeResultPart<IBroadcastSummaryResult>
	>();
	public readonly receivedSummaryAckOrNack = new Deferred<
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		SummarizeResultPart<IAckSummaryResult, INackSummaryResult>
	>();

	/**
	 * Fails one or more of the three results as per the passed params.
	 * If submit fails, all three results fail.
	 * If op broadcast fails, only op broadcast result and ack nack result fails.
	 * If ack nack fails, only ack nack result fails.
	 * @param failureCategory - Telemetry category captured by the generator for this failure.
	 */
	public fail(
		message: string,
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		error: IRetriableFailureError,
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		submitFailureResult?: SubmitSummaryFailureData,
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		nackSummaryResult?: INackSummaryResult,
		failureCategory: "generic" | "error" = "error",
	): void {
		assert(
			!this.receivedSummaryAckOrNack.isCompleted,
			0x25e /* "no reason to call fail if all promises have been completed" */,
		);

		this.failureCategory = failureCategory;

		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		const result: SummarizeResultPart<undefined> = {
			success: false,
			message,
			data: undefined,
			error,
		} as const;

		// Note that if any of these are already resolved, it will be a no-op. For example, if ack nack failed but
		// submit summary and op broadcast has already been resolved as passed, only ack nack result will get modified.
		this.summarySubmitted.resolve({ ...result, data: submitFailureResult });
		this.summaryOpBroadcasted.resolve(result);
		this.receivedSummaryAckOrNack.resolve({ ...result, data: nackSummaryResult });
	}
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	public build(): ISummarizeResults {
		return {
			summarySubmitted: this.summarySubmitted.promise,
			summaryOpBroadcasted: this.summaryOpBroadcasted.promise,
			receivedSummaryAckOrNack: this.receivedSummaryAckOrNack.promise,
		} as const;
	}
}
