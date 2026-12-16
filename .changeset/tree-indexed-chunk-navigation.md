---
"@fluidframework/tree": minor
"__section": tree
---
Improve position lookup in chunked SharedTree fields

The optimized SharedTree forest now locates positions in long sequences in logarithmic rather than linear time in the number of chunks.
It maintains indexed chunk lengths and balances chunk groups during edits.
