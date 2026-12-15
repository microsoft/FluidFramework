---
"@fluidframework/container-loader": minor
"__section": fix
---
Dispose incompatible runtimes when container creation or loading fails

When the loader rejects a runtime because it is incompatible, it disposes that runtime.
This releases resources, such as timers, that the runtime allocated before compatibility validation.
