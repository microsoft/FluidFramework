/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	CommitKind,
	mapTaggedChange,
	tagChange,
	tagRollbackInverse,
	type ChangeEncodingContext,
	type RevisionMetadataSource,
	type RevisionTag,
	type TaggedChange,
} from "../../../core/index.js";
import type { SharedTreeChange, TreeCheckout } from "../../../shared-tree/index.js";
import {
	SharedTreeChangeFamily,
	// eslint-disable-next-line import-x/no-internal-modules -- Exercise the production change family directly.
} from "../../../shared-tree/sharedTreeChangeFamily.js";

import {
	defaultRevisionMetadataFromChanges,
	mintRevisionTag,
	testIdCompressor,
	testRevisionTagCodec,
	validateViewConsistency,
} from "../../utils.js";
import type { SessionId } from "@fluidframework/id-compressor";
import { currentVersion } from "../../../codec/index.js";
import {
	fieldBatchCodecBuilder,
	ModularChangeFormatVersion,
} from "../../../feature-libraries/index.js";
import { ajvValidator } from "../../codec/index.js";
import {
	type SharedTreeOperationGenerator,
	generateSharedTreeHistories,
} from "./historyGeneration.js";

/**
 * Bind algebraic operations to the production SharedTree family.
 * All inputs and outputs retain the complete SharedTree envelope.
 */
export class SharedTreeAxiomAdapter {
	public constructor(
		public readonly family: SharedTreeChangeFamily,
		private readonly mintRevision: () => RevisionTag,
	) {}

	public empty(): TaggedChange<SharedTreeChange> {
		return tagChange(SharedTreeChangeFamily.emptyChange, this.mintRevision());
	}

	public compose(
		changes: readonly TaggedChange<SharedTreeChange>[],
		tag: RevisionTag = this.mintRevision(),
	): TaggedChange<SharedTreeChange> {
		return tagChange(this.family.compose([...changes]), tag);
	}

	public invert(
		change: TaggedChange<SharedTreeChange>,
		isRollback: boolean,
	): TaggedChange<SharedTreeChange> {
		assert(change.revision !== undefined, "Inversion requires an authored revision");
		const revision = this.mintRevision();
		const inverse = this.family.invert(change, isRollback, revision);
		return isRollback
			? tagRollbackInverse(inverse, revision, change.revision)
			: tagChange(inverse, revision);
	}

	public rebase(
		change: TaggedChange<SharedTreeChange>,
		base: TaggedChange<SharedTreeChange>,
		metadata: RevisionMetadataSource,
	): TaggedChange<SharedTreeChange> {
		return mapTaggedChange(change, this.family.rebase(change, base, metadata));
	}

	public rebaseOverComposition(
		change: TaggedChange<SharedTreeChange>,
		bases: readonly TaggedChange<SharedTreeChange>[],
		metadata: RevisionMetadataSource,
	): TaggedChange<SharedTreeChange> {
		return this.rebase(change, this.compose(bases), metadata);
	}

	/**
	 * Use the original path to retain revision order and rollback relationships after composition.
	 */
	public rebaseOverSingles(
		change: TaggedChange<SharedTreeChange>,
		bases: readonly TaggedChange<SharedTreeChange>[],
		metadata: RevisionMetadataSource,
	): TaggedChange<SharedTreeChange> {
		let result = change;
		for (const base of bases) {
			result = this.rebase(result, base, metadata);
		}
		return result;
	}
}

/**
 * Replay both sequences of changes on isolated checkouts and compare visible content, detached roots, and stored schema.
 */
export function assertSharedTreeReplayEqual(
	initial: TreeCheckout,
	left: readonly TaggedChange<SharedTreeChange>[],
	right: readonly TaggedChange<SharedTreeChange>[],
): void {
	const leftCheckout = initial.fork();
	const rightCheckout = initial.fork();
	try {
		for (const [checkout, path] of [
			[leftCheckout, left],
			[rightCheckout, right],
		] as const) {
			assert(path.filter((change) => change.revision === undefined).length <= 1);
			for (const change of path) {
				checkout.mainBranch.apply(change, CommitKind.Default, undefined);
			}
		}
		validateViewConsistency(leftCheckout, rightCheckout);
	} finally {
		disposeIfUnlocked(rightCheckout);
		disposeIfUnlocked(leftCheckout);
	}
}

/** Dispose usable checkouts without masking a failed edit with a lock error. */
function disposeIfUnlocked(checkout: TreeCheckout): void {
	if (!checkout.isLocked) {
		checkout.dispose();
	}
}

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

/**
 * Titles of the tests registered by {@link testSharedTreeAxioms}.
 */
export type SharedTreeAxiomName =
	| "rebase identity"
	| "rebase over identity"
	| "composition with identity"
	| "rollback composition cancellation"
	| "rollback application"
	| "rebase over empty sandwich"
	| "composition application"
	| "composition associativity"
	| "rebase left-distributivity"
	| "rebase right-distributivity"
	| "codec roundtrip";

