---
"@fluidframework/server-local-server": minor
"__section": fix
---
Local server now disconnects clients and releases its resources when closed

Closing a local delta connection server now disconnects every connected client and closes every orderer it created, including orderers that are still starting.
Previously, clients stayed connected to the closed server, and the orderers' timers could keep the process running.

Related fixes:

- Connecting to a closed server now fails promptly, rather than waiting for the client's connection handshake timeout.
  The failure is reported in the same way as any other dropped connection, so it remains retriable.
- Disconnecting a socket more than once, including from within one of its `"disconnect"` listeners, no longer throws.
- A failure while creating the orderer for a document is no longer cached, so a later connection to that document can succeed.
- Closing is idempotent.
  Cleanup continues past individual failures, which are then reported through the returned promise.
- Checking for pending work now reports orderers that are still being created.

Dispose containers that use a local server before closing the server.
Containers that are still open when the server closes are disconnected, and they keep retrying to connect until they are disposed.
