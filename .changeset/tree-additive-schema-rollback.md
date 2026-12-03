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
The application is then rolled back to the original release.
The table follows the same document from creation by the original release, through an upgrade by the newer release, to reopening after rollback:

| Application | Configured schema version | Stored schema after upgrade | Stored schema version |
| --- | --- | --- | --- |
| Original release | `1` | Numbers | `1` |
| Newer release | `2` | Numbers or strings | `2` |
| Rolled-back release | `1` | Numbers or strings | `2` |

The rolled-back application retains this existing document's string support and stored version `2`.
Its staged string support lets it continue to read and write either type.
Calling the upgrade again does not submit another schema change just because the application configures version `1`.

Documents created by the rolled-back release start with numbers only and stored schema version `1`.
Opening these new documents again with the rolled-back release leaves their stored schema and version unchanged.
If the newer release later opens and upgrades one of these documents, it enables string support and stores version `2`.

### What is allowed

- Rolling back to a configuration with lower or omitted schema versions; the document retains its stored versions.
- Adding allowed content with lower, unchanged, or omitted schema versions.
- Reusing a schema version for additive changes, such as adding allowed types or making required fields optional.
  For example, a release can allow numbers at version `1`, and a later release can add strings while keeping version `1`.
  The shared version does not make these schemas identical; schema compatibility checks still use their allowed content.
- Adding or increasing named versions while retaining the others.
  For example, an existing document stores schema versions `{ A: 2, B: 1 }`.
  If a view configured with `{ A: 1, C: 0 }` makes an additive upgrade, the document stores `{ A: 2, B: 1, C: 0 }`: it keeps the higher `A`, retains the omitted `B`, and adds `C`.

### What is not allowed

- Removing previously allowed content, even with higher schema versions.
- Reversing a field-kind change in the stored schema without increasing schema versions, even alongside another additive change.
  For example, a version-2 upgrade changes a required string field to an identifier field in the stored schema.
  Rolling back to a compatible version-1 view leaves that stored schema unchanged; opening the document does not restore the required string field or require an upgrade.
  If another change requires a stored-schema upgrade that also restores the required string field, the configuration must use version `3` or higher.
  With version `1` or `2`, `upgradeSchema()` throws instead of applying that upgrade.
- Using lower, unchanged, or omitted versions to authorize non-monotonic structural changes, such as switching between required string and identifier fields.
  For example, a configuration with `{ A: 1, B: 2 }` cannot change a required string field to an identifier field in a document storing `{ A: 2, B: 1 }`.
  Increasing `B` does not compensate for decreasing `A`; a configuration with `{ A: 2, B: 2 }` can authorize this change instead.
- Skipping schema compatibility checks: the upgraded document must still work with the application's view.

For field-kind changes that require a version increase, the configuration must include every stored version identifier without decreasing any value, and must increase at least one value or add an identifier.
The upgrade must save that increase in the document; retaining a higher version already stored in the document does not count as increasing it.
