/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type * as Generated from "../generated/memory-compression/web/sea_wasm.js";
import type * as RemoteGenerated from "../generated/webtransport/web/sea_wasm.js";
import type {
	SeaSessionOptions,
	SeaTreeId,
	SeaLoadResult,
	SeaStream,
	SeaSnapshotCoordination,
	SeaSnapshot,
	SeaSession,
	SeaMemoryService,
	SeaSignals,
	SeaSignalEvent,
	SeaBlobTreeItem,
	SeaBlobTreeHint,
} from "./index.js";

/** Values needed from one initialized bundle; never exposed to callers. */
type BindingModule = Pick<typeof Generated, "SeaTreeId" | "SeaSessionOptions">;

/** Initialization promises keyed by artifact and environment, not service storage. */
const initialized = new Map<string, Promise<unknown>>();

/** Initializes one generated web module exactly once per artifact. */
export function initialize<Module>(
	key: string,
	load: () => Promise<Module>,
	initializeModule: (module: Module) => Promise<unknown>,
): Promise<Module> {
	let promise = initialized.get(key);
	if (promise === undefined) {
		promise = load().then(async (module) => {
			await initializeModule(module);
			return module;
		});
		initialized.set(key, promise);
	}
	return promise as Promise<Module>;
}

/** Constructs options in the same module that will open their session. */
export function makeOptions(
	bindings: BindingModule,
	options: SeaSessionOptions,
): Generated.SeaSessionOptions {
	const hint = normalizedHint(options.loadingHint);
	const limit = options.maxBlobFrameBytes;
	if (
		limit !== undefined &&
		(!Number.isInteger(limit) || limit < 4 * 1024 * 1024 || limit > 0xffff_ffff)
	) {
		throw new Error("maxBlobFrameBytes must be an unsigned 32-bit integer of at least 4 MiB");
	}
	return new bindings.SeaSessionOptions(
		options.reference,
		options.compression ?? false,
		hint.blobChildPrefix,
		hint.maxExtraItems,
		limit,
		options.skipOpeningLoad,
	);
}

/** Rejects invalid hints before generated bindings can truncate them to u32. */
function normalizedHint({
	blobChildPrefix = 0,
	maxExtraItems = 0,
}: SeaBlobTreeHint = {}): Required<SeaBlobTreeHint> {
	for (const [key, value] of Object.entries({ blobChildPrefix, maxExtraItems })) {
		if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
			throw new Error(`${key} must be an unsigned 32-bit integer`);
		}
	}
	return { blobChildPrefix, maxExtraItems };
}

/** Releases all generated identities in one content value. */
function copyContent(value: unknown): SeaBlobTreeItem {
	const item = value as SeaBlobTreeItem;
	const id = copyIdentity(item.id as Generated.SeaTreeId);
	return item.kind === "blob"
		? { ...item, id }
		: {
				...item,
				id,
				children: item.children.map((child) => copyIdentity(child as Generated.SeaTreeId)),
			};
}

/** Creates an independent service while retaining admitted asynchronous opens until settled. */
export function createBoundMemoryService(
	bindings: BindingModule & Pick<typeof Generated, "SeaMemoryService">,
): SeaMemoryService {
	const service = new bindings.SeaMemoryService();
	let closed = false;
	let pendingOpens = 0;
	let released = false;
	const release = (): void => {
		if (closed && pendingOpens === 0 && !released) {
			released = true;
			service.free();
		}
	};
	return {
		async open(document, sessionOptions) {
			if (closed) {
				throw Object.assign(new Error("memory service is closed"), { kind: "Closed" });
			}
			const generatedOptions = makeOptions(bindings, sessionOptions);
			pendingOpens += 1;
			try {
				return wrapSession(await service.open(document, generatedOptions), bindings);
			} finally {
				generatedOptions.free();
				pendingOpens -= 1;
				release();
			}
		},
		close() {
			if (!closed) {
				closed = true;
				release();
			}
		},
	};
}

/** Opens a remote session using options allocated by the selected module. */
export async function openBoundWebTransport(
	bindings: BindingModule & Pick<typeof RemoteGenerated, "openWebTransport">,
	service: { readonly url: string; readonly certificateHash: Uint8Array },
	document: Uint8Array | undefined,
	options: SeaSessionOptions,
): Promise<SeaSession> {
	const generatedOptions = makeOptions(bindings, options);
	try {
		return wrapSession(
			await bindings.openWebTransport(
				service.url,
				service.certificateHash,
				document,
				generatedOptions,
			),
			bindings,
		);
	} finally {
		generatedOptions.free();
	}
}

