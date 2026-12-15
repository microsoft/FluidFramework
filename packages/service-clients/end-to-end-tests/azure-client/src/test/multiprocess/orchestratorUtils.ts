/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { fork } from "node:child_process";
import type { ChildProcess as AnyChildProcess } from "node:child_process";

import { ScopeType } from "@fluidframework/driver-definitions/legacy";
import type { AttendeeId } from "@fluidframework/presence";
import { timeoutAwait, timeoutPromise } from "@fluidframework/test-utils/internal";

import { isObjectRecord, presenceDiagnosticsEnabled } from "./messageTypes.js";
import type {
	ConnectCommand,
	MessageFromChild,
	LatestValueUpdatedEvent,
	LatestMapValueUpdatedEvent,
	LatestValueGetResponseEvent,
	LatestMapValueGetResponseEvent,
	MessageToChild,
	EventEntry,
	ErrorEvent,
} from "./messageTypes.js";

/**
 * Child process to console logging verbosity
 *
 * @remarks
 * Meaningful substrings:
 * - "msgs"
 * - "telem"
 *
 * @example "msgs+telem"
 */
const childLoggingVerbosity = process.env.FLUID_TEST_VERBOSE ?? "none";

/**
 * Capture console./warn/error before test infrastructure alters it.
 */
export const testConsole = {
	log: console.log,
	warn: console.warn,
	error: console.error,
};

interface ErrorWithNetworkTelemetry {
	errorType?: unknown;
	statusCode?: unknown;
}

/**
 * Detects a Bad Gateway (HTTP 502) network error, i.e. a gateway could not reach the service
 * behind it.
 *
 * @remarks
 * This check is service-agnostic: it says nothing about *which* service failed. Callers that
 * only want to act on a specific service (for example, skipping tests during an AFR
 * availability dip — see AB#59980) must additionally verify that the run targets that service.
 *
 * Matching is deliberately limited to the structured `genericNetworkError` + HTTP 502 pair
 * rather than the wording of a gateway's error page. A 502 is emitted when the gateway cannot
 * reach the origin, so it cannot be produced by a client-side regression — which is the failure
 * callers must avoid masking. Matching on error page text would therefore add no protection
 * against that risk, while making detection silently dependent on the contents of a
 * service-owned HTML page that this repo does not control.
 */
export function isBadGatewayError(error: unknown): boolean {
	if (!isObjectRecord(error)) {
		return false;
	}

	const { errorType, statusCode } = error as ErrorWithNetworkTelemetry;
	return errorType === "genericNetworkError" && statusCode === 502;
}

function createChildProcessError(childId: number | string, msg: ErrorEvent): Error {
	const error = new Error(`Child ${childId} process error: ${msg.error}`) as Error &
		ErrorWithNetworkTelemetry;
	error.errorType = msg.errorType;
	error.statusCode = msg.statusCode;
	return error;
}

interface ChildProcess extends AnyChildProcess {
	send(message: MessageToChild): boolean;
}

interface ChildObservation {
	index: number;
	test: string;
	forkedAt: number;
	readyAt?: number;
	connectSentAt?: number;
	writer?: boolean;
	connectedAt?: number;
	attendeeId?: AttendeeId;
	seen: Map<AttendeeId, { firstAt: number; count: number }>;
	firstError?: Pick<ErrorEvent, "errorType" | "statusCode" | "phase"> & { at: number };
	exit?: { code?: number; signal?: NodeJS.Signals; at: number };
}

const childObservations = new WeakMap<ChildProcess, ChildObservation>();

/**
 * Fork child processes to simulate multiple Fluid clients.
 *
 * @remarks
 * Individual child processes may be scheduled concurrently on a multi-core CPU
 * and separate processes will never share a port when connected to a service.
 *
 * @param numProcesses - The number of child processes to fork.
 * @param cleanUpAccumulator - An array to accumulate cleanup functions for each child.
 * @returns A collection of child processes and a promise that rejects on the first child error.
 */
