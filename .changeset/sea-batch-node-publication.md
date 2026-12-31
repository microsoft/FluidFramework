---
"@fluidframework/sea-typescript": minor
"@fluidframework/sea-driver": minor
"__section": feature
"__includeInReleaseNotes": false
---
Publish multiple SEA summary nodes in one request

The SEA driver computes node identities locally and publishes dependencies before parents in bounded batches.
Rebuild the experimental client and server together for protocol version 16.
When publishing nodes directly, check for missing external children before relying on a batch.

```typescript
const leaf = await session.putBlob(bytes);
const child = session.nodeId([leaf]);
const result = await session.putNodes([[leaf], [child]]);
if (result.kind === "missing") {
	// Supply the requested content before retrying.
}
```
