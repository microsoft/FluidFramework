/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, fail, skipInProduction } from "@fluidframework/core-utils/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";

import type { CodecWriteOptions, ICodecFamily } from "../codec/index.js";
import {
	type ChangeEncodingContext,
	type ChangeDecodingContext,
	type ChangeFamily,
	type ChangeRebaser,
	type DeltaDetachedNodeId,
	type DetachedNodeRange,
	type RevisionMetadataSource,
	type RevisionReplacer,
	type RevisionTag,
	type RevisionTagCodec,
	type TaggedChange,
	mapTaggedChange,
	makeChangeAtomId,
	newChangeAtomIdRangeMap,
	type ProcessChangeFn,
} from "../core/index.js";
import {
	type FieldBatchCodec,
	ModularChangeFamily,
	type ModularChangeset,
	type TreeChunk,
	type TreeCompressionStrategy,
	fieldKindConfigurations,
	fieldKinds,
	isModularChangesetValid,
	makeModularChangeCodecFamily,
} from "../feature-libraries/index.js";
import { type Mutable, type RangeQueryResult, brand, hasSingle } from "../util/index.js";

import { makeSharedTreeChangeCodecFamily } from "./sharedTreeChangeCodecs.js";
import type { SharedTreeChange } from "./sharedTreeChangeTypes.js";
import { SharedTreeEditBuilder } from "./sharedTreeEditBuilder.js";

export interface SharedTreeChangeProcessingContext {
	modularChangeFamily: ModularChangeFamily;
}

/**
 * Implementation of {@link ChangeFamily} that combines edits to fields and schema changes.
 *
 * @sealed
 */