export async function forkChildProcesses(
	testLabel: string,
	numProcesses: number,
	cleanUpAccumulator: (() => void)[],
): Promise<{
	children: ChildProcess[];
	/**
	 * Will never resolve successfully, it is only used to reject on child process error.
	 */
	childErrorPromise: Promise<never>;
}> {
	const children: ChildProcess[] = [];
	const childReadyPromises: Promise<void>[] = [];
	const childErrorPromises: Promise<never>[] = [];
	for (let i = 0; i < numProcesses; i++) {
		const child = fork("./lib/test/multiprocess/childClient.tool.js", [
			testLabel,
			`child ${i}` /* identifier passed to child process */,
			childLoggingVerbosity /* console logging verbosity */,
		]);
		if (presenceDiagnosticsEnabled) {
			const observed: ChildObservation = {
				index: i,
				test: testLabel,
				forkedAt: Date.now(),
				seen: new Map(),
			};
			childObservations.set(child, observed);
			child.on("message", (msg: MessageFromChild) => {
				switch (msg.event) {
					case "ack": {
						observed.readyAt ??= Date.now();
						break;
					}
					case "connected": {
						observed.connectedAt = Date.now();
						observed.attendeeId = msg.attendeeId;
						break;
					}
					case "attendeeConnected": {
						const previous = observed.seen.get(msg.attendeeId);
						if (previous === undefined) {
							observed.seen.set(msg.attendeeId, { firstAt: Date.now(), count: 1 });
						} else {
							previous.count++;
						}
						break;
					}
					case "error": {
						observed.firstError ??= {
							at: Date.now(),
							phase: msg.phase,
							errorType: msg.errorType,
							statusCode: msg.statusCode,
						};
						break;
					}
					default: {
						break;
					}
				}
			});
			child.once("exit", (code, signal) => {
				observed.exit = {
					at: Date.now(),
					code: code ?? undefined,
					signal: signal ?? undefined,
				};
			});
		}
		cleanUpAccumulator.push(() => {
			child.kill();
			child.removeAllListeners();
		});
		const readyPromise = new Promise<void>((resolve, reject) => {
			child.once("message", (msg: MessageFromChild) => {
				if (msg.event === "ack") {
					resolve();
				} else {
					reject(
						new Error(`Unexpected (non-"ack") message from child${i}: ${JSON.stringify(msg)}`),
					);
				}
			});
		});
		childReadyPromises.push(readyPromise);
		const errorPromise = new Promise<never>((_resolve, reject) => {
			child.once("error", (error) => {
				reject(new Error(`Child${i} process errored: ${error.message}`));
			});
			child.once("exit", (code, signal) => {
				reject(new Error(`Child${i} process exited: code ${code}, signal ${signal}`));
			});
		});
		childErrorPromises.push(errorPromise);
		child.send({ command: "ping" });
		children.push(child);
	}
	const childErrorPromise = Promise.race(childErrorPromises);
	await Promise.race([Promise.all(childReadyPromises), childErrorPromise]);
	return { children, childErrorPromise };
}

/**
 * Instructs all listed child processes to send debug reports and then the
 * collection is output sorted by timestamp. Report content is up to the child
 * processes, but typically includes messages sent and some telemetry events.
 */
export async function executeDebugReports(
	childrenRequestedToReport: ChildProcess[],
): Promise<void> {
	if (presenceDiagnosticsEnabled) {
		await Promise.all(childrenRequestedToReport.map(collectPresenceDebugReport));
		return;
	}

	const debugReportPromises: Promise<EventEntry[]>[] = [];
	for (const child of childrenRequestedToReport) {
		const debugReportPromise = new Promise<EventEntry[]>((resolve) => {
			const handler = (msg: MessageFromChild): void => {
				if (msg.event === "debugReportComplete") {
					resolve(msg.log ?? []);
					child.off("message", handler);
				}
			};
			child.on("message", handler);
		});
		debugReportPromises.push(debugReportPromise);
		child.send({ command: "debugReport", sendEventLog: true, reportAttendees: true });
	}

	const logs = await Promise.all(debugReportPromises);
	const combinedLogs = logs.flat().sort((a, b) => a.timestamp - b.timestamp);
	for (const entry of combinedLogs) {
		testConsole.log(
			`[${new Date(entry.timestamp).toISOString()}] [${entry.agentId}] [${entry.eventCategory}] ${entry.eventName}${
				entry.details
					? ` - ${typeof entry.details === "string" ? entry.details : JSON.stringify(entry.details)}`
					: ""
			}`,
		);
	}
}

