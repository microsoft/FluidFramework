/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	type ChangeRebaser,
	type ChangeFamily,
	type RevisionTag,
	type RevisionInfo,
	type TaggedChange,
	type ChangeFamilyEditor,
	type ChangeDecodingContext,
	type ChangeEncodingContext,
	type GraphCommit,
	invalidateRollbackCache,
	rebaseBranch,
	rollbackFromCommit,
} from "../../core/index.js";
import { mintRevisionTag } from "../utils.js";
import type { ICodecFamily } from "../../codec/index.js";

/** Given a number in the range [0, 15], turn it into a deterministic and human-rememberable v4 UUID */
function makeRevisionTag(tag: number): RevisionTag {
	if (tag > 15) {
		assert.fail("Tags bigger than 15 are not supported");
	}

	return tag as RevisionTag;
}

const dummyChange = {};
type DummyCommit = GraphCommit<typeof dummyChange>;

/** A change rebaser which does nothing at all and always returns the same object */
export class DummyChangeRebaser implements ChangeRebaser<typeof dummyChange> {
	public compose(): typeof dummyChange {
		return {};
	}

	public invert(): typeof dummyChange {
		return {};
	}

	public rebase(): typeof dummyChange {
		return {};
	}

	public getRevisions(): Set<RevisionTag | undefined> {
		return new Set();
	}

	public getRevisionInfos(change: TaggedChange<typeof dummyChange>): readonly RevisionInfo[] {
		return change.revision === undefined
			? []
			: [{ revision: change.revision, rollbackOf: change.rollbackOf }];
	}

	public changeRevision(): typeof dummyChange {
		return {};
	}

	public ensureCompatibility(): typeof dummyChange {
		return {};
	}
}

class DummyChangeFamily implements ChangeFamily<ChangeFamilyEditor, typeof dummyChange> {
	public buildEditor(): ChangeFamilyEditor {
		throw new Error("Method not implemented.");
	}
	public get codecs(): ICodecFamily<{}, ChangeEncodingContext, ChangeDecodingContext> {
		throw new Error("Method not implemented.");
	}
	public validator: (change: {}) => true | string = () => true;
	public hasSchemaChange(change: {}): boolean {
		return false;
	}
	public buildProcessor(processFn: never): (change: {}) => {} {
		throw new Error("Method not implemented.");
	}
	public readonly rebaser = new DummyChangeRebaser();
}

