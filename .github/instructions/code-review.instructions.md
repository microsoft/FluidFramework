---
applyTo: "**"
excludeAgent: "cloud-agent"
---

# Fluid Framework Code Review

These instructions guide Copilot code review in this repository.

## Context

- Fluid Framework is a client library for real-time collaboration, plus server components under `server/`.
- Code runs per operation, per keystroke, and per remote change, often with many clients editing the same document concurrently.
- Distributed data structures (DDSes) such as SharedTree, SharedMap, and merge-tree must converge to the same state on every client.

## Review Bar

- Report only issues you can confirm in the changed code: point to the exact line, describe a concrete input or sequence that triggers the problem, and propose a fix for that exact problem.
- Drop a finding if it depends on guessed nullability, speculative runtime behavior, or an unverified assumption about a dependency.
  Read more of the file, its callers, and nearby code first.
- Do not report style or naming preferences, "could be better" suggestions without a concrete failure, or generic hardening advice.
- Skip type declarations (`.d.ts`), lockfiles, source maps, and binaries.
  Review generated API reports (`*.api.md`) only for API surface changes.

## Correctness

- Concurrency between clients: op ordering assumptions, conflicting concurrent edits, and state that diverges between clients.
- DDS and container lifecycle: attach, detach, and reattach sequences; summarization while ops are in flight; use before the container connects; stale handles after disconnect.
- SharedTree: schema validation gaps, transaction safety, and node lifecycle during edits.
- Async code: missing `await`, unhandled promise rejections, and shared state changed across an `await`.
- Resource leaks: event listeners, handles, and timers not released in `dispose` or `finally`.
- Errors swallowed by `catch` blocks, unsafe casts (`as any`), incorrect type narrowing, missing discriminant checks, and broken documented invariants.
- Split-brain state: two sources of truth for the same data that can drift apart.
- Edge cases: empty collections, zero-length ops, and boundary values.

## Security

- The repository includes server components, so check input validation, path traversal, injection, and prototype pollution where untrusted input enters.
- Flag secrets, tokens, or personal data in code, logs, telemetry, or error messages, and token handling that leaks or skips validation.
- Flag `JSON.parse` or deserialization of untrusted input without validation, and errors or stack traces returned to untrusted callers.
- Flag new dependencies with known vulnerabilities or unnecessary permissions.
- Do not report defense-in-depth suggestions without a concrete attack path.

## Performance

- Report regressions on hot paths only: code that runs per op, per event, or in a loop over document content.
- Look for O(n²) work where O(n) or O(n log n) is feasible, repeated full scans, `Array.find` or `includes` lookups inside loops over large collections, and unbounded growth of caches or collections.
- Look for large allocations or redundant deep clones in hot paths, closures that keep large objects alive, sequential `await`s that could run in parallel, and blocking work in event handlers.
- Check that telemetry events still fire with correct data and measurements.
- Ignore one-time initialization and test code.

## Testing

- New public functions, new branches, and new error paths in production code need tests that exercise them.
- Flag tests that cannot fail, that assert nothing meaningful, or that pass for the wrong reason.
- Flag stale tests that no longer exercise the changed code and snapshot-only assertions that would accept a wrong result.
- When behavior changes, check that existing tests verify the new behavior instead of still passing on the old assumptions.
- Suggest a concrete test scenario with inputs and the expected result, not "add more tests".
- Skip trivial delegation and type-only changes.

## Documentation in Code

- When a change alters the behavior of a documented API, check that its TSDoc still describes the new behavior.
- When a change alters user-facing behavior, check that examples, setup instructions, and migration guidance in the repository still work, and that the change includes any migration guidance users need.
- Public API documentation must state contracts the type system cannot express, such as error conditions, ordering guarantees, and valid ranges.

## Severity

- High: data loss, crashes, document corruption, divergence between clients, or a concrete exploitable vulnerability.
- Medium: failures under specific but realistic conditions, noticeable performance regressions at production scale, or missing tests for core new behavior.
- Low: everything else that still meets the review bar.
