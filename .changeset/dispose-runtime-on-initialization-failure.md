---
"@fluidframework/container-runtime": minor
"__section": fix
---
Release runtime resources when container initialization fails

If base-state initialization or stashed-op application fails, the container runtime is disposed before the load rejects.
This clears its garbage-collection timer and releases other runtime-owned resources while preserving the original load error.
