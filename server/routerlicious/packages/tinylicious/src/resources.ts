/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// import * as services from "@fluidframework/server-services";
// eslint-disable-next-line import-x/no-deprecated
import type { TypedEventEmitter } from "@fluidframework/common-utils";
import type { ICollaborationSessionEvents } from "@fluidframework/server-lambdas";
import type { LocalOrdererManager } from "@fluidframework/server-local-server";
import type * as core from "@fluidframework/server-services-core";
import { Lumberjack } from "@fluidframework/server-services-telemetry";
import type { Provider } from "nconf";

import { getCloseTimeoutMs, withTimeout } from "./utils";

export class TinyliciousResources implements core.IResources {
	constructor(
		public config: Provider,
		public orderManager: LocalOrdererManager,
		public tenantManager: core.ITenantManager,
		public storage: core.IDocumentStorage,
		public mongoManager: core.MongoManager,
		public port: any,
		public webServerFactory: core.IWebServerFactory,
		// eslint-disable-next-line import-x/no-deprecated
		public collaborationSessionEventEmitter?: TypedEventEmitter<ICollaborationSessionEvents>,
	) {}

	/**
	 * Closes the orderers and then the database they use.
	 * The database is closed even if closing the orderers fails. Any failure is rethrown once both have been closed.
	 */
	public async dispose(): Promise<void> {
		const timeoutMs = getCloseTimeoutMs(this.config);
		const errors: unknown[] = [];
		try {
			await withTimeout(
				this.orderManager.close(),
				timeoutMs,
				`Tinylicious orderers did not close within ${timeoutMs}ms`,
			);
		} catch (error) {
			errors.push(error);
		}

		try {
			await withTimeout(
				this.mongoManager.close(),
				timeoutMs,
				`Tinylicious database did not close within ${timeoutMs}ms`,
			);
		} catch (error) {
			errors.push(error);
		}

		if (errors.length > 0) {
			// The caller only sees the first failure, so report any others here.
			for (const error of errors.slice(1)) {
				Lumberjack.error("Failed to dispose Tinylicious resources", undefined, error);
			}
			throw errors[0];
		}
	}
}
