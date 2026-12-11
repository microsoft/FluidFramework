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
		// Socket.IO also closes the HTTP server it is attached to, but without waiting for the server's connections to
		// end, so the HTTP server is closed explicitly (and first) to wait for that.
		const httpServerClosedP = this.httpServer.close().catch((error) => {
			// The server isn't listening, e.g. because it failed to bind its port, so it is already closed.
			if (error?.code !== "ERR_SERVER_NOT_RUNNING") {
				throw error;
			}
		});
		await Promise.all([httpServerClosedP, this.webSocketServer.close()]);
	}
}
