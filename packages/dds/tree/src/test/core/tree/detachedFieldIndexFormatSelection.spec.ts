/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { AttachState } from "@fluidframework/container-definitions";
import type { IChannelFactory } from "@fluidframework/datastore-definitions/internal";
import {
	type ISummaryBlob,
	type ISummaryTree,
	SummaryType,
} from "@fluidframework/driver-definitions/internal";
import {
	MockContainerRuntimeFactory,
	MockFluidDataStoreRuntime,
	MockStorage,
	validateUsageError,
} from "@fluidframework/test-runtime-utils/internal";

import { asAlpha } from "../../../api.js";
import { FluidClientVersion } from "../../../codec/index.js";
import {
	DetachedFieldIndexFormatVersion,
	keyAsDetachedField,
	moveToDetachedField,
} from "../../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatRange } from "../../../core/tree/detachedFieldIndexFormatRange.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV1 } from "../../../core/tree/detachedFieldIndexFormatV1.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatV2 } from "../../../core/tree/detachedFieldIndexFormatV2.js";
import { FormatValidatorBasic } from "../../../external-utilities/index.js";
import {
	ForestTypeExpensiveDebug,
	ForestTypeOptimized,
	ForestTypeReference,
	SchematizingSimpleTreeView,
	type SharedTreeOptions,
	TreeCheckout,
} from "../../../shared-tree/index.js";
import { TreeViewConfiguration } from "../../../simple-tree/index.js";
import { configuredSharedTree, type ISharedTree } from "../../../treeFactory.js";
import {
	createTestUndoRedoStacks,
	StringArray,
	TestTreeProviderLite,
	validateTreeConsistency,
} from "../../utils.js";

