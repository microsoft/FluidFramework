/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { TypedEventEmitter } from "@fluid-internal/client-utils";
import type { ISummarizerEvents } from "@fluidframework/container-runtime-definitions/internal";
import { assert, type IPromiseTimer, Timer } from "@fluidframework/core-utils/internal";
import { DriverErrorTypes, MessageType } from "@fluidframework/driver-definitions/internal";
import { getRetryDelaySecondsFromError } from "@fluidframework/driver-utils/internal";
import { TelemetryContext } from "@fluidframework/runtime-utils/internal";
import {
	isFluidError,
	PerformanceEvent,
	type TelemetryLoggerExt,
	wrapError,
} from "@fluidframework/telemetry-utils/internal";

import type {
	IRefreshSummaryAckOptions,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IRetriableFailureError,
	ISubmitSummaryOptions,
	ISummarizeHeuristicData,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	SubmitSummaryFailureData,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	SubmitSummaryResult,
	SummaryGeneratorTelemetry,
} from "../summarizerTypes.js";
import {
	RetriableSummaryError,
	getFailMessage,
	raceTimer,
	type SummarizeErrorCode,
} from "../summarizerUtils.js";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { IClientSummaryWatcher } from "../summaryCollection.js";

import { SummarizeResultBuilder } from "./summaryResultBuilder.js";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { INackSummaryResult, ISummarizeResults } from "./summaryResultTypes.js";

// Send some telemetry if generate summary takes too long
const maxSummarizeTimeoutTime = 20000; // 20 sec
const maxSummarizeTimeoutCount = 5; // Double and resend 5 times

// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
type SubmitSummary = (options: ISubmitSummaryOptions) => Promise<SubmitSummaryResult>;
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
type SummaryWatcher = Pick<IClientSummaryWatcher, "watchSummary">;

/**
 * This class generates and tracks a summary attempt.
 */
