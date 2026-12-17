---
"@fluidframework/container-runtime": minor
"__section": fix
---
Keep expected summary cancellations out of error telemetry

The terminal SummarizeFailed event preserves the failure category recorded for the summary attempt.
Expected cancellations, such as a disconnect during container shutdown, remain generic telemetry events.
Genuine failures remain errors even if cancellation occurs after the attempt has failed.
Summary results and retry behavior do not change.
