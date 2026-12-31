---
"@fluidframework/sea-driver": minor
"__section": fix
"__includeInReleaseNotes": false
---
Prevent SEA connections from reopening disposed document services

The Fluid driver rejects pending connections when the document service is disposed.
Replacing a delta connection retires its delivery streams and prevents it from reclaiming the document through explicit reconnect.
The driver reports transient setup failures to Fluid for retry and preserves operations delivered while the loader attaches listeners.
Queued writes and summary acknowledgments stay with their original session, so a delayed failure cannot disconnect its replacement.
