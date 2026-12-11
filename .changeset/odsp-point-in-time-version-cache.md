---
"@fluidframework/odsp-driver": minor
"__section": fix
---
Reduce repeated requests when loading earlier ODSP document versions

Point-in-time loads that use the same document service factory reuse sequence numbers and epochs for sealed versions of the same file.
Each load still checks the current version history and verifies that the selected version shares the live document's epoch.
Version requests now also carry the compliance header when the document was opened by a compliant host, so sensitivity labels no longer cause those requests to fail because the header is missing.
