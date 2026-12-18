---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Keep shared branches reusable after view disposal and rejected view requests

Disposing a view returned by the alpha `viewSharedBranchWith` API no longer prevents creating another view of the same shared branch.
You can close a view and reopen that branch with a different view configuration, whether or not the branch has a name.

Rejected requests for an unrecognized branch ID or a second active view no longer invalidate the tree.
Like the view-disposal fix, this applies to both named and unnamed shared branches and does not depend on the automatic schema upgrade option.

Some requests can still invalidate the tree:

- Opening a view with an ID recognized by the container that does not identify a shared branch on this SharedTree.
  This includes a shared-branch ID from another SharedTree in the same container.
- Opening the first view of a shared branch during a pending main-branch transaction.
