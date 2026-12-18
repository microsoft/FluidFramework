---
"@fluidframework/server-memory-orderer": minor
"__section": fix
---

The in-memory orderer now reports sequenced messages that it could not save

Previously, after four failed writes, the orderer could keep broadcasting messages without saving them.
`hasPendingWork()` and `close()` did not report the missing messages.

The orderer now checks storage before retrying a failed write and retries only missing messages.
It retries explicitly retryable `NetworkError` failures until storage recovers or the orderer closes.
It does not add retries to a collection that already handles them.
`hasPendingWork()` includes unconfirmed messages.

`close()` waits up to two seconds for writes and attempts to close every lambda and queue.
Handle a rejected promise if cleanup fails or messages are missing or have an unknown write outcome.
Permanent failures still allow broadcasts, so clients that load from storage may not catch up.
