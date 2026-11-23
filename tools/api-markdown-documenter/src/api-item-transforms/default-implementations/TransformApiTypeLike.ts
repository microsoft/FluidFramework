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
		// Only the declaring type owns the member details and static member tables.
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

		// Further split event/standard properties into static and non-static
		// TODO: For static member inheritance, build the Static Events, Properties, and Methods summaries from
		// the full visible member set and give them declaring-type links. Keep details local to their declaring class.
		const staticStandardProperties = standardProperties.filter((apiProperty) =>
			isStatic(apiProperty),
		);
		const staticEventProperties = eventProperties.filter((apiProperty) =>
			isStatic(apiProperty),
		);
		const staticMethods = allMethods.filter((apiMethod) => isStatic(apiMethod));

		const instanceProperties = members.filter(
			(member): member is ApiPropertyItem => isPropertyItem(member) && !isStatic(member),
		);
		const instanceMethods = members.filter(
			(member) =>
				(member.kind === ApiItemKind.Method || member.kind === ApiItemKind.MethodSignature) &&
				!isStatic(member),
		);
		const instanceOptions = {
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
					items: staticEventProperties,
					options: {
						modifiersToOmit: [ApiModifier.Static],
					},
				},
				{
					headingTitle: "Static Properties",
					itemKind: ApiItemKind.Property,
					items: staticStandardProperties,
					options: {
						modifiersToOmit: [ApiModifier.Static],
					},
				},
				{
					headingTitle: "Static Methods",
					itemKind: ApiItemKind.Method,
					items: staticMethods,
					options: {
						modifiersToOmit: [ApiModifier.Static],
					},
				},
				{
					headingTitle: "Events",
					itemKind: ApiItemKind.Property,
					items: instanceProperties.filter((member) => member.isEventProperty),
					options: instanceOptions,
				},
				{
					headingTitle: "Properties",
					itemKind: ApiItemKind.Property,
					items: instanceProperties.filter((member) => !member.isEventProperty),
					options: instanceOptions,
				},
				{
					headingTitle: "Methods",
					itemKind: ApiItemKind.Method,
					items: instanceMethods,
					options: instanceOptions,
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
