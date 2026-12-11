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
import { serializedSummarySize, TestTreeProviderLite } from "../utils.js";

import {
	defaultShape,
	editDocument,
	generateDocument,
	type DocumentShape,
} from "./generate.js";
import { configuration, getDocument } from "./schema.js";

/** Generation and sequencing inputs, independent of any test runner. */
export interface HistoryFixtureOptions {
	/** Number of clients to create. Must be a positive safe integer. Defaults to 2. */
	readonly clientCount?: number;
	readonly seed?: number;
	readonly shape?: Partial<DocumentShape>;
	readonly editCount?: number;
	readonly treeOptions?: SharedTreeOptions;
}

/**
 * A saved summary and the information needed to reload this test fixture.
 *
 * @remarks
 * Capture/reload does not support active local forks or revertibles.
 * They can keep commits in memory that the summary does not save.
 */
export interface HistorySnapshot {
	readonly summary: ISummaryTree;
	readonly compressor: SerializedIdCompressorWithNoSession;
	readonly sequenceNumber: number;
	readonly minimumSequenceNumber: number;
	readonly content: unknown;
	/**
	 * Number of commits in the first client's live history after summarizing.
	 * This is not a count of the commits saved in the summary.
	 */
	readonly retainedCommits: number;
	/**
	 * Commit IDs from the first client's live history after summarizing, newest first.
	 */
	readonly revisions: readonly string[];
	readonly treeOptions: SharedTreeOptions;
}

/** Live clients for correctness tests or untimed benchmark setup. */
export interface HistoryFixture {
	readonly trees: readonly ISharedTree[];
	readonly views: readonly TreeView<typeof configuration.schema>[];
	synchronize(): void;
	/** Publishes two acknowledgment edits per client; adds commits and changes revision counters. */
	advanceCollaboration(): void;
	/**
	 * Synchronizes all clients and saves a summary.
	 *
	 * @remarks
	 * Dispose local forks and release revertibles first if you need to reload the result.
	 * Otherwise, reload checks can fail because some commits exist only in memory.
	 */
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

function revisions(view: TreeView<typeof configuration.schema>): string[] {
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
					getDocument(view.root).revision++;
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

function getClientCount(clientCount = 2): number {
	if (!Number.isSafeInteger(clientCount) || clientCount < 1) {
		throw new RangeError("clientCount must be a positive safe integer");
	}
	return clientCount;
}

/** Builds and sequences clients, retaining history by default before initialization and edits. */
export function createHistoryFixture(options: HistoryFixtureOptions = {}): HistoryFixture {
	const clientCount = getClientCount(options.clientCount);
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
	const provider = new TestTreeProviderLite(
		clientCount,
		configuredSharedTree(treeOptions).getFactory(),
	);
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
 * Reloads a saved fixture into new clients with fresh ID-compressor sessions.
 *
 * @remarks
 * Use snapshots captured without active local forks or revertibles.
 * Otherwise, the saved live-history count and IDs can include commits missing from the summary, so loading can fail.
 * Loading alone does not trim history.
 * Setting `applyBoundary: true` or processing new messages allows trimming.
 */
export async function loadHistoryFixture(
	snapshot: HistorySnapshot,
	options: {
		/** Number of clients to create. Must be a positive safe integer. Defaults to 2. */
		readonly clientCount?: number;
		readonly retainHistory?: boolean | number;
		/**
		 * Delivers the captured minimum sequence number in an empty test message.
		 * This lets normal message processing trim eligible history.
		 * Defaults to false.
		 */
		readonly applyBoundary?: boolean;
	} = {},
): Promise<HistoryFixture> {
	const clientCount = getClientCount(options.clientCount);
	const treeOptions = {
		...snapshot.treeOptions,
		retainHistory: options.retainHistory ?? snapshot.treeOptions.retainHistory,
	};
	const factory = configuredSharedTree(treeOptions).getFactory();
	const network = new MockContainerRuntimeFactory();
	network.sequenceNumber = snapshot.sequenceNumber;
	const compressors = Array.from({ length: clientCount }, () =>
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
 * Measures summary JSON bytes, EditManager blob bytes, and live commit counts.
 *
 * @remarks
 * The EditManager size includes data needed for correctness, not just optional history.
 * Counts are read after summarizing, which can trim history.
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
		wholeSummaryBytes: serializedSummarySize(summary),
		retainedCostBytes: calculateStats(history).totalBlobSize,
		retainedCommits: asAlpha(fixture.views[0]).branchHistory.length,
		eligibleCommits: eligibleCount?.(fixture.trees[0]),
	};
}
