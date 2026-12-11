/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import { deepFreeze } from "@fluidframework/test-runtime-utils/internal";

import {
	type DeltaDetachedNodeChanges,
	type DeltaDetachedNodeId,
	type DeltaDetachedNodeRename,
	type DeltaFieldChanges,
	type DeltaMark,
	type DeltaRoot,
	type DeltaVisitor,
	type DetachedFieldIndex,
	type FieldKey,
	type MapTree,
	type RevisionTag,
	combineVisitors,
	createSourceValidationVisitor,
	makeDetachedFieldIndex,
	makeDetachedNodeId,
	visitDelta,
} from "../../../core/index.js";
import { mapTreeFromCursor } from "../../../feature-libraries/index.js";
import { brand } from "../../../util/index.js";
import {
	chunkFromJsonTrees,
	chunkToMapTreeField,
	mintRevisionTag,
	rootFromDeltaFieldMap,
	type DeltaParams,
} from "../../utils.js";

function visit(
	delta: DeltaRoot,
	visitor: DeltaVisitor,
	detachedFieldIndex?: DetachedFieldIndex,
	revision?: RevisionTag,
): void {
	deepFreeze(delta);
	visitDelta(delta, visitor, detachedFieldIndex ?? makeDetachedFieldIndex(""), revision);
}

/**
 * Creates separate singleton fields to match the visitor scripts in this suite.
 */
function createSingletonFields(
	index: DetachedFieldIndex,
	id: DeltaDetachedNodeId,
	count: number,
): void {
	for (let offset = 0; offset < count; offset++) {
		index.createRange(makeDetachedNodeId(id.major, id.minor + offset));
	}
}

type CallSignatures<T> = {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	[K in keyof T]: T[K] extends (...args: any) => any ? [K, ...Parameters<T[K]>] : never;
};
type PropType<T> = T[keyof T];
type VisitCall =
	| PropType<CallSignatures<Omit<DeltaVisitor, "create">>>
	| ["create", MapTree[], FieldKey];
type VisitScript = VisitCall[];

const visitorMethods: (keyof DeltaVisitor)[] = [
	"create",
	"destroy",
	"attach",
	"detach",
	"replace",
	"enterNode",
	"exitNode",
	"enterField",
	"exitField",
];

/**
 * Calls visitDelta on a DeltaRoot and checks that the result is as expected.
 *
 * @param delta - the root delta to visit
 * @param expected - the expected result of the call to visitDelta
 * @param detachedFieldIndex - an optional detached field index to get refresher data from
 * @param revision - an optional revision for the delta being visited
 */
function testDeltaVisit(
	delta: DeltaRoot,
	expected: Readonly<VisitScript>,
	detachedFieldIndex?: DetachedFieldIndex,
	revision?: RevisionTag,
): void {
	let callIndex = 0;
	const result: VisitScript = [];
	const makeChecker =
		(name: keyof DeltaVisitor) =>
		(...args: unknown[]) => {
			const call: VisitCall =
				name === "create"
					? ([
							name,
							(args as Parameters<DeltaVisitor["create"]>)[0].map(mapTreeFromCursor),
							args[1],
						] as VisitCall)
					: ([name, ...args] as VisitCall);
			result.push(call);
			// To break when the first off script event happens, enable this line:
			// assert.deepStrictEqual([name, ...args], expected[callIndex]);
			callIndex += 1;
		};
	const visitor: DeltaVisitor = {} as unknown as DeltaVisitor;
	for (const methodName of visitorMethods) {
		visitor[methodName] = makeChecker(methodName);
	}
	visit(
		delta,
		combineVisitors([createSourceValidationVisitor(), visitor]),
		detachedFieldIndex,
		revision,
	);
	assert.deepEqual(result, expected);
}

/**
 * Creates a DeltaRoot from the provided parameters and calls `testDeltaVisit` on the result.
 */
function testTreeVisit(
	marks: DeltaFieldChanges,
	expected: Readonly<VisitScript>,
	params?: DeltaParams,
): void {
	const { detachedFieldIndex, revision, global, rename, build, destroy } = params ?? {};
	const rootDelta = rootFromDeltaFieldMap(
		new Map([[rootKey, marks]]),
		global,
		rename,
		build,
		destroy,
	);
	testDeltaVisit(rootDelta, expected, detachedFieldIndex, revision);
}

const rootKey: FieldKey = brand("root");
const fooKey: FieldKey = brand("foo");
const barKey: FieldKey = brand("bar");
const chunkX = chunkFromJsonTrees(["X"]);
const chunkY = chunkFromJsonTrees(["Y"]);
const chunkXY = chunkFromJsonTrees(["X", "Y"]);
const mapTreeX = chunkToMapTreeField(chunkX);
const mapTreeY = chunkToMapTreeField(chunkY);
const field0: FieldKey = brand("-0");
const field1: FieldKey = brand("-1");
const field2: FieldKey = brand("-2");
const field3: FieldKey = brand("-3");
const field4: FieldKey = brand("-4");