const testFullName: Record<SharedTreeAxiomName, string> = {
	"rebase identity": "rebase identity: ε ↷ A <=> ε",
	"rebase over identity": "rebase over identity: A ↷ ε <=> A",
	"composition with identity": "composition with identity: ε ○ A <=> A ○ ε <=> A",
	"rollback composition cancellation": "rollback composition cancellation: A ○ A⁻¹ <=> ε",
	"rollback application": "rollback application: S $ A $ A⁻¹ <=> S",
	"rebase over empty sandwich": "rebase over empty sandwich: (B ↷ A⁻¹) ↷ A <=> B",
	"composition application": "composition application: S $ (A ○ B) <=> S $ A $ B",
	"composition associativity": "composition associativity: (A ○ B) ○ C <=> A ○ (B ○ C)",
	"rebase left-distributivity":
		"rebase left-distributivity: B1 ↷ (T1 ○ T2) <=> (B1 ↷ T1) ↷ T2",
	"rebase right-distributivity":
		"rebase right-distributivity (B1 ○ B2) ↷ T <=> (B1 ↷ T) ○ (B2 ↷ (B1⁻¹ ○ T ○ (B1 ↷ T)))",
	"codec roundtrip": "roundtrips changes through codec",
};

/**
 * Configuration for the SharedTree axiom tests.
 */
export interface SharedTreeAxiomTestConfig<TConfig> {
	/** Title of the test suite. */
	readonly title: string;
	/**
	 * Create a fresh checkout with the initial tree and schema for each test.
	 * The suite disposes the checkout after the test.
	 */
	readonly createCheckout: () => TreeCheckout;
	/** Generate operations compatible with the supplied checkout's schema. */
	readonly generateOperations: SharedTreeOperationGenerator<TConfig>;
	/** Configuration passed to both operation generators. */
	readonly config: TConfig;
	/**
	 * Histories to generate before testing each axiom.
	 * Each axiom test runs from every generated prelude history.
	 * Prelude histories start from the checkout returned by {@link SharedTreeAxiomTestConfig.createCheckout}.
	 * Generator depth starts at zero for the prelude and restarts at zero for each axiom history.
	 * When omitted, each axiom runs once without prelude commits.
	 */
	readonly prelude?: {
		/** Number of prelude commits. Must be a nonnegative integer. Zero adds no commits. */
		readonly length: number;
		/**
		 * Generate prelude operations compatible with the supplied checkout's schema.
		 * Defaults to {@link SharedTreeAxiomTestConfig.generateOperations}.
		 */
		readonly generateOperations?: SharedTreeOperationGenerator<TConfig>;
	};
	/**
	 * Number of commits in each history used to test composition application.
	 * Must be an integer of at least 2.
	 * @defaultValue 3
	 */
	readonly numberOfEditsToVerifyCompositionApplication?: number;
	/**
	 * Number of commits in each history used to test composition associativity.
	 * Must be an integer of at least 3. Left-leaning and right-leaning compositions are compared.
	 * @defaultValue 3
	 */
	readonly numberOfEditsToVerifyCompositionAssociativity?: number;
	/**
	 * Reasons for expected failures, keyed by test title.
	 * A listed test must throw; completing without an error fails the test instead.
	 * Omitted tests must pass normally. Setup and teardown errors are not expected failures.
	 */
	readonly knownFailures?: Readonly<Partial<Record<SharedTreeAxiomName, string>>>;
}

/**
 * Register the axiom tests in the current suite using the supplied configuration.
 * @param options - Configuration for the test suite and operation generator.
 */
