---
"@fluidframework/container-runtime": minor
"__section": fix
---
Release pending summarizer start delays when a container is disposed

Disposing a container cancels any pending delay before starting its summarizer and releases the associated timer and operation listener.
This prevents these resources from remaining active until the delay expires.
