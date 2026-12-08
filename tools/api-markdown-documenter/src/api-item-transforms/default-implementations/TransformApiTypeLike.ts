/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	type ApiCallSignature,
	type ApiIndexSignature,
	type ApiItem,
	ApiItemKind,
	type ApiMethod,
	type ApiMethodSignature,
	type ApiPropertyItem,
} from "@microsoft/api-extractor-model";

import type { Section } from "../../mdast/index.js";
import {
	ApiModifier,
	getApiItemKind,
	getScopedMemberNameForDiagnostics,
	isPropertyItem,
	isStatic,
	type ApiConstructorLike,
	type ApiTypeLike,
} from "../../utilities/index.js";
import type { ApiItemTransformationConfiguration } from "../configuration/index.js";
import {
	createChildDetailsSection,
	createMemberTables,
	type TableCreationOptions,
} from "../helpers/index.js";
import { getFilteredMembers } from "../utilities/index.js";

/**
 * Default documentation transform for {@link ApiTypeLike | type-like} API items.
 *
 * @remarks Format:
 *
 * Tables
 *
 * - constructors
 *
 * - (static) event properties
 *
 * - (static) properties
 *
 * - (static) methods
 *
 * - (non-static) event properties
 *
 * - (non-static) properties
 *
 * - (non-static) methods
 *
 * - call-signatures
 *
 * - index-signatures
 *
 * Details (for any types not rendered to their own documents - see {@link ApiItemTransformationOptions.hierarchy})
 *
 * - constructors
 *
 * - event properties
 *
 * - properties
 *
 * - methods
 *
 * - call-signatures
 *
 * - index-signatures
 */
export function transformApiTypeLike(
	apiItem: ApiTypeLike,
	config: ApiItemTransformationConfiguration,
	generateChildContent: (apiItem: ApiItem) => Section[],
): Section[] {
	const sections: Section[] = [];

	const { members, declaredMembers, inheritedTypes } = getFilteredMembers(apiItem, config);
	if (members.length > 0) {
		// Only the declaring type owns the member details.
		const constructors: ApiConstructorLike[] = [];
		const allProperties: ApiPropertyItem[] = [];
		const callSignatures: ApiCallSignature[] = [];
		const indexSignatures: ApiIndexSignature[] = [];
		const allMethods: (ApiMethod | ApiMethodSignature)[] = [];
		for (const child of declaredMembers) {
			const childKind = getApiItemKind(child);
			switch (childKind) {
				case ApiItemKind.Constructor:
				case ApiItemKind.ConstructSignature: {
					constructors.push(child as ApiConstructorLike);
					break;
				}
				case ApiItemKind.Property:
				case ApiItemKind.PropertySignature: {
					allProperties.push(child as ApiPropertyItem);
					break;
				}
				case ApiItemKind.CallSignature: {
					callSignatures.push(child as ApiCallSignature);
					break;
				}
				case ApiItemKind.IndexSignature: {
					indexSignatures.push(child as ApiIndexSignature);
					break;
				}
				case ApiItemKind.Method:
				case ApiItemKind.MethodSignature: {
					allMethods.push(child as ApiMethod | ApiMethodSignature);
					break;
				}
				default: {
					config.logger?.error(
						`Child item "${child.displayName}" of ${
							apiItem.kind
						} "${getScopedMemberNameForDiagnostics(
							apiItem,
						)}" is of unsupported API item kind: "${childKind}"`,
					);
					break;
				}
			}
		}

		// Split properties into event properties and non-event properties
		const standardProperties = allProperties.filter(
			(apiProperty) => !apiProperty.isEventProperty,
		);
		const eventProperties = allProperties.filter((apiProperty) => apiProperty.isEventProperty);

		// Partition the visible summary rows after inheritance resolution so both sides retain
		// the same ordering and provenance without adding inherited declarations to the detail sections.
		const properties = members.filter(isPropertyItem);
		const staticProperties = properties.filter((member) => isStatic(member));
		const instanceProperties = properties.filter((member) => !isStatic(member));
		const methods = members.filter(
			(member) =>
				member.kind === ApiItemKind.Method || member.kind === ApiItemKind.MethodSignature,
		);
		const memberOptions = {
			modifiersToOmit: [ApiModifier.Static],
			summaryOwner: apiItem,
			inheritedTypes,
		} as const satisfies TableCreationOptions;

		// Render summary tables
		const memberTableSections = createMemberTables(
			[
				{
					headingTitle: "Constructors",
					itemKind: ApiItemKind.Constructor,
					items: constructors,
				},
				{
					headingTitle: "Static Events",
					itemKind: ApiItemKind.Property,
					items: staticProperties.filter((member) => member.isEventProperty),
					options: memberOptions,
				},
				{
					headingTitle: "Static Properties",
					itemKind: ApiItemKind.Property,
					items: staticProperties.filter((member) => !member.isEventProperty),
					options: memberOptions,
				},
				{
					headingTitle: "Static Methods",
					itemKind: ApiItemKind.Method,
					items: methods.filter(isStatic),
					options: memberOptions,
				},
				{
					headingTitle: "Events",
					itemKind: ApiItemKind.Property,
					items: instanceProperties.filter((member) => member.isEventProperty),
					options: memberOptions,
				},
				{
					headingTitle: "Properties",
					itemKind: ApiItemKind.Property,
					items: instanceProperties.filter((member) => !member.isEventProperty),
					options: memberOptions,
				},
				{
					headingTitle: "Methods",
					itemKind: ApiItemKind.Method,
					items: methods.filter((member) => !isStatic(member)),
					options: memberOptions,
				},
				{
					headingTitle: "Call Signatures",
					itemKind: ApiItemKind.CallSignature,
					items: callSignatures,
				},
				{
					headingTitle: "Index Signatures",
					itemKind: ApiItemKind.IndexSignature,
					items: indexSignatures,
				},
			],
			config,
		);

		if (memberTableSections !== undefined) {
			sections.push(...memberTableSections);
		}

		// Render child item details if there are any that will not be rendered to their own documents
		const detailsSections = createChildDetailsSection(
			[
				{
					heading: { type: "sectionHeading", title: "Constructor Details" },
					itemKind: ApiItemKind.Constructor,
					items: constructors,
				},
				{
					heading: { type: "sectionHeading", title: "Event Details" },
					itemKind: ApiItemKind.Property,
					items: eventProperties,
				},
				{
					heading: { type: "sectionHeading", title: "Property Details" },
					itemKind: ApiItemKind.Property,
					items: standardProperties,
				},
				{
					heading: { type: "sectionHeading", title: "Method Details" },
					itemKind: ApiItemKind.Method,
					items: allMethods,
				},
				{
					heading: { type: "sectionHeading", title: "Call Signature Details" },
					itemKind: ApiItemKind.CallSignature,
					items: callSignatures,
				},
				{
					heading: { type: "sectionHeading", title: "Index Signature Details" },
					itemKind: ApiItemKind.IndexSignature,
					items: indexSignatures,
				},
			],
			config,
			generateChildContent,
		);

		if (detailsSections !== undefined && detailsSections.length > 0) {
			sections.push(...detailsSections);
		}
	}

	return config.defaultSectionLayout(apiItem, sections, config);
}
