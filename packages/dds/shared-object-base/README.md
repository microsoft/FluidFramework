# @fluidframework/shared-object-base

Interfaces and common base implementation for a shared objects for Fluid Framework Runtime

<!-- markdown-magic:begin {"transform":"library-readme-header","headingLevel":2} -->
<!-- prettier-ignore-start -->
<!-- NOTE: This section is automatically generated using @fluid-tools/markdown-magic. Do not update these generated contents directly. -->

## Using Fluid Framework libraries

For a dependency on a Fluid Framework library's public APIs, we recommend a `^` (caret) version range.
For example, use `^1.3.4`.

For a dependency on an unstable API, such as a `beta` API, we recommend a more restrictive version range.
For example, use a `~` version range.

## Installation

Run this command to install the package:

```bash
npm i @fluidframework/shared-object-base
```

## Importing from this package

This package uses [package.json exports](https://nodejs.org/api/packages.html#exports) to separate APIs by support level.
For information about the support guarantees, read [API Support Levels](https://fluidframework.com/docs/build/releases-and-apitags/#api-support-levels).

Import the `public` APIs from `@fluidframework/shared-object-base`.

Import the `legacy` APIs from `@fluidframework/shared-object-base/legacy`.

## API Documentation

Read the **@fluidframework/shared-object-base** API documentation at <https://fluidframework.com/docs/apis/shared-object-base>.

<!-- prettier-ignore-end -->
<!-- markdown-magic:end -->

## Internal channel configuration protocol

The internal `ChannelConfigurationController` maintains one configuration for each participating distributed data structure (DDS) channel.
It is a reusable protocol helper, not a production DDS integration.
The separate SharedKernel integration supplies initialization, routing, persistence, and the typed configuration facet.
The datastore load-compatibility layer validates the persisted envelope before factory loading; the DDS defines and validates the values.

### Proposals and compare-and-swap

`set(next)` proposes a full replacement, not a patch, matching PactMap's action vocabulary.
It captures the current configuration revision and submits a version 1 configuration operation.
The operation is `{ version: 1, isChannelConfigurationOp: true, type: "set", expectedRevision, values }`.
The parser requires this exact shape and rejects missing or unsupported operation kinds.
Earlier untyped prototype operations are not supported.
An attached channel applies the proposal only when it sequences and its expected revision is still current.
The first proposal based on a revision wins; subsequent proposals based on that revision return `conflict` without interpreting their obsolete values or retrying them.
An applied replacement increments the revision even when its values are unchanged.
Detached channels apply proposals synchronously without submitting an operation.

The `current` snapshot changes before synchronous `changed` listeners run and before the next ordinary DDS operation is delivered.
An `applied` result means the proposal won its compare-and-swap (CAS) check.
It does not mean every client has acknowledged the proposal.
Ordinary DDS operations retain their existing formats and processing behavior.
Local requests awaiting sequencing are not distributed pending pacts.

### Validation and persistent data

The generic layer validates its envelope, protocol version, and revision.
The DDS supplies two pure, deterministic hooks:

- `validateConfiguration(values)` checks that this implementation supports the values, including their schema version and unknown properties.
  Initialization calls this hook for defaults, explicit creation values, or loaded configuration without applying transition rules.
- `validateTransition(previous, next)` checks that a live replacement preserves the DDS's invariants and data.
  The controller calls it after support validation, before submission and before applying a winning proposal.

A supported configuration can be safe to load even when a live transition to it is unsafe.
Local validation failures reject the proposal before submission.
Receive-side failures are fatal and reject outstanding local requests.
Never replace unsupported persisted values with defaults.

The persisted envelope remains `{ version: 1, revision, values }`, matching the channel load-compatibility contract.
The envelope version does not version the DDS-defined values.
Values must round-trip through JSON and cannot contain functions or Fluid handles.
When persisted configuration is absent, the integrating DDS uses stable defaults; it must not replace loaded state with client-local construction preferences.

### Additive PactMap extension

The extension described here is a design, not an implemented acknowledgment feature.
[PactMap](../pact-map/src/pactMap.ts) supplies the reference model: one selected pending proposal, separate accepted values, and completion after required signoffs or sequenced departures.
This controller has one configuration slot rather than one slot per map key; it does not embed PactMap.

#### Operation and state family

Keep the existing typed `set` action and committed `{ version: 1, revision, values }` state.
A future action can be `{ version: 1, isChannelConfigurationOp: true, type: "accept" }`.
It refers to the sole selected pending proposal, with no opaque or revision-based acknowledgment identifier.
Its sender must come from the sequenced message envelope, not a payload field.
Future readers would dispatch and strictly validate each action kind before interpreting its fields.
Today's reader rejects `accept` and unsupported top-level `pending` state.

The committed state remains in `IChannelAttributes.configuration`, the location defined by the channel load-compatibility change.
A future snapshot could extend that same envelope as follows (the pending field names are illustrative):

```typescript
{
	version: 1,
	revision: 7,
	values: { retainHistory: false },
	pending: {
		values: { retainHistory: true },
		expectedSignoffs: ["client-a", "client-b"],
	},
}
```

The proposed values do not overwrite committed values while the pact is pending.
Save and restore both parts together; a summary must not discard pending values or outstanding signoffs.
When the final signoff is satisfied, atomically replace committed values, increment the revision to 8, and remove `pending` before notifying listeners.
Today's implementation writes no pending field.
The generic load-compatibility parser allows additional envelope fields, but a DDS must still interpret and preserve them.

#### Selection and completion

Selection checks the proposal's original `expectedRevision` against the committed revision.
Today every selected winner commits immediately through the controller's existing commit helper.
The future acknowledgment path would retain a selected winner in the pending slot and use that same commit transition once signoffs are satisfied.
No new proposal can replace it while pending, even if it matches the committed revision.
Competing proposals conflict; there is no queue or cancel-and-replace feature.

For an acknowledged proposal, snapshot the required quorum members when it sequences.
Remove a member's signoff only on its sequenced accept or sequenced departure, not a local disconnect event.
Later joins do not enlarge this fixed set, but joining clients must restore and replay pending state before participating.
An unloaded required participant is not an implicit acknowledgment; channel loading and transition readiness must be defined before this path is enabled.
Readiness actions must not be hidden inside the pure validation hooks.

For example, proposal P wins at revision 7 with required members A and B.
Committed revision 7 remains visible while P is pending; a competing proposal conflicts.
A accepts and B leaves through sequenced membership processing.
P then commits at revision 8 and clears the pending slot.
The `current` getter, `changed` notification, and `applied` outcome keep their committed meanings.
A future pending notification or selection outcome must be separate; selection is not application.
Detached changes remain immediate because there are no remote signoffs.

The stronger completion rule must be selected by shared, persisted protocol state, not a client-local preference.
Future activation must define its ordered boundary and how proposals submitted before that boundary are drained or rejected, without retagging their original intent.
Adding a handler and pending branch to one protocol is the intended extension, not replacing the CAS engine with a second implementation.
Keeping the number `version: 1` alone does not establish that the extension is safe.

#### Reconnect, resubmission, and stash constraints

Today's `reSubmit` and `applyStashedOp` parse and submit the original proposal unchanged.
They do not apply it optimistically, rebase its expected revision, or run value/transition validation against a newer configuration.
Only sequenced processing can select and commit it; stale intent still conflicts.
The controller tests cover stale proposal resubmission and stashed proposal reconstruction.

Implicit-slot accepts require different lifecycle handling from proposals.
Consider an accept for P submitted by A but not sequenced before A disconnects.
A's sequenced departure can complete P; Q can then become pending and include A's new connection A2.
Replaying the old accept as A2 could incorrectly sign off on Q, so discard old accepts on resubmission or stash restoration.
After catch-up, a new connection can generate an accept only for the current pending slot, if that connection is required and has met its readiness obligations.
Ensure at most one accept per connection per selected pact; do not generate duplicates through both replay and readiness handling.
Within a connection, sender ordering and the no-replacement rule must prevent an accept from overtaking completion and acknowledging a later pact.
Old-connection operations, duplicate delivery, and leave/reconnect ordering need integration tests before this extension is enabled.

The runtime's [pending state manager](../../runtime/container-runtime/src/pendingStateManager.ts) restores stashed operations at their reference sequence numbers and replays pending batches in order.
The loader's [connection state handler](../../loader/container-loader/src/connectionStateHandler.ts) coordinates reconnect with outstanding old-connection operations.
These mechanisms do not themselves decide which pending configuration an accept acknowledges.
PactMap's `applyStashedOp` is unimplemented, so it provides no proof for that case.
The separate SharedKernel prototype has tests for disconnected proposal replay and stash capture, but no acknowledgment path; adapting that prototype remains deferred.

#### Reader exclusion and activation boundary

The channel load-compatibility change validates the generic envelope before factory loading, but does not enforce preservation or register a connected-reader capability gate.
The current SharedKernel prototype even tests activation without a document capability.

The existing runtime has mechanisms on which the future gate can build:

- [containerCompatibility.ts](../../runtime/container-runtime/src/containerCompatibility.ts) maps container runtime options to defaults and minimum `oldestSupportedClient` requirements.
  A new feature must appear in both compatibility maps.
- [DocumentsSchemaController](../../runtime/container-runtime/src/summary/documentSchema.ts) rejects unknown runtime capabilities both when loading schema and when processing a winning schema-change op.
  Its `documentSchema.spec.ts` helper `testWrongConfig`, including the unknown-runtime-property case, checks both paths.
- [ContainerRuntime](../../runtime/container-runtime/src/containerRuntime.ts) processes schema-change messages in runtime order, before later channel messages.
  Submission can propose a schema change, but proposal alone does not activate a feature; the adopter must wait for the feature to be available in the session schema.
  `minVersionForCollab` information alone can produce only a warning; the registered runtime capability is the enforcement mechanism.

No configuration/barrier capability is wired into those mechanisms by this helper or the load-compatibility change.
Production adoption must ship the reader support, register the document-schema feature and runtime option, set its compatibility floors, and wait for accepted activation before emitting stronger operations or pending summaries.
Readers that do not understand that capability must fail before interpreting or summarizing the new state.
A floor, instance marker, or tolerance for unknown snapshot fields alone is insufficient.

Schema processing is not an all-client acknowledgment barrier.
An incompatible connected client fails when it processes the schema change, not simultaneously when another client sees it.
Already submitted operations and lazy channel backlogs can still arrive.
Future integration must show the precise activation order and handling of pre-activation proposals/ordinary ops, plus loaded and unloaded readers, using cross-version tests.
That gate and integration proof are not implemented here.
See [cross-client compatibility guidance](../../../CrossClientCompatibilityDevGuide.md) for the staging requirements.

This helper does not implement acknowledgments, pending pacts, data migrations, or automatic capability upgrades.
SharedTree retention-policy adoption, deferred submission of construction-time preferences, and compaction policy authority remain separate DDS-level work.

<!-- markdown-magic:begin {"transform":"readme-footer","headingLevel":2} -->
<!-- prettier-ignore-start -->
<!-- NOTE: This section is automatically generated using @fluid-tools/markdown-magic. Do not update these generated contents directly. -->

## Minimum Client Requirements

Fluid Framework client libraries support the platforms in this document.
These requirements are intentionally restrictive.
Within a major version series, we can relax these requirements, but we cannot make them stricter.
For a Long Term Support (LTS) version, we might need to support these platforms for several years.

Other configurations can work, but Fluid Framework does not support them.
If an unsupported configuration stops working, we do not classify this as a bug.
To request support for a configuration that is not listed, file an issue.
The product team will evaluate your request.
In the issue, specify the current status of the configuration:

- The configuration works but needs official support.
- The configuration does not work and requires changes.

### Supported Runtimes

- Fluid Framework supports Node.js versions 22 and 24 while they receive [upstream support](https://nodejs.org/en/about/previous-releases).
  - Fluid Framework will stop support for version 22 [when upstream support ends on 2027-04-30](https://github.com/nodejs/release#release-schedule).
  - Fluid Framework does not support Node.js with the `--no-experimental-fetch` flag.
- Fluid Framework supports modern browsers that support the ES2022 standard library.

### Supported Tools

- [TypeScript 6.0](https://typescriptdocs.com/release-notes/TypeScript%206.0):
  - Fluid Framework supports all [`strict`](https://www.typescriptlang.org/tsconfig) options.
  - Set the build targets (`lib`, `target`) to `ES2022` or later.
  - Enable [`strictNullChecks`](https://www.typescriptlang.org/tsconfig).
  - Fluid Framework does not support [configuration options deprecated in TypeScript 6.0](https://typescriptdocs.com/release-notes/TypeScript%206.0#breaking-changes-and-deprecations-in-typescript-6-0).
  - Fluid Framework does not fully support `exactOptionalPropertyTypes`.
    If you enable this option, do not use `in`, `Reflect.has`, `Object.hasOwn`, or `Object.prototype.hasOwnProperty` to narrow members of Fluid Framework types.
    These methods can incorrectly exclude `undefined` from the possible values.
- [webpack](https://webpack.js.org/) 5
  - We do not require a specific bundler.
    Other bundlers that handle ES Modules can work, but we actively test only webpack.

### Module Resolution

In TypeScript `compilerOptions`, use [`Node16`, `Node20`, `NodeNext`, or `Bundler`](https://www.typescriptlang.org/tsconfig#moduleResolution) module resolution.
These settings follow the [Node.js v12+ ESM Resolution and Loading algorithm](https://nodejs.github.io/nodejs.dev/en/api/v20/esm/#resolution-and-loading-algorithm).

Do not use `Node10` module resolution.

### Module Formats

- ES Modules:
  Use ES Modules to consume Fluid Framework client packages, including in Node.js.
- CommonJS:
  Fluid Framework does not officially support CommonJS in version 3.0 or later.

## Contribution Guidelines

You can [contribute](https://github.com/microsoft/FluidFramework/blob/main/CONTRIBUTING.md) to Fluid Framework in these ways:

- Answer questions in [GitHub Discussions](https://github.com/microsoft/FluidFramework/discussions).
- [Submit bug reports](https://github.com/microsoft/FluidFramework/issues) and help verify fixes.
- Review [source code changes](https://github.com/microsoft/FluidFramework/pulls).
- [Contribute bug fixes](https://github.com/microsoft/FluidFramework/blob/main/CONTRIBUTING.md).

For detailed instructions, read the [repo documentation](https://github.com/microsoft/FluidFramework/blob/main/docs/content/Home.md).

This project follows the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information, read the [Code of Conduct frequently asked questions](https://opensource.microsoft.com/codeofconduct/faq/).
For questions or comments, contact <opencode@microsoft.com>.

This project may contain Microsoft trademarks or logos for Microsoft projects, products, or services.
Use of these trademarks or logos must follow Microsoft’s [Trademark & Brand Guidelines](https://www.microsoft.com/trademarks).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.

## Help

Read the [Fluid Framework documentation](https://fluidframework.com/docs/) for information about Fluid Framework concepts and APIs.

To request information that the documentation does not contain, [create an issue](https://github.com/microsoft/FluidFramework/blob/main/docs/content/Contributing/Submitting-Bugs-and-Feature-Requests.md).

## Trademark

This project may contain Microsoft trademarks or logos for Microsoft projects, products, or services.

Use of these trademarks or logos must follow Microsoft's [Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).

Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.

<!-- prettier-ignore-end -->
<!-- markdown-magic:end -->
