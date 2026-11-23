/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import {
	type ApiClass,
	type ApiInterface,
	type ApiItem,
	ApiItemKind,
	type ApiMethod,
	type ApiMethodSignature,
	type ApiModel,
	type ApiPropertyItem,
	type ApiVariable,
	type Excerpt,
} from "@microsoft/api-extractor-model";

import { type ApiTypeLike, isPropertyItem, isStatic } from "../../utilities/index.js";
import type { ApiItemTransformationConfiguration } from "../configuration/index.js";

import { shouldItemBeIncluded } from "./ApiItemVisibility.js";
import {
	bindBase,
	getMemberType,
	localBindings,
	rebind,
	type MemberType,
	type TypeBindings,
} from "./InheritedMemberTypes.js";
import { getNamedBase, getTypeScript, parseType, referenceForName } from "./TypeSyntax.js";

type InstanceMember = ApiPropertyItem | ApiMethod | ApiMethodSignature;

/**
 * Records which instance member declarations a type keeps and which it overrides when its base types are combined.
 *
 * @remarks
 * The resolver applies overrides before deciding which members to document.
 * For example, if `Derived` redeclares `Base.value` but the documentation excludes `Derived.value`,
 * neither declaration should appear in the member table for `Derived`.
 * Keeping the override in `members` and the replaced declaration in `hidden` prevents `Base.value`
 * from reappearing even if another inheritance path leads to it.
 */
interface MemberSet {
	/**
	 * Maps each declared or inherited member that has not been overridden to its declaration
	 * and its type arguments in the current scope, keyed by {@link getDeclarationKey}.
	 *
	 * @remarks
	 * Members excluded from the documentation still participate in override resolution.
	 */
	readonly members: Map<
		string,
		{ declaration: InstanceMember; bindings: TypeBindings; overrideKey: string }
	>;

	/**
	 * Keys of declarations replaced by a nearer declaration of the same member.
	 *
	 * @remarks
	 * Tracking these across base types prevents another inheritance path from reintroducing an overridden member.
	 */
	readonly hidden: Set<string>;
}

function isInstanceMember(item: ApiItem): item is InstanceMember {
	// TODO: Support static member inheritance along class extends edges without adding statics to interface instance types.
	return (
		(isPropertyItem(item) ||
			item.kind === ApiItemKind.Method ||
			item.kind === ApiItemKind.MethodSignature) &&
		!isStatic(item)
	);
}

/**
 * Identifies the member slot that a nearer declaration would override.
 *
 * @remarks
 * A symbol's display name is not its identity: two packages can each export a different `key`.
 * Use only a reference covering the whole expression between the name's brackets, never a reference in the member type.
 */
function getOverrideKey(member: InstanceMember, model: ApiModel): string | undefined {
	// TODO: For static member inheritance, distinguish static and instance slots for both named and symbol keys.
	// A static declaration must not hide a same-named instance declaration, or vice versa.
	if (!member.name.startsWith("[")) {
		return `name:${member.name}`;
	}
	const { text, spannedTokens } = member.excerpt;
	const open = text.indexOf("[");
	const close = text.indexOf("]", open + 1);
	if (
		open < 0 ||
		close < 0 ||
		text.slice(open, close + 1).replaceAll(/\s/gu, "") !== member.name.replaceAll(/\s/gu, "")
	) {
		return undefined;
	}
	const key = text.slice(open + 1, close).trim();
	const start = text.indexOf(key, open + 1);
	let offset = 0;
	for (const token of spannedTokens) {
		if (offset > start) {
			break;
		}
		if (offset === start && token.text === key && token.canonicalReference !== undefined) {
			return getSymbolKey(token.canonicalReference, model);
		}
		offset += token.text.length;
	}
	return undefined;
}

/**
 * Returns a comparison key for a symbol used as a computed member name.
 *
 * @remarks
 * A derived type can override a symbol member without spelling its name the same way as the base type.
 * For example, if `alias` is declared as `typeof id` and `id` is a unique symbol, `[alias]` and `[id]` name the same property.
 * Following the alias to `id` lets the resolver recognize the override instead of listing both properties.
 * Comparing declaration references rather than display names also keeps unrelated symbols named `id` distinct.
 *
 * @param first - The declaration reference attached to the expression inside the member name's brackets.
 * @param model - The API model used to look up the referenced variables and follow their `typeof` aliases.
 * @returns A key based on the variable's canonical reference, or on the current reference if it does not resolve to a variable in the model.
 * Returns `undefined` if the alias chain contains a cycle or a `typeof` target has no declaration reference.
 */
