---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Keep shared branches reusable after view disposal and rejected view requests

Disposing a view returned by the alpha `viewSharedBranchWith` API no longer prevents creating another view of the same shared branch.
Rejected requests for an unrecognized branch ID or a second active view no longer invalidate the tree.
These fixes apply to shared branches with or without names.
These fixes apply independently of the automatic schema upgrade option.
Requests using an ID known to the tree but not identifying a shared branch, and the first request to view a shared branch during a pending main-branch transaction, are not covered by these fixes and can still invalidate the tree.
