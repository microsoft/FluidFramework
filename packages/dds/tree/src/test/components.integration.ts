/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/*
 * Executable example of independently authored, mutually recursive, encapsulated schema components.
 * The example editor has text, rows, and columns; rows and columns accept the application's final
 * selected item types without importing each other's implementations.
 * For a fully known type set, ordinary recursive schema definitions suffice; recursion alone
 * does not require the Component utilities.
 *
 * The regions represent separate modules kept together here for readability and testing.
 * Item libraries import the shared contracts; application composition imports the libraries.
 * Consumers navigate logical children and edit/observe text using only public contracts.
 * Erasure hides stored fields from TypeScript consumers, not from runtime reflection or access.
 *
 * Tests cover the consumer task, schema identity and isolation, rejected unregistered types,
 * and construction by consumers that know only the shared schema contract.
 * Independent views exercise the model without testing network delivery or concurrent merging.
 *
 * Companion guide (includes snippets from this file):
 * https://fluidframework.com/docs/data-structures/tree/schema-patterns/composing-schema-libraries
 * See openPolymorphism.integration.ts for alternative patterns, creation-menu metadata, and edge cases.
 */

import { strict as assert } from "node:assert";

import {
	SchemaFactory,
	Tree,
	TreeViewConfiguration,
	type TreeNode,
} from "@fluidframework/tree";
import {
	Component,
	eraseSchemaDetails,
	type ErasedNode,
	type ErasedSchema,
} from "@fluidframework/tree/alpha";
import { createIndependentTreeView } from "@fluidframework/tree/beta";

// #region Shared contracts: no imports of item implementations

/**
 * Logical children, independent of how each item stores them.
 */
export interface ItemMembers {
	getItems(): readonly Item[];
}

export type Item = TreeNode & ItemMembers;

/**
 * Runtime schema and domain construction available without a concrete component's exports.
 */
export type ItemSchema = ErasedSchema<Item> & { create(): Item };

/**
 * The outer function lists contributions; each inner getter resolves a schema after composition.
 */
export interface ItemComponent {
	readonly items: Component.LazyArray<ItemSchema>;
}

export interface GroupMembers extends ItemMembers {
	readonly orientation: "horizontal" | "vertical";
	add(item: Item): void;
}

// #endregion

// #region Text library: no dependency on either group library

export interface TextItemMembers extends ItemMembers {
	readonly text: string;
	replaceText(text: string): void;
}

export type TextItem = ErasedNode<TextItemMembers, "com.example.editor.text.TextItem">;
export type TextItemSchema = ErasedSchema<TextItem> & { create(): TextItem };

const textFactory = new SchemaFactory("com.example.editor.text");
class TextImplementation extends textFactory.object("TextItem", {
	content: textFactory.string,
}) {
	public get text(): string {
		return this.content;
	}

	public replaceText(text: string): void {
		this.content = text;
	}

	public getItems(): readonly Item[] {
		return [];
	}

	public static create(): TextImplementation {
		return new TextImplementation({ content: "New text" });
	}
}

const textSchema: TextItemSchema = eraseSchemaDetails<TextItem, { create(): TextItem }>()(
	TextImplementation,
);

// This fixed schema has no composition-dependent child types, so it can be shared across compositions.
export const textComponent = (() => ({
	items: () => [() => textSchema],
	textSchema: () => textSchema,
})) satisfies Component.Factory<ItemComponent>;

// #endregion

// #region Row library: no imports of text or column implementations

export type Row = ErasedNode<GroupMembers, "com.example.editor.row.Row">;
export type RowSchema = ErasedSchema<Row> & { create(): Row };

