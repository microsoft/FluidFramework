---
"@fluidframework/react": minor
"__section": fix
---
Preserve concurrent edits in plain text inputs

When multiple users typed at the same time, a local keystroke could overwrite text that another user had just inserted.
`useTreeSynchronizedString` now synchronizes the displayed text with SharedTree before the next browser input.
