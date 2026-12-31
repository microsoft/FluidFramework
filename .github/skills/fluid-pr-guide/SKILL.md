---
name: fluid-pr-guide
description: Use when composing, writing, drafting, or reviewing a PR title, PR description, or PR body in Fluid Framework. Provides title style and body template rules.
license: MIT
---

# PR title

Use **Option A** for build-tools PRs because this group [generates changelogs from commits](../../../build-tools/README.md#documenting-build-tools-changes).
For other PRs, use either style unless the package documents a different requirement.
Do not mix the two styles.

**Option A — Conventional Commits prefix:** `type(optional-scope): short imperative description`

- Common types: `fix`, `feat`, `chore`, `build`, `docs`
- Scope is a package or area name (e.g., `build-cli`, `id-compressor`, `eslint-config-fluid`)
- Examples:
  - `fix(build-cli): remove flaky parallel changeset test`
  - `chore: move misplaced @types/ packages from dependencies to devDependencies`

**Option B — Plain imperative:** a clear imperative or noun-phrase description with no prefix.

- Examples:
  - `Remove tree checkout's branch method`
  - `Ensure a summarizer stop request is respected after connecting`

**Never use** the `[bump]` prefix; it is reserved for automated bot PRs.

# PR body

Start from [`.github/pull_request_template.md`](../../pull_request_template.md).
Replace its instructions with details about the change, and delete sections that don't apply, except `## Description`, which is always required.
Remove the line "Feel free to remove or alter parts of this template...": the `.github/workflows/pr-validation.yml` check fails if it remains.
Reference Azure DevOps work items inline as `AB#<item-id>`.
