# Fluid Framework Cross-Client Compatibility Developer Guide

## Overview

This document describes the mechanics and internals of [Fluid Framework Cross-Client Compatibility](./CrossClientCompatibility.md) for **Fluid Framework contributors** — developers who maintain or extend the framework.

Cross-client compatibility ensures users on different Fluid Framework versions can collaborate safely. It protects against data corruption and runtime errors, giving customers the confidence to upgrade at their own pace. For developers, it provides a clear, structured path to ship new features without breaking existing experiences.

This guide covers:

- **Identifying Breaking Changes** - How to determine if a change affects cross-client compatibility
- **Enforcing the Policy** - How `oldestSupportedClient`, default configurations, and unsafe configuration prevention work together
- **Safely Staging Breaking Changes** - Step-by-step process for shipping data-format changes
- **Cleaning Up Old Feature Gates** - When and how to remove feature gates that have aged out of the compatibility window
- **Designating a New Compatibility Checkpoint** - Checklist of updates required each time a new checkpoint is designated
- **Testing** - How to validate cross-client compatibility using the e2e test infrastructure

### Terminology

See the [Cross-Client Compatibility Policy](./CrossClientCompatibility.md#terminology)
for full terminology definitions. Key terms used in this guide:

<!-- prettier-ignore -->
| Term | Definition |
| --- | --- |
| **Compatibility Checkpoint Release** | The first Fluid release in a checkpoint range (e.g., `2.100.0` for CC#4). |
| **Compatibility Checkpoint Range** | The semver range of Fluid releases that are part of a checkpoint (e.g., `>=2.100.0 <2.130.0` for CC#4). All releases in the range share the same cross-client compatibility guarantees as the first release of the range. |
| **Compatibility Window** | The set of checkpoints guaranteed to be cross-client compatible (currently ~18 months in each direction, spanning Checkpoint N-3 through Checkpoint N+3). |

## Identifying Cross-Client Compatibility Breaking Changes

When evaluating whether a change is cross-client compatible, consider the relationship between code and data. Each client must be able to interpret the data it receives. If it cannot, this could lead to data corruption or runtime errors.

The following are examples of changes that could change the data format:

- Introducing a new op type
- Changing the format of an op (e.g., adding or removing a field)
- Changing the format of summaries
- Changing the data schema format (e.g., SharedTree)

However, there are many other types of changes that could impact cross-client compatibility. When unsure, assess whether the data format has changed and whether older clients (within the defined compatibility window) have the necessary code to interpret the new format.

## Cross-Client Compatibility Enforcement

If a change affects the data format (see above), it should be gated by a **container runtime option**. Runtime options are enforced via the `oldestSupportedClient` property to ensure customers do not accidentally break older clients by enabling cross-client compatibility breaking features prematurely.

`oldestSupportedClient` defines the oldest Fluid client version that must be able to access documents written by the runtime.
The runtime uses this choice to select default configurations and prevent unsafe configurations, as the following sections explain.
To preserve document access, customers must choose a version that all active deployments support.
Client 3.0 accepts stable 2.x versions and 3.x minor checkpoints whose patch is zero.
Therefore, deployments that must collaborate must use Fluid Framework 2.0.0 or later.

Starting with Client 3.20, public runtime entry points require callers to make this choice explicitly.
New callers use `oldestSupportedClient`.
Existing beta callers can continue to use `minVersionForCollab` on the same parameter interfaces.
Both properties remain optional in TypeScript to preserve existing declarations and interface extensions.
The runtime enforces the requirement for exactly one compatibility property.
If callers supply neither property or both properties, the runtime throws a `UsageError` before it selects a configuration.
Internal loaders retain their historical fallback so mixed-version test infrastructure can continue to operate.

### Default Configurations

The runtime uses `oldestSupportedClient` to automatically set certain container runtime options. This is handled by the `runtimeOptionsAffectingDocSchemaConfigMap` in [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts).

**Example:** If `oldestSupportedClient` is set to `"2.0.0"`, then features such as grouped batching are safely enabled, since the oldest client that must retain document access understands the associated data format changes. On the other hand, features such as `createBlobPayloadPending` remain disabled, as clients need to be running runtime version 2.40.0 or later to understand the associated data format changes.

```typescript
// Simplified view of the config map (see containerCompatibility.ts for full details)
const runtimeOptionsAffectingDocSchemaConfigMap: ConfigMap<RuntimeOptionsAffectingDocSchema> = {
	enableGroupedBatching: {
		"2.0.0": true,
	},
	createBlobPayloadPending: {
		"2.0.0": undefined,
		// Could be enabled by default in a future version
	},
	// ... other options
};
```

### Unsafe Configuration Prevention

If a client tries to enable a runtime option that requires a version higher than the document's `oldestSupportedClient`, the runtime will fail to instantiate and throw a `UsageError`. This is handled by the `runtimeOptionsAffectingDocSchemaConfigValidationMap` in [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts).

**Example:** A container author sets `oldestSupportedClient` to `"2.0.0"` and `createBlobPayloadPending` to `true`. The runtime fails immediately stating that `oldestSupportedClient` must be updated to at least `"2.40.0"`, when support for the associated data format was introduced.

```typescript
// Simplified view of the validation map (see containerCompatibility.ts for full details)
const runtimeOptionsAffectingDocSchemaConfigValidationMap: ConfigValidationMap<RuntimeOptionsAffectingDocSchema> =
	{
		enableGroupedBatching: configValueToOldestSupportedClient([
			[false, "2.0.0"],
			[true, "2.0.0"],
		]),
		createBlobPayloadPending: configValueToOldestSupportedClient([
			[undefined, "2.0.0"],
			[true, "2.40.0"],
		]),
		// ... other options
	};
```

## Safely Staging Cross-Client Compatibility Breaking Changes

The following steps describe how to safely stage changes that break cross-client compatibility.

> **Note:** Cross-client breaking changes should aim to land in a
> **Compatibility Checkpoint Release** to maximize the compatibility window
> for clients in prior ranges.

### 1. Evaluate if a change breaks the cross-client compatibility policy

Determine whether a change breaks compatibility promises. Specifically, assess whether the data format has changed and whether older clients (within the defined compatibility window) have the necessary code to interpret the new format. The e2e test infrastructure (see [Testing](#testing) below) will surface many of these breaks automatically; run it as part of your evaluation. If any clients within the collaboration window cannot interpret the new data format, proceed with the following steps.

### 2. Add a container runtime option to enable/disable the change

Add a mechanism to enable/disable your change:

1. **Add a container runtime option** to `ContainerRuntimeOptionsInternal` in [containerRuntime.ts](./packages/runtime/container-runtime/src/containerRuntime.ts). The option should control whether your change is enabled or disabled. For example, there exists a runtime option for `createBlobPayloadPending` which determines whether to use the new or legacy behavior. New properties added to `ContainerRuntimeOptionsInternal` are automatically included in `RuntimeOptionsAffectingDocSchema` (defined in [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts)) via an `Omit` pattern — this will cause a build failure until the configuration maps are updated in Step 3. The document schema is the enforcement mechanism for cross-client compatibility, so any breaking change must go through it. Do **not** add your option to the `Omit` list.

2. **Add a property** corresponding to the container runtime option to `IDocumentSchemaFeatures` in [documentSchema.ts](./packages/runtime/container-runtime/src/summary/documentSchema.ts).

3. **Update `documentSchemaSupportedConfigs`** to include the property added in the previous bullet. It should be instantiated as one of the `IProperty` classes (e.g., `TrueOrUndefined`). Although unlikely, you may need to define a new class.

4. **Update the `desiredSchema.runtime` definition** to include your new property. Follow existing patterns in [documentSchema.ts](./packages/runtime/container-runtime/src/summary/documentSchema.ts) for reference.

5. **Ensure the container runtime option is passed** into the `DocumentsSchemaController` constructor when instantiating a new container runtime. Follow the existing patterns in [containerRuntime.ts](./packages/runtime/container-runtime/src/containerRuntime.ts) for reference.

### 3. Edit the "Configuration Maps" for this change

In [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts), there are two configuration maps that must include an entry for each new runtime option. If an entry is missing, the build will fail to compile. This requirement ensures that all new runtime options are evaluated for their cross-client compatibility impact.

> **Note:** The document schema is the enforcement mechanism for cross-client compatibility, so any
> breaking change must go through it. If you are following the steps in this section, your option must
> be configured in both maps below.

**First map: `runtimeOptionsAffectingDocSchemaConfigMap`** — Handles the [Default Configurations](#default-configurations) described above. Configure the entry corresponding to your runtime option as per the comments in the code. Each entry maps `OldestSupportedClientVersion` values to the appropriate default value for that option.

**Second map: `runtimeOptionsAffectingDocSchemaConfigValidationMap`** — Handles [Unsafe Configuration Prevention](#unsafe-configuration-prevention) described above. Configure the entry corresponding to your runtime option as per the comments in the code. Each entry maps config values to the minimum `oldestSupportedClient` required to use that value.

> The exact implementation of these configuration maps may change in the future. Refer to the code comments for the latest guidance as they should be the most up-to-date source of truth.

### 4. File a tracking item to remove the container runtime option

Because the compatibility window is time-bounded (currently 18 months), feature gates
will eventually age out of the window and can be removed. However, some features
(e.g., `enableRuntimeIdCompressor`) may never be enabled by default — in those cases,
the enable/disable mechanism is kept indefinitely. Other features
(e.g., `enableGroupedBatching`) are intended to eventually be a non-optional part of
Fluid. If your change is the latter, file an internal tracking item to eventually
remove the container runtime option entirely. See
[Cleaning Up Old Feature Gates](#cleaning-up-old-feature-gates) for when and how
removal becomes possible.

## Cleaning Up Old Feature Gates

Once a feature gate's minimum version threshold falls entirely outside the
compatibility window (i.e., all supported checkpoints are newer than the version
at which the feature was introduced), the gate can be removed and the feature can
become an unconditional part of Fluid.

The list of currently supported checkpoints is maintained on the
[Compatibility Checkpoints](./CompatibilityCheckpoints.md) page. Use that page to
determine the oldest supported checkpoint when evaluating whether a gate can be
removed.

### When can a feature gate be removed?

A feature gate can be removed when **all** of the following are true:

1. The feature's version threshold in `runtimeOptionsAffectingDocSchemaConfigMap`
   is older than or equal to the oldest supported compatibility checkpoint (see the
   [Compatibility Checkpoints](./CompatibilityCheckpoints.md) page).
2. No supported checkpoint release needs the ability to disable the feature.
3. The corresponding tracking item (filed in
   [Step 4](#4-file-a-tracking-item-to-remove-the-container-runtime-option)) has
   been approved for cleanup.

**Example:** Suppose `enableFoo` was introduced in version `2.95.0` and there are checkpoints
CC#4 (`"2.100.0"`), CC#5 (`"2.130.0"`), CC#6 (`"2.160.0"`), CC#7 (`"2.190.0"`), and CC#8 (`"2.220.0"`).

- **At CC#6** the compat window is CC#3 through CC#6, so CC#3 clients are still
  supported and the gate must remain. Some CC#3 clients (e.g., `2.90.0`) cannot understand the data format with `enableFoo` enabled, so the feature must remain gated.
- **At CC#7** the window shifts to CC#4 through CC#7. The oldest supported
  version (`2.100.0`) is above the `2.95.0` threshold, so every client in the
  window understands the feature. The gate can be removed once
  `oldestSupportedClientVersionFloor` is `>= 2.95.0`. This becomes possible at the CC#7 designation.

### How to remove a feature gate

1. Remove the container runtime option from `ContainerRuntimeOptionsInternal`.
2. Remove the corresponding entries from `runtimeOptionsAffectingDocSchemaConfigMap`
   and `runtimeOptionsAffectingDocSchemaConfigValidationMap` in
   [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts).
3. Hard-code the previously gated behavior as the unconditional default.
4. Update or remove any e2e tests that were specifically testing the
   enable/disable toggle for this feature.
5. Close the corresponding tracking item.

> **Note:** Features that are intentionally opt-in (e.g., `enableRuntimeIdCompressor`)
> should **not** be cleaned up — their gates are permanent.

## Designating a New Compatibility Checkpoint

Designation is the act of officially marking a Fluid Framework release as a new compatibility checkpoint. It does **not** by itself change runtime enforcement; the related runtime adjustments are described in [Tightening Runtime Enforcement](#tightening-runtime-enforcement) below.

A new checkpoint should be designated no less than 6 months after the previous one. It should also land on a new major or beta boundary (e.g., `3.0.0`, `2.100.0`), so the prior checkpoint's range can extend cleanly to the new boundary.

**To designate a new checkpoint:**

1. Add the new checkpoint to `checkpoints` in [`packages/test/test-version-utils/src/checkpoints.ts`](./packages/test/test-version-utils/src/checkpoints.ts), and remove the corresponding future (TBD) estimate from the `futureCheckpoints` array in the same file.
2. Run `pnpm exec fluid-build --task build:esm /test-version-utils$`.
3. Run `pnpm -r --filter @fluid-private/test-version-utils run update-compat-versions` (from any directory in the client workspace) to refresh the per-version compat workspaces, update the installed versions used by e2e tests, and regenerate the table in [`CompatibilityCheckpoints.md`](./CompatibilityCheckpoints.md). Do **not** edit that table by hand.
4. Modify past release notes to note the new boundary if a changeset was not created prior to that version's release.

## Tightening Runtime Enforcement

Once a checkpoint has aged out of the supported window, the runtime's compatibility thresholds can be advanced to drop support for it. There is no rule that we tighten enforcement in with each new checkpoint, and there is no rule against supporting compatibility for longer than 18 months. The cleanest cadence is to advance only when there is a concrete reason (e.g., a compat behavior we actually want to retire). See [Cleaning Up Old Feature Gates](#cleaning-up-old-feature-gates) for more details on retiring compat behaviors.

To tighten runtime enforcement:

1. **Advance `oldestSupportedClientVersionFloor`:** Update the deployed-client floor in
   [compatibilityBase.ts](./packages/runtime/runtime-utils/src/compatibilityBase.ts)
   to match the oldest checkpoint still in the supported window.
   `oldestSupportedClientVersionFloor` is the absolute minimum value a customer can
   pass as `oldestSupportedClient` — values below it cause a `UsageError` at
   runtime. Include a changeset noting the raised minimum supported version,
   since this is a customer-visible breaking change. If
   `oldestSupportedClientVersionFloor` advances across a major version boundary
   (e.g., `2.x` → `3.x`), also narrow the `OldestSupportedClientVersion` type in
   [compatibilityDefinitions.ts](./packages/runtime/runtime-definitions/src/compatibilityDefinitions.ts)
   to drop the now-unsupported major from its definition.
2. **Keep omission aligned with the floor:** While customer-facing APIs still permit
   `oldestSupportedClient` to be omitted, update `defaultMinVersionForCollab` to the same
   value as `oldestSupportedClientVersionFloor`. Omitted and explicit floor values must use the
   same configuration and unsafe-option validation. Remove this fallback once those APIs
   require the setting.

## Testing

Fluid's end-to-end test suite automatically generates cross-client compatibility
variations using `describeCompat()` with `"FullCompat"`. The variations test
cross-client compatibility scenarios by using one version of the Fluid runtime for
creating containers and a different version for loading containers. Prior checkpoints
below `oldestSupportedClientVersionFloor` are excluded because they are outside the supported
deployed-client range.

**Example:** With current build `3.0.0` (N) and in-window prior Compatibility
Checkpoints `2.80.0` (CC#4), `2.40.0` (CC#3), and `2.0.9` (CC#2), a SharedCell
test generates these cross-client variations:

```
compat cross-client - create with 3.0.0 (N) + load with 2.80.0 (CC#4)
  ✔ Example test
compat cross-client - create with 3.0.0 (N) + load with 2.40.0 (CC#3)
  ✔ Example test
compat cross-client - create with 3.0.0 (N) + load with 2.0.9 (CC#2)
  ✔ Example test
compat cross-client - create with 2.80.0 (CC#4) + load with 3.0.0 (N)
  ✔ Example test
compat cross-client - create with 2.40.0 (CC#3) + load with 3.0.0 (N)
  ✔ Example test
compat cross-client - create with 2.0.9 (CC#2) + load with 3.0.0 (N)
  ✔ Example test
```

To ensure your change is tested properly, write tests with multiple clients. If necessary, you can pass the value through the internal `minVersionForCollab` field and container runtime options on `ITestContainerConfig` (defined in [testObjectProvider.ts](./packages/test/test-utils/src/testObjectProvider.ts)).

The `test-version-utils` package provides infrastructure for testing compatibility across different version combinations in CI/CD.

## References

### Core Implementation

- [containerCompatibility.ts](./packages/runtime/container-runtime/src/containerCompatibility.ts) — `RuntimeOptionsAffectingDocSchema` type, configuration maps (`runtimeOptionsAffectingDocSchemaConfigMap`, `runtimeOptionsAffectingDocSchemaConfigValidationMap`), and validation logic
- [containerRuntime.ts](./packages/runtime/container-runtime/src/containerRuntime.ts) — `oldestSupportedClient` parameter and runtime initialization
- [documentSchema.ts](./packages/runtime/container-runtime/src/summary/documentSchema.ts) — `IDocumentSchemaFeatures` interface, `documentSchemaSupportedConfigs`, and `DocumentsSchemaController`
- [compatibilityBase.ts](./packages/runtime/runtime-utils/src/compatibilityBase.ts) — `ConfigMap`, `ConfigValidationMap`, and `getConfigsForOldestSupportedClient` utilities

### Testing

- [describeCompat.ts](./packages/test/test-version-utils/src/describeCompat.ts) — `describeCompat` function and `FullCompat` test generation
- [testObjectProvider.ts](./packages/test/test-utils/src/testObjectProvider.ts) — `ITestContainerConfig` interface for e2e test configuration
