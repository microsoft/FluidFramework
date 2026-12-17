---
"@fluidframework/container-runtime": minor
"__section": fix
---
Keep expected summary cancellations out of error telemetry

The terminal SummarizeFailed event uses the failure category recorded for each summary attempt,
so expected cancellations, such as a disconnect during container shutdown, remain generic telemetry events
while genuine failures remain errors even if cancellation occurs later.
This changes only telemetry classification, not summary results or retry behavior.
