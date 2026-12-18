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
		// Socket.IO owns the attached HTTP server and waits for its requests to drain.
		await this.webSocketServer.close();
	}
}