async function collectPresenceDebugReport(child: ChildProcess): Promise<void> {
	const observed = childObservations.get(child);
	type Report = Extract<MessageFromChild, { event: "debugReportComplete" }>;
	const report = await new Promise<Report | undefined>((resolve) => {
		function finish(result?: Report): void {
			clearTimeout(timer);
			child.off("message", onMessage);
			resolve(result);
		}
		function onMessage(msg: MessageFromChild): void {
			if (msg.event === "debugReportComplete") {
				finish(msg);
			}
		}
		const timer = setTimeout(finish, 2000);
		if (!child.connected) {
			finish();
			return;
		}
		child.on("message", onMessage);
		const channel: AnyChildProcess = child;
		channel.send(
			{ command: "debugReport", sendEventLog: true, reportAttendees: true },
			(error) => {
				if (error) {
					finish();
				}
			},
		);
	});

	testConsole.log(
		`[PresenceDiagnostics] childReport ${JSON.stringify({
			test: observed?.test,
			child: observed?.index,
			responded: report !== undefined,
			snapshot: report?.presence,
		})}`,
	);
	for (const entry of report?.log ?? []) {
		testConsole.log(
			`[PresenceDiagnostics] trace ${JSON.stringify({ test: observed?.test, ...entry })}`,
		);
	}
}

export async function reportPresenceFailure(
	children: ChildProcess[],
	check: string,
): Promise<void> {
	const observations = children.flatMap((child) => childObservations.get(child) ?? []);
	const test = observations[0]?.test;
	testConsole.log(
		`[PresenceDiagnostics] joinFailure ${JSON.stringify({
			test,
			check,
			at: Date.now(),
			notConnected: observations
				.filter(({ connectedAt }) => connectedAt === undefined)
				.map(({ index }) => index),
		})}`,
	);
	for (const { seen, ...observed } of observations) {
		testConsole.log(
			`[PresenceDiagnostics] childProgress ${JSON.stringify({
				...observed,
				seenAttendees: Array.from(seen, ([id, arrival]) => ({ id, ...arrival })),
				missingConnectedPeers: observations
					.filter(
						(peer) =>
							peer.index !== observed.index &&
							peer.attendeeId !== undefined &&
							!seen.has(peer.attendeeId),
					)
					.map(({ index }) => index),
			})}`,
		);
	}
	await executeDebugReports(children);
}

function sendConnectCommand(child: ChildProcess, message: ConnectCommand): void {
	const observed = childObservations.get(child);
	if (observed !== undefined) {
		observed.connectSentAt = Date.now();
		observed.writer = message.scopes.includes(ScopeType.DocWrite);
	}
	child.send(message);
}

/**
 * Creates a {@link ConnectCommand} for a test user with a deterministic id and name.
 *
 * @param id - Suffix used to construct stable test user identity.
 */
function composeConnectMessage(
	id: string | number,
	scopes: ScopeType[] = [ScopeType.DocRead],
	connectTimeoutMs: number,
): ConnectCommand {
	return {
		command: "connect",
		user: {
			id: `test-user-id-${id}`,
			name: `test-user-name-${id}`,
		},
		scopes,
		createScopes: [ScopeType.DocWrite, ScopeType.DocRead],
		connectTimeoutMs,
	};
}

/**
 * Listens for a "connected" response from a child process
 * allowing/handling subset of other expected messages.
 */
function listenForConnectedResponse({
	child,
	childId,
	onConnected,
	reject,
}: {
	child: ChildProcess;
	childId: number | string;
	/**
	 * Will be called up to once when a "connected" message is received.
	 */
	onConnected: (msg: Extract<MessageFromChild, { event: "connected" }>) => void;
	/**
	 * Callback to reject for unexpected messages or child errors.
	 */
	reject: (reason?: unknown) => void;
}): void {
	const listener = (msg: MessageFromChild): void => {
		if (msg.event === "connected") {
			child.off("message", listener);
			onConnected(msg);
		} else if (msg.event === "error") {
			child.off("message", listener);
			reject(createChildProcessError(childId, msg));
		} else if (
			msg.event !== "ack" &&
			!(presenceDiagnosticsEnabled && msg.event === "debugReportComplete")
		) {
			child.off("message", listener);
			// This is not strictly required, but is current expectation.
			reject(
				new Error(
					`Unexpected message from child ${childId} while connecting: ${JSON.stringify(msg)}`,
				),
			);
		}
	};
	child.on("message", listener);
}

