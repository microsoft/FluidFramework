---
"@fluidframework/container-loader": minor
"__section": fix
---
Dispose incompatible runtimes when container creation or loading fails

The loader now disposes runtimes rejected by compatibility validation during container creation or loading.
Previously, these runtimes were left undisposed, retaining resources such as timers after initialization failed.
