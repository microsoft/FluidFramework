/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	type ApiItem,
	ApiItemKind,
	ApiMethod,
	ApiModel,
	ApiProperty,
	ReleaseTag,
} from "@microsoft/api-extractor-model";
import { TSDocParser } from "@microsoft/tsdoc";
import { expect } from "chai";
import type { Table } from "mdast";

import type { Section } from "../../mdast/index.js";
import {
	createClass,
	createInterface,
	createMethod,
	createPackage,
	createProperty,
	createReferenceToken,
	createTypeAlias,
} from "../../test/index.js";
import {
	type ApiItemTransformationConfiguration,
	type ApiItemTransformationOptions,
	getApiItemTransformationConfigurationWithDefaults,
	HierarchyKind,
} from "../configuration/index.js";
import { transformApiTypeLike } from "../default-implementations/index.js";
import { createFunctionLikeSummaryTable, createSignatureSection } from "../helpers/index.js";
import { getLinkForApiItem } from "../utilities/index.js";

/**
 * Creates a transformation configuration for an in-memory package named `test-api`.
 *
 * @remarks
 * Registering the declarations in one model lets the transform resolve references between them.
 * The layout callback returns only the member sections, so the tests can inspect their nodes without rendering Markdown.
 */
function createConfig(
	items: ApiItem[],
	options: Omit<ApiItemTransformationOptions, "apiModel"> = {},
): ApiItemTransformationConfiguration {
	const apiModel = new ApiModel();
	apiModel.addMember(createPackage("test-api", ...items));
	return getApiItemTransformationConfigurationWithDefaults({
		apiModel,
		...options,

		defaultSectionLayout: (_item, sections) => sections ?? [],
	});
}

/**
 * Finds the summary table under a section heading.
 *
 * @throws If the section is absent or its first child is not a table.
 */
function getTable(sections: readonly Section[], heading: string): Table {
	const table = sections.find((section) => section.heading?.title === heading)?.children[0];
	if (table?.type !== "table") {
		throw new Error(`Expected a table in the ${heading} section.`);
	}
	return table;
}

/**
 * Returns a summary table's column names in header order.
 *
 * @remarks
 * Empty optional columns are omitted, so a column such as `Type` need not have the same index in every fixture.
 */
function getColumnNames(table: Table): string[] {
	return table.children[0].children.map((cell) => {
		const [label] = cell.children;
		if (label?.type !== "text") {
			throw new Error("Expected a text label in the table header.");
		}
		return label.value;
	});
}

/**
 * Creates a class method with an empty signature and the specified overload and access flags.
 */
function createClassMethod(
	name: string,
	options: { isProtected?: boolean; isStatic?: boolean; overloadIndex?: number } = {},
): ApiMethod {
	return new ApiMethod({
		name,
		docComment: undefined,
		releaseTag: ReleaseTag.Public,
		isAbstract: false,
		isOptional: false,
		isProtected: false,
		isStatic: false,
		overloadIndex: 1,
		...options,
		parameters: [],
		typeParameters: [],
		excerptTokens: [],
		returnTypeTokenRange: { startIndex: 0, endIndex: 0 },
	});
}

