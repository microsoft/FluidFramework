/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert, unreachableCase, fail } from "@fluidframework/core-utils/internal";

import {
	areEqualChangeAtomIdOpts,
	areEqualChangeAtomIds,
	type ChangeAtomId,
	type RevisionMetadataSource,
	type RevisionTag,
} from "../../core/index.js";
import type { IdAllocator, Mutable } from "../../util/index.js";
import type {
	ComposeNodeManager,
	NodeChangeComposer,
	NodeId,
} from "../modular-schema/index.js";

import { MarkListFactory } from "./markListFactory.js";
import { MarkQueue } from "./markQueue.js";
import type { NodeRangeQueryFunc } from "./moveEffectTable.js";
import type {
	Attach,
	CellMark,
	Changeset,
	Mark,
	MarkEffect,
	MarkList,
	NoopMark,
} from "./types.js";
import {
	CellOrder,
	areEqualCellIds,
	areInputCellsEmpty,
	areOutputCellsEmpty,
	cellSourcesFromMarks,
	compareCellPositionsUsingTombstones,
	extractMarkEffect,
	getAttachedRootId,
	getDetachOutputCellId,
	getDetachedRootId,
	getInputCellId,
	getMovedNodeId,
	getOutputCellId,
	isAttach,
	isDetach,
	isNewAttach,
	isNoopMark,
	isPin,
	isRename,
	markEmptiesCells,
	markHasCellEffect,
	normalizeCellRename,
	withNodeChange,
} from "./utils.js";

/**
 * Composes a sequence of changesets into a single changeset.
 * @param changes - The changesets to be applied.
 * Parts of the input may be reused in the output, but the input is not mutated.
 * Each changeset in the list is assumed to be applicable after the previous one.
 * @returns A changeset that is equivalent to applying each of the given `changes` in order.
 *
 * WARNING! This implementation is incomplete:
 * - Tombstone information is ignored.
 * - Support for moves is not implemented.
 * - Support for slices is not implemented.
 */
export function compose(
	change1: Changeset,
	change2: Changeset,
	composeChild: NodeChangeComposer,
	_genId: IdAllocator,
	manager: ComposeNodeManager,
	revisionMetadata: RevisionMetadataSource,
): Changeset {
	return composeMarkLists(change1, change2, composeChild, manager, revisionMetadata);
}

function composeMarkLists(
	baseMarkList: MarkList,
	newMarkList: MarkList,
	composeChild: NodeChangeComposer,
	moveEffects: ComposeNodeManager,
	revisionMetadata: RevisionMetadataSource,
): MarkList {
	const factory = new MarkListFactory();
	const queue = new ComposeQueue(baseMarkList, newMarkList, moveEffects, revisionMetadata);
	while (!queue.isEmpty()) {
		const span = queue.tryTakeReusablePrefix();
		if (span !== undefined) {
			factory.appendSpan(span);
			continue;
		}
		const { baseMark, newMark } = queue.pop();
		const composedMark = composeMarks(baseMark, newMark, composeChild, moveEffects);
		factory.push(composedMark);
	}

	return factory.list;
}

/**
 * Composes two marks where `newMark` is based on the state produced by `baseMark`.
 * @param baseMark - The mark to compose with `newMark`.
 * Its output range should be the same as `newMark`'s input range.
 * @param newRev - The revision the new mark is part of.
 * @param newMark - The mark to compose with `baseMark`.
 * Its input range should be the same as `baseMark`'s output range.
 * @returns A mark that is equivalent to applying both `baseMark` and `newMark` successively.
 */
function composeMarks(
	baseMark: Mark,
	newMark: Mark,
	composeChild: NodeChangeComposer,
	moveEffects: ComposeNodeManager,
): Mark {
	const nodeChange = handleNodeChanges(baseMark, newMark, composeChild, moveEffects);
	return withNodeChange(composeMarksIgnoreChild(baseMark, newMark, moveEffects), nodeChange);
}

