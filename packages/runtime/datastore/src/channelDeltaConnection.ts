/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type {
	IDeltaConnection,
	IDeltaHandler,
} from "@fluidframework/datastore-definitions/internal";
import type {
	IRuntimeMessageCollection,
	IRuntimeMessagesContent,
} from "@fluidframework/runtime-definitions/internal";
import { DataProcessingError } from "@fluidframework/telemetry-utils/internal";

const stashedOpMetadataMark = Symbol();

type StashedOpMetadata = { contents: unknown; metadata: unknown }[] &
	Record<typeof stashedOpMetadataMark, typeof stashedOpMetadataMark>;

function createStashedOpMetadata(): StashedOpMetadata {
	const arr = [];
	Object.defineProperty(arr, stashedOpMetadataMark, {
		value: stashedOpMetadataMark,
		writable: false,
		enumerable: true,
	});
	return arr as unknown as StashedOpMetadata;
}

function isStashedOpMetadata(md: unknown): md is StashedOpMetadata {
	return (
		Array.isArray(md) &&
		stashedOpMetadataMark in md &&
		md[stashedOpMetadataMark] === stashedOpMetadataMark
	);
}

function processWithStashedOpMetadataHandling(
	content: unknown,
	localOpMetaData: unknown,
	func: (contents: unknown, metadata: unknown) => void,
): void {
	if (isStashedOpMetadata(localOpMetaData)) {
		for (const { contents, metadata } of localOpMetaData) func(contents, metadata);
	} else {
		func(content, localOpMetaData);
	}
}

function getContentsWithStashedOpHandling(
	messagesContent: readonly IRuntimeMessagesContent[],
): IRuntimeMessagesContent[] {
	const newMessageContents: IRuntimeMessagesContent[] = [];
	for (const messageContent of messagesContent) {
		if (isStashedOpMetadata(messageContent.localOpMetadata)) {
			for (const { contents, metadata } of messageContent.localOpMetadata) {
				newMessageContents.push({
					contents,
					localOpMetadata: metadata,
					clientSequenceNumber: messageContent.clientSequenceNumber,
				});
			}
		} else {
			newMessageContents.push(messageContent);
		}
	}
	return newMessageContents;
}

export class ChannelDeltaConnection implements IDeltaConnection {
	#attachedHandler: IDeltaHandler | undefined;
	#stashedOpMd: StashedOpMetadata | undefined;

	/**
	 * The delta handler attached to this connection.
	 * @privateRemarks Kept as a TypeScript `private` getter because using a native JavaScript `#handler` getter slowed message dispatch in Chromium and Firefox.
	 */
	private get handler(): IDeltaHandler {
		assert(!!this.#attachedHandler, 0x177 /* "Missing delta handler" */);
		return this.#attachedHandler;
	}
	public get connected(): boolean {
		return this.#connected;
	}
	#connected: boolean;
	readonly #submitFn: (content: unknown, localOpMetadata: unknown) => void;
	readonly #isAttachedAndVisible: () => boolean;

	constructor(
		_connected: boolean,
		submitFn: (content: unknown, localOpMetadata: unknown) => void,
		public readonly dirty: () => void,
		isAttachedAndVisible: () => boolean,
	) {
		this.#connected = _connected;
		this.#submitFn = submitFn;
		this.#isAttachedAndVisible = isAttachedAndVisible;
	}

	public attach(handler: IDeltaHandler): void {
		assert(this.#attachedHandler === undefined, 0x178 /* "Missing delta handler on attach" */);
		this.#attachedHandler = handler;
	}

	public setConnectionState(connected: boolean): void {
		this.#connected = connected;
		this.handler.setConnectionState(connected);
	}

	public processMessages(messageCollection: IRuntimeMessageCollection): void {
		// catches as data processing error whether or not they come from async pending queues
		try {
			const newMessagesContent = getContentsWithStashedOpHandling(
				messageCollection.messagesContent,
			);
			this.handler.processMessages({
				...messageCollection,
				messagesContent: newMessagesContent,
			});
		} catch (error) {
			throw DataProcessingError.wrapIfUnrecognized(
				error,
				"channelDeltaConnectionFailedToProcessMessages",
				messageCollection.envelope,
			);
		}
	}

	public reSubmit(content: unknown, localOpMetadata: unknown, squash: boolean): void {
		processWithStashedOpMetadataHandling(content, localOpMetadata, (contents, metadata) =>
			this.handler.reSubmit(contents, metadata, squash),
		);
	}

	public rollback(content: unknown, localOpMetadata: unknown): void {
		if (this.handler.rollback === undefined) {
			throw new Error("Handler doesn't support rollback");
		}
		processWithStashedOpMetadataHandling(
			content,
			localOpMetadata,
			this.handler.rollback.bind(this.handler),
		);
	}

	public applyStashedOp(content: unknown): unknown {
		try {
			this.#stashedOpMd = this.#isAttachedAndVisible() ? createStashedOpMetadata() : undefined;
			this.handler.applyStashedOp(content);
			return this.#stashedOpMd;
		} finally {
			this.#stashedOpMd = undefined;
		}
	}

	public submit(contents: unknown, metadata: unknown): void {
		if (this.#stashedOpMd === undefined) {
			this.#submitFn(contents, metadata);
		} else {
			this.#stashedOpMd.push({ contents, metadata });
		}
	}
}