describe("transformApiTypeLike", () => {
	// A method link can target a heading on the declaring type's page or a separate method document.
	// In either layout the name must identify the individual overload; the Declared By link is shared.
	for (const layout of [HierarchyKind.Section, HierarchyKind.Document] as const) {
		it(`links each forwarded overload to its own ${layout} and the declaring type`, () => {
			const methods = [createMethod("read"), createMethod("read", { overloadIndex: 2 })];
			const base = createInterface("Reader", { members: methods });
			const alias = createTypeAlias(
				"Forwarded",
				createReferenceToken("Reader", "test-api!Reader:interface"),
			);
			const config = createConfig([base, alias], {
				includeInheritedMembers: true,
				hierarchy: { [ApiItemKind.MethodSignature]: layout },
			});
			const sections = transformApiTypeLike(alias, config, () =>
				expect.fail("A forwarding alias owns no method details."),
			);
			expect(sections.map((section) => section.heading?.title)).to.deep.equal(["Methods"]);
			const table = getTable(sections, "Methods");
			expect(getColumnNames(table)).to.deep.equal(["Method", "Declared By", "Description"]);
			const rows = table.children.slice(1);
			expect(rows).to.have.length(methods.length);
			for (const [index, method] of methods.entries()) {
				const [name, owner] = rows[index].children;
				const label = `${config.getLinkTextForItem(method)} - overload ${method.overloadIndex}`;
				expect(name.children).to.deep.equal([getLinkForApiItem(method, config, label)]);
				expect(owner.children).to.deep.equal([getLinkForApiItem(base, config)]);
			}
		});
	}

	it("does not label an inherited instance method as an overload of a static method", () => {
		const read = createClassMethod("read");
		const staticOverloads = [
			createClassMethod("read", { isStatic: true }),
			createClassMethod("read", { isStatic: true, overloadIndex: 2 }),
		];
		const base = createClass("Base", [read, ...staticOverloads]);
		const derived = createClass("Derived", [], base);
		const config = createConfig([base, derived], { includeInheritedMembers: true });
		const sections = transformApiTypeLike(derived, config, () =>
			expect.fail("Inherited methods have no local details."),
		);
		const table = getTable(sections, "Methods");

		// Only the two static methods overload one another. The instance row keeps its configured link text.
		expect(table.children.slice(1).map((row) => row.children[0].children)).to.deep.equal([
			[getLinkForApiItem(read, config)],
		]);
		const staticRows = getTable(sections, "Static Methods").children.slice(1);
		expect(staticRows.map((row) => row.children[0].children)).to.deep.equal(
			staticOverloads.map((method) => [
				getLinkForApiItem(method, config, `read() - overload ${method.overloadIndex}`),
			]),
		);
	});

	it("labels only forwarded overloads with matching visible link text", () => {
		const methods = [1, 2, 3, 4].map((overloadIndex) =>
			createMethod("read", { overloadIndex }),
		);
		const base = createInterface("Reader", { members: methods });
		const alias = createTypeAlias(
			"Forwarded",
			createReferenceToken("Reader", "test-api!Reader:interface"),
		);

		// Rows 1 and 3 collide. Row 2 has the same label as an excluded overload, not a visible one.
		const config = createConfig([base, alias], {
			includeInheritedMembers: true,
			exclude: (item) => item === methods[3],
			getLinkTextForItem: (item) =>
				item === methods[1] || item === methods[3] ? "read asynchronously" : item.displayName,
		});
		for (const owner of [base, alias]) {
			const table = getTable(
				transformApiTypeLike(owner, config, () => []),
				"Methods",
			);
			const links = table.children.slice(1).map((row) => row.children[0].children);

			// The ordinary declaring page keeps its configured names even if they repeat.
			const expected: (string | undefined)[] =
				owner === base
					? [undefined, undefined, undefined]
					: ["read - overload 1", "read asynchronously", "read - overload 3"];
			expect(links).to.deep.equal(
				expected.map((text, i) => [getLinkForApiItem(methods[i], config, text)]),
			);
		}
	});

	it("distinguishes same-index methods from a merged class and interface without retargeting either link", () => {
		const classMethod = createClassMethod("read");
		const signature = createMethod("read", { returnType: "number" });
		const reader = createClass("Reader", [classMethod]);
		const augmentation = createInterface("Reader", { members: [signature] });
		const derived = createClass("Derived", [], reader);
		const config = createConfig([reader, augmentation, derived], {
			includeInheritedMembers: true,
		});

		// Supply both visible rows directly: the table must not use the declaring container's
		// sibling list, which cannot contain the other owner's overload 1.
		const table = createFunctionLikeSummaryTable([classMethod, signature], "Method", config, {
			summaryOwner: derived,
		});
		expect(table?.children.slice(1).map((row) => row.children[0].children)).to.deep.equal([
			[getLinkForApiItem(classMethod, config, "read() - overload 1 (Class Reader)")],
			[getLinkForApiItem(signature, config, "read() - overload 1 (Interface Reader)")],
		]);
	});

	it("groups members by kind, specializes inherited types, and generates details only for local declarations", () => {
		const value = createProperty("item2", { type: "T" });
		const event = createProperty("changed", {
			documentComment: new TSDocParser().parseString("/** @eventProperty */").docComment,
		});
		const base = createInterface("Base", {
			typeParameters: { T: undefined },
			members: [value, event],
		});
		const local = createProperty("item10");
		const method = createMethod("reset");
		const derived = createInterface("Derived", {
			bases: [[createReferenceToken("Base", "test-api!Base:interface"), "<string>"]],
			members: [local, method],
		});
		const config = createConfig([base, derived], { includeInheritedMembers: true });

		// Recording the child-content requests checks ownership independently of what the detail sections contain.
		// Inherited items belong in the summary tables but must not trigger detail generation on Derived.
		const detailItems: ApiItem[] = [];
		const sections = transformApiTypeLike(derived, config, (item) => {
			detailItems.push(item);
			return [];
		});
		expect(sections.map((section) => section.heading?.title)).to.deep.equal([
			"Events",
			"Properties",
			"Methods",
			"Property Details",
			"Method Details",
		]);
		expect(detailItems).to.deep.equal([local, method]);

		const properties = getTable(sections, "Properties");
		const columns = getColumnNames(properties);
		expect(columns.slice(0, 2)).to.deep.equal(["Property", "Inherited From"]);

		// The first row is Base<T>.item2: its links still point to Base, but its type comes from Base<string>.
		// The local item10 sorts after it and has no declaring base to link to.
		const rows = properties.children.slice(1);
		expect(rows.map((row) => row.children[0].children)).to.deep.equal([
			[getLinkForApiItem(value, config)],
			[getLinkForApiItem(local, config)],
		]);
		expect(rows[0].children[1].children).to.deep.equal([getLinkForApiItem(base, config)]);
		expect(rows[1].children[1].children).to.be.empty;
		expect(rows[0].children[columns.indexOf("Type")].children).to.deep.equal([
			{ type: "text", value: "string" },
		]);

		const events = getTable(sections, "Events");
		expect(events.children[1].children[0].children).to.deep.equal([
			getLinkForApiItem(event, config),
		]);
		expect(events.children[1].children[1].children).to.deep.equal([
			getLinkForApiItem(base, config),
		]);
		expect(getColumnNames(getTable(sections, "Methods"))).not.to.include("Inherited From");
	});

	it("labels only the inherited callable property whose type requires a fallback", () => {
		const shadowed = createProperty("shadowed", { type: "<T>() => T" });
		const unrelated = createProperty("unrelated", { type: "<U>() => U" });
		const base = createInterface("Base", {
			typeParameters: { T: undefined },
			members: [shadowed, unrelated],
		});
		const derived = createInterface("Derived", {
			bases: [[createReferenceToken("Base", "test-api!Base:interface"), "<string>"]],
		});
		const config = createConfig([base, derived], { includeInheritedMembers: true });
		const table = getTable(
			transformApiTypeLike(derived, config, () => []),
			"Properties",
		);
		const typeColumn = getColumnNames(table).indexOf("Type");

		// Both signatures must remain generic. Only the one that mentions T needs a label;
		// marking the entire table would incorrectly suggest that the U signature also needed substitution.
		const rows = table.children.slice(1).map(({ children }) => ({
			name: children[0].children,
			type: children[typeColumn].children,
		}));
		expect(rows).to.deep.equal([
			{
				name: [getLinkForApiItem(shadowed, config)],
				type: [
					{ type: "text", value: "<T>() => T" },
					{ type: "text", value: " (as declared)" },
				],
			},
			{
				name: [getLinkForApiItem(unrelated, config)],
				type: [{ type: "text", value: "<U>() => U" }],
			},
		]);
	});

	it("links only documented types or explicit URI overrides in specialized member cells", () => {
		const value = createProperty("value", { type: "T" });
		const read = createMethod("read", { returnType: "T" });
		const base = createInterface("Base", {
			typeParameters: { T: undefined },
			members: [value, read],
		});
		const hidden = createInterface("Hidden");
		const beta = createInterface("Beta", { releaseTag: ReleaseTag.Beta });
		const external = createInterface("External");
		const visible = createInterface("Visible");

		// One union puts all four link policies in the same type cell: explicitly excluded, below
		// the release cutoff, excluded with an external destination, and visible in this suite.
		const derived = createInterface("Derived", {
			bases: [
				[
					createReferenceToken("Base", "test-api!Base:interface"),
					"<",
					createReferenceToken("Hidden", "test-api!Hidden:interface"),
					" | ",
					createReferenceToken("Beta", "test-api!Beta:interface"),
					" | ",
					createReferenceToken("External", "test-api!External:interface"),
					" | ",
					createReferenceToken("Visible", "test-api!Visible:interface"),
					">",
				],
			],
		});
		const config = createConfig([base, hidden, beta, external, visible, derived], {
			includeInheritedMembers: true,
			minimumReleaseLevel: ReleaseTag.Public,
			exclude: (item) => item === hidden || item === external,
			getUriBaseOverrideForItem: (item) =>
				item === external ? "https://example.com/api" : undefined,
		});
		const sections = transformApiTypeLike(derived, config, () => []);
		for (const [heading, column, member] of [
			["Properties", "Type", value],
			["Methods", "Return Type", read],
		] as const) {
			const table = getTable(sections, heading);
			const cells = table.children[1].children;

			// Filtering the type argument must not strip the member or declaring type links from the row.
			expect(cells[0].children).to.deep.equal([getLinkForApiItem(member, config)]);
			expect(cells[1].children).to.deep.equal([getLinkForApiItem(base, config)]);
			expect(cells[getColumnNames(table).indexOf(column)].children).to.deep.equal([
				{ type: "text", value: "Hidden" },
				{ type: "text", value: " | " },
				{ type: "text", value: "Beta" },
				{ type: "text", value: " | " },
				getLinkForApiItem(external, config, "External"),
				{ type: "text", value: " | " },
				getLinkForApiItem(visible, config, "Visible"),
			]);
		}
	});

	it("omits base members by default and does not inline details for a local member with its own document", () => {
		const base = createInterface("Base", { members: [createMethod("read")] });
		const hidden = createInterface("Position");
		const local = createProperty("position", {
			type: createReferenceToken("Position", "test-api!Position:interface"),
		});
		const derived = createInterface("Derived", {
			bases: [createReferenceToken("Base", "test-api!Base:interface")],
			members: [local],
		});

		// `PropertySignature` alone controls the interface member's document, even though its table is titled "Properties".
		const config = createConfig([base, derived, hidden], {
			exclude: (item) => item === hidden,
			hierarchy: {
				[ApiItemKind.PropertySignature]: HierarchyKind.Document,
			},
		});
		const sections = transformApiTypeLike(derived, config, () =>
			expect.fail("The local property has its own document."),
		);
		expect(sections.map((section) => section.heading?.title)).to.deep.equal(["Properties"]);
		const properties = getTable(sections, "Properties");
		expect(getColumnNames(properties)).not.to.include("Inherited From");
		expect(properties.children[1].children[0].children).to.deep.equal([
			getLinkForApiItem(local, config),
		]);

		// The visibility rule for specialized types does not change ordinary excerpt links.
		const typeCell =
			properties.children[1].children[getColumnNames(properties).indexOf("Type")];
		expect(typeCell.children).to.deep.equal([getLinkForApiItem(hidden, config, "Position")]);
	});

	for (const inlineClassMembers of [true, false]) {
		it(`keeps shared detail headings when only ${inlineClassMembers ? "class members" : "signatures"} are inline`, () => {
			const eventComment = new TSDocParser().parseString("/** @eventProperty */").docComment;
			const propertyOptions = {
				isAbstract: false,
				isOptional: false,
				isProtected: false,
				isReadonly: true,
				isStatic: false,
				releaseTag: ReleaseTag.Public,
				excerptTokens: [],
				propertyTypeTokenRange: { startIndex: 0, endIndex: 0 },
			};
			const classMembers = [
				new ApiProperty({ ...propertyOptions, name: "changed", docComment: eventComment }),
				new ApiProperty({ ...propertyOptions, name: "position", docComment: undefined }),
				createClassMethod("read"),
			];
			const signatures = [
				createProperty("reset", { documentComment: eventComment }),
				createProperty("offset"),
				createMethod("write"),
			];

			// Give each group both kinds in one transform input. Filtering the whole group would
			// either drop the inline member or duplicate a member that has its own document.
			const mixed = createClass("Mixed", [...classMembers, ...signatures]);
			const [membersLayout, signaturesLayout] = inlineClassMembers
				? ([HierarchyKind.Section, HierarchyKind.Document] as const)
				: ([HierarchyKind.Document, HierarchyKind.Section] as const);
			const config = createConfig([mixed], {
				hierarchy: {
					[ApiItemKind.Method]: membersLayout,
					[ApiItemKind.MethodSignature]: signaturesLayout,
					[ApiItemKind.Property]: membersLayout,
					[ApiItemKind.PropertySignature]: signaturesLayout,
				},
			});
			const details: ApiItem[] = [];
			const sections = transformApiTypeLike(mixed, config, (child) => {
				details.push(child);
				return [];
			});
			expect(sections.map((section) => section.heading?.title)).to.deep.equal([
				"Events",
				"Properties",
				"Methods",
				"Event Details",
				"Property Details",
				"Method Details",
			]);
			expect(details).to.deep.equal(inlineClassMembers ? classMembers : signatures);
		});
	}

	it("keeps a class's static and instance properties in separate tables", () => {
		const options = {
			docComment: undefined,
			releaseTag: ReleaseTag.Public,
			isAbstract: false,
			isOptional: false,
			isProtected: false,
			isReadonly: true,
			excerptTokens: [],
			propertyTypeTokenRange: { startIndex: 0, endIndex: 0 },
		};
		const shared = new ApiProperty({ ...options, name: "shared", isStatic: true });
		const event = new ApiProperty({
			...options,
			name: "changed",
			isStatic: true,
			docComment: new TSDocParser().parseString("/** @eventProperty */").docComment,
		});
		const own = new ApiProperty({ ...options, name: "own", isStatic: false });
		const item = createClass("Reader", [shared, event, own]);
		const derived = createClass("Derived", [], item);
		const config = createConfig([item, derived], { includeInheritedMembers: true });
		const sections = transformApiTypeLike(item, config, () => []);

		// Reader owns each declaration. Only Derived needs the inheritance column.
		const inheritedSections = transformApiTypeLike(derived, config, () =>
			expect.fail("Only the declaring class owns details."),
		);
		for (const [heading, member] of [
			["Static Properties", shared],
			["Static Events", event],
			["Properties", own],
		] as const) {
			const table = getTable(sections, heading);
			expect(getColumnNames(table)).not.to.include("Inherited From");
			expect(table.children.slice(1).map((row) => row.children[0].children)).to.deep.equal([
				[getLinkForApiItem(member, config)],
			]);
			const inherited = getTable(inheritedSections, heading);
			expect(getColumnNames(inherited)).to.include("Inherited From");
			expect(
				inherited.children
					.slice(1)
					.map((row) => row.children.slice(0, 2).map((cell) => cell.children)),
			).to.deep.equal([
				[[getLinkForApiItem(member, config)], [getLinkForApiItem(item, config)]],
			]);
		}
		expect(
			transformApiTypeLike(derived, { ...config, includeInheritedMembers: false }, () => []),
		).to.be.empty;
	});

	it("marks inherited protected methods and properties without changing declared modifiers", () => {
		const value = new ApiProperty({
			name: "value",
			docComment: undefined,
			releaseTag: ReleaseTag.Public,
			isAbstract: false,
			isOptional: false,
			isProtected: true,
			isStatic: false,
			excerptTokens: [],
			isReadonly: true,
			propertyTypeTokenRange: { startIndex: 0, endIndex: 0 },
		});
		const read = createClassMethod("read", { isProtected: true });
		const base = createClass("Base", [value, read]);
		const derived = createClass("Derived", [], base);
		const config = createConfig([base, derived], { includeInheritedMembers: true });

		// On Base, the property already shows readonly and the method needs no Modifiers column.
		const declared = transformApiTypeLike(base, config, () => []);
		const properties = getTable(declared, "Properties");
		const readonlyModifier = { type: "inlineCode", value: "readonly" };
		const modifierColumn = getColumnNames(properties).indexOf("Modifiers");
		expect(properties.children[1].children[modifierColumn].children).to.deep.equal([
			readonlyModifier,
		]);
		expect(getColumnNames(getTable(declared, "Methods"))).not.to.include("Modifiers");

		// Derived has no local signature to show access. Its method therefore needs a Modifiers column
		// even though that column was absent on Base; its property must retain readonly as well.
		const inherited = transformApiTypeLike(derived, config, () => []);
		const protectedModifier = { type: "inlineCode", value: "protected" };
		for (const [heading, expected] of [
			["Methods", [protectedModifier]],
			["Properties", [protectedModifier, { type: "text", value: ", " }, readonlyModifier]],
		] as const) {
			const table = getTable(inherited, heading);
			const columns = getColumnNames(table);
			expect(columns).to.include("Modifiers");
			expect(table.children[1].children[columns.indexOf("Modifiers")].children).to.deep.equal(
				expected,
			);
		}
	});

	describe("override links in member signatures", () => {
		it("links an interface redeclaration to the original property", () => {
			const original = createProperty("value");
			const base = createInterface("Base", { members: [original] });
			const override = createProperty("value");
			const derived = createInterface("Derived", {
				bases: [createReferenceToken("Base", "test-api!Base:interface")],
				members: [override],
			});
			const config = createConfig([base, derived]);
			expect(createSignatureSection(override, config)?.children.at(-1)).to.deep.equal({
				type: "paragraph",
				children: [
					{ type: "strong", children: [{ type: "text", value: "Overrides" }] },
					{ type: "text", value: ": " },
					getLinkForApiItem(original, config, "Base.value"),
				],
			});
		});
	});
});
