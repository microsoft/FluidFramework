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
	type RevisionMetadataSource,
	type RevisionTag,
	type TaggedChange,
} from "../../../core/index.js";
import type { SharedTreeChange, TreeCheckout } from "../../../shared-tree/index.js";
import {
	SharedTreeChangeFamily,
	// eslint-disable-next-line import-x/no-internal-modules -- Exercise the production change family directly.
} from "../../../shared-tree/sharedTreeChangeFamily.js";

import { validateViewConsistency } from "../../utils.js";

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
		rightCheckout.dispose();
		leftCheckout.dispose();
	}
}
