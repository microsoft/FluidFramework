---
"@fluidframework/container-loader": minor
"__section": legacy
---
Reference capture retains structural contents without attachment payloads

`captureFullContainerState({ blobCaptureMode: "reference" })` now includes structural snapshot contents and saved ops while omitting attachment payloads.
For compatible resolved URLs, these captures support offline structural loading.
Reading an omitted attachment still requires live storage and depends on the payload remaining available.
Reference captures are larger and may require more storage reads.
Existing reference-only captures are unchanged and still require online driver wiring.

This update retains the existing string-only format for compatibility with older loaders.
Reference capture throws `UsageError` if structural bytes cannot round-trip through that encoding, including non-UTF-8 data and byte-order marks stripped by the browser decoder.
Use a loader with lossless binary capture support for such documents.
Default inline capture, ordinary pending-state serialization, and detached serialization retain their existing behavior and encoding limitations.
