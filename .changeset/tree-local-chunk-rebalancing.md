---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Improve editing performance in wide SharedTree fields

Small insertions and deletions in grouped fields now repair the affected chunk path instead of regrouping boundary fragments across the field.
Unchanged subtrees remain shared when editing a cloned tree.
