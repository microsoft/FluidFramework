# @fluidframework/test-end-to-end-tests/test/src/test/benchmark

There are 2 different types of end-to-end benchmark tests for collecting both memory and time data:

## Example1

Take a look at the [SimpleTest.all.spec.ts](src/test/benchmark/SimpleTest.all.spec.ts) for a basic example
of how to write an end-to-end test that will collect performance data for both time and memory.

## Example2

The tests that make use of `describeE2EDocRun` will automatically run against a predetermined number of documents.
To illustrate, take a look at [LoadDocument.all.spec.ts](src/test/benchmark/LoadDocument.all.spec.ts).
In this particular test, it will execute the load of dynamically generated containers, defined by
classes that implement the `IDocumentLoaderAndSummarizer` interface.
One of the pre-defined documents is the [DocumentMap.ts](src/test/benchmark/DocumentMap.all.spec.ts) in which
Maps with different number of entries are dynamically added to the document and its loading time collected by the user.

## How to execute the performance E2E tests and visualize the results

In order to run the performance E2E tests, simply choose one of the following commands from the test-end-to-end-tests folder:
`npm run test:benchmark:local` for benchmarks against the local service.
`npm run test:benchmark:odsp` for benchmarks against the ODSP service.
`npm run test:benchmark:frs` for benchmarks against the FRS service.

Notice that every run will generate its output on the console window and, also, json files on the same folder.

## SharedTree compaction summary size

[`historyCompaction.spec.ts`](./historyCompaction.spec.ts) measures how compaction reduces retained commit counts and encoded summary size.
It also verifies that document content and commit metadata are preserved and that compacted summaries reload correctly.
Each case compares an uncompacted control with compaction performed independently on an interactive local client and a dedicated summarizer.
It reports before/after commit counts, summary MB, percentage savings, and compaction time.
These are benchmark measurements and correctness assertions, not measurements of RAM freed or code-coverage percentages.

The spec registers cases and runs the benchmark flow.
[`DocumentSharedTree.ts`](./DocumentSharedTree.ts) implements the existing `DocumentCreator` lifecycle for SharedTree.
It initializes row documents, loads a selected summary version, and creates and runs summarizers.
The compaction benchmark uses it with two channels and a synchronization callback that excludes the deliberately paused writer.
Every created container is registered for cleanup before further initialization.
Compaction-specific modules live in [`historyCompaction/`](./historyCompaction/), with types beside their owning functionality.
The spec imports them through the folder's [`index.ts`](./historyCompaction/index.ts) entry point.
[`scenario.ts`](./historyCompaction/scenario.ts) handles setup, workload authoring, baseline capture, scenario correctness checks, and reload verification.
`prepareBenchmarkBaseline` establishes the test's collaboration and fork conditions and captures retained history; EditManager still owns compaction eligibility checks.
[`measurements.ts`](./historyCompaction/measurements.ts) inspects retained history, selects pairs, times compaction, and validates measurement values.
[`cases.ts`](./historyCompaction/cases.ts) defines the profiles and case matrix.
[`documents.ts`](./historyCompaction/documents.ts) defines the document workloads.
[`reporting.ts`](./historyCompaction/reporting.ts) formats already-validated measurements as JSON metrics and console tables; it does not check scenario correctness.

The existing load and summarization benchmarks can also select `"documentType": "DocumentSharedTree"` in their document configuration.
Its `documentTypeInfo` requires `rowCount` and accepts `retainHistory` (`true` by default).
The adapter uses the current SharedTree API and does not add SharedTree cases to the default document matrix.

### Test matrix

The tests use one document schema with rows and an acknowledgment field, and two operation sets.
Each test edit is authored in its own transaction.

| Dimension | Values |
| --- | --- |
| Document profile | Small: 10 rows and 12 edits; large: 10,000 rows and 1,000 edits |
| Operations | Replacements of row values; alternating row insertions and deletions |
| Customer commit metadata | Absent; or a 256-byte ASCII note plus operation, edit-index, and row-ID fields per edit |
| `retainHistory` | `true`, `500`, or `1000` |
| Eligibility | `full`, `partial`, or `fork-protected` |
| Compaction level | `pair`, `grouped`, or `single` |

With the default sizes, performance mode runs **192 cases** across both profiles.
Smoke mode runs **108 cases** using only the small profile.
Each case measures both the local client and summarizer; they are not separate matrix cases.
Blocked and standalone no-compaction cases are excluded because every case already has an uncompacted control.
The matrix also excludes retention combinations that cannot guarantee two eligible test-edit commits after the protected suffix and up to ten acknowledgment commits are retained.
The remaining cases assert that at least one pair is compacted.

#### Eligibility: which commits can be selected