/** Copies a generated identity into a plain value and releases its WASM allocation. */
function copyIdentity(id: Generated.SeaTreeId): SeaTreeId {
	try {
		const kind = id.kind;
		if (kind !== "blob" && kind !== "node") {
			throw new Error("unknown content identity kind");
		}
		return { kind, bytes: id.bytes };
	} finally {
		id.free();
	}
}

/** Constructs a temporary identity inside the session's own module. */
function generatedIdentity(bindings: BindingModule, id: SeaTreeId): Generated.SeaTreeId {
	if (id.kind === "blob") return bindings.SeaTreeId.blob(id.bytes);
	if (id.kind === "node") return bindings.SeaTreeId.node(id.bytes);
	throw new Error("unknown content identity kind");
}

/** Copies generated stream identities before returning neutral application data. */
function copyResult(value: unknown): SeaLoadResult {
	const result = value as SeaLoadResult;
	if (result.kind === "snapshot") {
		return { ...result, root: copyIdentity(result.root as Generated.SeaTreeId) };
	}
	if (result.kind === "event" && result.blobTree !== undefined) {
		return { ...result, blobTree: copyIdentity(result.blobTree as Generated.SeaTreeId) };
	}
	return result;
}

/** Preserves cancellation while deferring free until a pending WASM borrow finishes. */
function wrapStream<Item>(
	stream: Generated.SeaEventStream | Generated.SeaSnapshotStream,
	convert: (value: unknown) => Item,
): SeaStream<Item> {
	let reading = false;
	let closed = false;
	let released = false;
	const release = (): void => {
		if (closed && !reading && !released) {
			released = true;
			stream.free();
		}
	};
	return {
		async next() {
			if (closed) {
				return undefined;
			}
			if (reading) {
				throw new Error("stream is already being read");
			}
			reading = true;
			try {
				const result: unknown = await stream.next();
				if (result === undefined) {
					closed = true;
					return undefined;
				}
				return convert(result);
			} finally {
				reading = false;
				release();
			}
		},
		cancel() {
			if (!closed) {
				closed = true;
				stream.cancel();
				release();
			}
		},
	};
}

/** Keeps generated objects inside their owning module and presents neutral session values. */
function wrapSignals(connection: Generated.SeaSignals): SeaSignals {
	let closing: Promise<void> | undefined;
	let settled = false;
	let pending = 0;
	let reading = false;
	let released = false;
	const release = (): void => {
		if (settled && pending === 0 && !released) {
			released = true;
			connection.free();
		}
	};
	const invoke = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
		if (closing !== undefined)
			throw Object.assign(new Error("signal connection is closed"), { kind: "Closed" });
		pending++;
		try {
			return await operation();
		} finally {
			pending--;
			release();
		}
	};
	return {
		send: (payload, options) =>
			invoke(() =>
				connection.send(payload, options?.target, options?.delivery === "bestEffort"),
			),
		async next() {
			if (closing !== undefined) return undefined;
			if (reading)
				throw Object.assign(new Error("signal receive is already pending"), {
					kind: "Conflict",
				});
			reading = true;
			try {
				return await invoke(
					async () => (await connection.next()) as SeaSignalEvent | undefined,
				);
			} finally {
				reading = false;
			}
		},
		close() {
			closing ??= connection.close().finally(() => {
				settled = true;
				release();
			});
			return closing;
		},
	};
}

