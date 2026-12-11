/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IWebServer, IWebSocketServer } from "@fluidframework/server-services-core";
import type { HttpServer } from "@fluidframework/server-services-shared";

export class WebServer implements IWebServer {
	constructor(
		public httpServer: HttpServer,
		public webSocketServer: IWebSocketServer,
	) {}

	public async close(): Promise<void> {
		const httpServerClosedP = this.httpServer.close().catch((error) => {
			// The server never started listening (e.g. because its port was in use), so there is nothing to close.
			if (error?.code !== "ERR_SERVER_NOT_RUNNING") {
				throw error;
			}
		});
		await Promise.all([httpServerClosedP, this.webSocketServer.close()]);
	}
}
