/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { ISummaryTree } from "@fluidframework/driver-definitions";
import type { SeaTreeId } from "@fluidframework/sea-typescript/internal";
import type {
	ICreateBlobResponse,
	IDocumentStorageService,
	ISnapshotTree,
	ISummaryContext,
	ISummaryHandle,
	IVersion,
} from "@fluidframework/driver-definitions/internal";

import {
	applicationSequenceOffset,
	bytesToHex,
	digestKey,
	hexToBytes,
	summaryType,
} from "./lifecycleHelpers.js";
import type { DriverSnapshot, SeaDriverClient, SummaryEntry } from "./wasmClient.js";
import {
	checkSegment,
	decodePath,
	handleSegments,
	readDirectory,
	type SummaryChild,
	SummaryDirectory,
	SummaryWriter,
} from "./summaryCodec.js";

interface PendingHandle {
	readonly directory: SummaryDirectory;
	readonly name: string;
	readonly handle: ISummaryHandle;
	readonly path: string[];
}

type SummarySource = { base: Uint8Array | undefined } | { parent: DriverSnapshot | undefined };
type DirectoryLookup = (digest: Uint8Array) => Promise<ReadonlyMap<string, SeaTreeId>>;

/**
 * Content-addressed storage adapter for full Fluid summary trees and blobs.
 * @internal
 */
export class SeaDocumentStorage implements IDocumentStorageService {
	/** Fluid cache policy for immutable content-addressed storage. */
	public readonly policies = { maximumCacheDurationMs: 432_000_000 as const };

	/** Creates storage for one document over a shared serialized client. */
	public constructor(private readonly client: SeaDriverClient) {}

	/** Resolves the latest summary or a caller-provided content digest. */
	public async getVersions(versionId: string | null, count: number): Promise<IVersion[]> {
		if (count <= 0) {
			return [];
		}
		const snapshot =
			versionId === null
				? await this.client.latestSnapshot()
				: await this.client.snapshot(hexToBytes(versionId));
		if (snapshot === undefined) return [];
		const digest = bytesToHex(snapshot.publishedRoot);
		return [
			{ id: bytesToHex(snapshot.id), treeId: snapshot.projected ? `w:${digest}` : digest },
		];
	}

	/** Unwraps only an explicitly projected root and forwards its optional prefetched child. */
	private async readSummary(
		root: Uint8Array,
		projected: boolean,
	): Promise<{ entries: readonly SummaryEntry[]; emptyDirectories: string[] }> {
		const wrapper = projected ? await this.client.resolveSnapshot(root, true) : undefined;
		const emptyDirectories: string[] = [];
		const entries = await this.client.fetchSummary(
			wrapper?.summaryRoot ?? root,
			wrapper?.prefetchedRoot,
			(path) => emptyDirectories.push(path),
		);
		return { entries, emptyDirectories };
	}

	/** Reconstructs a Fluid snapshot tree from a flattened summary manifest. */
	public async getSnapshotTree(version?: IVersion): Promise<ISnapshotTree | null> {
		const versions = version === undefined ? await this.getVersions(null, 1) : [version];
		const selected = versions[0];
		if (selected === undefined) {
			return null;
		}
		const treeId = selected.treeId ?? selected.id;
		const projected = treeId.startsWith("w:");
		const digest = projected ? treeId.slice(2) : treeId;
		if (!/^[0-9a-f]{64}$/u.test(digest)) throw new Error("invalid snapshot digest");
		const { entries, emptyDirectories } = await this.readSummary(
			hexToBytes(digest),
			projected,
		);
		return SeaDocumentStorage.snapshotTree(selected.id, entries, emptyDirectories);
	}

	/** Uploads an immutable blob and returns its hexadecimal content digest. */
	public async createBlob(file: ArrayBufferLike): Promise<ICreateBlobResponse> {
		const upload = await this.client.uploadBlob(new Uint8Array(file));
		return { id: bytesToHex(upload.digest) };
	}

	/** Reads an immutable blob by hexadecimal content digest. */
	public async readBlob(id: string): Promise<ArrayBufferLike> {
		return (await this.client.fetchBlob(hexToBytes(id))).slice().buffer;
	}

	/** Uploads a full summary, staging publication until proposal submission when supported. */
	public async uploadSummaryWithContext(
		summary: ISummaryTree,
		context: ISummaryContext,
	): Promise<string> {
		return this.client.withSummaryDocument(() => this.stageSummary(summary, context));
	}

