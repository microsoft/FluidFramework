/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import type {
	IDocumentStorage,
	IOrdererManager,
	ITenantManager,
	MongoManager,
} from "@fluidframework/server-services-core";
import { Provider } from "nconf";
import { Server } from "socket.io";
import { v4 as uuid } from "uuid";

import { TinyliciousRunner } from "../runner";
import { WebServerFactory } from "../services";

/**
 * Returns a named pipe (or, outside of Windows, a Unix domain socket) for the server to listen on, so tests don't
 * depend on free TCP ports.
 */
function getPipePath(): string {
	const name = uuid().replace(/-/gu, "");
	return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
}

async function canConnect(pipePath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect(pipePath);
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

async function waitUntilListening(pipePath: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!(await canConnect(pipePath))) {
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for Tinylicious to listen on ${pipePath}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function createRunner(pipePath: string): TinyliciousRunner {
	const config = new Provider().defaults({
		alfred: { restJsonSize: "1mb" },
		logger: { morganFormat: "tiny" },
		mongo: { collectionNames: { deltas: "deltas" } },
	});
	// These are only used to handle requests, which these tests don't make.
	const unused = {};
	return new TinyliciousRunner(
		new WebServerFactory(new Server()),
		config,
		pipePath,
		unused as IOrdererManager,
		unused as ITenantManager,
		unused as IDocumentStorage,
		unused as MongoManager,
	);
}

/**
 * Makes the runner's port check wait, like the check of a TCP port does, since named pipes skip it.
 * @returns A function that finishes the port check.
 */
function delayPortCheck(runner: TinyliciousRunner): () => void {
	let finishPortCheck!: () => void;
	const portCheck = new Promise<void>((resolve) => {
		finishPortCheck = resolve;
	});
	(runner as unknown as { ensurePortIsFree: () => Promise<void> }).ensurePortIsFree = async () =>
		portCheck;
	return finishPortCheck;
}

describe("Tinylicious", () => {
	describe("TinyliciousRunner", () => {
		let pipePath: string;

		beforeEach(() => {
			pipePath = getPipePath();
		});

		it("stop - closes the server and completes start, once", async () => {
			const runner = createRunner(pipePath);
			const runningP = runner.start();
			await waitUntilListening(pipePath);

			const stopP = runner.stop("sigint");
			assert.strictEqual(runner.stop("sigint"), stopP);
			await stopP;
			await runningP;
			assert.strictEqual(await canConnect(pipePath), false);
		});

		it("stop - fails start when stopping because of an uncaught exception", async () => {
			const runner = createRunner(pipePath);
			const runningP = runner.start();
			await waitUntilListening(pipePath);
			const uncaughtException = new Error("uncaught");

			await runner.stop("uncaughtException", uncaughtException);

			await assert.rejects(runningP, uncaughtException);
		});

		it("stop - records an uncaught exception during signal shutdown", async () => {
			const runner = createRunner(pipePath);
			const runningP = runner.start();
			await waitUntilListening(pipePath);
			const uncaughtException = new Error("uncaught during shutdown");

			const stopP = runner.stop("sigint");
			assert.strictEqual(runner.stop("uncaughtException", uncaughtException), stopP);
			await stopP;
			await assert.rejects(runningP, (error) => error === uncaughtException);
		});

		it("stop - fails start without an unhandled rejection while checking the port", async () => {
			const runner = createRunner(pipePath);
			const finishPortCheck = delayPortCheck(runner);
			const unhandledRejections: unknown[] = [];
			const onUnhandledRejection = (reason: unknown): void => {
				unhandledRejections.push(reason);
			};
			process.on("unhandledRejection", onUnhandledRejection);
			try {
				const runningP = runner.start();
				const uncaughtException = new Error("uncaught while checking the port");
				await runner.stop("uncaughtException", uncaughtException);
				// Node reports rejections that have no handler after the current task.
				await new Promise((resolve) => setImmediate(resolve));
				finishPortCheck();

				await assert.rejects(runningP, (error) => error === uncaughtException);
				assert.deepStrictEqual(unhandledRejections, []);
			} finally {
				process.off("unhandledRejection", onUnhandledRejection);
			}
		});

		it("stop - fails start for an uncaught exception after a signal stop while checking the port", async () => {
			const runner = createRunner(pipePath);
			const finishPortCheck = delayPortCheck(runner);
			const runningP = runner.start();
			await runner.stop("sigint");
			const uncaughtException = new Error("uncaught after stopping while checking the port");
			await runner.stop("uncaughtException", uncaughtException);
			finishPortCheck();

			await assert.rejects(runningP, (error) => error === uncaughtException);
		});

		it("start - fails with an error when the server cannot listen", async () => {
			const occupyingServer = net.createServer();
			await new Promise<void>((resolve) => occupyingServer.listen(pipePath, resolve));
			try {
				const runner = createRunner(pipePath);

				await assert.rejects(runner.start(), (error: Error) => {
					assert(error instanceof Error);
					assert.match(error.message, /already in use/);
					return true;
				});
				await runner.stop();
			} finally {
				await new Promise((resolve) => occupyingServer.close(resolve));
			}
		});
	});
});
