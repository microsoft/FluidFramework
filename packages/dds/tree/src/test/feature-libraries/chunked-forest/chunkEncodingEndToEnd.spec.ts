/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import type { IChannel } from "@fluidframework/datastore-definitions/internal";
import { SummaryType } from "@fluidframework/driver-definitions";
import type { SessionId } from "@fluidframework/id-compressor";
import {
	createIdCompressor,
	SerializationVersion,
} from "@fluidframework/id-compressor/internal";
import {
	MockFluidDataStoreRuntime,
	MockSharedObjectServices,
} from "@fluidframework/test-runtime-utils/internal";

import { FluidClientVersion, type CodecWriteOptions } from "../../../codec/index.js";
import {
	type ChangesetLocalId,
	type FieldKey,
	type JsonableTree,
	type MutableTreeStoredSchema,
	mapCursorField,
	RevisionTagCodec,
	rootFieldKey,
	type TaggedChange,
	type TreeNodeSchemaIdentifier,
	type TreeStoredSchema,
	TreeStoredSchemaRepository,
} from "../../../core/index.js";
import { FormatValidatorBasic } from "../../../external-utilities/index.js";
import {
	Chunker,
	defaultChunkPolicy,
	tryShapeFromNodeSchema,
	uniformChunkFromCursor,
	type ShapeInfo,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/chunkTree.js";
// eslint-disable-next-line import-x/no-internal-modules
import { ChunkedForest } from "../../../feature-libraries/chunked-forest/chunkedForest.js";
// eslint-disable-next-line import-x/no-internal-modules
import { decode } from "../../../feature-libraries/chunked-forest/codec/chunkDecoding.js";
import type {
	EncodedFieldBatchAnyVersion,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/index.js";
import {
	TreeShape,
	UniformChunk,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../../../feature-libraries/chunked-forest/uniformChunk.js";
// eslint-disable-next-line import-x/no-internal-modules
import type { FormatCommon } from "../../../feature-libraries/forest-summary/formatCommon.js";
import {
	DefaultChangeFamily,
	DefaultEditBuilder,
	ForestSummarizer,
	SchemaSummarizer,
	schemaCodecBuilder,
	type ModularChangeset,
	TreeCompressionStrategy,
	buildChunkedForest,
	defaultSchemaPolicy,
	fieldKindConfigurations,
	fieldBatchCodecBuilder,
	makeModularChangeCodecFamily,
	MockNodeIdentifierManager,
	jsonableTreeFromCursor,
	cursorForJsonableTreeNode,
	defaultIncrementalEncodingPolicy,
} from "../../../feature-libraries/index.js";
import { JsonAsTree } from "../../../jsonDomainSchema.js";
import {
	type ISharedTreeEditor,
	Tree,
	ForestTypeOptimized,
	type ITreePrivate,
} from "../../../shared-tree/index.js";
import {
	numberSchema,
	SchemaFactory,
	stringSchema,
	TreeViewConfiguration,
	toInitialSchema,
} from "../../../simple-tree/index.js";
import { configuredSharedTree } from "../../../treeFactory.js";
import { IdDecodingContext, brand } from "../../../util/index.js";
import { jsonSequenceRootSchema } from "../../sequenceRootUtils.js";
import {
	MockTreeCheckout,
	checkoutWithContent,
	getView,
	makeTestFieldBatchContexts,
	mintRevisionTag,
	testIdCompressor,
} from "../../utils.js";

const options: CodecWriteOptions = {
	jsonValidator: FormatValidatorBasic,
	minVersionForCollab: FluidClientVersion.v2_0,
};

const fieldBatchCodec = fieldBatchCodecBuilder.build(options);
function createSchemaSummarizer(schema: MutableTreeStoredSchema): SchemaSummarizer {
	return new SchemaSummarizer(
		schema,
		{ getCurrentSeq: () => 0 },
		schemaCodecBuilder.build(options),
		options.minVersionForCollab,
	);
}

const sessionId = "beefbeef-beef-4000-8000-000000000001" as SessionId;
const idCompressor = createIdCompressor(sessionId, SerializationVersion.V3);
const revisionTagCodec = new RevisionTagCodec(idCompressor);

const { encode: context, decode: decodeContext } = makeTestFieldBatchContexts({
	encodeType: TreeCompressionStrategy.Compressed,
	isSummary: true,
	idCompressor,
	schema: { schema: jsonSequenceRootSchema, policy: defaultSchemaPolicy },
});

const schemaFactory = new SchemaFactory("com.example");
class HasIdentifier extends schemaFactory.object("parent", {
	identifier: schemaFactory.identifier,
}) {}

function getIdentifierEncodingContext(id: string) {
	const view = getView(new TreeViewConfiguration({ schema: HasIdentifier }));
	view.initialize({ identifier: id });
	const flexSchema = toInitialSchema(HasIdentifier);
	const checkout = view.checkout;

	const { encode: encoderContext, decode: decoderContext } = makeTestFieldBatchContexts({
		encodeType: TreeCompressionStrategy.Compressed,
		isSummary: true,
		idCompressor: testIdCompressor,
		schema: {
			schema: flexSchema,
			policy: defaultSchemaPolicy,
		},
	});
	return { encoderContext, decoderContext, checkout };
}

describe("End to end chunked encoding", () => {
	it(`insert ops shares reference with the original chunk.`, () => {
		const treeSchema = new TreeStoredSchemaRepository(jsonSequenceRootSchema);
		const chunker = new Chunker(
			treeSchema,
			defaultSchemaPolicy,
			Number.POSITIVE_INFINITY,
			Number.POSITIVE_INFINITY,
			defaultChunkPolicy.uniformChunkNodeCount,
			defaultChunkPolicy.uniformChunkNodeCountDynamicTargetMax,
			(
				type: TreeNodeSchemaIdentifier,
				shapes: Map<TreeNodeSchemaIdentifier, ShapeInfo>,
				chunkerSchema: TreeStoredSchema,
			) =>
				tryShapeFromNodeSchema(
					{
						schema: chunkerSchema,
						policy: defaultSchemaPolicy,
						shouldEncodeIncrementally: defaultIncrementalEncodingPolicy,
						shapes,
					},
					type,
				),
		);

		const forest = buildChunkedForest(chunker);
		const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
		const chunk = new UniformChunk(numberShape.withTopLevelLength(4), [1, 2, 3, 4]);
		assert(!chunk.isShared());
		const changeLog: TaggedChange<ModularChangeset>[] = [];

		const changeReceiver = (taggedChange: TaggedChange<ModularChangeset>) => {
			changeLog.push(taggedChange);
		};
		const codec = makeModularChangeCodecFamily(
			fieldKindConfigurations,
			revisionTagCodec,
			fieldBatchCodec,
			{ jsonValidator: FormatValidatorBasic },
		);
		const dummyEditor = new DefaultEditBuilder(
			new DefaultChangeFamily(codec, options).rebaser,
			mintRevisionTag,
			changeReceiver,
			options,
		);
		const checkout = new MockTreeCheckout(forest, {
			editor: dummyEditor as unknown as ISharedTreeEditor,
		});
		checkout.editor.sequenceField({ field: rootFieldKey, parent: undefined }).insert(0, chunk);
		// Check that inserted change contains chunk which is reference equal to the original chunk.
		const { change: insertedChange, revision } = changeLog[0];
		assert(insertedChange.builds !== undefined);
		const insertedChunk = insertedChange.builds.get([revision, 0 as ChangesetLocalId]);
		assert.equal(insertedChunk, chunk);
		assert(chunk.isShared());
	});

	// This test (and the one below) are testing for an optimization in the decoding logic to save a copy of the data array.
	// This optimization is not implemented, so these tests fail, and are skipped.
	it.skip(`summary values are correct, and shares reference with the original chunk when inserting content.`, () => {
		const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
		const chunk = new UniformChunk(numberShape.withTopLevelLength(4), [1, 2, 3, 4]);
		assert(!chunk.isShared());
		const checkout = checkoutWithContent({
			schema: jsonSequenceRootSchema,
			initialTree: [],
		});

		checkout.editor.sequenceField({ field: rootFieldKey, parent: undefined }).insert(0, chunk);

		const forestSummarizer = new ForestSummarizer(
			checkout.forest,
			createSchemaSummarizer(checkout.storedSchema),
			context,
			decodeContext,
			options,
			idCompressor,
			0 /* initialSequenceNumber */,
		);

		// This function is declared in the test to have access to the original uniform chunk for comparison.
		function stringify(content: unknown) {
			const insertedChunk = decode(
				(content as FormatCommon).fields as EncodedFieldBatchAnyVersion,
				new IdDecodingContext({
					idCompressor,
					originatorId: idCompressor.localSessionId,
				}),
			);
			assert.equal(insertedChunk, chunk);
			assert(chunk.isShared());
			return JSON.stringify(content);
		}
		forestSummarizer.summarize({ stringify });
	});

	// See note on above test.
	it.skip(`summary values are correct, and shares reference with the original chunk when initializing with content.`, () => {
		const numberShape = new TreeShape(brand(numberSchema.identifier), true, []);
		const chunk = new UniformChunk(numberShape.withTopLevelLength(4), [1, 2, 3, 4]);
		assert(!chunk.isShared());

		const checkout = checkoutWithContent({
			schema: jsonSequenceRootSchema,
			initialTree: chunk.cursor(),
		});

		const forestSummarizer = new ForestSummarizer(
			checkout.forest,
			createSchemaSummarizer(checkout.storedSchema),
			context,
			decodeContext,
			options,
			idCompressor,
			0 /* initialSequenceNumber */,
		);

		// This function is declared in the test to have access to the original uniform chunk for comparison.
		function stringify(content: unknown) {
			const insertedChunk = decode(
				(content as FormatCommon).fields as EncodedFieldBatchAnyVersion,
				new IdDecodingContext({
					idCompressor,
					originatorId: idCompressor.localSessionId,
				}),
			);
			assert.equal(insertedChunk, chunk);
			assert(chunk.isShared());
			return JSON.stringify(content);
		}
		forestSummarizer.summarize({ stringify });
	});

	it("preserves a mixed-case spelling of a known ID in a string field across summary reload", async () => {
		const compressor = createIdCompressor(sessionId, SerializationVersion.V3);
		const id = compressor.decompress(compressor.generateCompressedId());
		const mixedCase = id.replace("beef", "Beef");
		assert.notEqual(mixedCase, id);

		class RecordWithText extends schemaFactory.object("RecordWithText", {
			text: SchemaFactory.string,
		}) {}
		const config = new TreeViewConfiguration({ schema: RecordWithText });
		const factory = configuredSharedTree({ forest: ForestTypeOptimized }).getFactory();
		const tree = factory.create(
			new MockFluidDataStoreRuntime({ idCompressor: compressor }),
			"tree",
		);
		const view = tree.viewWith(config);
		view.initialize({ text: mixedCase });
		const immediate = view.root.text;

		const { summary } = await tree.summarize();
		const loaded = await factory.load(
			new MockFluidDataStoreRuntime({ idCompressor: compressor }),
			"loaded",
			MockSharedObjectServices.createFromSummary(summary),
			factory.attributes,
		);
		assert.deepEqual(
			{ immediate, afterReload: loaded.viewWith(config).root.text },
			{ immediate: mixedCase, afterReload: mixedCase },
		);
	});

	describe("identifier field encoding", () => {
		/** Shape of serialized tree content for these tests */
		interface TreeContentFormat {
			fields: { data: unknown[][] };
		}

		it("is encoded as compressed id when the identifier is a valid stable id.", () => {
			const id = testIdCompressor.decompress(testIdCompressor.generateCompressedId());

			const { encoderContext, decoderContext, checkout } = getIdentifierEncodingContext(id);

			const forestSummarizer = new ForestSummarizer(
				checkout.forest,
				createSchemaSummarizer(checkout.storedSchema),
				encoderContext,
				decoderContext,
				options,
				testIdCompressor,
				0 /* initialSequenceNumber */,
			);

			const { summary } = forestSummarizer.summarize({ stringify: JSON.stringify });
			const tree = summary.tree.ForestTree;
			assert(tree.type === SummaryType.Blob);
			const treeContent = JSON.parse(tree.content as string) as TreeContentFormat;
			const identifierValue = treeContent.fields.data[0][1];
			// Check that the identifierValue is compressed.
			assert.equal(identifierValue, testIdCompressor.recompress(id));
		});

		it("is the uncompressed value when it is an unknown  identifier", () => {
			// generate an id from a different id compressor.
			const nodeKeyManager = new MockNodeIdentifierManager();
			const id = nodeKeyManager.stabilizeNodeIdentifier(
				nodeKeyManager.generateLocalNodeIdentifier(),
			);

			const { encoderContext, decoderContext, checkout } = getIdentifierEncodingContext(id);

			const forestSummarizer = new ForestSummarizer(
				checkout.forest,
				createSchemaSummarizer(checkout.storedSchema),
				encoderContext,
				decoderContext,
				options,
				testIdCompressor,
				0 /* initialSequenceNumber */,
			);

			const { summary } = forestSummarizer.summarize({ stringify: JSON.stringify });
			const tree = summary.tree.ForestTree;
			assert(tree.type === SummaryType.Blob);
			const treeContent = JSON.parse(tree.content as string) as TreeContentFormat;
			const identifierValue = treeContent.fields.data[0][1];
			// Check that the identifierValue is the original uncompressed id.
			assert.equal(identifierValue, id);
		});

		it("is the uncompressed value when it is not a UUID", () => {
			const id = "invalidUUID";
			const { encoderContext, decoderContext, checkout } = getIdentifierEncodingContext(id);

			const forestSummarizer = new ForestSummarizer(
				checkout.forest,
				createSchemaSummarizer(checkout.storedSchema),
				encoderContext,
				decoderContext,
				options,
				testIdCompressor,
				0 /* initialSequenceNumber */,
			);

			const { summary } = forestSummarizer.summarize({ stringify: JSON.stringify });
			const tree = summary.tree.ForestTree;
			assert(tree.type === SummaryType.Blob);
			const treeContent = JSON.parse(tree.content as string) as TreeContentFormat;
			const identifierValue = treeContent.fields.data[0][1];
			// Check that the identifierValue is the original uncompressed id.
			assert.equal(identifierValue, id);
		});

		it("In memory identifier encoding", () => {
			const identifierField: FieldKey = brand("identifier");
			const nonIdentifierField: FieldKey = brand("nonIdentifierField");
			const unknownStableIdField: FieldKey = brand("unknownIdField");

			const stringShape = new TreeShape(brand(stringSchema.identifier), true, [], true);

			const identifierParent: FieldKey = brand("identifierParent");

			const identifierShape = new TreeShape(brand(JsonAsTree.JsonObject.identifier), false, [
				[identifierField, stringShape, 1],
			]);

			const parentNodeWithIdentifiersShape = new TreeShape(
				brand(JsonAsTree.JsonObject.identifier),
				false,
				[
					[identifierParent, identifierShape, 1],
					[nonIdentifierField, stringShape, 1],
					[unknownStableIdField, stringShape, 1],
				],
			);

			const id = testIdCompressor.decompress(testIdCompressor.generateCompressedId());

			// Create a stable id from a different source.
			const nodeKeyManager = new MockNodeIdentifierManager();
			const unknownStableId = nodeKeyManager.generateStableNodeIdentifier();

			const initialTree = {
				type: brand(JsonAsTree.JsonObject.identifier),
				fields: {
					identifierParent: [
						{
							type: brand(JsonAsTree.JsonObject.identifier),
							fields: {
								identifier: [{ type: brand("com.fluidframework.leaf.string"), value: id }],
							},
						},
					],
					nonIdentifierField: [
						{ type: brand("com.fluidframework.leaf.string"), value: "nonIdentifierValue" },
					],
					unknownIdField: [
						{ type: brand("com.fluidframework.leaf.string"), value: unknownStableId },
					],
				},
			} satisfies JsonableTree;

			const chunk = uniformChunkFromCursor(
				cursorForJsonableTreeNode(initialTree),
				parentNodeWithIdentifiersShape,
				1,
				true,
				testIdCompressor,
			);
			assert.deepEqual(chunk.values, [
				testIdCompressor.tryRecompress(id),
				"nonIdentifierValue",
				unknownStableId,
			]);

			const jsonableTree = mapCursorField(chunk.cursor(), jsonableTreeFromCursor);
			assert.deepEqual([initialTree], jsonableTree);
		});

		it("Initializing tree creates uniform chunks with encoded identifiers", async () => {
			const factory = configuredSharedTree({
				jsonValidator: FormatValidatorBasic,
				forest: ForestTypeOptimized,
			}).getFactory();

			const runtime = new MockFluidDataStoreRuntime({
				clientId: `test-client`,
				id: "test",
				idCompressor: testIdCompressor,
			});
			const tree = factory.create(runtime, "TestSharedTree") as ITreePrivate & IChannel;

			const stableId = testIdCompressor.decompress(testIdCompressor.generateCompressedId());

			class TreeWithIdentifier extends schemaFactory.object("treeWithIdentifier", {
				identifier: schemaFactory.identifier,
			}) {}
			const view = tree.viewWith(
				new TreeViewConfiguration({
					schema: TreeWithIdentifier,
				}),
			);
			view.initialize({ identifier: stableId });

			const forest = tree.kernel.checkout.forest;
			assert(forest instanceof ChunkedForest);
			const uniformChunk = forest.roots.fields.get(rootFieldKey)?.at(0);
			assert(uniformChunk instanceof UniformChunk);
			const chunkValues = uniformChunk.values;
			assert.deepEqual(chunkValues, [testIdCompressor.recompress(stableId)]);
			assert.deepEqual(view.root.identifier, stableId);
			assert.deepEqual(Tree.shortId(view.root), testIdCompressor.recompress(stableId));

			// When getting the value from the cursor, check that the value is unencoded string
			const jsonableTree = mapCursorField(uniformChunk.cursor(), jsonableTreeFromCursor);
			assert.deepEqual(jsonableTree, [
				{
					fields: {
						identifier: [
							{
								type: "com.fluidframework.leaf.string",
								value: stableId,
							},
						],
					},
					type: "com.example.treeWithIdentifier",
				},
			]);
		});
	});
});
