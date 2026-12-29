---
"@fluidframework/sea-driver": minor
"__section": fix
"__includeInReleaseNotes": false
---
Prevent SEA connections from reopening disposed document services

The Fluid driver rejects pending connections when the document service is disposed.
Replacing a delta connection retires its delivery streams and prevents it from reclaiming the document through explicit reconnect.
