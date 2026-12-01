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
- Reusing a schema version for additive changes, such as adding allowed types or making required fields optional.
- Adding or increasing named versions while retaining the others.
  For example, stored `{ A: 2, B: 1 }` and configured `{ A: 1, C: 0 }` become `{ A: 2, B: 1, C: 0 }`.

### What is not allowed

- Removing previously allowed content, even with higher schema versions.
- Reversing a field-kind change in the stored schema without increasing schema versions, even alongside another additive change.
  For example, a version-2 upgrade changes a required string field to an identifier field in the stored schema.
  Rolling back to a compatible version-1 view leaves that stored schema unchanged; opening the document does not restore the required string field or require an upgrade.
  If another change requires a stored-schema upgrade that also restores the required string field, the configuration must use version `3` or higher.
  With version `1` or `2`, `upgradeSchema()` throws instead of applying that upgrade.
- Using lower, unchanged, or omitted versions to authorize non-monotonic structural changes, such as switching between required string and identifier fields.
- Skipping schema compatibility checks: the upgraded document must still work with the application's view.

Content-preserving structural changes that require version ordering still follow the existing rules: the application's configured versions must authorize the change, the stored versions must actually increase, and schema compatibility checks must pass.
Retaining stored versions does not grant that authorization.
New documents use only the versions configured by the application that initializes them.
