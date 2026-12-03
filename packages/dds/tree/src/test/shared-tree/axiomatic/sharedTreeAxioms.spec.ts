/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { currentVersion } from "../../../codec/index.js";
import { CommitKind, tagChange, type ChangeEncodingContext } from "../../../core/index.js";
import {
	fieldBatchCodecBuilder,
	ModularChangeFormatVersion,
} from "../../../feature-libraries/index.js";
import { ForestTypeOptimized, type TreeCheckout } from "../../../shared-tree/index.js";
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

import {
	generateSharedTreeHistories,
	type SharedTreeOperationGenerator,
} from "./historyGeneration.js";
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

describe("SharedTree axioms: bounded multi-field histories", () => {
	testSharedTreeAxioms(
		() => createMultiFieldFixture(ForestTypeOptimized),
		operationGenerator,
		{ removeMovedNode: true },
	);
});

/**
 * Register the axiom tests in the current suite using the supplied generator and configuration.
 * @param createCheckout - Create a fresh checkout with the initial tree and schema for each test.
 * The suite disposes the checkout after the test.
 * @param generateOperations - Generate operations compatible with the supplied checkout's schema.
 * @param config - Configuration passed to the operation generator.
 */
function testSharedTreeAxioms<TConfig>(
	createCheckout: () => TreeCheckout,
	generateOperations: SharedTreeOperationGenerator<TConfig>,
	config: TConfig,
): void {
	let parent: TreeCheckout;
	let adapter: SharedTreeAxiomAdapter;
	beforeEach(() => {
		parent = createCheckout();
		adapter = new SharedTreeAxiomAdapter(createFamily(), mintRevisionTag);
	});
	afterEach(() => {
		parent.dispose();
	});

	function historiesOfDepth(depth: number, checkout: TreeCheckout = parent) {
		return generateSharedTreeHistories(checkout, generateOperations, depth, config);
	}

	it("rebase identity: ε ↷ A <=> ε", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0];
			const metadata = defaultRevisionMetadataFromChanges([empty, edit]);

			// Act: ε ↷ A
			const rebased = adapter.rebase(empty, edit, metadata);

			// Verify ε ↷ A <=> ε
			assertSharedTreeReplayEqual(parent, [rebased], [empty]);
			scenarioNumber++;
		}
	});

	it("rebase over identity: A ↷ ε <=> A", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0];
			const metadata = defaultRevisionMetadataFromChanges([empty, edit]);

			// Act: A ↷ ε
			const rebased = adapter.rebase(edit, empty, metadata);

			// Verify A ↷ ε <=> A
			assertSharedTreeReplayEqual(parent, [rebased], [edit]);
			scenarioNumber++;
		}
	});

	it("composition with identity: ε ○ A <=> A ○ ε <=> A", () => {
		let scenarioNumber = 0;
		const empty = adapter.empty();
		for (const history of historiesOfDepth(1)) {
			const edit = history[0];

			// Act: ε ○ A
			const emptyThenEdit = adapter.compose([empty, edit], edit.revision);

			// Verify ε ○ A <=> A
			assertSharedTreeReplayEqual(parent, [emptyThenEdit], [edit]);

			// Act: A ○ ε
			const editThenEmpty = adapter.compose([edit, empty], edit.revision);

			// Verify A ○ ε <=> A
			assertSharedTreeReplayEqual(parent, [editThenEmpty], [edit]);
			scenarioNumber++;
		}
	});

	it("rollback composition cancellation: A ○ A⁻¹ <=> ε", () => {
		for (const history of historiesOfDepth(1)) {
			const edit = history[0];
			const rollback = adapter.invert(edit, true);

			// Act A ○ A⁻¹
			const composed = adapter.compose([edit, rollback]);

			// Verify A ○ A⁻¹ <=> ε
			assertSharedTreeReplayEqual(parent, [composed], []);
		}
	});

	it("rollback application: S $ A $ A⁻¹ <=> S", () => {
		for (const history of historiesOfDepth(1)) {
			const edit = history[0];
			const rollback = adapter.invert(edit, true);

			// Act and verify S $ A $ A⁻¹ <=> S
			assertSharedTreeReplayEqual(parent, [edit, rollback], []);
		}
	});

	it("rebase over rollback: (B ↷ A⁻¹) ↷ A <=> B", () => {
		let scenarioNumber = 0;
		for (const [changeA] of historiesOfDepth(1)) {
			const fork = parent.fork();
			fork.mainBranch.apply(changeA, CommitKind.Default, undefined);

			const rollback = adapter.invert(changeA, true);
			for (const [changeB] of historiesOfDepth(1, fork)) {
				const metadata = defaultRevisionMetadataFromChanges([changeA, changeB]);

				// Act: (B ↷ A⁻¹) ↷ A
				const rebasedOnce = adapter.rebase(changeB, rollback, metadata);
				const rebasedTwice = adapter.rebase(rebasedOnce, changeA, metadata);

				// Verify (B ↷ A⁻¹) ↷ A <=> B
				assertSharedTreeReplayEqual(fork, [rebasedTwice], [changeB]);
				scenarioNumber++;
			}
			fork.dispose();
		}
	});

	it("composition application: S $ (A ○ B) <=> S $ A $ B", function () {
		this.timeout(10_000);
		let scenarioNumber = 0;
		for (const edits of historiesOfDepth(2)) {
			const composed = adapter.compose(edits);

			// Act & verify: S $ (A ○ B) <=> S $ A $ B
			assertSharedTreeReplayEqual(parent, [composed], edits);
			scenarioNumber++;
		}
	});

	it("composition associativity: (A ○ B) ○ C <=> A ○ (B ○ C)", function () {
		this.timeout(10_000);
		let scenarioNumber = 0;
		const tag = mintRevisionTag();
		for (const [a, b, c] of historiesOfDepth(3)) {
			// Act: (A ○ B) ○ C and A ○ (B ○ C)
			const ab = adapter.compose([a, b], tag);
			const left = adapter.compose([ab, c], tag);
			const bc = adapter.compose([b, c], tag);
			const right = adapter.compose([a, bc], tag);

			// Verify: (A ○ B) ○ C <=> A ○ (B ○ C)
			assertSharedTreeReplayEqual(parent, [left], [right]);
			scenarioNumber++;
		}
	});

	it("rebase left-distributivity: B1 ↷ (T1 ○ T2) <=> (B1 ↷ T1) ↷ T2", function () {
		this.timeout(10_000);
		const trunkHistories = [...historiesOfDepth(2)];
		const branchHistories = [...historiesOfDepth(1)];
		let scenarioNumber = 1;
		for (const trunkEdits of trunkHistories) {
			const composed = adapter.compose(trunkEdits);
			const fork = parent.fork();
			fork.mainBranch.apply(composed, CommitKind.Default, undefined);
			for (const [branchEdit] of branchHistories) {
				const metadata = defaultRevisionMetadataFromChanges([...trunkEdits, branchEdit]);

				// Act: B1 ↷ (T1 ○ T2)
				const overComposed = adapter.rebase(branchEdit, composed, metadata);

				// Verify B1 ↷ (T1 ○ T2) <=> (B1 ↷ T1) ↷ T2
				const overSingles = adapter.rebaseOverSingles(branchEdit, trunkEdits, metadata);
				assertSharedTreeReplayEqual(fork, [overComposed], [overSingles]);
				scenarioNumber++;
			}
			fork.dispose();
		}
	});

	it("rebase right-distributivity: (B1 ○ B2) ↷ T <=> (B1 ↷ T) ○ (B2 ↷ (B1⁻¹ ○ T ○ (B1 ↷ T)))", function () {
		this.timeout(10_000);
		const trunkHistories = [...historiesOfDepth(1)];
		const branchHistories = [...historiesOfDepth(2)];
		let scenarioNumber = 1;
		for (const [trunkEdit] of trunkHistories) {
			const fork = parent.fork();
			fork.mainBranch.apply(trunkEdit, CommitKind.Default, undefined);
			for (const branchEdits of branchHistories) {
				const metadata = defaultRevisionMetadataFromChanges([trunkEdit, ...branchEdits]);

				// Act: (B1 ○ B2) ↷ T
				const composed = adapter.compose(branchEdits);
				const composedAndRebased = adapter.rebase(composed, trunkEdit, metadata);

				// Verify: (B1 ○ B2) ↷ T <=> (B1 ↷ T) ○ (B2 ↷ (B1⁻¹ ○ T ○ (B1 ↷ T)))
				const b1Rebased = adapter.rebase(branchEdits[0], trunkEdit, metadata);
				const b1Rollback = adapter.invert(branchEdits[0], true);
				const sandwich = adapter.compose([b1Rollback, trunkEdit, b1Rebased]);
				const b2Rebased = adapter.rebase(branchEdits[1], sandwich, metadata);
				const rebasedAndComposed = adapter.compose([b1Rebased, b2Rebased]);
				assertSharedTreeReplayEqual(fork, [composedAndRebased], [rebasedAndComposed]);
				scenarioNumber++;
			}
			fork.dispose();
		}
	});

	it("roundtrips depth-1 changes through codec", () => {
		const formats = [...adapter.family.codecs.getSupportedFormats()].filter(
			(format) => format !== ModularChangeFormatVersion.vDetachedRoots,
		);
		const codecs = formats.map((format) => adapter.family.codecs.resolve(format));
		const sessionId = "session1" as SessionId;
		let scenarioNumber = 0;
		for (const [original] of historiesOfDepth(1)) {
			for (const codec of codecs) {
				const context: ChangeEncodingContext = {
					originatorId: sessionId,
					isSummary: false,
					revision: original.revision,
					idCompressor: testIdCompressor,
				};

				// Act: encode and then decode the original change through the codec
				const encoded = codec.encode(original.change, context);
				const decoded = tagChange(codec.decode(encoded, context), original.revision);

				// Verify: the decoded change is equivalent to the original change
				assertSharedTreeReplayEqual(parent, [decoded], [original]);
				scenarioNumber++;
			}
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
		for (const [original] of historiesOfDepth(1)) {
			for (const [baseChange] of baseHistories) {
				const metadata = defaultRevisionMetadataFromChanges([baseChange, original]);
				const rebased = adapter.rebase(original, baseChange, metadata);
				const fork = parent.fork();
				fork.mainBranch.apply(baseChange, CommitKind.Default, undefined);
				for (const codec of codecs) {
					const context: ChangeEncodingContext = {
						originatorId: sessionId,
						isSummary: false,
						revision: original.revision,
						idCompressor: testIdCompressor,
					};

					// Act: encode and then decode the original change through the codec
					const encoded = codec.encode(rebased.change, context);
					const decoded = tagChange(codec.decode(encoded, context), rebased.revision);

					// Verify: the decoded rebased change is equivalent to the original rebased change
					assertSharedTreeReplayEqual(fork, [decoded], [rebased]);
					scenarioNumber++;
				}
				fork.dispose();
			}
		}
	});
}