export class SharedTreeChangeFamily
	implements
		ChangeFamily<SharedTreeEditBuilder, SharedTreeChange, SharedTreeChangeProcessingContext>,
		ChangeRebaser<SharedTreeChange>
{
	public static readonly emptyChange: SharedTreeChange = {
		changes: [],
	};

	public readonly codecs: ICodecFamily<
		SharedTreeChange,
		ChangeEncodingContext,
		ChangeDecodingContext
	>;
	readonly #modularChangeFamily: ModularChangeFamily;

	public readonly validator = debugOnlySharedTreeChangeValidator;

	public constructor(
		revisionTagCodec: RevisionTagCodec,
		fieldBatchCodec: FieldBatchCodec,
		codecOptions: CodecWriteOptions,
		chunkCompressionStrategy?: TreeCompressionStrategy,
		private readonly idCompressor?: IIdCompressor,
	) {
		const modularChangeCodec = makeModularChangeCodecFamily(
			fieldKindConfigurations,
			revisionTagCodec,
			fieldBatchCodec,
			codecOptions,
			chunkCompressionStrategy,
		);
		this.#modularChangeFamily = new ModularChangeFamily(
			fieldKinds,
			modularChangeCodec,
			codecOptions,
		);
		this.codecs = makeSharedTreeChangeCodecFamily(
			this.#modularChangeFamily.codecs,
			codecOptions,
		);
	}

	public buildEditor(
		mintRevisionTag: () => RevisionTag,
		changeReceiver: (change: TaggedChange<SharedTreeChange>) => void,
	): SharedTreeEditBuilder {
		return new SharedTreeEditBuilder(
			this.#modularChangeFamily,
			mintRevisionTag,
			changeReceiver,
		);
	}

	public hasSchemaChange(change: SharedTreeChange): boolean {
		return hasSchemaChange(change);
	}

	public buildProcessor(
		processFn: ProcessChangeFn<SharedTreeChange, SharedTreeChangeProcessingContext>,
	): (change: SharedTreeChange) => SharedTreeChange {
		return (change: SharedTreeChange) =>
			processFn(change, {
				modularChangeFamily: this.#modularChangeFamily,
			});
	}

	public compose(changes: TaggedChange<SharedTreeChange>[]): SharedTreeChange {
		const newChanges: Mutable<SharedTreeChange["changes"]> = [];
		const dataChangeRun: TaggedChange<ModularChangeset>[] = [];

		const flushDataChangeRun = (): void => {
			if (dataChangeRun.length > 0) {
				newChanges.push({
					type: "data",
					innerChange: this.#modularChangeFamily.compose(dataChangeRun),
				});
				dataChangeRun.length = 0;
			}
		};

		for (const topChange of changes) {
			for (const change of topChange.change.changes) {
				if (change.type === "schema") {
					flushDataChangeRun();
					newChanges.push(change);
				} else {
					dataChangeRun.push(mapTaggedChange(topChange, change.innerChange));
				}
			}
		}

		flushDataChangeRun();
		return { changes: newChanges };
	}

	public invert(
		change: TaggedChange<SharedTreeChange>,
		isRollback: boolean,
		revision: RevisionTag,
	): SharedTreeChange {
		const invertInnerChange: (
			innerChange: SharedTreeChange["changes"][number],
		) => SharedTreeChange["changes"][number] = (innerChange) => {
			switch (innerChange.type) {
				case "data": {
					return {
						type: "data",
						innerChange: this.#modularChangeFamily.invert(
							mapTaggedChange(change, innerChange.innerChange),
							isRollback,
							revision,
						),
					};
				}
				case "schema": {
					// Reverting schema changes may be supported in the future
					assert(isRollback, 0xde1 /* Reverting schema changes is not supported */);
					return {
						type: "schema",
						innerChange: innerChange.innerChange.rollback(),
					};
				}
				default: {
					fail(0xacc /* Unknown SharedTree change type. */);
				}
			}
		};
		return {
			changes: change.change.changes.map(invertInnerChange).reverse(),
		};
	}

	public rebase(
		change: TaggedChange<SharedTreeChange>,
		over: TaggedChange<SharedTreeChange>,
		revisionMetadata: RevisionMetadataSource,
		ignoreNoChangeViolation?: boolean,
	): SharedTreeChange {
		if (change.change.changes.length === 0 || over.change.changes.length === 0) {
			return change.change;
		}

		if (hasSchemaChange(change.change) || hasSchemaChange(over.change)) {
			// Any SharedTreeChange (a list of sub-changes) that contains a schema change will cause ANY change that rebases over it to conflict.
			// Similarly, any SharedTreeChange containing a schema change will fail to rebase over ANY change.
			// Those two combine to mean: no concurrency with schema changes is supported.
			// This is fine because it's an open problem. Example: a tree with an A at the root and a schema that allows an A | B at the root will
			// become out of schema if a schema changes to restrict root types to just A is concurrent with a data change that sets it to a B.
			// We don't have an efficient way to detect this document-wide and there are varying opinions on restricting schema changes to prevent this.
			// A SharedTreeChange containing a schema change will NOT conflict in a non-concurrency case, as the "meatless sandwich" optimization
			// will result in rebase never being called.
			return SharedTreeChangeFamily.emptyChange;
		}
		assert(
			hasSingle(change.change.changes) && hasSingle(over.change.changes),
			0x884 /* SharedTreeChange should have exactly one inner change if no schema change is present. */,
		);

		const dataChangeIntention = change.change.changes[0];
		const dataChangeOver = over.change.changes[0];
		assert(
			dataChangeIntention.type === "data" && dataChangeOver.type === "data",
			0x885 /* Data change should be present. */,
		);

		return {
			changes: [
				{
					type: "data",
					innerChange: this.#modularChangeFamily.rebase(
						mapTaggedChange(change, dataChangeIntention.innerChange),
						mapTaggedChange(over, dataChangeOver.innerChange),
						revisionMetadata,
						ignoreNoChangeViolation,
					),
				},
			],
		};
	}

	public getRevisions(change: SharedTreeChange): Set<RevisionTag | undefined> {
		const aggregated: Set<RevisionTag | undefined> = new Set();
		for (const innerChange of change.changes) {
			if (innerChange.type === "data") {
				const innerRevisions = this.#modularChangeFamily.rebaser.getRevisions(
					innerChange.innerChange,
				);
				for (const tag of innerRevisions) {
					aggregated.add(tag);
				}
			}
		}
		return aggregated;
	}

	public changeRevision(
		change: SharedTreeChange,
		replacer: RevisionReplacer,
	): SharedTreeChange {
		return mapDataChanges(change, (inner) =>
			this.#modularChangeFamily.rebaser.changeRevision(inner, replacer),
		);
	}

	public ensureCompatibility(change: SharedTreeChange): SharedTreeChange {
		return mapDataChanges(change, (inner) =>
			this.#modularChangeFamily.rebaser.ensureCompatibility(inner),
		);
	}

	public get rebaser(): ChangeRebaser<SharedTreeChange> {
		return this;
	}
}

export function hasSchemaChange(change: SharedTreeChange): boolean {
	return change.changes.some((innerChange) => innerChange.type === "schema");
}

