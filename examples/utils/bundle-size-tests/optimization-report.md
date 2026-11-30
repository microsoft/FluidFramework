# Client bundle size investigation

At `bee84d5dfce`, SharedTree is **442,564 parsed / 125,564 gzip bytes**, down **14,946 / 4,602 bytes** from the original baseline (`bd9ed94824f`).
Of that reduction, 11,945 / 4,018 bytes came from tagged usage errors. The three-stage results below use the immediately preceding commit (`4e7ddee8ccd`) as their baseline.

## Tagged usage errors: adoption experiment

| Stage | Measured result and safe adoption strategy |
| --- | --- |
| Infrastructure | Added `usageError: 0` to the existing config. Before adoption: zero parsed and gzip change across all 25 assets. Explicitly import `@fluidframework/test-runtime-utils/internal/usageErrorDiagnostics` and call `enableUsageErrorDiagnostics()` at debug startup, or dynamically import it later and call `lookupUsageError(code)`. The default runtime does neither. |
| Pilot | Three checkout sites (static, interpolated, forwarded). The installed `flub generate assertTags --all` assigned `0xe20`–`0xe22` in the shared table. Versus baseline, SharedTree +24 parsed / +57 gzip, fluidFramework +24 / +59 and all-alpha +24 / +61; other assets unchanged. Three sites alone do not amortize the helper. Cherry-pick through this stage first. |
| Broad adoption | **363 tagged sites including the pilot.** Relative to `4e7ddee8ccd`: SharedTree **-11,945 parsed / -4,018 gzip bytes**, fluidFramework -11,945 / -3,994, all-alpha -21,869 / -7,073. All 25 assets combined: -53,679 / -17,798. Not a universal win: ODSP driver grew 140 / 59; map grew 24 parsed but lost 15 gzip. Before rollout, publish a version-matched catalog, review static explanations for telemetry and migrate consumers matching prose. Assert output did not change. |

The broad experiment covers production direct constructions of the telemetry-utils error except for generic forwarding helpers and the factory itself.
After the upstream release reserved `0xe20`–`0xe22` for assertions, the three pilot usage errors moved to `0xfa0`–`0xfa2`.
It deliberately excludes the separate driver-utils `UsageError` (different class and driver semantics), test code and test applications.
The map grew from 102,226 to 131,933 bytes as compact JSON (28,881 to 37,160 gzip); this is the optional data payload, not a measured JS chunk.
No default entry or async asset contained the pilot explanation or the checked catalog sentinel. The throwing path does not import the catalog.
To reproduce, build changed packages' ESM and run the production webpack analysis described below at each commit.
`flub generate assertTags --all --requireTagged` passed with the installed tool. All five bundle tests and the focused telemetry privacy and SharedTree object-forest tests passed; the full workspace test suite was not run.
After migrating tests that matched raw error messages to check decoded explanations or local debug details, the full SharedTree ESM suite passed (13,585 passing, 352 pending), as did all nine production-emulation smoke tests.

## Follow-up: prioritize bundles, not package directories

New comparison base: `63e1b64329d`, which already includes the first round.
Rank changes by their effect on `sharedTree` first, then `fluidFramework`, then other shipped bundles.
The experimental tree entry has production users.

| Follow-up experiment | Decision criterion | Status |
| --- | --- | --- |
| Specialize the experimental revision cache | Use an insertion-ordered map instead of shipping `lru-cache` and `yallist`. Preserve exact-hit recency, nearest-prior lookup, retained entries, and the original capacity semantics. | **Keep.** With the telemetry change held constant, the cache alone removed 7,823 parsed / 2,219 gzip bytes from the experimental tree entry. No other asset changed. |
| Generalize const-enum erasure | Rebuilt all five remaining packages that explicitly preserve const enums (`merge-tree`, `type-factory`, and the three tree-agent packages) with `--preserveConstEnums false`. | **Do not change the workspace default.** Zero bytes changed in all 25 assets. Only `tree-agent` had matching non-test declarations and its renderers are not in the measured entries. Normal compiler outputs restored. |
| Look outside Tree for minifiable private methods | Use native private names for the performance-event sampling counter and two helpers called only with class-owned receivers. Avoid indiscriminately rewriting methods on externally supplied loggers. | **Keep.** -68 parsed bytes in eight entries; inventory -544 parsed / -87 gzip. No change to the three primary tree/framework entries. |
| Apply private names to the uniform-chunk cursor | Use native private names for seven class-local navigation methods. The source keeps descriptive names; minifiers can shorten them without property-mangling configuration. | **Keep.** SharedTree -363 parsed / -24 gzip, fluidFramework -363 / -23, all-alpha -362 / -17; all other assets unchanged. |

### Combined follow-up result