function getSymbolKey(
	first: ApiItem["canonicalReference"],
	model: ApiModel,
): string | undefined {
	let reference = first;

	// TSDoc does not export the Meaning enum from its package root.
	// Derive it from withMeaning and check the literal against its string values before casting it to the enum the method accepts.
	type ReferenceMeaning = NonNullable<Parameters<typeof reference.withMeaning>[0]>;
	const variableMeaning = "var" satisfies `${ReferenceMeaning}` as ReferenceMeaning;

	const visited = new Set<string>();
	for (;;) {
		const key = reference.toString();
		if (visited.has(key)) {
			return undefined;
		}
		visited.add(key);

		// Extractor may omit the value selector on a namespace-qualified key.
		// Try the exact package-qualified variable, never a search by display name.
		const variable = model.resolveDeclarationReference(
			reference.symbol?.meaning === undefined
				? reference.withMeaning(variableMeaning)
				: reference,
			undefined,
		).resolvedApiItem;
		if (variable?.kind !== ApiItemKind.Variable) {
			return `reference:${key}`;
		}
		const typeExcerpt = (variable as ApiVariable).variableTypeExcerpt;
		const type = parseType(typeExcerpt);
		if (type === undefined || !getTypeScript().isTypeQueryNode(type)) {
			return `reference:${variable.canonicalReference.toString()}`;
		}
		const target = referenceForName(typeExcerpt, type.exprName);
		if (target === undefined) {
			return undefined;
		}
		reference = target;
	}
}

/**
 * Identifies a declaration across inheritance paths.
 *
 * @remarks
 * A class and its merged interface share a property slot, but number their method overloads independently.
 * Keep method declarations from those two owners distinct even when their canonical strings match.
 */
function getDeclarationKey(member: InstanceMember): string {
	const reference = member.canonicalReference.toString();
	return isPropertyItem(member) ? reference : `${member.kind}:${reference}`;
}

function isInterface(item: ApiItem): item is ApiInterface {
	return item.kind === ApiItemKind.Interface;
}

function isClass(item: ApiItem): item is ApiClass {
	return item.kind === ApiItemKind.Class;
}

function isTypeLike(item: ApiItem): item is ApiTypeLike {
	return isClass(item) || isInterface(item) || item.kind === ApiItemKind.TypeAlias;
}

function getBaseExcerpts(item: ApiTypeLike): readonly Excerpt[] {
	if (isInterface(item)) {
		return item.extendsTypes.map((base) => base.excerpt);
	}
	if (isClass(item)) {
		return item.extendsType === undefined ? [] : [item.extendsType.excerpt];
	}
	return [item.typeExcerpt];
}

/**
 * One step from a type to a base it extends, or from a type alias to the type it names.
 *
 * @example
 * If `StringBox` extends `Box<string>` and `Box<T>` declares `value: T`,
 * the edge points to `Box` and maps `T` to `string` so the `StringBox` table can show `value` as `string`.
 */
interface BaseEdge {
	/**
	 * The resolved declaration to inspect for members and further base types.
	 */
	readonly base: ApiTypeLike;

	/**
	 * Maps each type parameter of `base` to its argument in the referring type's scope.
	 * An `undefined` value means the resolver could not determine that argument.
	 */
	readonly bindings: TypeBindings;
}

/**
 * Finds the instance members a class, interface, or type alias declares or inherits.
 *
 * @remarks
 * It follows base types and alias targets, applies overrides, and keeps each member's original declaration
 * together with its type arguments in the derived type's scope.
 *
 * When several types share a base, the resolver reuses its completed result rather than walking that base again.
 * Each transformation has its own resolver because the loaded packages, exclusions, and release levels
 * determine which bases it can follow.
 */
class InheritanceResolver {
	/**
	 * Caches each type's direct bases or alias target, together with the type arguments used to reach them.
	 *
	 * @remarks
	 * An empty list means the resolver already checked the type and found no base it can follow.
	 */
	private readonly bases = new Map<ApiTypeLike, BaseEdge[]>();

	/**
	 * Caches member sets that other derived types can reuse.
	 *
	 * @remarks
	 * A traversal that skips a cycle yields only a partial result for its current path, so it is not cached here.
	 */
	private readonly completed = new Map<ApiTypeLike, MemberSet>();

