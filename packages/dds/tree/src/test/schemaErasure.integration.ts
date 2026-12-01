/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";

import {
	SchemaFactory,
	Tree,
	TreeViewConfiguration,
	type TreeView,
} from "@fluidframework/tree";
import {
	createIndependentTreeBeta,
	eraseSchemaDetails,
	SchemaFactoryAlpha,
	StagedSchemaUpgradePolicy,
	TreeViewConfigurationAlpha,
	type ErasedNode,
	type ErasedSchema,
} from "@fluidframework/tree/alpha";
import { createIndependentTreeView } from "@fluidframework/tree/beta";

// #region Library public API: these are the declarations consumers import

/**
 * Text and display operations, without the stored fields.
 */
export interface TextItemMembers {
	readonly text: string;
	replaceText(text: string): void;
	getCssColor(): string;
	setColor(color: string): void;
}

/**
 * Retain node identity for embedding, type checks, and change subscriptions.
 */
export type TextItem = ErasedNode<TextItemMembers, "com.example.editor.TextItem">;

/**
 * Construct new content without exposing its stored object shape.
 */
export interface TextItemStatics {
	create(text: string): TextItem;
}

// #endregion

// #region Library implementation: callers do not import this class

const factory = new SchemaFactory("com.example.editor");

class TextItemImplementation
	extends factory.object("TextItem", {
		content: factory.string,
		color: factory.optional(factory.string),
	})
	implements TextItemMembers
{
	public get text(): string {
		return this.content;
	}

	public replaceText(text: string): void {
		this.content = text;
	}

	public getCssColor(): string {
		return this.color ?? "black";
	}

	public setColor(color: string): void {
		this.color = color;
	}

	public static create(text: string): TextItemImplementation {
		return new TextItemImplementation({ content: text });
	}
}

/**
 * The exported value supports embedding and construction without exposing the implementation.
 * Erasure changes the TypeScript surface, not the runtime schema or stored representation.
 */
export const TextItem: TextItemStatics & ErasedSchema<TextItem> = eraseSchemaDetails<
	TextItem,
	TextItemStatics
>()(TextItemImplementation);

// #endregion

// #region Application consumers: depend only on TextItem's public contract

const applicationFactory = new SchemaFactory("com.example.editor.app");
class Document extends applicationFactory.object("Document", { item: TextItem }) {}

function createDocumentView(text: string) {
	const view = createIndependentTreeView(new TreeViewConfiguration({ schema: Document }));
	view.initialize({ item: TextItem.create(text) });
	return view;
}

function editAndObserveItem(
	view: TreeView<typeof Document>,
	display: (text: string, cssColor: string) => void,
): void {
	const item = view.root.item;
	const refresh = () => display(item.text, item.getCssColor());
	refresh();

	const unsubscribe = Tree.on(item, "treeChanged", refresh);
	try {
		item.replaceText("Updated");
		item.setColor("red");
	} finally {
		unsubscribe();
	}
}

describe("Schema erasure library walkthrough", () => {
	it("constructs new content through the domain factory", () => {
		const item: TextItem = TextItem.create("Hello");
		assert.equal(item.text, "Hello");
		assert.equal(item.getCssColor(), "black");
		assert(Tree.is(item, TextItem));
		// @ts-expect-error Stored fields are not part of the public contract.
		assert.equal(item.content, "Hello");
	});

	it("reads, edits, and observes an existing item without accessing stored fields", () => {
		const view = createDocumentView("Hello");
		const observed: string[] = [];
		editAndObserveItem(view, (text, cssColor) => {
			observed.push(`${text}: ${cssColor}`);
		});
		assert.equal(view.root.item.text, "Updated");
		assert.equal(view.root.item.getCssColor(), "red");
		assert.deepEqual(observed, ["Hello: black", "Updated: black", "Updated: red"]);
		const observationCount = observed.length;
		view.root.item.replaceText("After unsubscribe");
		assert.equal(observed.length, observationCount);
		view.dispose();
	});

	it("reuses the application schema without sharing document state", () => {
		const first = createDocumentView("First");
		const second = createDocumentView("Second");
		assert(Tree.is(first.root, Document));
		assert(Tree.is(second.root, Document));
		first.root.item.replaceText("Changed");
		assert.equal(first.root.item.text, "Changed");
		assert.equal(second.root.item.text, "Second");
		first.dispose();
		second.dispose();
	});
});

// #endregion

// #region A later library release: same identifier and fields, an additional color representation

const rgbFactory = new SchemaFactoryAlpha("com.example.editor");
class RgbColor extends rgbFactory.object("RgbColor", {
	r: rgbFactory.number,
	g: rgbFactory.number,
	b: rgbFactory.number,
}) {}
const stagedRgb = rgbFactory.staged(RgbColor);
const rgbUpgrade = stagedRgb.metadata.stagedSchemaUpgrade;
assert(rgbUpgrade !== undefined);

/**
 * An additive operation in the RGB-capable release.
 * The document must permit RGB values before this operation can write them.
 */