The fresh follow-up baseline reproduced the first round's final inventory exactly.
Compared with that baseline, 11 of 25 JS assets shrank and none grew.
The experimental cache made the largest transfer-size difference, but did not change the main SharedTree entry.

| Asset(s) | Parsed delta | Gzip delta |
| --- | ---: | ---: |
| sharedTree | -363 | -24 |
| fluidFramework | -363 | -23 |
| fluidFrameworkAllAlpha | -362 | -17 |
| experimentalSharedTree | -7,891 | -2,231 |
| azureClient, odspDriver | -68 each | -13 each |
| aqueduct, containerRuntime, loader, odspClient | -68 each | -10 each |
| odspPrefetchSnapshot | -68 | -9 |
| Remaining 14 assets | 0 | 0 |
| **Follow-up total** | **-9,455** | **-2,370** |

Across **both rounds**, compared with `bd9ed94824f`, SharedTree went from 457,510 to **454,509 parsed bytes** and from 130,166 to **129,582 gzip bytes** (-3,001 / -584).
The inventory went from 5,026,634 to **5,008,080 parsed bytes** and from 1,402,113 to **1,397,672 gzip bytes** (-18,554 / -4,441). This inventory sum is not a single application's download.

Follow-up validation: production webpack analysis and all five bundle tests passed, including freshly built forest probes.
The revision cache suite passed 10 tests, including exact hits on `undefined`, nearest-prior hits, and zero capacity.
The telemetry suite passed 286 tests (5 pending); the chunked-forest suite passed 2,098 (2 pending).
The map uses deletion and reinsertion on an exact hit rather than moving a linked-list node; cache throughput was not benchmarked.

## First round (historical)

Baseline: clean `bd9ed94824f`. Fresh production build complete: 18 entries, 25 JS assets, no duplicate-package errors.
Four changes were retained in the first round: native private rebaser methods, const-enum erasure, opt-in forest validation, and browser encoding without the buffer class.
Together they reduce **SharedTree from 457,510 to 454,872 parsed bytes and from 130,166 to 129,606 gzip bytes**.
No measured asset grew in that round. Later rounds revisited usage errors and the experimental revision cache; the assertion changes remain reverted.

### First-round combined results

These are measurements from a fresh build of all four changes together, not a sum of the isolated results.
Negative numbers mean smaller assets. The inventory includes overlapping standalone app scenarios; its sum is **not** a per-app download saving.

| Asset | Parsed delta (bytes) | Gzip delta (bytes) |
| --- | ---: | ---: |
| sharedTree | -2,638 | -560 |
| fluidFramework | -2,638 | -548 |
| fluidFrameworkAllAlpha | -2,274 | -366 |
| odspPrefetchSnapshot | -919 | -280 |
| aqueduct | -56 | -32 |
| azureClient | -56 | -29 |
| containerRuntime | -56 | -28 |
| directory | -62 | -30 |
| experimentalSharedTree | -62 | -26 |
| loader | -56 | -28 |
| map | -62 | -27 |
| matrix | -62 | -32 |
| odspClient | -48 | -27 |
| odspDriver | -48 | -30 |
| sharedString | -62 | -28 |
| connectionState, debugAssert, sharedTreeAttributes and all seven non-entry assets | 0 each | 0 each |
| **All 25 assets** | **-9,099** | **-2,071** |

Inventory totals: 5,026,634 → 5,017,535 parsed bytes; 1,402,113 → 1,400,042 gzip bytes.

### First-round experiments and subsequent decisions