export function testSharedTreeAxioms<TConfig>(
	options: SharedTreeAxiomTestConfig<TConfig>,
): void {
	const { title, createCheckout, generateOperations, config } = options;
	const preludeLength = options.prelude?.length ?? 0;
	const generatePreludeOperations = options.prelude?.generateOperations ?? generateOperations;
	assert(
		Number.isInteger(preludeLength) && preludeLength >= 0,
		"Prelude length must be a nonnegative integer",
	);
	const numberOfEditsToVerifyCompositionApplication =
		options.numberOfEditsToVerifyCompositionApplication ?? 3;
	assert(
		Number.isInteger(numberOfEditsToVerifyCompositionApplication) &&
			numberOfEditsToVerifyCompositionApplication >= 2,
		"Composition application length must be an integer of at least 2",
	);
	const numberOfEditsToVerifyCompositionAssociativity =
		options.numberOfEditsToVerifyCompositionAssociativity ?? 3;
	assert(
		Number.isInteger(numberOfEditsToVerifyCompositionAssociativity) &&
			numberOfEditsToVerifyCompositionAssociativity >= 3,
		"Composition associativity length must be an integer of at least 3",
	);
	let parent: TreeCheckout;
	let adapter: SharedTreeAxiomAdapter;
	beforeEach(() => {
		parent = createCheckout();
		adapter = new SharedTreeAxiomAdapter(createFamily(), mintRevisionTag);
	});
	afterEach(() => {
		disposeIfUnlocked(parent);
	});

	function historiesOfDepth(depth: number, checkout: TreeCheckout = parent) {
		return generateSharedTreeHistories(checkout, generateOperations, depth, config);
	}

	function testAxiom(name: SharedTreeAxiomName, run: (this: Mocha.Context) => void): void {
		it(testFullName[name], function () {
			const reason = options.knownFailures?.[name];
			const initial = parent;
			let expectedFailureObserved = false;
			for (const prelude of generateSharedTreeHistories(
				initial,
				generatePreludeOperations,
				preludeLength,
				config,
			)) {
				const seeded = initial.fork();
				try {
					for (const change of prelude) {
						seeded.mainBranch.apply(change, CommitKind.Default, undefined);
					}
					parent = seeded;
					try {
						run.call(this);
					} catch (error) {
						if (reason === undefined) {
							throw error;
						}
						// A known failure needs only one failing scenario across all preludes.
						expectedFailureObserved = true;
						break;
					}
				} finally {
					parent = initial;
					disposeIfUnlocked(seeded);
				}
			}
			if (reason !== undefined) {
				assert(
					expectedFailureObserved,
					`Known failure unexpectedly passed: ${name}. Expected failure reason: ${reason}`,
				);
				this.skip();
			}
		});
	}

	describe(title, function () {
		this.timeout(10 * 60_000);

		testAxiom("rebase identity", () => {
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

		testAxiom("rebase over identity", () => {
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

		testAxiom("composition with identity", () => {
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

		testAxiom("rollback composition cancellation", () => {
			for (const history of historiesOfDepth(1)) {
				const edit = history[0];
				const rollback = adapter.invert(edit, true);

				// Act A ○ A⁻¹
				const composed = adapter.compose([edit, rollback]);

				// Verify A ○ A⁻¹ <=> ε
				assertSharedTreeReplayEqual(parent, [composed], []);
			}
		});

		testAxiom("rollback application", () => {
			for (const history of historiesOfDepth(1)) {
				const edit = history[0];
				const rollback = adapter.invert(edit, true);

				// Act and verify S $ A $ A⁻¹ <=> S
				assertSharedTreeReplayEqual(parent, [edit, rollback], []);
			}
		});

		testAxiom("rebase over empty sandwich", () => {
			let scenarioNumber = 0;
			for (const [changeA] of historiesOfDepth(1)) {
				const fork = parent.fork();
				try {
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
				} finally {
					disposeIfUnlocked(fork);
				}
			}
		});

		testAxiom("composition application", () => {
			let scenarioNumber = 0;
			for (const edits of historiesOfDepth(numberOfEditsToVerifyCompositionApplication)) {
				const composed = adapter.compose(edits);

				// Act & verify: S $ (A ○ B) <=> S $ A $ B
				assertSharedTreeReplayEqual(parent, [composed], edits);
				scenarioNumber++;
			}
		});

		testAxiom("composition associativity", () => {
			let scenarioNumber = 0;
			const tag = mintRevisionTag();

			for (const history of historiesOfDepth(numberOfEditsToVerifyCompositionAssociativity)) {
				let left: TaggedChange<SharedTreeChange> = history[0];
				const leftCompositions: TaggedChange<SharedTreeChange>[] = [];
				for (let index = 1; index < history.length; index++) {
					left = adapter.compose([left, history[index]], tag);
					leftCompositions.push(left);
				}
				let right: TaggedChange<SharedTreeChange> | undefined = history.at(-1);
				assert(right !== undefined, "Associativity history must not be empty");
				const rightCompositions: TaggedChange<SharedTreeChange>[] = [];
				for (let index = history.length - 2; index >= 0; index--) {
					right = adapter.compose([history[index], right], tag);
					rightCompositions.push(right);
				}

				// Compare left-leaning and right-leaning compositions without changing commit order.
				assertSharedTreeReplayEqual(parent, [left], [right]);
				scenarioNumber++;
			}
		});

		testAxiom("rebase left-distributivity", () => {
			const trunkHistories = [...historiesOfDepth(2)];
			const branchHistories = [...historiesOfDepth(1)];
			let scenarioNumber = 1;
			for (const trunkEdits of trunkHistories) {
				const composed = adapter.compose(trunkEdits);
				const fork = parent.fork();
				try {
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
				} finally {
					disposeIfUnlocked(fork);
				}
			}
		});

		testAxiom("rebase right-distributivity", () => {
			const trunkHistories = [...historiesOfDepth(1)];
			const branchHistories = [...historiesOfDepth(2)];
			let scenarioNumber = 1;
			for (const [trunkEdit] of trunkHistories) {
				const fork = parent.fork();
				try {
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
				} finally {
					disposeIfUnlocked(fork);
				}
			}
		});

		testAxiom("codec roundtrip", () => {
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
	});
}
