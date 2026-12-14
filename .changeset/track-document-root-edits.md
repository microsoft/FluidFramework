---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Dirty tracking and tree indexes now handle document root edits

When you clear or replace the document root, `trackDirtyNodes` marks the old root node as `"moved"` unless it is already marked `"new"` or `"changed"`.
Setting the root to a newly created node marks that node as `"new"`.

Indexes created with `createTreeIndex` also stay current when the root is cleared or replaced.
Changing a node's indexed key before removing it no longer causes an error when SharedTree discards the removed node.
