/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { SessionId } from "@fluidframework/id-compressor";

import {
	type ChangeFamily,
	type ChangeFamilyEditor,
	type ChangeRebaser,
	CommitKind,
	type DeltaRoot,
	type GraphCommit,
	type RevisionTag,
	emptyDelta,
} from "../../../core/index.js";
import {
	EditManager,
	type Commit,
	type SharedTreeBranch,
} from "../../../shared-tree-core/index.js";
import { type RecursiveReadonly, brand, makeArray } from "../../../util/index.js";
import {
	TestChange,
	asDelta,
	testChangeFamilyFactory,
	type TestChangeFamily,
} from "../../testChange.js";
import { mintRevisionTag, testIdCompressor } from "../../utils.js";
export type TestEditManager = EditManager<ChangeFamilyEditor, TestChange>;

export function testChangeEditManagerFactory(options: {
	rebaser?: ChangeRebaser<TestChange>;
	sessionId?: SessionId;
	autoDiscardRevertibles?: boolean;
	historyRetention?: boolean | number;
}): {
	manager: TestEditManager;
	family: ChangeFamily<ChangeFamilyEditor, TestChange>;
} {
	const family = testChangeFamilyFactory(options.rebaser);
	const manager = editManagerFactory(family, {
		sessionId: options.sessionId,
		historyRetention: options.historyRetention,
	});

	return { manager, family };
}

export function editManagerFactory<TChange = TestChange>(
	family: ChangeFamily<ChangeFamilyEditor, TChange>,
	options: {
		sessionId?: SessionId;
		historyRetention?: boolean | number;
	} = {},
): EditManager<ChangeFamilyEditor, TChange> {
	const genId = () => testIdCompressor.generateCompressedId();
	const manager = new EditManager<ChangeFamilyEditor, TChange>(
		family,
		options.sessionId ?? ("0" as SessionId),
		genId,
	);
	if (options.historyRetention !== undefined) {
		manager.setHistoryRetention(options.historyRetention);
	}

	return manager;
}

/**
 * Simulates the following inputs to the EditManager:
 * - Apply local edit L1 with a ref seq# pointing to edit 0
 * ...(not incrementing the ref seq# for each L)
 * - Apply local edit Lc with a ref seq# pointing to edit 0
 * -- we start measuring from here
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc)
 *   └───────────────(L1)─...─(Lc)
 * ```
 *
 * @param localEditCount - The number of local edits to generate
 * @param trunkEditCount - The number of trunk edits to generate
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 */
export function rebaseLocalEditsOverTrunkEdits<TChange>(
	localEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
): void;
/**
 * Simulates the following inputs to the EditManager:
 * - Apply local edit L1 with a ref seq# pointing to edit 0
 * ...(not incrementing the ref seq# for each L)
 * - Apply local edit Lc with a ref seq# pointing to edit 0
 * -- inputs below this point are deferred until the returned thunk is invoked --
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc)
 *   └───────────────(L1)─...─(Lc)
 * ```
 *
 * @param localEditCount - The number of local edits to generate
 * @param trunkEditCount - The number of trunk edits to generate
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 * @param defer - Used to invoke this specific overload.
 * @param bunchCommits - If true, all trunk edits are bunched and sent to the EditManager together.
 * @returns A thunk that will apply the local edits when invoked.
 */
export function rebaseLocalEditsOverTrunkEdits<TChange>(
	localEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: true,
	bunchCommits?: boolean,
): () => void;
export function rebaseLocalEditsOverTrunkEdits<TChange>(
	localEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: boolean = false,
	bunchCommits: boolean = false,
): void | (() => void) {
	subscribeToLocalBranch(manager);
	for (let iChange = 0; iChange < localEditCount; iChange++) {
		const revision = mintRevisionTag();
		manager
			.getLocalBranch("main")
			.apply({ change: mintChange(undefined), revision }, CommitKind.Default, undefined);
	}
	const trunkSessionId = "trunk" as SessionId;
	const trunkEdits = makeArray(trunkEditCount, () => {
		const revision = mintRevisionTag();
		return {
			change: mintChange(revision),
			revision,
			sessionId: trunkSessionId,
			customMetadata: undefined,
		};
	});
	const run = () => {
		// If bunchCommits is true, send all trunk edit commits to the EditManager together.
		if (bunchCommits) {
			manager.addSequencedChanges(trunkEdits, trunkSessionId, brand(1), brand(0), "main");
		} else {
			for (let iChange = 0; iChange < trunkEditCount; iChange++) {
				const commit = trunkEdits[iChange];
				manager.addSequencedChanges(
					[commit],
					commit.sessionId,
					brand(iChange + 1),
					brand(iChange),
					"main",
				);
			}
		}
	};
	return defer ? run : run();
}