	/** Resolve the parent and stage the proposal within the same document. */
	private async stageSummary(
		summary: ISummaryTree,
		context: ISummaryContext,
	): Promise<string> {
		const parentHandle = context.ackHandle ?? context.proposalHandle;
		const parentSnapshot =
			parentHandle === undefined
				? undefined
				: await this.client.snapshot(hexToBytes(parentHandle));
		const digest = await this.writeTree(summary, { parent: parentSnapshot });
		const eventSequenceNumber =
			context.referenceSequenceNumber -
			(this.client.applicationSequenceOffset ?? applicationSequenceOffset);
		const atEvent =
			eventSequenceNumber <= 0
				? this.client.positionForSequence(0)
				: this.client.positionForSequence(eventSequenceNumber);
		if (eventSequenceNumber > 0 && atEvent === undefined) {
			throw new Error(
				`no Sea position is mapped to Fluid sequence ${context.referenceSequenceNumber}`,
			);
		}
		const publish = this.client.stageSnapshotRoot ?? this.client.publishSnapshotRoot;
		const snapshotId = await publish.call(this.client, parentSnapshot?.id, atEvent, digest);
		return bytesToHex(snapshotId);
	}

	/** Reconstructs a full summary tree from a published summary handle. */
	public async downloadSummary(handle: ISummaryHandle): Promise<ISummaryTree> {
		if (handle.handleType !== summaryType.tree) {
			throw new Error("only full summary-tree handles are supported");
		}
		const digest = hexToBytes(handle.handle);
		const snapshot = await this.client.snapshot(digest);
		const { entries, emptyDirectories } = await this.readSummary(
			snapshot?.publishedRoot ?? digest,
			snapshot?.projected ?? false,
		);
		const tree: ISummaryTree = { type: summaryType.tree, tree: Object.create(null) };
		for (const path of emptyDirectories) this.summaryDirectory(tree, path.split("/"));
		for (const entry of entries) {
			const parts = decodePath(entry.path).split("/");
			const name = parts.pop() as string;
			this.summaryDirectory(tree, parts).tree[name] = {
				type: summaryType.blob,
				content: await this.client.fetchBlob(entry.blob),
			};
		}
		return tree;
	}

	/** Satisfies the storage interface; this adapter owns no independent resources. */
	public dispose(): void {}

	/** Uploads and publishes the detached container's initial full summary. */
	public async uploadInitialSummary(summary: ISummaryTree): Promise<void> {
		await this.client.withSummaryDocument(async () => {
			const digest = await this.writeTree(summary, { parent: undefined });
			await this.client.publishSnapshotRoot(undefined, undefined, digest);
		});
	}

	/**
	 * Uploads a direct summary without publishing it, preserving referenced directory subtrees.
	 * Handles resolve against baseRoot, independently of the expected parent used for publication.
	 */
	public async uploadSummaryTree(
		summary: ISummaryTree,
		baseRoot?: Uint8Array,
	): Promise<Uint8Array> {
		const base = baseRoot === undefined ? undefined : Uint8Array.from(baseRoot);
		return this.client.withSummaryDocument(() => this.writeTree(summary, { base }));
	}

	/** Resolve handles before admitting any leaf writes. */
	private async writeTree(summary: ISummaryTree, source: SummarySource): Promise<Uint8Array> {
		const projected = "parent" in source;
		const handles: PendingHandle[] = [];
		const prepare = (tree: ISummaryTree): SummaryDirectory => {
			const directory = new SummaryDirectory();
			for (const [name, object] of Object.entries(tree.tree)) {
				checkSegment(name);
				switch (object.type) {
					case summaryType.tree:
						directory.children.set(name, prepare(object));
						break;
					case summaryType.blob:
						directory.children.set(name, { content: object.content });
						break;
					case 3:
						handles.push({
							directory,
							name,
							handle: object,
							path: handleSegments(object.handle),
						});
						break;
					case 4:
						directory.children.set(name, { kind: "blob", bytes: hexToBytes(object.id) });
						break;
					default:
						throw new Error("unsupported summary object");
				}
			}
			return directory;
		};
		const app = summary.tree[".app"];
		const protocol = summary.tree[".protocol"];
		const wrapped =
			projected && app?.type === summaryType.tree && protocol?.type === summaryType.tree;
		const root = prepare(wrapped ? app : summary);
		const metadata = wrapped ? prepare(protocol) : undefined;
		const lookup =
			handles.length === 0
				? undefined
				: await this.resolveHandles(
						handles,
						source,
						wrapped && Object.hasOwn(app.tree, ".protocol"),
					);
		if (metadata !== undefined) await this.mergeChild(root, ".protocol", metadata, lookup);
		return new SummaryWriter(this.client).write(root);
	}

