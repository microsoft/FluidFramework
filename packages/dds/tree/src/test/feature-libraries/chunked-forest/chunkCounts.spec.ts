/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	EmptyKey,
	TreeStoredSchemaRepository,
	aboveRootPlaceholder,
	rootFieldKey,
} from "../../../core/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { BasicChunk } from "../../../feature-libraries/chunked-forest/basicChunk.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ChunkedForest } from "../../../feature-libraries/chunked-forest/chunkedForest.js";
// eslint-disable-next-line import-x/no-internal-modules
import { makeTreeChunker } from "../../../feature-libraries/chunked-forest/chunkTree.js";
// eslint-disable-next-line import-x/no-internal-modules
import { SequenceChunk } from "../../../feature-libraries/chunked-forest/sequenceChunk.js";
import {
	TreeShape,
	UniformChunk,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/uniformChunk.js";
import {
	defaultIncrementalEncodingPolicy,
	defaultSchemaPolicy,
	getChunkCounts,
} from "../../../feature-libraries/index.js";
import { JsonAsTree } from "../../../jsonDomainSchema.js";
import { numberSchema } from "../../../simple-tree/index.js";
import { brand } from "../../../util/index.js";

import { xField, yField } from "./uniformChunkTestData.js";

const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
const pointShape = new TreeShape(brand(JsonAsTree.JsonObject.identifier), false, [
	[xField, numberShape, 1],
	[yField, numberShape, 1],
]);

describe("getChunkCounts", () => {
	// This test builds the chunks directly and does not use the chunker to make them.
	// If the chunker made the chunks, a change to how the forest chunks content would change the counts and make this test fail.
	// This test checks only that getChunkCounts counts the chunks that it gets.
	it("counts each chunk kind and each occurrence of a repeated chunk", () => {
		// 2 points: each point has 3 nodes (the point and its x and y leaves), so the chunk has 6 nodes.
		const points = new UniformChunk(pointShape.withTopLevelLength(2), [1, 2, 3, 4]);
		// The same chunk occurs at two locations in the tree.
		points.referenceAdded();
		const leaf = new BasicChunk(brand(numberSchema.identifier), new Map(), 5);
		const innerSequence = new SequenceChunk([points]);
		const outerSequence = new SequenceChunk([innerSequence, leaf, points]);
		const array = new BasicChunk(
			brand(JsonAsTree.Array.identifier),
			new Map([[EmptyKey, [outerSequence]]]),
		);
		const roots = new BasicChunk(aboveRootPlaceholder, new Map([[rootFieldKey, [array]]]));
		const schema = new TreeStoredSchemaRepository();
		const forest = new ChunkedForest(
			roots,
			schema,
			makeTreeChunker(schema, defaultSchemaPolicy, defaultIncrementalEncodingPolicy),
		);

		assert.deepEqual(getChunkCounts(forest), {
			totalChunkCount: 6,
			uniformChunkCount: 2,
			basicChunkCount: 2,
			sequenceChunkCount: 2,
			// The array node, the leaf, and 6 nodes for each of the 2 occurrences of the uniform chunk.
			nodeCount: 14,
		});
	});
});
