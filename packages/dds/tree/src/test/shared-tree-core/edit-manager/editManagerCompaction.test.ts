/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { SessionId, SessionSpaceCompressedId } from "@fluidframework/id-compressor";

import {
	type CustomMetadataTree,
	diffHistories,
	flattenCustomMetadata,
	rebaseChange,
	tagChange,
} from "../../../core/index.js";
import {
	decodeCustomMetadataTree,
	encodeCustomMetadataTree,
} from "../../../shared-tree-core/index.js";
import { brand, makeArray } from "../../../util/index.js";
import { NoOpChangeRebaser, TestChange } from "../../testChange.js";
import { mintRevisionTag } from "../../utils.js";

import {
	applyBranchCommit,
	applyLocalCommit,
	checkChangeList,
	peerCommit,
	sequencePeerCommits,
	testChangeEditManagerFactory,
	type TestEditManager,
} from "./editManagerTestUtils.js";

const peer1 = "1" as SessionId;
const peer2 = "2" as SessionId;

export function testCompaction(): void {
	describe("compactHistory", () => {
		// Shared example: Base <-- A(1) <-- B(2) <-- C(3) <-- HEAD.
		// Arrows point to parents; HEAD points to C and is not a fourth commit.
		// A/B/C contribute intentions 1/2/3. AB keeps B's identity and sequence number.
		// Retain all history so these tests distinguish compaction from trimming.
		// Each test starts fresh, then changes the MSN, adds a fork, or appends D/E.

		function setupRetainedHistory(count: number, msn: number): TestEditManager {
			const { manager } = testChangeEditManagerFactory({ historyRetention: true });
			sequencePeerCommits(manager, count, 1, 1);
			manager.advanceMinimumSequenceNumber(brand(msn));
			assert.equal(manager.getTrunkCommits("main").length, count);
			return manager;
		}

		/** Builds the shared three-commit example; MSN 3 makes both adjacent pairs eligible. */
		function setupExample(msn = 3) {
			const manager = setupRetainedHistory(3, msn);
			const [a, b, c] = manager.getTrunkCommits("main");
			const base = a.parent;
			assert(base !== undefined);
			assert.equal(b.parent, a);
			assert.equal(c.parent, b);
			assert.equal(manager.getTrunkHead("main"), c);
			return { manager, base, a, b, c };
		}

		function getTrunkIntentions(manager: TestEditManager): number[][] {
			return manager
				.getTrunkChanges("main")
				.map((change) => (TestChange.isNonEmptyChange(change) ? change.intentions : []));
		}

		function setupHistoryWithMetadata(
			metadata: readonly (CustomMetadataTree | undefined)[],
		): TestEditManager {
			const { manager } = testChangeEditManagerFactory({ historyRetention: true });
			for (const [index, customMetadata] of metadata.entries()) {
				manager.addSequencedChanges(
					[
						{
							change: TestChange.mint(
								makeArray(index, (i) => i + 1),
								[index + 1],
							),
							revision: mintRevisionTag(),
							customMetadata,
						},
					],
					peer1,
					brand(index + 1),
					brand(index),
					"main",
				);
			}
			manager.advanceMinimumSequenceNumber(brand(metadata.length));
			return manager;
		}

		describe("Adjacent pairs", () => {
			// Re-enable when rollback-cache invalidation is restored.
			it.skip("invalidates cached rollback data when a survivor absorbs another commit", () => {
				// Example: cache C's inverse, compact B/C, then roll back both B and C to A.
				// Setup
				const { manager, a, b, c } = setupExample();
				const pending = tagChange(TestChange.mint([1, 2, 3], 4), mintRevisionTag());
				const rebased = rebaseChange(manager.changeFamily, pending, c, a, mintRevisionTag);
				assert.deepEqual(rebased.change, TestChange.mint([1], 4));

				// Act
				assert.equal(manager.compactHistory([[b, c]]), 1);

				const rollback = diffHistories(manager.changeFamily.rebaser, c, a, mintRevisionTag);
				// Verify
				assert.deepEqual(rollback, TestChange.mint([1, 2, 3], [-3, -2]));
			});

			it("updates the cached branch count after combining commits", () => {
				// Example: A <-- B <-- C <-- D; cached count = 4.
				// After: A+B+C+D; the surviving D is the only counted commit.
				// Setup
				const manager = setupRetainedHistory(4, 4);
				const main = manager.getLocalBranch("main");
				assert.equal(main.getCommitCount(), 4);
				const [a, b, c, d] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);

				// Act
				assert.equal(
					manager.compactHistory([
						[a, b],
						[b, c],
						[c, d],
					]),
					3,
				);

				// Verify
				assert.equal(main.getCommitCount(), 1);
			});

			for (const pair of ["A/B", "B/C"] as const) {
				it(`compacts adjacent ${pair} while preserving the survivor and its neighbor`, () => {
					// Example: A/B leaves AB <-- C; B/C leaves A <-- BC.
					// Setup: Base <-- A <-- B <-- C <-- HEAD, MSN = 3.
					const { manager, base, a, b, c } = setupExample();
					const [current, target, neighbor] = pair === "A/B" ? [a, b, c] : [b, c, a];
					const revision = target.revision;
					const neighborChange = neighbor.change;

					// Act
					const count = manager.compactHistory([[current, target]]);

					// Verify: Base <-- AB <-- C, or Base <-- A <-- BC.
					assert.equal(count, 1);
					assert.deepEqual(manager.getTrunkCommits("main"), pair === "A/B" ? [b, c] : [a, c]);
					assert.equal(target.parent, pair === "A/B" ? base : a);
					assert.equal(target.revision, revision);
					assert.equal(neighbor.change, neighborChange);
					assert.equal(manager.getTrunkHead("main"), c);
					assert.deepEqual(
						getTrunkIntentions(manager),
						pair === "A/B" ? [[1, 2], [3]] : [[1], [2, 3]],
					);
					const summary = manager.getSummaryData().main.trunk;
					assert.equal(
						summary.find((commit) => commit.revision === revision)?.sequenceNumber,
						pair === "A/B" ? 2 : 3,
					);
					checkChangeList(manager, [1, 2, 3]);
				});
			}

			it("absorbs the next commit into an already-combined pair", () => {
				// Example: AB <-- C becomes ABC, keeping C's identity.
				// Setup: compact A/B first, leaving Base <-- AB <-- C <-- HEAD.
				const { manager, base, a, b, c: survivor } = setupExample();
				const revision = survivor.revision;
				assert.equal(manager.compactHistory([[a, b]]), 1);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3]]);

				// Act
				assert.equal(manager.compactHistory([[b, survivor]]), 1);

				// Verify: Base <-- ABC <-- HEAD, retaining C's identity.
				assert.deepEqual(manager.getTrunkCommits("main"), [survivor]);
				assert.equal(manager.getTrunkHead("main"), survivor);
				assert.equal(survivor.revision, revision);
				assert.equal(survivor.parent, base);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3]]);
				checkChangeList(manager, [1, 2, 3]);
			});

			it("combines a middle pair without changing its neighboring edits", () => {
				// Example: A <-- B <-- C <-- D <-- HEAD.
				// After:  A <-- B+C <-- D <-- HEAD.

				// Setup
				const manager = setupRetainedHistory(4, 4);
				const [a, b, c, d] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);
				const aChange = a.change;
				const dChange = d.change;

				// Act
				manager.compactHistory([[b, c]]);

				// Verify
				assert.deepEqual(manager.getTrunkCommits("main"), [a, c, d]);
				assert.equal(c.parent, a);
				assert.equal(d.parent, c);
				assert.equal(a.change, aChange);
				assert.equal(d.change, dChange);
				assert.deepEqual(getTrunkIntentions(manager), [[1], [2, 3], [4]]);
			});
		});

		describe("Invalid and stale candidates", () => {
			for (const shape of [
				"nonadjacent",
				"reversed",
				"same commit",
				"foreign",
				"base",
			] as const) {
				it(`skips a ${shape} pair without changing history`, () => {
					// Example: A/C is nonadjacent, B/A is reversed, and Base/A would absorb the base.
					// Setup: all of A/B/C are old enough; only the candidate's shape is invalid.
					const { manager, base, a, b, c } = setupExample();
					const foreign = setupExample();
					const pairs = {
						nonadjacent: [a, c],
						reversed: [b, a],
						"same commit": [b, b],
						foreign: [foreign.a, foreign.b],
						base: [base, a],
					} as const;
					const changes = manager.getTrunkChanges("main");

					// Act
					const count = manager.compactHistory([pairs[shape]]);

					// Verify: Base <-- A <-- B <-- C is unchanged.
					assert.equal(count, 0);
					assert.deepEqual(manager.getTrunkCommits("main"), [a, b, c]);
					assert.deepEqual(manager.getTrunkChanges("main"), changes);
					assert.equal(a.parent, base);
					assert.equal(b.parent, a);
					assert.equal(c.parent, b);
				});
			}

			it("rechecks candidates against earlier compactions in the same call", () => {
				// Example: [A/B, A/C, B/C, B/C] absorbs A and B exactly once, leaving ABC.
				// Setup: Base <-- A <-- B <-- C. After A/B, A/C is stale but B/C is adjacent.
				const { manager, base, a, b, c } = setupExample();

				// Act
				const count = manager.compactHistory([
					[a, b],
					[a, c],
					[b, c],
					[b, c],
				]);

				// Verify: only A/B and then AB/C apply; duplicate/stale candidates are skipped.
				assert.equal(count, 2);
				assert.deepEqual(manager.getTrunkCommits("main"), [c]);
				assert.equal(c.parent, base);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3]]);
				assert.equal(manager.compactHistory([]), 0);
				assert.equal(manager.compactHistory([[a, b]]), 0);
			});

			it("skips trimmed candidates without reading their discarded changes", () => {
				// Example: after trimming A, skip A/B and compact the remaining B/C pair.
				// Setup: trim A from the example, leaving Base' <-- B <-- C.
				const { manager, a, b, c } = setupExample();
				manager.setHistoryRetention(2);
				assert.deepEqual(manager.getTrunkCommits("main"), [b, c]);

				// Act
				const count = manager.compactHistory([
					[a, b],
					[b, c],
				]);

				// Verify: A/B is stale, but B/C can still compact.
				assert.equal(count, 1);
				assert.deepEqual(manager.getTrunkCommits("main"), [c]);
				assert.deepEqual(getTrunkIntentions(manager), [[2, 3]]);
			});
		});

		describe("Authorship and sequencing", () => {
			it("rebases internal peers before compacting chained pairs", () => {
				// Example: compact A/B/C, then accept E and F from their original authors without replaying A.
				// Setup: extend the example to D; peer 2 authors A and peer 1 authors B/C/D.
				const { manager } = testChangeEditManagerFactory({ historyRetention: true });
				sequencePeerCommits(manager, 1, 1, 1, peer2);
				sequencePeerCommits(manager, 3, 2, 2, peer1);
				manager.advanceMinimumSequenceNumber(brand(4));
				const [a, b, c] = manager.getTrunkCommits("main");

				// Act: A/B, then AB/C, must first advance peers that still reference A.
				assert.equal(
					manager.compactHistory([
						[a, b],
						[b, c],
					]),
					2,
				);
				// Verify: Base <-- ABC <-- D; returning peers can append E/F without replaying A.
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3], [4]]);
				const survivor = manager.getSummaryData().main.trunk[0];
				assert.equal(survivor.revision, c.revision);
				assert.equal(survivor.sequenceNumber, 3);

				sequencePeerCommits(manager, 1, 5, 5, peer2);
				sequencePeerCommits(manager, 1, 6, 6, peer1);
				checkChangeList(manager, [1, 2, 3, 4, 5, 6]);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3], [4], [5], [6]]);
			});

			it("combines acknowledged local commits without creating pending edits", () => {
				// Example: A <-- B <-- C <-- HEAD; trunk and local heads both point to C.
				// A, B, and C are local-authored but acknowledged at sequence numbers 1, 2, and 3.
				// After:  A+B+C <-- HEAD; both heads point to the combined commit.
				// A+B+C keeps C's revision and sequence ID, with undefined metadata.
				// No unsequenced local commits remain; authorship does not prevent compaction.

				// Setup
				const { manager } = testChangeEditManagerFactory({ historyRetention: true });
				for (let index = 1; index <= 3; index++) {
					const commit = applyLocalCommit(
						manager,
						makeArray(index - 1, (i) => i + 1),
						index,
					);
					manager.addSequencedChanges(
						[commit],
						manager.localSessionId,
						brand(index),
						brand(index - 1),
						"main",
					);
				}
				manager.advanceMinimumSequenceNumber(brand(3));
				const [a, b, survivor] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined && survivor !== undefined);

				// Act
				manager.compactHistory([[a, b]]);
				manager.compactHistory([[b, survivor]]);

				// Verify
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3]]);
				assert.equal(manager.getTrunkHead("main"), survivor);
				assert.deepEqual(manager.getLocalCommits("main"), []);
			});

			it("combines commits from the same sequenced batch", () => {
				// Example: A <-- B <-- C <-- HEAD.
				// A, B, and C share sequence number 1, with batch indexes 0, 1, and 2.
				// At minimum sequence number 1, all three are eligible.
				// After:  A+B+C <-- HEAD; the combined commit keeps C's revision.
				// Remove A/B and their sequence-ID entries, not C's entry for the same sequence number.
				// C retains batch index 2 and undefined custom metadata.

				// Setup
				const { manager } = testChangeEditManagerFactory({ historyRetention: true });
				const commits = makeArray(3, (index) =>
					peerCommit(
						peer1,
						makeArray(index, (i) => i + 1),
						index + 1,
					),
				);
				manager.addSequencedChanges(commits, peer1, brand(1), brand(0), "main");
				manager.advanceMinimumSequenceNumber(brand(1));
				const [a, b, survivor] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined && survivor !== undefined);

				// Act
				manager.compactHistory([[a, b]]);
				manager.compactHistory([[b, survivor]]);

				// Verify
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3]]);
				assert.equal(manager.getTrunkHead("main"), survivor);
			});
		});

		describe("Shared branch bases", () => {
			for (const hasPendingEdit of [false, true]) {
				it(`preserves a saved shared branch base ${hasPendingEdit ? "with" : "without"} pending edits while compacting older history`, () => {
					// Example: a branch based at C protects B/C and C/D, but permits A/B.
					// Setup: extend A/B/C with D. A saved shared branch starts at C.
					const source = setupRetainedHistory(4, 4);
					const summary = source.getSummaryData();
					const branchId = 1 as SessionSpaceCompressedId;
					const { manager } = testChangeEditManagerFactory({ historyRetention: true });
					manager.loadSummaryData({
						...summary,
						branches: new Map([
							[
								branchId,
								{
									base: summary.main.trunk[2].revision,
									trunk: [],
									peerLocalBranches: new Map(),
								},
							],
						]),
					});
					manager.advanceMinimumSequenceNumber(brand(4));
					const [a, b, c, d] = manager.getTrunkCommits("main");
					const branch = manager.getLocalBranch(branchId);
					const pending = hasPendingEdit ? applyBranchCommit(branch, [1, 2, 3], 5) : undefined;
					const branchHead = branch.getHead();
					const branchChange = branchHead.change;

					// Act: C/D and B/C would change the shared base; only A/B may compact.
					assert.equal(
						manager.compactHistory([
							[c, d],
							[b, c],
							[a, b],
						]),
						1,
					);
					// Verify: Base <-- AB <-- C <-- D, with the shared branch still based at C.
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4]]);
					assert.equal(manager.getTrunkHead(branchId), c);
					assert.equal(branch.getHead(), branchHead);
					assert.equal(branchHead.change, branchChange);
					if (pending !== undefined) {
						manager.addSequencedChanges(
							[pending],
							manager.localSessionId,
							brand(5),
							brand(4),
							branchId,
						);
					}
					assert.equal(manager.getSummaryData().branches?.get(branchId)?.base, c.revision);
				});
			}
		});

		describe("Collaboration window", () => {
			it("skips B/C inside the window but still compacts A/B ending at MSN", () => {
				// Example: MSN=2 permits A(1)/B(2), but protects C(3).
				// Setup: Base <-- A(1) <-- B(2) | MSN=2 | <-- C(3) <-- HEAD.
				const { manager, base, a, b, c } = setupExample(2);
				const cChange = c.change;

				// Act
				const count = manager.compactHistory([
					[b, c],
					[a, b],
				]);

				// Verify: Base <-- AB(2) | MSN=2 | <-- C(3); C's change is untouched.
				assert.equal(count, 1);
				assert.deepEqual(manager.getTrunkCommits("main"), [b, c]);
				assert.equal(b.parent, base);
				assert.equal(c.parent, b);
				assert.equal(c.change, cChange);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3]]);
			});

			it("makes B/C eligible only after MSN advances from 2 to 3", () => {
				// Example: advancing MSN from 2 to 3 changes B/C from protected to compactable.
				// Setup: B/C is adjacent but C is still in the collaboration window.
				const { manager, a, b, c } = setupExample(2);
				assert.equal(manager.compactHistory([[b, c]]), 0);
				assert.deepEqual(manager.getTrunkCommits("main"), [a, b, c]);

				// Act
				manager.advanceMinimumSequenceNumber(brand(3));
				const count = manager.compactHistory([[b, c]]);

				// Verify: Base <-- A <-- BC <-- HEAD.
				assert.equal(count, 1);
				assert.equal(c.parent, a);
				assert.deepEqual(getTrunkIntentions(manager), [[1], [2, 3]]);
			});

			it("keeps newly sequenced D/E inside the window as older history compacts", () => {
				// Example: MSN=3 permits AB/C while D(4) and E(5) remain separate.
				// Setup: Base <-- AB(2) <-- C(3); append D(4)/E(5) without advancing MSN=2.
				const { manager, a, b, c } = setupExample(2);
				assert.equal(manager.compactHistory([[a, b]]), 1);
				sequencePeerCommits(manager, 2, 4, 4);
				const [d, e] = manager.getTrunkCommits("main").slice(2);
				assert.equal(
					manager.compactHistory([
						[c, d],
						[d, e],
					]),
					0,
				);

				// Act: MSN reaches C, allowing AB/C but not D/E.
				manager.advanceMinimumSequenceNumber(brand(3));
				const count = manager.compactHistory([
					[b, c],
					[d, e],
				]);

				// Verify: Base <-- ABC(3) | MSN=3 | <-- D(4) <-- E(5) <-- HEAD.
				assert.equal(count, 1);
				assert.deepEqual(manager.getTrunkCommits("main"), [c, d, e]);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3], [4], [5]]);
				checkChangeList(manager, [1, 2, 3, 4, 5]);
			});
		});

		describe("Registered forks", () => {
			for (const msn of [0, 1, 2, 3]) {
				for (const forkAt of ["none", "A", "B", "C"] as const) {
					for (const pair of ["A/B", "B/C"] as const) {
						it(`${pair} at MSN=${msn} with fork at ${forkAt}`, () => {
							// Example: at MSN=3, a fork at C permits A/B but protects B/C.
							// Setup: the same A(1)/B(2)/C(3) chain; vary only its two eligibility bounds.
							const { manager, a, b, c } = setupExample(msn);
							const commits = { A: a, B: b, C: c };
							const fork =
								forkAt === "none"
									? undefined
									: manager.getLocalBranch("main").fork(commits[forkAt]);
							const changes = manager.getTrunkChanges("main");
							const [current, target] = pair === "A/B" ? [a, b] : [b, c];
							const targetSequence = pair === "A/B" ? 2 : 3;
							const forkSequence =
								forkAt === "none" ? Infinity : ["A", "B", "C"].indexOf(forkAt) + 1;
							const eligible = targetSequence <= msn && targetSequence < forkSequence;
							try {
								// Act
								const count = manager.compactHistory([[current, target]]);

								// Verify: fork base and later changes must stay original, even at MSN.
								assert.equal(count, eligible ? 1 : 0);
								assert.deepEqual(
									manager.getTrunkCommits("main"),
									eligible ? (pair === "A/B" ? [b, c] : [a, c]) : [a, b, c],
								);
								assert.deepEqual(
									getTrunkIntentions(manager),
									eligible
										? pair === "A/B"
											? [[1, 2], [3]]
											: [[1], [2, 3]]
										: [[1], [2], [3]],
								);
								if (forkAt !== "none") {
									assert.equal(fork?.getHead(), commits[forkAt]);
									assert.equal(commits[forkAt].change, changes[forkSequence - 1]);
								}
								checkChangeList(manager, [1, 2, 3]);
							} finally {
								fork?.dispose();
							}
						});
					}
				}
			}

			it("compacts a pair before a fork base", () => {
				// Example: A <-- B <-- C <-- D <-- E <-- HEAD; the fork points to C.
				// After:  A+B <-- C <-- D <-- E <-- HEAD.
				// A+B keeps B's revision. The fork still points to the same C object/change.
				// Even with minimum sequence number 5, C/D/E cannot be composed while the fork exists.
				// Custom metadata stays undefined, including on the protected revisions.

				// Setup
				const manager = setupRetainedHistory(3, 3);
				const fork = manager.getLocalBranch("main").fork();
				const base = fork.getHead();
				const change = base.change;
				sequencePeerCommits(manager, 2, 4, 4);
				manager.advanceMinimumSequenceNumber(brand(5));
				const [a, b] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined);

				// Act
				manager.compactHistory([[a, b]]);

				// Verify
				assert.equal(fork.getHead(), base);
				assert.equal(base.change, change);
				assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4], [5]]);
				fork.dispose();
			});

			it("compacts a protected pair after its fork is disposed", () => {
				// Example: releasing a fork at C allows A <-- B <-- C to become A <-- BC.
				// Setup: Base <-- A <-- B <-- C; a fork at C prevents B/C from compacting.
				const { manager, a, b, c } = setupExample();
				const fork = manager.getLocalBranch("main").fork();
				assert.equal(manager.compactHistory([[b, c]]), 0);
				assert.deepEqual(getTrunkIntentions(manager), [[1], [2], [3]]);

				// Act
				fork.dispose();
				const count = manager.compactHistory([[b, c]]);

				// Verify: Base <-- A <-- BC; releasing the fork makes B/C eligible.
				assert.equal(count, 1);
				assert.deepEqual(manager.getTrunkCommits("main"), [a, c]);
				assert.deepEqual(getTrunkIntentions(manager), [[1], [2, 3]]);
			});
		});

		/**
		 * Verifies that a returning peer does not replay an absorbed edit.
		 */
		it("does not replay an absorbed edit when its author returns", () => {
			// Example: peer 2 authors A, then peer 1 authors B/C/D.
			// Example: A <-- B <-- C <-- D <-- HEAD.
			// Combine A/B: A+B <-- C <-- D <-- HEAD, keeping B's revision.
			// Peer 2 returns with E: A+B <-- C <-- D <-- E <-- HEAD.
			// A is already included in A+B and must not be replayed.

			// Setup
			const { manager } = testChangeEditManagerFactory({ historyRetention: true });
			sequencePeerCommits(manager, 1, 1, 1, peer2);
			sequencePeerCommits(manager, 3, 2, 2, peer1);
			manager.advanceMinimumSequenceNumber(brand(4));
			const [a, b] = manager.getTrunkCommits("main");
			assert(a !== undefined && b !== undefined);
			const revision = b.revision;

			// Act
			assert.equal(manager.compactHistory([[a, b]]), 1);
			assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4]]);
			sequencePeerCommits(manager, 1, 5, 5, peer2);

			// Verify
			assert.equal(b.revision, revision);
			checkChangeList(manager, [1, 2, 3, 4, 5]);
			assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4], [5]]);
		});

		describe("Cached rollback data", () => {
			// Re-enable when rollback-cache invalidation is restored.
			it.skip("invalidates the cached inverse to roll back every combined edit", () => {
				// Example: A <-- B <-- C <-- D <-- HEAD.
				// A divergent fork from A adds X; a temporary fork rebases onto X.
				// Rebasing caches inverses for B/C/D; diffHistories alone does not populate the cache.
				// After: A+B+C+D <-- HEAD, keeping D's revision with undefined metadata.

				// Setup
				const { manager, family } = testChangeEditManagerFactory({
					historyRetention: true,
				});
				sequencePeerCommits(manager, 4, 1, 1);
				manager.advanceMinimumSequenceNumber(brand(4));
				const [a, b, c, d] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);
				const base = a.parent;
				assert(base !== undefined);
				const main = manager.getLocalBranch("main");
				const divergent = main.fork(a);
				const temporary = main.fork();
				const expectedRollback = TestChange.mint([1, 2, 3, 4], [-4, -3, -2, -1]);
				try {
					applyBranchCommit(divergent, [1], 99);
					temporary.rebaseOnto(divergent);
					assert.deepEqual(
						diffHistories(family.rebaser, main.getHead(), base, mintRevisionTag),
						expectedRollback,
					);
				} finally {
					temporary.dispose();
					divergent.dispose();
				}

				// Act
				assert.equal(
					manager.compactHistory([
						[a, b],
						[b, c],
						[c, d],
					]),
					3,
				);
				const rollback = diffHistories(
					family.rebaser,
					manager.getTrunkHead("main"),
					base,
					mintRevisionTag,
				);

				// Verify
				assert.equal(manager.getTrunkHead("main"), d);
				assert.deepEqual(rollback, expectedRollback);
			});
		});

		describe("Pair metadata", () => {
			// Use the A/B prefix of the shared example to isolate metadata inheritance.
			for (const roundTrip of [false, true]) {
				/**
				 * Verifies metadata access and persistence after a long sequential compaction.
				 * @remarks
				 * Skipped: 9,999 pair calls add linear-depth synthetic metadata wrappers.
				 * The read case overflows in flattenCustomMetadata; the round-trip case overflows
				 * in encodeCustomMetadataTree before JSON serialization or decoding can run.
				 * Re-enable when composition bounds synthetic depth while preserving authored subtrees
				 * and precedence, and both paths complete without a stack overflow.
				 * @see {@link https://github.com/microsoft/FluidFramework/pull/28820#discussion_r4684990294}
				 */
				it.skip(`${roundTrip ? "round-trips" : "flattens"} metadata after 9,999 sequential compactions without overflowing`, () => {
					// Example: 10,000 flat metadata records combine into one commit.
					// The first contributes firstOnly=true; the last wins with index=9,999.
					// Known failure: flattening overflows when roundTrip=false;
					// when roundTrip=true, encoding overflows before JSON serialization or decoding.

					// Setup
					const count = 10_000;
					const { manager } = testChangeEditManagerFactory({
						historyRetention: true,
						rebaser: new NoOpChangeRebaser(),
					});
					const authored = makeArray(count, (index) => ({
						change: TestChange.emptyChange,
						revision: mintRevisionTag(),
						customMetadata: {
							metadata: index === 0 ? { index, firstOnly: true } : { index },
							children: [],
						},
					}));
					// Flat authored metadata must work before compaction adds its own nesting.
					for (const commit of authored) {
						assert.deepEqual(
							flattenCustomMetadata(commit.customMetadata),
							commit.customMetadata.metadata,
						);
					}
					assert.doesNotThrow(() =>
						JSON.stringify(
							authored.map((commit) => encodeCustomMetadataTree(commit.customMetadata)),
						),
					);
					manager.addSequencedChanges(authored, peer1, brand(1), brand(0), "main");
					manager.advanceMinimumSequenceNumber(brand(1));
					const [first, ...rest] = manager.getTrunkCommits("main");
					assert(first !== undefined);

					// Act
					let survivor = first;
					for (const next of rest) {
						manager.compactHistory([[survivor, next]]);
						survivor = next;
					}
					let metadata = survivor.customMetadata;
					assert(metadata !== undefined);
					if (roundTrip) {
						const encoded = encodeCustomMetadataTree(metadata);
						const serialized = JSON.stringify(encoded);
						const parsed = JSON.parse(serialized) as typeof encoded;
						metadata = decodeCustomMetadataTree(parsed);
					}

					// Verify
					assert.deepEqual(manager.getTrunkCommits("main"), [survivor]);
					assert.deepEqual(flattenCustomMetadata(metadata), {
						index: count - 1,
						firstOnly: true,
					});
				});
			}

			it("preserves both metadata trees with newer values taking precedence", () => {
				// Example: A <-- B <-- HEAD.
				// A's metadata is { label: "before", keep: true }; B's is { label: "after" }.
				// After: A+B <-- HEAD; the combined commit keeps B's revision.
				// Its metadata has an undefined root value and both original trees as children, A then B.
				// Flattening gives { label: "after", keep: true }: B wins conflicts, A supplies missing keys.
				// Removing revision A from the graph does not discard its metadata subtree.

				// Setup
				const before: CustomMetadataTree = {
					metadata: { label: "before", keep: true },
					children: [],
				};
				const after: CustomMetadataTree = { metadata: { label: "after" }, children: [] };
				const manager = setupHistoryWithMetadata([before, after]);
				const [a, b] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined);

				// Act
				manager.compactHistory([[a, b]]);

				// Verify
				const metadata = manager.getTrunkHead("main").customMetadata;
				assert.deepEqual(metadata, { metadata: undefined, children: [before, after] });
				assert.deepEqual(flattenCustomMetadata(metadata), { label: "after", keep: true });
			});

			for (const position of ["neither", "older", "newer"] as const) {
				it(`preserves metadata without a wrapper when ${position === "neither" ? "neither commit is annotated" : `only the ${position} commit is annotated`}`, () => {
					// Example: A <-- B <-- HEAD.
					// After:  A+B <-- HEAD; the combined commit keeps B's revision in all three cases.
					// older: only A has metadata; A+B inherits A's exact metadata tree.
					// newer: only B has metadata; A+B keeps B's exact metadata tree.
					// neither: both are undefined; A+B has undefined metadata, with no empty wrapper.

					// Setup
					const metadata: CustomMetadataTree = { metadata: { label: "kept" }, children: [] };
					const manager = setupHistoryWithMetadata([
						position === "older" ? metadata : undefined,
						position === "newer" ? metadata : undefined,
					]);
					const [a, b] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined);

					// Act
					manager.compactHistory([[a, b]]);

					// Verify
					assert.equal(
						manager.getTrunkHead("main").customMetadata,
						position === "neither" ? undefined : metadata,
					);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2]]);
				});
			}

			it("preserves an empty metadata object when the other commit is unannotated", () => {
				// Example: A <-- B <-- HEAD becomes A+B <-- HEAD; A has {}, B has no metadata.

				// Setup
				const empty: CustomMetadataTree = { metadata: {}, children: [] };
				const manager = setupHistoryWithMetadata([empty, undefined]);
				const [a, b] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined);

				// Act
				manager.compactHistory([[a, b]]);

				// Verify
				assert.deepEqual(b.customMetadata, empty);
				assert.deepEqual(flattenCustomMetadata(b.customMetadata), {});
			});

			it("preserves nested metadata precedence when combining with a flat metadata tree", () => {
				// Example: A contains nested transaction metadata; B has flat metadata.
				// A+B preserves A's subtree. Outer values win inside A, then B wins over A.

				// Setup
				const nested: CustomMetadataTree = {
					metadata: { label: "older", author: "outer" },
					children: [{ metadata: { author: "inner", childOnly: true }, children: [] }],
				};
				const flat: CustomMetadataTree = {
					metadata: { label: "newer" },
					children: [],
				};
				const manager = setupHistoryWithMetadata([nested, flat]);
				const [a, b] = manager.getTrunkCommits("main");
				assert(a !== undefined && b !== undefined);

				// Act
				manager.compactHistory([[a, b]]);

				// Verify
				assert.deepEqual(b.customMetadata, {
					metadata: undefined,
					children: [nested, flat],
				});
				assert.deepEqual(flattenCustomMetadata(b.customMetadata), {
					label: "newer",
					author: "outer",
					childOnly: true,
				});
			});
		});
	});
}
