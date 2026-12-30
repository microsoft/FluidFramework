---
"@fluidframework/sea-typescript": minor
"__section": feature
"__includeInReleaseNotes": false
---
Allow larger SEA blob transfers without increasing ordinary message limits

Rebuild the experimental client and server together for protocol version 17.
Both peers must opt in to transfers above the default 4 MiB frame ceiling.
For example, set `SEA_MAX_BLOB_FRAME_BYTES=16777216` on the server and pass these session options to the remote client:

```typescript
const options = { maxBlobFrameBytes: 16 * 1024 * 1024 };
```

The ceiling includes framing overhead.
Clients with smaller limits can open the document but cannot fetch individual blobs that exceed their limit.