/**
 * Simulates the following inputs to the EditManager:
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 * - Sequence peer edit P1 with a ref seq# pointing to edit 0
 * ...(not incrementing the ref seq# for each P)
 * - Sequence peer edit Pc with a ref seq# pointing to edit 0
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc)
 *   └───────────────(P1)─...─(Pc)
 * ```
 *
 * @param peerEditCount - The number of peer edits to generate
 * @param trunkEditCount - The number of trunk edits to generate
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 */
export function rebasePeerEditsOverTrunkEdits<TChange>(
	peerEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: () => TChange,
): void;
/**
 * Simulates the following inputs to the EditManager:
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 * -- inputs below this point are deferred until the returned thunk is invoked --
 * - Sequence peer edit P1 with a ref seq# pointing to edit 0
 * ...(not incrementing the ref seq# for each P)
 * - Sequence peer edit Pc with a ref seq# pointing to edit 0
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc)
 *   └───────────────(P1)─...─(Pc)
 * ```
 *
 * @param peerEditCount - The number of peer edits to generate
 * @param trunkEditCount - The number of trunk edits to generate
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 * @param defer - Used to invoke this specific overload.
 * @param bunchCommits - If true, all peer edits are bunched and sent to the EditManager together.
 * @returns A thunk that will apply the peer edits when invoked.
 */
export function rebasePeerEditsOverTrunkEdits<TChange>(
	peerEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: true,
	bunchCommits?: boolean,
): () => void;
export function rebasePeerEditsOverTrunkEdits<TChange>(
	peerEditCount: number,
	trunkEditCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: boolean = false,
	bunchCommits: boolean = false,
): void | (() => void) {
	subscribeToLocalBranch(manager);
	for (let iChange = 0; iChange < trunkEditCount; iChange++) {
		const revision = mintRevisionTag();
		manager.addSequencedChanges(
			[
				{
					change: mintChange(revision),
					revision,
					customMetadata: undefined,
				},
			],
			"trunk" as SessionId,
			brand(iChange + 1),
			brand(iChange),
			"main",
		);
	}
	const peerSessionId = "peer" as SessionId;
	const peerEdits = makeArray(peerEditCount, () => {
		const revision = mintRevisionTag();
		return {
			change: mintChange(revision),
			revision,
			sessionId: peerSessionId,
			customMetadata: undefined,
		};
	});
	const run = () => {
		// If bunchCommits is true, send all peer edit commits to the EditManager together.
		if (bunchCommits) {
			manager.addSequencedChanges(
				peerEdits,
				peerSessionId,
				brand(trunkEditCount + 1),
				brand(0),
				"main",
			);
		} else {
			for (let iChange = 0; iChange < peerEditCount; iChange++) {
				const commit = peerEdits[iChange];
				manager.addSequencedChanges(
					[commit],
					commit.sessionId,
					brand(iChange + trunkEditCount + 1),
					brand(0),
					"main",
				);
			}
		}
	};
	return defer ? run : run();
}