export const rowComponent = ((lazyComposition) => {
	// Defer schema creation until the final item set is available. Cache within this composition:
	// the contribution and rowSchema export must resolve to the same class.
	const rowSchema = Component.memoize((): RowSchema => {
		const factory = new SchemaFactory("com.example.editor.row");
		class Children extends factory.array("Children", lazyComposition().getComposed("items")) {}
		class RowImplementation extends factory.object("Row", { children: Children }) {
			public readonly orientation = "horizontal";

			public getItems(): readonly Item[] {
				return [...this.children];
			}

			public add(item: Item): void {
				// The shared contract cannot express every contributed schema's insertion type.
				// Runtime schema checks still reject items outside this composition.
				this.children.insertAtEnd(item as never);
			}

			public static create(): RowImplementation {
				return new RowImplementation({ children: [] });
			}
		}
		return eraseSchemaDetails<Row, { create(): Row }>()(RowImplementation);
	});
	return { items: () => [rowSchema], rowSchema };
}) satisfies Component.Factory<ItemComponent>;

// #endregion

// #region Column library: same public operations, distinct stored identities

export type Column = ErasedNode<GroupMembers, "com.example.editor.column.Column">;
export type ColumnSchema = ErasedSchema<Column> & { create(): Column };

export const columnComponent = ((lazyComposition) => {
	// Use the row library's lifecycle, but independent schema identities and no implementation import.
	const columnSchema = Component.memoize((): ColumnSchema => {
		const factory = new SchemaFactory("com.example.editor.column");
		class Children extends factory.array("Children", lazyComposition().getComposed("items")) {}
		class ColumnImplementation extends factory.object("Column", { children: Children }) {
			public readonly orientation = "vertical";

			public getItems(): readonly Item[] {
				return [...this.children];
			}

			public add(item: Item): void {
				// As in the row library, membership is checked by the runtime schema.
				this.children.insertAtEnd(item as never);
			}

			public static create(): ColumnImplementation {
				return new ColumnImplementation({ children: [] });
			}
		}
		return eraseSchemaDetails<Column, { create(): Column }>()(ColumnImplementation);
	});
	return { items: () => [columnSchema], columnSchema };
}) satisfies Component.Factory<ItemComponent>;

// #endregion

// #region Application composition: select implementations before creating views

// Root configuration and node construction can force evaluation, so they follow composition.
const editorComposition = Component.compose([textComponent, rowComponent, columnComponent]);
const EditorText = editorComposition.getComponent(textComponent).textSchema();
const EditorRow = editorComposition.getComponent(rowComponent).rowSchema();
const EditorColumn = editorComposition.getComponent(columnComponent).columnSchema();
const appFactory = new SchemaFactory("com.example.editor.app");
class Document extends appFactory.object("Document", { layout: EditorColumn }) {}
const configuration = new TreeViewConfiguration({ schema: Document });

function createEditorView() {
	const view = createIndependentTreeView(configuration);
	const column = EditorColumn.create();
	const row = EditorRow.create();
	const nestedColumn = EditorColumn.create();
	nestedColumn.add(EditorText.create());
	row.add(nestedColumn);
	column.add(row);
	view.initialize({ layout: column });
	return view;
}

// #endregion

// #region Consumer: navigate public children, then narrow using the public schema

function findText(item: Item, schema: TextItemSchema): TextItem | undefined {
	if (Tree.is(item, schema)) {
		return item;
	}
	for (const child of item.getItems()) {
		const text = findText(child, schema);
		if (text !== undefined) {
			return text;
		}
	}
	return undefined;
}

/**
 * A synchronous consumer example. An interactive UI keeps the subscription until teardown and
 * rebinds it when supplied a different node; subscribing does not track the path used to find it.
 */
function editExistingText(
	view: ReturnType<typeof createEditorView>,
	display: (text: string) => void,
): void {
	const text = findText(view.root.layout, EditorText);
	if (text === undefined) {
		throw new Error("The document has no text item to edit.");
	}
	const refresh = () => display(text.text);
	refresh();
	const unsubscribe = Tree.on(text, "treeChanged", refresh);
	try {
		text.replaceText("Updated text");
	} finally {
		unsubscribe();
	}
}

// #endregion

