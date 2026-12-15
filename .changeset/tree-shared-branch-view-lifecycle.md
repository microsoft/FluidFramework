---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Keep named shared branches reusable after disposing a view

Disposing a view returned by the alpha `viewSharedBranchWith` API no longer disposes the branch's cached checkout.
Applications can dispose and reopen views of the same named shared branch without invalidating the tree.
This fix applies independently of the automatic schema upgrade option.
