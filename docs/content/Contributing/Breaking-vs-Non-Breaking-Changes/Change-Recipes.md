# Change Recipes

This is a collection of some patterns that can be used to manage changes that will eventually be or would otherwise be breaking.

## Changing the Return Type of a Public Method

Suppose `note.getTitle()` returns an empty string when a note has no title.
Callers need to distinguish a missing title from an explicitly empty title.
Changing the return type from `string` to `string | undefined` breaks callers such as `note.getTitle().trim()`.

The simplest solution is to add `getExplicitTitle()` and keep `getTitle()` unchanged.
Prefer a name that describes the difference over a version suffix such as `getTitle2`.
If you want to reuse the original method name with the new behavior, introduce a second method with the new signature.
Keep both methods available until callers have had time to migrate.

> This example uses a non-legacy `@public` interface that was already [`@sealed`](../../Guidelines/Documentation-Guidelines/Documenting-TypeScript/TSDoc-Guidelines.md#sealed), and therefore the package owns all implementations.
> If the interface is _not_ sealed (consumers can implement the interface) adding e.g. a required method can itself break them.
> Consider a separate function or a new interface instead of retroactively sealing the old one.
> For other support levels, check the [release tags](../../Guidelines/Documentation-Guidelines/Documenting-TypeScript/Release-Tags.md) and the applicable [beta and legacy break process](./Beta-Break-Process.md).

### Add the new method directly

If the new contract is ready for public use, add `getExplicitTitle()` directly to `Note`.
**Keep the signature and behavior of `getTitle()` unchanged.**

```typescript
/**
 * A note provided by the package.
 * @public
 * @sealed
 */
export interface Note {
	/** Returns the title, or an empty string if it is absent. */
	getTitle(): string;

	/** Returns the title, or `undefined` if it is absent. */
	getExplicitTitle(): string | undefined;
}
```

Callers can use `note.getExplicitTitle()` through the package's public entry point.
If you want to keep both methods, you can stop here.
If you want to remove the original method, see **Deprecate the old behavior** below.

### Alternative: Preview the new method in alpha first

If you want feedback before making the method public, leave `Note` as it was, with only `getTitle()`.
Instead, export `NoteAlpha` and `asAlpha` through the package's `/alpha` entry point:

```typescript
/**
 * A note with experimental title access.
 * @alpha
 * @sealed
 */
export interface NoteAlpha extends Note {
	/** Returns the title, or `undefined` if it is absent. */
	getExplicitTitle(): string | undefined;
}

/**
 * Exposes the experimental API for a note.
 * @param note - The note to access.
 * @returns The same note with its experimental API.
 * @alpha
 */
export declare function asAlpha(note: Note): NoteAlpha;
```

Preview users call `asAlpha(note).getExplicitTitle()` instead of `note.getExplicitTitle()`.
Like [SharedTree's `asAlpha`](../../../../packages/dds/tree/src/api.ts), this function returns the same object with a different TypeScript type - that's it.
It does not add methods at runtime, so every note it accepts must already implement `getExplicitTitle()`.

Once the contract is stable, [add the new method directly](#add-the-new-method-directly) and have preview users switch to `note.getExplicitTitle()`.
Coordinate the transition with preview users before removing any preview-only exports.

### Deprecate the old behavior

If you want to reuse the original name, wait until `getExplicitTitle()` is public before deprecating `getTitle()`.
Follow [API Deprecation](../API-Deprecation.md) for each deprecation below.
Check affected consumers, agree on a replacement and removal plan, and file a **Deprecated API** issue under the target major release's tracking issue.
Update examples and internal callers, and announce the change through the [release group's changeset process](./Changesets.md).
The versions and issue URLs in this example are illustrative.

```typescript
/**
 * A note provided by the package.
 * @public
 * @sealed
 */
export interface Note {
	/**
	 * Returns the title, or an empty string if it is absent.
	 * @deprecated Since 2.2.0. In 4.0.0 this method will return `undefined` for a missing title.
	 * Use {@link Note.getExplicitTitle} instead. See {@link https://example.com/issues/1}.
	 */
	getTitle(): string;

	/** Returns the title, or `undefined` if it is absent. */
	getExplicitTitle(): string | undefined;
}
```

Callers can now migrate before the breaking release.
For example, to preserve the previous fallback, replace `note.getTitle().trim()` with:

```typescript
const title = (note.getExplicitTitle() ?? "").trim();
```

### Reuse the original name, then retire the replacement

Treat changing the original signature as retiring its old contract.
Apply the [N/N-2 compatibility requirement](../Breaking-vs-Non-Breaking-Changes.md#required-level-of-compatibility) separately to each public contract you retire.
Deprecate it in a minor release with a public replacement at least three months before the break.
Coordinate each break with a major release.
If you miss that release, wait for a later major, not a minor or patch.

| Example release   | `getTitle()`                                        | `getExplicitTitle()` | What callers can do                                        |
| ----------------- | --------------------------------------------------- | -------------------- | ---------------------------------------------------------- |
| 2.2.0 through 3.x | Deprecated; still returns a string                  | Public               | Switch to `getExplicitTitle()` and handle `undefined`.     |
| 4.0.0             | Returns `string \| undefined`; no longer deprecated | Unchanged            | Keep using `getExplicitTitle()` across the upgrade.        |
| 4.1.0 through 5.x | Same behavior as `getExplicitTitle()`               | Deprecated           | Switch back to `getTitle()` without changing the fallback. |
| 6.0.0             | Unchanged                                           | Removed              | Use `getTitle()`.                                          |

For example, the declaration in 4.1.0 is:

```typescript
/**
 * A note provided by the package.
 * @public
 * @sealed
 */
export interface Note {
	/** Returns the title, or `undefined` if it is absent. */
	getTitle(): string | undefined;

	/**
	 * Returns the title, or `undefined` if it is absent.
	 * @deprecated Since 4.1.0. To be removed in 6.0.0.
	 * Use {@link Note.getTitle} instead. See {@link https://example.com/issues/2}.
	 */
	getExplicitTitle(): string | undefined;
}
```

Once callers require 4.0.0 or later, they can switch back to the original name:

```typescript
const title = (note.getTitle() ?? "").trim();
```

Test both a missing title and an explicitly empty title at each step.
Before 4.0.0, only `getExplicitTitle()` distinguishes them.
From 4.0.0 until removal, both methods must return the same result.
Check [API type compatibility](../API-Type-Validation.md) and document each breaking release with the corresponding caller change.

## Moving API to internal

Deprecating an API in order to change it to be `@internal` may be handled without the internal usages appearing deprecated (requiring `no-deprecated` lint disables).
Since standard API separation is generated from a single file, a split is required with a re-tagged API to make this work.

1. Apply the `@deprecated` tag to the original API. It is important to keep the original tags in place to make it clear that API is externally exposed.
1. Create a new `internal.ts` source next to `index.ts` that re-exports everything: `export * from "./index.js";`.
1. Add a new named export copying the API. Import original renamed and exported as copy.
1. Change package.json export for `/internal` to `internal.*` instead of `index.*`.
1. As needed, apply policy required changes. Try `pnpm policy-check:fix`.

Example: [PR 23332: Making ContainerRuntime externally deprecated](https://github.com/microsoft/FluidFramework/pull/23332/files#diff-4e1dfb5e1cc08edebf8dcfd1786e7260e9604694c965bdfa6c9d88aad8b20ba6) - see files under packages/runtime/container-runtime

## Manipulating a Class or Enum

Classes and enums are both values and types and the type of (`typeof`) the value is not the same as the type.
To clone a class or enum fully, both a type and value should be cloned.

### Example

[packages/runtime/container-runtime/src/internal.ts](https://github.com/microsoft/FluidFramework/blob/1503238fb1a163449ab48a78ee400520f0c3c9fc/packages/runtime/container-runtime/src/internal.ts) of PR 23332 avoids `@deprecated` for `/internal` version of `ContainerRuntime`.

```typescript
import { ContainerRuntime as ContainerRuntimeClass } from "./containerRuntime.js";
export type ContainerRuntime = ContainerRuntimeClass;
export const ContainerRuntime = ContainerRuntimeClass;
```

## Manipulating a Namespace

There is no known simple way to clone a namespace.
To clone a namespace it needs redeclared member by member.
So it may be advantageous to only resurface the minimal members when needed.
(`api-extractor` may insist in a large "internal" namespace be exposed, but for `/internal` uses only tiny number of set actually needs surfaced.)

Example: TODO - use jason-ha's pending core-interfaces reorg for Presence infrastructure

## Converting a Class to an Interface-Constructor Pair

Classes exposed outside of a package often lead to undesired maintenance burdens complicating change and evolution.
When a class does not have _protected_ members including transitive ones from `extends` specification, then an essentially type equivalent interface and new function may be substituted.

> **Warning** The replacement `interface` will not provide exact type checking protections that the original `class` afforded. If the class was not already `@sealed`, then understand if any customer may have had reason to inherit the class.

1. Add replacement exported interface using original class name.
    1. `extends` the interface by all `implements` specifications.
    1. Copy declaration of all class public members not covered by `extends` (above) into the interface.
    1. Be sure the interface is `@sealed` even if original class was not.
1. Rename the class and extend from the interface.
1. Add an exported `const` variable using original class name.
    1. Type as a union of
        1. `new` function using class constructor's parameters and returning the interface
        1. object declaration containing public static class members
    1. Assign to it the renamed class.
1. If class had any static members that had original class types and accessed private members, there will need to be a cast (`as`) to renamed class.

### Example

Before

```typescript
export interface A {
	value: number;
}

export class B implements A {
	public readonly id: string = "instanceOfB";
	private readonly shh = 98;
	public constructor(public value: number) {}
	public static readPrivate(bThis: B): number {
		return bThis.shh;
	}
}
```

After

```typescript
export interface A {
	value: number;
}

// Step 1
/** @sealed */
export interface B extends A {
	readonly id: string;
}

// Step 2
class BImpl implements B {
	public readonly id = "instanceOfB";
	private readonly shh = 98;
	public constructor(public value: number) {}
	public static readPrivate(bThis: B): number {
		return (bThis as BImpl).shh; // Step 4
	}
}

// Step 3
export const B: (new (value: number) => B) & {
	readPrivate: (bThis: B) => number;
} = BImpl;
```
