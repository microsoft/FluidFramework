---
"tinylicious": minor
"__section": fix
---
Prevent concurrent Tinylicious requests from reading incomplete Git objects

Tinylicious now writes loose Git objects to temporary files before publishing their final filenames.
Concurrent requests for identical blobs, trees, and commits no longer read files that are still being written.
The protection also applies across Tinylicious processes that use this implementation and share a filesystem with atomic hard-link or rename support.
HTTP responses and the stored Git object format are unchanged.
