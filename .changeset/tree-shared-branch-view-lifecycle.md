---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Keep shared branches reusable after view disposal and rejected view requests

Disposing a view returned by the alpha `viewSharedBranchWith` API no longer prevents creating another view of the same shared branch.
Rejected requests for an invalid branch ID, a second active view, or an impossible automatic schema upgrade no longer invalidate the tree.
These fixes apply to shared branches with or without names.
These fixes apply independently of the automatic schema upgrade option.
The first request to view a shared branch during a pending main-branch transaction is not covered by these fixes and can still invalidate the tree.
