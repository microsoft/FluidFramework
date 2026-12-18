---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt in to automatic schema upgrades when opening a tree view

Use the new alpha `autoUpgradeSchema` option to have `viewWith` apply a required schema upgrade before it returns your view.
This lets you opt in to automatic upgrades without changing the API you use to open views.
The option is disabled by default, so existing calls keep their current behavior.

### How to use it

Set `autoUpgradeSchema: true` on a `TreeViewConfigurationAlpha` and pass it to `viewWith`.
Import the configuration from `@fluidframework/tree/alpha` or `fluid-framework/alpha`:

```typescript
import { TreeViewConfigurationAlpha } from "@fluidframework/tree/alpha";

const view = tree.viewWith(
	new TreeViewConfigurationAlpha({
		schema: MySchema,
		autoUpgradeSchema: true,
	}),
);
```

When the document is initialized but its stored schema does not support the requested view, `viewWith` applies a permitted upgrade before returning.
Because an upgrade changes the shared document and can affect other clients, enable the option only when you want opening the view to make that change.
Already-viewable documents are left unchanged, so this option does not apply optional upgrades to an already usable view.

Automatic upgrading applies only when you create the view; your application must still handle later schema changes.
It also leaves uninitialized trees unchanged.
For those trees, use `view.initialize()` to set the initial schema and content, or use the `initializeNew` helper described below.

The same option applies to the alpha `TreeBranchHandleAlpha.viewWith`, `viewSharedBranchWith`, and `independentInitializedView` APIs.
If you need a different opening or initialization policy, choose the API that matches it:

- Use `viewWith` without this option, or with it set to `false`, when you want to inspect compatibility and decide when to call `upgradeSchema()` yourself.
- Use `TreeViewAlpha.openExisting` when you want to open an initialized document, apply required upgrades, and receive incompatibility diagnostics if it cannot be opened.
  This helper applies required upgrades regardless of `autoUpgradeSchema`.
- Use `TreeViewAlpha.initializeNew` when you want to initialize a new document and reject a document that is already initialized.

### What happens when it fails

If the stored schema cannot be upgraded, an automatically upgrading `viewWith` call throws a usage error instead of returning an incompatible view.
You can identify this error by `schemaUpgradeFailure: "incompatibleSchema"`.
For diagnostics, read its `schemaViewIncompatibilityDetails` and `schemaUpgradeIncompatibilityDetails` properties.
Each is a `{ tag, value }` object: `tag` identifies schema artifacts, and `value` contains the JSON-encoded incompatibility list.

When an upgrade is impossible, the failed open releases its view and leaves the tree usable, including on shared branches.
Other errors raised during an upgrade propagate to your application and can invalidate the tree.
Those failures also release the view.

If you open an automatically upgrading view while the branch is applying a change, the call throws before creating a view, even when no schema upgrade is needed.
Defer calls made in response to these change notifications until the callback returns.
If you catch this rejection inside the callback, the tree remains usable; an error that escapes a callback can invalidate the tree.

For explicit `upgradeSchema()` calls, this callback restriction applies only when a schema edit is needed; no-op upgrades are allowed.
Catching this rejection inside the callback now leaves the tree usable, whereas previously it invalidated the tree.
If you use `TreeViewAlpha.openExisting` in one of these callbacks, it also rejects required upgrades before attempting the edit, regardless of `autoUpgradeSchema`.

On shared branches, an upgrade can succeed but later edits can fail and invalidate the tree if they use content that the main branch's schema does not allow, such as branch-only node types or fields.
This alpha limitation affects both explicit and automatic schema upgrades.
