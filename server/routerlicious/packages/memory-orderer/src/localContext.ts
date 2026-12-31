/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	IContext,
	IContextErrorData,
	ILogger,
	IQueuedMessage,
} from "@fluidframework/server-services-core";
import { Lumberjack } from "@fluidframework/server-services-telemetry";

/**
 * @internal
 */
export class LocalContext implements IContext {
	constructor(public readonly log: ILogger | undefined) {}

	public checkpoint(queuedMessage: IQueuedMessage) {
		return;
	}

	public error(error: any, errorData: IContextErrorData) {
		const message = `Local lambda error (restart requested: ${errorData.restart}): ${
			error instanceof Error ? error.message : String(error)
		}`;
		if (this.log !== undefined) {
			this.log.error(message, { ...errorData, error });
		} else {
			Lumberjack.error(message, errorData, error);
		}
	}

	public pause(offset: number, reason?: any) {
		return;
	}

	public resume() {
		return;
	}
}