describe("Component library walkthrough", () => {
	it("finds, edits, and observes nested text through encapsulated contracts", () => {
		const view = createEditorView();
		const root = view.root.layout;
		const row = root.getItems()[0];
		assert(Tree.is(row, EditorRow));
		const column = row.getItems()[0];
		assert(Tree.is(column, EditorColumn));
		assert.equal(root.orientation, "vertical");
		assert.equal(row.orientation, "horizontal");
		const observed: string[] = [];
		let layoutChanges = 0;
		const unsubscribe = Tree.on(root, "treeChanged", () => {
			layoutChanges += 1;
		});
		try {
			editExistingText(view, (value) => observed.push(value));
			assert.deepEqual(observed, ["New text", "Updated text"]);
			const text = findText(root, EditorText);
			assert(text !== undefined);
			assert.equal(text, column.getItems()[0]);
			text.replaceText("After unsubscribe");
			assert.deepEqual(observed, ["New text", "Updated text"]);
			assert(layoutChanges > 0);
			// @ts-expect-error Stored fields are absent from the exported group contract.
			assert.notEqual(root.children, undefined);
			// @ts-expect-error Stored text is accessed through public operations instead.
			assert.equal(text.content, "After unsubscribe");
		} finally {
			unsubscribe();
			view.dispose();
		}
	});

	it("reports a missing text item instead of silently skipping the consumer task", () => {
		const view = createIndependentTreeView(configuration);
		view.initialize({ layout: EditorColumn.create() });
		assert.throws(() => editExistingText(view, () => {}), /no text item/);
		view.dispose();
	});

	it("reuses configured schemas without sharing document state", () => {
		const first = createEditorView();
		const second = createEditorView();
		try {
			assert(Tree.is(first.root.layout, EditorColumn));
			assert(Tree.is(second.root.layout, EditorColumn));
			editExistingText(first, () => {});
			assert.equal(findText(second.root.layout, EditorText)?.text, "New text");
		} finally {
			first.dispose();
			second.dispose();
		}
	});

	it("shares schema identities within a composition, not across dependent configurations", () => {
		// Sharing classes within one composition avoids duplicate identifiers.
		// Sharing these group classes between compositions would retain the wrong allowed types:
		// only the first composition permits text. The fixed text schema has no such dependency.
		const first = Component.compose([textComponent, rowComponent, columnComponent]);
		const second = Component.compose([rowComponent, columnComponent]);
		const Row = first.getComponent(rowComponent).rowSchema();
		const Column = first.getComponent(columnComponent).columnSchema();
		assert.equal(first.getComposed("items")[1](), Row);
		assert.equal(first.getComponent(rowComponent).rowSchema(), Row);
		assert.equal(first.getComposed("items")[2](), Column);
		assert.notEqual(second.getComponent(rowComponent).rowSchema(), Row);
		assert.notEqual(second.getComponent(columnComponent).columnSchema(), Column);
		assert.notEqual(Row.identifier, Column.identifier);
	});

	it("rejects unregistered items at both public insertion boundaries", () => {
		const composition = Component.compose([rowComponent, columnComponent]);
		const Row = composition.getComponent(rowComponent).rowSchema();
		const Column = composition.getComponent(columnComponent).columnSchema();
		assert.throws(() => Row.create().add(EditorText.create()), /schema/i);
		assert.throws(() => Column.create().add(EditorText.create()), /schema/i);
	});

	it("constructs through shared schema contracts without knowing concrete component exports", () => {
		// Widen to the shared contract to model an application that discovers contributed schemas
		// rather than naming EditorText or EditorRow. A creation menu can use this same contract,
		// optionally extended with labels, without importing each implementation.
		// Contributions are selected before configuration, not registered into a live model.
		// Adding allowed types for existing documents requires schema-evolution planning.
		const contributions: readonly Component.Factory<ItemComponent>[] = [
			textComponent,
			rowComponent,
			columnComponent,
		];
		const composition = Component.compose(contributions);
		const schemas = composition.getComposed("items");
		const view = createIndependentTreeView(
			new TreeViewConfiguration({ schema: SchemaFactory.optional(schemas) }),
		);
		view.initialize(undefined);
		// Selecting the first contribution stands in for a user's choice; it is not a default policy.
		const schema = schemas[0]();
		view.root = schema.create();
		assert(Tree.is(view.root, schema));
		view.dispose();
	});
});
