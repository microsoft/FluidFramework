/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { makeRandom } from "@fluid-private/stochastic-test-utils";
import { SummaryType, type ISummaryTree } from "@fluidframework/driver-definitions/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";
import {
	createSessionId,
	deserializeIdCompressor,
	serializeIdCompressor,
	SerializationVersion,
	type SerializedIdCompressorWithNoSession,
} from "@fluidframework/id-compressor/internal";
import { calculateStats } from "@fluidframework/runtime-utils/internal";
import {
	MockContainerRuntimeFactory,
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";

import { asAlpha } from "../../api.js";
import {
	ForestTypeOptimized,
	TreeAlpha,
	type SharedTreeOptions,
} from "../../shared-tree/index.js";
import type { TreeView } from "../../simple-tree/index.js";
import { configuredSharedTree, type ISharedTree } from "../../treeFactory.js";
import { TestTreeProviderLite } from "../utils.js";

import {
	defaultShape,
	editDocument,
	generateDocument,
	type DocumentShape,
} from "./generate.js";
import { configuration, type Document } from "./schema.js";

/** Generation and sequencing inputs, independent of any test runner. */
export interface HistoryFixtureOptions {
	readonly seed?: number;
	readonly shape?: Partial<DocumentShape>;
	readonly editCount?: number;
	readonly treeOptions?: SharedTreeOptions;
}

/** Raw SharedTree summary plus the runtime state needed to load its retained history. */
export interface HistorySnapshot {
	readonly summary: ISummaryTree;
	readonly compressor: SerializedIdCompressorWithNoSession;
	readonly sequenceNumber: number;
	readonly minimumSequenceNumber: number;
	readonly content: unknown;
	readonly retainedCommits: number;
	readonly revisions: readonly string[];
	readonly treeOptions: SharedTreeOptions;
}

/** Live clients for correctness tests or untimed benchmark setup. */
export interface HistoryFixture {
	readonly trees: readonly ISharedTree[];
	readonly views: readonly TreeView<typeof Document>[];
	synchronize(): void;
	/** Publishes acknowledgment edits from both clients; adds commits and changes revision counters. */
	advanceCollaboration(): void;
	/** Sequences messages and captures history outside transactions. Local handles and forks are not serialized. */
	capture(): Promise<HistorySnapshot>;
	/** Registers cleanup for test-owned forks, revertibles, or subscriptions. Runs before views close. */
	defer(cleanup: () => void): void;
	dispose(): void;
}

interface FixtureRuntime {
	readonly trees: readonly ISharedTree[];
	readonly compressors: readonly IIdCompressor[];
	synchronize(): void;
	boundary(): { sequenceNumber: number; minimumSequenceNumber: number };
}

function revisions(view: TreeView<typeof Document>): string[] {
	const result: string[] = [];
	for (
		let commit = asAlpha(view).branchHistory.getHead();
		commit !== undefined;
		commit = commit.getParent()
	) {
		result.push(commit.revision);
	}
	return result;
}

function openFixture(runtime: FixtureRuntime, treeOptions: SharedTreeOptions): HistoryFixture {
	const views = runtime.trees.map((tree) => tree.viewWith(configuration));
	const cleanups: (() => void)[] = [];
	let disposed = false;
	return {
		trees: runtime.trees,
		views,
		synchronize: () => runtime.synchronize(),
		advanceCollaboration: () => {
			runtime.synchronize();
			// The second round delivers each client's updated reference sequence number.
			for (let round = 0; round < 2; round++) {
				for (const view of views) {
					view.root.revision++;
					runtime.synchronize();
				}
			}
		},
		capture: async () => {
			runtime.synchronize();
			const content = TreeAlpha.exportVerbose(views[0].root);
			for (const view of views) {
				assert.deepEqual(TreeAlpha.exportVerbose(view.root), content);
			}
			const { summary } = await runtime.trees[0].summarize(true);
			return {
				summary,
				compressor: serializeIdCompressor(runtime.compressors[0], false),
				...runtime.boundary(),
				content,
				retainedCommits: asAlpha(views[0]).branchHistory.length,
				revisions: revisions(views[0]),
				treeOptions: { ...treeOptions },
			};
		},
		defer: (cleanup) => {
			assert(!disposed, "The fixture has been disposed");
			cleanups.push(cleanup);
		},
		dispose: () => {
			if (disposed) {
				return;
			}
			disposed = true;
			const errors: unknown[] = [];
			for (const cleanup of [
				...cleanups.reverse(),
				...views.map((view) => () => view.dispose()),
			]) {
				try {
					cleanup();
				} catch (error) {
					errors.push(error);
				}
			}
			if (errors.length > 0) {
				throw new AggregateError(errors, "Fixture cleanup failed");
			}
		},
	};
}

/** Builds and sequences two clients, retaining history before initialization and edits. */
export function createHistoryFixture(options: HistoryFixtureOptions = {}): HistoryFixture {
	const seed = options.seed ?? 42;
	if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xff_ff_ff_ff) {
		throw new RangeError("seed must be an unsigned 32-bit integer");
	}
	const editCount = options.editCount ?? 0;
	if (!Number.isSafeInteger(editCount) || editCount < 0) {
		throw new RangeError("editCount must be a nonnegative safe integer");
	}
	const root = generateDocument({ ...defaultShape, ...options.shape }, makeRandom(seed));
	const treeOptions: SharedTreeOptions = {
		minVersionForCollab: "3.14.0",
		forest: ForestTypeOptimized,
		retainHistory: true,
		...options.treeOptions,
	};
	const provider = new TestTreeProviderLite(2, configuredSharedTree(treeOptions).getFactory());
	const view = provider.trees[0].viewWith(configuration);
	try {
		view.initialize(root);
		editDocument(view, editCount, seed);
		provider.synchronizeMessages();
	} finally {
		view.dispose();
	}
	return openFixture(
		{
			trees: provider.trees,
			compressors: provider.trees.map((tree) => provider.getCompressor(tree)),
			synchronize: () => provider.synchronizeMessages(),
			boundary: () => ({
				sequenceNumber: provider.sequenceNumber,
				minimumSequenceNumber: provider.minimumSequenceNumber,
			}),
		},
		treeOptions,
	);
}

