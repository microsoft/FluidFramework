---
"@fluidframework/container-runtime": minor
"__section": fix
---
Stopped summarizers no longer remain in memory for up to two minutes

When a summarizer stopped, it could stay in memory for up to two minutes, along with its container runtime and the data that runtime held.
This happened because the summarizer's internal two-minute timeouts were not cleared once they were no longer needed.
The summarizer now clears them as soon as the operation they guard completes, so the summarizer and its runtime can be released immediately.
Summarization behavior is unchanged.
