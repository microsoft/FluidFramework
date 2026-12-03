/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { describeStress, StressMode } from "@fluid-private/stochastic-test-utils";
import type { SessionId, SessionSpaceCompressedId } from "@fluidframework/id-compressor";
import { validateAssertionError } from "@fluidframework/test-runtime-utils/internal";

import {
	type ChangeFamilyEditor,
	CommitKind,
	type CustomMetadataTree,
	diffHistories,
	flattenCustomMetadata,
	type GraphCommit,
	type RevisionTag,
} from "../../../core/index.js";
import {
	decodeCustomMetadataTree,
	encodeCustomMetadataTree,
	type Commit,
	type EditManager,
	type SharedTreeBranch,
} from "../../../shared-tree-core/index.js";
import { brand, makeArray } from "../../../util/index.js";
import type { TestChangeFamily } from "../../testChange.js";
import { NoOpChangeRebaser, TestChange } from "../../testChange.js";
import { mintRevisionTag } from "../../utils.js";

import { buildScenario, runUnitTestScenario } from "./editManagerScenario.js";
import {
	checkChangeList,
	testChangeEditManagerFactory,
	type TestEditManager,
} from "./editManagerTestUtils.js";

const localSessionId: SessionId = "0" as SessionId;
const peer1: SessionId = "1" as SessionId;
const peer2: SessionId = "2" as SessionId;

/**
 * A {@link Commit} that is also usable as a {@link GraphCommit}.
 * @remarks
 * {@link Commit} declares `customMetadata` optionally, but these commits are handed to
 * `addSequencedChanges`, which requires the `GraphCommit` shape where the property is always present.
 */
type SequencedTestCommit = GraphCommit<TestChange> & { readonly sessionId: SessionId };

