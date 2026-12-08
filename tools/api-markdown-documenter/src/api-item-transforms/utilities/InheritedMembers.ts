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

type InheritableMember = ApiPropertyItem | ApiMethod | ApiMethodSignature;

/**
 * A declared or inherited member as resolved in the context of a particular type.
 */
interface ResolvedMember {
	/**
	 * The original declaration used as the canonical link target.
	 */
	readonly declaration: InheritableMember;

	/**
	 * Type parameter bindings for interpreting the declaration in the current type's scope.
	 */
	readonly bindings: TypeBindings;

	/**
	 * The slot used to match overriding declarations, as returned by {@link getOverrideKey}.
	 */
	readonly overrideKey: string;

	/**
	 * The single nearest base declaration this member replaces, if known.
	 */
	readonly overrides?: InheritableMember;
}

/**
 * Records the member declarations a type keeps and the declarations hidden by overrides.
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
	readonly members: Map<string, ResolvedMember>;

	/**
	 * Declarations replaced by a nearer declaration of the same member, keyed by {@link getDeclarationKey}.
	 *
	 * @remarks
	 * Tracking these across base types prevents another inheritance path from reintroducing an overridden member.
	 */
	readonly hidden: Map<string, InheritableMember>;

	/**
	 * Slots whose declarations are known despite a missing base, or `undefined` when all bases are known.
	 *
	 * @remarks
	 * A direct declaration hides its ancestors even if their reports are missing.
	 * Other slots can have additional candidates on the unresolved branch.
	 */
	readonly knownSlots?: ReadonlySet<string>;
}

/**
 * Identifies the properties and methods the inheritance resolver considers, including event properties and interface signatures.
 *
 * @remarks
 * This guard accepts both static and instance members. The resolver checks the inheritance path separately:
 * a subclass can inherit static members, but an interface or type alias that names the same class sees only its instance members.
 *
 * @param item - The API declaration to check.
 */
export function isInheritableMember(item: ApiItem): item is InheritableMember {
	return (
		isPropertyItem(item) ||
		item.kind === ApiItemKind.Method ||
		item.kind === ApiItemKind.MethodSignature
	);
}

/**
 * Identifies the member slot that a nearer declaration would override.
 *
 * @remarks
 * A symbol's display name is not its identity: two packages can each export a different `key`.
 * Use only a reference covering the whole expression between the name's brackets, never a reference in the member type.
 */
