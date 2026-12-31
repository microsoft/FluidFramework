---
"@fluidframework/sea-typescript": minor
"__section": fix
"__includeInReleaseNotes": false
---
Keep SEA content requests within transport limits

Remote sessions can fetch a prefix of a large list of roots when the complete request does not fit.
They reject responses that omit the first requested root and blob uploads that would be too large to download on the same connection.
