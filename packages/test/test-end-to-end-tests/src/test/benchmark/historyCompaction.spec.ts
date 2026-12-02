/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { describeCompat } from "@fluid-private/test-version-utils";
import {
	BenchmarkMode,
	benchmarkIt,
	currentBenchmarkMode,
	ValueType,
	type CollectedData,
} from "@fluid-tools/benchmark";
import { LoaderHeader, type IContainer } from "@fluidframework/container-definitions/internal";
import type { ContainerRuntime } from "@fluidframework/container-runtime/internal";
import { SummaryType, type ISummaryTree } from "@fluidframework/driver-definitions";
import { channelsTreeName } from "@fluidframework/runtime-definitions/internal";
import {
	MockFluidDataStoreRuntime,
	MockStorage,
} from "@fluidframework/test-runtime-utils/internal";
import {
	createSummarizer,
	DataObjectFactoryType,
	summarizeNow,
	waitForContainerConnection,
	type ITestContainerConfig,
	type ITestFluidObject,
} from "@fluidframework/test-utils/internal";
import {
	measureSharedTreeSummary,
	type CompactionPairs,
	type ISharedTree,
	type SharedTreeSummarySizeStats,
} from "@fluidframework/tree/internal/test";

import { createCompactionDocuments } from "./compactionDocuments.js";

type Commit = ReturnType<ISharedTree["kernel"]["getTrunkHead"]>;

function calculateSavingsPercent(beforeBytes: number, afterBytes: number): number | undefined {
	return beforeBytes === 0 ? undefined : (100 * (beforeBytes - afterBytes)) / beforeBytes;
}

function getRetainedCommits(tree: ISharedTree): Commit[] {
	const commits: Commit[] = [];
	for (
		let commit = tree.kernel.getTrunkHead();
		commit.parent !== undefined;
		commit = commit.parent
	) {
		commits.push(commit);
	}
	return commits.reverse();
}

function collectCustomMetadata(commits: Commit[]): unknown[] {
	const metadata: unknown[] = [];
	function visit(node: NonNullable<Commit["customMetadata"]>): void {
		if (node.metadata !== undefined) {
			metadata.push(node.metadata);
		}
		for (const child of node.children ?? []) {
			visit(child);
		}
	}
	for (const commit of commits) {
		if (commit.customMetadata !== undefined) {
			visit(commit.customMetadata);
		}
	}
	return metadata;
}

/** Selects benchmark pairs, times compaction, and measures actual before/after summaries. */
async function runCompactionBenchmark(
	tree: ISharedTree,
	workload: Commit[],
	groupSize: number,
	selectedCount: number,
): Promise<{
	compactionMs: number;
	pairSelectionMs: number;
	pairs: CompactionPairs<Commit["change"]>;
	before: {
		size: SharedTreeSummarySizeStats;
	};
	after: {
		summary: ISummaryTree;
		size: SharedTreeSummarySizeStats;
	};
}> {
	const beforeSummary = await tree.summarize(true);
	const before = {
		size: measureSharedTreeSummary(beforeSummary),
	};
	const beforeCommits = getRetainedCommits(tree);
	const unchangedCommits = workload.slice(selectedCount);
	const unchangedState = unchangedCommits.map((commit) => ({
		commit,
		parent: commit.parent,
		change: commit.change,
		customMetadata: commit.customMetadata,
	}));
	const pairSelectionStart = performance.now();
	const pairs: [Commit, Commit][] = [];
	for (let start = 0; start < selectedCount; start += groupSize) {
		let remaining = workload.slice(start, Math.min(start + groupSize, selectedCount));
		while (remaining.length > 1) {
			const survivors: Commit[] = [];
			for (let index = 0; index < remaining.length; index += 2) {
				const parent = remaining[index];
				const target = remaining[index + 1];
				if (target === undefined) {
					survivors.push(parent);
				} else {
					pairs.push([parent, target]);
					survivors.push(target);
				}
			}
			remaining = survivors;
		}
	}
	const pairSelectionMs = performance.now() - pairSelectionStart;
	const absorbed = new Set(pairs.map(([parent]) => parent.revision));
	// Pair selection, measurement, and verification are outside the timed production call.
	const startTime = performance.now();
	const result = tree.kernel.compactHistory(pairs);
	const compactionMs = performance.now() - startTime;
	assert.equal(result, true);
	const remainingCommits = getRetainedCommits(tree);
	assert.deepEqual(
		remainingCommits,
		beforeCommits.filter((commit) => !absorbed.has(commit.revision)),
	);
	for (const { commit, parent, change, customMetadata } of unchangedState) {
		assert.equal(commit.parent, parent);
		assert.equal(commit.change, change);
		assert.equal(commit.customMetadata, customMetadata);
	}
	const afterSummary = await tree.summarize(true);
	const after = {
		summary: afterSummary.summary,
		size: measureSharedTreeSummary(afterSummary),
	};
	return {
		compactionMs,
		pairSelectionMs,
		pairs,
		before,
		after,
	};
}

