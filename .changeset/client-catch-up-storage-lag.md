---
"@fluidframework/container-loader": minor
"@fluidframework/local-driver": minor
"__section": fix
---
Containers recover when delta storage lags behind the live connection

A container that was missing ops could repeatedly read delta storage without letting timers run, which could delay or prevent recovery.
It now waits between attempts.

- When the local driver needs ops that its storage does not have yet, it retries only the missing ops at increasing intervals.
  If storage returns no new ops for more than 30 seconds, the request fails.
- When delta storage is behind the sequence number reported by the connection, the loader keeps checking at increasing intervals of up to 8 seconds.
  It does not close the container solely because storage has not caught up.