/**
 * Whether any data change in `change` has a no-change constraint which is not violated.
 * @remarks
 * Only such a change is affected by the `ignoreNoChangeViolation` argument of {@link SharedTreeChangeFamily.rebase}:
 * rebasing keeps a change's no-change constraint, and only marks one which is not yet violated as violated.
 */
export function hasUnviolatedNoChangeConstraint(change: SharedTreeChange): boolean {
	return change.changes.some(
		(innerChange) =>
			innerChange.type === "data" &&
			innerChange.innerChange.noChangeConstraint !== undefined &&
			!innerChange.innerChange.noChangeConstraint.violated,
	);
}

/**
 * Applies a mapping function to all data changes within a {@link SharedTreeChange}.
 * @param change - The change to map over.
 * @param map - The mapping function to apply to each data change.
 * @returns A new {@link SharedTreeChange} with the mapped data changes.
 */
export function mapDataChanges(
	change: SharedTreeChange,
	map: (change: ModularChangeset) => ModularChangeset,
): SharedTreeChange {
	return {
		changes: change.changes.map((dataOrSchemaChange) => {
			if (dataOrSchemaChange.type === "data") {
				return {
					type: "data",
					innerChange: map(dataOrSchemaChange.innerChange),
				};
			}
			return dataOrSchemaChange;
		}),
	};
}

/**
 * Produces an equivalent change with an updated set of appropriate refreshers.
 * @param change - The change to compute refreshers for. Not mutated.
 * @param getDetachedNodes - Retrieves a nonempty prefix of the requested detached node IDs.
 * The returned length must not exceed the requested count.
 * A defined value transfers one owned chunk reference with that top-level length.
 * An undefined value identifies a missing prefix.
 * Is expected to read from a forest in a state that corresponds to the input context of the given change.
 * @returns An equivalent change with an updated set of appropriate refreshers.
 */
export function updateRefreshers(
	change: SharedTreeChange,
	getDetachedNodes: (
		id: DeltaDetachedNodeId,
		count: number,
	) => RangeQueryResult<TreeChunk | undefined>,
	relevantRemovedRootsFromDataChange: (
		taggedChange: ModularChangeset,
	) => Iterable<DetachedNodeRange>,
	updateDataChangeRefreshers: (
		change: ModularChangeset,
		getDetachedNodes: (
			id: DeltaDetachedNodeId,
			count: number,
		) => RangeQueryResult<TreeChunk | undefined>,
		removedRoots: Iterable<DetachedNodeRange>,
		requireRefreshers: boolean,
	) => ModularChangeset,
): SharedTreeChange {
	// Adding refreshers to a SharedTreeChange is not as simple as adding refreshers to each of its data changes.
	// This is because earlier data changes affect the state of the forest in ways that can influence the refreshers
	// needed for later data changes. This can happen in two ways:
	// 1. By removing a tree that is a relevant root to a later data change.
	// 2. By changing the contents of a tree that is a relevant root to a later data change.
	// (Note that these two cases can compound)
	// Thankfully, in both of these cases, refreshers can be omitted from the later data changes because the forest
	// applying those data changes is guaranteed to still have have the relevant trees in memory.
	// This means that for the first data change, all required refreshers should be added (and none should be missing).
	// While for later data changes, we should not include refreshers that either:
	// A) were already included in the earlier data changes
	// B) correspond to trees that were removed by earlier data changes
	// Set A is excluded by tracking which roots have already been queried for earlier data changes, and filtering
	// them out from the relevant removed roots.
	// Set B is excluded because `getDetachedNodes` is bound to return an undefined value for them, which tells
	// `defaultUpdateRefreshers` to ignore. One downside of this approach is that it prevents `defaultUpdateRefreshers`
	// from detecting cases where a detached node is missing for another reason (which would be a bug).

	// Roots already queried, including those for which no detached nodes were found.
	const queriedRoots = newChangeAtomIdRangeMap<boolean>();
	function getAndRememberDetachedNodes(
		id: DeltaDetachedNodeId,
		count: number,
	): RangeQueryResult<TreeChunk | undefined> {
		const result = getDetachedNodes(id, count);
		assert(
			Number.isSafeInteger(result.length) && result.length > 0 && result.length <= count,
			"Detached nodes must cover a nonempty prefix of the requested range",
		);
		queriedRoots.set(makeChangeAtomId(brand(id.minor), id.major), result.length, true);
		return result;
	}
	function* filterQueriedRoots(
		toFilter: Iterable<DetachedNodeRange>,
	): Iterable<DetachedNodeRange> {
		for (const { id, count } of toFilter) {
			for (const entry of queriedRoots.getAll(
				makeChangeAtomId(brand(id.minor), id.major),
				count,
			)) {
				if (entry.value === undefined) {
					yield {
						id: { major: id.major, minor: id.minor + entry.offset },
						count: entry.length,
					};
				}
			}
		}
	}
	let isFirstDataChange = true;
	return mapDataChanges(change, (dataChange) => {
		const removedRoots = relevantRemovedRootsFromDataChange(dataChange);
		if (isFirstDataChange) {
			isFirstDataChange = false;
			return updateDataChangeRefreshers(
				dataChange,
				getAndRememberDetachedNodes,
				removedRoots,
				true,
			);
		} else {
			return updateDataChangeRefreshers(
				dataChange,
				getAndRememberDetachedNodes,
				filterQueriedRoots(removedRoots),
				false,
			);
		}
	});
}

