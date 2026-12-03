/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { SessionId } from "@fluidframework/id-compressor";

import { newChangeAtomIdTransform } from "../../../core/index.js";
import {
	type FieldChangeEncodingContext,
	type FieldChangeDecodingContext,
	newChangeAtomIdBTree,
} from "../../../feature-libraries/index.js";
// eslint-disable-next-line import-x/no-internal-modules
import { sequenceFieldChangeCodecFactory } from "../../../feature-libraries/sequence-field/sequenceFieldCodecs.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { Changeset } from "../../../feature-libraries/sequence-field/types.js";
import { brand } from "../../../util/index.js";
import { TestChange } from "../../testChange.js";
import { TestNodeId } from "../../testNodeId.js";
import {
	type EncodingTestData,
	makeEncodingTestSuite,
	mintRevisionTag,
	testIdCompressor,
	testRevisionTagCodec,
} from "../../utils.js";

import { ChangeMaker as Change, cases } from "./testEdits.js";
import { inlineRevision } from "./utils.js";

type TestCase = [string, Changeset, FieldChangeEncodingContext & FieldChangeDecodingContext];

const tag1 = mintRevisionTag();
const tag2 = mintRevisionTag();
const baseContext = {
	originatorId: "session1" as SessionId,
	isSummary: false,
	revision: tag1,
	idCompressor: testIdCompressor,
};
const context: FieldChangeEncodingContext & FieldChangeDecodingContext = {
	baseContext,
	encodeNode: (node) => TestNodeId.encode(node, baseContext),
	getInputRootId: (id, count) => ({ start: id, value: id, length: count }),
	getOutputRootId: (id, count) => ({ start: id, value: id, length: count }),
	getFirstRenameId: (id, count) => ({
		start: id,
		value: undefined,
		length: count,
	}),
	isAttachId: (id, count) => ({
		start: id,
		value: false,
		length: count,
	}),
	isDetachId: (id, count) => ({
		start: id,
		value: false,
		length: count,
	}),
	decodeNode: (node) => TestNodeId.decode(node, baseContext),
	rootNodeChanges: newChangeAtomIdBTree(),
	rootRenames: newChangeAtomIdTransform(),
	decodeRootNodeChange: () => {},
	decodeRootRename: () => {},
	decodeMoveAndDetach: () => {},
	generateId: () => ({
		localId: brand(0),
	}),
};

const changes = TestNodeId.create({ localId: brand(2) }, TestChange.mint([], 1));

const encodingTestData: EncodingTestData<
	Changeset,
	unknown,
	FieldChangeEncodingContext & FieldChangeDecodingContext
> = {
	successes: [
		["with child change", inlineRevision(Change.modify(1, changes), tag1), context],
		["without child change", inlineRevision(Change.remove(2, 2, tag1), tag1), context],
		[
			"with a revive",
			inlineRevision(Change.revive(0, 1, { revision: tag2, localId: brand(10) }, tag1), tag1),
			context,
		],
		// Detached node changes and transient detaches do not round-trip as field marks alone.
		...Object.entries(cases)
			.filter(([, change]) =>
				change.every(
					(mark) =>
						mark.cellId === undefined ||
						(mark.changes === undefined && mark.type !== "Detach"),
				),
			)
			.map<TestCase>(([name, change]) => [name, inlineRevision(change, tag1), context]),
	],
};

export function testCodecs(): void {
	describe("Codecs", () => {
		const sequenceFieldCodec = sequenceFieldChangeCodecFactory(testRevisionTagCodec);
		makeEncodingTestSuite(sequenceFieldCodec, encodingTestData);
	});
}
