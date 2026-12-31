---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
SharedTree summaries remain loadable when a local fork retains older edits

Previously, a SharedTree summary could refer to another collaborator's edits that were retained locally but not included in the summary.
Loading that summary could fail with assertion `0xad7`.
SharedTree now writes peer history relative to the history included in the summary.
