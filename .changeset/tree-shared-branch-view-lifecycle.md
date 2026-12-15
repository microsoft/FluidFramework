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
An ID recognized by the container but not identifying a shared branch on this SharedTree, including a shared-branch ID from another SharedTree in the same container, can still invalidate the tree.
The first request to view a shared branch during a pending main-branch transaction can also still invalidate the tree.