export function testCorrectness(): void {
	describe("Rebasing Correctness", () => {
		describe("Unit Tests", () => {
			runUnitTestScenario(
				"Can handle non-concurrent local changes being sequenced immediately",
				[
					{ seq: 1, type: "Push" },
					{ seq: 1, type: "Ack" },
					{ seq: 2, type: "Push" },
					{ seq: 2, type: "Ack" },
					{ seq: 3, type: "Push" },
					{ seq: 3, type: "Ack" },
				],
			);

			runUnitTestScenario("Can handle non-concurrent local changes being sequenced later", [
				{ seq: 1, type: "Push" },
				{ seq: 2, type: "Push" },
				{ seq: 3, type: "Push" },
				{ seq: 1, type: "Ack" },
				{ seq: 2, type: "Ack" },
				{ seq: 3, type: "Ack" },
			]);

			runUnitTestScenario(
				"Can handle non-concurrent local changes partially sequenced later",
				[
					{ seq: 1, type: "Push" },
					{ seq: 2, type: "Push" },
					{ seq: 1, type: "Ack" },
					{ seq: 3, type: "Push" },
					{ seq: 2, type: "Ack" },
					{ seq: 3, type: "Ack" },
				],
			);

			runUnitTestScenario("Can handle non-concurrent peer changes sequenced immediately", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 1, from: peer1 },
				{ seq: 3, type: "Pull", ref: 2, from: peer1 },
			]);

			runUnitTestScenario("Can handle non-concurrent peer changes sequenced later", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 0, from: peer1 },
				{ seq: 3, type: "Pull", ref: 0, from: peer1 },
			]);

			runUnitTestScenario("Can handle non-concurrent peer changes partially sequenced later", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 0, from: peer1 },
				{ seq: 3, type: "Pull", ref: 1, from: peer1 },
			]);

			runUnitTestScenario("Can rebase a single peer change over multiple peer changes", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 1, from: peer1 },
				{ seq: 3, type: "Pull", ref: 2, from: peer1 },
				{ seq: 4, type: "Pull", ref: 0, from: peer2 },
			]);

			runUnitTestScenario("Can rebase multiple non-interleaved peer changes", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 1, from: peer1 },
				{ seq: 3, type: "Pull", ref: 2, from: peer1 },
				{ seq: 4, type: "Pull", ref: 0, from: peer2 },
				{ seq: 5, type: "Pull", ref: 0, from: peer2 },
				{ seq: 6, type: "Pull", ref: 0, from: peer2 },
			]);

			runUnitTestScenario("Can rebase multiple interleaved peer changes", [
				{ seq: 1, type: "Pull", ref: 0, from: peer1 },
				{ seq: 2, type: "Pull", ref: 0, from: peer2 },
				{ seq: 3, type: "Pull", ref: 1, from: peer1 },
				{ seq: 4, type: "Pull", ref: 2, from: peer1 },
				{ seq: 5, type: "Pull", ref: 0, from: peer2 },
				{ seq: 6, type: "Pull", ref: 0, from: peer2 },
			]);

			runUnitTestScenario("Can rebase peer changes over a local change", [
				{ seq: 1, type: "Push" },
				{ seq: 1, type: "Ack" },
				{ seq: 2, type: "Pull", ref: 0, from: peer1 },
				{ seq: 3, type: "Pull", ref: 0, from: peer1 },
			]);

			runUnitTestScenario("Can rebase multiple local changes", [
				{ seq: 3, type: "Push" },
				{ seq: 4, type: "Push" },
				{ seq: 5, type: "Push" },
				{
					seq: 1,
					type: "Pull",
					ref: 0,
					from: peer1,
					expectedDelta: [-5, -4, -3, 1, 3, 4, 5],
				},
				{
					seq: 2,
					type: "Pull",
					ref: 1,
					from: peer1,
					expectedDelta: [-5, -4, -3, 2, 3, 4, 5],
				},
				{ seq: 3, type: "Ack" },
				{ seq: 4, type: "Ack" },
				{ seq: 5, type: "Ack" },
				{ seq: 6, type: "Pull", ref: 2, from: peer1, expectedDelta: [6] },
			]);

			runUnitTestScenario("Can rebase multiple interleaved peer and local changes", [
				{ seq: 3, type: "Push" },
				{ seq: 1, type: "Pull", ref: 0, from: peer1, expectedDelta: [-3, 1, 3] },
				{ seq: 2, type: "Pull", ref: 0, from: peer2, expectedDelta: [-3, 2, 3] },
				{ seq: 6, type: "Push" },
				{ seq: 8, type: "Push" },
				{ seq: 3, type: "Ack" },
				{ seq: 4, type: "Pull", ref: 1, from: peer1, expectedDelta: [-8, -6, 4, 6, 8] },
				{ seq: 5, type: "Pull", ref: 2, from: peer1, expectedDelta: [-8, -6, 5, 6, 8] },
				{ seq: 6, type: "Ack" },
				{ seq: 7, type: "Pull", ref: 0, from: peer2, expectedDelta: [-8, 7, 8] },
				{ seq: 8, type: "Ack" },
				{ seq: 9, type: "Pull", ref: 0, from: peer2, expectedDelta: [9] },
			]);

			runUnitTestScenario("Can handle ref numbers to operations that are not commits", [
				{ seq: 2, type: "Pull", ref: 0, from: peer1 },
				{ seq: 4, type: "Pull", ref: 1, from: peer2 },
				{ seq: 6, type: "Pull", ref: 3, from: peer1 },
				{ seq: 8, type: "Pull", ref: 3, from: peer1 },
				{ seq: 10, type: "Pull", ref: 1, from: peer2 },
				{ seq: 12, type: "Pull", ref: 1, from: peer2 },
			]);

			runUnitTestScenario("Can rebase changes from a peer that catches up", [
				{ seq: 1, type: "Push" },
				{ seq: 4, type: "Push" },
				{ seq: 1, type: "Ack" },
				{ seq: 2, type: "Pull", ref: 0, from: peer1 },
				{ seq: 3, type: "Pull", ref: 2, from: peer1 },
			]);

			runUnitTestScenario(
				// See the test "Rebases peer branches during trunk eviction" for a more detailed analysis of this case.
				"Can handle changes from a lagging peer which catches up after a local ack",
				[
					{ seq: 1, type: "Pull", from: peer1, ref: 0 },
					{ seq: 2, type: "Push" },
					{ seq: 2, type: "Ack" },
					{ seq: 3, type: "Pull", from: peer1, ref: 0 },
					{ seq: 4, type: "Pull", from: peer1, ref: 3 },
				],
			);

			runUnitTestScenario("can handle changes that are bunched and have same seq", [
				{ seq: 1, type: "Push" },
				{ seq: 1, type: "Ack" },
				{ seq: 2, type: "Push" },
				{ seq: 2, type: "Ack" },
				{ seq: 3, type: "Pull", ref: 1, from: peer1 },
				{ seq: 4, type: "Push" },
				{ seq: 4, type: "Push" },
				{ seq: 4, type: "Ack" },
				{ seq: 4, type: "Ack" },
				{ seq: 6, type: "Pull", ref: 2, from: peer1 },
				{ seq: 6, type: "Pull", ref: 2, from: peer1 },
			]);

			describe("Trunk eviction", () => {
				it("Evicts trunk commits according to a provided minimum sequence number", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					for (let i = 1; i <= 10; ++i) {
						const commit = applyLocalCommit(manager);
						expectedTrimmedRevisions.add(commit.revision);
						manager.addSequencedChanges(
							[commit],
							commit.sessionId,
							brand(i),
							brand(i - 1),
							"main",
						);
					}

					assert.equal(manager.getTrunkChanges("main").length, 10);
					manager.advanceMinimumSequenceNumber(brand(5));
					assert.equal(manager.getTrunkChanges("main").length, 5);
					manager.advanceMinimumSequenceNumber(brand(10));
					assert.equal(manager.getTrunkChanges("main").length, 0);
					for (let i = 11; i <= 20; ++i) {
						const commit = applyLocalCommit(manager);
						expectedTrimmedRevisions.add(commit.revision);
						manager.addSequencedChanges(
							[commit],
							commit.sessionId,
							brand(i),
							brand(i - 1),
							"main",
						);
					}

					assert.equal(manager.getTrunkChanges("main").length, 10);
					manager.advanceMinimumSequenceNumber(brand(15));
					assert.equal(manager.getTrunkChanges("main").length, 5);
					manager.advanceMinimumSequenceNumber(brand(20));
					assert.equal(manager.getTrunkChanges("main").length, 0);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts trunk commits at exactly the minimum sequence number", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const commit1 = applyLocalCommit(manager);
					expectedTrimmedRevisions.add(commit1.revision);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					assert.equal(manager.getTrunkChanges("main").length, 1);
					const commit2 = applyLocalCommit(manager);
					expectedTrimmedRevisions.add(commit2.revision);
					manager.addSequencedChanges(
						[commit2],
						commit2.sessionId,
						brand(2),
						brand(1),
						"main",
					);
					assert.equal(manager.getTrunkChanges("main").length, 2);
					manager.advanceMinimumSequenceNumber(brand(1));
					assert.equal(manager.getTrunkChanges("main").length, 1);
					const commit3 = applyLocalCommit(manager);
					expectedTrimmedRevisions.add(commit3.revision);
					manager.addSequencedChanges(
						[commit3],
						commit3.sessionId,
						brand(3),
						brand(2),
						"main",
					);
					assert.equal(manager.getTrunkChanges("main").length, 2);
					manager.advanceMinimumSequenceNumber(brand(3));
					assert.equal(manager.getTrunkChanges("main").length, 0);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Rebases peer branches", () => {
					// This is a regression test that ensures peer branches are rebased up to at least the new tail of the trunk after trunk commits are evicted.
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					// First, we receive a commit from a peer ("1").
					const peerCommit1 = peerCommit(peer1, [], 1);
					expectedTrimmedRevisions.add(peerCommit1.revision);
					manager.addSequencedChanges(
						[peerCommit1],
						peerCommit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					// We then submit and ack a local commit ("2").
					// This prevents an upcoming rebase of the peer branch from hitting an eager fast-path that keeps the branch caught up to the head of the trunk.
					const commit1 = applyLocalCommit(manager, [1], 2);
					expectedTrimmedRevisions.add(commit1.revision);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(2),
						brand(1),
						"main",
					);
					// We receive a second commit from the peer ("3").
					// Based on the ref seq number, we know that the peer is lagging "behind" by two commits,
					// i.e. it has sent a second op without receiving its first op ("1") or the local op ("2") that we applied just above.
					const peerCommit2 = peerCommit(peer1, [1], 3);
					expectedTrimmedRevisions.add(peerCommit2.revision);
					manager.addSequencedChanges(
						[peerCommit2],
						peerCommit2.sessionId,
						brand(3),
						brand(0),
						"main",
					);
					// Our trunk should have all the commits we've sequenced so far.
					checkChangeList(manager, [1, 2, 3]);
					// Suppose that the peer catches up, and we are informed of the new minimum sequence number via some means (e.g. an op).
					manager.advanceMinimumSequenceNumber(brand(3));
					// Eviction ocurred, so we now expect the trunk to be fully evicted.
					checkChangeList(manager, []);
					// We also expect our copy of the peer's local branch to be updated even though we have not received any new commits from that peer since commit "3".
					// We can check this by receiving another commit from our peer.
					// We'll fail when trying to rebase if the branch was not already updated and is referencing evicted commits.
					const peerCommit3 = peerCommit(peer1, [1, 2, 3], 4);
					manager.addSequencedChanges(
						[peerCommit3],
						peerCommit3.sessionId,
						brand(4),
						brand(3),
						"main",
					);
					checkChangeList(manager, [4]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts properly when the minimum sequence number advances past the trunk (and there are no local commits)", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const commit1 = applyLocalCommit(manager, [], 1);
					expectedTrimmedRevisions.add(commit1.revision);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					manager.advanceMinimumSequenceNumber(brand(2));
					const managerCommit1 = applyLocalCommit(manager, [1], 2);
					manager.addSequencedChanges(
						[managerCommit1],
						managerCommit1.sessionId,
						brand(3),
						brand(2),
						"main",
					);
					checkChangeList(manager, [2]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts properly when the minimum sequence number advances past the trunk (and there are local commits)", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const commit1 = applyLocalCommit(manager, [], 1);
					expectedTrimmedRevisions.add(commit1.revision);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					const local = applyLocalCommit(manager, [1], 2);
					manager.advanceMinimumSequenceNumber(brand(2));
					manager.addSequencedChanges([local], local.sessionId, brand(3), brand(2), "main");
					checkChangeList(manager, [2]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Delays eviction of a branch base commit until the branch is disposed", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const commit1 = applyLocalCommit(manager, [], 1);
					expectedTrimmedRevisions.add(commit1.revision);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					const local = applyLocalCommit(manager, [1], 2);
					const fork = manager.getLocalBranch("main").fork();
					manager.addSequencedChanges([local], local.sessionId, brand(2), brand(1), "main");
					expectedTrimmedRevisions.add(local.revision);
					checkChangeList(manager, [1, 2]);
					manager.advanceMinimumSequenceNumber(brand(2));
					checkChangeList(manager, [2]);
					fork.dispose();
					checkChangeList(manager, []);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts after the oldest branch rebases (fast-forward)", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const local1 = applyLocalCommit(manager, [], 1);
					const fork1 = manager.getLocalBranch("main").fork();
					expectedTrimmedRevisions.add(local1.revision);
					manager.addSequencedChanges([local1], local1.sessionId, brand(1), brand(0), "main");
					const local2 = applyLocalCommit(manager, [1], 2);
					const fork2 = manager.getLocalBranch("main").fork();
					manager.addSequencedChanges([local2], local2.sessionId, brand(2), brand(1), "main");
					checkChangeList(manager, [1, 2]);

					// The code above defines the following relationships between commits:
					//   (r)─(1)─(2) <- local
					//     |   └─(2) <- fork2
					//     └─(1)  <- fork1

					// However, commits 1 and 2 are sequenced as-is (i.e., without rebasing), which leads to those commits becoming part of the trunk.
					// This leads to fork1 and fork2 being fast-forwarded onto the trunk:
					//   (r)─(1)─(2)
					//         |   └─ <- fork2
					//         └─ <- fork1

					manager.advanceMinimumSequenceNumber(brand(2));
					// Advancing the minimum sequence number does not evict any commits because fork1 branches off of the trunk at commit 1.
					checkChangeList(manager, [1, 2]);

					fork1.rebaseOnto(fork2);
					// Rebasing fork1 onto fork2 leads to the following configuration:
					//   (r)─(1)─(2) <- local
					//             └─ <- fork1 & fork2
					// This allows the eviction of commit 1.
					//   (r)─(2) <- local
					//         └─ <- fork1 & fork2
					checkChangeList(manager, [2]);

					fork1.rebaseOnto(manager.getLocalBranch("main"));
					fork2.rebaseOnto(manager.getLocalBranch("main"));
					// Rebasing the forks onto the local branch has no effect because they were already at the tip.
					checkChangeList(manager, [2]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts after the oldest branch rebases (no fast-forward)", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const local1 = applyLocalCommit(manager, [], 2);
					const fork1 = manager.getLocalBranch("main").fork();
					const peerCommit1 = peerCommit(peer1, [], 1);
					expectedTrimmedRevisions.add(peerCommit1.revision);
					manager.addSequencedChanges(
						[peerCommit1],
						peerCommit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					expectedTrimmedRevisions.add(local1.revision);
					manager.addSequencedChanges([local1], local1.sessionId, brand(2), brand(0), "main");
					const local2 = applyLocalCommit(manager, [1, 2], 4);
					const fork2 = manager.getLocalBranch("main").fork();
					const peerCommit2 = peerCommit(peer1, [1, 2], 3);
					expectedTrimmedRevisions.add(peerCommit2.revision);
					manager.addSequencedChanges(
						[peerCommit2],
						peerCommit2.sessionId,
						brand(3),
						brand(2),
						"main",
					);
					manager.addSequencedChanges([local2], local2.sessionId, brand(4), brand(2), "main");
					checkChangeList(manager, [1, 2, 3, 4]);

					// The code above defines the following relationships between commits:
					//   (r)─(1)─(2')─(3)─(4') <- local
					//     |        └─(4) <- fork2
					//     └─(2)          <- fork1
					// The peer commits (1 and 3) prevent the forks from being fast-forwarded onto the trunk.

					manager.advanceMinimumSequenceNumber(brand(4));
					// Advancing the minimum sequence number does not evict any commits because fork1 branches off of the trunk before commit 1.
					checkChangeList(manager, [1, 2, 3, 4]);

					fork1.rebaseOnto(manager.getLocalBranch("main"));
					// Rebasing fork1 onto the local branch leads to the following configuration:
					//   (r)─(1)─(2')─(3)─(4') <- local
					//              |        └─ <- fork1
					//              └─(4) <- fork2
					// This allows commit 1 to be evicted:
					//   (r)─(2')─(3)─(4') <- local
					//          |        └─ <- fork1
					//          └─(4) <- fork2
					checkChangeList(manager, [2, 3, 4]);

					fork2.rebaseOnto(manager.getLocalBranch("main"));
					// Rebasing fork2 onto the local branch leads to the following configuration:
					//   (r)─(2')─(3)─(4') <- local
					//                   └─ <- fork1 & fork2
					// This allows commit 2' & 3 to be evicted:
					//   (r)─(4') <- local
					//          └─ <- fork1 & fork2
					checkChangeList(manager, [4]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});

				it("Evicts properly when changes come in batches having the same sequence number", () => {
					const { manager } = testChangeEditManagerFactory({});
					const trimmedCommits = trackTrimmed(manager.getLocalBranch("main"));
					const expectedTrimmedRevisions = new Set<RevisionTag>();
					const peerCommit1 = peerCommit(peer1, [], 1);
					expectedTrimmedRevisions.add(peerCommit1.revision);
					const peerCommit2 = peerCommit(peer1, [1], 2);
					expectedTrimmedRevisions.add(peerCommit2.revision);
					const peerCommit3 = peerCommit(peer1, [1, 2], 3);
					expectedTrimmedRevisions.add(peerCommit3.revision);
					manager.addSequencedChanges(
						[peerCommit1],
						peerCommit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					manager.addSequencedChanges(
						[peerCommit2],
						peerCommit2.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					manager.addSequencedChanges(
						[peerCommit3],
						peerCommit3.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					checkChangeList(manager, [1, 2, 3]);
					manager.advanceMinimumSequenceNumber(brand(2));
					checkChangeList(manager, []);
					const peerCommit4 = peerCommit(peer1, [1, 2, 3], 4);
					expectedTrimmedRevisions.add(peerCommit4.revision);
					manager.addSequencedChanges(
						[peerCommit4],
						peerCommit4.sessionId,
						brand(4),
						brand(1),
						"main",
					);
					const peerCommit5 = peerCommit(peer1, [1, 2, 3, 4], 5);
					expectedTrimmedRevisions.add(peerCommit5.revision);
					manager.addSequencedChanges(
						[peerCommit5],
						peerCommit5.sessionId,
						brand(4),
						brand(1),
						"main",
					);
					const peerCommit6 = peerCommit(peer2, [1, 2, 3, 4, 5], 6);
					manager.addSequencedChanges(
						[peerCommit6],
						peerCommit6.sessionId,
						brand(5),
						brand(4),
						"main",
					);
					const peerCommit7 = peerCommit(peer2, [1, 2, 3, 4, 5, 6], 7);
					manager.addSequencedChanges(
						[peerCommit7],
						peerCommit7.sessionId,
						brand(5),
						brand(4),
						"main",
					);
					const peerCommit8 = peerCommit(peer2, [1, 2, 3, 4, 5, 6, 7], 8);
					manager.addSequencedChanges(
						[peerCommit8],
						peerCommit8.sessionId,
						brand(5),
						brand(4),
						"main",
					);
					checkChangeList(manager, [4, 5, 6, 7, 8]);
					manager.advanceMinimumSequenceNumber(brand(4));
					checkChangeList(manager, [6, 7, 8]);

					assert.deepEqual(trimmedCommits, expectedTrimmedRevisions);
				});
			});

			it("Updates local branch when loading from summary", () => {
				// This regression tests ensures that the local branch is rebased to the head of the trunk
				// when the trunk is modified by a summary load
				const { manager } = testChangeEditManagerFactory({});
				const revision = mintRevisionTag();
				manager.loadSummaryData({
					main: {
						trunk: [
							{
								change: TestChange.mint([0], [1]),
								revision,
								sessionId: "0" as SessionId,
								sequenceNumber: brand(1),
								customMetadata: undefined,
							},
						],
						peerLocalBranches: new Map(),
					},
				});
				manager.addSequencedChanges(
					[
						{
							change: TestChange.mint([0, 1], [2]),
							revision: mintRevisionTag(),
							customMetadata: undefined,
						},
					],
					"1" as SessionId,
					brand(2),
					brand(1),
					"main",
				);
				assert.equal(manager.getLocalBranch("main").getHead(), manager.getTrunkHead("main"));
			});

			describe("fast-forwarding", () => {
				it("supports fast-forwarding of local commits onto the trunk", () => {
					const { manager } = testChangeEditManagerFactory({});
					const local1 = applyLocalCommit(manager, [], 1);
					const local2 = applyLocalCommit(manager, [1], 2);
					const [commit1, commit2] = manager.getLocalCommits("main");

					manager.addSequencedChanges([local1], local1.sessionId, brand(1), brand(0), "main");
					assert.deepEqual([commit1], manager.getTrunkCommits("main"));
					assert.deepEqual([commit2], manager.getLocalCommits("main"));

					const local3 = applyLocalCommit(manager, [1, 2], 3);
					const [_, commit3] = manager.getLocalCommits("main");

					manager.addSequencedChanges([local2], local2.sessionId, brand(2), brand(0), "main");
					manager.addSequencedChanges([local3], local3.sessionId, brand(3), brand(1), "main");
					assert.deepEqual([commit1, commit2, commit3], manager.getTrunkCommits("main"));
					assert.deepEqual([], manager.getLocalCommits("main"));
				});

				it("nested local branches do not prevent and are not perturbed by fast-forwarding", () => {
					const { manager } = testChangeEditManagerFactory({});
					const forkA = manager.getLocalBranch("main").fork();
					const local1 = applyLocalCommit(manager, [], 1);
					const forkB = manager.getLocalBranch("main").fork();
					const local2 = applyLocalCommit(manager, [1], 2);
					const forkC = manager.getLocalBranch("main").fork();
					const local3 = applyLocalCommit(manager, [1, 2], 3);
					const forkD = manager.getLocalBranch("main").fork();
					const [commit1, commit2, commit3] = manager.getLocalCommits("main");

					// The code above defines the following relationships between commits:
					//   (r) <- forkA
					//     └─(1) <- forkB
					//         └─(2) <- forkC
					//             └─(3) <- forkD & local

					manager.addSequencedChanges([local1], local1.sessionId, brand(1), brand(0), "main");
					manager.addSequencedChanges([local2], local2.sessionId, brand(2), brand(0), "main");
					manager.addSequencedChanges([local3], local3.sessionId, brand(3), brand(0), "main");

					// Because of fast-forwarding, we should now be in the following state:
					//   (r)─(1)─(2)─(3) <- local
					//     |   |   |   └─ <- forkD
					//     |   |   └─ <- forkC
					//     |   └─ <- forkB
					//     └─ <- forkA

					assert.deepEqual([commit1, commit2, commit3], manager.getTrunkCommits("main"));
					assert.deepEqual([], manager.getLocalCommits("main"));

					assert.equal(forkA.getHead(), commit1.parent);
					assert.equal(forkB.getHead(), commit1);
					assert.equal(forkC.getHead(), commit2);
					assert.equal(forkD.getHead(), commit3);

					// Test the disposal of the forks in an order that exercises different cases:
					// A fork with earlier and later forks
					forkB.dispose();
					// A fork with later but no earlier forks
					forkA.dispose();
					// A fork with earlier but no later forks
					forkD.dispose();
					// A fork with no earlier and no later forks
					forkC.dispose();
				});

				it("local branches with commits that branch off of the trunk head are retained ", () => {
					// This is a regression test for the following scenario:
					//   (r) <- trunk
					//    |└─(1)─(2) <- local
					//    └─(3) <- fork
					//
					// Fast-forwarding commits (1) and (2) should not advance the sequence number associated with the fork branch.
					// If it did, then (r) would be dropped when the sequence number is advanced to 2 and the fork would become disconnected from the graph.
					// This would cause it to error thereafter when trying to rebase onto or merge with the local branch.
					const { manager } = testChangeEditManagerFactory({});
					const fork = manager.getLocalBranch("main").fork();
					const forkCommit = applyBranchCommit(fork);
					const commit1 = applyLocalCommit(manager);
					manager.addSequencedChanges(
						[commit1],
						commit1.sessionId,
						brand(1),
						brand(0),
						"main",
					);
					const commit2 = applyLocalCommit(manager);
					manager.addSequencedChanges(
						[commit2],
						commit2.sessionId,
						brand(2),
						brand(1),
						"main",
					);
					manager.advanceMinimumSequenceNumber(brand(2));
					manager.getLocalBranch("main").merge(fork);
					assert.equal(manager.getLocalBranch("main").getHead().revision, forkCommit.revision);
				});
			});

			describe("Reports correct max branch length", () => {
				it("When there are no branches", () => {
					const { manager } = testChangeEditManagerFactory({
						rebaser: new NoOpChangeRebaser(),
					});
					assert.equal(manager.getLongestBranchLength(), 0);
				});
				it("When the local branch is longest", () => {
					const { manager } = testChangeEditManagerFactory({
						rebaser: new NoOpChangeRebaser(),
					});
					const sequencedLocalChange = mintRevisionTag();
					manager.getLocalBranch("main").apply(
						{
							change: TestChange.emptyChange,
							revision: sequencedLocalChange,
						},
						CommitKind.Default,
						undefined,
					);
					const revision1 = mintRevisionTag();
					manager
						.getLocalBranch("main")
						.apply(
							{ change: TestChange.emptyChange, revision: revision1 },
							CommitKind.Default,
							undefined,
						);
					const revision2 = mintRevisionTag();
					manager
						.getLocalBranch("main")
						.apply(
							{ change: TestChange.emptyChange, revision: revision2 },
							CommitKind.Default,
							undefined,
						);
					const commit1 = {
						change: TestChange.emptyChange,
						revision: mintRevisionTag(),
						sessionId: peer1,
					};
					manager.addSequencedChanges(
						[
							{
								change: TestChange.emptyChange,
								revision: mintRevisionTag(),
								customMetadata: undefined,
							},
						],
						peer1,
						brand(1),
						brand(0),
						"main",
					);
					manager.addSequencedChanges(
						[
							{
								change: TestChange.emptyChange,
								revision: sequencedLocalChange,
								customMetadata: undefined,
							},
						],
						manager.localSessionId,
						brand(2),
						brand(0),
						"main",
					);
					assert.equal(manager.getLongestBranchLength(), 2);
				});
				it("When a peer branch is longest", () => {
					const { manager } = testChangeEditManagerFactory({
						rebaser: new NoOpChangeRebaser(),
					});
					const sequencedLocalChange = mintRevisionTag();
					manager.getLocalBranch("main").apply(
						{
							change: TestChange.emptyChange,
							revision: sequencedLocalChange,
						},
						CommitKind.Default,
						undefined,
					);
					const revision1 = mintRevisionTag();
					manager
						.getLocalBranch("main")
						.apply(
							{ change: TestChange.emptyChange, revision: revision1 },
							CommitKind.Default,
							undefined,
						);
					manager.addSequencedChanges(
						[
							{
								change: TestChange.emptyChange,
								revision: sequencedLocalChange,
								customMetadata: undefined,
							},
						],
						manager.localSessionId,
						brand(1),
						brand(0),
						"main",
					);
					manager.addSequencedChanges(
						[
							{
								change: TestChange.emptyChange,
								revision: mintRevisionTag(),
								customMetadata: undefined,
							},
						],
						peer1,
						brand(2),
						brand(0),
						"main",
					);
					manager.addSequencedChanges(
						[
							{
								change: TestChange.emptyChange,
								revision: mintRevisionTag(),
								customMetadata: undefined,
							},
						],
						peer1,
						brand(3),
						brand(0),
						"main",
					);
					assert.equal(manager.getLongestBranchLength(), 2);
				});
			});
		});

		/**
		 * This test case effectively tests most of the scenarios covered by the other test cases.
		 * Despite that, it's good to keep the other tests cases for the following reasons:
		 *
		 * - They are easier to read and debug.
		 *
		 * - They help diagnose issues with the more complicated exhaustive test (e.g., if one of the above tests fails,
		 * but this one doesn't, then there might be something wrong with this test).
		 */
		describeStress("Combinatorial exhaustive", function ({ stressMode }) {
			const NUM_STEPS = stressMode === StressMode.Short ? 4 : 5;
			const NUM_PEERS = stressMode === StressMode.Short ? 2 : 3;
			if (stressMode !== StressMode.Short) {
				this.timeout(60_000);
			}

			const peers: SessionId[] = makeArray(NUM_PEERS, (i) => String(i + 1) as SessionId);
			const meta = {
				peerRefs: makeArray(NUM_PEERS, () => 0),
				seq: 0,
				inFlight: 0,
			};
			it(`for ${NUM_PEERS} peers and ${NUM_STEPS} steps`, () => {
				for (const scenario of buildScenario([], meta, peers, NUM_STEPS)) {
					// Uncomment the code below to log the titles of generated scenarios.
					// This is helpful for creating a unit test out of a generated scenario that fails.
					// const title = scenario
					// 	.map((s) => {
					// 		if (s.type === "Pull") {
					// 			return `Pull(${s.seq}) from:${s.from} ref:${s.ref}`;
					// 		} else if (s.type === "Ack") {
					// 			return `Ack(${s.seq})`;
					// 		}
					// 		return `Push(${s.seq})`;
					// 	})
					// 	.join("|");
					// console.debug(title);
					runUnitTestScenario(undefined, scenario);
				}
			});
		});
	});
	describe("Eventing Correctness", () => {
		it("the main branch should not emit a sequencing event for local commits that are not yet sequenced", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");
			const emitted: GraphCommit<TestChange>[] = [];
			main.events.on("commitSequenced", (commit) => {
				emitted.push(commit);
			});

			// Act
			applyLocalCommit(manager);

			// Verify
			assert.deepStrictEqual(emitted, []);
		});
		it("the main branch should not emit a sequencing event for sequenced commits from peers", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");
			const emitted: GraphCommit<TestChange>[] = [];
			main.events.on("commitSequenced", (commit) => {
				emitted.push(commit);
			});

			// Act
			const peerCommit1 = peerCommit();
			manager.addSequencedChanges(
				[peerCommit1],
				peerCommit1.sessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emitted, []);
		});
		it("the main branch should emit a sequencing event for commits that are sequenced without being rebased", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");
			const emitted: GraphCommit<TestChange>[] = [];
			main.events.on("commitSequenced", (commit) => {
				emitted.push(commit);
			});
			applyLocalCommit(manager);
			const localCommit = main.getHead();

			// Act
			manager.addSequencedChanges(
				[localCommit],
				manager.localSessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emitted, [localCommit]);
		});
		it("the main branch should emit a sequencing event for commits that are sequenced after being rebased", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");
			const emitted: GraphCommit<TestChange>[] = [];
			main.events.on("commitSequenced", (commit) => {
				emitted.push(commit);
			});

			applyLocalCommit(manager);
			const localCommitV1 = main.getHead();

			const peerCommit1 = peerCommit();
			manager.addSequencedChanges(
				[peerCommit1],
				peerCommit1.sessionId,
				brand(1),
				brand(0),
				"main",
			);

			const localCommitV2 = main.getHead();

			// Self-check: the local commit should have been rebased onto the peer commit
			assert.equal(localCommitV1.revision, localCommitV2.revision);
			assert.notEqual(localCommitV1, localCommitV2);

			// Act
			manager.addSequencedChanges(
				[localCommitV1],
				manager.localSessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Verify
			// The rebased version of the local commit should be emitted, not the original version
			assert.deepStrictEqual(emitted, [localCommitV2]);
		});
		it("a fork that does not have the sequenced commit should not emit a sequencing event", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");
			const fork = main.fork();
			const emittedOnFork: GraphCommit<TestChange>[] = [];
			fork.events.on("commitSequenced", (commit) => {
				emittedOnFork.push(commit);
			});

			// note: the fork is created before this commit is applied, so it will not have that commit
			applyLocalCommit(manager);

			// Act
			const mainCommit = main.getHead();
			manager.addSequencedChanges(
				[mainCommit],
				manager.localSessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emittedOnFork, []);
		});
		it("a fork that has a different version of the sequenced commit should not emit a sequencing event", () => {
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");

			// note: the fork is created after this commit is applied, so it will have that commit
			applyLocalCommit(manager);
			const localCommitV1 = main.getHead();

			const fork = main.fork();
			const emittedOnFork: GraphCommit<TestChange>[] = [];
			fork.events.on("commitSequenced", (commit) => {
				emittedOnFork.push(commit);
			});

			const peerCommit1 = peerCommit();
			manager.addSequencedChanges(
				[peerCommit1],
				peerCommit1.sessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Self-check: the fork and main branches should have different versions of the local commit
			const localCommitV2 = main.getHead();
			assert.equal(localCommitV1.revision, localCommitV2.revision);
			assert.equal(fork.getHead(), localCommitV1);

			// Act
			manager.addSequencedChanges(
				[localCommitV2],
				manager.localSessionId,
				brand(2),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emittedOnFork, []);
		});
		it("a fork that has the same version of the sequenced commit should emit a sequencing event", () => {
			const { manager } = testChangeEditManagerFactory({});
			const main = manager.getLocalBranch("main");

			// note: the fork is created after this commit is applied, so it will have commit A
			applyLocalCommit(manager);
			const localCommitA = main.getHead();

			const fork = main.fork();
			const emittedOnFork: GraphCommit<TestChange>[] = [];
			fork.events.on("commitSequenced", (commit) => {
				emittedOnFork.push(commit);
			});

			// note: the fork is created before this commit is applied, so it will not have commit B yet
			applyLocalCommit(manager);
			const localCommitB = main.getHead();

			// Act
			manager.addSequencedChanges(
				[localCommitA],
				manager.localSessionId,
				brand(1),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emittedOnFork, [localCommitA]);

			// Setup
			// Make the fork acquire commit B by rebasing it onto the main branch
			fork.rebaseOnto(main);

			// Act
			emittedOnFork.length = 0;
			manager.addSequencedChanges(
				[localCommitB],
				manager.localSessionId,
				brand(2),
				brand(0),
				"main",
			);

			// Verify
			assert.deepStrictEqual(emittedOnFork, [localCommitB]);
		});
	});

	describe("History Retention", () => {
		/**
		 * Sequences `count` commits, each building on the last.
		 * @param manager - The edit manager to sequence commits on.
		 * @param count - The number of commits to sequence.
		 * @param startSequenceNumber - the sequence number of the first commit to sequence.
		 * @param startIntention - the intention of the first commit to sequence.
		 * @param sessionId - The session ID of the peer sequencing the commits. Defaults to `peer1`.
		 */
		function sequencePeerCommits(
			manager: EditManager<ChangeFamilyEditor, TestChange>,
			count: number,
			startSequenceNumber: number,
			startIntention: number,
			sessionId: SessionId = peer1,
		): void {
			for (let i = 0; i < count; i += 1) {
				const intention = startIntention + i;
				manager.addSequencedChanges(
					[
						{
							change: TestChange.mint(
								makeArray(intention - 1, (j) => j + 1),
								[intention],
							),
							revision: mintRevisionTag(),
							customMetadata: undefined,
						},
					],
					sessionId,
					brand(startSequenceNumber + i),
					brand(startSequenceNumber + i - 1),
					"main",
				);
			}
		}

		function maxCountFromPolicy(policy: boolean | number): number {
			if (policy === false) {
				return 0;
			}
			if (policy === true) {
				return Number.POSITIVE_INFINITY;
			}
			return policy;
		}

		function setupManager({
			commitCount,
			startingPolicy,
			retainedByMsn,
			retainedByFork,
		}: {
			commitCount: number;
			startingPolicy: number | boolean;
			retainedByMsn: number;
			retainedByFork: number;
		}): TestEditManager {
			const { manager } = testChangeEditManagerFactory({
				historyRetention: startingPolicy,
			});
			if (retainedByFork > 0) {
				const forkFrom = retainedByFork - 1;
				const countInFirstBatch = commitCount - forkFrom;
				sequencePeerCommits(manager, countInFirstBatch, 1, 1);
				const fork = manager.getLocalBranch("main").fork();
				sequencePeerCommits(manager, forkFrom, countInFirstBatch + 1, countInFirstBatch + 1);
				assert(fork.getHead() === manager.getTrunkCommits("main").at(-retainedByFork));
			} else {
				sequencePeerCommits(manager, commitCount, 1, 1);
			}
			manager.advanceMinimumSequenceNumber(brand(commitCount - retainedByMsn));
			assert.equal(
				manager.getTrunkCommits("main").length,
				Math.min(
					commitCount,
					Math.max(maxCountFromPolicy(startingPolicy), retainedByMsn, retainedByFork),
				),
				"Setup must retain the history required by the initial policy, MSN, and fork",
			);
			return manager;
		}

		describe("getHistoryRetention", () => {
			it("returns false by default", () => {
				const { manager } = testChangeEditManagerFactory({});
				assert.equal(manager.getHistoryRetention(), false);
			});
		});

		describe("setHistoryRetention", () => {
			describe("Updates the policy when passed valid policy values", () => {
				for (const policy of [false, 0, 1, 3, true, Number.MAX_SAFE_INTEGER] as const) {
					it(`${policy}`, () => {
						// Setup
						const { manager } = testChangeEditManagerFactory({});
						// Act
						manager.setHistoryRetention(policy);
						// Verify
						assert.equal(manager.getHistoryRetention(), policy);
					});
				}
			});

			describe("Throws when passed invalid policy values", () => {
				for (const policy of [
					-1,
					1.5,
					Number.NaN,
					Infinity,
					-Infinity,
					Number.MAX_SAFE_INTEGER + 1,
				]) {
					it(`${policy}`, () => {
						// Setup
						const message = "historyRetention must be a boolean or a nonnegative safe integer";
						const { manager } = testChangeEditManagerFactory({ historyRetention: 3 });
						// Act & Verify
						assert.throws(
							() => manager.setHistoryRetention(policy),
							validateAssertionError(message),
						);
						// Verify that the policy remains unchanged
						assert.equal(manager.getHistoryRetention(), 3);
					});
				}
			});

			it("trims sequenced history without discarding pending local commits", () => {
				// Setup
				const { manager } = testChangeEditManagerFactory({ historyRetention: 2 });
				sequencePeerCommits(manager, 5, 1, 1);
				manager.advanceMinimumSequenceNumber(brand(5));
				applyLocalCommit(manager, [1, 2, 3, 4, 5], 6);
				applyLocalCommit(manager, [1, 2, 3, 4, 5, 6], 7);
				const expectedLocalCommits = [...manager.getLocalCommits("main")];
				const expected = [manager.getTrunkHead("main")];
				// Act
				manager.setHistoryRetention(1);
				// Verify
				assert.deepEqual(manager.getTrunkCommits("main"), expected);
				assert.deepEqual(manager.getLocalCommits("main"), expectedLocalCommits);
			});

			it("trims superfluous commits if any", () => {
				for (const startingPolicy of [true, 3, 2, 1, 0, false] as const) {
					for (const newPolicy of [true, 3, 2, 1, 0, false] as const) {
						for (const retainedByFork of [3, 2, 1, 0]) {
							for (const retainedByMsn of [3, 2, 1, 0]) {
								// Setup
								const manager = setupManager({
									commitCount: 3,
									startingPolicy,
									retainedByMsn,
									retainedByFork,
								});
								const commitsBefore = manager.getTrunkCommits("main");
								const maxHistoryAfter = Math.min(
									commitsBefore.length,
									maxCountFromPolicy(newPolicy),
								);
								const expectedCount = Math.max(retainedByMsn, retainedByFork, maxHistoryAfter);
								const trimCount = Math.max(0, commitsBefore.length - expectedCount);
								const expectedCommits = commitsBefore.slice(trimCount);
								// Act
								manager.setHistoryRetention(newPolicy);
								// Verify
								assert.deepEqual(manager.getTrunkCommits("main"), expectedCommits);
							}
						}
					}
				}
			});
		});

		it("advanceMinimumSequenceNumber trims superfluous commits if any", () => {
			for (const startingPolicy of [true, 3, 2, 1, 0, false] as const) {
				for (const retainedByFork of [3, 2, 1, 0]) {
					for (const retainedByInitialMsn of [3, 2, 1, 0]) {
						for (
							let retainedByAdvancedMsn = retainedByInitialMsn;
							retainedByAdvancedMsn >= 0;
							retainedByAdvancedMsn -= 1
						) {
							// Setup
							const manager = setupManager({
								commitCount: 3,
								startingPolicy,
								retainedByMsn: retainedByInitialMsn,
								retainedByFork,
							});
							const commitsBefore = manager.getTrunkCommits("main");
							const maxHistoryAfter = Math.min(
								commitsBefore.length,
								maxCountFromPolicy(startingPolicy),
							);
							const expectedCount = Math.max(
								retainedByAdvancedMsn,
								retainedByFork,
								maxHistoryAfter,
							);
							const trimCount = Math.max(0, commitsBefore.length - expectedCount);
							const expectedCommits = commitsBefore.slice(trimCount);
							// Act
							manager.advanceMinimumSequenceNumber(brand(3 - retainedByAdvancedMsn));
							// Verify
							assert.deepEqual(manager.getTrunkCommits("main"), expectedCommits);
						}
					}
				}
			}
		});

		it("addSequencedChanges trims superfluous commits if any by default", () => {
			for (const startingPolicy of [true, 3, 2, 1, 0, false] as const) {
				for (const initialCommitCount of [3, 2, 1, 0]) {
					for (
						let retainedByFork = initialCommitCount;
						retainedByFork >= 0;
						retainedByFork -= 1
					) {
						for (
							let retainedByMsn = initialCommitCount;
							retainedByMsn >= 0;
							retainedByMsn -= 1
						) {
							for (const addedCommitCount of [3, 2, 1]) {
								// Setup
								const manager = setupManager({
									commitCount: initialCommitCount,
									startingPolicy,
									retainedByMsn,
									retainedByFork,
								});
								const initialMsn = initialCommitCount - retainedByMsn;
								const addedCommits = makeArray(addedCommitCount, (i) => {
									const intention = initialMsn + 1 + i;
									const context = makeArray(intention - 1, (j) => j + 1);
									return {
										change: TestChange.mint(context, [intention]),
										revision: mintRevisionTag(),
										customMetadata: undefined,
									};
								});
								const commitsBefore = manager.getTrunkCommits("main");
								const allRevisions = [...commitsBefore, ...addedCommits].map(
									(commit) => commit.revision,
								);
								const maxHistoryAfter = Math.min(
									allRevisions.length,
									maxCountFromPolicy(startingPolicy),
								);
								const expectedCount = Math.max(
									retainedByMsn + addedCommitCount,
									retainedByFork === 0 ? 0 : retainedByFork + addedCommitCount,
									maxHistoryAfter,
								);
								const expectedRevisions = allRevisions.slice(-expectedCount);

								// Act
								manager.addSequencedChanges(
									addedCommits,
									peer2,
									brand(initialCommitCount + 1),
									brand(initialMsn),
									"main",
								);
								// Verify
								const actualRevisions = manager
									.getTrunkCommits("main")
									.map((commit) => commit.revision);
								assert.deepEqual(actualRevisions, expectedRevisions);
							}
						}
					}
				}
			}
		});

		it("branch.apply does not count or discard unsequenced local commits", () => {
			// Setup
			const { manager } = testChangeEditManagerFactory({ historyRetention: 2 });
			sequencePeerCommits(manager, 5, 1, 1);
			manager.advanceMinimumSequenceNumber(brand(5));
			const expected = manager.getTrunkCommits("main");
			assert.equal(expected.length, 2);

			// Act
			applyLocalCommit(manager, [1, 2, 3, 4, 5], 6);
			// Verify
			assert.deepEqual(manager.getTrunkCommits("main"), expected);
			assert.deepEqual(manager.getLocalCommits("main"), [
				manager.getLocalBranch("main").getHead(),
			]);
		});

		it("summary creation only keep commits required by MSN and the history retention policy", () => {
			for (const startingPolicy of [true, 3, 2, 1, 0, false] as const) {
				for (const retainedByFork of [3, 2, 1, 0]) {
					for (const retainedByMsn of [3, 2, 1, 0]) {
						// Setup
						const manager = setupManager({
							commitCount: 3,
							startingPolicy,
							retainedByMsn,
							retainedByFork,
						});
						const maxHistory = Math.min(3, maxCountFromPolicy(startingPolicy));
						const expectedCount = Math.max(retainedByMsn, maxHistory);
						const allRevisions = manager
							.getTrunkCommits("main")
							.map((commit) => commit.revision);
						// TODO: investigate why the trunk length is at least 1 even when the policy is 0
						const expectedRevisions = allRevisions.slice(-Math.max(1, expectedCount));
						// Act
						const summary = manager.getSummaryData();
						// Verify
						const actualRevisions = summary.main.trunk.map((commit) => commit.revision);
						assert.deepEqual(actualRevisions, expectedRevisions);
					}
				}
			}
		});

		describe("compactHistory", () => {
			// Example notation: A <-- B <-- C <-- HEAD; arrows point toward older commits.
			// HEAD marks the newest commit, not an additional commit. The trunk base is omitted.
			// A+B denotes one combined commit containing A's and B's changes, keeping B's revision.
			// The survivor keeps its object and sequence ID; the trunk base is never composed away.
			// Custom metadata is undefined unless the example explicitly supplies a metadata tree.

			function setupRetainedHistory(count: number, msn: number): TestEditManager {
				const { manager } = testChangeEditManagerFactory({ historyRetention: true });
				sequencePeerCommits(manager, count, 1, 1);
				manager.advanceMinimumSequenceNumber(brand(msn));
				assert.equal(manager.getTrunkCommits("main").length, count);
				return manager;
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

			describe("Pair shape", () => {
				it("skips invalid pairs and rechecks chained pairs after earlier pairs", () => {
					const manager = setupRetainedHistory(5, 5);
					const [a, b, c, d, e] = manager.getTrunkCommits("main");
					const foreign = setupRetainedHistory(2, 2).getTrunkCommits("main");

					assert.equal(
						manager.compactHistory([
							[foreign[0], foreign[1]],
							[a, c],
							[b, a],
							[a, b],
							[a, c],
							[b, c],
							[d, e],
						]),
						3,
					);
					assert.deepEqual(manager.getTrunkCommits("main"), [c, e]);
					assert.deepEqual(getTrunkIntentions(manager), [
						[1, 2, 3],
						[4, 5],
					]);
					assert.equal(manager.compactHistory([]), 0);
					assert.equal(manager.compactHistory([[a, b]]), 0);
				});

				it("skips collaboration-protected pairs and continues with eligible older pairs", () => {
					const manager = setupRetainedHistory(4, 2);
					const [a, b, c, d] = manager.getTrunkCommits("main");
					assert.equal(
						manager.compactHistory([
							[c, d],
							[a, b],
						]),
						1,
					);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4]]);
				});

				it("rebases internal peers before compacting chained pairs", () => {
					const { manager } = testChangeEditManagerFactory({ historyRetention: true });
					sequencePeerCommits(manager, 1, 1, 1, peer2);
					sequencePeerCommits(manager, 3, 2, 2, peer1);
					manager.advanceMinimumSequenceNumber(brand(4));
					const [a, b, c] = manager.getTrunkCommits("main");
					assert.equal(
						manager.compactHistory([
							[a, b],
							[b, c],
						]),
						2,
					);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3], [4]]);
					const survivor = manager.getSummaryData().main.trunk[0];
					assert.equal(survivor.revision, c.revision);
					assert.equal(survivor.sequenceNumber, 3);

					sequencePeerCommits(manager, 1, 5, 5, peer2);
					sequencePeerCommits(manager, 1, 6, 6, peer1);
					checkChangeList(manager, [1, 2, 3, 4, 5, 6]);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3], [4], [5], [6]]);
				});

				it("preserves a saved shared branch base while compacting older history", () => {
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
					assert.equal(
						manager.compactHistory([
							[c, d],
							[b, c],
							[a, b],
						]),
						1,
					);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4]]);
					assert.equal(manager.getSummaryData().branches?.get(branchId)?.base, c.revision);
				});

				it("absorbs the next commit into an already-combined pair", () => {
					// Before: A <-- B <-- C <-- HEAD.
					// First merge: A+B <-- C <-- HEAD; A's separate commit leaves the trunk and indexes.
					// Second merge: A+B+C <-- HEAD; B's separate commit leaves the trunk and indexes.
					// The second call combines A+B with C.
					// The combined commit keeps C's object, revision, and sequence ID, with the original trunk base as parent.
					// All custom metadata stays undefined.

					// Setup
					const manager = setupRetainedHistory(3, 3);
					const commits = manager.getTrunkCommits("main");
					const [a, b, survivor] = commits;
					assert(a !== undefined && b !== undefined && survivor !== undefined);
					const revision = survivor.revision;
					const base = commits[0]?.parent;

					// Act
					manager.compactHistory([[a, b]]);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3]]);
					manager.compactHistory([[b, survivor]]);

					// Verify
					assert.deepEqual(manager.getTrunkCommits("main"), [survivor]);
					assert.equal(manager.getTrunkHead("main"), survivor);
					assert.equal(survivor.revision, revision);
					assert.equal(survivor.parent, base);
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2, 3]]);
					checkChangeList(manager, [1, 2, 3]);
				});

				it("combines a middle pair without changing its neighboring edits", () => {
					// Before: A <-- B <-- C <-- D <-- HEAD.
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

				it("combines acknowledged local commits without creating pending edits", () => {
					// Before: A <-- B <-- C <-- HEAD; trunk and local heads both point to C.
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
					// Before: A <-- B <-- C <-- HEAD.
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

			describe("Pair eligibility", () => {
				it("compacts a pair ending at the minimum sequence number", () => {
					// Before: A <-- B <-- C <-- D <-- HEAD.
					// Sequence numbers are 1, 2, 3, 4; minimum sequence number 2 makes only A/B eligible.
					// After:  A+B <-- C <-- D <-- HEAD.
					// A+B keeps B's revision and sequence number 2, with the original trunk base as parent.
					// C/D keep their original objects and changes. All custom metadata stays undefined.

					// Setup
					const manager = setupRetainedHistory(4, 2);
					const [a, b, c, d] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);
					const protectedCommits = manager.getTrunkCommits("main").slice(2);
					const protectedChanges = protectedCommits.map((commit) => commit.change);

					// Act
					manager.compactHistory([[a, b]]);

					// Verify
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2], [3], [4]]);
					assert.deepEqual(manager.getTrunkCommits("main").slice(1), protectedCommits);
					assert.deepEqual(manager.getTrunkChanges("main").slice(1), protectedChanges);
				});

				it("compacts a pair after the minimum sequence number advances", () => {
					// Example: A(1) <-- B(2) <-- C(3) <-- D(4) <-- HEAD.
					// Advance MSN from 2 to 4, making C/D eligible.

					// Setup
					const manager = setupRetainedHistory(4, 2);
					const [, b, c, d] = manager.getTrunkCommits("main");
					assert(b !== undefined && c !== undefined && d !== undefined);
					manager.advanceMinimumSequenceNumber(brand(4));

					// Act
					manager.compactHistory([[c, d]]);

					// Verify: A <-- B <-- C+D <-- HEAD.
					assert.equal(d.parent, b);
					assert.deepEqual(getTrunkIntentions(manager), [[1], [2], [3, 4]]);
				});

				it("compacts a pair before a fork base", () => {
					// Before: A <-- B <-- C <-- D <-- E <-- HEAD; the fork points to C.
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
					// Before: A <-- B <-- HEAD; main and fork heads both point to B.
					// The caller releases the fork before selecting A/B for compaction.
					// After disposing the fork and compacting: A+B <-- HEAD.
					// A+B keeps B's revision, the original trunk base as parent, and undefined custom metadata.

					// Setup
					const manager = setupRetainedHistory(2, 2);
					const fork = manager.getLocalBranch("main").fork();
					const [a, b] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined);
					assert.equal(manager.compactHistory([[a, b]]), 0);
					assert.deepEqual(getTrunkIntentions(manager), [[1], [2]]);

					// Act
					fork.dispose();
					assert.equal(manager.compactHistory([[a, b]]), 1);

					// Verify
					assert.deepEqual(getTrunkIntentions(manager), [[1, 2]]);
				});

				it("rejects the trunk base", () => {
					// Example: base <-- A <-- B <-- HEAD. The base is not a retained editable commit.

					// Setup
					const manager = setupRetainedHistory(2, 2);
					const [a, b] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined && a.parent !== undefined);
					const base = a.parent;

					// Act / Verify
					assert.equal(manager.compactHistory([[base, a]]), 0);
					assert.deepEqual(manager.getTrunkCommits("main"), [a, b]);
					assert.equal(a.parent, base);
				});
			});

			/**
			 * Verifies that a returning peer does not replay an absorbed edit.
			 * @see {@link https://github.com/microsoft/FluidFramework/pull/28820#discussion_r4684990217}
			 */
			it("does not replay an absorbed edit when its author returns", () => {
				// Peer 2 authors A, then peer 1 authors B/C/D.
				// Before: A <-- B <-- C <-- D <-- HEAD.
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

			describe("Known failures after compaction", () => {
				/**
				 * Verifies that an already-read branch count reflects compaction.
				 * @remarks
				 * Previously the single-pair path returned the stale count 4 instead of 1.
				 * The unified path updates trimming counts; keep this historical regression skipped
				 * until runtime validation confirms that the cached count now updates correctly.
				 */
				it.skip("invalidates the cached branch count after combining commits", () => {
					// Before: A <-- B <-- C <-- D <-- HEAD; cached count = 4.
					// After:  A+B+C+D <-- HEAD; the combined commit keeps D's revision.
					// Required: invalidate the branch count cache so the next read returns 1, not 4.
					// Custom metadata stays undefined; it is the history cache that is stale.

					// Setup
					const manager = setupRetainedHistory(4, 4);
					const main = manager.getLocalBranch("main");
					assert.equal(main.getCommitCount(), 4);
					const [a, b, c, d] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);

					// Act
					manager.compactHistory([[a, b]]);
					manager.compactHistory([[b, c]]);
					manager.compactHistory([[c, d]]);

					// Verify
					assert.equal(main.getCommitCount(), 1);
				});

				/**
				 * Verifies that rollback uses the inverse of the entire composed change.
				 * @remarks
				 * Skipped: replacing D's change leaves its previously computed inverse cached.
				 * Rollback returns only [-4], not [-4, -3, -2, -1].
				 * Re-enable when replacing a commit's change invalidates its cached inverse.
				 */
				it.skip("invalidates the cached inverse to roll back every combined edit", () => {
					// Before: A <-- B <-- C <-- D <-- HEAD.
					// A divergent fork from A adds X; a temporary fork rebases onto X.
					// That rebase caches an inverse for D alone; both forks are disposed before compaction.
					// After: A+B+C+D <-- HEAD, keeping D's revision with undefined metadata.
					// Required: discard D's cached inverse; rollback to before A must undo D, C, B, and A.

					// Setup
					const { manager, family } = testChangeEditManagerFactory({
						historyRetention: true,
					});
					sequencePeerCommits(manager, 4, 1, 1);
					manager.advanceMinimumSequenceNumber(brand(4));
					const first = manager.getTrunkCommits("main")[0];
					const base = first?.parent ?? assert.fail("Expected a trunk base");
					const main = manager.getLocalBranch("main");
					const divergent = main.fork(first);
					applyBranchCommit(divergent, [1], 99);
					const temporary = main.fork();
					temporary.rebaseOnto(divergent);
					temporary.dispose();
					divergent.dispose();
					const [a, b, c, d] = manager.getTrunkCommits("main");
					assert(a !== undefined && b !== undefined && c !== undefined && d !== undefined);

					// Act
					manager.compactHistory([[a, b]]);
					manager.compactHistory([[b, c]]);
					manager.compactHistory([[c, d]]);
					const rollback = diffHistories(
						family.rebaser,
						manager.getTrunkHead("main"),
						base,
						mintRevisionTag,
					);

					// Verify
					assert(TestChange.isNonEmptyChange(rollback));
					assert.deepEqual(rollback.intentions, [-4, -3, -2, -1]);
				});
			});

			describe("Pair metadata", () => {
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
					// Before: A <-- B <-- HEAD.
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
						// Before: A <-- B <-- HEAD.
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

		it("summary load only keep commits required by MSN and the history retention policy", () => {
			for (const summarizerPolicy of [true, 3, 2, 1, 0, false] as const) {
				for (const retainedByMsn of [3, 2, 1, 0]) {
					// Setup
					const manager = setupManager({
						commitCount: 3,
						startingPolicy: summarizerPolicy,
						retainedByMsn,
						retainedByFork: 0,
					});
					const summary = manager.getSummaryData();
					const summarizedRevisions = summary.main.trunk.map((commit) => commit.revision);
					for (const loaderPolicy of [true, 3, 2, 1, 0, false] as const) {
						const maxHistory = Math.min(
							summarizedRevisions.length,
							maxCountFromPolicy(loaderPolicy),
						);
						// Summaries do not currently include a minimum sequence number, so the loader must conservatively retain all revisions from the summary.
						// This prevents the trimming of superfluous commits when the summarizer's history retention policy is more generous than the loader's policy.
						// If this changes, update the next line to adjust this test's expectations.
						const retainedByLoaderMsn = summarizedRevisions.length;
						const expectedCount = Math.max(retainedByLoaderMsn, maxHistory);
						const expectedRevisions = summarizedRevisions.slice(-expectedCount);
						const { manager: loader } = testChangeEditManagerFactory({
							historyRetention: loaderPolicy,
						});
						// Act
						loader.loadSummaryData(summary);
						// Verify
						const actualRevisions = loader
							.getTrunkCommits("main")
							.map((commit) => commit.revision);
						assert.deepEqual(actualRevisions, expectedRevisions);
					}
				}
			}
		});
	});
}

