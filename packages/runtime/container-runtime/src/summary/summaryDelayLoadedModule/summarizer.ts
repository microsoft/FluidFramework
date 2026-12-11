/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { TypedEventEmitter } from "@fluid-internal/client-utils";
import type {
	ISummarizerEvents,
	SummarizerStopReason,
} from "@fluidframework/container-runtime-definitions/internal";
import type { IFluidHandleContext } from "@fluidframework/core-interfaces/internal";
import { assert, Deferred } from "@fluidframework/core-utils/internal";
import type { ISequencedDocumentMessage } from "@fluidframework/driver-definitions/internal";
import {
	createChildLogger,
	type IFluidErrorBase,
	LoggingError,
	type TelemetryLoggerExt,
	usageError,
	wrapErrorAndLog,
} from "@fluidframework/telemetry-utils/internal";

import { opSize } from "../../opProperties.js";
import type {
	IConnectableRuntime,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IEnqueueSummarizeOptions,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IOnDemandSummarizeOptions,
	ISummarizeHeuristicData,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	ISummarizer,
	ISummarizerInternalsProvider,
	ISummarizerRuntime,
	ISummarizingWarning,
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	IRetriableFailureError,
	ISummaryConfiguration,
} from "../summarizerTypes.js";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { SummaryCollection } from "../summaryCollection.js";

import type { ICancellableSummarizerController } from "./runWhileConnectedCoordinator.js";
import { RunningSummarizer } from "./runningSummarizer.js";
import { SummarizeHeuristicData } from "./summarizerHeuristics.js";
import { SummarizeResultBuilder } from "./summaryResultBuilder.js";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { EnqueueSummarizeResult, ISummarizeResults } from "./summaryResultTypes.js";

/**
 * The maximum number of summarization attempts that will be done by default in case of failures
 * that can be retried.
 */
export const defaultMaxAttempts = 2;
/**
 * The default value for maximum number of summarization attempts that will be done for summarization failures where
 * submit fails and the failure can be retried.
 */
export const defaultMaxAttemptsForSubmitFailures = 5;

export class SummarizingWarning
	extends LoggingError
	implements ISummarizingWarning, IFluidErrorBase
{
	readonly errorType = "summarizingError";
	readonly canRetry = true;

	constructor(
		errorMessage: string,
		readonly logged: boolean = false,
	) {
		super(errorMessage);
	}

	static wrap(
		error: unknown,
		logged: boolean = false,
		logger: TelemetryLoggerExt,
	): SummarizingWarning {
		const newErrorFn = (errMsg: string): SummarizingWarning =>
			new SummarizingWarning(errMsg, logged);
		return wrapErrorAndLog<SummarizingWarning>(error, newErrorFn, logger);
	}
}

export const createSummarizingWarning = (
	errorMessage: string,
	logged: boolean,
): SummarizingWarning => new SummarizingWarning(errorMessage, logged);

/**
 * Summarizer is responsible for coordinating when to generate and send summaries.
 * It is the main entry point for summary work.
 * It is created only by summarizing container (i.e. one with clientType === "summarizer")
 * @internal
 */
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
export class Summarizer extends TypedEventEmitter<ISummarizerEvents> implements ISummarizer {
	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	public get ISummarizer(): this {
		return this;
	}

	private readonly logger: TelemetryLoggerExt;
	private runningSummarizer?: RunningSummarizer;
	private _disposed: boolean = false;
	private starting: boolean = false;

	private readonly stopDeferred = new Deferred<SummarizerStopReason>();

	constructor(
		/**
		 * Reference to runtime that created this object.
		 * i.e. runtime with clientType === "summarizer"
		 */

		private readonly runtime: ISummarizerRuntime,
		private readonly configurationGetter: () => ISummaryConfiguration,
		/**
		 * Represents an object that can generate summary.
		 * In practical terms, it's same runtime (this.runtime) with clientType === "summarizer".
		 */

		private readonly internalsProvider: ISummarizerInternalsProvider,
		handleContext: IFluidHandleContext,
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		public readonly summaryCollection: SummaryCollection,
		private readonly runCoordinatorCreateFn: (
			runtime: IConnectableRuntime,
		) => Promise<ICancellableSummarizerController>,
	) {
		super();
		this.logger = createChildLogger({
			logger: this.runtime.baseLogger,
			namespace: "Summarizer",
		});
		// Observe catch-up ops before run() or summarizeOnDemand() starts the RunningSummarizer.
		this._heuristicData = new SummarizeHeuristicData(
			this.runtime.deltaManager.initialSequenceNumber,
			{
				refSequenceNumber: this.runtime.deltaManager.initialSequenceNumber,
				summaryTime: Date.now(),
			},
		);
		this.runtime.on("op", this.updateHeuristicDataForOp);
	}

