---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
Reduce SharedTree summary size when editors retain local undo history

SharedTree can now omit deleted content kept only for local undo or local branches from summaries.
This reduces the amount of data new collaborators download without limiting undo on the original client.
History retained for collaboration or explicitly requested through `retainHistory` remains available.