interface CreatorAttendeeIdAndAttendeePromises {
	containerCreatorAttendeeId: AttendeeId;
	attendeeIdPromises: Promise<AttendeeId>[];
}

/**
 * Sends connect commands to the provided child processes.
 *
 * The first child will create the container unless a containerId is pre-specified; subsequent
 * children are sent the discovered containerId.
 */
export async function connectChildProcesses(
	childProcesses: ChildProcess[],
	{ writeClients, readyTimeoutMs }: { writeClients: number; readyTimeoutMs: number },
): Promise<CreatorAttendeeIdAndAttendeePromises> {
	if (childProcesses.length === 0) {
		throw new Error("No child processes provided for connection.");
	}
	const firstChild = childProcesses[0];
	const containerReadyPromise = new Promise<{
		containerCreatorAttendeeId: AttendeeId;
		containerId: string;
	}>((resolve, reject) =>
		listenForConnectedResponse({
			child: firstChild,
			childId: 0,
			onConnected: (msg) => {
				if (msg.containerId) {
					resolve({
						containerCreatorAttendeeId: msg.attendeeId,
						containerId: msg.containerId,
					});
				} else {
					reject(
						new Error(
							`Child 0 (creator) connected without containerId: ${JSON.stringify(msg)}`,
						),
					);
				}
			},
			reject,
		}),
	);
	{
		// Note that DocWrite is used to have this attendee be the "leader".
		// DocRead would also be valid as DocWrite is specified for attach when there
		// is no document id (container id).
		const connectContainerCreator = composeConnectMessage(
			0,
			writeClients > 0 ? [ScopeType.DocWrite, ScopeType.DocRead] : [ScopeType.DocRead],
			/* connectTimeoutMs */ readyTimeoutMs,
		);
		sendConnectCommand(firstChild, connectContainerCreator);
	}
	const { containerCreatorAttendeeId, containerId } = await timeoutAwait(
		containerReadyPromise,
		{
			durationMs: readyTimeoutMs,
			errorMsg: "did not receive 'connected' from child process",
		},
	).catch(async (error) => {
		await (presenceDiagnosticsEnabled
			? reportPresenceFailure(childProcesses, "containerCreator")
			: executeDebugReports([firstChild]));
		throw error;
	});

	const attendeeIdPromises: Promise<AttendeeId>[] = [];
	for (const [index, child] of childProcesses.entries()) {
		if (index === 0) {
			attendeeIdPromises.push(Promise.resolve(containerCreatorAttendeeId));
			continue;
		}
		const message = composeConnectMessage(
			index,
			index < writeClients ? [ScopeType.DocWrite, ScopeType.DocRead] : [ScopeType.DocRead],
			/* connectTimeoutMs */ readyTimeoutMs,
		);
		message.containerId = containerId;
		attendeeIdPromises.push(
			new Promise<AttendeeId>((resolve, reject) =>
				listenForConnectedResponse({
					child,
					childId: index,
					onConnected: (msg) => {
						resolve(msg.attendeeId);
					},
					reject,
				}),
			),
		);
		sendConnectCommand(child, message);
	}
	return { containerCreatorAttendeeId, attendeeIdPromises };
}

interface ConnectAndListenForAttendees extends CreatorAttendeeIdAndAttendeePromises {
	attendeeCountRequiredPromises: Promise<void>[];
}

/**
 * Connects the child processes and creates promises for the specified number of
 * attendees to connect.
 */