function applyLocalCommit(
	manager: EditManager<ChangeFamilyEditor, TestChange>,
	inputContext: readonly number[] = [],
	intention: number | number[] = [],
): SequencedTestCommit {
	return applyBranchCommit(manager.getLocalBranch("main"), inputContext, intention);
}

function applyBranchCommit(
	branch: SharedTreeBranch<ChangeFamilyEditor, TestChange, TestChangeFamily>,
	inputContext: readonly number[] = [],
	intention: number | number[] = [],
): SequencedTestCommit {
	const revision = mintRevisionTag();
	branch.apply(
		{
			change: TestChange.mint(inputContext, intention),
			revision,
		},
		CommitKind.Default,
		undefined,
	);
	const commit = branch.getHead();
	return {
		change: commit.change,
		revision: commit.revision,
		sessionId: localSessionId,
		customMetadata: commit.customMetadata,
	};
}

function peerCommit(
	peer: typeof peer1 | typeof peer2 = peer1,
	inputContext: readonly number[] = [],
	intention: number | number[] = [],
): SequencedTestCommit {
	return {
		change: TestChange.mint(inputContext, intention),
		revision: mintRevisionTag(),
		sessionId: peer,
		customMetadata: undefined,
	};
}

function trackTrimmed(
	branch: SharedTreeBranch<ChangeFamilyEditor, TestChange, TestChangeFamily>,
): ReadonlySet<RevisionTag> {
	const trimmedCommits = new Set<RevisionTag>();
	branch.events.on("ancestryTrimmed", (trimmedRevisions) => {
		for (const revision of trimmedRevisions) {
			trimmedCommits.add(revision);
		}
	});
	return trimmedCommits;
}
