---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Redo restores a node created and constrained in the same transaction

When a transaction inserted a node and then made an edit that requires that node to exist (for example, `Table.insertColumns` followed by `Table.setCell` on the new column), undoing and then redoing that transaction did not restore the inserted node.
The existence requirement was checked against the state before the transaction, where the new node did not exist yet, so the whole redo was dropped.
The requirement now applies to the parent the node is inserted under, so redo restores the node and its contents, while a concurrent removal of that parent still blocks the edit.