export async function connectAndListenForAttendees(
	children: ChildProcess[],
	{
		writeClients,
		attendeeCountRequired,
		childConnectTimeoutMs,
	}: {
		/**
		 * The number of clients that should have write access.
		 */
		writeClients: number;
		/**
		 * The number of attendees that must connect.
		 */
		attendeeCountRequired: number;
		/**
		 * Timeout duration for child process connections.
		 */
		childConnectTimeoutMs: number;
	},
): Promise<ConnectAndListenForAttendees> {
	// Setup
	const attendeeCountRequiredPromises = children.map(
		// eslint-disable-next-line @typescript-eslint/promise-function-async
		(child) =>
			new Promise<void>((resolve) => {
				let attendeesJoinedEvents = 0;
				const listenForAttendees = (msg: MessageFromChild): void => {
					if (msg.event === "attendeeConnected") {
						attendeesJoinedEvents++;
						if (attendeesJoinedEvents >= attendeeCountRequired) {
							child.off("message", listenForAttendees);
							resolve();
						}
					}
				};
				child.on("message", listenForAttendees);
			}),
	);

	// Act - connect all child processes
	const connectResult = await connectChildProcesses(children, {
		writeClients,
		readyTimeoutMs: childConnectTimeoutMs,
	});

	// These actions are not awaited. They are here to provide additional logging.
	// It is up to the caller to await attendeeIdPromises if desired. This can mean
	// An "error" message is output, but the caller does not care about attendee
	// ids and proceeds.
	Promise.all(connectResult.attendeeIdPromises)
		.then(() => {
			if (presenceDiagnosticsEnabled) {
				const connectMs = children.map((child) => {
					const observed = childObservations.get(child);
					return observed?.connectedAt === undefined || observed.connectSentAt === undefined
						? undefined
						: observed.connectedAt - observed.connectSentAt;
				});
				testConsole.log(
					`[PresenceDiagnostics] containersConnected ${JSON.stringify({
						test: childObservations.get(children[0])?.test,
						connectMs,
					})}`,
				);
			} else {
				console.log("All attendees connected.");
			}
		})
		.catch((error) => {
			if (!presenceDiagnosticsEnabled) {
				testConsole.error("Error connecting children:", error);
			}
		});

	return { ...connectResult, attendeeCountRequiredPromises };
}

/**
 * Connects the child processes and waits for the specified number of attendees to connect.
 *
 * @remarks
 * This function can be used directly as a test. Comments in the functionality describe the
 * breakdown of test blocks.
 */
export async function connectAndWaitForAttendees(
	children: ChildProcess[],
	{
		writeClients,
		attendeeCountRequired,
		childConnectTimeoutMs,
		allAttendeesJoinedTimeoutMs,
	}: {
		/**
		 * The number of clients that should have write access.
		 */
		writeClients: number;
		/**
		 * The number of attendees that must connect.
		 */
		attendeeCountRequired: number;
		/**
		 * Timeout duration for child process connections.
		 */
		childConnectTimeoutMs: number;
		/**
		 * Timeout duration for all required attendees to join.
		 */
		allAttendeesJoinedTimeoutMs: number;
	},
	earlyExitPromise: Promise<never>,
): Promise<{ containerCreatorAttendeeId: AttendeeId }> {
	// Setup and Act - connect all child processes
	const connectAndListenResult = await connectAndListenForAttendees(children, {
		writeClients,
		attendeeCountRequired,
		childConnectTimeoutMs,
	});

	const attendeeConnectedPromise = connectAndListenResult.attendeeCountRequiredPromises[0];

	await timeoutAwait(Promise.race([attendeeConnectedPromise, earlyExitPromise]), {
		durationMs: allAttendeesJoinedTimeoutMs,
		errorMsg: "child 0 did not receive all 'attendeeConnected' events",
	}).catch(async (error) => {
		if (presenceDiagnosticsEnabled) {
			await reportPresenceFailure(children, "child0AttendeeConnected");
		}
		throw error;
	});
	return connectAndListenResult;
}

/**
 * Registers a workspace (latest and/or latestMap) on all provided child processes and waits for acknowledgement.
 *
 * @remarks
 * The listener for the acknowledgement event is attached before sending the command to avoid a race where the
 * child responds faster than the parent attaches the handler.
 *
 * @param children - Child processes representing Fluid clients.
 * @param workspaceId - Logical (unprefixed) workspace id used in tests.
 * @param options - Which state types to register plus optional timeout.
 */
export async function registerWorkspaceOnChildren(
	children: ChildProcess[],
	workspaceId: string,
	options: { latest?: true; latestMap?: true; timeoutMs: number },
): Promise<void> {
	const { latest, latestMap, timeoutMs } = options;
	const promises = children.map(async (child, index) => {
		const ackPromise = waitForEvent(
			child,
			"workspaceRegistered",
			{
				timeoutMs,
				errorMsg: `Child ${index} did not acknowledge workspace registration ${workspaceId}`,
			},
			(msg: MessageFromChild) =>
				msg.event === "workspaceRegistered" && msg.workspaceId === workspaceId,
		);
		child.send({
			command: "registerWorkspace",
			workspaceId,
			latest,
			latestMap,
		});
		await ackPromise;
	});
	await Promise.all(promises);
}

