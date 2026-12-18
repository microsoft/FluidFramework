---
applyTo: "**/*.ts,**/*.tsx,**/*.mts,**/*.cts,**/*.api.md"
excludeAgent: "cloud-agent"
---

# API Change Review

Apply these rules when a pull request changes an exported API or an `*.api.md` report.
Judge API design against the conventions in [api-conventions.instructions.md](api-conventions.instructions.md).
API report files are generated; a change in one signals a change to the package's API surface.

- **Breaking changes:** Flag removed or renamed exports, changed signatures or return types, changed enum values, and changes to interfaces that consumers implement.
  Name the consumers that break and how.
- **Release tags:** Check that `@public`, `@beta`, `@alpha`, `@legacy`, and `@internal` match the maturity of the API.
  Promoting or demoting a tag is an API change.
- **Deprecation:** Public APIs need a `@deprecated` period before removal.
  The deprecation message must name the replacement or migration path.
- **Design:** Apply those conventions to new or changed public APIs: naming, type design, events typed through `Listenable`, and `UsageError` (not `assert`) for caller mistakes.
- **Confirm the API is public** before reporting.
  Check the package's barrel exports and `*.api.md` reports instead of guessing.
- **Skip** unexported, `_`-prefixed, and `/internal/` APIs, test-only and documentation-only changes, and hypothetical future compatibility concerns.
- **Severity:** Removing or renaming a public export without deprecation is high severity.
  Changed public signatures or semantics, wrong release tags, and convention violations on public APIs are at least medium.