describe("rebaser", () => {
	describe("rollback cache", () => {
		it("clears a cached rollback before the next use", () => {
			// Example: invalidating a commit's cached inverse forces a new inverse, which is then reused.
			// Setup
			const rebaser = new DummyChangeRebaser();
			const commit: DummyCommit = {
				revision: mintRevisionTag(),
				change: dummyChange,
				customMetadata: undefined,
			};
			const first = rollbackFromCommit(rebaser, commit, mintRevisionTag, true);
			assert.equal(rollbackFromCommit(rebaser, commit, mintRevisionTag), first);

			// Act
			invalidateRollbackCache(commit);
			const replacement = rollbackFromCommit(rebaser, commit, mintRevisionTag, true);

			// Verify
			assert.notEqual(replacement, first);
			assert.equal(rollbackFromCommit(rebaser, commit, mintRevisionTag), replacement);
		});
	});

	/**
	 * This suite of tests ensures that the `Rebaser` class properly structures its output branches.
	 * It does not test the rebasing of the changes within the branches, only that the edges in the
	 * commit graph are accurate.
	 */
	describe("correctly parents", () => {
		/**
		 * This is a utility class for the tests below which makes it easy to create branches
		 * and keep track of the generated commits, as well as assert the parentage of a given
		 * commit.
		 */
		class BranchTester {
			[tag: number]: DummyCommit | undefined;

			public readonly main: DummyCommit;
			public readonly branch: DummyCommit;

			public constructor(
				main: [number, ...number[]],
				branch: [baseInMain: number, ...branch: number[]],
			) {
				let cur: DummyCommit | undefined;
				for (const revision of main) {
					cur = {
						revision: makeRevisionTag(revision),
						change: {},
						parent: cur,
						customMetadata: undefined,
					};
					this[revision] = cur;
				}
				this.main = cur ?? assert.fail("Expected main to have at least one commit");
				const [baseInMain] = branch;
				cur = this[baseInMain] ?? assert.fail("branch base must be in main");
				for (const revision of branch.slice(1)) {
					cur = {
						revision: makeRevisionTag(revision),
						change: {},
						parent: cur,
						customMetadata: undefined,
					};
				}

				this.branch = cur ?? assert.fail("Expected branch to have at least one commit");
			}

			public assertParentage(head: DummyCommit, ...revisions: number[]): void {
				const branch: RevisionTag[] = [];
				for (let cur: DummyCommit | undefined = head; cur !== undefined; cur = cur.parent) {
					branch.unshift(cur.revision);
				}

				assert.deepEqual(branch, revisions.map(makeRevisionTag));
			}
		}

		function formatBranch<T>(branch: Iterable<T>): string {
			let s = "";
			for (const b of branch) {
				s = `${s}─(${b})`;
			}

			return s.slice(1);
		}

		/**
		 * Test a branch properly rebases over another branch. All parameters are numbers which represent the tag of each commit.
		 * @param main - the primary branch
		 * @param branch - the branch that branches off of `main`
		 * @param expected - what `branch` is expected to look like after being rebased over `main`
		 * @param baseInMain - the commit in `main` to rebase up to. Defaults to the last commit in `main`
		 */
		function itRebase(
			main: [number, ...number[]],
			branch: [baseInMain: number, ...branch: number[]],
			expected: [baseInMain: number, ...branch: number[]],
			baseInMain?: number,
		): void {
			const title = `${formatBranch(main)} ⇘ ${formatBranch(branch)}${
				baseInMain === undefined ? "" : `  (base: ${baseInMain})`
			}`;

			it(title, () => {
				const tester = new BranchTester(main, branch);
				const base =
					baseInMain === undefined
						? tester.main
						: (tester[baseInMain] ?? assert.fail("Expected baseInMain to be in main"));

				const { newSourceHead } = rebaseBranch(
					mintRevisionTag,
					new DummyChangeFamily(),
					tester.branch,
					base,
					tester.main,
				);
				// The `expected` parameter starts at the base of the branch. Prepend the rest of the main
				// branch to it so that it can be fully compared against the `BranchTester`'s `main`.
				const expectedBaseIndex = main.indexOf(expected[0]);
				assert.notEqual(expectedBaseIndex, -1, "Expected expected base to be in main");
				const mainBeforeExpected = main.slice(0, expectedBaseIndex);
				tester.assertParentage(newSourceHead, ...[...mainBeforeExpected, ...expected]);
			});
		}

		// 0
		itRebase([0], [0], [0]);

		// 0 ─ 1
		itRebase([0, 1], [0], [1]);

		// 0
		// └─ 1
		itRebase([0], [0, 1], [0, 1]);

		// 0 ─ 1
		// └─ 2 ─ 3
		itRebase([0, 1], [0, 2, 3], [1, 2, 3]);

		// 0 ─ 1 ─ 2
		// └─ 3
		itRebase([0, 1, 2], [0, 3], [2, 3]);

		// 0 ─ 1 ─ 2
		//     └─ 3
		itRebase([0, 1, 2], [1, 3], [2, 3]);

		// With base set:

		// (0)─ 1
		//  └─ 2 ─ 3
		itRebase([0, 1], [0, 2, 3], [0, 2, 3], 0);

		// 0 ─(1)─ 2
		// └─ 3
		itRebase([0, 1, 2], [0, 3], [1, 3], 1);

		// 0 ─(1)─ 2
		//      └─ 3
		itRebase([0, 1, 2], [1, 3], [1, 3], 1);

		// With shared ids:

		// 0 ─ 1
		// └─ 1
		itRebase([0, 1], [0, 1], [1]);

		// 0 ─ 1 ─ 2
		// └─ 1 ─ 3
		itRebase([0, 1, 2], [0, 1, 3], [2, 3]);

		// 0 ─ 1 ─ 2
		//     └─ 2
		itRebase([0, 1, 2], [1, 2], [2]);

		// Base set and shared ids:

		// 0 ─(1)─ 2
		itRebase([0, 1, 2], [0], [1], 1);

		// (0)─ 1
		//  └─ 1
		itRebase([0, 1], [0, 1], [1], 0);

		// (0)─ 1 ─ 2
		//  └─ 1 ─ 3
		itRebase([0, 1, 2], [0, 1, 3], [1, 3], 0);

		// 0 ─(1)─ 2
		// └─ 1 ─ 3
		itRebase([0, 1, 2], [0, 1, 3], [1, 3], 1);

		// 0)─ 1 ─ 2
		//     └─ 2
		itRebase([0, 1, 2], [0, 1, 2], [2], 0);

		// 0 ─(1)─ 2
		//     └─ 2
		itRebase([0, 1, 2], [1, 2], [2], 1);

		// 0 ─ 1 ─(2)─ 3 ─ 4 ─ 5
		//     └─ 2 ─ 4 ─ 5
		itRebase([0, 1, 2, 3, 4, 5], [1, 2, 4, 5], [2, 4, 5], 2);

		// 0 ─ 1 ─ 2 ─(3)─ 4 ─ 5
		//     └─ 2 ─ 4 ─ 5
		itRebase([0, 1, 2, 3, 4, 5], [1, 2, 4, 5], [5], 3);
	});
});