	/** Only overlapping app and protocol directories need expansion, including tree handles. */
	private async mergeChild(
		parent: SummaryDirectory,
		name: string,
		incoming: SummaryChild,
		lookup: DirectoryLookup | undefined,
	): Promise<void> {
		const existing = parent.children.get(name);
		if (existing === undefined) {
			parent.children.set(name, incoming);
			return;
		}
		const expand = async (child: SummaryChild): Promise<SummaryDirectory> => {
			if (child instanceof SummaryDirectory) return child;
			if (!("kind" in child) || child.kind !== "node" || lookup === undefined)
				throw new Error("duplicate or colliding summary path");
			return new SummaryDirectory(await lookup(child.bytes));
		};
		const target = await expand(existing);
		for (const [key, value] of (await expand(incoming)).children)
			await this.mergeChild(target, key, value, lookup);
		parent.children.set(name, target);
	}

	/** Resolve only against the selected baseline, independently of the publication fence. */
	private async resolveHandles(
		handles: readonly PendingHandle[],
		source: SummarySource,
		mergeProtocol: boolean,
	): Promise<DirectoryLookup> {
		const projected = "parent" in source;
		const base = projected ? source.parent?.publishedRoot : source.base;
		if (base === undefined)
			throw new Error("summary handle requires an acknowledged parent snapshot");
		const digest =
			projected && source.parent?.projected
				? (await this.client.resolveSnapshot(base, false)).summaryRoot
				: base;
		// Avoid a separate round trip per ancestor when projected handles fan out.
		const indexed =
			projected && (mergeProtocol || handles.some(({ path }) => path.length > 1))
				? await this.client.fetchSummaryDirectories?.(digest)
				: undefined;
		const directories = new Map<string, ReadonlyMap<string, SeaTreeId>>();
		const lookup: DirectoryLookup = async (bytes) => {
			const key = digestKey(bytes);
			let children = directories.get(key);
			if (children === undefined) {
				children = indexed?.(bytes) ?? (await readDirectory(this.client, bytes));
				directories.set(key, children);
			}
			return children;
		};
		for (const { directory, name, handle, path } of handles) {
			let id: SeaTreeId = { kind: "node", bytes: digest };
			for (const segment of path) {
				if (id.kind !== "node")
					throw new Error(`invalid summary handle path: ${handle.handle}`);
				const entry: SeaTreeId | undefined = (await lookup(id.bytes)).get(segment);
				if (entry === undefined)
					throw new Error(`summary handle does not resolve: ${handle.handle}`);
				id = entry;
			}
			const expected =
				handle.handleType === summaryType.tree
					? "node"
					: handle.handleType === summaryType.blob || handle.handleType === 4
						? "blob"
						: undefined;
			if (id.kind !== expected)
				throw new Error(`summary handle kind does not match: ${handle.handle}`);
			directory.children.set(name, id);
		}
		return lookup;
	}

	/** Reconstructs Fluid's snapshot-tree shape from a flat summary manifest. */
	public static snapshotTree(
		id: string,
		entries: readonly SummaryEntry[],
		emptyDirectories: readonly string[] = [],
	): ISnapshotTree {
		const root: ISnapshotTree = { id, blobs: Object.create(null), trees: Object.create(null) };
		const directory = (parts: string[]): ISnapshotTree => {
			let parent = root;
			for (const part of parts) {
				parent = parent.trees[part] ??= {
					blobs: Object.create(null),
					trees: Object.create(null),
				};
			}
			return parent;
		};
		for (const path of emptyDirectories) directory(path.split("/"));
		for (const entry of entries) {
			const parts = decodePath(entry.path).split("/");
			const name = parts.pop() as string;
			directory(parts).blobs[name] = bytesToHex(entry.blob);
		}
		return root;
	}

	/** Creates ancestors even when the path has no blob descendants. */
	private summaryDirectory(tree: ISummaryTree, parts: string[]): ISummaryTree {
		let parent = tree;
		for (const part of parts) {
			const existing = parent.tree[part];
			if (existing === undefined) {
				const child: ISummaryTree = { type: summaryType.tree, tree: Object.create(null) };
				parent.tree[part] = child;
				parent = child;
			} else if (existing.type === summaryType.tree) {
				parent = existing;
			} else {
				throw new Error(`summary path collides at ${part}`);
			}
		}
		return parent;
	}
}
