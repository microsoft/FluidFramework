# Client bundle size investigation

The experiments at `bee84d5dfce`, including the since-reverted forest split, reduced **SharedTree by 14,946 parsed bytes and 4,602 gzip bytes** relative to `bd9ed94824f`.
Tagged usage errors accounted for 4,018 of the 4,602 gzip bytes.
Across all 25 assets, the reduction was 72,233 parsed / 22,239 gzip bytes; these assets represent overlapping app scenarios, not a single download.
See the [live CI comparison](https://github.com/microsoft/FluidFramework/pull/28809#issuecomment-7294013010) for per-asset sizes at the current PR head and base.

## Retained optimizations

The table gives measured deltas in bytes (parsed / gzip). Negative values mean smaller bundles.
Each row compares a change against its own baseline; the combined result above was measured separately.

| Change | Measured impact | Why keep it |
| --- | --- | --- |
| Tag usage errors and prune dynamic message builders | SharedTree **-11,945 / -4,018**; all-alpha -21,869 / -7,073; all assets -53,679 / -17,798. ODSP driver grew by 140 / 59. | Largest SharedTree saving. Keep the error type and throw site; load explanations only when needed. See rollout costs below. |
| Erase internal `const enum` objects in Tree | SharedTree -555 / -172; fluidFramework -555 / -163. | References are already inlined, and none of the six runtime objects is exported from a supported entry point. No target change needed. |
| Use native private methods in Tree | SharedTree: rebaser -1,341 / -139; uniform-chunk cursor -363 / -24. | Minifiers can shorten the names of class-local methods without mangling public properties. Tree already targets ES2022. |
| Call browser encoding helpers without pulling in `IsoBuffer` | ODSP prefetch -919 / -280; all assets -1,725 / -680. | Consumers that need only string conversion no longer retain the buffer class. No measured asset grew. |
| Use native private names in telemetry sampling | Eight entries each lost 68 parsed bytes; all assets -544 / -87. No change to SharedTree. | Confine the change to the class-owned counter and helpers, not methods on externally supplied loggers. |
| Replace the experimental tree's revision-cache dependency with an insertion-ordered map | Experimental SharedTree -7,823 / -2,219; no other asset changed. | Removes `lru-cache` and `yallist` for consumers of that entry. Tests cover eviction and exact-hit recency; cache throughput was not benchmarked. |

### Tagged usage errors: rollout costs

Against `4e7ddee8ccd`, the infrastructure alone changed no measured asset; tagging just three checkout sites **added 57 gzip bytes** to SharedTree.
The saving in the table required broad adoption: 363 sites at `bee84d5dfce` (365 after two later SharedTree import errors).
This experiment covers telemetry-utils usage errors, not the distinct driver-utils error class.

Production messages are codes. The optional diagnostic catalog grew by **8,279 gzip bytes** and is not included in the measured bundles.
Before broad rollout, publish a version-matched catalog, review static explanations for telemetry, and migrate consumers that match message text.
Use the infrastructure (`f2bc6f55513`) and pilot (`01b82c34c10`) to verify decoding first: call `enableUsageErrorDiagnostics()` at debug startup or import `@fluidframework/test-runtime-utils/internal/usageErrorDiagnostics` on demand for `lookupUsageError(code)`.
Keep potentially private dynamic detail out of telemetry.

## Alternatives not retained

| Idea | Evidence and decision |
| --- | --- |
| Split whole-forest validation into an opt-in module | **Tried:** saved 680 / 221 bytes on SharedTree with the reference forest as default. Reverted rather than maintain a reference-forest refactor ahead of the planned switch to the chunked forest. Reassess reachability after that switch. |
| Replace the internal codec's string-key record helper with TypeBox's public builder | **Tried:** `Type.Record(Type.String(), …)` added 35,296 / 9,170 bytes to SharedTree. Keep the helper. The source map, unlike the treemap estimate, showed no parser bytes in the baseline. Narrower imports were inspected, not tried: TypeBox does not export individual builder modules. |
| Erase const enums workspace-wide | **Tried:** changing the five remaining packages that explicitly preserve const enums changed none of the 25 assets. Keep the setting specific to Tree. |
| Convert cursor postcondition asserts to debug asserts | **Tried:** two checks saved only 56 / 12 bytes on SharedTree. Keep production detection of incorrect navigation before a subsequent edit. |
| Mark the telemetry session-storage provider's `Lazy` allocation as pure | **Tried:** all assets +179 / -17 bytes; no entry saved even 20 gzip bytes. Not worth applying here. |
| Deduplicate packages | **Inspected:** the production duplicate-package checker found none. No resolution override needed. |
| Replace B-tree union or remove breaker decorators | **Not tried:** B-tree union shares subtrees; benchmark large documents before replacing it with repeated inserts. Breaker decorators prevent double wrapping and preserve diagnostic names; a replacement must preserve both. |
| Add lazy chunks or tune the test bundler | **Not tried:** splitting synchronous Tree APIs needs a latency and API evaluation. Changing only the measurement configuration would not shrink consumer bundles. |

## Reproduce a measurement

Follow the [bundle testing guide](../../../docs/content/Contributing/Testing/Bundle-Size-Test.md) and rebuild each changed package with `npm run build:esm`: webpack resolves emitted packages, not their TypeScript sources.
From this directory, run `NODE_OPTIONS=--max-old-space-size=8192 npm run webpack -- --config-name bundle-analysis` at both revisions.
Compare top-level `parsedSize` and `gzipSize` by `label` in `bundleAnalyzerJson/analyzer.json`.
The local measurements used Node 24.15.0, pnpm 11.27.0, and webpack 5.109.0.
For forest reachability checks run `npm run webpack` and `npm test`; the four forest probes are not counted as PR size assets.
