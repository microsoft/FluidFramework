/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "assert";

import { isDocumentSharedTreeInfo } from "@fluid-private/test-version-utils";
import { LoaderHeader, type IContainer } from "@fluidframework/container-definitions/internal";
import type { ISummarizer } from "@fluidframework/container-runtime/internal";
import type { TelemetryLoggerExt } from "@fluidframework/telemetry-utils/internal";
import {
	createSummarizer,
	DataObjectFactoryType,
	summarizeNow,
	waitForContainerConnection,
	type ITestContainerConfig,
	type ITestFluidObject,
} from "@fluidframework/test-utils/internal";
import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import {
	asAlpha,
	configuredSharedTree,
	SchemaFactory,
	TreeViewConfiguration,
} from "@fluidframework/tree/internal";
import type { ISharedTree } from "@fluidframework/tree/internal/test";

import type {
	IDocumentLoaderAndSummarizer,
	IDocumentProps,
	ISummarizeResult,
} from "./DocumentCreator.js";

const sf = new SchemaFactory("history-compaction-benchmark");
class Row extends sf.object("Row", { id: sf.number, value: sf.string }) {}
class Rows extends sf.array("Rows", Row) {}
class Document extends sf.object("Document", { rows: Rows, acknowledgment: sf.number }) {}

export interface DocumentSharedTreeOptions {
	channelIds?: readonly string[];
	/** Overrides synchronization, for example to exclude an intentionally paused writer. */
	synchronize?: () => Promise<void>;
	/** Registers each container before further initialization can fail. */
	onContainerCreated?: (container: IContainer) => void;
}

/** SharedTree document lifecycle shared by document and history-compaction benchmarks. */
export class DocumentSharedTree implements IDocumentLoaderAndSummarizer {
	public readonly viewConfig = new TreeViewConfiguration({ schema: Document });
	public readonly factory: ReturnType<ReturnType<typeof configuredSharedTree>["getFactory"]>;
	public readonly config: ITestContainerConfig;
	public readonly channelIds: readonly string[];
	private readonly containers = new Set<IContainer>();
	private _mainContainer: IContainer | undefined;

	public constructor(
		private readonly props: IDocumentProps,
		private readonly options: DocumentSharedTreeOptions = {},
	) {
		assert.equal(props.documentType, "DocumentSharedTree");
		assert(isDocumentSharedTreeInfo(props.documentTypeInfo));
		assert(
			Number.isSafeInteger(props.documentTypeInfo.rowCount) &&
				props.documentTypeInfo.rowCount >= 0,
			"SharedTree row count must be a nonnegative safe integer",
		);
		this.channelIds = [...(options.channelIds ?? ["tree"])];
		assert(this.channelIds.length > 0, "A SharedTree document needs at least one channel");
		assert.equal(new Set(this.channelIds).size, this.channelIds.length);
		this.factory = configuredSharedTree({
			retainHistory: props.documentTypeInfo.retainHistory ?? true,
			minVersionForCollab: "3.14.0",
		}).getFactory();
		this.config = {
			fluidDataObjectType: DataObjectFactoryType.Test,
			registry: this.channelIds.map((id) => [id, this.factory]),
			runtimeOptions: {
				enableRuntimeIdCompressor: "on",
				summaryOptions: { summaryConfigOverrides: { state: "disabled" } },
			},
			loaderProps: { logger: props.logger },
		};
	}

	public get mainContainer(): IContainer | undefined {
		return this._mainContainer;
	}

	public get logger(): TelemetryLoggerExt | undefined {
		return this.props.logger;
	}

	public createView(tree: ISharedTree): TreeViewAlpha<typeof Document> {
		return asAlpha(tree.viewWith(this.viewConfig));
	}

	private trackContainer(container: IContainer): void {
		if (!container.closed && !container.disposed) {
			this.containers.add(container);
			const untrack = (): void => {
				this.containers.delete(container);
				container.off("closed", untrack);
				container.off("disposed", untrack);
			};
			container.once("closed", untrack);
			container.once("disposed", untrack);
		}
		this.options.onContainerCreated?.(container);
	}

	public async synchronize(): Promise<void> {
		if (this.options.synchronize !== undefined) {
			await this.options.synchronize();
		} else {
			if (this.containers.size > 0) {
				await this.props.provider.ensureSynchronized(...this.containers);
			}
		}
	}

	public async initializeDocument(
		rows?: readonly { id: number; value: string }[],
	): Promise<void> {
		assert(this._mainContainer === undefined, "The document is already initialized");
		assert(isDocumentSharedTreeInfo(this.props.documentTypeInfo));
		const initialRows =
			rows ??
			Array.from({ length: this.props.documentTypeInfo.rowCount }, (_, id) => ({
				id,
				value: "document content ".repeat(8),
			}));
		assert.equal(initialRows.length, this.props.documentTypeInfo.rowCount);
		const container = await this.props.provider.makeTestContainer(this.config);
		this._mainContainer = container;
		this.trackContainer(container);
		try {
			await waitForContainerConnection(container);
			const dataObject = (await container.getEntryPoint()) as ITestFluidObject;
			for (const id of this.channelIds) {
				const tree = await dataObject.getSharedObject<ISharedTree>(id);
				const view = this.createView(tree);
				try {
					view.initialize({
						rows: initialRows.map((row) => ({ ...row })),
						acknowledgment: 0,
					});
				} finally {
					view.dispose();
				}
			}
			await this.synchronize();
		} catch (error) {
			container.close();
			throw error;
		}
	}

	public async loadDocument(summaryVersion?: string): Promise<IContainer> {
		assert(this.mainContainer !== undefined, "Initialize the document before loading");
		const container = await this.props.provider.loadTestContainer(this.config, {
			[LoaderHeader.cache]: false,
			...(summaryVersion === undefined ? {} : { [LoaderHeader.version]: summaryVersion }),
		});
		this.trackContainer(container);
		try {
			await this.synchronize();
			return container;
		} catch (error) {
			container.close();
			throw error;
		}
	}

	public async createSummarizer(
		container: IContainer | undefined = this.mainContainer,
		summaryVersion?: string,
	): Promise<{ container: IContainer; summarizer: ISummarizer }> {
		assert(container !== undefined, "Initialize the document before summarizing");
		const result = await createSummarizer(
			this.props.provider,
			container,
			{
				...this.config,
				runtimeOptions: { ...this.config.runtimeOptions, summaryOptions: undefined },
			},
			summaryVersion,
			this.logger,
		);
		this.trackContainer(result.container);
		return result;
	}

	/** Summarizes an existing client without resuming writers excluded by the fixture. */
	public async summarizeNow(
		summarizer: ISummarizer,
		options?: Parameters<typeof summarizeNow>[1],
	): ReturnType<typeof summarizeNow> {
		await this.synchronize();
		return summarizeNow(summarizer, options);
	}

	public async summarize(
		container: IContainer | undefined,
		summaryVersion?: string,
		closeContainer: boolean = true,
	): Promise<ISummarizeResult> {
		const result = await this.createSummarizer(container, summaryVersion);
		try {
			const summary = await this.summarizeNow(result.summarizer, {
				reason: "SharedTree document benchmark",
				fullTree: true,
			});
			if (closeContainer) {
				result.summarizer.close();
			}
			return { ...result, summaryVersion: summary.summaryVersion };
		} catch (error) {
			result.summarizer.close();
			result.container.close();
			throw error;
		}
	}
}
