/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	ApiClass,
	type ApiItem,
	ApiItemKind,
	ApiMethod,
	ApiModel,
	ApiProperty,
	ReleaseTag,
} from "@microsoft/api-extractor-model";
import { expect } from "chai";

import {
	type ApiDocument,
	HierarchyKind,
	MarkdownRenderer,
	transformApiModel,
} from "../index.js";

import { createPackage, createReferenceToken } from "./ApiItemTestUtilities.js";

/**
 * Creates a class member with a stable, single-overload name for checking its link target.
 */
function createMember(
	kind: ApiItemKind.Method | ApiItemKind.Property,
	name: string,
	isStatic: boolean,
): ApiMethod | ApiProperty {
	const options = {
		name,
		isStatic,
		docComment: undefined,
		releaseTag: ReleaseTag.Public,
		isAbstract: false,
		isOptional: false,
		isProtected: false,
		excerptTokens: [],
	};
	const emptyRange = { startIndex: 0, endIndex: 0 };
	return kind === ApiItemKind.Property
		? new ApiProperty({ ...options, isReadonly: false, propertyTypeTokenRange: emptyRange })
		: new ApiMethod({
				...options,
				overloadIndex: 1,
				parameters: [],
				typeParameters: [],
				returnTypeTokenRange: emptyRange,
			});
}

describe("static and instance member link targets", () => {
	for (const kind of [ApiItemKind.Method, ApiItemKind.Property] as const) {
		for (const layout of [HierarchyKind.Section, HierarchyKind.Document] as const) {
			it(`links each ${kind} to its own ${layout}, including from derived types`, () => {
				const instance = createMember(kind, "read", false);
				const shared = createMember(kind, "read", true);

				// The suffix for a generated static target is also legal in a quoted user member name.
				const neighbor = createMember(kind, "read-static", false);
				const standalone = createMember(kind, "write", true);
				const members = [instance, shared, neighbor, standalone];
				const classOptions = {
					docComment: undefined,
					isAbstract: false,
					isExported: true,
					releaseTag: ReleaseTag.Public,
					typeParameters: [],
					implementsTokenRanges: [],
				};
				const base = new ApiClass({
					...classOptions,
					name: "Base",
					members,
					excerptTokens: [],
					extendsTokenRange: undefined,
				});
				const derived = new ApiClass({
					...classOptions,
					name: "Derived",
					excerptTokens: [createReferenceToken("Base", "test-api!Base:class")],
					extendsTokenRange: { startIndex: 0, endIndex: 1 },
				});
				const apiModel = new ApiModel();
				apiModel.addMember(createPackage("test-api", base, derived));

				// Unique titles identify the declarations independently of how the documenter names a target.
				const label = (item: ApiItem): string =>
					item === shared ? "static read" : item.displayName;
				const documents = transformApiModel({
					apiModel,
					includeInheritedMembers: true,
					hierarchy: { [kind]: layout },
					getHeadingTextForItem: label,
					getLinkTextForItem: label,
				});

				/**
				 * Finds the actual emitted document, not the path predicted by the link builder.
				 */
				function getDocument(item: ApiItem): ApiDocument {
					const document = documents.find((candidate) => candidate.apiItem === item);
					if (document === undefined) {
						throw new Error(`Missing document for ${label(item)}.`);
					}
					return document;
				}

				const baseDocument = getDocument(base);
				const basePage = MarkdownRenderer.renderDocument(baseDocument, {}).contents;
				const derivedPage = MarkdownRenderer.renderDocument(getDocument(derived), {}).contents;
				const headings = new Map(
					[...basePage.matchAll(/<h\d id="([^"]+)">([^<]+)<\/h\d>/gu)].map(([, id, title]) => [
						title,
						id,
					]),
				);
				const destinations = members.map((member) => {
					if (layout === HierarchyKind.Document) {
						return `/${getDocument(member).documentPath}`;
					}
					const id = headings.get(label(member));
					expect(id, `heading for ${label(member)}`).not.to.be.undefined;
					return `/${baseDocument.documentPath}#${id}`;
				});

				expect(new Set(destinations).size).to.equal(members.length);
				for (const [index, member] of members.entries()) {
					expect(basePage).to.contain(`[${label(member)}](${destinations[index]})`);

					// Existing links for unrelated names and the original instance declaration stay valid.
					if (member !== shared) {
						const prefix = layout === HierarchyKind.Section ? "base-class#" : "base-";
						expect(destinations[index]).to.equal(
							`/test-api/${prefix}${member.name}-${kind.toLowerCase()}`,
						);
					}
				}

				// Both inherited rows name the same member. Check the actual target in each table, not
				// just the presence of both links somewhere on the derived page.
				const tableTitle = kind === ApiItemKind.Method ? "Methods" : "Properties";
				const tables = derivedPage.split(/^## /m);
				expect(tables.find((section) => section.startsWith(`${tableTitle}\n`))).to.contain(
					`[read](${destinations[0]})`,
				);
				expect(
					tables.find((section) => section.startsWith(`Static ${tableTitle}\n`)),
				).to.contain(`[static read](${destinations[1]})`);
			});
		}
	}
});
