/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { SeaTreeId } from "@fluidframework/sea-typescript/internal";
import { bytesToHex, digestKey, encoder } from "./lifecycleHelpers.js";
import type { NodeSession, SeaDriverClient, SummaryEntry } from "./wasmClient.js";

/** Preserve a leading BOM as data and reject ill-formed UTF-8 instead of aliasing paths. */
const pathDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Checks before TextEncoder or JSON escaping can conceal an invalid path segment. */
export function checkSegment(name: string): void {
	if (name === "" || name === "." || name === ".." || /[/\0\uD800-\uDFFF]/u.test(name))
		throw new Error(`invalid summary entry name: ${name}`);
}

/** Decodes the complete flattened path, retaining any initial U+FEFF. */
export function decodePath(path: Uint8Array): string {
	const value = pathDecoder.decode(path);
	for (const name of value.split("/")) checkSegment(name);
	return value;
}

/** Allows the handle to refer to the root or to an absolute or relative descendant. */
export function handleSegments(handle: string): string[] {
	const path = handle.replace(/^\//u, "");
	const parts = path === "" ? [] : path.split("/");
	try {
		for (const part of parts) checkSegment(part);
	} catch (cause) {
		throw new Error(`invalid summary handle path: ${handle}`, { cause });
	}
	return parts;
}

/** Selects the metadata reference before any application child is interpreted. */
export function namesBlob(children: readonly SeaTreeId[]): SeaTreeId {
	const names = children[0];
	if (names?.kind !== "blob") throw new Error("summary node requires a names blob");
	return names;
}

/** Reads the logical names, not the writer's particular JSON spelling. */
export function decodeNames(bytes: Uint8Array): readonly string[] {
	const names: unknown = JSON.parse(pathDecoder.decode(bytes));
	if (!Array.isArray(names)) throw new Error("summary names must be an array");
	let previous: string | undefined;
	for (const name of names) {
		if (typeof name !== "string") throw new Error("summary name must be a string");
		checkSegment(name);
		if (previous !== undefined && previous >= name)
			throw new Error("summary names must be strictly increasing");
		previous = name;
	}
	return names;
}

/** Pairs names and references only after validating the complete positional layout. */
export function namedChildren(
	children: readonly SeaTreeId[],
	names: readonly string[],
): Map<string, SeaTreeId> {
	if (names.length + 1 !== children.length) throw new Error("summary names count mismatch");
	return new Map(names.map((name, index) => [name, children[index + 1] as SeaTreeId]));
}

/** Reads only the requested directory and its names, with an explicit fallback on truncation. */
export async function readDirectory(
	client: SeaDriverClient,
	digest: Uint8Array,
): Promise<Map<string, SeaTreeId>> {
	const { children, prefetched } = await client.fetchNode(digest, 0);
	const names = namesBlob(children);
	const bytes =
		prefetched?.kind === "blob" ? prefetched.bytes : await client.fetchBlob(names.bytes);
	return namedChildren(children, decodeNames(bytes));
}

export type SummaryChild = SummaryDirectory | SeaTreeId | { content: string | Uint8Array };

/** A directory under construction. Existing typed references stop recursive publication. */
export class SummaryDirectory {
	/** Logical children, including deferred application uploads. */
	public readonly children: Map<string, SummaryChild>;

	public constructor(entries?: ReadonlyMap<string, SeaTreeId>) {
		this.children = new Map<string, SummaryChild>(entries);
	}

	/** Inserts a pre-uploaded entry, rejecting duplicate paths and file/directory collisions. */
	public insert(entry: SummaryEntry): void {
		const parts = decodePath(entry.path).split("/");
		const leaf = parts.pop() as string;
		let parent: SummaryDirectory = this;
		for (const name of parts) {
			const child = parent.children.get(name) ?? new SummaryDirectory();
			if (!(child instanceof SummaryDirectory))
				throw new Error("summary path collides with a blob");
			parent.children.set(name, child);
			parent = child;
		}
		if (parent.children.has(leaf)) throw new Error("duplicate or colliding summary path");
		// The bytes hashed locally must survive unchanged through every publication attempt.
		parent.children.set(leaf, { kind: "blob", bytes: Uint8Array.from(entry.blob) });
	}
}

/** Stops scheduling on the first failure and drains every already-admitted upload. */
async function uploadAll<T>(
	items: readonly T[],
	upload: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	let failure: { error: unknown } | undefined;
	await Promise.all(
		Array.from({ length: Math.min(8, items.length) }, async () => {
			while (failure === undefined && next < items.length) {
				try {
					await upload(items[next++] as T);
				} catch (error) {
					failure ??= { error };
				}
			}
		}),
	);
	if (failure !== undefined) throw failure.error;
}

/** One pending or completed upload shared by all references to the same names list. */
interface Upload {
	/** Plaintext encoded only when admitted to the upload pool. */
	readonly content: string | Uint8Array;
	/** Stored identity returned by the selected decorators. */
	id?: SeaTreeId;
}

/** One summary-scoped writer; no metadata survives publication or failure. */
export class SummaryWriter {
	/** Keys are exact JSON encodings in UTF-16 code unit order. */
	private readonly names = new Map<string, Upload>();
	/** Metadata and application blobs consume the same slots. */
	private readonly uploads: Upload[] = [];
	/** Postorder permits local identity construction before resolving aliases between branches. */
	private readonly build: ((session: NodeSession) => void)[] = [];
	/** Retain only the first definition of each node for ordering and repair. */
	private readonly nodes = new Map<string, SeaTreeId[]>();
	/** Only leaves uploaded by this writer can be reconstructed without reading a handle. */
	private readonly leaves = new Map<string, Upload>();
	/** Repairs in progress and their dependencies share the original operation budget. */
	private readonly outstanding = new Map<string, SeaTreeId>();
	/** Repeated requests for an already repaired identity cannot establish progress. */
	private readonly repaired = new Set<string>();
	/** Publication may span archive replacement, but never document replacement. */
	private document: string | undefined;

	/** Bound the entire operation, including successful splits, nested repairs and resubmissions. */
	public constructor(
		private readonly client: SeaDriverClient,
		private attempts = 4096,
		private bytes = 256 * 1024 * 1024,
	) {}

	/** Collects distinct metadata before admitting any work. */
	public async write(root: SummaryDirectory): Promise<Uint8Array> {
		const result = this.prepare(root);
		await this.client.withNodeSession(async (session) => {
			this.document = bytesToHex(session.document);
			await uploadAll(this.uploads, async (upload) => {
				const bytes =
					typeof upload.content === "string" ? encoder.encode(upload.content) : upload.content;
				upload.id = await session.putBlob(bytes);
				this.leaves.set(digestKey(upload.id.bytes), upload);
			});
			for (const build of this.build) build(session);
		});
		await this.publish(this.orderedNodes());
		return result().bytes;
	}

	/** Sort by identity, not path: an early handle can alias a later reconstructed directory. */
	private orderedNodes(): SeaTreeId[][] {
		const ordered: SeaTreeId[][] = [];
		const visiting = new Set<string>();
		const complete = new Set<string>();
		const visit = (key: string): void => {
			const children = this.nodes.get(key);
			if (children === undefined || complete.has(key)) return;
			if (visiting.has(key)) throw new Error("cyclic summary dependency");
			visiting.add(key);
			for (const child of children) if (child.kind === "node") visit(digestKey(child.bytes));
			visiting.delete(key);
			ordered.push(children);
			complete.add(key);
		};
		for (const key of this.nodes.keys()) visit(key);
		return ordered;
	}

	/** Preserve outstanding identities for callers that own content outside this writer. */
	private unavailable(message: string): never {
		throw Object.assign(new Error(message), { missing: [...this.outstanding.values()] });
	}

	/** Charge before each request, not just once per unique item. */
	private charge(session: NodeSession, bytes: number): void {
		if (bytesToHex(session.document) !== this.document)
			throw new Error("summary document changed");
		this.bytes -= bytes;
		if (--this.attempts < 0 || this.bytes < 0)
			this.unavailable("summary publication budget exhausted");
	}

	/** Size each outstanding suffix again after a repair or a same-document reconnect. */
	private async publish(nodes: readonly SeaTreeId[][]): Promise<void> {
		const counts = nodes.map((node) => node.length);
		let failed: { session: NodeSession; error: unknown } | undefined;
		for (let start = 0; start < nodes.length; ) {
			const attempt = await this.client.withNodeSession(async (session) => {
				if (failed?.session === session) throw failed.error;
				const { count, bytes } = session.sizeNodeBatch(counts, start);
				if (count <= 0 || count > nodes.length - start)
					throw new Error("invalid node batch size");
				this.charge(session, bytes);
				try {
					return { count, result: await session.putNodes(nodes.slice(start, start + count)) };
				} catch (error) {
					const kind = (error as { kind?: string } | null)?.kind;
					if (kind !== "Unavailable" && kind !== "Closed") throw error;
					failed = { session, error };
					return undefined;
				}
			});
			if (attempt === undefined) continue;
			if (attempt.result.kind === "complete") {
				start += attempt.count;
			} else {
				await this.repair(attempt.result.missing);
			}
		}
	}

	/** Repair only explicitly requested content, without assuming plaintext reproduces ciphertext. */
	private async repair(missing: readonly SeaTreeId[]): Promise<void> {
		if (missing.length === 0) throw new Error("empty missing identities");
		const entries = missing.map((id) => ({ id, key: id.kind + digestKey(id.bytes) }));
		for (const { id, key } of entries) {
			this.outstanding.set(key, id);
		}
		if (entries.some(({ key }) => this.repaired.has(key)))
			this.unavailable("repeated missing dependency");
		for (const { id, key } of entries) {
			// Repairing a previous sibling can also repair this dependency.
			if (this.repaired.has(key)) continue;
			const digest = digestKey(id.bytes);
			if (id.kind === "node") {
				const children = this.nodes.get(digest);
				if (children === undefined) this.unavailable("summary node unavailable");
				await this.publish([children]);
			} else {
				const content = this.leaves.get(digest)?.content;
				if (content === undefined) this.unavailable("summary blob unavailable");
				const bytes = typeof content === "string" ? encoder.encode(content) : content;
				await this.client.withNodeSession(async (session) => {
					this.charge(session, bytes.byteLength + 16);
					const stored = await session.putBlob(bytes);
					if (stored.kind !== "blob" || digestKey(stored.bytes) !== digest)
						this.unavailable("stored blob identity changed");
				});
			}
			this.repaired.add(key);
			this.outstanding.delete(key);
		}
	}

	/** Records a single future reference, resolved only after its upload phase succeeds. */
	private prepare(directory: SummaryDirectory): () => SeaTreeId {
		const names = [...directory.children.keys()].sort();
		const content = JSON.stringify(names);
		let metadata = this.names.get(content);
		if (metadata === undefined) {
			metadata = { content };
			this.names.set(content, metadata);
			this.uploads.push(metadata);
		}
		const references = names.map((name) => {
			const child = directory.children.get(name);
			if (child === undefined) throw new Error("missing summary child");
			if (child instanceof SummaryDirectory) return this.prepare(child);
			if ("kind" in child) return () => child;
			const upload: Upload = { content: child.content };
			this.uploads.push(upload);
			return () => upload.id as SeaTreeId;
		});
		let id: SeaTreeId;
		this.build.push((session) => {
			const children = [metadata.id as SeaTreeId, ...references.map((read) => read())];
			id = session.nodeId(children);
			const key = digestKey(id.bytes);
			if (!this.nodes.has(key)) this.nodes.set(key, children);
		});
		return () => id;
	}
}