function getOverrideKey(member: InheritableMember, model: ApiModel): string | undefined {
	// A class constructor and its instances can each have a member with the same name or symbol.
	const side = isStatic(member) ? "static" : "instance";
	if (!member.name.startsWith("[")) {
		return `${side}:name:${member.name}`;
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
			const symbol = getSymbolKey(token.canonicalReference, model);
			return symbol === undefined ? undefined : `${side}:${symbol}`;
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
function getDeclarationKey(member: InheritableMember): string {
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
	 * Whether this edge connects a derived class to its superclass constructor.
	 *
	 * @remarks
	 * An alias or interface can refer to the same class, but inherits only its instance type.
	 */
	readonly inheritsStatics: boolean;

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
 * Finds the members a class, interface, or type alias declares or inherits.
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
	 * An empty list means no base was declared.
	 * An `undefined` entry represents a declared base we could not inspect.
	 */
	private readonly bases = new Map<ApiTypeLike, readonly (BaseEdge | undefined)[]>();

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
	 * @returns One entry per base expression, or `undefined` in its place if the base cannot be inspected.
	 * Each edge carries the type arguments supplied by `item`, so two uses of the same generic base
	 * can produce different member types.
	 */
	private getBases(item: ApiTypeLike): readonly (BaseEdge | undefined)[] {
		const cached = this.bases.get(item);
		if (cached !== undefined) {
			return cached;
		}
		const bases = getBaseExcerpts(item).map((excerpt): BaseEdge | undefined => {
			// A reference inside an expression such as `A | B` does not identify a single base.
			// Skip that expression without losing any other bases named by the same declaration.
			const target = getNamedBase(excerpt);
			if (target === undefined) {
				this.config.logger.verbose(
					`Skipping unsupported base expression "${excerpt.text}" for ${item.displayName}.`,
				);
				return undefined;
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
					return undefined;
				}
				return {
					base,
					inheritsStatics: isClass(item),
					bindings: bindBase(this.getParameterScope(base), target.typeArguments, item),
				};
			}
			return undefined;
		});
		this.bases.set(item, bases);
		return bases;
	}

	/**
	 * Combines the members of the direct bases before applying the declarations on `item`.
	 *
	 * @param item - The type whose members are being resolved.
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
		const hidden: MemberSet["hidden"] = new Map();
		let acyclic = true;
		const mergedInterfaces = this.getMergedInterfaces(item);
		const parts = [
			...mergedInterfaces.filter((part) => shouldItemBeIncluded(part, this.config)),
			item,
		];
		const edges = parts.flatMap((part) => this.getBases(part));
		const partialBases: ReadonlySet<string>[] = [];
		if (parts.length !== mergedInterfaces.length + 1) {
			// A filtered augmentation may itself extend a type we cannot inspect.
			partialBases.push(new Set());
		}
		for (const edge of edges) {
			// A base was declared but could not be inspected. Record that none of its slots are known:
			// other bases can still supply inherited members, but cannot prove an override target is unique.
			if (edge === undefined) {
				partialBases.push(new Set());
				continue;
			}

			const { base, bindings, inheritsStatics } = edge;

			// Only revisiting a type on this path is a cycle. Two branches may legitimately share a base.
			if (active.has(base)) {
				const cycleEdge = `${item.canonicalReference.toString()} -> ${base.canonicalReference.toString()}`;
				if (!this.reportedCycles.has(cycleEdge)) {
					this.config.logger.warning(`Skipping cyclic inheritance edge: ${cycleEdge}.`);
					this.reportedCycles.add(cycleEdge);
				}
				acyclic = false;
				partialBases.push(new Set());
				continue;
			}
			const inherited = this.resolve(base, active);
			if (inherited.knownSlots !== undefined) {
				partialBases.push(inherited.knownSlots);
			}

			// If a deeper call skipped a cycle, its result depends on the path taken.
			// Use what it found, but do not cache this parent result as complete either.
			acyclic &&= this.completed.has(base);

			// Both paths to a shared declaration contribute to one entry. If their type arguments
			// disagree, leave the binding unresolved rather than choosing a path by traversal order.
			for (const [key, member] of inherited.members) {
				if (!inheritsStatics && isStatic(member.declaration)) {
					continue;
				}
				members.set(key, {
					...member,
					bindings: rebind(member.bindings, bindings, members.get(key)?.bindings),
				});
			}

			// A merged interface contributes only its instance type. A static override on that
			// branch must not hide a static member reached through the actual superclass chain.
			for (const [key, declaration] of inherited.hidden) {
				if (inheritsStatics || !isStatic(declaration)) {
					hidden.set(key, declaration);
				}
			}
		}
		active.delete(item);

		// A class property and its merged interface signature can share a canonical reference.
		// Insert the class's own members last so that its declaration wins when both use the same key.
		const declared = parts.flatMap((part) => {
			const bindings = localBindings(part);
			return part.members.filter(isInheritableMember).flatMap((declaration) => {
				const overrideKey = getOverrideKey(declaration, this.config.apiModel);
				if (overrideKey === undefined) {
					return [];
				}

				// Static declarations cannot use the enclosing class's type parameters.
				return [
					{
						declaration,
						bindings: isStatic(declaration) ? emptyBindings : bindings,
						overrideKey,
					},
				];
			});
		});

		// Check local names before filtering: even an excluded override must hide the base member.
		// Also remove declarations already overridden on one branch but inherited unchanged on another.
		const localNames = new Set(declared.map((member) => member.overrideKey));
		for (const part of mergedInterfaces) {
			if (!parts.includes(part)) {
				// Exclusion removes the contribution, not its overrides. Reserve its direct names only;
				// neither its declarations nor its base graph should enter the published result.
				for (const declaration of part.members.filter(isInheritableMember)) {
					const key = getOverrideKey(declaration, this.config.apiModel);
					if (key !== undefined) {
						localNames.add(key);
					}
				}
			}
		}

		/**
		 * Removes overridden declarations from the inherited member set and identifies possible targets for local **Overrides** links.
		 *
		 * @remarks
		 * A declaration already hidden on another inheritance path is removed but is not a target:
		 * a nearer base member has already replaced it. All removed declarations are recorded in `hidden`
		 * so they cannot reappear when a descendant combines multiple bases.
		 *
		 * @param localSlots - Override keys declared on this type, including declarations excluded from the docs.
		 *
		 * @returns One entry per local slot that replaces a base declaration.
		 * The value is the declaration if there is exactly one candidate, or `undefined` if there are several.
		 *
		 * @example
		 * ```typescript
		 * interface Root { read(): string; }
		 * interface Left extends Root { reset(): void; }
		 * interface Right extends Root { reset(): void; }
		 *
		 * interface Derived extends Left, Right {
		 *     read(): string;
		 *     reset(): void;
		 * }
		 * ```
		 *
		 * Both paths to `read` lead to the same declaration, `Root.read`, so `Derived.read` can link to it.
		 * In contrast, `Derived.reset` replaces both `Left.reset` and `Right.reset`. Neither is the sole target,
		 * even if one is excluded from the docs. Distinct overloads on a single base are ambiguous for the same reason.
		 */
		function removeOverriddenMembers(
			localSlots: ReadonlySet<string>,
		): ReadonlyMap<string, InheritableMember | undefined> {
			const targets = new Map<string, InheritableMember | undefined>();
			for (const [key, member] of members) {
				if (!hidden.has(key)) {
					if (!localSlots.has(member.overrideKey)) {
						continue;
					}
					targets.set(
						member.overrideKey,
						targets.has(member.overrideKey) ? undefined : member.declaration,
					);
				}
				members.delete(key);
				hidden.set(key, member.declaration);
			}
			return targets;
		}

		const replaced = removeOverriddenMembers(localNames);

		// In a partial graph, a base slot is unambiguous only if every incomplete branch accounts for it.
		// For example, `Base extends Missing` may still declare `value` itself. A subclass can then
		// link to Base.value without knowing what Missing declares.
		const [firstPartial, ...otherPartials] = partialBases;
		const knownSlots =
			firstPartial === undefined
				? undefined
				: new Set(
						[...firstPartial].filter((slot) =>
							otherPartials.every((slots) => slots.has(slot)),
						),
					);
		for (const member of declared) {
			const target =
				acyclic && (knownSlots === undefined || knownSlots.has(member.overrideKey))
					? replaced.get(member.overrideKey)
					: undefined;
			members.set(
				getDeclarationKey(member.declaration),
				target === undefined ? member : { ...member, overrides: target },
			);
		}
		// Local declarations settle their slots for descendants, not for their own Overrides links.
		if (knownSlots !== undefined) {
			for (const slot of localNames) {
				knownSlots.add(slot);
			}
		}
		const result = { members, hidden, knownSlots };
		if (acyclic) {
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

/**
 * Shared empty type bindings for static members.
 *
 * @remarks
 * A static member cannot use its class's type parameters, so there are no class type arguments to substitute.
 * A static method's own type parameters remain as declared.
 */
const emptyBindings: TypeBindings = new Map();

/**
 * Caches one inheritance resolver per transformation configuration.
 *
 * @remarks
 * Types documented with the same configuration reuse the resolver's cached results.
 * Keying by configuration keeps results from different API models or visibility rules separate.
 * The weak keys let the cache release a resolver when its configuration is no longer in use.
 */
const resolvers = new WeakMap<ApiItemTransformationConfiguration, InheritanceResolver>();

/**
 * Resolves a type using the same inheritance cache for its member signatures and summary tables.
 */
function resolveMembers(
	item: ApiTypeLike,
	config: ApiItemTransformationConfiguration,
): MemberSet {
	let resolver = resolvers.get(config);
	if (resolver === undefined) {
		resolver = new InheritanceResolver(config);
		resolvers.set(config, resolver);
	}
	return resolver.resolve(item, new Set());
}

/**
 * Finds the single documented base declaration replaced by a class or interface member.
 *
 * @remarks
 * Documentation filters determine whether to show an **Overrides** link, not which declaration the member overrides.
 *
 * @example
 * ```typescript
 * declare class Base {
 *     read(): string;
 * }
 *
 * declare class Middle extends Base {
 *     override read(): string;
 * }
 *
 * declare class Leaf extends Middle {
 *     override read(): string;
 * }
 * ```
 *
 * The **Overrides** link for `Leaf.read` points to `Middle.read`; the link for `Middle.read` points to `Base.read`.
 * If the docs exclude `Middle.read`, this function returns `undefined` for `Leaf.read`.
 * Its signature then shows no **Overrides** link, even if `Base.read` is still documented.
 */
export function getOverriddenMember(
	member: InheritableMember,
	config: ApiItemTransformationConfiguration,
): InheritableMember | undefined {
	const owner = member.parent;
	if (
		owner === undefined ||
		!(isClass(owner) || isInterface(owner)) ||
		!shouldItemBeIncluded(member, config)
	) {
		return undefined;
	}
	const target = resolveMembers(owner, config).members.get(
		getDeclarationKey(member),
	)?.overrides;
	return target !== undefined && shouldItemBeIncluded(target, config) ? target : undefined;
}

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
): ReadonlyMap<InheritableMember, MemberType> {
	const inherited = [...resolveMembers(item, config).members.values()].filter(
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
