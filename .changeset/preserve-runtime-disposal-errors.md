---
"@fluidframework/container-loader": minor
"__section": fix
---
Container runtimes receive more error details during disposal

If you implement the legacy [`IRuntime`](https://fluidframework.com/docs/api/container-definitions/iruntime-interface), its [`dispose(error)` method](https://fluidframework.com/docs/api/core-interfaces/idisposable-interface#dispose-methodsignature) now receives the original Fluid error rather than a new `Error` containing only its message.
This lets your implementation inspect the Fluid error type and any retry information the error carries.
If you use the standard runtime, these details can appear in `ContainerRuntimeDisposed` telemetry.
