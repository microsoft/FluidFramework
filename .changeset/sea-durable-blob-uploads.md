---
"@fluidframework/sea-typescript": minor
"__section": fix
"__includeInReleaseNotes": false
---
Reduce server memory use for large SEA blob uploads

The durable file server can now accept larger blobs without buffering the entire upload in memory.
The negotiated frame ceilings and document admission limits still apply.
No client change or storage migration is required for protocol version 17.