	private readonly updateHeuristicDataForOp = (
		op: ISequencedDocumentMessage,
		runtimeMessage?: boolean,
	): void => {
		this._heuristicData.lastOpSequenceNumber = op.sequenceNumber;
		if (runtimeMessage === true) {
			this._heuristicData.numRuntimeOps++;
		} else {
			this._heuristicData.numNonRuntimeOps++;
		}
		this._heuristicData.totalOpsSize += opSize(op);
	};

	public async run(onBehalfOf: string): Promise<SummarizerStopReason> {
		try {
			const stopReason = await this.runCore(onBehalfOf);
			this.emit("summarizerStop", {
				stopReason,
				numUnsummarizedRuntimeOps: this._heuristicData?.numRuntimeOps,
				numUnsummarizedNonRuntimeOps: this._heuristicData?.numNonRuntimeOps,
			});
			return stopReason;
		} catch (error) {
			this.stop("summarizerException");
			this.emit("summarizerStop", {
				stopReason: "summarizerException",
				error,
				numUnsummarizedRuntimeOps: this._heuristicData?.numRuntimeOps,
				numUnsummarizedNonRuntimeOps: this._heuristicData?.numNonRuntimeOps,
			});
			throw SummarizingWarning.wrap(error, false /* logged */, this.logger);
		} finally {
			this.close();
		}
	}

	/**
	 * Stops the summarizer from running.  This will complete
	 * the run promise, and also close the container.
	 * @param reason - reason code for stopping
	 */
	public stop(reason: SummarizerStopReason): void {
		this.stopDeferred.resolve(reason);
	}

	public close(): void {
		// This will result in "summarizerClientDisconnected" stop reason recorded in telemetry,
		// unless stop() was called earlier
		this.dispose();
		this.runtime.disposeFn();
	}

	private async runCore(onBehalfOf: string): Promise<SummarizerStopReason> {
		// Race coordinator creation against a timeout to ensure we don't hang indefinitely
		// if the summarizer container fails to connect.
		let coordinatorTimedOut = false;
		const coordinatorTimeoutMs = 2 * 60 * 1000; // 2 minutes
		// The race timeouts are cleared once settled; a pending timeout would otherwise retain this
		// summarizer (and its runtime) until it fires.
		let coordinatorTimeout: ReturnType<typeof setTimeout> | undefined;
		const coordinatorResult = await Promise.race([
			this.runCoordinatorCreateFn(this.runtime).then((coordinator) => {
				if (coordinatorTimedOut) {
					coordinator.stop("summarizerClientDisconnected");
				}
				return coordinator;
			}),
			new Promise<undefined>((resolve) => {
				coordinatorTimeout = setTimeout(() => {
					coordinatorTimedOut = true;
					resolve(undefined);
				}, coordinatorTimeoutMs);
			}),
		]).finally(() => clearTimeout(coordinatorTimeout));

		// If we timed out before coordinator was created, exit early
		if (coordinatorTimedOut) {
			this.logger.sendTelemetryEvent({
				eventName: "CreateRunCoordinatorTimeout",
				onBehalfOf,
				timeoutMs: coordinatorTimeoutMs,
			});
			return "summarizerClientDisconnected";
		}

		assert(
			coordinatorResult !== undefined,
			0xcd6 /* Expect coordinatorResult to be defined */,
		);
		const runCoordinator = coordinatorResult;

		// Wait for either external signal to cancel, or loss of connectivity.
		const stopP = Promise.race([runCoordinator.waitCancelled, this.stopDeferred.promise]);
		// eslint-disable-next-line no-void
		void stopP.then((reason) => {
			this.logger.sendTelemetryEvent({
				eventName: "StoppingSummarizer",
				onBehalfOf,
				reason,
			});
		});

		if (runCoordinator.cancelled) {
			this.emit("summarizerStartupFailed", {
				reason: await runCoordinator.waitCancelled,
				numUnsummarizedRuntimeOps: this._heuristicData?.numRuntimeOps,
				numUnsummarizedNonRuntimeOps: this._heuristicData?.numNonRuntimeOps,
			});
			return runCoordinator.waitCancelled;
		}

		this.emit("summarizerStart", {
			onBehalfOf,
			numUnsummarizedRuntimeOps: this._heuristicData?.numRuntimeOps,
			numUnsummarizedNonRuntimeOps: this._heuristicData?.numNonRuntimeOps,
		});

		const runningSummarizer = await this.start(onBehalfOf, runCoordinator);

		// Wait for either external signal to cancel, or loss of connectivity.
		const stopReason = await stopP;

		// There are two possible approaches here:
		// 1. Propagate cancellation from this.stopDeferred to runCoordinator. This will ensure that we move to the exit
		//    faster, including breaking out of the RunningSummarizer.trySummarize() faster.
		//    We could create new coordinator and pass it to waitStop() -> trySummarizeOnce("lastSummary") flow.
		//    The con of this approach is that we might cancel active summary, and lastSummary will fail because it
		//    did not wait for ack/nack from previous summary. Plus we disregard any 429 kind of info from service
		//    that way (i.e. trySummarize() loop might have been waiting for 5 min because storage told us so).
		//    In general, it's more wasted resources.
		// 2. We can not do it and make waitStop() do last summary only if there was no active summary. This ensures
		//    that client behaves properly (from server POV) and we do not waste resources. But, it may mean we wait
		//    substantially longer for trySummarize() retries to play out and thus this summary loop may run into
		//    conflict with new summarizer client starting on different client.
		// As of now, #2 is implemented. It's more forward looking, as issue #7279 suggests changing design for new
		// summarizer client to not be created until current summarizer fully moves to exit, and that would reduce
		// cons of #2 substantially.

		// Cleanup after running with a timeout to prevent hanging
		const waitStopPromise = runningSummarizer.waitStop(
			!runCoordinator.cancelled && Summarizer.stopReasonCanRunLastSummary(stopReason),
		);
		const summarizerStopTimeoutMs = 2 * 60 * 1000; // 2 minutes
		let summarizerStopTimeout: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<"timeout">((resolve) => {
			summarizerStopTimeout = setTimeout(() => resolve("timeout"), summarizerStopTimeoutMs);
		});
		const waitStopResult = await Promise.race([waitStopPromise, timeoutPromise]).finally(() =>
			clearTimeout(summarizerStopTimeout),
		);
		if (waitStopResult === "timeout") {
			this.logger.sendTelemetryEvent({
				eventName: "SummarizerStopTimeout",
				onBehalfOf,
				timeoutMs: summarizerStopTimeoutMs,
			});
		}

		// Propagate reason and ensure that if someone is waiting for cancellation token, they are moving to exit
		runCoordinator.stop(stopReason);

		return stopReason;
	}