	/**
	 * Records the source and target of each inheritance edge that has already triggered a cycle warning.
	 *
	 * @remarks
	 * Revisiting that edge skips it again without repeating the warning.
	 */
	private readonly reportedCycles = new Set<string>();

	public constructor(private readonly config: ApiItemTransformationConfiguration) {}

	/**
	 * Resolves the types named directly by an `extends` clause or a forwarding type alias.
	 *
	 * @param item - The declaration that names the bases.
	 * @returns One edge per supported, resolved base included in this documentation suite.
	 * Each edge carries the type arguments supplied by `item`, so two uses of the same generic base
	 * can produce different member types.
	 */
	private getBases(item: ApiTypeLike): BaseEdge[] {
		const cached = this.bases.get(item);
		if (cached !== undefined) {
			return cached;
		}
		const bases: BaseEdge[] = [];
		for (const excerpt of getBaseExcerpts(item)) {
			// A reference inside an expression such as `A | B` does not identify a single base.
			// Skip that expression without losing any other bases named by the same declaration.
			const target = getNamedBase(excerpt);
			if (target === undefined) {
				this.config.logger.verbose(
					`Skipping unsupported base expression "${excerpt.text}" for ${item.displayName}.`,
				);
				continue;
			}
			const { resolvedApiItem, errorMessage } =
				this.config.apiModel.resolveDeclarationReference(target.reference, undefined);
			if (resolvedApiItem === undefined) {
				this.config.logger.warning(
					`Cannot resolve base "${target.reference.toString()}" of ${item.displayName}: ${errorMessage}`,
				);
			} else if (
				isTypeLike(resolvedApiItem) &&
				shouldItemBeIncluded(resolvedApiItem, this.config)
			) {
				// Class heritage names a constructor value. A same-named interface or alias is not
				// evidence about its instances unless it actually merges with a class declaration.
				const mergedClass = isInterface(resolvedApiItem)
					? resolvedApiItem.getMergedSiblings().find(isClass)
					: undefined;
				const base =
					mergedClass !== undefined && shouldItemBeIncluded(mergedClass, this.config)
						? mergedClass
						: resolvedApiItem;
				if (isClass(item) && !isClass(base)) {
					this.config.logger.verbose(
						`Skipping unverified superclass "${target.reference.toString()}" of ${item.displayName}.`,
					);
					continue;
				}
				bases.push({
					base,
					bindings: bindBase(this.getParameterScope(base), target.typeArguments, item),
				});
			}
		}
		this.bases.set(item, bases);
		return bases;
	}

