---
"@fluidframework/runtime-utils": minor
"__section": fix
---
Release runtime resources when factory initialization fails

`RuntimeFactoryHelper` disposes the runtime if `instantiateFirstTime`, `instantiateFromExisting`, or `hasInitialized` fails after `preInitialize` returns it.
This releases resources, such as timers, that could otherwise remain active after container creation or loading fails.
The original initialization failure still propagates to the caller.
