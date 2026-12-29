/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { SeaTreeId } from "@fluidframework/sea-typescript/internal";
import { encoder } from "./lifecycleHelpers.js";
import type { SeaDriverClient, SummaryEntry } from "./wasmClient.js";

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

/** A directory under construction. Existing typed references stop recursive publication. */
export class SummaryDirectory {
	/** Logical children, including deferred application uploads on the direct path. */
	public readonly children = new Map<
		string,
		SummaryDirectory | SeaTreeId | { content: string | Uint8Array }
	>();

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
		parent.children.set(leaf, { kind: "blob", bytes: entry.blob });
	}
}

/** Stops scheduling on the first failure and drains every already-admitted upload. */
export async function uploadAll<T>(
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
	/** Metadata and direct application blobs consume the same slots. */
	private readonly uploads: Upload[] = [];
	/** Child nodes are published before parents, with bounded sibling concurrency. */
	private readonly levels: (() => Promise<void>)[][] = [];

	/** Targets one driver session for the lifetime of this summary. */
	public constructor(private readonly client: SeaDriverClient) {}

	/** Collects distinct metadata before admitting any work. */
	public async write(root: SummaryDirectory): Promise<Uint8Array> {
		const result = this.prepare(root, 0);
		await uploadAll(this.uploads, async (upload) => {
			const bytes =
				typeof upload.content === "string" ? encoder.encode(upload.content) : upload.content;
			upload.id = { kind: "blob", bytes: (await this.client.uploadBlob(bytes)).digest };
		});
		for (const level of this.levels.reverse()) await uploadAll(level, (publish) => publish());
		return result().bytes;
	}

	/** Records a single future reference, resolved only after its upload phase succeeds. */
	private prepare(directory: SummaryDirectory, depth: number): () => SeaTreeId {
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
			if (child instanceof SummaryDirectory) return this.prepare(child, depth + 1);
			if ("kind" in child) return () => child;
			const upload: Upload = { content: child.content };
			this.uploads.push(upload);
			return () => upload.id as SeaTreeId;
		});
		let id: SeaTreeId;
		this.levels[depth] ??= [];
		this.levels[depth].push(async () => {
			const children = [metadata.id as SeaTreeId, ...references.map((read) => read())];
			id = { kind: "node", bytes: await this.client.uploadNode(children) };
		});
		return () => id;
	}
}