/**
 * Loads independent live clients with fresh compressor sessions.
 * Loading preserves captured history until applyBoundary or new messages supply an MSN.
 */
export async function loadHistoryFixture(
	snapshot: HistorySnapshot,
	options: {
		readonly retainHistory?: boolean | number;
		readonly applyBoundary?: boolean;
	} = {},
): Promise<HistoryFixture> {
	const treeOptions = {
		...snapshot.treeOptions,
		retainHistory: options.retainHistory ?? snapshot.treeOptions.retainHistory,
	};
	const factory = configuredSharedTree(treeOptions).getFactory();
	const network = new MockContainerRuntimeFactory();
	network.sequenceNumber = snapshot.sequenceNumber;
	const compressors = [0, 1].map(() =>
		deserializeIdCompressor(snapshot.compressor, createSessionId(), SerializationVersion.V3),
	);
	const trees: ISharedTree[] = [];
	const clients: ReturnType<typeof network.createContainerRuntime>[] = [];
	for (const [index, compressor] of compressors.entries()) {
		const runtime = new MockFluidDataStoreRuntime({
			clientId: `loaded-${index}`,
			idCompressor: compressor,
		});
		const client = network.createContainerRuntime(runtime);
		clients.push(client);
		client.deltaManager.lastSequenceNumber = snapshot.sequenceNumber;
		client.deltaManager.initialSequenceNumber = snapshot.sequenceNumber;
		client.deltaManager.minimumSequenceNumber = snapshot.minimumSequenceNumber;
		network.minSeq.set(client.clientId, snapshot.minimumSequenceNumber);
		const services = {
			deltaConnection: runtime.createDeltaConnection(),
			objectStorage: MockStorage.createFromSummary(snapshot.summary),
		};
		const tree = (await factory.load(
			runtime,
			`loaded-${index}`,
			services,
			factory.attributes,
		)) as ISharedTree;
		tree.connect(services);
		trees.push(tree);
	}
	const fixture = openFixture(
		{
			trees,
			compressors,
			synchronize: () => network.processAllMessages(),
			boundary: () => ({
				sequenceNumber: network.sequenceNumber,
				minimumSequenceNumber: network.getMinSeq(),
			}),
		},
		treeOptions,
	);
	try {
		for (const view of fixture.views) {
			assert.deepEqual(TreeAlpha.exportVerbose(view.root), snapshot.content);
			assert.equal(asAlpha(view).branchHistory.length, snapshot.retainedCommits);
			assert.deepEqual(revisions(view), snapshot.revisions);
		}
		if (options.applyBoundary === true) {
			// SharedTree summaries omit the MSN. Deliver the captured boundary, not a guessed one.
			network.sequenceNumber++;
			for (const tree of trees) {
				tree.kernel.processMessagesCore({
					envelope: {
						type: "op",
						clientId: "boundary",
						timestamp: 0,
						sequenceNumber: network.sequenceNumber,
						referenceSequenceNumber: snapshot.sequenceNumber,
						minimumSequenceNumber: snapshot.minimumSequenceNumber,
					},
					local: false,
					messagesContent: [],
				});
			}
			for (const client of clients) {
				client.deltaManager.lastSequenceNumber = network.sequenceNumber;
			}
		}
		return fixture;
	} catch (error) {
		fixture.dispose();
		throw error;
	}
}

/**
 * Measures whole-summary and retained-cost blob payload bytes.
 */
export async function measureHistory(
	fixture: HistoryFixture,
	eligibleCount?: (tree: ISharedTree) => number,
) {
	const { summary, stats } = await fixture.trees[0].summarize(true);
	assert.equal(stats.handleNodeCount, 0, "Measurements require full summary blobs");
	const indexes = summary.tree.indexes;
	assert(indexes?.type === SummaryType.Tree, "The summary must contain tree indexes");
	const history = indexes.tree.EditManager;
	assert(history !== undefined, "The summary must contain retained-history data");
	return {
		wholeSummaryBytes: stats.totalBlobSize,
		retainedCostBytes: calculateStats(history).totalBlobSize,
		retainedCommits: asAlpha(fixture.views[0]).branchHistory.length,
		eligibleCommits: eligibleCount?.(fixture.trees[0]),
	};
}
