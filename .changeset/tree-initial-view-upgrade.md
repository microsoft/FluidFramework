---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt in to automatic schema upgrades when opening a tree view

Set `autoUpgradeSchema: true` on `TreeViewConfigurationAlpha` to make `viewWith` upgrade an initialized tree when an upgrade is required to make the requested view usable.
The option is available only through the alpha configuration API.
This option defaults to `false` to preserve existing behavior.
Already-viewable trees and uninitialized trees remain unchanged.
When enabled, an impossible upgrade throws a usage error instead of returning an incompatible view.
The error has `schemaUpgradeFailure: "incompatibleSchema"`.
Its `schemaViewIncompatibilityDetails` and `schemaUpgradeIncompatibilityDetails` properties are `{ tag, value }` objects tagged as schema artifacts, with JSON-encoded incompatibility lists in `value`.
Other upgrade errors also propagate to the application, and the failed call releases its view.
Automatic upgrades modify the shared document and can affect other clients.
Later schema changes still require application handling.
With this option enabled, a call made from a change event callback on the branch being viewed throws, even when no upgrade is needed.
Defer these calls until the callback returns.
Catching this error inside the callback keeps the tree usable; letting an error escape a callback can invalidate the tree.

The option also applies to the alpha `TreeBranchHandleAlpha.viewWith`, `viewSharedBranchWith`, and `independentInitializedView` APIs.
On shared branches, an impossible automatic upgrade also leaves the tree usable.
Shared branches have a known alpha limitation: edits using content that the main branch's schema does not allow (node types or fields) can fail and invalidate the tree after explicit or automatic schema upgrades.

```typescript
import { TreeViewConfigurationAlpha } from "@fluidframework/tree/alpha";

const view = tree.viewWith(
	new TreeViewConfigurationAlpha({
		schema: MySchema,
		autoUpgradeSchema: true,
	}),
);
```

Leave the option unset or set it to `false` to inspect compatibility and control upgrades explicitly.
`TreeViewAlpha.initializeNew` continues to reject initialized trees without upgrading them.
`TreeViewAlpha.openExisting` continues to apply required upgrades and return diagnostics for impossible upgrades, regardless of `autoUpgradeSchema`.
If an upgrade is required, calls made from change event callbacks on the branch being viewed throw before attempting the edit, regardless of that option.
Explicit `upgradeSchema()` calls likewise reject schema edits from these callbacks, but remain allowed when the upgrade is a no-op.
Catching the error from a rejected explicit `upgradeSchema()` call inside the callback now leaves the tree usable; previously, the rejected call invalidated the tree.