// Basic command type guards
function isLatestValueGetResponse(msg: MessageFromChild): msg is LatestValueGetResponseEvent {
	return msg.event === "latestValueGetResponse";
}
function isLatestMapValueGetResponse(
	msg: MessageFromChild,
): msg is LatestMapValueGetResponseEvent {
	return msg.event === "latestMapValueGetResponse";
}
function isLatestValueUpdated(msg: MessageFromChild): msg is LatestValueUpdatedEvent {
	return msg.event === "latestValueUpdated";
}
function isLatestMapValueUpdated(msg: MessageFromChild): msg is LatestMapValueUpdatedEvent {
	return msg.event === "latestMapValueUpdated";
}

/**
 * Waits for a single message of the specified event type from a child process.
 */
export async function waitForEvent(
	child: ChildProcess,
	eventType: MessageFromChild["event"],
	options: { timeoutMs: number; errorMsg?: string },
	predicate?: (msg: MessageFromChild) => boolean,
): Promise<MessageFromChild> {
	const { timeoutMs, errorMsg = `did not receive '${eventType}' event` } = options;

	let handler: ((msg: MessageFromChild) => void) | undefined;

	const cleanup = (): void => {
		if (handler) {
			child.off("message", handler);
			handler = undefined;
		}
	};

	return timeoutPromise<MessageFromChild>(
		(resolve) => {
			handler = (msg: MessageFromChild): void => {
				if (msg.event === eventType && (!predicate || predicate(msg))) {
					cleanup();
					resolve(msg);
				}
			};
			child.on("message", handler);
		},
		{ durationMs: timeoutMs, errorMsg },
	).finally(cleanup);
}

/**
 * Waits for latest value updates for the provided workspace from all clients.
 *
 * @param clients - Child processes to wait for updates from
 * @param workspaceId - Workspace ID to filter updates
 * @param earlyExitPromise - Promise that rejects early on error
 * @param timeoutMs - Timeout in milliseconds
 * @param options - Optional filtering criteria with fromAttendeeId and expectedValue properties
 */
export async function waitForLatestValueUpdates(
	clients: ChildProcess[],
	workspaceId: string,
	earlyExitPromise: Promise<never>,
	timeoutMs: number,
	options: { fromAttendeeId?: AttendeeId; expectedValue?: unknown } = {},
): Promise<LatestValueUpdatedEvent[]> {
	const { fromAttendeeId, expectedValue } = options;

	const filterMsg = (msg: MessageFromChild): boolean => {
		if (!isLatestValueUpdated(msg) || msg.workspaceId !== workspaceId) {
			return false;
		}
		if (fromAttendeeId !== undefined && msg.attendeeId !== fromAttendeeId) {
			return false;
		}
		if (expectedValue !== undefined) {
			return JSON.stringify(msg.value) === JSON.stringify(expectedValue);
		}
		return true;
	};
	let filterDescription = "update";
	if (fromAttendeeId) filterDescription += ` from attendee ${fromAttendeeId}`;
	if (expectedValue !== undefined)
		filterDescription += ` with specific value ${JSON.stringify(expectedValue)}`;
	if (filterDescription === "update") filterDescription = "any update";

	const updatePromises = clients.map(async (child, index) =>
		waitForEvent(
			child,
			"latestValueUpdated",
			{
				timeoutMs,
				errorMsg: `Client ${index} did not receive latest value ${filterDescription}`,
			},
			filterMsg,
		),
	);
	const responses = await Promise.race([Promise.all(updatePromises), earlyExitPromise]);
	const latestValueUpdatedEvents: LatestValueUpdatedEvent[] = [];
	for (const response of responses) {
		if (isLatestValueUpdated(response)) {
			latestValueUpdatedEvents.push(response);
		} else {
			throw new TypeError(`Expected LatestValueUpdated but got ${response.event}`);
		}
	}
	return latestValueUpdatedEvents;
}

