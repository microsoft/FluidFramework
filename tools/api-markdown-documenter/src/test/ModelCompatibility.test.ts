/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { type ApiInterface, ApiItemKind, ApiModel } from "@microsoft/api-extractor-model";
import { expect } from "chai";

import { HierarchyKind, MarkdownRenderer, type Section, transformApiModel } from "../index.js";

import { testDataDirectoryPath } from "./EndToEndTestUtilities.js";

// A caller can supply a model built with a separate installation of `@microsoft/api-extractor-model`.
// Even at the same version, the two copies have distinct JavaScript constructors and mixin symbols.
// The documenter must still produce the same link destinations and summary data from the model's public fields.
describe("caller-provided API models", () => {
	let temporaryDirectory: string;
	let model: ApiModel;
	before(async () => {
		const require = createRequire(import.meta.url);
		const entry = require.resolve("@microsoft/api-extractor-model");
		const implementation = path.dirname(entry);
		temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "documenter-model-"));

		// Load the exact same version twice with independent constructors, as in two install trees.
		// Only the model implementation needs a copy; its dependencies can be shared.
		await cp(implementation, path.join(temporaryDirectory, "model"), { recursive: true });
		await symlink(
			path.resolve(implementation, "../../.."),
			path.join(temporaryDirectory, "node_modules"),
			"junction",
		);
		const foreign = require(
			path.join(temporaryDirectory, "model", path.basename(entry)),
		) as typeof import("@microsoft/api-extractor-model");
		model = new foreign.ApiModel();

		// If Node reused the documenter's constructor, a regression to `instanceof` would still pass.
		expect(model).not.to.be.instanceOf(ApiModel);
		const apiPackage = model.loadPackage(
			path.join(testDataDirectoryPath, "simple-suite-test/test-suite-a.api.json"),
		);

		// Add the missing case to the extracted suite: overloads on the base that supplies inherited rows.
		const base = apiPackage.entryPoints[0].findMembersByName(
			"TestInterface",
		)[0] as ApiInterface;
		for (const overloadIndex of [1, 2]) {
			base.addMember(
				new foreign.ApiMethodSignature({
					name: "read",
					docComment: undefined,
					excerptTokens: [],
					isOptional: false,
					releaseTag: foreign.ReleaseTag.Public,
					overloadIndex,
					parameters: [],
					typeParameters: [],
					returnTypeTokenRange: { startIndex: 0, endIndex: 0 },
				}),
			);
		}
	});
	after(async () => {
		if (temporaryDirectory !== undefined)
			await rm(temporaryDirectory, { recursive: true, force: true });
	});

	for (const enabled of [false, true]) {
		it(`keeps property and event summaries with inheritance ${enabled ? "enabled" : "omitted"}`, () => {
			const sectionsByType = new Map<string, Section[]>();

			// Inspect sections at the layout boundary: a transform can finish successfully yet silently
			// omit properties and events because it did not recognize the caller's declarations.
			transformApiModel({
				apiModel: model,
				...(enabled ? { includeInheritedMembers: true } : {}),
				defaultSectionLayout: (item, sections) => {
					if (sections !== undefined) {
						sectionsByType.set(item.getScopedNameWithinPackage(), sections);
					}
					return sections ?? [];
				},
			});
			const headings = (name: string): (string | undefined)[] =>
				(sectionsByType.get(name) ?? []).map((s) => s.heading?.title);

			// TestInterface declares these members itself. The derived interface can only get these
			// two tables by following its bases, so it checks a different code path when enabled.
			expect(headings("TestInterface")).to.include.members(["Properties", "Events"]);
			if (enabled) {
				expect(headings("TestInterfaceExtendingOtherInterfaces")).to.include.members([
					"Properties",
					"Events",
				]);
			}
		});
	}

	it("preserves inherited property descriptions, defaults and modifiers", () => {
		const documents = transformApiModel({ apiModel: model, includeInheritedMembers: true });
		const derived = documents.find(
			({ apiItem }) => apiItem.displayName === "TestInterfaceExtendingOtherInterfaces",
		);
		if (derived === undefined) {
			throw new Error("Missing derived interface document.");
		}
		const page = MarkdownRenderer.renderDocument(derived, {}).contents;
		const basePath = "/test-suite-a/testinterface-interface";
		const ownerCell = `[TestInterface](${basePath})`;
		expect(page).to.contain(
			`| [testOptionalInterfaceProperty](${basePath}#testoptionalinterfaceproperty-propertysignature) | ${ownerCell} | \`optional\` | 0 | number | Test optional property |`,
		);
		expect(page).to.contain(
			`| [getterProperty](${basePath}#getterproperty-property) | ${ownerCell} | \`readonly\` | | boolean | A test getter-only interface property. |`,
		);

		// A summary table does not exercise the separate code that renders the declaration's own summary.
		const base = documents.find(({ apiItem }) => apiItem.displayName === "TestInterface");
		if (base === undefined) {
			throw new Error("Missing base interface document.");
		}
		expect(MarkdownRenderer.renderDocument(base, {}).contents).to.contain(
			'id="testoptionalinterfaceproperty-propertysignature">testOptionalInterfaceProperty</h3>\n\nTest optional property',
		);
	});

	it("renders a declared method's signature even when it overrides nothing", () => {
		const documents = transformApiModel({ apiModel: model });
		const base = documents.find(
			({ apiItem }) => apiItem.getScopedNameWithinPackage() === "TestAbstractClass",
		);
		if (base === undefined) {
			throw new Error("Missing base class document.");
		}

		// A summary link only proves the method was discovered. Its declaration in a code block
		// proves signature rendering recognized the caller's model without relying on an override.
		expect(MarkdownRenderer.renderDocument(base, {}).contents).to.contain(
			"```typescript\nstatic getDefaultLabel(): string;\n```",
		);
	});

	it("links an overriding method's signature to its base declaration by default", () => {
		const documents = transformApiModel({ apiModel: model });
		const derived = documents.find(
			({ apiItem }) => apiItem.getScopedNameWithinPackage() === "TestClass",
		);
		if (derived === undefined) {
			throw new Error("Missing derived class document.");
		}

		// The fixture has no authored override link on this abstract method's implementation.
		// Check the automatic label as well as the anchor to distinguish it from an ordinary TSDoc link.
		expect(MarkdownRenderer.renderDocument(derived, {}).contents).to.contain(
			"**Overrides**: [TestAbstractClass.publicAbstractMethod()](/test-suite-a/testabstractclass-class#publicabstractmethod-method)",
		);
	});

	for (const layout of [HierarchyKind.Section, HierarchyKind.Document] as const) {
		it(`links inherited overloads to distinct declaring ${layout} targets`, () => {
			const documents = transformApiModel({
				apiModel: model,
				includeInheritedMembers: true,
				hierarchy: { [ApiItemKind.MethodSignature]: layout },
				getHeadingTextForItem: (item) =>
					item.displayName === "read" && "overloadIndex" in item
						? `read overload ${item.overloadIndex}`
						: item.displayName,
			});
			const base = documents.find(({ apiItem }) => apiItem.displayName === "TestInterface");
			const derived = documents.find(
				({ apiItem }) => apiItem.displayName === "TestInterfaceExtendingOtherInterfaces",
			);
			if (base === undefined || derived === undefined) {
				throw new Error("Missing declaring or derived interface document.");
			}
			const basePage = MarkdownRenderer.renderDocument(base, {}).contents;
			const derivedPage = MarkdownRenderer.renderDocument(derived, {}).contents;
			for (const overloadIndex of [2, 1]) {
				const stem = overloadIndex === 1 ? "read-methodsignature" : "read_1-methodsignature";
				let destination: string;
				if (layout === HierarchyKind.Section) {
					expect(basePage).to.contain(`id="${stem}">read overload ${overloadIndex}</`);
					destination = `/${base.documentPath}#${stem}`;
				} else {
					// Match the document by declaration, not merely a filename that either overload could own.
					const overload = documents.find(
						({ apiItem }) =>
							apiItem.displayName === "read" &&
							"overloadIndex" in apiItem &&
							apiItem.overloadIndex === overloadIndex,
					);
					expect(overload?.documentPath).to.equal(`test-suite-a/testinterface-${stem}`);
					destination = `/${overload?.documentPath}`;
				}
				expect(derivedPage).to.contain(
					`| [read() - overload ${overloadIndex}](${destination}) | [TestInterface](/${base.documentPath}) |`,
				);
			}
		});
	}
});