export interface RgbTextItemMembers extends TextItemMembers {
	setRgbColor(r: number, g: number, b: number): void;
}

export type RgbTextItem = ErasedNode<RgbTextItemMembers, "com.example.editor.TextItem">;
export interface RgbTextItemStatics {
	create(text: string): RgbTextItem;
}

class RgbTextItemImplementation
	extends rgbFactory.object("TextItem", {
		content: rgbFactory.string,
		color: rgbFactory.optional(rgbFactory.types([rgbFactory.string, stagedRgb])),
	})
	implements RgbTextItemMembers
{
	public get text(): string {
		return this.content;
	}

	public replaceText(text: string): void {
		this.content = text;
	}

	public getCssColor(): string {
		const color = this.color;
		return color === undefined
			? "black"
			: typeof color === "string"
				? color
				: `rgb(${color.r}, ${color.g}, ${color.b})`;
	}

	public setColor(color: string): void {
		this.color = color;
	}

	public setRgbColor(r: number, g: number, b: number): void {
		const color = this.color;
		if (color !== undefined && typeof color !== "string") {
			color.r = r;
			color.g = g;
			color.b = b;
		} else {
			this.color = new RgbColor({ r, g, b });
		}
	}

	public static create(text: string): RgbTextItemImplementation {
		return new RgbTextItemImplementation({ content: text });
	}
}

export const RgbTextItem: RgbTextItemStatics & ErasedSchema<RgbTextItem> = eraseSchemaDetails<
	RgbTextItem,
	RgbTextItemStatics
>()(RgbTextItemImplementation);

const rgbEnabledConfiguration = new TreeViewConfigurationAlpha({
	schema: RgbTextItem,
	stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(rgbUpgrade),
});
const rgbDisabledConfiguration = new TreeViewConfigurationAlpha({ schema: RgbTextItem });

describe("Encapsulated text schema rollout", () => {
	for (const state of ["original", "upgraded-string", "upgraded-rgb"] as const) {
		it(`opens ${state} documents with the supported consumer contracts`, () => {
			const consumers = [
				["string-only", new TreeViewConfigurationAlpha({ schema: TextItem })],
				["RGB disabled", rgbDisabledConfiguration],
				["RGB enabled", rgbEnabledConfiguration],
			] as const;
			for (const [consumer, configuration] of consumers) {
				const tree = createIndependentTreeBeta();
				const original = tree.viewWith(new TreeViewConfiguration({ schema: TextItem }));
				original.initialize(TextItem.create("Existing text"));
				original.root.setColor("red");
				original.dispose();
				if (state !== "original") {
					const writer = tree.viewWith(rgbEnabledConfiguration);
					writer.upgradeSchema();
					if (state === "upgraded-rgb") {
						writer.root.setRgbColor(255, 0, 0);
					}
					writer.dispose();
				}

				const view = tree.viewWith<TextItemStatics & ErasedSchema<TextItem>>(configuration);
				const supported = consumer !== "string-only" || state === "original";
				assert.equal(
					view.compatibility.canView || view.compatibility.canUpgrade,
					supported,
					consumer,
				);
				if (supported) {
					if (!view.compatibility.canView) {
						view.upgradeSchema();
					}
					const item: TextItem = view.root;
					assert.equal(item.text, "Existing text");
					assert.equal(
						item.getCssColor(),
						state === "upgraded-rgb" ? "rgb(255, 0, 0)" : "red",
					);
					item.replaceText("Edited");
					assert.equal(item.text, "Edited");
				}
				view.dispose();
			}
		});
	}

	it("rejects RGB writes before the document permits them", () => {
		const view = createIndependentTreeView(rgbDisabledConfiguration);
		view.initialize(RgbTextItem.create("Staged"));
		assert.equal(view.root.getCssColor(), "black");
		assert.throws(() => view.root.setRgbColor(255, 0, 0));
		view.dispose();
	});

	it("observes descendant edits with upgrades disabled on an already-upgraded document", () => {
		const tree = createIndependentTreeBeta();
		const writer = tree.viewWith(rgbEnabledConfiguration);
		writer.initialize(RgbTextItem.create("Existing text"));
		writer.root.setRgbColor(255, 0, 0);
		writer.dispose();

		const view = tree.viewWith(rgbDisabledConfiguration);
		const item: TextItem = view.root;
		const observed: string[] = [];
		let rootChanges = 0;
		const unsubscribe = Tree.on(item, "treeChanged", () => {
			observed.push(item.getCssColor());
		});
		const unsubscribeRoot = Tree.on(item, "nodeChanged", () => {
			rootChanges += 1;
		});
		try {
			view.root.setRgbColor(128, 0, 0);
			assert.equal(item.getCssColor(), "rgb(128, 0, 0)");
			assert.equal(observed.at(-1), "rgb(128, 0, 0)");
			assert.equal(rootChanges, 0);
		} finally {
			unsubscribe();
			unsubscribeRoot();
		}
		const observationCount = observed.length;
		view.root.setRgbColor(64, 0, 0);
		assert.equal(observed.length, observationCount);
		view.dispose();
	});
});

// #endregion