function composeMarksIgnoreChild(
	baseMark: Mark,
	newMark: Mark,
	moveEffects: ComposeNodeManager,
): Mark {
	if (isNoopMark(baseMark)) {
		return newMark;
	} else if (isNoopMark(newMark)) {
		return baseMark;
	}

	if (isRename(baseMark) && isRename(newMark)) {
		if (areEqualChangeAtomIdOpts(baseMark.cellId, newMark.idOverride)) {
			return createNoopMark(baseMark.count, undefined, baseMark.cellId);
		}
		return { ...baseMark, idOverride: newMark.idOverride };
	} else if (isRename(baseMark)) {
		assert(isAttach(newMark), 0x9f1 /* Unexpected mark type */);
		assert(
			baseMark.cellId !== undefined && newMark.cellId !== undefined,
			0xdc4 /* Expected marks to target an empty cell */,
		);
		return { ...newMark, cellId: baseMark.cellId };
	} else if (isRename(newMark)) {
		assert(isDetach(baseMark), 0x9f2 /* Unexpected mark type */);
		return { ...baseMark, cellRename: newMark.idOverride };
	}

	if (!markHasCellEffect(baseMark)) {
		assert(baseMark.type === "Attach", 0xdc5 /* Expected baseMark to be a pin */);

		// `newMark` can be either a remove or another pin.
		// A pin is treated as a detach and attach, so we call `composeAttachDetach` in either case.
		const baseAttachId = getAttachedRootId(baseMark);
		const baseDetachId = baseMark.detachId ?? baseAttachId;

		switch (newMark.type) {
			case "Detach": {
				const newDetachId = getDetachedRootId(newMark);
				moveEffects.composeAttachDetach(baseAttachId, newDetachId, baseMark.count);

				// The attach from the base pin cancels with the new detach,
				// and we are left with the detach portion of the base pin, plus
				// a rename to the output cell ID of the new detach.
				return {
					type: "Detach",
					id: baseDetachId.localId,
					revision: baseDetachId.revision,
					count: baseMark.count,
					cellRename: getDetachOutputCellId(newMark),
				};
			}
			case "Attach": {
				// Note that `newMark` is a pin.
				const newAttachId = getAttachedRootId(newMark);
				const newDetachId = newMark.detachId ?? newAttachId;
				moveEffects.composeAttachDetach(baseAttachId, newDetachId, baseMark.count);
				const composed = { ...newMark };
				if (areEqualChangeAtomIds(baseDetachId, newAttachId)) {
					delete composed.detachId;
				} else {
					composed.detachId = baseDetachId;
				}

				return composed;
			}
			default: {
				fail(0xdc6 /* Expected a mark type which can have a cell effect */);
			}
		}
	} else if (!markHasCellEffect(newMark)) {
		if (isAttach(newMark) && isAttach(baseMark)) {
			// We treat the pin as a detach and reattach.
			moveEffects.composeAttachDetach(
				getAttachedRootId(baseMark),
				newMark.detachId ?? getAttachedRootId(newMark),
				baseMark.count,
			);

			// We are composing an attach with a pin (which is a detach and attach).
			// The base attach composes with the detach to create a rename (handled by ModularChangeFamily in `composeAttachDetach`),
			// and we're left with just the attach portion of `newMark`.
			const composed: Mutable<CellMark<Attach>> = { cellId: baseMark.cellId, ...newMark };
			delete composed.detachId;
			return composed;
		}
		return baseMark;
	} else if (areInputCellsEmpty(baseMark)) {
		assert(isDetach(newMark), 0x71c /* Unexpected mark type */);
		assert(isAttach(baseMark), 0x71d /* Expected generative mark */);

		const attach = extractMarkEffect(baseMark);
		const detach = extractMarkEffect(newMark);

		moveEffects.composeAttachDetach(
			getAttachedRootId(baseMark),
			getDetachedRootId(newMark),
			baseMark.count,
		);

		if (areEqualCellIds(getOutputCellId(newMark), baseMark.cellId)) {
			// The output and input cell IDs are the same, so this mark has no effect.
			return { count: baseMark.count, cellId: baseMark.cellId };
		}
		return normalizeCellRename(baseMark.cellId, baseMark.count, attach, detach);
	} else {
		assert(baseMark.type === "Detach", 0xdc7 /* Unexpected mark type */);
		assert(newMark.type === "Attach", 0xdc8 /* Unexpected mark type */);
		const detachId = getDetachedRootId(baseMark);

		// The composition has no net effect, but we preserve the intention to pin the nodes here.
		const composedMark = { ...newMark, detachId };
		delete composedMark.cellId;
		return composedMark;
	}
}

function createNoopMark(
	length: number,
	nodeChange: NodeId | undefined,
	cellId?: ChangeAtomId,
): Mark {
	const mark: CellMark<NoopMark> = { count: length };
	if (nodeChange !== undefined) {
		assert(length === 1, 0x692 /* A mark with a node change must have length one */);
		mark.changes = nodeChange;
	}
	if (cellId !== undefined) {
		mark.cellId = cellId;
	}
	return mark;
}

