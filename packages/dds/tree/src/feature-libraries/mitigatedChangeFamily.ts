/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	ChangeFamily,
	ChangeFamilyEditor,
	ChangeRebaser,
	ProcessChangeFn,
	RevisionMetadataSource,
	RevisionInfo,
	RevisionReplacer,
	RevisionTag,
	TaggedChange,
} from "../core/index.js";

/**
 * Makes a given `ChangeFamily` safer to use by wrapping some of its functions in try-catch blocks.
 *
 * Mitigated functions:
 * - {@link ChangeFamily.intoDelta} (an empty Delta is returned instead)
 * - {@link ChangeRebaser.rebase} (the given `fallbackChange` is returned instead)
 * - {@link ChangeRebaser.invert} (the given `fallbackChange` is returned instead)
 * - {@link ChangeRebaser.compose} (the given `fallbackChange` is returned instead)
 *
 * @param unmitigatedChangeFamily - The change family to mitigate.
 * @param fallbackChange - A changeset to use as a fallback when one of the mitigated functions throws.
 * @param onError - A callback invoked for each error thrown.
 * @returns a mitigated change family.
 */
export function makeMitigatedChangeFamily<
	TEditor extends ChangeFamilyEditor,
	TChange,
	TChangeProcessingContext,
>(
	unmitigatedChangeFamily: ChangeFamily<TEditor, TChange, TChangeProcessingContext>,
	fallbackChange: TChange,
	onError: (error: unknown) => void,
): ChangeFamily<TEditor, TChange, TChangeProcessingContext> {
	return {
		buildEditor: (
			mintRevisionTag: () => RevisionTag,
			changeReceiver: (change: TaggedChange<TChange>) => void,
		): TEditor => {
			return unmitigatedChangeFamily.buildEditor(mintRevisionTag, changeReceiver);
		},
		rebaser: makeMitigatedRebaser(unmitigatedChangeFamily.rebaser, fallbackChange, onError),
		codecs: unmitigatedChangeFamily.codecs,
		validator: unmitigatedChangeFamily.validator,
		hasSchemaChange: (change: TChange): boolean =>
			unmitigatedChangeFamily.hasSchemaChange(change),
		buildProcessor: (
			processFn: ProcessChangeFn<TChange, TChangeProcessingContext>,
		): ((change: TChange) => TChange) => {
			const unmitigatedProcessor = unmitigatedChangeFamily.buildProcessor(processFn);
			return (change: TChange): TChange => {
				try {
					return unmitigatedProcessor(change);
				} catch (error: unknown) {
					onError(error);
					return fallbackChange;
				}
			};
		},
	};
}

export function makeMitigatedRebaser<TChange>(
	unmitigatedRebaser: ChangeRebaser<TChange>,
	fallbackChange: TChange,
	onError: (error: unknown) => void,
): ChangeRebaser<TChange> {
	const withFallback = (fn: () => TChange): TChange => {
		try {
			return fn();
		} catch (error: unknown) {
			onError(error);
			return fallbackChange;
		}
	};

	return {
		compose: (changes: TaggedChange<TChange>[]): TChange => {
			return withFallback(() => unmitigatedRebaser.compose(changes));
		},
		invert: (
			changes: TaggedChange<TChange>,
			isRollback: boolean,
			revision: RevisionTag,
			getInverseRevision?: (originalRevision: RevisionTag) => RevisionTag,
		): TChange => {
			return withFallback(() =>
				unmitigatedRebaser.invert(changes, isRollback, revision, getInverseRevision),
			);
		},
		rebase: (
			change: TaggedChange<TChange>,
			over: TaggedChange<TChange>,
			revisionMetadata: RevisionMetadataSource,
			ignoreNoChangeViolation?: boolean,
		): TChange => {
			return withFallback(() =>
				unmitigatedRebaser.rebase(change, over, revisionMetadata, ignoreNoChangeViolation),
			);
		},
		getRevisions: (change: TChange): Set<RevisionTag | undefined> => {
			try {
				return unmitigatedRebaser.getRevisions(change);
			} catch (error: unknown) {
				onError(error);
				return new Set();
			}
		},
		getRevisionInfos: (change: TaggedChange<TChange>): readonly RevisionInfo[] => {
			try {
				return unmitigatedRebaser.getRevisionInfos(change);
			} catch (error: unknown) {
				onError(error);
				return [];
			}
		},
		changeRevision: (change: TChange, replacer: RevisionReplacer): TChange =>
			withFallback(() => unmitigatedRebaser.changeRevision(change, replacer)),
		ensureCompatibility: (change: TChange): TChange =>
			withFallback(() => unmitigatedRebaser.ensureCompatibility(change)),
	};
}