| Value | Meaning |
| --- | --- |
| `full` | All retained test-edit commits are eligible. |
| `partial` | Only an older prefix is eligible; a delayed collaborating client keeps newer edits protected. |
| `fork-protected` | A fork is held at a selected commit; the benchmark compacts only history before that protected point. |

For `partial` and `fork-protected`, the selected boundary is halfway through the authored test edits.
Retention can remove older edits before compaction, reducing the eligible prefix.
The benchmark selects eligible `[current, target]` pairs before calling `compactHistory`.
EditManager checks retained membership, adjacency, collaboration, registered forks, and shared branch bases before applying each pair.
Before composing an eligible pair, it rebases internal peers onto the unmodified target, using the same peer-rebasing operation as retention trimming.
Unlike trimming, compaction preserves the surviving target's sequencing metadata.
Unsafe pairs are skipped independently; later pairs are checked against the history left by earlier successful pairs.
`compactHistory` returns the number of pairs actually compacted, and the benchmark asserts that all its selected pairs were applied.
Pending local edits or an active checkout transaction return zero without compaction.
Deferred trimming is completed internally before retained membership is checked.
Protected commits remain unchanged.

#### Compaction level: how much history is combined

| Value | Meaning |
| --- | --- |
| `pair` | Combine two adjacent eligible commits into one, removing one commit. |
| `grouped` | Combine eligible commits in batches of 5 for the small profile or 100 for the large profile. For example, 1,000 eligible commits become 10. |
| `single` | Maximal compaction of the selected range: combine all eligible commits into one survivor. |

A **workload commit** is a commit created by a test edit, such as a replacement, insertion, or deletion.
It is not a special SharedTree commit type.
Initialization and acknowledgment commits are outside the selected range, and protected test edits are not compacted.
Thus, `single` means one eligible workload survivor, not necessarily one total retained commit.

For example, the supplied large-profile run with full eligibility and `retainHistory: true` produced:

| Scenario | Workload commits | Total retained commits |
| --- | ---: | ---: |
| Uncompacted control | 1,000 | 1,002 |
| Grouped compaction | 10 | 12 |
| Maximal compaction | 1 | 3 |

The two additional commits in this example are initialization and acknowledgment.
Other runs can have different acknowledgment counts.

### Measurements and correctness checks

Compaction runs on the interactive client's second channel and independently on the summarizer's second channel.
Each client's first channel remains uncompacted as its control, with the same content, retention setting, and collaboration context.
Normal summarization completes retention trimming before the compaction baseline is captured, so retention removals and compaction removals are reported separately.

Local sizes come from full channel summaries generated in memory.
Summarizer sizes come from the full uploaded summary.
The tests reload local compacted blobs through mock channel storage and load the exact uploaded summary version through the service.
They assert expected commit counts and verify document content, metadata preservation, surviving commits, and unchanged protected history.

Summary measurements count uncompressed blob payloads: total, forest, history, and other SharedTree-owned bytes.
They include customer metadata but do not separately attribute its byte contribution.
The runtime-added `.attributes` blob is excluded so local and uploaded summaries have the same measurement scope.
MB is decimal: 1 MB = 1,000,000 bytes.
These sizes exclude heap memory, transport overhead, and compression.

The returned metrics include `before.commits`, `after.commits`, `before.workloadCommits`, and `after.workloadCommits`.
Local-client versions of these metrics have a `local.` prefix; summarizer versions are unprefixed.
The console prints per-case component sizes, commit counts, and compaction timings.

`local.compactionMs` and `summarizer.compactionMs` include eligibility checks, deferred trimming, peer rebasing, composition, and history updates.
They exclude pair selection, measurement, test assertions, serialization, upload, reload, and collaboration waits.
Passing a test verifies its correctness assertions; it does not enforce a minimum savings percentage or a performance threshold.
This internal prototype uses `NoCompat` and adds no application-facing API or automatic compaction policy.

### Running and saving results

Build the tree package (including its test exports) and `@fluid-private/test-version-utils` before compiling the end-to-end tests.
From the `packages/test/test-end-to-end-tests` directory:

```bash
pnpm run build:test:esm
pnpm run test:benchmark:local --grep "SharedTree history compaction"
```

The script enables performance mode, which includes both small and large profiles.
`FLUID_TEST_COMPACTION_ROW_COUNT` and `FLUID_TEST_COMPACTION_EDIT_COUNT` override the large profile in performance mode, or the sole profile in smoke mode.
Unset these variables to use the defaults.
To distinguish retention limits of 500 and 1000, use enough edits to exceed those limits; the small profile does not do so.

To display output while saving the tables, measurements, and errors:

```bash
set -o pipefail
pnpm run test:benchmark:local --grep "SharedTree history compaction" \
  2>&1 | tee history-compaction.log
```

The local script also configures a JSON report at `benchmarkLocalOutput.json`.