export class SummaryGenerator extends TypedEventEmitter<ISummarizerEvents> {
	readonly #summarizeTimer: Timer;
	#activeTelemetryContext?: TelemetryContext;
	readonly #pendingAckTimer: IPromiseTimer;
	readonly #heuristicData: ISummarizeHeuristicData;
	readonly #successfulSummaryCallback: () => void;
	readonly #submitSummaryCallback: SubmitSummary;
	readonly #summaryWatcher: SummaryWatcher;
	readonly #refreshLatestSummaryCallback: (
		options: IRefreshSummaryAckOptions,
	) => Promise<void>;
	readonly #logger: TelemetryLoggerExt;

	constructor(
		pendingAckTimer: IPromiseTimer,
		heuristicData: ISummarizeHeuristicData,
		submitSummaryCallback: SubmitSummary,
		successfulSummaryCallback: () => void,
		refreshLatestSummaryCallback: (options: IRefreshSummaryAckOptions) => Promise<void>,
		summaryWatcher: SummaryWatcher,
		logger: TelemetryLoggerExt,
	) {
		super();
		this.#submitSummaryCallback = submitSummaryCallback;
		this.#summaryWatcher = summaryWatcher;
		this.#pendingAckTimer = pendingAckTimer;
		this.#heuristicData = heuristicData;
		this.#successfulSummaryCallback = successfulSummaryCallback;
		this.#refreshLatestSummaryCallback = refreshLatestSummaryCallback;
		this.#logger = logger;
		this.#summarizeTimer = new Timer(maxSummarizeTimeoutTime, () =>
			this.#summarizeTimerHandler(maxSummarizeTimeoutTime, 1),
		);
	}

	/**
	 * Generates summary and listens for broadcast and ack/nack.
	 * Returns true for ack, false for nack, and undefined for failure or timeout.
	 * @param summaryOptions - options controlling how the summary is generated or submitted.
	 * @param resultsBuilder - optional, result builder to use to build pass or fail result.
	 */
	public summarize(
		summaryOptions: ISubmitSummaryOptions,
		resultsBuilder = new SummarizeResultBuilder(),
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	): ISummarizeResults {
		this.#summarizeCore(summaryOptions, resultsBuilder).catch(
			// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
			(error: IRetriableFailureError) => {
				const message = "UnexpectedSummarizeError";
				summaryOptions.summaryLogger.sendErrorEvent({ eventName: message }, error);
				resultsBuilder.fail(message, error);
			},
		);

		return resultsBuilder.build();
	}

	async #summarizeCore(
		submitSummaryOptions: ISubmitSummaryOptions,
		resultsBuilder: SummarizeResultBuilder,
	): Promise<void> {
		const {
			summaryLogger,
			cancellationToken,
			telemetryContext = new TelemetryContext(),
			...summarizeOptions
		} = submitSummaryOptions;

		telemetryContext.setCurrentSummarizeStep("submitSummary");
		const submitOptions = { ...submitSummaryOptions, telemetryContext };
		this.#activeTelemetryContext = telemetryContext;

		// Note: timeSinceLastAttempt and timeSinceLastSummary for the
		// first summary are basically the time since the summarizer was loaded.
		const timeSinceLastAttempt = Date.now() - this.#heuristicData.lastAttempt.summaryTime;
		const timeSinceLastSummary =
			Date.now() - this.#heuristicData.lastSuccessfulSummary.summaryTime;
		let summarizeTelemetryProps: SummaryGeneratorTelemetry = {
			...summarizeOptions,
			fullTree: summarizeOptions.fullTree ?? false,
			timeSinceLastAttempt,
			timeSinceLastSummary,
			nonRuntimeOpsSinceLastSummary: this.#heuristicData.numNonRuntimeOps,
			runtimeOpsSinceLastSummary: this.#heuristicData.numRuntimeOps,
		};

		const summarizeEvent = PerformanceEvent.start(
			summaryLogger,
			{
				eventName: "Summarize",
				...summarizeTelemetryProps,
			},
			{ start: true, end: true, cancel: "generic" },
		);

		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		let summaryData: SubmitSummaryResult | undefined;

		/**
		 * Summarization can fail during submit, during op broadcast or during nack.
		 * For submit failures, submitFailureResult should be provided. For nack failures, nackSummaryResult should
		 * be provided. For op broadcast failures, only errors / properties should be provided.
		 */
		const summaryFail = (
			errorCode: SummarizeErrorCode,
			// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
			error: IRetriableFailureError,
			properties?: SummaryGeneratorTelemetry,
			// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
			submitFailureResult?: SubmitSummaryFailureData,
			// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
			nackSummaryResult?: INackSummaryResult,
		): void => {
			// Report any failure as an error unless it was due to cancellation (like "disconnected" error)
			// If failure happened on upload, we may not yet realized that socket disconnected, so check
			// offlineError too.
			const category =
				cancellationToken.cancelled ||
				(isFluidError(error) && error?.errorType === DriverErrorTypes.offlineError)
					? "generic"
					: "error";

			const reason = getFailMessage(errorCode);
			summarizeEvent.cancel(
				{
					...properties,
					reason,
					category,
					retryAfterSeconds: error.retryAfterSeconds,
				},
				error,
			); // disconnect & summaryAckTimeout do not have proper error.

			resultsBuilder.fail(reason, error, submitFailureResult, nackSummaryResult, category);
		};

		// Wait to generate and send summary
		this.#summarizeTimer.start();
		try {
			telemetryContext.setCurrentSummarizeStep("generateSummary");
			// Need to save refSeqNum before we record new attempt (happens as part of submitSummaryCallback)
			const lastAttemptRefSeqNum = this.#heuristicData.lastAttempt.refSequenceNumber;

			summaryData = await this.#submitSummaryCallback(submitOptions);
			telemetryContext.setCurrentSummarizeStep("submitSummaryOp");

			// Cumulatively add telemetry properties based on how far generateSummary went.
			const referenceSequenceNumber = summaryData.referenceSequenceNumber;
			summarizeTelemetryProps = {
				...summarizeTelemetryProps,
				referenceSequenceNumber,
				minimumSequenceNumber: summaryData.minimumSequenceNumber,
				opsSinceLastAttempt: referenceSequenceNumber - lastAttemptRefSeqNum,
				opsSinceLastSummary:
					referenceSequenceNumber -
					this.#heuristicData.lastSuccessfulSummary.refSequenceNumber,
				stage: summaryData.stage,
			};
			summarizeTelemetryProps = this.#addSummaryDataToTelemetryProps(
				summaryData,
				summarizeTelemetryProps,
			);

			if (summaryData.stage !== "submit") {
				const errorCode: SummarizeErrorCode = "submitSummaryFailure";
				const retriableError =
					summaryData.error ?? new RetriableSummaryError(getFailMessage(errorCode));
				return summaryFail(errorCode, retriableError, summarizeTelemetryProps, {
					stage: summaryData.stage,
				});
			}

			/**
			 * With incremental summaries, if the full tree was not summarized, only data stores that changed should
			 * be summarized. A data store is considered changed if either or both of the following is true:
			 * - It has received an op.
			 * - Its reference state changed, i.e., it went from referenced to unreferenced or vice-versa.
			 *
			 * In the extreme case, every op can be for a different data store and each op can result in the reference
			 * state change of multiple data stores. So, the total number of data stores that are summarized should not
			 * exceed the number of ops since last summary + number of data store whose reference state changed.
			 */
			if (submitSummaryOptions.fullTree !== true) {
				telemetryContext.setCurrentSummarizeStep("watchSummary");
				const { summarizedDataStoreCount, gcStateUpdatedDataStoreCount = 0 } =
					summaryData.summaryStats;
				if (
					// Sequence gaps cannot recover missing logical op counts: grouped ops share sequence
					// numbers. Only validate when the counts cover all ops since the acknowledged baseline.
					!this.#heuristicData.hasMissingOpData &&
					summarizedDataStoreCount >
						gcStateUpdatedDataStoreCount + this.#heuristicData.opsSinceLastSummary
				) {
					summaryLogger.sendErrorEvent({
						eventName: "IncrementalSummaryViolation",
						summarizedDataStoreCount,
						gcStateUpdatedDataStoreCount,
						opsSinceLastSummary: this.#heuristicData.opsSinceLastSummary,
					});
				}
			}

			// Log event here on summary success only, as Summarize_cancel duplicates failure logging.
			summarizeEvent.reportEvent("generate", { ...summarizeTelemetryProps });
			resultsBuilder.summarySubmitted.resolve({ success: true, data: summaryData });
		} catch (error) {
			return summaryFail(
				"submitSummaryFailure",
				wrapError(
					error,
					(message) =>
						new RetriableSummaryError(message, getRetryDelaySecondsFromError(error)),
				),
				undefined /* properties */,
				{
					stage: "unknown",
				},
			);
		} finally {
			if (summaryData === undefined) {
				this.#heuristicData.recordAttempt();
			}
			this.#summarizeTimer.clear();
		}

		telemetryContext.setCurrentSummarizeStep("waitForSummaryAck");

		try {
			const pendingTimeoutP = this.#pendingAckTimer.start();
			const summary = this.#summaryWatcher.watchSummary(summaryData.clientSequenceNumber);

			// Wait for broadcast
			const waitBroadcastResult = await raceTimer(
				summary.waitBroadcast(),
				pendingTimeoutP,
				cancellationToken,
			);
			if (waitBroadcastResult.result === "cancelled") {
				const errorCode: SummarizeErrorCode = "disconnect";
				return summaryFail(errorCode, new RetriableSummaryError(getFailMessage(errorCode)));
			}
			if (waitBroadcastResult.result !== "done") {
				// The summary op may not have been received within the timeout due to a transient error. So,
				// fail with a retriable error to re-attempt the summary if possible.
				const errorCode: SummarizeErrorCode = "summaryOpWaitTimeout";
				return summaryFail(
					errorCode,
					new RetriableSummaryError(getFailMessage(errorCode), 0 /* retryAfterSeconds */),
				);
			}
			const summarizeOp = waitBroadcastResult.value;

			const broadcastDuration = Date.now() - this.#heuristicData.lastAttempt.summaryTime;
			resultsBuilder.summaryOpBroadcasted.resolve({
				success: true,
				data: { summarizeOp, broadcastDuration },
			});

			this.#heuristicData.lastAttempt.summarySequenceNumber = summarizeOp.sequenceNumber;
			summaryLogger.sendTelemetryEvent({
				eventName: "Summarize_Op",
				duration: broadcastDuration,
				referenceSequenceNumber: summarizeOp.referenceSequenceNumber,
				summarySequenceNumber: summarizeOp.sequenceNumber,
				handle: summarizeOp.contents.handle,
			});

			// Wait for ack/nack
			const waitAckNackResult = await raceTimer(
				summary.waitAckNack(),
				pendingTimeoutP,
				cancellationToken,
			);
			if (waitAckNackResult.result === "cancelled") {
				const errorCode: SummarizeErrorCode = "disconnect";
				return summaryFail(errorCode, new RetriableSummaryError(getFailMessage(errorCode)));
			}
			if (waitAckNackResult.result !== "done") {
				const errorCode: SummarizeErrorCode = "summaryAckWaitTimeout";
				// The summary ack may not have been received within the timeout due to a transient error. So,
				// fail with a retriable error to re-attempt the summary if possible.
				return summaryFail(
					errorCode,
					new RetriableSummaryError(getFailMessage(errorCode), 0 /* retryAfterSeconds */),
				);
			}
			const ackNackOp = waitAckNackResult.value;
			this.#pendingAckTimer.clear();

			// Update for success/failure
			const ackNackDuration = Date.now() - this.#heuristicData.lastAttempt.summaryTime;

			// adding new properties
			summarizeTelemetryProps = {
				ackWaitDuration: ackNackDuration,
				ackNackSequenceNumber: ackNackOp.sequenceNumber,
				summarySequenceNumber: ackNackOp.contents.summaryProposal.summarySequenceNumber,
				...summarizeTelemetryProps,
			};
			if (ackNackOp.type === MessageType.SummaryAck) {
				telemetryContext.setCurrentSummarizeStep("ackReceived");
				this.#heuristicData.markLastAttemptAsSuccessful();
				this.#successfulSummaryCallback();
				summarizeEvent.end({
					...summarizeTelemetryProps,
					handle: ackNackOp.contents.handle,
				});
				// This processes the summary ack of the successful summary. This is so that the next summary does not
				// start before the ack of the previous summary is processed.
				await this.#refreshLatestSummaryCallback({
					proposalHandle: summarizeOp.contents.handle,
					ackHandle: ackNackOp.contents.handle,
					summaryRefSeq: summarizeOp.referenceSequenceNumber,
					summaryLogger,
				});
				resultsBuilder.receivedSummaryAckOrNack.resolve({
					success: true,
					data: {
						summaryAckOp: ackNackOp,
						ackNackDuration,
					},
				});
			} else {
				// Check for retryDelay in summaryNack response.
				assert(ackNackOp.type === MessageType.SummaryNack, 0x274 /* "type check" */);
				telemetryContext.setCurrentSummarizeStep("nackReceived");
				const summaryNack = ackNackOp.contents;
				const errorMessage = summaryNack?.message;
				const retryAfterSeconds = summaryNack?.retryAfter;

				const errorCode: SummarizeErrorCode = "summaryNack";

				// pre-0.58 error message prefix: summaryNack
				const error = new RetriableSummaryError(getFailMessage(errorCode), retryAfterSeconds, {
					errorMessage,
				});

				assert(
					getRetryDelaySecondsFromError(error) === retryAfterSeconds,
					0x25f /* "retryAfterSeconds" */,
				);
				// This will only set resultsBuilder.receivedSummaryAckOrNack, as other promises are already set.
				return summaryFail(
					errorCode,
					error,
					{ ...summarizeTelemetryProps, nackRetryAfter: retryAfterSeconds },
					undefined /* submitFailureResult */,
					{ summaryNackOp: ackNackOp, ackNackDuration },
				);
			}
		} finally {
			this.#pendingAckTimer.clear();
			this.#activeTelemetryContext = undefined;
		}
	}

	#addSummaryDataToTelemetryProps(
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		summaryData: SubmitSummaryResult,
		initialProps: SummaryGeneratorTelemetry,
	): SummaryGeneratorTelemetry {
		switch (summaryData.stage) {
			case "base": {
				return initialProps;
			}

			case "generate": {
				return {
					...initialProps,
					...summaryData.summaryStats,
					generateDuration: summaryData.generateDuration,
				};
			}

			case "upload": {
				return {
					...initialProps,
					...summaryData.summaryStats,
					generateDuration: summaryData.generateDuration,
					handle: summaryData.handle,
					uploadDuration: summaryData.uploadDuration,
				};
			}

			case "submit": {
				return {
					...initialProps,
					...summaryData.summaryStats,
					generateDuration: summaryData.generateDuration,
					handle: summaryData.handle,
					uploadDuration: summaryData.uploadDuration,
					clientSequenceNumber: summaryData.clientSequenceNumber,
					hasMissingOpData: this.#heuristicData.hasMissingOpData,
					opsSizesSinceLastSummary: this.#heuristicData.totalOpsSize,
				};
			}

			default: {
				assert(true, 0x397 /* Unexpected summary stage */);
			}
		}

		return initialProps;
	}

	#summarizeTimerHandler(time: number, count: number): void {
		this.#logger.sendPerformanceEvent({
			eventName: "SummarizeTimeout",
			timeoutTime: time,
			timeoutCount: count,
			currentSummarizeStep: this.#activeTelemetryContext?.getCurrentSummarizeStep(),
		});
		this.emit("summarizeTimeout", {
			timeoutCount: count,
			currentSummarizeStep: this.#activeTelemetryContext?.getCurrentSummarizeStep(),
			numUnsummarizedRuntimeOps: this.#heuristicData.numRuntimeOps,
			numUnsummarizedNonRuntimeOps: this.#heuristicData.numNonRuntimeOps,
		});
		if (count < maxSummarizeTimeoutCount) {
			// Double and start a new timer
			const nextTime = time * 2;
			this.#summarizeTimer.start(nextTime, () =>
				this.#summarizeTimerHandler(nextTime, count + 1),
			);
		}
	}

	public dispose(): void {
		this.#summarizeTimer.clear();
		this.#activeTelemetryContext = undefined;
	}
}