	/**
	 * Combines the members of the direct bases before applying the declarations on `item`.
	 *
	 * @param item - The type whose instance members are being resolved.
	 * @param active - Types on the current recursion path. Start with an empty set for a top-level call.
	 *
	 * @returns The surviving declarations with their type arguments in the scope of `item`,
	 * together with the declarations they hide. Member visibility is applied after this merge.
	 *
	 * @example
	 * ```typescript
	 * interface Box<T> {
	 *     value: T;
	 *     label?: string;
	 * }
	 *
	 * interface StringBox extends Box<string> {
	 *     label: string;
	 * }
	 * ```
	 *
	 * Resolving `StringBox` keeps the original `Box.value` declaration in `members` with `T` bound to `string`.
	 * For `label`, `members` contains `StringBox.label` instead of `Box.label`.
	 * The canonical reference for `Box.label` goes into `hidden` so another inheritance path cannot reintroduce it.
	 */
	public resolve(item: ApiTypeLike, active: Set<ApiTypeLike>): MemberSet {
		const cached = this.completed.get(item);
		if (cached !== undefined) {
			return cached;
		}
		active.add(item);
		const members: MemberSet["members"] = new Map();
		const hidden = new Set<string>();
		let complete = true;
		const mergedInterfaces = this.getMergedInterfaces(item);
		const parts = [
			...mergedInterfaces.filter((part) => shouldItemBeIncluded(part, this.config)),
			item,
		];
		const edges = parts.flatMap((part) => this.getBases(part));
		for (const { base, bindings } of edges) {
			// Only revisiting a type on this path is a cycle. Two branches may legitimately share a base.
			if (active.has(base)) {
				const edge = `${item.canonicalReference.toString()} -> ${base.canonicalReference.toString()}`;
				if (!this.reportedCycles.has(edge)) {
					this.config.logger.warning(`Skipping cyclic inheritance edge: ${edge}.`);
					this.reportedCycles.add(edge);
				}
				complete = false;
				continue;
			}
			const inherited = this.resolve(base, active);

			// If a deeper call skipped a cycle, its result depends on the path taken.
			// Use what it found, but do not cache this parent result as complete either.
			complete &&= this.completed.has(base);

			// Both paths to a shared declaration contribute to one entry. If their type arguments
			// disagree, leave the binding unresolved rather than choosing a path by traversal order.
			for (const [key, member] of inherited.members) {
				members.set(key, {
					...member,
					bindings: rebind(member.bindings, bindings, members.get(key)?.bindings),
				});
			}
			for (const key of inherited.hidden) {
				hidden.add(key);
			}
		}
		active.delete(item);

		// A class property and its merged interface signature can share a canonical reference.
		// Insert the class's own members last so that its declaration wins when both use the same key.
		const declared = parts.flatMap((part) => {
			const bindings = localBindings(part);
			return part.members.filter(isInstanceMember).flatMap((declaration) => {
				const overrideKey = getOverrideKey(declaration, this.config.apiModel);
				return overrideKey === undefined ? [] : [{ declaration, bindings, overrideKey }];
			});
		});

		// Check local names before filtering: even an excluded override must hide the base member.
		// Also remove declarations already overridden on one branch but inherited unchanged on another.
		const localNames = new Set(declared.map((member) => member.overrideKey));
		for (const part of mergedInterfaces) {
			if (!parts.includes(part)) {
				// Exclusion removes the contribution, not its overrides. Reserve its direct names only;
				// neither its declarations nor its base graph should enter the published result.
				for (const declaration of part.members.filter(isInstanceMember)) {
					const key = getOverrideKey(declaration, this.config.apiModel);
					if (key !== undefined) {
						localNames.add(key);
					}
				}
			}
		}
		for (const [key, member] of members) {
			if (localNames.has(member.overrideKey) || hidden.has(key)) {
				members.delete(key);
				hidden.add(key);
			}
		}

		for (const member of declared) {
			members.set(getDeclarationKey(member.declaration), member);
		}
		const result = { members, hidden };
		if (complete) {
			this.completed.set(item, result);
		}
		return result;
	}

	/**
	 * Gets the interface declarations merged into a class's instance type.
	 */
	private getMergedInterfaces(item: ApiTypeLike): ApiInterface[] {
		return isClass(item) ? item.getMergedSiblings().filter(isInterface) : [];
	}

	/**
	 * Gets the parameters and defaults accepted at a use of the merged type.
	 *
	 * @remarks
	 * TypeScript permits a merged interface to add a default to an existing parameter or introduce a
	 * trailing, defaulted parameter. Bind arguments against the combined list, not just the class's prefix.
	 */
	private getParameterScope(item: ApiTypeLike): Pick<ApiTypeLike, "typeParameters"> {
		const parameters = [...item.typeParameters];
		for (const sibling of this.getMergedInterfaces(item)) {
			if (shouldItemBeIncluded(sibling, this.config)) {
				for (const [index, parameter] of sibling.typeParameters.entries()) {
					const existing = parameters[index];
					if (
						existing === undefined ||
						(existing.defaultTypeExcerpt.isEmpty && !parameter.defaultTypeExcerpt.isEmpty)
					) {
						parameters[index] = parameter;
					}
				}
			}
		}
		return { typeParameters: parameters };
	}
}

const resolvers = new WeakMap<ApiItemTransformationConfiguration, InheritanceResolver>();

/**
 * Returns each visible inherited declaration with its type in the scope of the derived item.
 *
 * @remarks
 * The original API items retain their parentage for links and for resolving references in their summaries.
 *
 * @param item - The class, interface, or type alias whose inherited members to collect.
 * Its own declarations are not returned.
 * @param config - The transformation configuration that supplies the API model and logger.
 */
export function getInheritedMembers(
	item: ApiTypeLike,
	config: ApiItemTransformationConfiguration,
): ReadonlyMap<InstanceMember, MemberType> {
	let resolver = resolvers.get(config);
	if (resolver === undefined) {
		resolver = new InheritanceResolver(config);
		resolvers.set(config, resolver);
	}
	const inherited = [...resolver.resolve(item, new Set()).members.values()].filter(
		({ declaration }) =>
			declaration.parent !== item && shouldItemBeIncluded(declaration, config),
	);
	return new Map(
		inherited.map(({ declaration, bindings }) => [
			declaration,
			getMemberType(declaration, bindings),
		]),
	);
}
