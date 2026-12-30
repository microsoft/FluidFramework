---
"@fluidframework/sea-driver": minor
"__section": fix
"__includeInReleaseNotes": false
---
Avoid unnecessary parent reads and directory uploads in Fluid summaries

The SEA driver reuses unchanged directory identities for tree handles.
Full summaries without handles no longer download the previous summary to construct the next one.
Projected summaries now preserve empty directories, just like direct summaries.
Tree handles can reference them, and a blob at the same path is a collision.
Existing snapshots remain readable, but directories omitted by earlier writers cannot be recovered.
