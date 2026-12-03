---
"@fluidframework/container-runtime": minor
"__section": fix
---
Wait for existing summarizers before creating a replacement

Automatic summarizer creation now waits for every existing summarizer client to leave the quorum, rather than only the elected summarizer.

Applications using the non-deprecated `loadAndSummarize()` or `loadSummarizerContainerAndMakeSummary()` helpers from `@fluidframework/container-loader/legacy` need no cleanup changes: these helpers dispose of their summarizer containers automatically.
Applications using the deprecated `ISummarizer` surface directly must close manually created summarizers when finished, because leaving an idle summarizer in the quorum blocks automatic replacement.
