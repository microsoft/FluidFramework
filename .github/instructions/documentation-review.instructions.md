---
applyTo: "**/*.md,**/*.mdx"
excludeAgent: "cloud-agent"
---

# Documentation Review

Apply these rules when reviewing changes to documentation files.
Skip generated API reports (`*.api.md`).

## What to Check

- API documentation that is missing, wrong, or inconsistent with the changed API.
- User-facing behavior changes without the migration or upgrade guidance that users need.
- Examples and tutorials that no longer work with the changed API, or that teach an incorrect usage pattern.
- Incorrect error messages, terminology, configuration, or setup instructions.
- Contradictions with nearby documentation or established repository guidance.
- Terminology that does not match [Fluid Terminology](../../docs/content/Guidelines/Documentation-Guidelines/Fluid-Terminology.md) or the [glossary](../../glossary.md).
- Wording that violates the ASD-STE100 standard in a way that creates a real risk of misunderstanding.

## Reader Exercise

For a substantive guide change, attempt a reader task before suggesting edits:

- Pick a realistic reader, what they already know, where they start, and a concrete thing they need to decide or do.
- Use only the documentation, not the author's intent, to complete the task.
  Note anything you had to guess.
- Change one realistic condition and check whether the guide still leads the reader to the right action.
- For a rewrite or move, check that context, caveats, and routes that readers needed before the change still exist where they need them.

Report a finding only when the exercise exposes a specific wrong action or unsupported inference.
Cite the passage and propose the smallest correction.
Do not request a rewrite only to match a preferred structure.
For a small correction, check only the affected step in context.

## What to Ignore

- Pure wording preferences without a concrete source of confusion.
- Documentation gaps unrelated to the changed content.
- Implementation correctness, tests, performance, and security; the general review instructions cover those.

## Severity

Documentation findings are advisory: use medium or low severity, never high.
