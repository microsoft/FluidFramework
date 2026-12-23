# Fluid Framework — Copilot Instructions

## Coding Guidelines

Follow the [Coding Guidelines](../docs/content/Guidelines/Coding-Guidelines.md) when writing / modifying code.

## Documentation Guidelines

Follow the [Documentation Guidelines](../docs/content/Guidelines/Documentation-Guidelines.md) when writing or modifying code or documentation.
Read and follow the linked guides relevant to the task, including the language-specific guides for source-code documentation.
These requirements apply to source-code comments and API documentation as well as standalone documentation.
Follow the [Fluid Terminology guidelines](../docs/content/Guidelines/Documentation-Guidelines/Fluid-Terminology.md) for project-specific terminology.

When answering questions about Fluid, consult the relevant section of the [repository glossary](../glossary.md).
Avoid making up names for cases or concepts that aren't in the glossary. Instead, describe the case or concept, even if being clear takes a few more words.
If you find a useful term already used in the code or docs but missing from the glossary, you can suggest adding it.

## Changesets

Add a changeset for user-facing changes only if the affected release group uses changesets.
Before writing or modifying a changeset, read and follow the [Changeset Guidelines](../.changeset/README.md).

## Asserts

When writing asserts (from `@fluidframework/core-utils`), use a string literal for the error message, not a hex assert code. This applies only to newly added asserts, not existing ones.

## API Reports (`*.api.md`)

API report files are **generated artifacts** — never hand-edit them. If they need updating, rebuild and regenerate via `build:api-reports`. If you are working in `@fluidframework/tree` or its aggregator (`fluid-framework`) and encounter unexpected API report diffs, read `.github/skills/ci-readiness-check/tree-api-checks.md` before attempting to fix them.

## Documentation Style

When writing Markdown and documentation comments, prefer line breaks at semantically significant boundaries, such as the end of a sentence or a meaningful clause.
Do not wrap prose at an arbitrary fixed column unless syntax, established file style, or readability requires it.

## Pull Requests

- Don't open a PR from `main`, a `release/*` branch, or a detached `HEAD`.
- Push branches to a fork, never to `microsoft/FluidFramework`.
  The exception is a `test/` branch used for Azure Pipelines testing.
  Check where a push goes with `git remote get-url --push --all <remote>`; a remote can fetch from `microsoft/FluidFramework` and push to a fork.
- When writing a PR title or body, load the `fluid-pr-guide` skill.
  In short: build-tools PRs use Conventional Commits titles, the template line "Feel free to remove or alter parts of this template..." must be removed or CI fails, and ADO work items are referenced as `AB#<id>`.

## Azure DevOps

The ADO project for work items and pipelines is **`internal`** (not `FluidFramework`).
Use `internal` when calling ADO tools that require a project name.

### Referencing GitHub issues/PRs in ADO text

When writing ADO work-item fields (Description, comments, etc.), never reference a GitHub issue or PR with a bare `#<number>` (or `AB#<number>`) — ADO auto-links those to a work item in the `internal` org, not to GitHub. Always use the full URL `https://github.com/microsoft/FluidFramework/pull/<n>` (or `/issues/<n>`), ideally as a markdown link like `[PR #<n>](url)`. Reserve bare `#<n>` / `AB#<n>` for actual ADO work items.

### Internal Wiki

- **Name:** FF Internal Wiki
- **Wiki ID:** `4b8ab5e8-1add-4e4b-bb65-d9b870a98ad4`
- **Project:** `internal`
- **Mapped path:** `/docs` (page paths are relative to this — e.g. the api-council page is at `/dev/resources/api council`)

Use `mcp__ado__wiki_get_page_content` with `wikiIdentifier: "4b8ab5e8-1add-4e4b-bb65-d9b870a98ad4"` and `project: "internal"` to fetch pages directly by path without searching first.
