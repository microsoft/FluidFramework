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
It is a protocol helper; production DDS adoption and policy remain separate.
The separate SharedKernel and datastore load-compatibility changes are not included here.
Adopters must initialize the state, route configuration operations, forward lifecycle callbacks, expose the typed facet, persist the envelope, and validate it before factory loading.

### Proposals and compare-and-swap

`set(next)` proposes a full replacement, not a patch, using PactMap's action vocabulary.
It returns `void`: normal return does not mean acceptance; observe `current` and `events.changed` instead.
Validation, lifecycle preconditions, and submission failures throw synchronously.
It captures the current revision in `{ version: 1, isChannelConfigurationOp: true, type: "set", expectedRevision, values }`.
The parser requires this exact shape; missing/unsupported kinds and earlier untyped prototypes are rejected.
For attached channels, the first sequenced proposal matching the current revision wins the compare-and-swap (CAS) check.
Stale proposals produce a `conflict` outcome without interpreting obsolete values or retrying.
Every applied replacement increments the revision, including identical values; detached channels apply synchronously without an operation.

`current`, `changed`, and `applied` describe committed state, not all-client acknowledgment.
The state updates before synchronous `changed` listeners and the next ordinary DDS operation.
Ordinary DDS operations retain their existing formats and processing behavior.

Subscribe through `configuration.events.on("changed", listener)`.
`process` returns `void` and raises `processed(outcome)` for applied and conflicting sequenced proposals, after any `changed` notification and before returning.
It carries the state and sequencing context for observers such as telemetry; detached changes raise only `changed`, and fatal processing raises no outcome.
Processing guards are reset before `processed`; its listener exceptions propagate without closing the controller.
Subscribers own cleanup: on `disposed(reason)`, unsubscribe all their listeners, including the disposal listener.
Disposal closes the controller before notifying subscribers; it does not itself interrupt an in-progress emission, but prevents the operation from reporting success or processing further messages.
Disposal listeners must not throw: exceptions propagate and can mask the initiating failure or prevent later cleanup.

### Validation and persistent data

The generic layer validates its envelope, protocol version, and revision.
The DDS supplies two pure, deterministic hooks:

- `assertValidConfiguration(values)` checks supported values, including any schema version and unknown properties.
  Initialization validates defaults, creation values, or loaded configuration without applying transition rules.
- `assertValidTransition(previous, next)` checks that a live replacement preserves DDS invariants and data, after support validation, before submission and before applying a winning proposal.

A configuration can be safe to load but unsafe as a live transition.
Local validation failures throw before submission; receive-side failures are fatal and propagate after closing the controller.

The persisted envelope is `{ version: 1, revision, values }`; its version does not version DDS-defined values.
Values must round-trip through JSON without functions or Fluid handles.
Use stable defaults only when persisted configuration is absent, never to replace unsupported values or override loaded state with client-local preferences.

