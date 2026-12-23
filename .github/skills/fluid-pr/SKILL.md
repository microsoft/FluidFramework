---
name: fluid-pr
description: Use when creating a pull request in the Fluid Framework repo or updating an existing PR's title or body.
license: MIT
---

# Create or update a Fluid Framework pull request

Load the `fluid-pr-guide` skill for title and body conventions.
Follow the [pull request rules](../../copilot-instructions.md#pull-requests) for the source branch and push destination.

## Create

Use the host's own pull request tooling if it has any, and follow its confirmation flow.
Otherwise, confirm the title and body with the user, then push and create the PR with the GitHub CLI:

```sh
git push -u <fork-remote> <branch>
gh pr create --repo microsoft/FluidFramework --head <fork-owner>:<branch> --title "<title>" --body-file <path>
```

Add `--draft` if the user asks for a draft.
Return the PR URL.

## Update

Change only the fields the user asked about, and keep the rest of the body intact.
Without host tooling, use `gh pr edit <url> --title "<title>"` or `gh pr edit <url> --body-file <path>`.

Creating or updating a PR does not authorize merging it.