| Candidate | What to check | Experiment / decision |
| --- | --- | --- |
| Narrow third-party imports | Can SharedTree's codec builders avoid TypeBox's parser by importing more narrowly? | Inspected: the builders already use the public `typebox/type` subpath; the package does not export individual builder modules. Do not rely on private paths. |
| Simplify the existing TypeBox workaround | The analyzer attributes bytes to the parser even with the workaround. Could we now use the public string-key `Record` builder at no cost? | **Reverted.** Using `Type.Record(Type.String(), …)` added 35,296 parsed / 9,170 gzip bytes to both SharedTree and fluidFramework, and 35,395 / 9,093 to all-alpha. The baseline source map has no generated segments from the parser. Concatenated-module treemap estimates alone are misleading here. |
| Remove incidental runtime dependencies | The browser `stringToBuffer` and base64 helpers delegate to the entire `IsoBuffer` class. | **Keep.** Let both the helpers and the class call the encoding operations directly. Alone: -1,725 parsed / -680 gzip bytes across 15 entries; ODSP prefetch alone loses 919 / 280 bytes. Other assets do not grow. Client-utils ESM suite: 81 tests passed. |
| Make unused initialization removable | The telemetry session-storage provider constructs a `Lazy` at module scope. Its constructor only stores a callback. | Tried a pure annotation at this allocation. Reverted: +179 parsed / -17 gzip bytes across the inventory, including +128 / +6 for loader. No entry lost even 20 gzip bytes. |
| Deduplicate dependencies | Are multiple versions of a large library shipped together? | Inspected: the production checker found none. No resolution override or lockfile deduplication experiment warranted. |
| Lazy loading or changing webpack settings | Could downloads be deferred or compressed differently? | Not tried. The summarizer already has its own guarded lazy chunk. Moving synchronous Tree functionality behind an async boundary would need API and latency measurements; tuning only the test config would not shrink consumer bundles. |
| Specialize the experimental tree revision cache | `lru-cache` and `yallist` supply recency ordering for an existing sorted cache. | **Retained in the [follow-up](#follow-up-prioritize-bundles-not-package-directories).** The first prototype saved 7,823 parsed / 2,214 gzip bytes; the retained implementation saved 7,823 / 2,219 on the experimental entry. |
| Make internal rebaser method names minifiable | Source maps attribute about 32 KB of the SharedTree asset to `modularChangeFamily.ts`. TypeScript `private` retains full property names in JS. | **Keep.** 33 private implementation methods on `ModularChangeFamily`. SharedTree -1,341 parsed / -139 gzip; fluidFramework -1,341 / -140; all-alpha -1,307 / -133. All other assets unchanged. Tree already targets ES2022; 285 modular-schema tests passed. |
| Isolate optional forest diagnostics | Move the reference forest's whole-forest schema check out of the default implementation; pass it in from the expensive-debug provider, including on clones. | **Keep.** SharedTree -680 / -221, fluidFramework -680 / -216, all-alpha -365 / -59. Debug builds of the provider still validate; the default no longer retains the validation method or its decorator. |
| Replace the B-tree union algorithm | `extended/decompose.js` accounts for about 6.7 KB of mapped bytes. | Not recommended without performance evidence: the specialized union shares subtrees; inserting every entry into a copy can penalize large documents. Not tried. |
| Eliminate decorator boilerplate | TypeScript emits a descriptor per decorated checkout method. | Not tried: the breaker decorators also mark wrapper functions to prevent double wrapping and preserve diagnostic names. Do not remove guards to save bytes. |
| Tweak TypeScript emit | Tree uses `importHelpers` already. Six `const enum` declarations are preserved as runtime objects even though references inside Tree are inlined. | **Keep** enum erasure: SharedTree -555 / -172, fluidFramework -555 / -163, all-alpha -550 / -175. None of the six enum objects is exported from a supported package entry. The supported JS target does not change. |
| Convert redundant assertions to debug assertions | Two post-navigation checks in the uniform chunk cursor recompute the selected index. | Tried both: -56 parsed bytes each on SharedTree, fluidFramework and all-alpha (-12, -12, -14 gzip). 172 uniform-chunk tests passed. Keep the existing production checks: the gain is small relative to detecting bad navigation before a subsequent edit. No weakening of input or corruption checks. |
| Tag usage errors and prune message builders | Preserve the error type and throw site; keep dynamic detail local and make the static explanation available through an optional catalog. | **Retained on this branch: 363 tagged sites; SharedTree -11,945 parsed / -4,018 gzip bytes.** Only the earlier 30-site prototype (-1,723 / -445) was discarded. For production, start with infrastructure (`f2bc6f55513`) and pilot (`01b82c34c10`); verify version-matched decoding and telemetry before porting broad adoption (`bee84d5dfce`). See [measured stages and rollout guidance](#tagged-usage-errors-adoption-experiment). |

## Reproduction and validation

Node 24.15.0, pnpm 11.27.0, webpack 5.109.0, installed workspace dependencies.
Start with built client dependencies as in the [bundle testing guide](../../../docs/content/Contributing/Testing/Bundle-Size-Test.md).
For each trial, rebuild the changed package's ESM with `npm run build:esm` before bundling: the entries resolve emitted packages, not their TypeScript sources.
From this directory, run `NODE_OPTIONS=--max-old-space-size=8192 npm run webpack -- --config-name bundle-analysis`.
Save `bundleAnalyzerJson/analyzer.json` for each revision and join the top-level rows by `label`, subtracting baseline `parsedSize` and `gzipSize`.
For the retained combination run `npm run webpack` instead, which also rebuilds the four forest reachability probes.
These probes are tested separately, not counted as PR size assets.

All five bundle regression tests passed, including a new reachability check for the optional forest validation module.
The client-utils ESM suite (81 tests) and the modular-schema suite (285 tests) passed with the retained combination.
The selected forest, tree view and SharedTree suites reported 440 passing, 244 pending and one failure: the aborted-transaction test could not start a second default ephemeral service.
That test passed by itself in a fresh process. The full monorepo suite was not run.
