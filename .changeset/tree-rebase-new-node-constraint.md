---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Edits to a node created in the same transaction survive an unrelated rebase

When a transaction inserted a node and then made an edit that requires that node to exist (for example, `Table.insertColumns` followed by `Table.setCell` on the new column), rebasing that transaction over an unrelated concurrent edit (such as another client inserting a row) could drop the whole transaction.
The existence requirement was checked against the state before the transaction, where the new node did not exist yet, so it was reported as violated.
The requirement is now moved to the first pre-existing ancestor the new node is inserted under, so the transaction is kept, while a concurrent removal of that ancestor or of a pre-existing constrained node still drops it.
