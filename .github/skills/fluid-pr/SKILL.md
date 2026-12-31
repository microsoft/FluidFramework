---
name: fluid-pr
description: Use when the user asks to create a Fluid Framework pull request or update its title or body. Prefer the host's native PR tools. Not for drafting text only, pushing fixes to an existing PR, or Agent Merge check-ins.
license: MIT
---

# Create or update a Fluid Framework pull request

Load `fluid-pr-guide` before composing a title or body.
If the user only wants proposed text, stop after presenting it.
For a title or body edit, [update the requested fields](#update-a-pull-request) without repeating the creation workflow.
Return the PR URL after a successful creation or update.

## Check the source branch and push destination

Before creating a PR or pushing its branch, stop if the source is `main`, a release branch, or a detached `HEAD`.
Use the host's publishing remote or, for a Git push, the remote you will pass to `git push`.
Check **all push URLs** for the remote that will publish the branch:

```sh
git branch --show-current
git remote get-url --push --all <remote>
```

Use the contributor's fork.
For example, `origin` can fetch from `microsoft/FluidFramework` and push to a fork.
The fetch URL does not determine where a push goes.
If the destination is unclear or any push URL points to `microsoft/FluidFramework`, stop and explain how to use a fork.
The only exception for a direct push is a `test/` branch for Azure Pipelines testing, as indicated by the request or changed files.

## Create a pull request

In the Copilot app, use `create_pull_request` so the app links the PR to the session.
Pass the title, full Markdown body, and requested draft state.
Keep the workspace's selected base unless the user or session specifies another target.
Follow the app's push and confirmation instructions.
Do not add a separate approval prompt or push the branch twice.
If the app cannot use the intended head or base, report the limitation rather than changing the target.

### GitHub CLI fallback

Use this path only in a host without native PR creation, when the user explicitly requests `gh`, or when the native tool explicitly directs a CLI fallback.
Do not retry an uncertain creation through another tool.

Show the proposed title and body, then use `ask_user` to offer **Create PR**, **Create draft PR**, **Edit**, or **Cancel**.
For **Edit**, revise and present the proposal again.
For **Cancel**, stop.
Only after confirmation, push the branch if needed and create the PR with the body in a UTF-8 file.
Add `--draft` for **Create draft PR**.

```sh
git push -u <remote> <feature-branch>
gh pr create --repo <base-owner/repo> --base <base-branch> --head <fork-owner>:<feature-branch> --title "<title>" --body-file <path>
```

For a same-repository pipeline test, use only the branch name for `--head`.

## Update a pull request

Read the current title and raw Markdown with `gh pr view <url> --json title,body,headRefOid`.
Discover `update_pull_request` if the host defers loading tools.
Preserve unrelated content and pass only the requested fields to the app's `update_pull_request`.
If the tool reports a concurrent edit, reconcile with the returned content and use its `base_sha` for the retry.
In a CLI-only host, use `gh pr edit <url>` with `--title` or `--body-file` as appropriate.

## Agent Merge

Creating a PR does not authorize enabling Agent Merge or merging it.
Leave existing settings intact unless the user requests a change.
For delegated follow-up, use the app's `manage_agent_merge` rather than starting a separate watcher.
Enable `merge_pr` only for an explicit merge request with the app's confirmation.

On an automated Agent Merge check-in, follow the host's `agent-merge` skill and authorized actions for the linked PR.
Pushing a fix is not a request to create a PR, run an interactive pre-push check, or start a new review.
Leave polling and merging to the app.
