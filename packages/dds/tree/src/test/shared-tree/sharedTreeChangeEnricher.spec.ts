/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	type DetachedNodeRange,
	type FieldKey,
	type TreeChunk,
	EmptyKey,
	TreeStoredSchemaRepository,
	aboveRootPlaceholder,
	makeAnonChange,
	makeDetachedFieldIndex,
	mapCursorField,
	rootFieldKey,
} from "../../core/index.js";
import {
	FieldKinds,
	NodeMoveType,
	defaultIncrementalEncodingPolicy,
	defaultSchemaPolicy,
	makeTreeChunker,
} from "../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { BasicChunk } from "../../feature-libraries/chunked-forest/basicChunk.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ChunkedForest } from "../../feature-libraries/chunked-forest/chunkedForest.js";
import {
	TreeShape,
	UniformChunk,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../feature-libraries/chunked-forest/uniformChunk.js";
import { JsonAsTree } from "../../jsonDomainSchema.js";
import {
	SharedTreeChangeEnricher,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/sharedTreeChangeEnricher.js";
import type {
	SharedTreeChange,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../shared-tree/sharedTreeChangeTypes.js";
import { numberSchema } from "../../simple-tree/index.js";
import { brand } from "../../util/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { defaultFamily } from "../feature-libraries/default-field-kinds/defaultChangesetUtil.js";
// eslint-disable-next-line import-x/no-internal-modules
import { Change } from "../feature-libraries/modular-schema/modularChangesetUtil.js";
// eslint-disable-next-line import-x/no-internal-modules
import { MarkMaker } from "../feature-libraries/sequence-field/testEdits.js";
import { cursorToJsonObject } from "../json/index.js";
import { jsonSequenceRootSchema } from "../sequenceRootUtils.js";
import { chunkToMapTreeField } from "../utils.js";

function changeWithRelevantRoots(ranges: readonly DetachedNodeRange[]): SharedTreeChange {
	const innerChange = Change.empty();
	for (const { id, count } of ranges) {
		innerChange.crossFieldKeys.set(
			{ revision: id.major, localId: brand(id.minor), target: NodeMoveType.Attach },
			count,
			{ nodeId: undefined, field: rootFieldKey },
		);
	}
	return { changes: [{ type: "data", innerChange }] };
}

function forestWithDetachedField(
	schema: TreeStoredSchemaRepository,
	field: FieldKey,
	chunk: TreeChunk,
): ChunkedForest {
	return new ChunkedForest(
		new BasicChunk(aboveRootPlaceholder, new Map([[field, [chunk]]])),
		schema,
		makeTreeChunker(schema, defaultSchemaPolicy, defaultIncrementalEncodingPolicy),
	);
}

describe("SharedTreeChangeEnricher", () => {
	function setup(values: number[], gap?: { start: number; end: number }) {
		const schema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
		const index = makeDetachedFieldIndex("");
		const root = index.createRange(
			{ minor: 10 },
			undefined,
			values.length + (gap === undefined ? 0 : gap.end - gap.start),
		);
		if (gap !== undefined) {
			index.deleteRange(root, gap);
		}
		const shape = new TreeShape(brand(numberSchema.identifier), true, []);
		const chunk = new UniformChunk(shape.withTopLevelLength(values.length), values);
		const forest = forestWithDetachedField(schema, index.toFieldKey(root), chunk);
		let refreshersAdded = 0;
		const enricher = new SharedTreeChangeEnricher(
			forest,
			index,
			schema,
			undefined,
			undefined,
			() => refreshersAdded++,
		);
		return { enricher, chunk, forest, index, refreshersAdded: () => refreshersAdded };
	}

	for (const count of [8, 65_536]) {
		it(`retrieves ${count} consecutive nodes as one compact refresher`, () => {
			const { enricher, chunk, refreshersAdded } = setup(
				Array.from({ length: count }, (_, i) => i),
			);
			const updated = enricher.enrich(changeWithRelevantRoots([{ id: { minor: 10 }, count }]));
			const change = updated.changes[0];
			assert(change.type === "data");
			assert.equal(change.innerChange.refreshers?.size, 1);
			const refresher = change.innerChange.refreshers.get([undefined, brand(10)]);
			assert.equal(refresher, chunk);
			assert.equal(refreshersAdded(), 1);
			assert.equal(chunk.isShared(), true);
			refresher?.referenceRemoved();
			assert.equal(chunk.isShared(), false);
		});
	}

	it("extracts a partial range at its node index without degrading uniform chunks", () => {
		const { enricher, chunk } = setup([0, 1, 2, 3, 4, 5]);
		const updated = enricher.enrich(
			changeWithRelevantRoots([{ id: { minor: 12 }, count: 2 }]),
		);
		const change = updated.changes[0];
		assert(change.type === "data");
		const refresher = change.innerChange.refreshers?.get([undefined, brand(12)]);
		assert(refresher instanceof UniformChunk);
		assert.deepEqual(refresher.values, [2, 3]);
		assert.equal(refresher.topLevelLength, 2);
		refresher.referenceRemoved();
		assert.equal(refresher.isUnreferenced(), true);
		assert.equal(chunk.isShared(), false);
		assert.deepEqual(chunk.values, [0, 1, 2, 3, 4, 5]);
	});

	it("keeps nonconsecutive detached node IDs in one forest field separate", () => {
		const { enricher, chunk, refreshersAdded } = setup([0, 3, 4], { start: 1, end: 3 });
		const updated = enricher.enrich(
			changeWithRelevantRoots([
				{ id: { minor: 10 }, count: 1 },
				{ id: { minor: 13 }, count: 2 },
			]),
		);
		const change = updated.changes[0];
		assert(change.type === "data");
		assert.deepEqual(
			change.innerChange.refreshers
				?.toArray()
				.map(([id, refresher]) => [
					id,
					chunkToMapTreeField(refresher).map((node) => node.value),
				]),
			[
				[[undefined, 10], [0]],
				[
					[undefined, 13],
					[3, 4],
				],
			],
		);
		assert.equal(refreshersAdded(), 2);
		for (const refresher of change.innerChange.refreshers?.values() ?? []) {
			refresher.referenceRemoved();
		}
		assert.equal(chunk.isShared(), false);
	});

	it("continues after a missing prefix in a later data change", () => {
		const { enricher, refreshersAdded } = setup([0, 3, 4], { start: 1, end: 3 });
		const updated = enricher.enrich({
			changes: [
				...changeWithRelevantRoots([]).changes,
				...changeWithRelevantRoots([{ id: { minor: 11 }, count: 4 }]).changes,
			],
		});
		const change = updated.changes[1];
		assert(change.type === "data");
		assert.deepEqual(
			change.innerChange.refreshers
				?.toArray()
				.map(([id, refresher]) => [
					id,
					chunkToMapTreeField(refresher).map((node) => node.value),
				]),
			[
				[
					[undefined, 13],
					[3, 4],
				],
			],
		);
		assert.equal(refreshersAdded(), 1);
		for (const refresher of change.innerChange.refreshers?.values() ?? []) {
			refresher.referenceRemoved();
		}
	});

	it("does not ignore missing required content", () => {
		const { enricher } = setup([0, 3, 4], { start: 1, end: 3 });
		assert.throws(() =>
			enricher.enrich(changeWithRelevantRoots([{ id: { minor: 11 }, count: 4 }])),
		);
	});

	for (const allowGroupedDetaches of [false, true]) {
		for (const cycle of [false, true]) {
			it(`queries surviving ranges immediately after grouped replay (cycle: ${cycle}, policy: ${allowGroupedDetaches})`, () => {
				const schema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
				const index = makeDetachedFieldIndex("");
				const root = index.createRange({ minor: 10 }, undefined, 4);
				const leaf = new TreeShape(brand(numberSchema.identifier), true, []);
				const array = new TreeShape(brand(JsonAsTree.Array.identifier), false, [
					[EmptyKey, leaf, 1],
				]);
				const chunk = new UniformChunk(array.withTopLevelLength(4), [0, 1, 2, 3]);
				const forest = forestWithDetachedField(schema, index.toFieldKey(root), chunk);
				const enricher = new SharedTreeChangeEnricher(
					forest,
					index,
					schema,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					allowGroupedDetaches,
				);
				const replay = Change.build({
					family: defaultFamily,
					roots: [
						{
							detachId: { localId: brand(11) },
							change: Change.node(
								0,
								Change.field(EmptyKey, FieldKinds.sequence.identifier, [
									MarkMaker.revive(cycle ? 2 : 1, { localId: brand(10) }),
									...(cycle
										? [MarkMaker.skip(1), MarkMaker.revive(1, { localId: brand(12) })]
										: []),
								]),
							),
						},
					],
				});
				enricher.enqueueChange(
					makeAnonChange({ changes: [{ type: "data", innerChange: replay }] }),
				);

				const enriched = enricher.enrich({
					changes: [
						...changeWithRelevantRoots([]).changes,
						...changeWithRelevantRoots([{ id: { minor: 10 }, count: 4 }]).changes,
					],
				});
				const change = enriched.changes[1];
				assert(change.type === "data");
				assert.deepEqual(
					change.innerChange.refreshers
						?.toArray()
						.map(([id, refresher]) => [
							id,
							mapCursorField(refresher.cursor(), cursorToJsonObject),
						]),
					cycle
						? [[[undefined, 13], [[3]]]]
						: [
								[[undefined, 11], [[[0], 1]]],
								[
									[undefined, 12],
									[[2], [3]],
								],
							],
				);
				assert.deepEqual(
					[...index.ranges()].map(({ count }) => count),
					[4],
				);
				assert.deepEqual(mapCursorField(chunk.cursor(), cursorToJsonObject), [
					[0],
					[1],
					[2],
					[3],
				]);
				for (const refresher of change.innerChange.refreshers?.values() ?? []) {
					refresher.referenceRemoved();
				}
			});
		}
	}
});
