/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { AttachState } from "@fluidframework/container-definitions";
import type {
	FluidObject,
	IFluidHandle,
	IRequest,
	IResponse,
} from "@fluidframework/core-interfaces";
import type {
	IFluidHandleContext,
	IFluidHandleInternal,
} from "@fluidframework/core-interfaces/internal";
import type {
	IDataStore,
	IFluidDataStoreChannelCollection,
	IFluidDataStoreFactory,
	IFluidDataStoreFactoryInternal,
	IFluidDataStoreRegistry,
	IGarbageCollectionData,
	ISummaryTreeWithStats,
	ITelemetryContext,
	IRuntimeMessageCollection,
	IInboundSignalMessage,
	IEnvelope,
} from "@fluidframework/runtime-definitions/internal";
import {
	addBlobToSummary,
	GCDataBuilder,
	generateHandleContextPath,
	RequestParser,
	toFluidHandleInternal,
} from "@fluidframework/runtime-utils/internal";
import { DataCorruptionError, UsageError } from "@fluidframework/telemetry-utils/internal";
import { gte } from "semver-ts";

import {
	ComposableChannelCollection,
	formParentContext,
	type IFluidParentContextPrivate,
} from "./channelCollection.js";
import {
	LocalDetachedFluidDataStoreContext,
	type FluidDataStoreContext,
} from "./dataStoreContext.js";
import { ContainerMessageType } from "./messageTypes.js";

const aliasesBlob = ".aliases";
const generatedIdPrefix = "__";

// Keep native hosting in one lazy module rather than adding a separate chunk graph to each DDS.
export { LeafChannelRuntime } from "@fluidframework/datastore/internal";

/**
 * A collection with an addressable parent and aggregate garbage-collection lifetime.
 * @internal
 */