function handleNodeChanges(
	baseMark: Mark,
	newMark: Mark,
	composeChild: NodeChangeComposer,
	moveEffects: ComposeNodeManager,
): NodeId | undefined {
	if (
		newMark.changes !== undefined &&
		baseMark.type === "Attach" &&
		baseMark.cellId !== undefined
	) {
		moveEffects.sendNewChangesToBaseSourceLocation(
			getAttachedRootId(baseMark),
			newMark.changes,
		);
		return undefined;
	}

	// TODO: Make sure composeChild is not called twice on the node changes.
	return composeChildChanges(baseMark.changes, newMark.changes, composeChild);
}

function composeChildChanges(
	baseChange: NodeId | undefined,
	newChange: NodeId | undefined,
	composeChild: NodeChangeComposer,
): NodeId | undefined {
	if (baseChange === undefined && newChange === undefined) {
		return undefined;
	}

	return composeChild(baseChange, newChange);
}

function isPlainSkip(mark: Mark): boolean {
	return isNoopMark(mark) && mark.cellId === undefined && mark.changes === undefined;
}

function takeReusablePrefix(
	source: MarkQueue,
	skipQueue: MarkQueue,
	skip: Mark | undefined,
	canReuse: (mark: Mark) => boolean,
): readonly Mark[] | undefined {
	const span: Mark[] = [];
	let remaining = skip?.count ?? Number.POSITIVE_INFINITY;
	while (remaining > 0) {
		const mark = source.peek();
		if (mark === undefined || !canReuse(mark)) {
			break;
		}
		const part = source.dequeueUpTo(remaining);
		span.push(part);
		remaining -= part.count;
	}
	if (span.length === 0) {
		return undefined;
	}
	if (skip !== undefined) {
		skipQueue.dequeueUpTo(skip.count - remaining);
	}
	return span;
}

export class ComposeQueue {
	readonly #baseMarks: MarkQueue;
	readonly #newMarks: MarkQueue;
	readonly #baseMarksCellSources: ReadonlySet<RevisionTag | undefined>;
	readonly #newMarksCellSources: ReadonlySet<RevisionTag | undefined>;
	readonly #moveEffects: ComposeNodeManager;
	readonly #revisionMetadata: RevisionMetadataSource;

	public constructor(
		baseMarks: Changeset,
		newMarks: Changeset,
		moveEffects: ComposeNodeManager,
		revisionMetadata: RevisionMetadataSource,
	) {
		this.#moveEffects = moveEffects;
		this.#revisionMetadata = revisionMetadata;
		const queryFunc: NodeRangeQueryFunc = (mark) =>
			isDetach(mark) || isPin(mark)
				? moveEffects.getNewChangesForBaseDetach(getMovedNodeId(mark), mark.count).length
				: mark.count;

		this.#baseMarks = new MarkQueue(baseMarks, queryFunc);
		this.#newMarks = new MarkQueue(newMarks, (mark) => mark.count);
		this.#baseMarksCellSources = cellSourcesFromMarks(baseMarks, getOutputCellId);
		this.#newMarksCellSources = cellSourcesFromMarks(newMarks, getInputCellId);
	}

	public isEmpty(): boolean {
		return this.#baseMarks.isEmpty() && this.#newMarks.isEmpty();
	}

	/**
	 * Takes a prefix that can be appended unchanged and advances both queues as needed.
	 * Returns `undefined` without consuming any marks if no prefix can be reused.
	 *
	 * @remarks
	 * This interface is intended for a future changeset representation that can take and append whole ranges efficiently.
	 * The array-backed implementation still visits each mark, so it does not improve the asymptotic cost of compose.
	 */
	public tryTakeReusablePrefix(): readonly Mark[] | undefined {
		const baseMark = this.#baseMarks.peek();
		const newMark = this.#newMarks.peek();
		// take a span of reusable marks from the peek of baseMarks queue.
		// we do it if the new mark is undefined (no new marks to compose with the base mark)
		// or the new mark is a plain skip
		if (baseMark !== undefined && (newMark === undefined || isPlainSkip(newMark))) {
			return takeReusablePrefix(
				this.#baseMarks,
				this.#newMarks,
				newMark,
				(mark) =>
					mark.changes === undefined &&
					!isDetach(mark) &&
					!isPin(mark) &&
					(newMark === undefined || !areOutputCellsEmpty(mark)),
			);
		}
		// take a span of reusable marks from the peek of newMarks queue.
		if (newMark !== undefined && (baseMark === undefined || isPlainSkip(baseMark))) {
			return takeReusablePrefix(
				this.#newMarks,
				this.#baseMarks,
				baseMark,
				(mark) =>
					mark.changes === undefined && (baseMark === undefined || !areInputCellsEmpty(mark)),
			);
		}
		return undefined;
	}