/** Keeps generated objects inside their owning module and presents neutral session values. */
export function wrapSession(
	session: Generated.SeaSession,
	bindings: BindingModule,
): SeaSession {
	let closing: Promise<void> | undefined;
	let closed = false;
	let closeSettled = false;
	let pendingOperations = 0;
	let released = false;
	let authorTerminal = false;
	let authorQueue = Promise.resolve();
	const requireOpen = (): void => {
		if (closed) {
			throw Object.assign(new Error("session is closed"), { kind: "Closed" });
		}
	};
	const release = (): void => {
		if (closeSettled && pendingOperations === 0 && !released) {
			released = true;
			session.free();
		}
	};
	const invoke = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
		requireOpen();
		pendingOperations += 1;
		try {
			return await operation();
		} finally {
			pendingOperations -= 1;
			release();
		}
	};
	/** Orders hints with appends, including failures before entering WASM. */
	const invokeAuthor = <Result>(
		kind: "append" | "progress",
		operation: () => Promise<Result>,
	): Promise<Result> =>
		invoke(() => {
			const result = authorQueue.then(async () => {
				if (authorTerminal) {
					throw Object.assign(new Error("author session is closed"), { kind: "Closed" });
				}
				try {
					return await operation();
				} catch (error) {
					if (kind === "append") {
						authorTerminal = true;
						await session.close().catch(() => {});
					}
					throw error;
				}
			});
			authorQueue = result.then(
				() => {},
				() => {},
			);
			return result;
		});
	return {
		document: session.document,
		sessionId: session.sessionId,
		openSignals: (member) =>
			invoke(async () => {
				const signals = wrapSignals(await session.openSignals(member.id, member.metadata));
				if (closed) {
					await signals.close();
					throw Object.assign(new Error("session is closed"), { kind: "Closed" });
				}
				return signals;
			}),
		announceMembership: (metadata) =>
			invokeAuthor("append", () => session.announceMembership(metadata)),
		reportProgress: (reference) =>
			invokeAuthor("progress", () => {
				if (BigInt.asUintN(64, reference) !== reference)
					throw new RangeError("reference must be an unsigned 64-bit integer");
				return session.reportProgress(reference);
			}),
		putBlob: (payload) => invoke(async () => copyIdentity(await session.putBlob(payload))),
		getBlobTrees(roots, options) {
			requireOpen();
			const hint = normalizedHint(options);
			return wrapStream(
				session.getBlobTrees(
					roots.map((root) => generatedIdentity(bindings, root)),
					hint.blobChildPrefix,
					hint.maxExtraItems,
				),
				copyContent,
			);
		},
		getBlob: (id) =>
			invoke(async () => {
				const tree = generatedIdentity(bindings, id);
				try {
					return await session.getBlob(tree);
				} finally {
					tree.free();
				}
			}),
		putNode: (children) =>
			invoke(async () => {
				const references: Generated.SeaTreeId[] = [];
				try {
					for (const child of children) references.push(generatedIdentity(bindings, child));
					return copyIdentity(await session.putNode(references));
				} finally {
					for (const reference of references) reference.free();
				}
			}),
		nodeId(children) {
			requireOpen();
			return copyIdentity(session.nodeId(children));
		},
		sizeNodeBatch(counts, start = 0) {
			requireOpen();
			if (!Number.isInteger(start) || start < 0 || start > counts.length)
				throw new Error("invalid node batch start");
			const [count, bytes] = session.sizeNodeBatch(counts, start);
			if (count === undefined || bytes === undefined) throw new Error("invalid batch size");
			return { count, bytes };
		},
		putNodes: (nodes) =>
			invoke(async () => {
				const missing: Generated.SeaTreeId[] = await session.putNodes(nodes);
				return missing.length === 0
					? { kind: "complete" as const }
					: { kind: "missing" as const, missing: missing.map(copyIdentity) };
			}),
		getNode: (id) =>
			invoke(async () => {
				const tree = generatedIdentity(bindings, id);
				try {
					const children: Generated.SeaTreeId[] = await session.getNode(tree);
					return children.map(copyIdentity);
				} finally {
					tree.free();
				}
			}),
		submit: (reference, payload, blobTree) =>
			invokeAuthor("append", async () => {
				const tree =
					blobTree === undefined ? undefined : generatedIdentity(bindings, blobTree);
				try {
					return await session.submit(reference, payload, tree);
				} finally {
					tree?.free();
				}
			}),
		read(after, stopAfter) {
			requireOpen();
			return wrapStream(session.read(after, stopAfter), copyResult);
		},
		load: (required, options) =>
			invoke(async () => {
				const hint = normalizedHint(options);
				const loaded = (await session.load(
					required,
					hint.blobChildPrefix,
					hint.maxExtraItems,
				)) as {
					events: Generated.SeaEventStream;
					content: Generated.SeaEventStream;
				};
				return {
					events: wrapStream(loaded.events, copyResult),
					content: wrapStream(loaded.content, copyContent),
				};
			}),
		getSnapshot: (required) =>
			invoke(async () => {
				const result: unknown = await session.getSnapshot(required);
				return result === undefined ? undefined : (copyResult(result) as SeaSnapshot);
			}),
		coordinateSnapshots: (participation) =>
			invoke(async () => {
				return wrapStream(
					await session.coordinateSnapshots(participation),
					(value) => value as SeaSnapshotCoordination,
				);
			}),
		publishSnapshot: (parent, fence, position, root) =>
			invoke(async () => {
				const tree = generatedIdentity(bindings, root);
				try {
					return copyResult(
						await session.publishSnapshot(parent, fence, position, tree),
					) as SeaSnapshot;
				} finally {
					tree.free();
				}
			}),
		close() {
			if (closing === undefined) {
				closed = true;
				closing = session.close().finally(() => {
					closeSettled = true;
					release();
				});
			}
			return closing;
		},
	};
}
