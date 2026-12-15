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
The error has `schemaUpgradeFailure: "incompatibleSchema"` and includes schema-artifact-tagged view and upgrade incompatibility details.
Other upgrade errors also propagate to the application, and the failed call releases its view.
Automatic upgrades modify the shared document and can affect other clients.
Later schema changes still require application handling.
Calls with this option enabled are potentially edits and are rejected during change event callbacks without invalidating the tree.
Defer these calls until the callback returns.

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