	public pop(): ComposeMarks {
		const baseMark = this.#baseMarks.peek();
		const newMark = this.#newMarks.peek();
		if (baseMark === undefined && newMark === undefined) {
			fail(0xdc9 /* Should not pop when queue is empty */);
		} else if (baseMark === undefined) {
			return this.#dequeueNew();
		} else if (newMark === undefined) {
			return this.#dequeueBase();
		} else if (areOutputCellsEmpty(baseMark) && areInputCellsEmpty(newMark)) {
			const baseCellId: ChangeAtomId =
				getOutputCellId(baseMark) ?? fail(0xb29 /* Expected defined output ID */);

			if (markEmptiesCells(baseMark) && baseCellId.revision === undefined) {
				// The base revision should always be defined except when squashing changes into a transaction.
				// In the future, we want to support reattaches in the new change here.
				// We will need to be able to order the base mark relative to the new mark
				// (which requires the local changes to have a revision tag))
				assert(
					isNewAttach(newMark),
					0x695 /* TODO: Assign revision tags to each change in a transaction */,
				);
				return this.#dequeueNew();
			}

			const newCellId = getInputCellId(newMark);
			assert(newCellId !== undefined, 0x89d /* Both marks should have cell IDs */);
			const comparison = compareCellPositionsUsingTombstones(
				baseCellId,
				newCellId,
				this.#baseMarksCellSources,
				this.#newMarksCellSources,
				this.#revisionMetadata,
			);
			switch (comparison) {
				case CellOrder.SameCell: {
					return this.#dequeueBoth();
				}
				case CellOrder.OldThenNew: {
					return this.#dequeueBase();
				}
				case CellOrder.NewThenOld: {
					return this.#dequeueNew();
				}
				default: {
					unreachableCase(comparison);
				}
			}
		} else if (areOutputCellsEmpty(baseMark)) {
			return this.#dequeueBase();
		} else if (areInputCellsEmpty(newMark)) {
			return this.#dequeueNew();
		} else {
			return this.#dequeueBoth();
		}
	}

	#dequeueBase(length: number = Number.POSITIVE_INFINITY): ComposeMarks {
		const baseMark = this.#baseMarks.dequeueUpTo(length);
		const movedChanges = getMovedChangesFromMark(this.#moveEffects, baseMark);
		const newMark = createNoopMark(baseMark.count, movedChanges, getOutputCellId(baseMark));
		return { baseMark, newMark };
	}

	#dequeueNew(length: number = Number.POSITIVE_INFINITY): ComposeMarks {
		const newMark = this.#newMarks.dequeueUpTo(length);
		const baseMark = createNoopMark(newMark.count, undefined, getInputCellId(newMark));

		return {
			baseMark,
			newMark,
		};
	}

	#dequeueBoth(): ComposeMarks {
		const length = this.#peekMinLength();
		const baseMark = this.#baseMarks.dequeueUpTo(length);
		let newMark = this.#newMarks.dequeueUpTo(length);
		const movedChanges = getMovedChangesFromMark(this.#moveEffects, baseMark);

		if (movedChanges !== undefined) {
			assert(newMark.changes === undefined, 0x8da /* Unexpected node changeset collision */);
			newMark = withNodeChange(newMark, movedChanges);
		}

		return {
			baseMark,
			newMark,
		};
	}

	#peekMinLength(): number {
		const baseMark = this.#baseMarks.peek();
		const newMark = this.#newMarks.peek();
		assert(
			baseMark !== undefined && newMark !== undefined,
			0x8db /* Cannot peek length unless both mark queues are non-empty */,
		);

		return Math.min(newMark.count, baseMark.count);
	}
}

interface ComposeMarks {
	baseMark: Mark;
	newMark: Mark;
}

function getMovedChangesFromMark(
	moveEffects: ComposeNodeManager,
	markEffect: MarkEffect,
): NodeId | undefined {
	if (!isDetach(markEffect)) {
		return undefined;
	}

	return moveEffects.getNewChangesForBaseDetach(getDetachedRootId(markEffect), 1).value;
}
