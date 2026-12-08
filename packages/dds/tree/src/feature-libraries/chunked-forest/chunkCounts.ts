/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { type IForestSubscription, rootFieldKey, type TreeChunk } from "../../core/index.js";
import type { Mutable } from "../../util/index.js";

import { BasicChunk } from "./basicChunk.js";
import type { ChunkedForest } from "./chunkedForest.js";
import { SequenceChunk } from "./sequenceChunk.js";
import { UniformChunk } from "./uniformChunk.js";

/**
 * The number of chunks and nodes in the document content of a {@link ChunkedForest}.
 */
export interface ChunkCounts {
	/**
	 * The number of chunks of all kinds.
	 */
	readonly totalChunkCount: number;
	/**
	 * The number of {@link UniformChunk}s.
	 */
	readonly uniformChunkCount: number;
	/**
	 * The number of {@link BasicChunk}s.
	 */
	readonly basicChunkCount: number;
	/**
	 * The number of {@link SequenceChunk}s.
	 */
	readonly sequenceChunkCount: number;
	/**
	 * The number of nodes.
	 */
	readonly nodeCount: number;
}

/**
 * Counts the chunks and nodes in the document content of a forest.
 * @remarks
 * Counts all chunks and nodes in the document tree.
 * Detached fields, such as removed content that the forest keeps for undo, are not counted.
 * A chunk that occurs more than one time in the tree is counted each time that it occurs.
 * @returns The counts, or undefined if the forest is not a {@link ChunkedForest}.
 */
export function getChunkCounts(forest: IForestSubscription): ChunkCounts | undefined {
	// Do not use instanceof ChunkedForest: a value import of ChunkedForest adds it to every bundle that uses SharedTree.
	const roots = (forest as Partial<Pick<ChunkedForest, "roots">>).roots;
	if (!(roots instanceof BasicChunk)) {
		return undefined;
	}
	const counts: Mutable<ChunkCounts> = {
		totalChunkCount: 0,
		uniformChunkCount: 0,
		basicChunkCount: 0,
		sequenceChunkCount: 0,
		nodeCount: 0,
	};

	const countChunks = (chunks: readonly TreeChunk[]): void => {
		for (const chunk of chunks) {
			countChunk(chunk);
		}
	};
	const countChunk = (chunk: TreeChunk): void => {
		counts.totalChunkCount++;
		if (chunk instanceof UniformChunk) {
			counts.uniformChunkCount++;
			counts.nodeCount += chunk.shape.treeShape.positions.length * chunk.topLevelLength;
		} else if (chunk instanceof BasicChunk) {
			counts.basicChunkCount++;
			counts.nodeCount++;
			for (const field of chunk.fields.values()) {
				countChunks(field);
			}
		} else if (chunk instanceof SequenceChunk) {
			counts.sequenceChunkCount++;
			countChunks(chunk.subChunks);
		}
	};

	countChunks(roots.fields.get(rootFieldKey) ?? []);
	return counts;
}