	/**
	 * Should we try to run a last summary for the given stop reason?
	 * Currently only allows "parentNotConnected"
	 * @param stopReason - SummarizerStopReason
	 * @returns `true` if the stop reason can run a last summary, otherwise `false`.
	 */
	public static stopReasonCanRunLastSummary(stopReason: SummarizerStopReason): boolean {
		return stopReason === "parentNotConnected";
	}

	private readonly _heuristicData: ISummarizeHeuristicData;

	/**
	 * Put the summarizer in a started state, including creating and initializing the RunningSummarizer.
	 * The start request can come either from the SummaryManager (in the auto-summarize case) or from the user
	 * (in the on-demand case).
	 * @param onBehalfOf - ID of the client that requested that the summarizer start
	 * @param runCoordinator - cancellation token
	 * @param configuration - Summary configuration to use when creating the RunningSummarizer.
	 * @returns A promise that is fulfilled when the RunningSummarizer is ready.
	 */
	private async start(
		onBehalfOf: string,

		runCoordinator: ICancellableSummarizerController,
		configuration: ISummaryConfiguration = this.configurationGetter(),
	): Promise<RunningSummarizer> {
		if (this.runningSummarizer) {
			if (this.runningSummarizer.disposed) {
				throw usageError(0xff5 /* Starting a disposed summarizer */);
			}
			return this.runningSummarizer;
		}
		if (this.starting) {
			throw usageError(0xff6 /* Attempting to start a summarizer that is already starting */);
		}
		this.starting = true;
		// Initialize values and first ack (time is not exact)
		this.logger.sendTelemetryEvent({
			eventName: "RunningSummarizer",
			onBehalfOf,
			initSummarySeqNumber: this.runtime.deltaManager.initialSequenceNumber,
			config: JSON.stringify(configuration),
		});

		// Summarizing container ID (with clientType === "summarizer")
		const clientId = this.runtime.clientId;
		if (clientId === undefined) {
			throw usageError(0xff7 /* clientId should be defined if connected. */);
		}

		// Start the scheduling clock when summarization starts, preserving the catch-up counts.
		this._heuristicData.updateWithLastSummaryAckInfo({
			...this._heuristicData.lastSuccessfulSummary,
			summaryTime: Date.now(),
		});

		const runningSummarizer = await RunningSummarizer.start(
			this.logger,
			this.summaryCollection.createWatcher(clientId),
			configuration,
			async (...args) => this.internalsProvider.submitSummary(...args), // submitSummaryCallback
			async (...args) => this.internalsProvider.refreshLatestSummaryAck(...args), // refreshLatestSummaryAckCallback
			this._heuristicData,
			this.summaryCollection,
			runCoordinator /* cancellationToken */,
			(reason) => runCoordinator.stop(reason) /* stopSummarizerCallback */,
			this.runtime,
		);
		this.runningSummarizer = runningSummarizer;
		this.setupForwardedEvents(runningSummarizer);
		this.starting = false;
		return runningSummarizer;
	}

