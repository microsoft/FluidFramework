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
	compareBytes,
	encoder,
	hexToBytes,
	summaryType,
} from "./lifecycleHelpers.js";
import type { SeaDriverClient, SummaryEntry } from "./wasmClient.js";
import {
	checkSegment,
	decodePath,
	handleSegments,
	readDirectory,
	SummaryDirectory,
	SummaryWriter,
	uploadAll,
} from "./summaryCodec.js";

/** A published summary and the entries used to construct it. */
interface UploadedSummary {
	/** Content digest returned by summary publication. */
	readonly digest: Uint8Array;
	/** Canonically ordered flattened summary entries. */
	readonly entries: readonly SummaryEntry[];
}

/** A summary blob retained without encoding or copying its content until upload admission. */
interface PendingBlob {
	/** Canonical manifest path for the uploaded blob. */
	readonly path: Uint8Array;
	/** Caller-owned content kept until its upload completes. */
	readonly content: string | Uint8Array;
}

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
	): Promise<readonly SummaryEntry[]> {
		if (!projected) return this.client.fetchSummary(root);
		const { summaryRoot, prefetchedRoot } = await this.client.resolveSnapshot(root, true);
		return this.client.fetchSummary(summaryRoot, prefetchedRoot);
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
		const entries = await this.readSummary(hexToBytes(digest), projected);
		return SeaDocumentStorage.snapshotTree(selected.id, entries);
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
		const parentEntries =
			parentSnapshot === undefined
				? undefined
				: await this.readSummary(parentSnapshot.publishedRoot, parentSnapshot.projected);
		const uploaded = await this.uploadSummary(summary, parentEntries);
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
		const snapshotId = await publish.call(
			this.client,
			parentSnapshot?.id,
			atEvent,
			uploaded.digest,
		);
		return bytesToHex(snapshotId);
	}

	/** Reconstructs a full summary tree from a published summary handle. */
	public async downloadSummary(handle: ISummaryHandle): Promise<ISummaryTree> {
		if (handle.handleType !== summaryType.tree) {
			throw new Error("only full summary-tree handles are supported");
		}
		const digest = hexToBytes(handle.handle);
		const snapshot = await this.client.snapshot(digest);
		const entries = await this.readSummary(
			snapshot?.publishedRoot ?? digest,
			snapshot?.projected ?? false,
		);
		const tree: ISummaryTree = { type: summaryType.tree, tree: Object.create(null) };
		for (const entry of entries) {
			this.insertSummaryBlob(
				tree,
				decodePath(entry.path),
				await this.client.fetchBlob(entry.blob),
			);
		}
		return tree;
	}

	/** Satisfies the storage interface; this adapter owns no independent resources. */
	public dispose(): void {}

	/** Uploads and publishes the detached container's initial full summary. */
	public async uploadInitialSummary(summary: ISummaryTree): Promise<void> {
		await this.client.withSummaryDocument(async () => {
			const uploaded = await this.uploadSummary(summary);
			await this.client.publishSnapshotRoot(undefined, undefined, uploaded.digest);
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
		return this.client.withSummaryDocument(() => this.writeTree(summary, base));
	}

	/** Resolve handles before admitting any leaf writes. */
	private async writeTree(summary: ISummaryTree, baseRoot?: Uint8Array): Promise<Uint8Array> {
		const directories = new Map<string, Promise<Map<string, SeaTreeId>>>();
		const lookup = (id: Uint8Array): Promise<Map<string, SeaTreeId>> => {
			const key = bytesToHex(id);
			let read = directories.get(key);
			if (read === undefined) {
				read = readDirectory(this.client, id);
				directories.set(key, read);
			}
			return read;
		};
		const resolve = async (handle: ISummaryHandle): Promise<SeaTreeId> => {
			if (baseRoot === undefined)
				throw new Error("summary handle requires an acknowledged base snapshot");
			let id: SeaTreeId = { kind: "node", bytes: baseRoot };
			for (const segment of handleSegments(handle.handle)) {
				if (id.kind !== "node")
					throw new Error(`invalid summary handle path: ${handle.handle}`);
				const entry = (await lookup(id.bytes)).get(segment);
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
			return id;
		};
		// Resolve every reference before admitting uploads, without visiting reused subtrees.
		const prepare = async (tree: ISummaryTree): Promise<SummaryDirectory> => {
			const directory = new SummaryDirectory();
			for (const [name, object] of Object.entries(tree.tree)) {
				checkSegment(name);
				switch (object.type) {
					case summaryType.tree:
						directory.children.set(name, await prepare(object));
						break;
					case summaryType.blob:
						directory.children.set(name, { content: object.content });
						break;
					case 3:
						directory.children.set(name, await resolve(object));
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
		return new SummaryWriter(this.client).write(await prepare(summary));
	}

	/** Flattens, uploads, and publishes a full summary in canonical path order. */
	private async uploadSummary(
		summary: ISummaryTree,
		parentEntries?: readonly SummaryEntry[],
	): Promise<UploadedSummary> {
		const entries: SummaryEntry[] = [];
		const blobs: PendingBlob[] = [];
		const app = summary.tree[".app"];
		const protocol = summary.tree[".protocol"];
		if (app?.type === summaryType.tree && protocol?.type === summaryType.tree) {
			this.flattenSummary(app, "", entries, blobs, parentEntries);
			this.flattenSummary(protocol, ".protocol", entries, blobs, parentEntries);
		} else {
			this.flattenSummary(summary, "", entries, blobs, parentEntries);
		}
		await uploadAll(blobs, async (blob) => {
			const payload =
				typeof blob.content === "string" ? encoder.encode(blob.content) : blob.content;
			const upload = await this.client.uploadBlob(payload);
			entries.push({ path: blob.path, blob: upload.digest });
		});
		entries.sort((left, right) => compareBytes(left.path, right.path));
		const publication = await this.client.publishSummary(entries);
		return { digest: publication.digest, entries };
	}

	/** Validates handles and collects blobs before any summary upload starts. */
	private flattenSummary(
		summary: ISummaryTree,
		prefix: string,
		entries: SummaryEntry[],
		blobs: PendingBlob[],
		parentEntries?: readonly SummaryEntry[],
	): void {
		for (const [name, object] of Object.entries(summary.tree)) {
			checkSegment(name);
			const path = prefix.length === 0 ? name : `${prefix}/${name}`;
			if (object.type === summaryType.tree) {
				this.flattenSummary(object, path, entries, blobs, parentEntries);
			} else if (object.type === summaryType.blob) {
				blobs.push({ path: encoder.encode(path), content: object.content });
			} else if (object.type === 4) {
				entries.push({ path: encoder.encode(path), blob: hexToBytes(object.id) });
			} else if (object.type === 3) {
				if (parentEntries === undefined) {
					throw new Error("summary handle requires an acknowledged parent snapshot");
				}
				const target = handleSegments(object.handle).join("/");
				if (object.handleType === summaryType.blob || object.handleType === 4) {
					const referenced = parentEntries.find((entry) => decodePath(entry.path) === target);
					if (referenced === undefined) {
						throw new Error(`summary handle does not resolve: ${object.handle}`);
					}
					entries.push({ path: encoder.encode(path), blob: referenced.blob });
				} else if (object.handleType === summaryType.tree) {
					const targetPrefix = target.length === 0 ? "" : `${target}/`;
					const referenced = parentEntries.filter((entry) =>
						decodePath(entry.path).startsWith(targetPrefix),
					);
					if (referenced.length === 0) {
						throw new Error(`summary tree handle does not resolve: ${object.handle}`);
					}
					for (const entry of referenced) {
						const suffix = decodePath(entry.path).slice(targetPrefix.length);
						entries.push({
							path: encoder.encode(suffix.length === 0 ? path : `${path}/${suffix}`),
							blob: entry.blob,
						});
					}
				} else {
					throw new Error("nested summary handles are unsupported");
				}
			}
		}
	}

	/** Reconstructs Fluid's snapshot-tree shape from a flat summary manifest. */
	public static snapshotTree(id: string, entries: readonly SummaryEntry[]): ISnapshotTree {
		const root: ISnapshotTree = { id, blobs: Object.create(null), trees: Object.create(null) };
		for (const entry of entries) {
			const parts = decodePath(entry.path).split("/");
			const name = parts.pop();
			if (name === undefined || name.length === 0) {
				throw new Error("invalid empty summary path");
			}
			let parent = root;
			for (const part of parts) {
				parent = parent.trees[part] ??= {
					blobs: Object.create(null),
					trees: Object.create(null),
				};
			}
			parent.blobs[name] = bytesToHex(entry.blob);
		}
		return root;
	}

	/** Inserts one fetched blob into a mutable full-summary tree. */
	private insertSummaryBlob(tree: ISummaryTree, path: string, payload: Uint8Array): void {
		const parts = path.split("/");
		const name = parts.pop();
		if (name === undefined || name.length === 0) {
			throw new Error("invalid empty summary path");
		}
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
		parent.tree[name] = { type: summaryType.blob, content: payload };
	}
}