/**
 * Simulates the following inputs to the EditManager:
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 * - Sequence peer edit P1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each P)
 * - Sequence peer edit Pc with a ref seq# pointing to edit Tc-1
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc─1)─(Tc)
 *   |    |          └──────(P1)─(P2)─...─(Pc)
 *   |    └─────────────────(P1)─(P2)
 *   └──────────────────────(P1)
 * ```
 *
 * @param editCount - The number of peer and trunk edits to generate.
 * The total number of edits generated will be twice that.
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 */
export function rebaseAdvancingPeerEditsOverTrunkEdits<TChange>(
	editCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: () => TChange,
): void;
/**
 * Simulates the following inputs to the EditManager:
 * - Sequence trunk edit T1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each T)
 * - Sequence trunk edit Tc with a ref seq# pointing to edit Tc-1
 * -- inputs below this point are deferred until the returned thunk is invoked --
 * - Sequence peer edit P1 with a ref seq# pointing to edit 0
 * ...(incrementing the ref seq# for each P)
 * - Sequence peer edit Pc with a ref seq# pointing to edit Tc-1
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)─(T1)─...─(Tc─1)─(Tc)
 *   |    |          └──────(P1)─(P2)─...─(Pc)
 *   |    └─────────────────(P1)─(P2)
 *   └──────────────────────(P1)
 * ```
 *
 * @param editCount - The number of peer and trunk edits to generate.
 * The total number of edits generated will be twice that.
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 * @param defer - Used to invoke this specific overload.
 * @returns A thunk that will apply the peer edits when invoked.
 */
export function rebaseAdvancingPeerEditsOverTrunkEdits<TChange>(
	editCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: true,
): () => void;
export function rebaseAdvancingPeerEditsOverTrunkEdits<TChange>(
	editCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: boolean = false,
): void | (() => void) {
	subscribeToLocalBranch(manager);
	for (let iChange = 0; iChange < editCount; iChange++) {
		const revision = mintRevisionTag();
		manager.addSequencedChanges(
			[
				{
					change: mintChange(revision),
					revision,
					customMetadata: undefined,
				},
			],
			"trunk" as SessionId,
			brand(iChange + 1),
			brand(iChange),
			"main",
		);
	}
	const peerEdits = makeArray(editCount, () => {
		const revision = mintRevisionTag();
		return {
			change: mintChange(revision),
			revision,
			sessionId: "peer" as SessionId,
			customMetadata: undefined,
		};
	});
	const run = () => {
		for (let iChange = 0; iChange < editCount; iChange++) {
			const commit = peerEdits[iChange];
			manager.addSequencedChanges(
				[commit],
				commit.sessionId,
				brand(iChange + editCount + 1),
				brand(iChange),
				"main",
			);
		}
	};
	return defer ? run : run();
}

/**
 * Simulates the following inputs to the EditManager:
 * Each peer edit is sequenced in a round-robin fashion starting with the first edit from peer 1 then
 * the first edit from peer 2, etc. Then the second edit from each peer (in the same peer order) etc.
 * All edit have a reference sequence number of 0.
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)
 *   ├─(P1E1)───────────────(P1E2)──────...──────(P1Ek)
 *   ├────────(P2E1)───────────────(P2E2)──────...──────(P2Ek)
 *   ├...
 *   └───────────────(PnE1)───────────────(PnE2)──────...──────(PnEk)
 * ```
 *
 * @param peerCount - The number of peer to generate edits for.
 * @param editCount - The number of edits to generate per peer.
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 */
export function rebaseConcurrentPeerEdits<TChange>(
	peerCount: number,
	editsPerPeerCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: true,
): () => void;
/**
 * Simulates the following inputs to the EditManager:
 * Each peer edit is sequenced in a round-robin fashion starting with the first edit from peer 1 then
 * the first edit from peer 2, etc. Then the second edit from each peer (in the same peer order) etc.
 * All edit have a reference sequence number of 0.
 *
 * This defines the following relationships between edits:
 * ```text
 * (0)
 *   ├─(P1E1)───────────────(P1E2)──────...──────(P1Ek)
 *   ├────────(P2E1)───────────────(P2E2)──────...──────(P2Ek)
 *   ├...
 *   └───────────────(PnE1)───────────────(PnE2)──────...──────(PnEk)
 * ```
 *
 * @param peerCount - The number of peer to generate edits for.
 * @param editCount - The number of edits to generate per peer.
 * @param manager - The edit manager to apply the edits to
 * @param mintChange - A function used to generate new changes
 * @param defer - Used to invoke this specific overload.
 * @returns A thunk that will apply the peer edits when invoked.
 */
