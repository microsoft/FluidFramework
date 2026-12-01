---
"@fluidframework/local-driver": minor
"__section": fix
---
Release local-service resources when initialization fails

The alpha local service client returned by [`EphemeralService.newClient`](https://fluidframework.com/docs/api/local-driver/ephemeralservice-interface#newclient-methodsignature) now disposes a runtime whose root initialization fails and closes and disposes a created or loaded container if resolving its application entry point fails.
The error is still propagated to the caller.
This prevents failed initialization from leaving untracked runtimes, containers, and their timers alive.