describe("visitDelta", () => {
	it("empty delta", () => {
		testTreeVisit({ marks: [] }, [
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", rootKey],
			["exitField", rootKey],
		]);
	});
	it("insert root", () => {
		const index = makeDetachedFieldIndex("");
		const node = { minor: 42 };
		const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node }] };
		const delta: DeltaRoot = {
			build: [{ id: node, trees: chunkX }],
			fields: new Map([[rootKey, rootFieldDelta]]),
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", rootKey],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	it("throws on build of existing tree", () => {
		const index = makeDetachedFieldIndex("");
		const node = { minor: 42 };
		index.createRange(node);
		const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node }] };
		const delta: DeltaRoot = {
			build: [{ id: node, trees: chunkX }],
			fields: new Map([[rootKey, rootFieldDelta]]),
		};
		assert.throws(() => testDeltaVisit(delta, [], index));
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 0, index: 0, count: 1 }],
		);
	});
	it("insert child", () => {
		const index = makeDetachedFieldIndex("");
		const buildId = { minor: 42 };
		const rootFieldDelta: DeltaFieldChanges = {
			marks: [
				{
					count: 1,
					fields: new Map([[fooKey, { marks: [{ count: 1, attach: buildId }] }]]),
				},
			],
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		const delta: DeltaRoot = {
			build: [{ id: buildId, trees: chunkX }],
			fields: new Map([[rootKey, rootFieldDelta]]),
		};
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	for (const cycleOffset of [0, 1]) {
		// TODO: AB#89314: This test validates current behavior, but that behavior likely needs to change
		// to support correct handling of any changes that resurrect content previously made part of a cycle
		// (which can happen via undo/redo or from other concurrent edits).
		it(`finishes remaining edits before destroying a cycle (attachment offset: ${cycleOffset})`, () => {
			const index = makeDetachedFieldIndex("");
			for (let minor = 42; minor < 46; minor++) {
				index.createRange({ minor });
			}
			const cyclicField = cycleOffset === 0 ? field0 : field1;
			const incomingField = cycleOffset === 0 ? field1 : field0;
			const delta: DeltaRoot = {
				global: [
					{
						id: { minor: 42 + cycleOffset },
						fields: new Map([
							[
								fooKey,
								{
									marks: [
										{ count: 2, attach: { minor: 42 } },
										{
											count: 1,
											fields: new Map([
												[barKey, { marks: [{ count: 1, attach: { minor: 44 } }] }],
											]),
										},
									],
								},
							],
						]),
					},
				],
			};
			testDeltaVisit(
				delta,
				[
					["enterField", cyclicField],
					["enterNode", 0],
					["enterField", fooKey],
					["enterNode", 0],
					["enterField", barKey],
					["exitField", barKey],
					["exitNode", 0],
					["exitField", fooKey],
					["exitNode", 0],
					["exitField", cyclicField],
					["enterField", cyclicField],
					["enterNode", 0],
					["enterField", fooKey],
					["attach", incomingField, { start: 0, end: 1 }, 0],
					["enterNode", 1],
					["enterField", barKey],
					["attach", field2, { start: 0, end: 1 }, 0],
					["exitField", barKey],
					["exitNode", 1],
					["exitField", fooKey],
					["exitNode", 0],
					["exitField", cyclicField],
					["destroy", cyclicField, { start: 0, end: 1 }],
				],
				index,
			);
			assert.deepEqual(
				[...index.ranges()],
				[{ id: { minor: 45 }, root: 3, index: 0, count: 1 }],
			);
		});
	}

	it("remove root", () => {
		const index = makeDetachedFieldIndex("");
		const mark: DeltaMark = {
			count: 2,
			detach: { minor: 42 },
		};
		const marks = [{ count: 1 }, mark];
		testTreeVisit(
			{ marks },
			[
				["enterField", rootKey],
				["detach", { start: 1, end: 2 }, field0, { minor: 42 }, false],
				["detach", { start: 1, end: 2 }, field1, { minor: 43 }, false],
				["exitField", rootKey],
				["enterField", rootKey],
				["exitField", rootKey],
			],
			{
				detachedFieldIndex: index,
			},
		);
		assert.deepEqual(
			[...index.ranges()],
			[
				{ id: { minor: 42 }, root: 0, index: 0, count: 1 },
				{ id: { minor: 43 }, root: 1, index: 0, count: 1 },
			],
		);
	});
	it("remove child", () => {
		const index = makeDetachedFieldIndex("");
		const remove: DeltaMark = {
			count: 1,
			detach: { minor: 42 },
		};
		const mark: DeltaMark = {
			count: 1,
			fields: new Map([[fooKey, { marks: [{ count: 42 }, remove] }]]),
		};
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 42, end: 43 }, field0, { minor: 42 }, false],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
			// The attach pass has nothing to attach under the node, so it does not visit it.
			["enterField", rootKey],
			["exitField", rootKey],
		];
		testTreeVisit({ marks: [mark] }, expected, { detachedFieldIndex: index });
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 0, index: 0, count: 1 }],
		);
	});
	it("keeps a four-node detach as four singleton producer calls and fields", () => {
		const index = makeDetachedFieldIndex("");
		testTreeVisit(
			{ marks: [{ count: 4, detach: { minor: 42 } }] },
			[
				["enterField", rootKey],
				["detach", { start: 0, end: 1 }, field0, { minor: 42 }, false],
				["detach", { start: 0, end: 1 }, field1, { minor: 43 }, false],
				["detach", { start: 0, end: 1 }, field2, { minor: 44 }, false],
				["detach", { start: 0, end: 1 }, field3, { minor: 45 }, false],
				["exitField", rootKey],
				["enterField", rootKey],
				["exitField", rootKey],
			],
			{ detachedFieldIndex: index },
		);
		assert.deepEqual(
			[...index.ranges()],
			[
				{ id: { minor: 42 }, root: 0, index: 0, count: 1 },
				{ id: { minor: 43 }, root: 1, index: 0, count: 1 },
				{ id: { minor: 44 }, root: 2, index: 0, count: 1 },
				{ id: { minor: 45 }, root: 3, index: 0, count: 1 },
			],
		);
	});

	for (const operation of ["attach", "destroy"] as const) {
		it(`re-resolves grouped input locations during scalar ${operation}`, () => {
			const index = makeDetachedFieldIndex("");
			const root = index.createRange({ minor: 10 }, undefined, 5);
			const delta: DeltaRoot =
				operation === "attach"
					? {
							fields: new Map([[rootKey, { marks: [{ count: 3, attach: { minor: 11 } }] }]]),
						}
					: { destroy: [{ id: { minor: 11 }, count: 3 }] };
			const expected: VisitScript =
				operation === "attach"
					? [
							["enterField", rootKey],
							["exitField", rootKey],
							["enterField", rootKey],
							["attach", field0, { start: 1, end: 2 }, 0],
							["attach", field0, { start: 1, end: 2 }, 1],
							["attach", field0, { start: 1, end: 2 }, 2],
							["exitField", rootKey],
						]
					: [
							["destroy", field0, { start: 1, end: 2 }],
							["destroy", field0, { start: 1, end: 2 }],
							["destroy", field0, { start: 1, end: 2 }],
						];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual(index.getFieldRanges(root, { start: 0, end: 2 }), [
				{ id: { minor: 10 }, count: 1 },
				{ id: { minor: 14 }, count: 1 },
			]);
			assert.deepEqual(index.getLocation({ minor: 10 }), { root, index: 0 });
			assert.deepEqual(index.getLocation({ minor: 14 }), { root, index: 1 });
			for (const minor of [11, 12, 13]) {
				assert.equal(index.tryGetLocation({ minor }), undefined);
			}
		});
	}

	it("changes under insert", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const delta: DeltaRoot = {
			global: [
				{
					id: { minor: 43 },
					fields: new Map([[fooKey, { marks: [{ count: 42 }, moveOut, moveIn] }]]),
				},
			],
			build: [{ id: { minor: 43 }, trees: chunkX }],
			fields: new Map([[rootKey, { marks: [{ count: 1, attach: { minor: 43 } }] }]]),
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 42, end: 43 }, field1, moveId, false],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field1, { start: 0, end: 1 }, 42],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	it("move node to the right", () => {
		const index = makeDetachedFieldIndex("");
		// start with 0123 then move 1 so the order is 0213
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const marks = [{ count: 1 }, moveOut, { count: 1 }, moveIn];
		const expected: VisitScript = [
			["enterField", rootKey],
			["detach", { start: 1, end: 2 }, field0, moveId, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 2],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual([...index.ranges()], []);
	});
	it("move children to the left", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 2,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 2,
			attach: moveId,
		};
		const modify: DeltaMark = {
			count: 1,
			fields: new Map([[fooKey, { marks: [{ count: 2 }, moveIn, { count: 3 }, moveOut] }]]),
		};
		const marks = [modify];
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 5, end: 6 }, field0, { minor: 1 }, false],
			["detach", { start: 5, end: 6 }, field1, { minor: 2 }, false],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 2],
			["attach", field1, { start: 0, end: 1 }, 3],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual([...index.ranges()], []);
	});
	it("move cousins", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const modify: DeltaMark = {
			count: 1,
			fields: new Map([
				[fooKey, { marks: [moveIn] }],
				[barKey, { marks: [moveOut] }],
			]),
		};
		const marks = [modify];
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["exitField", fooKey],
			["enterField", barKey],
			["detach", { start: 0, end: 1 }, field0, moveId, false],
			["exitField", barKey],
			["exitNode", 0],
			["exitField", rootKey],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["enterField", barKey],
			["exitField", barKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual([...index.ranges()], []);
	});
	it("changes under remove", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const remove: DeltaMark = {
			detach: { minor: 42 },
			count: 1,
			fields: new Map([[fooKey, { marks: [moveOut, moveIn] }]]),
		};
		const marks = [remove];
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field0, moveId, false],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field1, { minor: 42 }, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", field1],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field1],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 1, index: 0, count: 1 }],
		);
	});
	it("changes under destroy", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 42 };
		index.createRange(node1);
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const nested: DeltaDetachedNodeChanges = {
			id: node1,
			fields: new Map([[fooKey, { marks: [moveOut, moveIn] }]]),
		};
		const delta: DeltaRoot = {
			global: [nested],
			destroy: [{ id: node1, count: 1 }],
		};
		const expected: VisitScript = [
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
			["destroy", field0, { start: 0, end: 1 }],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	it("destroy (root level)", () => {
		const index = makeDetachedFieldIndex("");
		const id = { minor: 42 };
		createSingletonFields(index, id, 2);
		const delta: DeltaRoot = {
			destroy: [{ id, count: 2 }],
		};
		const expected: VisitScript = [
			["destroy", field0, { start: 0, end: 1 }],
			["destroy", field1, { start: 0, end: 1 }],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	it("build-rename-destroy (field level)", () => {
		const index = makeDetachedFieldIndex("");
		const buildId = { minor: 42 };
		const detachId = { minor: 43 };
		const delta: DeltaRoot = {
			rename: [{ oldId: buildId, newId: detachId, count: 1 }],
			build: [{ id: buildId, trees: chunkX }],
			destroy: [{ id: detachId, count: 1 }],
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field1, detachId, false],
			["exitField", field0],
			["destroy", field1, { start: 0, end: 1 }],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});
	it("changes under move-out", () => {
		const index = makeDetachedFieldIndex("");
		const moveId1 = { minor: 1 };
		const moveId2 = { minor: 2 };
		const moveIn1: DeltaMark = {
			count: 1,
			attach: moveId1,
		};
		const moveOut2: DeltaMark = {
			count: 1,
			detach: moveId2,
		};
		const moveIn2: DeltaMark = {
			count: 1,
			attach: moveId2,
		};
		const moveOut1: DeltaMark = {
			count: 1,
			detach: moveId1,
			fields: new Map([[fooKey, { marks: [moveOut2, moveIn2] }]]),
		};
		const marks = [moveOut1, moveIn1];
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field0, moveId2, false],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field1, moveId1, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual([...index.ranges()], []);
	});

	it("changes under move-out of range", () => {
		const index = makeDetachedFieldIndex("");
		const buildId = { minor: 1 };
		const moveId = { minor: 2 };

		const attach: DeltaMark = { count: 1, attach: buildId };
		const moveIn: DeltaMark = {
			count: 2,
			attach: moveId,
		};

		const moveOut1: DeltaMark = {
			count: 1,
			detach: moveId,
		};

		const moveOut2: DeltaMark = {
			count: 1,
			detach: { minor: 3 },
			fields: new Map([[fooKey, { marks: [attach] }]]),
		};

		const fieldChanges: DeltaFieldChanges = { marks: [moveOut1, moveOut2, moveIn] };

		const delta: DeltaRoot = {
			build: [{ id: buildId, trees: chunkX }],
			fields: new Map([[rootKey, fieldChanges]]),
		};

		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["enterNode", 0],
			["enterField", fooKey],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field2, { minor: 3 }, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["attach", field2, { start: 0, end: 1 }, 1],
			["enterNode", 1],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 1],
			["exitField", rootKey],
		];

		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], []);
	});

	it("replace nodes", () => {
		const buildId = { minor: 0 };

		const replace: DeltaMark = {
			count: 2,
			detach: { minor: 2 },
			attach: buildId,
		};

		const fieldChanges: DeltaFieldChanges = { marks: [replace] };
		const delta: DeltaRoot = {
			build: [{ id: buildId, trees: chunkXY }],
			fields: new Map([[rootKey, fieldChanges]]),
		};

		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["create", mapTreeY, field1],
			["enterField", rootKey],
			["replace", field0, { start: 0, end: 1 }, { start: 0, end: 1 }, field2, { minor: 2 }],
			["replace", field1, { start: 0, end: 1 }, { start: 1, end: 2 }, field3, { minor: 3 }],
			["exitField", rootKey],
		];

		const index = makeDetachedFieldIndex("");
		testDeltaVisit(delta, expected, index);
		assert.deepEqual(
			[...index.ranges()],
			[
				{ id: { minor: 2 }, root: 2, index: 0, count: 1 },
				{ id: { minor: 3 }, root: 3, index: 0, count: 1 },
			],
		);
	});
	it("skips completed replacement fields while visiting pending sibling fields", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkXY }],
			fields: new Map([
				[
					rootKey,
					{
						marks: [
							{
								count: 1,
								fields: new Map([
									[
										fooKey,
										{
											marks: [
												{ count: 2 },
												{ count: 1, detach: { minor: 2 }, attach: { minor: 0 } },
												{ count: 1, detach: { minor: 3 } },
											],
										},
									],
									[barKey, { marks: [{ count: 1, attach: { minor: 1 } }] }],
								]),
							},
						],
					},
				],
			]),
		};
		testDeltaVisit(delta, [
			["create", mapTreeX, field0],
			["create", mapTreeY, field1],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["replace", field0, { start: 0, end: 1 }, { start: 2, end: 3 }, field2, { minor: 2 }],
			["detach", { start: 3, end: 4 }, field3, { minor: 3 }, false],
			["exitField", fooKey],
			["enterField", barKey],
			["exitField", barKey],
			["exitNode", 0],
			["exitField", rootKey],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", barKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", barKey],
			["exitNode", 0],
			["exitField", rootKey],
		]);
	});

	it("makes replacement output available to an earlier attach", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkX }],
			fields: new Map([
				[
					rootKey,
					{
						marks: [
							{ count: 1, attach: { minor: 1 } },
							{ count: 1, detach: { minor: 1 }, attach: { minor: 0 } },
						],
					},
				],
			]),
		};
		const index = makeDetachedFieldIndex("");
		testDeltaVisit(
			delta,
			[
				["create", mapTreeX, field0],
				["enterField", rootKey],
				["replace", field0, { start: 0, end: 1 }, { start: 0, end: 1 }, field1, { minor: 1 }],
				["exitField", rootKey],
				["enterField", rootKey],
				["attach", field1, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			],
			index,
		);
		assert.deepEqual([...index.ranges()], []);
	});

	it("visits only nodes with something to attach under them in the attach pass", () => {
		const replace1: DeltaMark = { count: 1, detach: { minor: 2 }, attach: { minor: 0 } };
		const insert: DeltaMark = { count: 1, attach: { minor: 1 } };
		const replace2: DeltaMark = { count: 1, detach: { minor: 4 }, attach: { minor: 3 } };
		const delta: DeltaRoot = {
			build: [
				{ id: { minor: 0 }, trees: chunkX },
				{ id: { minor: 1 }, trees: chunkY },
				{ id: { minor: 3 }, trees: chunkX },
			],
			fields: new Map([
				[
					rootKey,
					{
						marks: [
							{
								count: 1,
								fields: new Map([[fooKey, { marks: [{ count: 1 }, replace1] }]]),
							},
							{ count: 1, fields: new Map([[fooKey, { marks: [insert, replace2] }]]) },
						],
					},
				],
			]),
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["create", mapTreeY, field1],
			["create", mapTreeX, field2],
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["replace", field0, { start: 0, end: 1 }, { start: 1, end: 2 }, field3, { minor: 2 }],
			["exitField", fooKey],
			["exitNode", 0],
			["enterNode", 1],
			["enterField", fooKey],
			["replace", field2, { start: 0, end: 1 }, { start: 0, end: 1 }, field4, { minor: 4 }],
			["exitField", fooKey],
			["exitNode", 1],
			["exitField", rootKey],
			// Only the node with an insert under it is visited by the attach pass.
			["enterField", rootKey],
			["enterNode", 1],
			["enterField", fooKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 1],
			["exitField", rootKey],
		];

		const index = makeDetachedFieldIndex("");
		testDeltaVisit(delta, expected, index);
		assert.deepEqual(
			[...index.ranges()].map(({ id }) => id.minor),
			[2, 4],
		);
	});
	it("does not visit a moved node in the attach pass when nothing is attached under it", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const removeId = { minor: 2 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
			fields: new Map([[fooKey, { marks: [{ count: 1, detach: removeId }] }]]),
		};
		const moveIn: DeltaMark = { count: 1, attach: moveId };
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field0, removeId, false],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field1, { start: 0, end: 1 }, 1],
			["exitField", rootKey],
		];
		testTreeVisit({ marks: [moveOut, { count: 1 }, moveIn] }, expected, {
			detachedFieldIndex: index,
		});
		assert.deepEqual(
			[...index.ranges()].map(({ id, count }) => ({ id, count })),
			[{ id: removeId, count: 1 }],
		);
	});
	it("keeps indexes aligned around replacements in both passes", () => {
		const delta: DeltaRoot = {
			build: [
				{ id: { minor: 0 }, trees: chunkXY },
				{ id: { minor: 4 }, trees: chunkX },
			],
			fields: new Map([
				[
					rootKey,
					{
						marks: [
							{ count: 1, attach: { minor: 1 } },
							{ count: 1, detach: { minor: 2 }, attach: { minor: 0 } },
							{ count: 1, detach: { minor: 3 } },
							{
								count: 1,
								fields: new Map([[fooKey, { marks: [{ count: 1, attach: { minor: 4 } }] }]]),
							},
						],
					},
				],
			]),
		};
		testDeltaVisit(delta, [
			["create", mapTreeX, field0],
			["create", mapTreeY, field1],
			["create", mapTreeX, field2],
			["enterField", rootKey],
			["replace", field0, { start: 0, end: 1 }, { start: 0, end: 1 }, field3, { minor: 2 }],
			["detach", { start: 1, end: 2 }, field4, { minor: 3 }, false],
			["enterNode", 1],
			["enterField", fooKey],
			["exitField", fooKey],
			["exitNode", 1],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["enterNode", 2],
			["enterField", fooKey],
			["attach", field2, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 2],
			["exitField", rootKey],
		]);
	});

	it("does not partially replace a range with an unavailable incoming root", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkX }],
			fields: new Map([
				[
					rootKey,
					{
						marks: [
							{ count: 2, detach: { minor: 2 }, attach: { minor: 0 } },
							{ count: 1, detach: { minor: 1 } },
						],
					},
				],
			]),
		};
		testDeltaVisit(delta, [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["detach", { start: 0, end: 1 }, field1, { minor: 2 }, true],
			["detach", { start: 0, end: 1 }, field2, { minor: 3 }, true],
			["detach", { start: 0, end: 1 }, field3, { minor: 1 }, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["attach", field3, { start: 0, end: 1 }, 1],
			["exitField", rootKey],
		]);
	});
	it("keeps replacement split when the incoming root has pending global changes", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkX }],
			global: [{ id: { minor: 0 }, fields: new Map([[fooKey, { marks: [] }]]) }],
			fields: new Map([
				[rootKey, { marks: [{ count: 1, detach: { minor: 1 }, attach: { minor: 0 } }] }],
			]),
		};
		testDeltaVisit(delta, [
			["create", mapTreeX, field0],
			["enterField", rootKey],
			["detach", { start: 0, end: 1 }, field1, { minor: 1 }, true],
			["exitField", rootKey],
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			// The global changes have nothing to attach, so the attach pass does not visit the node.
			["exitField", rootKey],
		]);
	});
	it("keeps replacement split when outgoing content is renamed", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkX }],
			rename: [{ count: 1, oldId: { minor: 1 }, newId: { minor: 2 } }],
			fields: new Map([
				[rootKey, { marks: [{ count: 1, detach: { minor: 1 }, attach: { minor: 0 } }] }],
			]),
		};
		const index = makeDetachedFieldIndex("");
		testDeltaVisit(
			delta,
			[
				["create", mapTreeX, field0],
				["enterField", rootKey],
				["detach", { start: 0, end: 1 }, field1, { minor: 1 }, true],
				["exitField", rootKey],
				["enterField", field1],
				["detach", { start: 0, end: 1 }, field2, { minor: 2 }, false],
				["exitField", field1],
				["enterField", rootKey],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			],
			index,
		);
		assert.deepEqual([...index.ranges()], [{ id: { minor: 2 }, root: 2, index: 0, count: 1 }]);
	});
	it("destroys outgoing content after a combined replacement", () => {
		const delta: DeltaRoot = {
			build: [{ id: { minor: 0 }, trees: chunkX }],
			destroy: [{ id: { minor: 1 }, count: 1 }],
			fields: new Map([
				[rootKey, { marks: [{ count: 1, detach: { minor: 1 }, attach: { minor: 0 } }] }],
			]),
		};
		const index = makeDetachedFieldIndex("");
		testDeltaVisit(
			delta,
			[
				["create", mapTreeX, field0],
				["enterField", rootKey],
				["replace", field0, { start: 0, end: 1 }, { start: 0, end: 1 }, field1, { minor: 1 }],
				["exitField", rootKey],
				["destroy", field1, { start: 0, end: 1 }],
			],
			index,
		);
		assert.deepEqual([...index.ranges()], []);
	});

	it("changes under replaced node", () => {
		const index = makeDetachedFieldIndex("");
		const moveId1 = { minor: 1 };
		const moveId2 = { minor: 2 };
		const moveOut2: DeltaMark = {
			count: 1,
			detach: moveId2,
		};
		const moveOut1: DeltaMark = {
			count: 1,
			detach: moveId1,
		};
		const moveIn2: DeltaMark = {
			count: 1,
			attach: moveId2,
		};
		const replace: DeltaMark = {
			count: 1,
			detach: { minor: 42 },
			attach: moveId1,
			fields: new Map([[fooKey, { marks: [moveOut2, moveIn2] }]]),
		};
		const marks = [replace, moveOut1];
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field0, moveId2, false],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field1, { minor: 42 }, true],
			["detach", { start: 0, end: 1 }, field2, moveId1, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field2, { start: 0, end: 1 }, 0],
			["exitField", rootKey],
			["enterField", field1],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field1],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 1, index: 0, count: 1 }],
		);
	});

	it("changes under replacement node", () => {
		const index = makeDetachedFieldIndex("");
		const moveId1 = { minor: 1 };
		const moveId2 = { minor: 2 };
		const moveOut2: DeltaMark = {
			count: 1,
			detach: moveId2,
		};
		const moveIn2: DeltaMark = {
			count: 1,
			attach: moveId2,
		};
		const moveOut1: DeltaMark = {
			count: 1,
			detach: moveId1,
			fields: new Map([[fooKey, { marks: [moveOut2, moveIn2] }]]),
		};
		const replace: DeltaMark = {
			count: 1,
			detach: { minor: 42 },
			attach: moveId1,
		};
		const marks = [replace, moveOut1];
		const expected: VisitScript = [
			["enterField", rootKey],
			["detach", { start: 0, end: 1 }, field0, { minor: 42 }, true],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field1, moveId2, false],
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field2, moveId1, false],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field2, { start: 0, end: 1 }, 0],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 0, index: 0, count: 1 }],
		);
	});
	it("transient insert", () => {
		const index = makeDetachedFieldIndex("");
		const delta: DeltaRoot = {
			build: [{ id: { minor: 42 }, trees: chunkX }],
			rename: [{ oldId: { minor: 42 }, count: 1, newId: { minor: 43 } }],
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0],
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field1, { minor: 43 }, false],
			["exitField", field0],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 43 }, root: 1, index: 0, count: 1 }],
		);
	});
	it("changes under transient", () => {
		const index = makeDetachedFieldIndex("");
		const moveId = { minor: 1 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const buildId = { minor: 42 };
		const detachId = { minor: 43 };
		const delta: DeltaRoot = {
			build: [{ id: buildId, trees: chunkX }],
			global: [{ id: buildId, fields: new Map([[barKey, { marks: [moveOut, moveIn] }]]) }],
			rename: [{ oldId: buildId, count: 1, newId: detachId }],
		};
		const expected: VisitScript = [
			["create", mapTreeX, field0], // field0: buildId
			["enterField", field0],
			["enterNode", 0],
			["enterField", barKey],
			["detach", { start: 0, end: 1 }, field1, moveId, false], // field1: moveId
			["exitField", barKey],
			["exitNode", 0],
			["exitField", field0],
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field2, detachId, false], // field2: detachId
			["exitField", field0],
			["enterField", field2],
			["enterNode", 0],
			["enterField", barKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", barKey],
			["exitNode", 0],
			["exitField", field2],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], [{ id: detachId, root: 2, index: 0, count: 1 }]);
	});
	it("restore", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const restore: DeltaMark = {
			count: 1,
			attach: node1,
		};
		const marks = [restore];
		const expected: VisitScript = [
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", rootKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index });
		assert.deepEqual([...index.ranges()], []);
	});
	it("move removed node", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const moveId = { minor: 2 };
		const rename: DeltaDetachedNodeRename = {
			count: 1,
			oldId: node1,
			newId: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const marks = [moveIn];
		const expected: VisitScript = [
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["exitField", field0],
			["enterField", rootKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", rootKey],
		];
		testTreeVisit({ marks }, expected, { detachedFieldIndex: index, rename: [rename] });
		assert.deepEqual([...index.ranges()], []);
	});
	it("changes under removed node", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const moveId = { minor: 2 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId,
		};
		const moveIn: DeltaMark = {
			count: 1,
			attach: moveId,
		};
		const modify: DeltaDetachedNodeChanges = {
			id: { minor: 1 },
			fields: new Map([[fooKey, { marks: [moveOut, moveIn] }]]),
		};
		const delta = { global: [modify] };
		const expected: VisitScript = [
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
			["enterField", field0],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field1, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field0],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], [{ id: { minor: 1 }, root: 0, index: 0, count: 1 }]);
	});
	it("changes under transient move-in", () => {
		const index = makeDetachedFieldIndex("");
		const moveId1 = { minor: 1 };
		const moveId2 = { minor: 2 };
		const detachId = { minor: 42 };
		const moveOut: DeltaMark = {
			count: 1,
			detach: moveId1,
			fields: new Map([
				[
					fooKey,
					{
						marks: [
							{ count: 1, detach: moveId2 },
							{ count: 1, attach: moveId2 },
						],
					},
				],
			]),
		};
		const moveIn: DeltaDetachedNodeRename = {
			count: 1,
			oldId: moveId1,
			newId: detachId,
		};
		const delta: DeltaRoot = {
			fields: new Map([[rootKey, { marks: [moveOut] }]]),
			rename: [moveIn],
		};
		const expected: VisitScript = [
			["enterField", rootKey],
			["enterNode", 0],
			["enterField", fooKey],
			["detach", { start: 0, end: 1 }, field0, moveId2, false], // field0: moveId2
			["exitField", fooKey],
			["exitNode", 0],
			["detach", { start: 0, end: 1 }, field1, moveId1, false], // field1: moveId1
			["exitField", rootKey],
			["enterField", field1],
			["detach", { start: 0, end: 1 }, field2, detachId, false], // field2: detachId
			["exitField", field1],
			["enterField", rootKey],
			["exitField", rootKey],
			["enterField", field2],
			["enterNode", 0],
			["enterField", fooKey],
			["attach", field0, { start: 0, end: 1 }, 0],
			["exitField", fooKey],
			["exitNode", 0],
			["exitField", field2],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual([...index.ranges()], [{ id: detachId, root: 2, index: 0, count: 1 }]);
	});
	it("transient restore", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const restore: DeltaDetachedNodeRename = {
			count: 1,
			oldId: node1,
			newId: { minor: 42 },
		};
		const delta = { rename: [restore] };
		const expected: VisitScript = [
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field1, { minor: 42 }, false],
			["exitField", field0],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual(
			[...index.ranges()],
			[{ id: { minor: 42 }, root: 1, index: 0, count: 1 }],
		);
	});
	it("update detached node", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const buildId = { minor: 2 };
		const detachId = { minor: 42 };
		const renameOldNode: DeltaDetachedNodeRename = {
			count: 1,
			oldId: node1,
			newId: detachId,
		};
		const renameNewNode: DeltaDetachedNodeRename = {
			count: 1,
			oldId: buildId,
			newId: node1,
		};
		const delta = {
			build: [{ id: buildId, trees: chunkX }],
			rename: [renameOldNode, renameNewNode],
		};
		const expected: VisitScript = [
			["create", mapTreeX, field1], // field1: buildId
			["enterField", field0], // field0: node1
			["detach", { start: 0, end: 1 }, field2, detachId, false], // field2: detachId
			["exitField", field0],
			["enterField", field1],
			["detach", { start: 0, end: 1 }, field3, node1, false], // field3: node1
			["exitField", field1],
		];
		testDeltaVisit(delta, expected, index);
		assert.deepEqual(
			[...index.ranges()],
			[
				{ id: detachId, root: 2, index: 0, count: 1 },
				{ id: node1, root: 3, index: 0, count: 1 },
			],
		);
	});

	describe("refreshers", () => {
		it("for restores at the root", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node }] };
			const delta: DeltaRoot = {
				refreshers: [{ id: node, trees: chunkX }],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			const expected: VisitScript = [
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", rootKey],
				["create", mapTreeX, field0],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});

		it("for restores under a child", () => {
			const index = makeDetachedFieldIndex("");
			const buildId = { minor: 42 };
			const rootFieldDelta: DeltaFieldChanges = {
				marks: [
					{
						count: 1,
						fields: new Map([[fooKey, { marks: [{ count: 1, attach: buildId }] }]]),
					},
				],
			};
			const expected: VisitScript = [
				["enterField", rootKey],
				["enterNode", 0],
				["enterField", fooKey],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", rootKey],
				["enterField", rootKey],
				["enterNode", 0],
				["enterField", fooKey],
				["create", mapTreeX, field0],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", rootKey],
			];
			const delta: DeltaRoot = {
				refreshers: [{ id: buildId, trees: chunkX }],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});

		it("for partial restores", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			const rootFieldDelta: DeltaFieldChanges = {
				marks: [{ count: 1, attach: { minor: 43 } }],
			};
			const delta: DeltaRoot = {
				refreshers: [{ id: node, trees: chunkXY }],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			const expected: VisitScript = [
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", rootKey],
				["create", mapTreeY, field0],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});

		it("for changes to detached trees", () => {
			const index = makeDetachedFieldIndex("");
			const refresherId = { minor: 42 };
			const buildId = { minor: 43 };
			const expected: VisitScript = [
				["create", mapTreeX, field0],
				["create", mapTreeX, field1],
				["enterField", field1],
				["enterNode", 0],
				["enterField", fooKey],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", field1],
				["enterField", field1],
				["enterNode", 0],
				["enterField", fooKey],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", field1],
			];
			const delta: DeltaRoot = {
				global: [
					{
						id: refresherId,
						fields: new Map([[fooKey, { marks: [{ count: 1, attach: buildId }] }]]),
					},
				],
				refreshers: [{ id: refresherId, trees: chunkX }],
				build: [{ id: buildId, trees: chunkX }],
				// TODO the global was in this so it might've changed the expected value
				// fields: new Map([[rootKey, rootFieldDelta]]),
			};
			testDeltaVisit(delta, expected, index);
		});
	});

	it("creates refreshers and updates latest revision for root transfers", () => {
		const index = makeDetachedFieldIndex("");
		const node1 = { minor: 1 };
		index.createRange(node1);
		const moveId = { minor: 2 };
		const rename: DeltaDetachedNodeRename = {
			count: 1,
			oldId: node1,
			newId: moveId,
		};
		const delta = {
			refreshers: [{ id: node1, trees: chunkX }],
			rename: [rename],
		};
		const expected: VisitScript = [
			["enterField", field0],
			["detach", { start: 0, end: 1 }, field1, moveId, false],
			["exitField", field0],
		];
		const revision = mintRevisionTag();
		testDeltaVisit(delta, expected, index, revision);
		const iteratorResult = index.ranges()[Symbol.iterator]().next();
		assert.equal(iteratorResult.done, false);
		assert.deepEqual(iteratorResult.value.id, moveId);
		assert.equal(iteratorResult.value.latestRelevantRevision, revision);
	});

	describe("updates latest revision", () => {
		it("when building a detached tree", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			const delta: DeltaRoot = {
				build: [{ id: node, trees: chunkX }],
			};
			const expected: VisitScript = [["create", mapTreeX, field0]];
			const revision = mintRevisionTag();
			testDeltaVisit(delta, expected, index, revision);
			assert.deepEqual(
				[...index.ranges()],
				[{ id: node, root: 0, index: 0, count: 1, latestRelevantRevision: revision }],
			);
		});

		it("when applying changes to detached trees", () => {
			const index = makeDetachedFieldIndex("");
			const node1 = { minor: 1 };
			index.createRange(node1);
			const moveId = { minor: 2 };
			const moveOut: DeltaMark = {
				count: 1,
				detach: moveId,
			};
			const moveIn: DeltaMark = {
				count: 1,
				attach: moveId,
			};
			const modify: DeltaDetachedNodeChanges = {
				id: node1,
				fields: new Map([[fooKey, { marks: [moveOut, moveIn] }]]),
			};
			const global = [modify];
			const expected: VisitScript = [
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", field0],
				["enterNode", 0],
				["enterField", fooKey],
				["detach", { start: 0, end: 1 }, field1, moveId, false],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", field0],
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", field0],
				["enterNode", 0],
				["enterField", fooKey],
				["attach", field1, { start: 0, end: 1 }, 0],
				["exitField", fooKey],
				["exitNode", 0],
				["exitField", field0],
			];
			const revision = mintRevisionTag();
			testTreeVisit({ marks: [] }, expected, { detachedFieldIndex: index, revision, global });
			assert.deepEqual(
				[...index.ranges()],
				[{ id: node1, root: 0, index: 0, count: 1, latestRelevantRevision: revision }],
			);
		});

		it("for detached trees created during replaces", () => {
			const buildId = { minor: 0 };

			const replace: DeltaMark = {
				count: 2,
				detach: { minor: 2 },
				attach: buildId,
			};

			const rootChanges: DeltaFieldChanges = { marks: [replace] };
			const delta: DeltaRoot = {
				build: [{ id: buildId, trees: chunkXY }],
				fields: new Map([[rootKey, rootChanges]]),
			};

			const expected: VisitScript = [
				["create", mapTreeX, field0],
				["create", mapTreeY, field1],
				["enterField", rootKey],
				["replace", field0, { start: 0, end: 1 }, { start: 0, end: 1 }, field2, { minor: 2 }],
				["replace", field1, { start: 0, end: 1 }, { start: 1, end: 2 }, field3, { minor: 3 }],
				["exitField", rootKey],
			];

			const revision = mintRevisionTag();
			const index = makeDetachedFieldIndex("");
			testDeltaVisit(delta, expected, index, revision);
			assert.deepEqual(
				[...index.ranges()],
				[
					{ id: { minor: 2 }, root: 2, index: 0, count: 1, latestRelevantRevision: revision },
					{ id: { minor: 3 }, root: 3, index: 0, count: 1, latestRelevantRevision: revision },
				],
			);
		});
	});

	describe("tolerates superfluous refreshers", () => {
		it("when the delta can be applied without the refresher", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			const node2 = { minor: 43 };
			const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node2 }] };
			const delta: DeltaRoot = {
				refreshers: [
					{ id: node, trees: chunkX },
					{ id: node2, trees: chunkX },
				],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			const expected: VisitScript = [
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", rootKey],
				["create", mapTreeX, field0],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});

		it("when the refreshed tree already exists in the forest", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			index.createRange(node);
			const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node }] };
			const delta: DeltaRoot = {
				refreshers: [{ id: node, trees: chunkX }],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			const expected: VisitScript = [
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", rootKey],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});

		it("when the refreshed tree is included in the builds", () => {
			const index = makeDetachedFieldIndex("");
			const node = { minor: 42 };
			const rootFieldDelta: DeltaFieldChanges = { marks: [{ count: 1, attach: node }] };
			const delta: DeltaRoot = {
				build: [{ id: node, trees: chunkX }],
				refreshers: [{ id: node, trees: chunkX }],
				fields: new Map([[rootKey, rootFieldDelta]]),
			};
			const expected: VisitScript = [
				["create", mapTreeX, field0],
				["enterField", rootKey],
				["exitField", rootKey],
				["enterField", rootKey],
				["attach", field0, { start: 0, end: 1 }, 0],
				["exitField", rootKey],
			];
			testDeltaVisit(delta, expected, index);
			assert.deepEqual([...index.ranges()], []);
		});
	});

	describe("rename chains", () => {
		const pointA = { minor: 1 };
		for (const cycle of [false, true]) {
			describe(cycle ? "cyclic" : "acyclic", () => {
				const end = cycle ? pointA : { minor: 42 };
				describe("1-step", () => {
					it("Rename ordering: 1/1", () => {
						const index = makeDetachedFieldIndex("");
						index.createRange(pointA);
						const rename: DeltaDetachedNodeRename = {
							count: 1,
							oldId: pointA,
							newId: end,
						};
						const delta = {
							rename: [rename],
						};
						const expected: VisitScript = cycle
							? []
							: [
									["enterField", field0],
									["detach", { start: 0, end: 1 }, field1, end, false],
									["exitField", field0],
								];
						testDeltaVisit(delta, expected, index);
						assert.deepEqual(
							[...index.ranges()],
							[{ id: end, root: cycle ? 0 : 1, index: 0, count: 1 }],
						);
					});
				});
				describe("2-step", () => {
					for (let ordering = 1; ordering <= 2; ordering++) {
						it(`Rename ordering: ${ordering}/2`, () => {
							const index = makeDetachedFieldIndex("");
							index.createRange(pointA);
							const pointB = { minor: 2 };
							const rename1: DeltaDetachedNodeRename = {
								count: 1,
								oldId: pointA,
								newId: pointB,
							};
							const rename2: DeltaDetachedNodeRename = {
								count: 1,
								oldId: pointB,
								newId: cycle ? pointA : end,
							};
							const delta = {
								rename: [
									[rename1, rename2],
									[rename2, rename1],
								][ordering - 1],
							};
							const expected: VisitScript = [
								["enterField", field0],
								["detach", { start: 0, end: 1 }, field1, pointB, false],
								["exitField", field0],
								["enterField", field1],
								["detach", { start: 0, end: 1 }, field2, end, false],
								["exitField", field1],
							];
							testDeltaVisit(delta, expected, index);
							assert.deepEqual(
								[...index.ranges()],
								[{ id: end, root: 2, index: 0, count: 1 }],
							);
						});
					}
				});
				describe("3-step", () => {
					for (let ordering = 1; ordering <= 6; ordering++) {
						it(`Rename ordering: ${ordering}/6`, () => {
							const pointB = { minor: 2 };
							const pointC = { minor: 3 };
							const ab: DeltaDetachedNodeRename = {
								count: 1,
								oldId: pointA,
								newId: pointB,
							};
							const bc: DeltaDetachedNodeRename = {
								count: 1,
								oldId: pointB,
								newId: pointC,
							};
							const cd: DeltaDetachedNodeRename = {
								count: 1,
								oldId: pointC,
								newId: end,
							};
							const delta = {
								rename: [
									[ab, bc, cd],
									[ab, cd, bc],
									[bc, ab, cd],
									[bc, cd, ab],
									[cd, ab, bc],
									[cd, bc, ab],
								][ordering - 1],
							};
							const expected: VisitScript = [
								["enterField", field0],
								["detach", { start: 0, end: 1 }, field1, pointB, false],
								["exitField", field0],
								["enterField", field1],
								["detach", { start: 0, end: 1 }, field2, pointC, false],
								["exitField", field1],
								["enterField", field2],
								["detach", { start: 0, end: 1 }, field3, end, false],
								["exitField", field2],
							];
							const index = makeDetachedFieldIndex("");
							index.createRange(pointA);
							testDeltaVisit(delta, expected, index);
							assert.deepEqual(
								[...index.ranges()],
								[{ id: end, root: 3, index: 0, count: 1 }],
							);
						});
					}
				});
			});
		}
	});
});