/**
 * Waits for latest map value updates (specific key) from all clients.
 *
 * @param clients - Child processes to wait for updates from
 * @param workspaceId - Workspace ID to filter updates
 * @param key - Map key to filter updates
 * @param earlyExitPromise - Promise that rejects early on error
 * @param timeoutMs - Timeout in milliseconds
 * @param options - Optional filtering criteria with fromAttendeeId and expectedValue properties
 */
export async function waitForLatestMapValueUpdates(
	clients: ChildProcess[],
	workspaceId: string,
	key: string,
	earlyExitPromise: Promise<never>,
	timeoutMs: number,
	options: { fromAttendeeId?: AttendeeId; expectedValue?: unknown } = {},
): Promise<LatestMapValueUpdatedEvent[]> {
	const { fromAttendeeId, expectedValue } = options;

	const filterMsg = (msg: MessageFromChild): boolean => {
		if (!isLatestMapValueUpdated(msg) || msg.workspaceId !== workspaceId || msg.key !== key) {
			return false;
		}
		if (fromAttendeeId !== undefined && msg.attendeeId !== fromAttendeeId) {
			return false;
		}
		if (expectedValue !== undefined) {
			return JSON.stringify(msg.value) === JSON.stringify(expectedValue);
		}
		return true;
	};
	let filterDescription = `update for key "${key}"`;
	if (fromAttendeeId) filterDescription += ` from attendee ${fromAttendeeId}`;
	if (expectedValue !== undefined)
		filterDescription += ` with specific value ${JSON.stringify(expectedValue)}`;

	const updatePromises = clients.map(async (child, index) =>
		waitForEvent(
			child,
			"latestMapValueUpdated",
			{
				timeoutMs,
				errorMsg: `Client ${index} did not receive latest map value ${filterDescription}`,
			},
			filterMsg,
		),
	);
	const responses = await Promise.race([Promise.all(updatePromises), earlyExitPromise]);
	const latestMapValueUpdatedEvents: LatestMapValueUpdatedEvent[] = [];
	for (const response of responses) {
		if (isLatestMapValueUpdated(response)) {
			latestMapValueUpdatedEvents.push(response);
		} else {
			throw new TypeError(`Expected LatestMapValueUpdated but got ${response.event}`);
		}
	}
	return latestMapValueUpdatedEvents;
}

/**
 * Collects latest value get response events from all clients.
 */
export async function getLatestValueResponses(
	clients: ChildProcess[],
	workspaceId: string,
	earlyExitPromise: Promise<never>,
	timeoutMs: number,
): Promise<LatestValueGetResponseEvent[]> {
	const responsePromises = clients.map(async (child, index) =>
		waitForEvent(
			child,
			"latestValueGetResponse",
			{ timeoutMs, errorMsg: `Client ${index} did not respond with latest value` },
			(msg: MessageFromChild) =>
				isLatestValueGetResponse(msg) && msg.workspaceId === workspaceId,
		),
	);
	const responses = await Promise.race([Promise.all(responsePromises), earlyExitPromise]);
	return responses.map((response) => {
		if (!isLatestValueGetResponse(response)) {
			throw new TypeError(`Expected LatestValueGetResponse but got ${response.event}`);
		}
		return response;
	});
}

/**
 * Collects latest map value get response events from all clients.
 */
export async function getLatestMapValueResponses(
	clients: ChildProcess[],
	workspaceId: string,
	key: string,
	earlyExitPromise: Promise<never>,
	timeoutMs: number,
): Promise<LatestMapValueGetResponseEvent[]> {
	const responsePromises = clients.map(async (child, index) =>
		waitForEvent(
			child,
			"latestMapValueGetResponse",
			{ timeoutMs, errorMsg: `Client ${index} did not respond with latest map value` },
			(msg: MessageFromChild) =>
				isLatestMapValueGetResponse(msg) && msg.workspaceId === workspaceId && msg.key === key,
		),
	);
	const responses = await Promise.race([Promise.all(responsePromises), earlyExitPromise]);
	return responses.map((response) => {
		if (!isLatestMapValueGetResponse(response)) {
			throw new TypeError(`Expected LatestMapValueGetResponse but got ${response.event}`);
		}
		return response;
	});
}
