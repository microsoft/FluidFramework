/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { performanceNow } from "@fluid-internal/client-utils";
import { Deferred } from "@fluidframework/core-utils/internal";
import type {
	IDocumentDeltaStorageService,
	IStream,
	ISequencedDocumentMessage,
} from "@fluidframework/driver-definitions/internal";
import {
	calculateMaxWaitTime,
	createGenericNetworkError,
} from "@fluidframework/driver-utils/internal";
import type { IDatabaseManager } from "@fluidframework/server-services-core";

import { pkgVersion } from "./packageVersion.js";

const initialRetryDelayMs = 50;

async function untilAborted<T>(
	pending: Promise<T>,
	signal?: AbortSignal,
): Promise<T | undefined> {
	if (signal === undefined) {
		return pending;
	}
	const cancelled = new Deferred<undefined>();
	const onAbort = (): void => cancelled.resolve(undefined);
	signal.addEventListener("abort", onAbort);
	if (signal.aborted) {
		onAbort();
	}
	try {
		return await Promise.race([pending, cancelled.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

async function* fetchBatches(
	get: (from: number) => Promise<ISequencedDocumentMessage[]>,
	from: number,
	requiredTo: number | undefined,
	signal?: AbortSignal,
): AsyncGenerator<ISequencedDocumentMessage[]> {
	// Sequence zero describes the initial state, not an op that storage can return.
	let next = requiredTo === undefined ? from : Math.max(1, from);
	let missingSince: number | undefined;
	let delayMs = initialRetryDelayMs;
	while (signal?.aborted !== true && (requiredTo === undefined || next < requiredTo)) {
		const messages = await untilAborted(get(next), signal);
		if (messages === undefined || signal?.aborted) {
			return;
		}
		if (requiredTo === undefined) {
			if (messages.length > 0) {
				yield messages;
			}
			return;
		}

		// Retry only the missing suffix, even if storage returns older rows.
		const start = messages.findIndex((op) => op.sequenceNumber === next);
		if (start !== -1) {
			let end = start;
			while (next < requiredTo && messages[end]?.sequenceNumber === next) {
				// Keep equal sequence numbers together so the loader can detect conflicting ops.
				do {
					end++;
				} while (messages[end]?.sequenceNumber === next);
				next++;
			}
			yield start === 0 && end === messages.length ? messages : messages.slice(start, end);
			missingSince = undefined;
			delayMs = initialRetryDelayMs;
			continue;
		}

		const now = performanceNow();
		missingSince ??= now;
		if (now - missingSince > 30_000) {
			throw createGenericNetworkError(
				"Failed to retrieve ops from storage (Too Many Retries)",
				{ canRetry: false },
				{
					driverVersion: pkgVersion,
					from: next,
					to: requiredTo,
					opsFetchFailure: "tooManyRetries",
				},
			);
		}
		delayMs = calculateMaxWaitTime(delayMs, undefined);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await untilAborted(
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, delayMs);
				}),
				signal,
			);
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * Provides access to the underlying delta storage on the server for local driver.
 * @internal
 */
export class LocalDeltaStorageService implements IDocumentDeltaStorageService {
	constructor(
		private readonly tenantId: string,
		private readonly id: string,
		private readonly databaseManager: IDatabaseManager,
	) {}

	public fetchMessages(
		from: number,
		to: number | undefined,
		abortSignal?: AbortSignal,
		cachedOnly?: boolean,
	): IStream<ISequencedDocumentMessage[]> {
		const batches = fetchBatches(
			async (next) => this.getCore(next, to, abortSignal),
			from,
			cachedOnly === true ? undefined : to,
			abortSignal,
		);
		return {
			read: async () => {
				const batch = await batches.next();
				return batch.done === true || abortSignal?.aborted === true
					? { done: true }
					: { done: false, value: batch.value };
			},
		};
	}

	private async getCore(
		from: number,
		to?: number,
		abortSignal?: AbortSignal,
	): Promise<ISequencedDocumentMessage[]> {
		const query = { documentId: this.id, tenantId: this.tenantId };
		query["operation.sequenceNumber"] = {};
		query["operation.sequenceNumber"].$gt = from - 1; // from is inclusive

		// This looks like a bug. It used to work without setting $lt key. Now it does not
		// Need follow up
		query["operation.sequenceNumber"].$lt = to ?? Number.MAX_SAFE_INTEGER;

		const allDeltas = await this.databaseManager.getDeltaCollection(this.tenantId, this.id);
		if (abortSignal?.aborted === true) {
			return [];
		}
		const dbDeltas = await allDeltas.find(query, { "operation.sequenceNumber": 1 });
		const messages = dbDeltas.map((delta) => delta.operation);
		return messages;
	}
}