describe("Detached field index format selection (end-to-end)", () => {
	const config = new TreeViewConfiguration({ schema: StringArray });

	function assertDetachedFieldLengths(checkout: TreeCheckout, expected: number[]): void {
		const roots = new Set([...checkout.removedRoots.ranges()].map(({ root }) => root));
		const cursor = checkout.forest.allocateCursor();
		const lengths: number[] = [];
		for (const root of roots) {
			moveToDetachedField(
				checkout.forest,
				cursor,
				keyAsDetachedField(checkout.removedRoots.toFieldKey(root)),
			);
			lengths.push(cursor.getFieldLength());
			cursor.clear();
		}
		cursor.free();
		assert.deepEqual(
			lengths.sort((a, b) => a - b),
			expected,
		);
	}

	function getIndexBlob(summary: ISummaryTree): ISummaryBlob {
		const indexes = summary.tree.indexes;
		assert(indexes.type === SummaryType.Tree);
		const index = indexes.tree.DetachedFieldIndex;
		assert(index.type === SummaryType.Tree);
		const blob = index.tree.DetachedFieldIndexBlob;
		assert(blob.type === SummaryType.Blob);
		return blob;
	}

	async function summarizeIndex(
		tree: ISharedTree,
	): Promise<FormatV1 | FormatV2 | FormatRange> {
		const { summary } = await tree.summarize();
		const blob = getIndexBlob(summary);
		assert(typeof blob.content === "string");
		return JSON.parse(blob.content) as FormatV1 | FormatV2 | FormatRange;
	}

	const cases: readonly {
		name: string;
		options: SharedTreeOptions;
		version: number;
	}[] = [
		{ name: "default", options: {}, version: 1 },
		{
			name: "before release boundary",
			options: { minVersionForCollab: "3.17.0" },
			version: 2,
		},
		{
			name: "supported opt-in",
			options: { minVersionForCollab: FluidClientVersion.v3_18 },
			version: 3,
		},
		...[DetachedFieldIndexFormatVersion.v1, DetachedFieldIndexFormatVersion.v2].map(
			(version) => ({
				name: `legacy override ${version}`,
				options: {
					minVersionForCollab: FluidClientVersion.v3_18,
					writeVersionOverrides: new Map([["DetachedFieldIndex", version]] as const),
				},
				version,
			}),
		),
		{
			name: "acknowledged range override",
			options: {
				minVersionForCollab: FluidClientVersion.v2_52,
				writeVersionOverrides: new Map([
					["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
				]),
				allowPossiblyIncompatibleWriteVersionOverrides: true,
			},
			version: 3,
		},
	];
	for (const [forestName, forest] of [
		["reference", ForestTypeReference],
		["optimized", ForestTypeOptimized],
		["debug", ForestTypeExpensiveDebug],
	] as const) {
		for (const { name, options, version } of cases) {
			it(`${name} uses matching producers and writer (${forestName})`, async () => {
				const provider = new TestTreeProviderLite(
					2,
					configuredSharedTree({
						...options,
						forest,
						jsonValidator: FormatValidatorBasic,
					}).getFactory(),
				);
				const [source, peer] = provider.trees;
				const view = source.viewWith(config);
				view.initialize(["a", "b", "c", "d", "e", "f"]);
				provider.synchronizeMessages();
				const undo = createTestUndoRedoStacks(source.kernel.checkout.events);
				view.root.removeRange(0, 3);
				provider.synchronizeMessages();
				const lengths = version === 3 ? [3] : [1, 1, 1];
				for (const tree of [source, peer]) {
					assertDetachedFieldLengths(tree.kernel.checkout, lengths);
					const encoded = await summarizeIndex(tree);
					assert.equal(encoded.version, version);
				}
				const fork = asAlpha(view).fork();
				assert(fork instanceof SchematizingSimpleTreeView);
				assert(fork.checkout instanceof TreeCheckout);
				assertDetachedFieldLengths(fork.checkout, lengths);
				fork.root.removeRange(0, 2);
				assertDetachedFieldLengths(fork.checkout, version === 3 ? [2, 3] : [1, 1, 1, 1, 1]);
				fork.dispose();
				const revertible = undo.undoStack.pop();
				assert(revertible !== undefined);
				revertible.revert();
				provider.synchronizeMessages();
				assert.deepEqual([...view.root], ["a", "b", "c", "d", "e", "f"]);
				validateTreeConsistency(source, peer);
				undo.unsubscribe();
			});
		}
	}

	async function createGroupedSummary() {
		const sourceFactory = configuredSharedTree({
			minVersionForCollab: FluidClientVersion.v3_18,
			jsonValidator: FormatValidatorBasic,
			retainHistory: true,
		}).getFactory() as IChannelFactory<ISharedTree>;
		const runtime = new MockFluidDataStoreRuntime({ attachState: AttachState.Detached });
		new MockContainerRuntimeFactory().createContainerRuntime(runtime);
		const source = sourceFactory.create(runtime, "source");
		const sourceView = source.viewWith(config);
		sourceView.initialize(["a", "b", "c", "d", "e", "f"]);
		sourceView.root.removeRange(0, 3);
		assertDetachedFieldLengths(source.kernel.checkout, [3]);
		const { summary } = await source.summarize();
		return { source, runtime, summary };
	}

	for (const { name, options } of cases) {
		it(`loading grouped fields uses the range writer and producer (${name})`, async () => {
			const { source, runtime, summary } = await createGroupedSummary();
			const factory = configuredSharedTree({
				...options,
				jsonValidator: FormatValidatorBasic,
				retainHistory: true,
			}).getFactory() as IChannelFactory<ISharedTree>;
			const loaded = await factory.load(
				runtime,
				"loaded",
				{
					deltaConnection: runtime.createDeltaConnection(),
					objectStorage: MockStorage.createFromSummary(summary),
				},
				factory.attributes,
			);
			assertDetachedFieldLengths(loaded.kernel.checkout, [3]);
			assert.deepEqual(
				loaded.kernel.checkout.getRemovedRoots(),
				source.kernel.checkout.getRemovedRoots(),
			);
			assert.deepEqual(await summarizeIndex(loaded), await summarizeIndex(source));
			const view = loaded.viewWith(config);
			assert.deepEqual([...view.root], ["d", "e", "f"]);
			view.root.removeRange(0, 2);
			assertDetachedFieldLengths(loaded.kernel.checkout, [2, 3]);
			const encoded = await summarizeIndex(loaded);
			assert.equal(encoded.version, DetachedFieldIndexFormatVersion.v3);
		});
	}

	it("rejects an unsupported detached-index format during document load", async () => {
		const { runtime, summary } = await createGroupedSummary();
		const blob = getIndexBlob(summary);
		assert(typeof blob.content === "string");
		blob.content = JSON.stringify({
			...(JSON.parse(blob.content) as FormatRange),
			version: "unknown",
		});
		const factory = configuredSharedTree({}).getFactory();
		await assert.rejects(
			factory.load(
				runtime,
				"loaded",
				{
					deltaConnection: runtime.createDeltaConnection(),
					objectStorage: MockStorage.createFromSummary(summary),
				},
				factory.attributes,
			),
			/Unsupported version unknown encountered while decoding DetachedFieldIndex data/,
		);
	});

	it("rejects an incompatible range override without acknowledgment", () => {
		assert.throws(
			() =>
				new TestTreeProviderLite(
					1,
					configuredSharedTree({
						minVersionForCollab: FluidClientVersion.v2_52,
						writeVersionOverrides: new Map([
							["DetachedFieldIndex", DetachedFieldIndexFormatVersion.v3],
						]),
					}).getFactory(),
				),
			validateUsageError(/only compatible back to client version/),
		);
	});
});
