---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Preserve stored schema versions during application rollbacks

Additive schema upgrades already compose schema changes while preserving previously allowed content.
This change makes schema versions compose as well: SharedTree keeps the highest version for each identifier and retains stored identifiers that the application's configuration omits.
Rolling back the application does not roll back the document's schema versions.

### Example

The original application uses schema version `1` and allows numbers, with string support staged.
It can handle strings in documents that already allow them, but does not enable strings itself.
A newer release uses version `2` and enables strings.
The application is then rolled back to the original release:

| Application | Configured schema version | Stored schema after upgrade | Stored schema version |
| --- | --- | --- | --- |
| Original release | `1` | Numbers | `1` |
| Newer release | `2` | Numbers or strings | `2` |
| Rolled-back release | `1` | Numbers or strings | `2` |

The rolled-back application retains the document's string support and stored version `2`.
Its staged string support lets it continue to read and write either type.
Calling the upgrade again does not submit another schema change just because the application configures version `1`.

### What is allowed

- Rolling back to a configuration with lower or omitted schema versions; the document retains its stored versions.
- Adding allowed content with lower, unchanged, or omitted schema versions.
- Reusing a schema version for a different schema if the upgrade keeps all previously allowed content.
- Adding or increasing named versions while retaining the others.
  For example, stored `{ A: 2, B: 1 }` and configured `{ A: 1, C: 0 }` become `{ A: 2, B: 1, C: 0 }`.

### What is not allowed

- Removing previously allowed content, even with higher schema versions.
- Using lower, unchanged, or omitted versions to authorize non-monotonic structural changes, such as switching between required string and identifier fields.
- Skipping schema compatibility checks: the upgraded document must still work with the application's view.

Content-preserving structural changes that require version ordering still follow the existing rules: the application's configured versions must authorize the change, the stored versions must actually increase, and schema compatibility checks must pass.
Retaining stored versions does not grant that authorization.
New documents use only the versions configured by the application that initializes them.
