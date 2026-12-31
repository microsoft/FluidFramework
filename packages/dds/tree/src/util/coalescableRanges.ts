/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export interface HasCount {
	readonly count: number;
}

/**
 * Accumulates ranges using a fixed coalescing policy.
 */
export interface CoalescableRanges<T extends HasCount> {
	/**
	 * The accumulated ranges, exposed as a live readonly view.
	 */
	readonly data: readonly T[];
	append(value: T): void;
}

/**
 * Creates an accumulator that coalesces compatible neighboring ranges.
 * @param canCoalesce - Whether the previous record's other properties can be retained while adding the next record's count.
 */
export function createCoalescableRanges<T extends HasCount>(
	canCoalesce: (previous: T, next: T) => boolean,
): CoalescableRanges<T> {
	const data: T[] = [];
	return {
		data,
		append(value: T): void {
			const previous = data[data.length - 1];
			if (previous !== undefined && canCoalesce(previous, value)) {
				data[data.length - 1] = {
					...previous,
					count: previous.count + value.count,
				};
			} else {
				data.push(value);
			}
		},
	};
}
