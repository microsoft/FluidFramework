---
"@fluidframework/server-memory-orderer": minor
"__section": fix
---

Process large in-memory message backlogs without overflowing the call stack

The in-memory orderer now drains synchronous message backlogs iteratively while preserving message order and retry behavior.
Local lambda errors, including restart requests, are logged instead of being discarded.
This change does not add automatic lambda restarts.