DDS authors own schema evolution and supported-version decoding, including any migration or normalization; the controller is not a migration engine.
Follow the [data-at-rest compatibility requirements](../../../FluidCompatibilityConsiderations.md#data-at-rest-compatibility): future implementations must read historical persisted configurations and trailing operations, even in dormant documents, without requiring users to open them through intermediate client releases.
Removing or changing properties must preserve the interpretation of old persisted schemas.

### Additive PactMap extension

This unimplemented design follows [PactMap](../pact-map/src/pactMap.ts), with one configuration slot rather than one per key.
Submitted proposals awaiting sequencing are not distributed pending pacts.

#### Operation and state family

Extend the existing protocol with `{ version: 1, isChannelConfigurationOp: true, type: "accept" }`, implicitly identifying the sole selected pending proposal without a separate identifier.
Take sender identity from the sequenced envelope, not the payload, and strictly validate each action kind.
Today's reader supports only `set` and rejects `accept` or top-level `pending` state.

Keep committed values separate from the pending candidate and outstanding signoffs in `IChannelAttributes.configuration`.
The future pending field names below are illustrative:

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

Save and restore both parts without overwriting committed values or discarding pending state.
On completion, atomically replace committed values, increment the revision, and clear `pending` before notification.
Generic envelope validation does not ensure the DDS interprets and preserves additional fields.

#### Selection and completion

Selection checks the original `expectedRevision` against the committed revision.
Today winners commit immediately; the extension would hold one pending winner until signoffs complete, then use the same commit transition.
While pending, other proposals conflict rather than replace the winner; there is no queue or cancel-and-replace feature.

Fix required quorum members when the proposal sequences; satisfy signoffs only through sequenced accepts or departures, never local disconnects.
Later joins do not enlarge this set and must restore/replay pending state before participating.
Unloaded participants are not implicit acknowledgments; define channel loading and readiness outside the pure validation hooks before enabling this path.

Keep pending notifications/selection outcomes separate from committed `current`, `changed`, and `applied`; detached changes remain immediate.
Select the stronger completion rule through shared persisted state, not a client-local preference.
This adds an action and pending branch to one protocol, not a second CAS implementation; retaining `version: 1` alone does not establish compatibility.

#### Reconnect, resubmission, and stash constraints

`reSubmit` and `applyStashedOp` submit original proposals unchanged: no optimistic application, revision rebasing, or value/transition validation against newer state.
Sequenced processing still decides their outcome; stale intent conflicts.

Accept replay is different: A's departure could complete P before A reconnects as A2, which is required for a later pact Q.
Replaying A's unsequenced accept for P as A2 could incorrectly acknowledge Q.
Discard old accepts on resubmission/stash restoration; after catch-up, regenerate only for the current slot when the new connection is required and ready.
Allow at most one accept per connection per pact across replay/readiness paths.
Within a connection, sender ordering and no replacement must also prevent an accept from acknowledging a later pact.
Integration tests must cover old-connection operations, duplicates, and leave/reconnect ordering.

Ordered replay in the [pending state manager](../../runtime/container-runtime/src/pendingStateManager.ts) and reconnect coordination in the [connection state handler](../../loader/container-loader/src/connectionStateHandler.ts) do not establish which pact an accept acknowledges.
PactMap's unimplemented `applyStashedOp` supplies no stash proof.

#### Reader exclusion and activation boundary

Neither this helper nor envelope load validation implements the capability gate.
Production adoption must ship readers, register the runtime option/document-schema feature in both [compatibility maps](../../runtime/container-runtime/src/containerCompatibility.ts), set compatibility floors, and wait for accepted session-schema activation before writing stronger operations or pending summaries.
[DocumentsSchemaController](../../runtime/container-runtime/src/summary/documentSchema.ts) rejects unknown runtime capabilities on load and winning schema-change ops, covering connected clients too.
Readers must fail before interpreting/summarizing unsupported state; floors, instance markers, or unknown-field tolerance are insufficient.
`minVersionForCollab` alone can only warn, and proposing a schema change does not activate it.

[ContainerRuntime](../../runtime/container-runtime/src/containerRuntime.ts) processes schema changes before later channel messages, but this is not a simultaneous all-client barrier.
Pre-activation proposals must be drained or rejected without retagging their intent; already submitted ordinary operations and lazy channel backlogs also need handling.
Cross-version integration tests must prove activation ordering and behavior for loaded/unloaded readers; that proof remains future work.
See [cross-client compatibility guidance](../../../CrossClientCompatibilityDevGuide.md) for the staging requirements.

## Implementation base classes

`SharedObject` and `SharedObjectCore` are internal implementation base classes.
These classes are not part of the supported APIs at the root or `/legacy` entry points.
External subclassing of these classes is no longer supported.
The `/internal` entry point remains available for DDS implementations in this repository.
It is not a supported migration path for applications.

Use `ISharedObject` from `@fluidframework/shared-object-base/legacy` when you need the shared object contract.
Use the interface and creation API of the specific DDS when possible.
There is no supported replacement base class for custom DDS subclasses.
Custom DDS implementations must implement the channel contracts without these base classes or remain on an earlier release.

See [issue #26284](https://github.com/microsoft/FluidFramework/issues/26284) for details.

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
