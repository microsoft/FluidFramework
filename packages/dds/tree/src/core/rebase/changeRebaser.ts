/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Invariant } from "../../util/index.js";

import type { ChangeAtomId, RevisionTag } from "./types.js";

/**
 * Rebasing logic for a particular kind of change.
 *
 * This interface is used to provide rebase policy to `Rebaser`.
 *
 * The implementation must ensure TChangeset forms a {@link https://en.wikipedia.org/wiki/Group_(mathematics | group}) where:
 * - `compose([])` is the identity element.
 * - associativity is defined as `compose([...a, ...b])` is equal to
 * `compose([compose(a), compose(b)])` for all `a` and `b`.
 * - `inverse(a)` gives the inverse element of `a`.
 *
 * In these requirements the definition of equality is up to the implementer,
 * but it is required that any two changes which are considered equal:
 * - have the same impact when applied to any tree.
 * - can be substituted for each-other in all methods on this
 * interface and produce equal (by this same definition) results.
 *
 * For the sake of testability, implementations will likely want to have a concrete equality implementation.
 *
 * This API uses `compose` on arrays instead of an explicit identity element and associative binary operator
 * to allow the implementation more room for optimization,
 * but should otherwise be equivalent to the identity element and binary operator group approach.
 *
 * TODO:
 * Be more specific about the above requirements.
 * For example, would something that is close to forming a group but has precision issues
 * (ex: the floating point numbers and addition) be ok?
 * Would this cause decoherence (and thus be absolutely not ok),
 * or just minor semantic precision issues, which could be tolerated.
 * For now assume that such issues are not ok.
 */
export interface ChangeRebaser<TChangeset> {
	_typeCheck?: Invariant<TChangeset>;

	/**
	 * Compose a collection of changesets into a single one.
	 * See {@link ChangeRebaser} for requirements.
	 */
	compose(changes: TaggedChange<TChangeset>[]): TChangeset;

	/**
	 * @param changes - The changes to invert.
	 * @param isRollback - Whether the inverted change is meant to rollback a change on a branch as is the case when
	 * performing a sandwich rebase.
	 * This flag is relevant to merge semantics that are dependent on edit sequencing order:
	 * - In the context of an undo, this function inverts a change that is sequenced and applied before the produced inverse.
	 * - In the context of a rollback, this function inverts a change that is sequenced after but applied before the produced inverse.
	 * @param revision - The revision tag for the inverse changeset.
	 * @param getInverseRevision - Returns the rollback revision for each original revision.
	 * Required for multi-revision rollbacks; ignored for ordinary undo.
	 * Results must be stable for repeated inputs and distinct for different inputs.
	 * For example, A and B map to rollbackA and rollbackB, respectively.
	 * Without this callback, a single-revision rollback uses `revision`.
	 * @returns the inverse of `changes`.
	 *
	 * `compose([changes, inverse(changes)])` be equal to `compose([])`:
	 * See {@link ChangeRebaser} for details.
	 */
	invert(
		changes: TaggedChange<TChangeset>,
		isRollback: boolean,
		revision: RevisionTag,
		getInverseRevision?: (originalRevision: RevisionTag) => RevisionTag,
	): TChangeset;

	/**
	 * Rebase `change` over `over`.
	 *
	 * The resulting changeset should, as much as possible, replicate the same semantics as `change`,
	 * except be valid to apply after `over` instead of before it.
	 *
	 * When rebasing `change` onto a new branch, `revisionMetadata` should include entries for all changesets
	 * from the source which are being rebased onto the target branch.
	 *
	 * Requirements:
	 * The implementation must ensure that for all possible changesets `a`, `b` and `c`:
	 * - `rebase(a, compose([b, c])` is equal to `rebase(rebase(a, b), c)`.
	 * - `rebase(compose([a, b]), c)` is equal to
	 * `compose([rebase(a, c), rebase(b, compose([inverse(a), c, rebase(a, c)])])`.
	 * - `rebase(a, compose([]))` is equal to `a`.
	 * - `rebase(compose([]), a)` is equal to `compose([])`.
	 *
	 * @param ignoreNoChangeViolation - When true, no-change constraint violations are suppressed during rebase.
	 * This is a kludge to support undo/redo flows where an undo is rebased over newer commits that have no net
	 * effect on the document state (e.g. an edit plus its undo). We want the rebaser to treat no-change constraints
	 * as violated only if the sequence of changes rebased over leave the document in some meaningfully different state.
	 * Because implementing that rebasing logic in full is more complex, this flag is a hack to manually get
	 * that behavior in a special case.
	 */
	rebase(
		change: TaggedChange<TChangeset>,
		over: TaggedChange<TChangeset>,
		revisionMetadata: RevisionMetadataSource,
		ignoreNoChangeViolation?: boolean,
	): TChangeset;

	/**
	 * Returns a potentially simplified version of the input changeset.
	 * Note that the returned changeset may have different rebasing behavior than the original.
	 * This is intended to be used as a final step after producing a new changeset.
	 * This also allows the ChangeRebaser an opportunity to replace any operations in the changeset
	 * which are not backward compatible with older supported client versions.
	 */
	ensureCompatibility(change: TChangeset): TChangeset;

