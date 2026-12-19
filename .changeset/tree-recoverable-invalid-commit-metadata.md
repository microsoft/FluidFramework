---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Invalid custom commit metadata no longer breaks SharedTree checkouts

Passing non-serializable or non-object `customMetadata` to `TreeViewAlpha.runTransaction`, `TreeViewAlpha.runTransactionAsync`, or `TreeViewAlpha.revertTo` now throws a recoverable `UsageError` without putting the checkout into a broken state.
