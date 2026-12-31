/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import type { IChannelStorageService } from "@fluidframework/datastore-definitions/internal";
import type { IIdCompressor } from "@fluidframework/id-compressor";
import type {
	IExperimentalIncrementalSummaryContext,
	ITelemetryContext,
} from "@fluidframework/runtime-definitions/internal";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { SummaryTreeBuilder } from "@fluidframework/runtime-utils/internal";

import type { CodecWriteOptions } from "../../codec/index.js";
import {
	type DeltaDetachedNodeBuild,
	type DeltaFieldChanges,
	type FieldKey,
	type IEditableForest,
	type ITreeCursorSynchronous,
	type ITreeSubscriptionCursor,
	TreeNavigationResult,
	applyDelta,
	forEachField,
	makeDetachedFieldIndex,
} from "../../core/index.js";
import {
	VersionedSummarizer,
	type Summarizable,
	type SummaryElementParser,
	type SummaryElementStringifier,
} from "../../shared-tree-core/index.js";
import {
	breakingMethod,
	idAllocatorFromMaxId,
	readAndParseSnapshotBlob,
	type Breakable,
	type JsonCompatibleReadOnly,
} from "../../util/index.js";
import {
	chunkFieldSingle,
	combineChunks,
	defaultChunkPolicy,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../chunked-forest/chunkTree.js";
import {
	defaultIncrementalEncodingPolicy,
	type FieldBatchDecodingContext,
	type FieldBatchEncodingContext,
	type IncrementalEncodingPolicy,
} from "../chunked-forest/index.js";
import type { SchemaSummarizer } from "../schema-index/index.js";
import { TreeCompressionStrategy } from "../treeCompressionUtils.js";

import { forestCodecBuilder, type ForestCodec } from "./codec.js";
import {
	ForestIncrementalSummaryBehavior,
	ForestIncrementalSummaryBuilder,
} from "./incrementalSummaryBuilder.js";
import {
	ForestSummaryFormatVersion,
	forestSummaryKey,
	supportedForestSummaryFormatVersions,
} from "./summaryFormatCommon.js";
import {
	minVersionToForestSummaryFormatVersion,
	getForestRootSummaryContentKey,
} from "./summaryTypes.js";

/**
 * Provides methods for summarizing and loading a forest.
 */
export class ForestSummarizer
	extends VersionedSummarizer<ForestSummaryFormatVersion>
	implements Summarizable
{
	readonly #codec: ForestCodec;

	/**
	 * This object is broken if and only if the forest it owns is broken.
	 */
	public get breaker(): Breakable {
		return this.forest.breaker;
	}

	readonly #incrementalSummaryBuilder: ForestIncrementalSummaryBuilder;
	readonly #forestRootSummaryContentKey: string;

	public readonly loadDependencies: readonly Summarizable[];

	public constructor(
		private readonly forest: IEditableForest,
		/**
		 * The summarizer for the same stored schema repository used by the forest's chunking policy.
		 * This establishes the schema-before-forest loading contract, so forest loading can rely on a populated schema.
		 * Rechunking decoded content uses this schema through the forest's chunking policy.
		 * Callers that invoke {@link ForestSummarizer.load} directly must ensure the schema is already populated.
		 */
		schemaSummarizer: SchemaSummarizer,
		/**
		 * The schema if provided here must be mutated by the caller to keep it up to date.
		 */
		private readonly encoderContext: FieldBatchEncodingContext,
		private readonly decoderContext: FieldBatchDecodingContext,
		options: CodecWriteOptions,
		private readonly idCompressor: IIdCompressor,
		initialSequenceNumber: number,
		shouldEncodeIncrementally: IncrementalEncodingPolicy = defaultIncrementalEncodingPolicy,
	) {
		super(
			forestSummaryKey,
			minVersionToForestSummaryFormatVersion(options.minVersionForCollab),
			supportedForestSummaryFormatVersions,
			true /* supportPreVersioningFormat */,
		);

		// SharedTreeCore uses this dependency to load the schema before the forest.
		this.loadDependencies = [schemaSummarizer];

		this.#codec = forestCodecBuilder.build(options);

		const summaryFormatWriteVersion = minVersionToForestSummaryFormatVersion(
			options.minVersionForCollab,
		);
		this.#forestRootSummaryContentKey = getForestRootSummaryContentKey(
			summaryFormatWriteVersion,
		);

		// Incremental summary is supported in ForestSummaryFormatVersion.v3 onwards.
		// Note that even in versions that support it, it is possible that the
		// FieldBatchCodec will not use incremental encoding (for example if using its v1 formats which does not support it).
		const enableIncrementalSummary =
			summaryFormatWriteVersion >= ForestSummaryFormatVersion.v3 &&
			encoderContext.encodeType === TreeCompressionStrategy.CompressedIncremental;
		this.#incrementalSummaryBuilder = new ForestIncrementalSummaryBuilder(
			enableIncrementalSummary,
			(cursor: ITreeCursorSynchronous) => this.forest.chunkField(cursor),
			shouldEncodeIncrementally,
			initialSequenceNumber,
			(chunk, shouldRechunk) => {
				const rechunked = combineChunks(this.forest.chunkField(chunk.cursor(), shouldRechunk));
				chunk.referenceRemoved();
				return rechunked;
			},
		);
	}

	/**
	 * Summarization of the forest's tree content.
	 * @returns a summary tree containing the forest's tree content.
	 * @remarks
	 * If incremental summary is disabled, all the content will be added to a single summary blob.
	 * If incremental summary is enabled, the summary will be a tree.
	 * See {@link ForestIncrementalSummaryBuilder} for details of what this tree looks like.
	 *
	 * TODO: when perf matters, this should be replaced with a chunked async version using a binary format.
	 */
	protected summarizeInternal(props: {
		excludedFields?: ReadonlySet<FieldKey>;
		stringify: SummaryElementStringifier;
		fullTree?: boolean;
		trackState?: boolean;
		telemetryContext?: ITelemetryContext;
		incrementalSummaryContext?: IExperimentalIncrementalSummaryContext;
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		builder: SummaryTreeBuilder;
	}): void {
		const { stringify, fullTree = false, incrementalSummaryContext, builder } = props;

		const rootCursor = this.forest.getCursorAboveDetachedFields();
		const fieldMap: Map<FieldKey, ITreeCursorSynchronous & ITreeSubscriptionCursor> =
			new Map();
		// TODO: Encode all detached fields in one operation for better performance and compression
		forEachField(rootCursor, (cursor) => {
			const key = cursor.getFieldKey();
			if (props.excludedFields?.has(key) === true) {
				return;
			}
			const innerCursor = this.forest.allocateCursor("getTreeString");
			assert(
				this.forest.tryMoveCursorToField({ fieldKey: key, parent: undefined }, innerCursor) ===
					TreeNavigationResult.Ok,
				0x892 /* failed to navigate to field */,
			);
			fieldMap.set(key, innerCursor as ITreeCursorSynchronous & ITreeSubscriptionCursor);
		});

		// Let the incremental summary builder know that we are starting a new summary.
		// It returns whether incremental encoding is enabled.
		const incrementalSummaryBehavior = this.#incrementalSummaryBuilder.startSummary({
			fullTree,
			incrementalSummaryContext,
			stringify,
			builder,
		});
		const encoderContext: FieldBatchEncodingContext = {
			...this.encoderContext,
			incrementalEncoder:
				incrementalSummaryBehavior === ForestIncrementalSummaryBehavior.Incremental
					? this.#incrementalSummaryBuilder
					: undefined,
		};
		const encoded = this.#codec.encode(fieldMap, encoderContext);
		for (const value of fieldMap.values()) {
			value.free();
		}

		this.#incrementalSummaryBuilder.completeSummary({
			incrementalSummaryContext,
			forestSummaryRootContent: stringify(encoded),
			forestSummaryRootContentKey: this.#forestRootSummaryContentKey,
			builder,
		});
	}

	@breakingMethod
	protected async loadInternal(
		services: IChannelStorageService,
		parse: SummaryElementParser,
		version: ForestSummaryFormatVersion | undefined,
	): Promise<void> {
		// Get the key of the summary blob where the top-level forest content is stored based on the summary format version.
		// If the summary was generated as `ForestIncrementalSummaryBehavior.SingleBlob`, this blob will contain all
		// of forest's contents.
		// If the summary was generated as `ForestIncrementalSummaryBehavior.Incremental`, this blob will contain only
		// the top-level forest node's contents.
		// The contents of the incremental chunks will be in separate tree nodes and will be read later during decoding.
		const forestSummaryRootContentKey = getForestRootSummaryContentKey(version);
		assert(
			await services.contains(forestSummaryRootContentKey),
			0xc21 /* Forest summary content missing in snapshot */,
		);

		// Load the incremental summary builder so that it can download any incremental chunks in the
		// snapshot.
		await this.#incrementalSummaryBuilder.load({
			services,
			readAndParseChunk: async (chunkBlobPath: string) =>
				readAndParseSnapshotBlob(chunkBlobPath, services, parse),
		});

		// TODO: this code is parsing data without an optional validator, this should be defined in a typebox schema as part of the
		// forest summary format.
		const fields = this.#codec.decode(
			(await readAndParseSnapshotBlob(
				forestSummaryRootContentKey,
				services,
				parse,
				// TODO: this type cast assumes there are no handles, which should probably be enforced at runtime or the need for this cast should be removed altogether.
			)) as JsonCompatibleReadOnly,
			this.decoderContext.withIncrementalDecoder(this.#incrementalSummaryBuilder),
		);
		const allocator = idAllocatorFromMaxId();
		const fieldChanges: [FieldKey, DeltaFieldChanges][] = [];
		const build: DeltaDetachedNodeBuild[] = [];
		for (const [fieldKey, field] of fields) {
			const chunked = chunkFieldSingle(field, {
				policy: defaultChunkPolicy,
				idCompressor: this.idCompressor,
			});
			const buildId = { minor: allocator.allocate(chunked.topLevelLength) };
			build.push({
				id: buildId,
				trees: chunked,
			});
			fieldChanges.push([
				fieldKey,
				{ marks: [{ count: chunked.topLevelLength, attach: buildId }] },
			]);
		}

		assert(this.forest.isEmpty, 0x797 /* forest must be empty */);
		applyDelta(
			{ build, fields: new Map(fieldChanges) },
			undefined,
			this.forest,
			makeDetachedFieldIndex("init"),
		);
	}
}