	/**
	 * Retrieves the set of revisions associated with the given change.
	 */
	getRevisions(change: TChangeset): Set<RevisionTag | undefined>;

	/**
	 * Returns constituent revision metadata in composition order, including rollback targets.
	 *
	 * @param change - The opaque changeset payload and its outer revision tag.
	 * @returns For A+B tagged B, metadata for both A and B, not just B.
	 * Falls back to the outer tag and its rollback target when constituent metadata is unavailable.
	 * Unlike {@link ChangeRebaser.getRevisions}, this includes the ordering and rollback relationships needed by rebasing.
	 */
	getRevisionInfos(change: TaggedChange<TChangeset>): readonly RevisionInfo[];

	/**
	 * Produces a changeset that is equivalent to the given `change`, but with all references to its own revisions replaced according to the given `replacer`.
	 * @param change - The change to update. Not modified.
	 * @param replacer - The replacer to use.
	 * @returns A changeset equivalent to `change`, but with all references to its own revision replaced according to `replacer`.
	 */
	changeRevision(change: TChangeset, replacer: RevisionReplacer): TChangeset;
}

/**
 * A type that can update references to a set of obsolete revisions across multiple changesets.
 */
export interface RevisionReplacer {
	/**
	 * The revision to use in place of the obsolete revisions.
	 */
	readonly updatedRevision: RevisionTag;

	/**
	 * Predicate to determine if a revision needs replacing.
	 * @param revision - The revision that may need replacing.
	 * @returns true iff the given `revision` needs replacing.
	 */
	isObsolete(revision: RevisionTag | undefined): boolean;

	/**
	 * Returns the updated ID for the given ID.
	 * @param id - The ID of the first change atom to update.
	 * @param count - The number of contiguous change atoms to update. Defaults to 1.
	 * @returns an updated ID iff the given `id` needs updating, otherwise returns the given `id`.
	 * @remarks
	 * This function always maps the same input {@link ChangeAtomId.revision | revision} and {@link ChangeAtomId.localId | local ID} to the same output revision local ID.
	 * This means multiple references to the same atom of change will remain consistent after revision replacement.
	 */
	getUpdatedAtomId<T extends ChangeAtomId>(id: T, count?: number): T;
}

export interface TaggedChange<TChangeset, TTag = RevisionTag | undefined> {
	readonly revision: TTag;
	/**
	 * When populated, indicates that the changeset is a rollback for the purpose of a rebase sandwich.
	 * The value corresponds to the `revision` of the original changeset being rolled back.
	 */
	readonly rollbackOf?: RevisionTag;
	readonly change: TChangeset;
}

export function mapTaggedChange<TIn, TOut>(
	input: TaggedChange<TIn>,
	change: TOut,
): TaggedChange<TOut> {
	return { ...input, change };
}

/**
 * A callback that returns the index of the changeset associated with the given RevisionTag among the changesets being
 * composed or rebased. This index is solely meant to communicate relative ordering, and is only valid within the scope of the
 * compose or rebase operation.
 *
 * During composition, the index reflects the order of the changeset within the overall composed changeset that is
 * being produced.
 *
 * During rebase, the indices of the base changes are all lower than the indices of the change being rebased.
 */
export type RevisionIndexer = (tag: RevisionTag) => number | undefined;

export interface RevisionMetadataSource {
	/**
	 * @returns a positive number if tag2 is a later revision than tag1 or a negative number if tag2 is an earlier revision.
	 * Returns zero is the order cannot be determined, which happens if both revisions are older
	 * than the set of revisions handled by this metadata source.
	 */
	readonly compareRevisions: (tag1: RevisionTag, tag2: RevisionTag) => number;
	readonly tryGetInfo: (tag: RevisionTag | undefined) => RevisionInfo | undefined;
	readonly hasRollback: (tag: RevisionTag) => boolean;
}

export interface RevisionInfo {
	readonly revision: RevisionTag;
	/**
	 * When populated, indicates that the changeset is a rollback for the purpose of a rebase sandwich.
	 * The value corresponds to the `revision` of the original changeset being rolled back.
	 */
	readonly rollbackOf?: RevisionTag;
}

export function tagChange<T>(change: T, revision: RevisionTag | undefined): TaggedChange<T> {
	return { revision, change };
}

export function tagRollbackInverse<TChange, TTag>(
	inverseChange: TChange,
	revision: TTag,
	rollbackOf: RevisionTag | undefined,
): TaggedChange<TChange, TTag> {
	return {
		revision,
		change: inverseChange,
		rollbackOf,
	};
}

export function makeAnonChange<T>(change: T): TaggedChange<T> {
	return { revision: undefined, change };
}

export interface FinalChange {
	readonly status: FinalChangeStatus;
}

export enum FinalChangeStatus {
	conflicted,
	rebased,
	commuted,
}
