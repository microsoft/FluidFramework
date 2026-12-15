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

The option also applies to the alpha `viewSharedBranchWith` and `independentInitializedView` APIs.
Shared branches have a known alpha limitation: edits using node types absent from the main branch's schema can fail and invalidate the tree, including after explicit schema upgrades.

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