export function rebaseConcurrentPeerEdits<TChange>(
	peerCount: number,
	editsPerPeerCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
): void;
export function rebaseConcurrentPeerEdits<TChange>(
	peerCount: number,
	editsPerPeerCount: number,
	manager: EditManager<ChangeFamilyEditor, TChange>,
	mintChange: (revision: RevisionTag | undefined) => TChange,
	defer: boolean = false,
): void | (() => void) {
	subscribeToLocalBranch(manager);
	const peerEdits: (GraphCommit<TChange> & { readonly sessionId: SessionId })[] = [];
	for (let iChange = 0; iChange < editsPerPeerCount; iChange++) {
		for (let iPeer = 0; iPeer < peerCount; iPeer++) {
			const revision = mintRevisionTag();
			peerEdits.push({
				change: mintChange(revision),
				revision,
				sessionId: `p${iPeer}` as SessionId,
				customMetadata: undefined,
			});
		}
	}
	const run = () => {
		for (let iChange = 0; iChange < peerEdits.length; iChange++) {
			const commit = peerEdits[iChange];
			manager.addSequencedChanges(
				[commit],
				commit.sessionId,
				brand(iChange + 1),
				brand(0),
				"main",
			);
		}
	};
	return defer ? run : run();
}

export function checkChangeList(manager: TestEditManager, intentions: number[]): void {
	TestChange.checkChangeList(getAllChanges(manager), intentions);
}

export function getAllChanges(manager: TestEditManager): RecursiveReadonly<TestChange>[] {
	return [
		...manager.getTrunkChanges("main"),
		...manager.getLocalCommits("main").map((c) => c.change),
	];
}

/** Adds a sequenced change to an `EditManager` and returns the delta that was caused by the change */
export function addSequencedChanges(
	editManager: TestEditManager,
	...args: Parameters<(typeof editManager)["addSequencedChanges"]>
): DeltaRoot {
	let delta: DeltaRoot = emptyDelta;
	const offChange = editManager
		.getLocalBranch("main")
		.events.on("afterChange", ({ change }) => {
			if (change !== undefined) {
				delta = asDelta(change.change.intentions);
			}
		});
	editManager.addSequencedChanges(...args);
	offChange();
	return delta;
}

/** Subscribe to the local branch to emulate the behavior of SharedTree */
function subscribeToLocalBranch<TChange>(
	manager: EditManager<ChangeFamilyEditor, TChange>,
): void {
	manager.getLocalBranch("main").events.on("afterChange", (branchChange) => {
		// Reading the change property causes lazy computation to occur, and is important to accurately emulate SharedTree behavior
		const _change = branchChange.change;
	});
}

/**
 * A {@link Commit} that is also usable as a {@link GraphCommit}.
 * @remarks
 * {@link Commit} declares `customMetadata` optionally, but these commits are handed to
 * `addSequencedChanges`, which requires the `GraphCommit` shape where the property is always present.
 */
export type SequencedTestCommit = GraphCommit<TestChange> & { readonly sessionId: SessionId };

/**
 * Sequences `count` commits, each building on the last.
 * @param manager - The edit manager to sequence commits on.
 * @param count - The number of commits to sequence.
 * @param startSequenceNumber - the sequence number of the first commit to sequence.
 * @param startIntention - the intention of the first commit to sequence.
 * @param sessionId - The session ID of the peer sequencing the commits. Defaults to `"1"`.
 */
export function sequencePeerCommits(
	manager: EditManager<ChangeFamilyEditor, TestChange>,
	count: number,
	startSequenceNumber: number,
	startIntention: number,
	sessionId: SessionId = "1" as SessionId,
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

export function applyLocalCommit(
	manager: EditManager<ChangeFamilyEditor, TestChange>,
	inputContext: readonly number[] = [],
	intention: number | number[] = [],
): SequencedTestCommit {
	return applyBranchCommit(manager.getLocalBranch("main"), inputContext, intention);
}

export function applyBranchCommit(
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
		sessionId: "0" as SessionId,
		customMetadata: commit.customMetadata,
	};
}

export function peerCommit(
	peer: SessionId = "1" as SessionId,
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
