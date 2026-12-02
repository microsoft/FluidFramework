/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { currentVersion } from "../../../codec/index.js";
import {
	CommitKind,
	tagChange,
	type ChangeEncodingContext,
	type TaggedChange,
} from "../../../core/index.js";
import {
	fieldBatchCodecBuilder,
	ModularChangeFormatVersion,
} from "../../../feature-libraries/index.js";
import {
	ForestTypeOptimized,
	type SharedTreeChange,
	type TreeCheckout,
} from "../../../shared-tree/index.js";
import {
	SharedTreeChangeFamily,
	// eslint-disable-next-line import-x/no-internal-modules -- Exercise the production change family directly.
} from "../../../shared-tree/sharedTreeChangeFamily.js";
import { ajvValidator } from "../../codec/index.js";
import {
	defaultRevisionMetadataFromChanges,
	mintRevisionTag,
	testIdCompressor,
	testRevisionTagCodec,
} from "../../utils.js";

import { generateSharedTreeHistories, type SharedTreeHistory } from "./historyGeneration.js";
import { createMultiFieldFixture, operationGenerator } from "./multiFieldFixture.js";
import { SharedTreeAxiomAdapter, assertSharedTreeReplayEqual } from "./sharedTreeAxioms.js";
import type { SessionId } from "@fluidframework/id-compressor";

function createFamily(): SharedTreeChangeFamily {
	const options = { jsonValidator: ajvValidator, minVersionForCollab: currentVersion };
	return new SharedTreeChangeFamily(
		testRevisionTagCodec,
		fieldBatchCodecBuilder.build(options),
		options,
		undefined,
		testIdCompressor,
	);
}

function changes(history: SharedTreeHistory): TaggedChange<SharedTreeChange>[] {
	return history.map((entry) => entry.change);
}