describeCompat(
	"SharedTree history compaction summary size",
	"NoCompat",
	(getTestObjectProvider, apis) => {
		const { SchemaFactory, TreeViewConfiguration, TreeBeta, configuredSharedTree, asAlpha } =
			apis.dataRuntime.packages.tree;
		const sf = new SchemaFactory("history-compaction-benchmark");
		class Row extends sf.object("Row", { id: sf.number, value: sf.string }) {}
		class Rows extends sf.array("Rows", Row) {}
		class Document extends sf.object("Document", { rows: Rows, acknowledgment: sf.number }) {}
		const viewConfig = new TreeViewConfiguration({ schema: Document });
		const performanceMode = currentBenchmarkMode === BenchmarkMode.Performance;
		const smallProfile = { name: "small", rowCount: 10, opCount: 12, groupedSize: 5 };
		const defaultProfile = performanceMode
			? { name: "large", rowCount: 10_000, opCount: 1000, groupedSize: 100 }
			: smallProfile;
		const rowOverride = process.env.FLUID_TEST_COMPACTION_ROW_COUNT;
		const editOverride = process.env.FLUID_TEST_COMPACTION_EDIT_COUNT;
		const configuredProfile = {
			...defaultProfile,
			name:
				rowOverride === undefined && editOverride === undefined
					? defaultProfile.name
					: `custom-${defaultProfile.name}`,
			rowCount: Number(rowOverride ?? defaultProfile.rowCount),
			opCount: Number(editOverride ?? defaultProfile.opCount),
		};
		assert(
			Number.isSafeInteger(configuredProfile.rowCount) && configuredProfile.rowCount > 0,
			"FLUID_TEST_COMPACTION_ROW_COUNT must be a positive safe integer",
		);
		assert(
			Number.isSafeInteger(configuredProfile.opCount) && configuredProfile.opCount >= 2,
			"FLUID_TEST_COMPACTION_EDIT_COUNT must be a safe integer of at least 2",
		);
		// Overrides replace the large performance profile (or the sole smoke profile).
		// Performance runs always retain the default small profile for comparison.
		const profiles = performanceMode ? [smallProfile, configuredProfile] : [configuredProfile];
		const ids = ["uncompacted", "compacted"] as const;
		const maxAcknowledgmentCount = 10;
		const cases = profiles
			.flatMap((profile) => {
				// For six eligible edits: pair keeps five; groups of five keep two;
				// single keeps one eligible survivor, plus initialization and acknowledgment commits.
				const reductions = [
					{ reduction: "pair", groupSize: 2 },
					{ reduction: "grouped", groupSize: profile.groupedSize },
					{ reduction: "single", groupSize: profile.opCount },
				] as const;
				return createCompactionDocuments(profile.rowCount, profile.opCount).flatMap(
					(document) =>
						(["partial", "full", "fork-protected"] as const).flatMap((eligibility) =>
							reductions.flatMap(({ reduction, groupSize }) =>
								[false, true].flatMap((withMetadata) =>
									([true, 500, 1000] as const).map((retainHistory) => ({
										profile,
										document,
										eligibility,
										reduction,
										groupSize,
										withMetadata,
										retainHistory,
									})),
								),
							),
						),
				);
			})
			.filter(({ profile, eligibility, retainHistory }) => {
				const eligiblePrefix =
					eligibility === "full" ? profile.opCount : Math.floor(profile.opCount / 2);
				// Leave at least two eligible edits after retaining the protected suffix and acknowledgments.
				return (
					eligiblePrefix >= 2 &&
					(retainHistory === true ||
						retainHistory >= profile.opCount - eligiblePrefix + maxAcknowledgmentCount + 2)
				);
			});
		const matrixRows: string[] = [];
		after(() => {
			if (matrixRows.length > 0) {
				process.stdout.write(
					[
						"\nCompaction eligibility matrix (decimal MB; savings from summarizer channel)",
						"Eligibility describes which retained test-edit commits the benchmark selects:",
						"  full: all retained test-edit commits are eligible.",
						"  partial: only an older prefix is eligible; a delayed collaborating client protects newer edits.",
						"  fork-protected: a fork is held at a selected commit; only history before that point is eligible.",
						"Reduction describes how much eligible history is combined:",
						"  pair: combine two adjacent commits into one, removing one commit.",
						"  grouped: combine commits in batches; for example, 1,000 eligible commits in groups of 100 become 10.",
						"  single: combine all eligible commits into one surviving workload commit.",
						"Workload commits are the test edits, not initialization or acknowledgment commits.",
						"The benchmark selects eligible pairs; compaction trusts that selection. Protected commits remain unchanged.",
						"",
						"| Profile | Retain history | Rows | Operations | Reduction | Eligibility | Metadata | Group | Eligible | Selected | Protected | Authored | Trimmed by retention | Workload before | Workload after | Local before MB | Local after MB | Summarizer before MB | Summarizer after MB | Savings | Local ms | Summarizer ms |",
						"| --- | --- | ---: | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
						...matrixRows,
						"",
					].join("\n"),
				);
			}
		});
		for (const {
			profile,
			document,
			eligibility,
			reduction,
			groupSize,
			withMetadata,
			retainHistory,
		} of cases) {
			const { rowCount, opCount } = profile;
			const factory = configuredSharedTree({
				retainHistory,
				minVersionForCollab: "3.14.0",
			}).getFactory();
			const config: ITestContainerConfig = {
				fluidDataObjectType: DataObjectFactoryType.Test,
				registry: ids.map((id) => [id, factory]),
				runtimeOptions: {
					enableRuntimeIdCompressor: "on",
					summaryOptions: { summaryConfigOverrides: { state: "disabled" } },
				},
			};
			const eligiblePrefix = eligibility === "full" ? opCount : Math.floor(opCount / 2);
			const editMetadata = (
				index: number,
			): {
				operation: (typeof document.edits)[number]["operation"];
				editIndex: number;
				rowId: number;
				note: string;
			} => ({
				operation: document.edits[index].operation,
				editIndex: index,
				rowId: document.edits[index].rowId,
				note: "m".repeat(256),
			});
			const authoredMetadata = withMetadata
				? Array.from({ length: opCount }, (_, index) => editMetadata(index))
				: [];
			benchmarkIt({
				title: `profile=${profile.name} ${document.name} reduction=${reduction} eligibility=${eligibility} rows=${rowCount} ops=${opCount} group=${groupSize} retainHistory=${retainHistory} metadata=${withMetadata ? "256-byte-note" : "none"}`,
				run: async (): Promise<CollectedData> => {
					const provider = getTestObjectProvider({ syncSummarizer: true });
					const containers: IContainer[] = [];
					const forks: ReturnType<ISharedTree["kernel"]["getLocalBranch"]>[] = [];
					let laggingContainer: IContainer | undefined;
					// A global ensureSynchronized would resume the intentionally delayed writer.
					const synchronizeActive = async (): Promise<void> =>
						provider.ensureSynchronized(
							...containers.filter((client) => client !== laggingContainer && !client.closed),
						);
					try {
						// Setup: paired channels share the service, content, and collaboration context.
						const container = await provider.makeTestContainer(config);
						containers.push(container);
						await waitForContainerConnection(container);
						const dataObject = (await container.getEntryPoint()) as ITestFluidObject;
						const trees = await Promise.all(
							ids.map(async (id) => dataObject.getSharedObject<ISharedTree>(id)),
						);
						const views = trees.map((tree) => asAlpha(tree.viewWith(viewConfig)));
						for (const view of views) {
							view.initialize({
								rows: document.initialRows.map((row) => ({ ...row })),
								acknowledgment: 0,
							});
						}
						await provider.ensureSynchronized();
						const initialCounts = trees.map((tree) => getRetainedCommits(tree).length);
						assert.equal(initialCounts[0], initialCounts[1]);
						let prefixSequence = container.deltaManager.lastSequenceNumber;
						if (eligibility === "partial") {
							laggingContainer = await provider.loadTestContainer(config);
							containers.push(laggingContainer);
						}
						for (let index = 0; index < opCount; index++) {
							if (laggingContainer !== undefined && index === eligiblePrefix) {
								await provider.ensureSynchronized();
								prefixSequence = container.deltaManager.lastSequenceNumber;
								const laggingObject =
									(await laggingContainer.getEntryPoint()) as ITestFluidObject;
								// Make this a writer and report its prefix progress without editing either tree.
								laggingObject.root.set("compaction-boundary", index);
								await provider.ensureSynchronized();
								await provider.opProcessingController.pauseProcessing(laggingContainer);
								assert(
									laggingContainer.deltaManager.active,
									"The delayed client must be a writer",
								);
							}
							const edit = document.edits[index];
							for (const view of views) {
								view.runTransaction(
									() => {
										switch (edit.operation) {
											case "replace-value":
												view.root.rows[edit.index].value = edit.value;
												break;
											case "insert-row":
												view.root.rows.insertAt(edit.index, {
													id: edit.rowId,
													value: edit.value,
												});
												break;
											case "delete-row":
												view.root.rows.removeAt(edit.index);
												break;
											default:
												assert.fail("Unknown example edit");
										}
									},
									withMetadata ? { customMetadata: editMetadata(index) } : undefined,
								);
							}
						}
						await synchronizeActive();
						const workloadSequence = container.deltaManager.lastSequenceNumber;
						if (laggingContainer !== undefined) {
							assert(laggingContainer.deltaManager.lastSequenceNumber < workloadSequence);
							assert(prefixSequence < workloadSequence);
						}
						for (const [index, tree] of trees.entries()) {
							const retainedCount = getRetainedCommits(tree).length;
							const authoredCount = initialCounts[index] + opCount;
							if (retainHistory === true) {
								assert.equal(retainedCount, authoredCount);
							} else {
								assert(retainedCount <= authoredCount);
								assert(retainedCount >= Math.min(retainHistory, authoredCount));
							}
							assert.equal(tree.kernel.getLocalBranch().getHead(), tree.kernel.getTrunkHead());
						}

						const { container: summaryContainer, summarizer } = await createSummarizer(
							provider,
							container,
							{
								...config,
								runtimeOptions: {
									...config.runtimeOptions,
									summaryOptions: undefined,
								},
							},
						);
						containers.push(summaryContainer);
						await synchronizeActive();
						await summarizeNow(summarizer, {
							reason: "acknowledge uncompacted history",
							fullTree: true,
						});
						await synchronizeActive();
						// Deliver the newer collaboration boundary to each tree through real tree ops.
						let acknowledgmentCount = 0;
						const requiredSequence =
							laggingContainer === undefined ? workloadSequence : prefixSequence;
						for (
							let acknowledgment = 0;
							acknowledgment < maxAcknowledgmentCount;
							acknowledgment++
						) {
							for (const view of views) {
								view.root.acknowledgment++;
							}
							acknowledgmentCount++;
							await synchronizeActive();
							if (
								container.deltaManager.minimumSequenceNumber >= requiredSequence &&
								summaryContainer.deltaManager.minimumSequenceNumber >= requiredSequence
							) {
								break;
							}
						}
						assert(
							summaryContainer.deltaManager.minimumSequenceNumber >= requiredSequence,
							"The summarizer must acknowledge the eligible prefix",
						);
						assert(
							container.deltaManager.minimumSequenceNumber >= requiredSequence,
							"The interactive client must acknowledge the eligible prefix",
						);
						const assertPausedWriter = (): void => {
							if (laggingContainer === undefined) {
								return;
							}
							assert(laggingContainer.deltaManager.lastSequenceNumber < workloadSequence);
							for (const client of [container, summaryContainer]) {
								assert(client.deltaManager.minimumSequenceNumber < workloadSequence);
								assert(
									client.deltaManager.minimumSequenceNumber <=
										laggingContainer.deltaManager.lastSequenceNumber,
									"MSN must remain before every edit authored after the writer was paused",
								);
								assert(
									client
										.getQuorum()
										.getMembers()
										.has(laggingContainer.clientId ?? ""),
								);
							}
						};
						assertPausedWriter();
						const summaryRuntime = (summarizer as unknown as { runtime: ContainerRuntime })
							.runtime;
						const summaryEntryPoint =
							await summaryRuntime.getAliasedDataStoreEntryPoint("default");
						assert(summaryEntryPoint !== undefined);
						const summaryObject = (await summaryEntryPoint.get()) as ITestFluidObject;
						const summaryTrees = await Promise.all(
							ids.map(async (id) => summaryObject.getSharedObject<ISharedTree>(id)),
						);
						// Finish retention trimming before capturing the compaction baseline and selecting pairs.
						await Promise.all(
							[...trees, ...summaryTrees].map(async (tree) => tree.summarize(true)),
						);
						const histories = summaryTrees.map(getRetainedCommits);
						const localHistories = trees.map(getRetainedCommits);
						// Workload edits precede acknowledgment edits; retention removes only the oldest prefix.
						const localWorkloads = localHistories.map((history) =>
							history.slice(0, history.length - acknowledgmentCount).slice(-opCount),
						);
						const summaryWorkloads = histories.map((history) =>
							history.slice(0, history.length - acknowledgmentCount).slice(-opCount),
						);
						const retainedWorkloadCount = localWorkloads[1].length;
						const trimmedWorkloadCount = opCount - retainedWorkloadCount;
						const eligibleCount = Math.max(0, eligiblePrefix - trimmedWorkloadCount);
						const selectedCount =
							reduction === "pair" ? Math.min(2, eligibleCount) : eligibleCount;
						assert(selectedCount >= 2, "Benchmark cases must retain a compactable pair");
						const expectedMetadata = authoredMetadata.slice(trimmedWorkloadCount);
						if (eligibility === "fork-protected") {
							for (const [tree, workload] of [
								[trees[1], localWorkloads[1]],
								[summaryTrees[1], summaryWorkloads[1]],
							] as const) {
								const protectedCommit = workload[eligibleCount];
								assert(
									protectedCommit !== undefined,
									"Expected retained fork-protected history",
								);
								const fork = tree.kernel.getLocalBranch().fork(protectedCommit);
								assert.equal(fork.getHead(), protectedCommit);
								forks.push(fork);
							}
						}
						for (const [index, history] of histories.entries()) {
							assert.deepEqual(collectCustomMetadata(localHistories[index]), expectedMetadata);
							assert.deepEqual(collectCustomMetadata(history), expectedMetadata);
							assert.equal(summaryWorkloads[index].length, retainedWorkloadCount);
							assert.equal(localWorkloads[index].length, retainedWorkloadCount);
							const authoredCount = initialCounts[index] + opCount + acknowledgmentCount;
							if (retainHistory === true) {
								assert.equal(history.length, authoredCount);
							} else if (eligibility === "full" || eligibility === "fork-protected") {
								assert.equal(history.length, Math.min(retainHistory, authoredCount));
							}
							assert.deepEqual(
								history.map((commit) => {
									assert(summaryObject.runtime.idCompressor !== undefined);
									return typeof commit.revision === "string"
										? commit.revision
										: summaryObject.runtime.idCompressor.decompress(commit.revision);
								}),
								localHistories[index].map((commit) => {
									assert(dataObject.runtime.idCompressor !== undefined);
									return typeof commit.revision === "string"
										? commit.revision
										: dataObject.runtime.idCompressor.decompress(commit.revision);
								}),
							);
						}
						const expected = {
							acknowledgment: acknowledgmentCount,
							rows: document.expectedRows,
						};
						const assertContent = (tree: ISharedTree): void => {
							const view = tree.viewWith(viewConfig);
							try {
								assert.deepEqual(TreeBeta.exportConcise(view.root), expected);
							} finally {
								view.dispose();
							}
						};
						summaryTrees.forEach(assertContent);
						const collaborationBoundary = summaryContainer.deltaManager.minimumSequenceNumber;
						const sequenceBeforeCompaction = summaryContainer.deltaManager.lastSequenceNumber;
						const localBoundary = container.deltaManager.minimumSequenceNumber;
						const localSequence = container.deltaManager.lastSequenceNumber;
						for (const tree of trees) {
							assert.equal(tree.kernel.getLocalBranch().getHead(), tree.kernel.getTrunkHead());
						}
						// Act: compact each client independently; the helper times only the production call.
						const localTiming = await runCompactionBenchmark(
							trees[1],
							localWorkloads[1],
							groupSize,
							selectedCount,
						);
						assert.deepEqual(getRetainedCommits(summaryTrees[1]), histories[1]);
						const summarizerTiming = await runCompactionBenchmark(
							summaryTrees[1],
							summaryWorkloads[1],
							groupSize,
							selectedCount,
						);
						// Verify: retained history, metadata, content, and both reload paths.
						assert.equal(
							localTiming.pairs.length,
							selectedCount - Math.ceil(selectedCount / groupSize),
						);
						assert.equal(summarizerTiming.pairs.length, localTiming.pairs.length);
						assert.equal(container.deltaManager.lastSequenceNumber, localSequence);
						assert.equal(container.deltaManager.minimumSequenceNumber, localBoundary);
						assert.deepEqual(getRetainedCommits(trees[0]), localHistories[0]);
						for (const [index, tree] of trees.entries()) {
							assert.deepEqual(TreeBeta.exportConcise(views[index].root), expected);
							assert.deepEqual(
								collectCustomMetadata(getRetainedCommits(tree)),
								expectedMetadata,
							);
						}
						assert.equal(
							summaryContainer.deltaManager.lastSequenceNumber,
							sequenceBeforeCompaction,
						);
						assert.equal(
							summaryContainer.deltaManager.minimumSequenceNumber,
							collaborationBoundary,
						);
						assert.deepEqual(getRetainedCommits(summaryTrees[0]), histories[0]);
						assert.deepEqual(
							collectCustomMetadata(getRetainedCommits(summaryTrees[1])),
							expectedMetadata,
						);
						summaryTrees.forEach(assertContent);
						await synchronizeActive();
						assert.deepEqual(getRetainedCommits(trees[0]), localHistories[0]);
						assert.deepEqual(getRetainedCommits(summaryTrees[0]), histories[0]);
						const localBeforeSummary = await trees[0].summarize(true);
						// Reload locally encoded blobs using the existing channel-load fixture.
						assert(dataObject.runtime.idCompressor !== undefined);
						const localRuntime = new MockFluidDataStoreRuntime({
							idCompressor: dataObject.runtime.idCompressor,
						});
						const localReload = (await factory.load(
							localRuntime,
							"local-reloaded",
							{
								deltaConnection: localRuntime.createDeltaConnection(),
								objectStorage: MockStorage.createFromSummary(localTiming.after.summary),
							},
							factory.attributes,
						)) as ISharedTree;
						const localReloadView = localReload.viewWith(viewConfig);
						try {
							assert.deepEqual(TreeBeta.exportConcise(localReloadView.root), expected);
							assert.deepEqual(
								collectCustomMetadata(getRetainedCommits(localReload)),
								expectedMetadata,
							);
							assert.equal(
								getRetainedCommits(localReload).length,
								getRetainedCommits(trees[1]).length,
							);
						} finally {
							localReloadView.dispose();
						}
						const { summaryTree, summaryVersion } = await summarizeNow(summarizer, {
							reason: "history compaction size",
							fullTree: true,
						});
						const loaded = await provider.loadTestContainer(config, {
							[LoaderHeader.version]: summaryVersion,
						});
						containers.push(loaded);
						const loadedObject = (await loaded.getEntryPoint()) as ITestFluidObject;
						for (const [index, id] of ids.entries()) {
							const tree = await loadedObject.getSharedObject<ISharedTree>(id);
							assert.deepEqual(
								collectCustomMetadata(getRetainedCommits(tree)),
								expectedMetadata,
							);
							assert.equal(
								getRetainedCommits(tree).length,
								getRetainedCommits(summaryTrees[index]).length,
							);
							assertContent(tree);
						}

						const [beforeSummary, afterSummary] = ids.map((id) => {
							let channel = summaryTree;
							for (const key of [
								channelsTreeName,
								summaryObject.runtime.id,
								channelsTreeName,
								id,
							]) {
								const child = channel.tree[key];
								assert(
									child?.type === SummaryType.Tree,
									`Expected full summary tree at ${key}`,
								);
								channel = child;
							}
							return channel;
						});
						const measurements = [
							{
								location: "local",
								before: {
									size: measureSharedTreeSummary(localBeforeSummary),
								},
								after: localTiming.after,
								beforeCommits: localHistories[0].length,
								afterCommits: getRetainedCommits(trees[1]).length,
								timing: localTiming,
							},
							{
								location: "summarizer",
								before: {
									size: measureSharedTreeSummary(beforeSummary),
								},
								after: {
									size: measureSharedTreeSummary(afterSummary),
								},
								beforeCommits: histories[0].length,
								afterCommits: getRetainedCommits(summaryTrees[1]).length,
								timing: summarizerTiming,
							},
						];
						const data = measurements.map((measurement): CollectedData => {
							const { location, beforeCommits, afterCommits, timing } = measurement;
							assert.deepEqual(measurement.before, timing.before);
							assert.deepEqual(measurement.after.size, timing.after.size);
							const [before, after] = [measurement.before, measurement.after].map(
								({ size }) => ({
									...size,
									otherBytes: size.totalBytes - size.forestBytes - size.historyBytes,
								}),
							);
							const pairCount = timing.pairs.length;
							assert.equal(beforeCommits, histories[0].length);
							assert.equal(afterCommits, getRetainedCommits(summaryTrees[1]).length);
							assert.equal(afterCommits, beforeCommits - pairCount);
							const remainingWorkload = retainedWorkloadCount - pairCount;
							const remainingEligible = eligibleCount - pairCount;
							if (reduction === "pair" && eligibleCount >= 2) {
								assert.equal(pairCount, 1, "Only one selected commit should be absorbed");
								assert.equal(remainingWorkload, retainedWorkloadCount - 1);
							}
							if (reduction === "single" && eligibleCount > 0) {
								assert.equal(
									remainingEligible,
									1,
									"The eligible prefix must have one survivor",
								);
								assert.equal(remainingWorkload, retainedWorkloadCount - eligibleCount + 1);
							}
							assert(before.totalBytes > 0);
							assert(pairCount > 0, "Benchmark cases must compact at least one pair");
							assert(Number.isFinite(timing.compactionMs) && timing.compactionMs >= 0);
							// Preserve existing summarizer metric names for report consumers.
							const prefix = location === "local" ? "local." : "";
							const components = (Object.keys(before) as (keyof typeof before)[]).map(
								(name) => {
									const beforeBytes = before[name];
									const afterBytes = after[name];
									assert(
										Number.isFinite(beforeBytes) &&
											beforeBytes >= 0 &&
											Number.isFinite(afterBytes) &&
											afterBytes >= 0,
										"Size measurements must be finite and nonnegative",
									);
									return { name, beforeBytes, afterBytes };
								},
							);
							const savingsBytes = before.totalBytes - after.totalBytes;
							const savingsPercent = calculateSavingsPercent(
								before.totalBytes,
								after.totalBytes,
							);
							assert(savingsPercent !== undefined);
							process.stdout.write(
								[
									`\nprofile: ${profile.name}; retainHistory: ${retainHistory}; rows: ${rowCount}; ops: ${opCount}; ${document.name}; ${location}; reduction: ${reduction}; eligibility: ${eligibility}; metadata: ${withMetadata ? "256-byte-note" : "none"}; driver: ${provider.driver.type}; workload sequence: ${workloadSequence}; MSN: ${location === "local" ? localBoundary : collaborationBoundary}`,
									"| Component | Before (bytes) | After (bytes) | Savings (bytes) |",
									"| --- | ---: | ---: | ---: |",
									...components.map(
										({ name, beforeBytes, afterBytes }) =>
											`| ${name} | ${beforeBytes} | ${afterBytes} | ${beforeBytes - afterBytes} |`,
									),
									`Total savings: ${savingsPercent.toFixed(2)}%`,
									`Summary size (decimal MB): ${(before.totalBytes / 1_000_000).toFixed(6)} -> ${(after.totalBytes / 1_000_000).toFixed(6)}`,
									"Summary bytes include customer metadata; they do not measure retained client heap memory.",
									`Retained commits: ${beforeCommits} -> ${afterCommits}`,
									`Authored workload commits: ${opCount}; trimmed by retention before measurement: ${trimmedWorkloadCount}`,
									`Retained workload commits: ${retainedWorkloadCount} -> ${remainingWorkload}; eligible commits: ${eligibleCount} -> ${remainingEligible}; ${selectedCount} selected, ${retainedWorkloadCount - eligibleCount} protected, ${pairCount} removed by compaction`,
									"Initialization and acknowledgment commits are retained separately; single means one eligible-workload survivor, not one total retained commit.",
									`Compaction: ${timing.compactionMs.toFixed(3)} ms for ${pairCount} caller-selected pairs (includes composition and history updates; excludes pair selection, measurement, test assertions, serialization and service waits)\n`,
								].join("\n"),
							);
							return [
								{
									name: `${prefix}after.totalBytes`,
									value: after.totalBytes,
									units: "bytes",
									significance: "Primary",
									type: ValueType.SmallerIsBetter,
								},
								{
									name: `${prefix}before.totalBytes`,
									value: before.totalBytes,
									units: "bytes",
								},
								{
									name: `${prefix}before.totalMB`,
									value: before.totalBytes / 1_000_000,
									units: "MB",
								},
								{
									name: `${prefix}after.totalMB`,
									value: after.totalBytes / 1_000_000,
									units: "MB",
								},
								...components
									.filter(({ name }) => name !== "totalBytes")
									.flatMap(({ name, beforeBytes, afterBytes }) => [
										{ name: `${prefix}before.${name}`, value: beforeBytes, units: "bytes" },
										{ name: `${prefix}after.${name}`, value: afterBytes, units: "bytes" },
									]),
								{
									name: `${prefix}savings.bytes`,
									value: savingsBytes,
									units: "bytes",
									type: ValueType.LargerIsBetter,
								},
								{
									name: `${prefix}savings.percent`,
									value: savingsPercent,
									units: "%",
									type: ValueType.LargerIsBetter,
								},
								{ name: `${prefix}before.commits`, value: beforeCommits, units: "count" },
								{ name: `${prefix}after.commits`, value: afterCommits, units: "count" },
								{ name: `${prefix}authored.workloadCommits`, value: opCount, units: "count" },
								{
									name: `${prefix}retention.trimmedWorkloadCommits`,
									value: trimmedWorkloadCount,
									units: "count",
								},
								{
									name: `${prefix}before.workloadCommits`,
									value: retainedWorkloadCount,
									units: "count",
								},
								{
									name: `${prefix}after.workloadCommits`,
									value: remainingWorkload,
									units: "count",
								},
								{
									name: `${location}.compactionMs`,
									value: timing.compactionMs,
									units: "ms",
									type: ValueType.SmallerIsBetter,
								},
								{ name: `${location}.pairCount`, value: pairCount, units: "count" },
								{
									name: `${location}.pairSelectionMs`,
									value: timing.pairSelectionMs,
									units: "ms",
								},
								{
									name: `${location}.minimumSequenceNumber`,
									value: location === "local" ? localBoundary : collaborationBoundary,
									units: "count",
								},
								{
									name: `${location}.workloadSequenceNumber`,
									value: workloadSequence,
									units: "count",
								},
								{ name: `${location}.eligibleCommits`, value: eligibleCount, units: "count" },
								{ name: `${location}.selectedCommits`, value: selectedCount, units: "count" },
								{
									name: `${location}.remainingEligibleCommits`,
									value: remainingEligible,
									units: "count",
								},
								{
									name: `${location}.collaborationProtectedCommits`,
									value:
										laggingContainer === undefined ? 0 : retainedWorkloadCount - eligibleCount,
									units: "count",
								},
								{
									name: `${location}.forkProtectedCommits`,
									value:
										eligibility === "fork-protected"
											? retainedWorkloadCount - eligibleCount
											: 0,
									units: "count",
								},
								{
									name: `${location}.remainingWorkloadCommits`,
									value: remainingWorkload,
									units: "count",
								},
								{ name: `${location}.groupSize`, value: groupSize, units: "count" },
							];
						});
						assertPausedWriter();
						const [local, summary] = measurements;
						matrixRows.push(
							`| ${profile.name} | ${retainHistory} | ${rowCount} | ${document.name} | ${reduction} | ${eligibility} | ${withMetadata ? "256-byte-note" : "none"} | ${groupSize} | ${eligibleCount} | ${selectedCount} | ${retainedWorkloadCount - eligibleCount} | ${opCount} | ${trimmedWorkloadCount} | ${retainedWorkloadCount} | ${retainedWorkloadCount - localTiming.pairs.length} | ${(local.before.size.totalBytes / 1_000_000).toFixed(6)} | ${(local.after.size.totalBytes / 1_000_000).toFixed(6)} | ${(summary.before.size.totalBytes / 1_000_000).toFixed(6)} | ${(summary.after.size.totalBytes / 1_000_000).toFixed(6)} | ${calculateSavingsPercent(summary.before.size.totalBytes, summary.after.size.totalBytes)?.toFixed(2) ?? "n/a"}% | ${localTiming.compactionMs.toFixed(3)} | ${summarizerTiming.compactionMs.toFixed(3)} |`,
						);
						return [...data[0], ...data[1]];
					} finally {
						for (const fork of forks) {
							fork.dispose();
						}
						for (const container of containers.reverse()) {
							container.close();
						}
					}
				},
			}).timeout(180_000);
		}
	},
);