	/**
	 * Disposes of resources after running.  This cleanup will
	 * clear any outstanding timers and reset some of the state
	 * properties.
	 * Called by ContainerRuntime when it is disposed, as well as at the end the run().
	 */
	public dispose(): void {
		// Given that the call can come from own ContainerRuntime, ensure that we stop all the processes.
		this.stop("summarizerClientDisconnected");

		this._disposed = true;
		this.runtime.off("op", this.updateHeuristicDataForOp);
		if (this.runningSummarizer) {
			this.cleanupForwardedEvents();
			this.runningSummarizer.dispose();
			this.runningSummarizer = undefined;
		}
	}

	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	public summarizeOnDemand(options: IOnDemandSummarizeOptions): ISummarizeResults {
		try {
			if (this._disposed || this.runningSummarizer?.disposed === true) {
				throw usageError(0xff8 /* Summarizer is already disposed. */);
			}
			if (
				this.runtime.summarizerClientId !== undefined &&
				this.runtime.summarizerClientId !== this.runtime.clientId
			) {
				// If there is an elected summarizer, and it's not this one, don't allow on-demand summary.
				// This is to prevent the on-demand summary and heuristic-based summary from stepping on
				// each other.
				throw usageError(
					0xff9 /* On-demand summary attempted while an elected summarizer is present */,
				);
			}
			const builder = new SummarizeResultBuilder();
			if (this.runningSummarizer) {
				// Summarizer is already running. Go ahead and start.
				return this.runningSummarizer.summarizeOnDemand(options, builder);
			}

			// Summarizer isn't running, so we need to start it, which is an async operation.
			// Manage the promise related to creating the cancellation token here.
			// The promises related to starting, summarizing,
			// and submitting are communicated to the caller through the results builder.
			const coordinatorCreateP = this.runCoordinatorCreateFn(this.runtime);

			coordinatorCreateP
				.then((runCoordinator) => {
					// A fresh on-demand summarizer must not start a competing heuristic summary,
					// either during startup catch-up or while processing the requested summary.
					const configuration = this.configurationGetter();
					const onDemandConfiguration: ISummaryConfiguration =
						configuration.state === "enabled"
							? { ...configuration, state: "summaryOnRequest" }
							: configuration;
					// Successfully created the cancellation token. Start the summarizer.
					const startP = this.start(
						// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
						this.runtime.clientId!,
						runCoordinator,
						onDemandConfiguration,
					);
					startP
						.then(async (runningSummarizer) => {
							// Successfully started the summarizer. Run it.
							runningSummarizer.summarizeOnDemand(options, builder);
							// Wait for a command to stop or loss of connectivity before tearing down the summarizer and client.
							const stopReason = await Promise.race([
								this.stopDeferred.promise,
								runCoordinator.waitCancelled,
							]);
							await runningSummarizer.waitStop(false);
							runCoordinator.stop(stopReason);
							this.close();
						})
						// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
						.catch((error: IRetriableFailureError) => {
							builder.fail("Failed to start summarizer", error);
						});
				})
				// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
				.catch((error: IRetriableFailureError) => {
					builder.fail("Failed to create cancellation token", error);
				});

			return builder.build();
		} catch (error) {
			throw SummarizingWarning.wrap(error, false /* logged */, this.logger);
		}
	}

	// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
	public enqueueSummarize(options: IEnqueueSummarizeOptions): EnqueueSummarizeResult {
		if (
			this._disposed ||
			this.runningSummarizer === undefined ||
			this.runningSummarizer.disposed
		) {
			throw usageError(0xffa /* Summarizer is not running or already disposed. */);
		}
		return this.runningSummarizer.enqueueSummarize(options);
	}

	public recordSummaryAttempt?(summaryRefSeqNum?: number): void {
		this._heuristicData?.recordAttempt(summaryRefSeqNum);
	}

	private readonly forwardedEventsCleanup: (() => void)[] = [];

	private setupForwardedEvents(runningSummarizer: RunningSummarizer): void {
		for (const event of [
			"summarize",
			"summarizeAllAttemptsFailed",
			"summarizeTimeout",
		] as const) {
			const listener = (...args: unknown[]): void => {
				this.emit(event, ...args);
			};
			runningSummarizer.on(event, listener);
			this.forwardedEventsCleanup.push(() => runningSummarizer.off(event, listener));
		}
	}

	private cleanupForwardedEvents(): void {
		for (const cleanup of this.forwardedEventsCleanup) {
			cleanup();
		}
		this.forwardedEventsCleanup.length = 0;
	}
}