describe("SharedTree axioms: bounded multi-field histories", () => {
	let parent: TreeCheckout;
	let adapter: SharedTreeAxiomAdapter;
	beforeEach(() => {
		parent = createMultiFieldFixture(ForestTypeOptimized);
		adapter = new SharedTreeAxiomAdapter(createFamily(), mintRevisionTag);
	});
	afterEach(() => {
		parent.dispose();
	});

	function historiesOfDepth(depth: number) {
		return generateSharedTreeHistories(parent, operationGenerator, depth, {
			removeMovedNode: true,
		});
	}

	it("rebase identity: ε ↷ A <=> ε", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0].change;
			const metadata = defaultRevisionMetadataFromChanges([empty, edit]);
			const rebased = adapter.rebase(empty, edit, metadata);
			assertSharedTreeReplayEqual(parent, [rebased], [empty]);
			scenarioNumber++;
		}
	});

	it("rebase over identity: A ↷ ε <=> A", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0].change;
			const metadata = defaultRevisionMetadataFromChanges([empty, edit]);
			const rebased = adapter.rebase(edit, empty, metadata);
			assertSharedTreeReplayEqual(parent, [rebased], [edit]);
			scenarioNumber++;
		}
	});

	it("composition with identity: ε ○ A <=> A ○ ε <=> A", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0].change;
			for (const composition of [
				adapter.compose([edit, empty], edit.revision),
				adapter.compose([empty, edit], edit.revision),
			]) {
				assertSharedTreeReplayEqual(parent, [composition], [edit]);
			}
			scenarioNumber++;
		}
	});

	it("rollback cancellation: A ○ A⁻¹ <=> ε", () => {
		for (const history of historiesOfDepth(1)) {
			const edit = history[0].change;
			const rollback = adapter.invert(edit, true);
			assert.equal(rollback.rollbackOf, edit.revision);
			const composed = adapter.compose([edit, rollback]);
			assertSharedTreeReplayEqual(parent, [composed], []);
		}
	});

	it("composition application: S $ (A ○ B) <=> S $ A $ B", function () {
		this.timeout(10_000);
		let scenarioNumber = 0;
		for (const history of historiesOfDepth(2)) {
			const edits = changes(history);
			assertSharedTreeReplayEqual(parent, [adapter.compose(edits)], edits);
			scenarioNumber++;
		}
	});

	it("composition associativity: (A ○ B) ○ C <=> A ○ (B ○ C)", function () {
		this.timeout(10_000);
		let scenarioNumber = 0;
		const tag = mintRevisionTag();
		for (const history of historiesOfDepth(3)) {
			const [a, b, c] = changes(history);
			const ab = adapter.compose([a, b], tag);
			const left = adapter.compose([ab, c], tag);
			const bc = adapter.compose([b, c], tag);
			const right = adapter.compose([a, bc], tag);
			assertSharedTreeReplayEqual(parent, [left], [right]);
			scenarioNumber++;
		}
	});

	it("rebase left-distributivity: B1 ↷ (T1 ○ T2) <=> (B1 ↷ T1) ↷ T2", function () {
		this.timeout(10_000);
		const branchHistories = [...historiesOfDepth(1)];
		const trunkHistories = [...historiesOfDepth(2)];
		let scenarioNumber = 1;
		for (const branchHistory of branchHistories) {
			for (const trunkHistory of trunkHistories) {
				const branchEdit = changes(branchHistory)[0];
				const trunkEdits = changes(trunkHistory);
				const metadata = defaultRevisionMetadataFromChanges([...trunkEdits, branchEdit]);
				const composed = adapter.compose(trunkEdits);

				// Act: compute B1 ↷ (T1 ○ T2)
				const overComposed = adapter.rebase(branchEdit, composed, metadata);

				// Verify: check that applying B1 ↷ (T1 ○ T2) has the same effect as applying (B1 ↷ T1) ↷ T2
				const overSingles = adapter.rebaseOverSingles(branchEdit, trunkEdits, metadata);
				assertSharedTreeReplayEqual(parent, [composed, overComposed], [composed, overSingles]);
				scenarioNumber++;
			}
		}
	});

	it("roundtrips depth-1 changes through codec", () => {
		const formats = [...adapter.family.codecs.getSupportedFormats()].filter(
			(format) => format !== ModularChangeFormatVersion.vDetachedRoots,
		);
		const codecs = formats.map((format) => adapter.family.codecs.resolve(format));
		const sessionId = "session1" as SessionId;
		let scenarioNumber = 0;
		for (const history of historiesOfDepth(1)) {
			const [original] = changes(history);
			for (const codec of codecs) {
				const context: ChangeEncodingContext = {
					originatorId: sessionId,
					isSummary: false,
					revision: original.revision,
					idCompressor: testIdCompressor,
				};
				const encoded = codec.encode(original.change, context);
				const decoded = tagChange(codec.decode(encoded, context), original.revision);
				assertSharedTreeReplayEqual(parent, [decoded], [original]);
			}
			scenarioNumber++;
		}
	});

	it("roundtrips rebased depth-1 changes through codec", () => {
		const formats = [...adapter.family.codecs.getSupportedFormats()].filter(
			(format) => format !== ModularChangeFormatVersion.vDetachedRoots,
		);
		const codecs = formats.map((format) => adapter.family.codecs.resolve(format));
		const sessionId = "session1" as SessionId;
		const baseHistories = [...historiesOfDepth(1)];
		let scenarioNumber = 0;
		for (const history of historiesOfDepth(1)) {
			const [original] = changes(history);
			for (const [baseChange] of baseHistories) {
				const metadata = defaultRevisionMetadataFromChanges([baseChange.change, original]);
				const rebased = adapter.rebase(original, baseChange.change, metadata);
				for (const codec of codecs) {
					const context: ChangeEncodingContext = {
						originatorId: sessionId,
						isSummary: false,
						revision: original.revision,
						idCompressor: testIdCompressor,
					};
					const encoded = codec.encode(rebased.change, context);
					const decoded = tagChange(codec.decode(encoded, context), rebased.revision);
					const fork = parent.fork();
					fork.mainBranch.apply(baseChange.change, CommitKind.Default, undefined);
					assertSharedTreeReplayEqual(fork, [decoded], [rebased]);
					fork.dispose();
					scenarioNumber++;
				}
			}
		}
	});
});
