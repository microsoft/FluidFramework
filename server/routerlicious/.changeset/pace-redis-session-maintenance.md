---
"@fluidframework/server-services": minor
"@fluidframework/server-services-core": minor
"__section": feature
---

Reduce Redis work during collaboration session maintenance

You can set `scanBatchDelayMs` to pace collaboration session scans.
The session manager waits for each page's callbacks and the configured delay before it requests the next page.
The default value, `0`, preserves the existing streaming behavior.

```typescript
const sessionManager = new RedisCollaborationSessionManager(
	redisClientConnectionManager,
	undefined,
	{ scanBatchDelayMs: 25 },
);
```

Session expiry checks use the optional `IClientManager.getClientCount` method when it is available.
The Redis client manager implements this method without retrieving client details.
Other client managers continue to use `getClients`, and session rejoin checks are unchanged.
