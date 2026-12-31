/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { SeaBlobTreeItem, SeaTreeId } from "@fluidframework/sea-typescript/internal";
import { compareBytes, digestKey, encoder } from "./lifecycleHelpers.js";
import { decodeNames, namedChildren, namesBlob } from "./summaryCodec.js";
import type { SummaryEntry } from "./wasmClient.js";

/** One reconstruction, independent of the bounded shared cache. Never retains application payloads. */
export class SummaryReader {
	/** Unique nodes whose children are still needed. */
	private readonly pendingNodes = new Map<string, SeaTreeId>();
	/** Unique metadata blobs still needed, independent of child-node discovery. */
	private readonly pendingNames = new Map<string, SeaTreeId>();
	/** Positional edges for reachable nodes, including repeated occurrences. */
	private readonly nodes = new Map<string, readonly SeaTreeId[]>();
	/** Parsed metadata keyed by stored blob identity rather than path. */
	private readonly names = new Map<string, readonly string[]>();

	/** Consumes breadth-first content as it arrives, including an opening root before snapshot selection completes. */
	public accept(item: SeaBlobTreeItem): void {
		const key = digestKey(item.id.bytes);
		if (item.kind === "blob") {
			if (this.pendingNames.delete(key)) this.names.set(key, decodeNames(item.bytes));
			return;
		}
		if (!this.pendingNodes.delete(key) && this.nodes.size !== 0) return;
		const metadata = namesBlob(item.children);
		const digest = digestKey(metadata.bytes);
		if (!this.names.has(digest)) this.pendingNames.set(digest, metadata);
		this.nodes.set(key, item.children);
		for (const child of item.children) {
			if (child.kind !== "node") continue;
			const id = digestKey(child.bytes);
			if (!this.nodes.has(id)) this.pendingNodes.set(id, child);
		}
	}

	/** Completes the graph in batches without expanding repeated directory references. */
	public async finish(
		root: Uint8Array,
		read: (roots: readonly SeaTreeId[], metadata: boolean) => Promise<void>,
	): Promise<void> {
		const key = digestKey(root);
		if (!this.nodes.has(key)) this.pendingNodes.set(key, { kind: "node", bytes: root });
		while (this.pendingNodes.size > 0) {
			await read([...this.pendingNodes.values()], false);
		}
		if (this.pendingNames.size > 0) await read([...this.pendingNames.values()], true);
	}

	/** Reads one directory from the completed graph. */
	public directory(key: string): ReadonlyMap<string, SeaTreeId> {
		const children = this.nodes.get(key);
		if (children === undefined) throw new Error("missing summary node");
		const names = this.names.get(digestKey(namesBlob(children).bytes));
		if (names === undefined) throw new Error("missing summary names");
		return namedChildren(children, names);
	}

	/** Report empty paths separately: no blob entry can represent an empty directory. */
	public entries(root: Uint8Array, onEmptyDirectory?: (path: string) => void): SummaryEntry[] {
		const entries: SummaryEntry[] = [];
		const pending = [{ key: digestKey(root), prefix: "" }];
		while (pending.length > 0) {
			const current = pending.pop();
			if (current === undefined) break;
			const directory = this.directory(current.key);
			if (directory.size === 0 && current.prefix !== "") {
				onEmptyDirectory?.(current.prefix.slice(0, -1));
			}
			for (const [name, child] of directory) {
				const path = current.prefix + name;
				if (child.kind === "node") {
					pending.push({ key: digestKey(child.bytes), prefix: `${path}/` });
				} else {
					entries.push({ path: encoder.encode(path), blob: child.bytes.slice() });
				}
			}
		}
		return entries.sort((left, right) => compareBytes(left.path, right.path));
	}
}