export class NativeChannelCollection
	extends ComposableChannelCollection
	implements IFluidDataStoreChannelCollection
{
	private visible = false;
	private readonly boundHandles = new Set<IFluidHandleInternal>();

	private constructor(
		private readonly context: FluidDataStoreContext,
		snapshot: FluidDataStoreContext["baseSnapshot"],
		registry: IFluidDataStoreRegistry | undefined,
		aliases: Map<string, string>,
		provideEntryPoint: (collection: IFluidDataStoreChannelCollection) => Promise<FluidObject>,
	) {
		const routing: IFluidHandleContext = {
			get IFluidHandleContext() {
				return this;
			},
			absolutePath: generateHandleContextPath(context.id, context.IFluidHandleContext),
			routeContext: context.IFluidHandleContext,
			get isAttached() {
				return context.attachState !== AttachState.Detached;
			},
			attachGraph: () => this.makeVisibleAndAttachGraph(),
			resolveHandle: async (request) => this.request(request),
		};
		const parent = formParentContext<IFluidParentContextPrivate>(
			context,
			{
				submitMessage: (type, content, metadata) => {
					const message = this.toLegacyMessage(type, content);
					context.submitMessage(message.type, message.content, metadata);
				},
				submitSignal: (type, content, target, relativeAddress) => {
					if (
						relativeAddress !== undefined &&
						this.contexts.get(relativeAddress)?.isSharedObjectChannel === true
					) {
						// Legacy DDS signals target the containing store, not an individual DDS.
						context.submitSignal(type, content, target);
					} else {
						context.submitSignal(type, content, target, relativeAddress);
					}
				},
			},
			{ handleContext: routing, registry, leafChannelPackagePath: context.packagePath },
		);
		super(
			snapshot,
			parent,
			context.baseLogger,
			// Usage and deletion are tracked at the containing top-level data store.
			() => {},
			() => false,
			aliases,
			async () => provideEntryPoint(this),
		);
		this.visible = context.baseSnapshot !== undefined;
	}

	public static async load(
		context: FluidDataStoreContext,
		registry: IFluidDataStoreRegistry | undefined,
		provideEntryPoint: (collection: IFluidDataStoreChannelCollection) => Promise<FluidObject>,
	): Promise<NativeChannelCollection> {
		// Gate persisted features, not use of this runtime: DDS-only snapshots remain valid at older targets.
		let snapshot = context.baseSnapshot;
		if (snapshot?.trees._search !== undefined) {
			// Like FluidDataStoreRuntime, ignore legacy search metadata during child discovery.
			const { _search, ...trees } = snapshot.trees;
			snapshot = { ...snapshot, trees };
		}
		const hasCompositeChildren = Object.values(snapshot?.trees ?? {}).some(
			(tree) =>
				tree.blobs[".component"] !== undefined && tree.blobs[".attributes"] === undefined,
		);
		if (
			(hasCompositeChildren || context.baseSnapshot?.blobs[aliasesBlob] !== undefined) &&
			!gte(context.oldestSupportedClient, "3.17.0")
		) {
			throw new UsageError(
				"This collection contains features requiring oldestSupportedClient >= 3.17.0",
			);
		}
		const aliases = new Map<string, string>();
		const blob = context.baseSnapshot?.blobs[aliasesBlob];
		if (blob !== undefined) {
			const buffer = await context.storage.readBlob(blob);
			const data: unknown = JSON.parse(new TextDecoder().decode(buffer));
			if (!Array.isArray(data)) {
				throw new DataCorruptionError("Invalid native channel aliases", {});
			}
			for (const entry of data) {
				if (
					!Array.isArray(entry) ||
					entry.length !== 2 ||
					typeof entry[0] !== "string" ||
					typeof entry[1] !== "string"
				) {
					throw new DataCorruptionError("Invalid native channel alias entry", {});
				}
				aliases.set(entry[0], entry[1]);
			}
		}
		return new NativeChannelCollection(
			context,
			snapshot,
			registry,
			aliases,
			provideEntryPoint,
		);
	}

	public async createDataStore(
		factory: IFluidDataStoreFactory,
		id?: string,
	): Promise<IDataStore> {
		if (this.disposed) {
			throw new UsageError("Cannot create a child in a disposed collection");
		}
		const nativeFactory: IFluidDataStoreFactoryInternal = factory;
		if (
			nativeFactory.isLeafChannel !== true &&
			!gte(this.context.oldestSupportedClient, "3.17.0")
		) {
			throw new UsageError("Nested data stores require oldestSupportedClient >= 3.17.0");
		}
		if (id !== undefined && this.context.attachState !== AttachState.Detached) {
			throw new UsageError(
				"Explicit child IDs require a detached collection. Omit the ID and use trySetAlias to name the child after attachment.",
			);
		}
		const childId = id ?? this.createDataStoreId(generatedIdPrefix);
		// Handles use the ID verbatim as a URL path segment.
		if (
			childId.length === 0 ||
			childId.includes("/") ||
			childId.includes("?") ||
			childId.includes("%") ||
			childId === aliasesBlob ||
			id?.startsWith("_") === true ||
			this.contexts.has(childId) ||
			this.aliases.has(childId)
		) {
			throw new UsageError("Invalid or duplicate child channel ID");
		}
		const context = this.createContext(
			childId,
			[...this.context.packagePath, factory.type],
			LocalDetachedFluidDataStoreContext,
			undefined,
			nativeFactory.isLeafChannel === true,
		);
		let store: IDataStore;
		try {
			store = await context.attachRuntime(factory);
			if (id !== undefined) {
				// Publish explicit IDs with the parent so all clients agree on alias conflicts.
				this.bind(store.entryPoint);
			}
		} catch (error) {
			if (this.contexts.isNotBound(childId)) {
				context.dispose();
				this.contexts.discardUnbound(childId);
				this.parentContext.deleteChildSummarizerNode(childId);
			}
			throw error;
		}
		return {
			entryPoint: store.entryPoint,
			trySetAlias: async (alias) => {
				if (alias.startsWith(generatedIdPrefix)) {
					throw new UsageError("Child aliases cannot use the generated ID prefix");
				}
				if (this.contexts.has(aliasesBlob)) {
					throw new UsageError("Cannot add alias metadata over an existing .aliases child");
				}
				if (!gte(this.context.oldestSupportedClient, "3.17.0")) {
					throw new UsageError(
						"Nested channel aliases require oldestSupportedClient >= 3.17.0",
					);
				}
				return store.trySetAlias(alias);
			},
		};
	}

	public async getDataStoreEntryPoint(id: string): Promise<IFluidHandleInternal<FluidObject>> {
		await this.waitIfPendingAlias(id);
		const context = this.contexts.get(this.internalId(id));
		if (context === undefined) {
			throw new UsageError(`Child channel does not exist: ${id}`);
		}
		const channel = await context.realize();
		return channel.entryPoint;
	}

	public bind(handle: IFluidHandle): void {
		if (this.disposed) {
			throw new UsageError("Cannot bind a handle to a disposed collection");
		}
		const internal = toFluidHandleInternal(handle);
		if (this.visible) {
			if (this.context.containerRuntime.inStagingMode && !internal.isAttached) {
				throw new UsageError("Cannot explicitly attach a channel while in staging mode");
			}
			internal.attachGraph();
		} else {
			this.boundHandles.add(internal);
		}
	}

	public override makeVisibleAndAttachGraph(): void {
		if (this.visible) {
			return;
		}
		// Child attachment can re-enter through this collection's routing context.
		this.visible = true;
		for (const handle of this.boundHandles) {
			handle.attachGraph();
		}
		this.boundHandles.clear();
		this.context.makeLocallyVisibleAfterBinding();
	}

	protected override makeDataStoreLocallyVisible(id: string): void {
		super.makeDataStoreLocallyVisible(id);
		// A descendant-only reference must also make its ancestors reachable and attachable.
		this.makeVisibleAndAttachGraph();
	}

	public override async request(request: IRequest): Promise<IResponse> {
		const parser = RequestParser.create(request);
		const id = parser.pathParts[0];
		if (id === undefined) {
			return { status: 200, mimeType: "fluid/object", value: await this.entryPoint.get() };
		}
		if (id === "_channels" || id === "_custom") {
			await this.waitIfPendingAlias(id);
			// Legacy data stores treated these segments as routing prefixes, not child names.
			if (!this.contexts.has(id) && !this.aliases.has(id)) {
				return this.request(parser.createSubRequest(1));
			}
		}
		return super.request(parser);
	}

	/**
	 * Removes the extra data-store operation envelope for a DDS child.
	 * Legacy peers expect an "op" addressed directly to the DDS, so native routing must not change its wire format.
	 */
	private toLegacyMessage(type: string, content: unknown): { type: string; content: unknown } {
		if (type === ContainerMessageType.FluidDataStoreOp) {
			const envelope = readEnvelope(content);
			if (this.contexts.get(envelope.address)?.isSharedObjectChannel === true) {
				const message = readOperation(envelope.contents);
				const leaf = readEnvelope(message.content);
				return { type: "op", content: { address: envelope.address, contents: leaf.contents } };
			}
		}
		return { type, content };
	}

	/**
	 * Restores the in-memory data-store envelope around a legacy DDS operation.
	 * The empty inner address identifies the leaf itself.
	 * Processing, resubmission, rollback, and stashed-op replay must all use this same translation.
	 */
	private toNativeMessage(type: string, content: unknown): { type: string; content: unknown } {
		if (type === "op") {
			const envelope = readEnvelope(content);
			return {
				type: ContainerMessageType.FluidDataStoreOp,
				content: {
					address: envelope.address,
					contents: { type: "op", content: { address: "", contents: envelope.contents } },
				},
			};
		}
		return { type, content };
	}

	public override processMessages(collection: IRuntimeMessageCollection): void {
		const type =
			collection.envelope.type === "op"
				? ContainerMessageType.FluidDataStoreOp
				: collection.envelope.type;
		super.processMessages({
			...collection,
			envelope: { ...collection.envelope, type },
			messagesContent: collection.messagesContent.map((message) => ({
				...message,
				contents: this.toNativeMessage(collection.envelope.type, message.contents).content,
			})),
		});
	}

	public override reSubmit(
		type: string,
		content: unknown,
		metadata: unknown,
		squash: boolean,
	): void {
		const message = this.toNativeMessage(type, content);
		super.reSubmit(message.type, message.content, metadata, squash);
	}

	public override rollback(type: string, content: unknown, metadata: unknown): void {
		const message = this.toNativeMessage(type, content);
		super.rollback(message.type, message.content, metadata);
	}

	public override processSignal(message: IInboundSignalMessage, local: boolean): void {
		const routed: IInboundSignalMessage & { relativeAddress?: string | undefined } = message;
		if (routed.relativeAddress === undefined) {
			// Preserve store-wide broadcast delivery to DDS children, but not nested composite stores.
			// Application content may itself contain "address" and "contents"; it is never routing metadata.
			for (const [, context] of this.contexts) {
				if (context.isSharedObjectChannel) {
					context.processSignal(message, local);
				}
			}
		} else {
			super.processSignal(
				{
					...message,
					content: { address: routed.relativeAddress, contents: message.content },
				},
				local,
			);
		}
	}
	public override async applyStashedOp(message: unknown): Promise<unknown> {
		if (
			typeof message !== "object" ||
			message === null ||
			!("type" in message) ||
			!("content" in message)
		) {
			throw new DataCorruptionError("Invalid stashed collection operation", {});
		}
		if (typeof message.type !== "string") {
			throw new DataCorruptionError("Invalid stashed collection operation type", {});
		}
		const native = this.toNativeMessage(message.type, message.content);
		return super.applyStashedOp({ type: native.type, contents: native.content });
	}

	public override async summarize(
		fullTree: boolean,
		trackState: boolean,
		telemetryContext?: ITelemetryContext,
	): Promise<ISummaryTreeWithStats> {
		const summary = await super.summarize(fullTree, trackState, telemetryContext);
		if (this.aliases.size > 0) {
			this.validateAliasMetadataSlot();
			addBlobToSummary(summary, aliasesBlob, JSON.stringify([...this.aliases]));
		}
		return summary;
	}

	public override getAttachSummary(
		telemetryContext?: ITelemetryContext,
	): ISummaryTreeWithStats {
		// A named child may still be awaiting its factory when attachment starts.
		for (const [id] of this.contexts) {
			if (!id.startsWith(generatedIdPrefix) && this.contexts.isNotBound(id)) {
				throw new UsageError("Finish creating named children before attaching the collection");
			}
		}
		const summary = super.getAttachSummary(telemetryContext);
		if (this.aliases.size > 0) {
			this.validateAliasMetadataSlot();
			addBlobToSummary(summary, aliasesBlob, JSON.stringify([...this.aliases]));
		}
		return summary;
	}

	public override async getGCData(fullGC?: boolean): Promise<IGarbageCollectionData> {
		return this.withAggregateLifetime(await super.getGCData(fullGC));
	}

	public override getAttachGCData(
		telemetryContext?: ITelemetryContext,
	): IGarbageCollectionData {
		return this.withAggregateLifetime(super.getAttachGCData(telemetryContext));
	}

	private validateAliasMetadataSlot(): void {
		if (this.contexts.has(aliasesBlob)) {
			throw new DataCorruptionError("Alias metadata conflicts with an existing child", {});
		}
	}

	private withAggregateLifetime(data: IGarbageCollectionData): IGarbageCollectionData {
		const builder = new GCDataBuilder();
		builder.addNodes(data.gcNodes);
		const path = this.parentContext.IFluidHandleContext.absolutePath;
		// Back-edges retain this ancestor when any descendant is referenced.
		// Forward edges retain all bound children with their ancestor, giving the subtree one GC lifetime.
		// These cycles do not retain the aggregate when it is unreachable from the container's GC root.
		builder.addRouteToAllNodes(path);
		const children: string[] = [];
		for (const [id] of this.contexts) {
			if (!this.contexts.isNotBound(id)) {
				children.push(`${path}/${id}`);
			}
		}
		builder.addNode("/", children);
		return builder.getGCData();
	}
}

function readEnvelope(value: unknown): IEnvelope<unknown> {
	if (
		typeof value !== "object" ||
		value === null ||
		!("address" in value) ||
		typeof value.address !== "string" ||
		!("contents" in value)
	) {
		throw new DataCorruptionError("Invalid channel envelope", {});
	}
	return { address: value.address, contents: value.contents };
}

function readOperation(value: unknown): { content: unknown } {
	if (
		typeof value !== "object" ||
		value === null ||
		!("type" in value) ||
		value.type !== "op" ||
		!("content" in value)
	) {
		throw new DataCorruptionError("Invalid leaf operation", {});
	}
	return { content: value.content };
}