/**
 * The status of a {@link SharedTreeChange} with respect to its constraints.
 */
export enum ConstraintStatus {
	/**
	 * All constraints are satisfied.
	 */
	Satisfied,
	/**
	 * At least one implicit constraint has been violated.
	 * @remarks
	 * Implicit constraints are those that are automatically enforced by SharedTree on all changes.
	 *
	 * Such a violation typically arises in one of two scenarios:
	 * 1. A schema change conflicts with a concurrent data or schema change that was sequenced before it.
	 * 2. A data change conflicts with a concurrent schema change that was sequenced before it.
	 */
	ImplicitViolation,
	/**
	 * At least one explicit constraint has been violated.
	 * @remarks
	 * Explicit constraints are those that are explicitly added
	 * through {@link RunTransactionParamsBeta.preconditions | preconditions}
	 * or {@link TransactionCallbackStatusBeta.preconditionsOnRevert | preconditionsOnRevert}.
	 */
	ExplicitViolation,
}

/**
 * Gets the constraint status of a shared tree change.
 * @param change - The shared tree change to evaluate.
 * @returns The constraint status of the change.
 */
export function getConstraintStatus(change: SharedTreeChange): ConstraintStatus {
	if (change.changes.length === 0) {
		// The SharedTreeChange format (both in memory and over the wire) has no way to convey implicit constraint violation.
		// Instead, the current rebase implementation in SharedTreeChangeFamily produces an empty change.
		// This is not ideal because there is no guarantee that an empty change didn't just start out that way.
		// There is currently only one way to generate an empty change that isn't a result of an implicit constraint violation:
		// when the SharedTreeChangeFamily is wrapped in makeMitigatedChangeFamily, an empty change is produced when an error occurs.
		// This is unlikely to cause problems for this logic for two reasons:
		// 1. Such an error will put SharedTree into a broken state, halting further operations.
		// 2. It is reasonable to treat a changeset whose production triggered an error as having violated the implicit constraints in our code.
		return ConstraintStatus.ImplicitViolation;
	}
	if (
		change.changes.some(
			({ type, innerChange }) =>
				type === "data" && (innerChange.constraintViolationCount ?? 0) > 0,
		)
	) {
		return ConstraintStatus.ExplicitViolation;
	}
	return ConstraintStatus.Satisfied;
}

/**
 * Validation function to check if a change is well-formed.
 * @param change - The change to validate.
 * @returns `true` if the change is well-formed, otherwise a string describing the validation error.
 * @remarks
 * See {@link debugOnlySharedTreeChangeValidator} for the equivalent debug-only validation function.
 */
export function isSharedTreeChangeValid(change: SharedTreeChange): true | string {
	for (const innerChange of change.changes) {
		if (innerChange.type === "data") {
			const result = isModularChangesetValid(innerChange.innerChange, fieldKinds);
			if (result !== true) {
				return result;
			}
		}
	}
	return true;
}

/**
 * Debug-only validation function to check if a change is well-formed.
 * @param change - The change to validate.
 * @returns In production builds, always returns `true`.
 * In debug builds, returns `true` if the change is well-formed, otherwise a string describing the validation error.
 * @remarks
 * Using this function over {@link isSharedTreeChangeValid} allows tree-shaking of the validation logic in production builds.
 */
export let debugOnlySharedTreeChangeValidator: (change: SharedTreeChange) => true | string =
	() => true;
skipInProduction(() => {
	debugOnlySharedTreeChangeValidator = isSharedTreeChangeValid;
});
