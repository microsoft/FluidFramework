# Persisted DDS configuration

**Status:** Kernel-focused persisted-configuration infrastructure.
The configuration protocol is opt-in through `SharedObjectFromKernel`;
no production distributed data structure (DDS) adopts it in this change.
This change does not provide mixed-version protection.
The controller and format helpers follow the immediate-CAS protocol in `shared-object-base`.
Integration readiness is not production adoption: an adopting DDS must complete the runtime-option,
document-schema, compatibility-map, and `FullCompat` staging described in
[Cross-client compatibility](../../CrossClientCompatibilityDevGuide.md) before enabling writes.

## Summary and agreed requirements

Introduce an opt-in, per-channel configuration protocol, implemented by shared infrastructure rather
than by individual DDSes. Each supporting DDS instance has a configuration and a monotonically
increasing configuration revision. Configuration changes on attached channels are explicit compare-and-swap (CAS) ops.
Ordinary DDS ops keep their existing wire format, without a configuration wrapper or revision metadata.

The shared mechanism accepts a configuration change only if its expected revision is current.
It delivers ordinary ops to the DDS even if they were authored before the current configuration.
A configuration change does not inherently invalidate in-flight ops.

The following decisions were clarified for this proposal:

| Topic | Decision |
| --- | --- |
| Barrier semantics | Sequenced CAS, not consensus or a wait for all clients to acknowledge. |
| Ordinary ops authored before a configuration change | Delivered normally, without configuration revision metadata. Any invalidation policy and related events are DDS responsibilities and are outside this design. |
| Local application | Preserve each DDS's existing optimistic, acknowledgement, and resubmission behavior. Attached configuration changes wait for sequencing; unattached configuration changes apply locally. |
| Configuration values | Full replacement is allowed, including disabling or removing settings. |
| Adoption | A DDS declares stable defaults. New or existing instances start persisting configuration on their first accepted change, or at creation when explicit initial values are supplied. |
| Unloaded DDSes | Preserve lazy loading; validate and replay configuration before exposing the instance. |

"Known to all clients" means supporting clients observing the same prefix of the channel's history derive the
same configuration. It does not mean disconnected clients have current state, or that every client
must instantiate every DDS.

**CAS applies to configuration changes, not ordinary DDS ops.** As with `DocumentSchema`, a
configuration barrier orders a change without imposing a general policy for discarding data ops
authored before it.

## Existing code and implications

| Existing surface | Relevant behavior |
| --- | --- |
| `packages/runtime/container-runtime/src/summary/documentSchema.ts` | `DocumentsSchemaController` maintains persisted, desired, session, and future schemas. Explicit changes compare the proposal's `refSeq` with the current schema's `refSeq`; accepted changes notify `onSchemaChange`. |
| `packages/runtime/container-runtime/src/containerRuntime.ts` | Schema proposals normally accompany outgoing traffic. Runtime pending-state processing precedes DDS delivery. Some runtime features only adopt changed settings on a later load. |
| `packages/runtime/datastore-definitions/src/storage.ts` | `IChannelAttributes` currently contains type, snapshot format version, and optional package version. |
| `packages/runtime/datastore/src/channelContext.ts` | Both attach and ordinary summaries append `.attributes` using `JSON.stringify(channel.attributes)`. Load reads these attributes before calling the channel factory. Snapshot version mismatch currently produces telemetry, not a compatibility barrier. |
| `packages/runtime/datastore/src/remoteChannelContext.ts` | Unloaded channels buffer message collections. Load instantiates the channel, replays buffered messages, then exposes it. Changed channels invalidate their summarizer nodes. |
| `packages/runtime/datastore/src/localChannelContext.ts` | Rehydrated local channels also replay buffered messages. New local channels are constructed before their service endpoints are connected. |
| `packages/runtime/datastore/src/channelDeltaConnection.ts` | Dispatches sequenced messages, resubmission, stashed ops, and rollback through `IDeltaHandler`. Stashed metadata can substitute message contents during delivery. |
| `packages/dds/shared-object-base/src/sharedObject.ts` | `SharedObjectCore` installs delta handlers, decodes handles, and emits op events before/after DDS processing. Existing DDSes commonly implement their own optimistic/reconnect behavior. |

Related guidance: [Schema versioning](SchemaVersioning.md).

Reuse the ordered op stream, channel attributes, existing pending-state machinery, and lazy replay.
Do not instantiate `DocumentsSchemaController` per DDS: its runtime-specific feature lattice,
desired/session distinction, and one-proposal-per-session policy are not the requested semantics.

## Ownership and scope

Put a reusable `ChannelConfigurationController` in `shared-object-base`.
It owns configuration state, configuration-message parsing and validation, CAS decisions, sequenced outcome notifications, and disposal after fatal configuration failures.
`ChannelConfigurationHandler` owns initialization, control-op submission, lifecycle checks, and telemetry around that controller.
It receives raw message content from the router and does not assume that content is a valid configuration message.
`KernelMessageRouter` owns only marker-based classification and ordered delivery between the configuration handler and the ordinary DDS endpoint.
`SharedObjectFromKernel` installs this composition through an optional configuration factory and owns per-instance attribute persistence.
Kernel implementations receive the typed facet in `KernelArgs` before the kernel factory constructs or loads the kernel.
The generic `SharedObject` inheritance path does not construct configuration support.

The integration is intentionally limited to the kernel-based path instead of adding configuration registration to the broad `SharedObject` inheritance path.
`SharedObjectCore` creates a protocol-neutral routing sidecar that initially delegates to its ordinary message path.
A package-internal installer locates this sidecar through a `WeakMap` and replaces its delegate at most once, before service connection.
This lets `SharedObjectFromKernel` install optional routing without adding a protected or public API for external subclasses and without exposing `SharedObjectCore` private state.

The DDS owns the meaning and validation of its configuration, how it reacts to an accepted change,
and how it processes ordinary ops, including optimistic local state and acknowledgements. It does
not implement configuration CAS comparisons, maintain a second configuration store, or interpret
configuration-control ops in its ordinary op handler. If a particular flag should invalidate
in-flight ops, the DDS author must separately design that policy, any reconciliation of optimistic
state, and associated events. The common wrapper supplies neither ordinary-op revision metadata nor that policy.

The datastore runtime continues to own channel routing, summary scheduling, and factory loading.
It validates the generic persisted envelope before loading a configured channel.
The DDS owns support validation and preservation of the accepted values and revision.
The shared controller validates the configuration format and the local DDS definition's reader support.

Version 1 of this integration supports DDSes created with `makeSharedObjectKind`.
Supporting direct `SharedObjectCore`, `SharedObject`, or `IChannel` implementations requires a separate integration.
Such an integration must use the shared controller and preserve the same lifecycle requirements.

Non-goals are application schema management, general consensus, cross-channel transactions,
ordinary-op invalidation or its reconciliation/event APIs, automatic retries of rejected edits,
asynchronous data migrations during a configuration callback.
Production DDS adoption and enforcement of mixed-version compatibility are also outside this change.

### Kernel-based DDSes

A participating `SharedObjectOptions` supplies a configuration factory created with `makeSharedKernelConfiguration`.
`SharedObjectFromKernel` invokes the injected factory before it calls `factory.create` or `factory.loadCore`.
The resulting `KernelArgs.configuration` facet is readable during kernel construction.
Requests cannot change configuration until local initialization or loading completes.

`makeSharedKernelConfiguration` receives the definition and optional creation values and closes over them.
The per-instance configuration factory receives lifecycle arguments from `SharedObjectFromKernel`:

```typescript
const kind = makeSharedObjectKind({
    // ...
    configuration: makeSharedKernelConfiguration(definition, initialConfiguration),
});
```

The factory reads the initial snapshot and registers change handling through the facet:

```typescript
function create(args: KernelArgs<MyConfiguration>): FactoryOut<MyView> {
    const configuration = args.configuration;
    assert(configuration !== undefined);
    const kernel = new MyKernel(configuration.current.values);
    const offChanged = configuration.events.on("changed", (change) => {
        kernel.applyConfiguration(change.current.values);
    });
    const offDisposed = configuration.events.on("disposed", () => {
        offChanged();
        offDisposed();
    });
    return { kernel, view: kernel.view };
}
```

The second `makeSharedKernelConfiguration` argument applies only when the factory creates a new channel.
Load reads the instance's channel attributes, never the factory's creation settings.
The injected factory installs configuration routing even before configuration is persisted.
The datastore continues to write per-instance configuration through channel attributes.

## Persisted state

Add an optional `configuration` member to the serialized attributes blob.
For a supporting DDS, absence means the stable default configuration at revision zero, without persistent configuration.
A kernel without an injected configuration factory keeps its existing protocol and receives no configuration facet.

```json
{
  "type": "example-configured-dds",
  "snapshotFormatVersion": "1.0",
  "packageVersion": "3.0.0",
  "configuration": {
    "version": 1,
    "revision": 4,
    "values": {
      "writeFormat": 2,
      "allowReplacement": false
    }
  }
}
```

`version` versions the shared configuration protocol, not the DDS's configuration vocabulary or
its summary format. `revision` is a non-negative safe integer scoped to this channel. New
configured channels start at zero; each successful barrier increments it by one.
Replacements never reset it, including when values return to an earlier configuration.
Readers accept extra snapshot fields and treat `-0` as revision zero.
The controller rejects the reserved future `pending` field rather than silently discarding an unfinished agreement.
The controller still requires version 1, a non-negative safe-integer revision, an object value bag, and values supported by the DDS definition.
This does not relax configuration-op field or marker validation; the shared revision predicate also accepts numeric `-0` in an op.

Use a revision counter rather than copying `DocumentSchema.refSeq` literally. Several logical
messages in a grouped runtime message can share an envelope sequence number. A per-channel
counter gives every accepted barrier a distinct identity even in that case. Sequence numbers
remain available for ordering and diagnostics.

`values` is a readonly JSON property bag owned by Fluid Framework code. Nested records and arrays are allowed.
Reuse `ReadonlyJsonTypeWith<never>` from `core-interfaces` for the API value type.
DDS authors must supply values that round-trip through JSON and must not mutate them after submission.
The configuration does not participate in GC and must not contain Fluid handles.

Unlike `DocumentSchema` feature flags, `false` and `null` may be meaningful values. Each DDS
defines their meaning. Removing a key requires omitting it from the replacement bag; no implicit
patch merging, `and`, `or`, or client-local defaults are applied on load.

The protocol trusts this internal contract instead of copying, freezing, or recursively inspecting values.
Serialization uses the normal op and summary paths; failures retain their diagnostic stacks.
The definition's default configuration applies only when persisted configuration is absent.
Explicit creation values apply only to creation, never to loaded state.
Message-size limits belong to the normal runtime submission path, not the configuration protocol.
DDS authors should keep configuration small; the protocol does not impose a separate size limit,
truncate values, or fall back to defaults.

The DDS-facing `ChannelConfigurationState` in `shared-object-base` is read-only in-memory state with only `{ revision, values }`.
The facet's `current`, change notifications, and sequenced outcomes expose this state without `version`.
The persisted `ChannelConfigurationStateV1` in `datastore-definitions` has `{ version: 1, revision, values }`, as shown in the attributes above.
Only persisted and wire formats need an encoding version because other releases must read them.
The in-memory API is not an encoding and does not expose that detail.

These types distinguish the internal API from persisted attributes:

```typescript
import type { ReadonlyJsonTypeWith } from "@fluidframework/core-interfaces/internal/exposedUtilityTypes";
import type {
    ChannelConfigurationStateV1,
    IChannelAttributes,
} from "@fluidframework/datastore-definitions/internal";

export type ChannelConfiguration = Readonly<
    Record<string, ReadonlyJsonTypeWith<never>>
>;

export interface ChannelConfigurationState<
    TConfig extends ChannelConfiguration = ChannelConfiguration,
> {
    readonly revision: number;
    readonly values: TConfig;
}

export interface ConfiguredChannelAttributes extends IChannelAttributes {
    readonly configuration: ChannelConfigurationStateV1;
}
```

Keep the wire-format declaration independently versioned in a dedicated persisted-format module;
the API types here must not make future API refactors silently change the wire format. An internal derived
attributes type avoids requiring every legacy `IChannelAttributes` implementation to change.
A persistently configured instance's `attributes.configuration` getter returns `{ version: 1, ...controller.current }`.
The other attributes are preserved.
Updating one instance must never mutate `factory.attributes` or another instance's attributes.
`SharedObjectFromKernel` shallow-copies attributes only for configuration-capable instances.
This keeps the per-instance getter off the shared factory attributes.
The configuration factory reports whether the initial configuration source is `"explicit"` or `"default"`.
Explicit creation values and loaded persisted configuration install the getter immediately.
Factory defaults do not activate persistence.
For a default-backed instance, `SharedObjectFromKernel` registers a listener before constructing the DDS and installs the getter on the first accepted configuration change, before DDS change listeners run.
DDSes without injected configuration support keep the existing attributes behavior.

## Wire protocol and processing

Keep existing container/datastore/channel addressing.
For an opted-in channel, configuration ops have the following shape.
Ordinary DDS ops remain unchanged and unwrapped.

```typescript
import type { ChannelConfigurationValuesV1 } from "./channelConfigurationFormat.js";

export interface ChannelConfigurationMessageV1 {
    readonly version: 1;
    readonly isChannelConfigurationOp: true;
    readonly type: "set";
    readonly expectedRevision: number;
    readonly values: ChannelConfigurationValuesV1;
}
```

The injected configuration factory selects configuration-capable dispatch, including for unmarked instances.
This dispatch uses the presence of an own top-level `isChannelConfigurationOp` property to classify a message as a configuration op.
Any value reserves that property.
Marker presence identifies only a configuration candidate; it does not prove that the content is a valid `ChannelConfigurationMessageV1`.
The router passes the raw content as `unknown` to configuration-owned parsing, which requires the marker value to be `true` and validates the remaining message shape.
The parser requires the typed `set` shape above; older untyped prototype operations and future `accept` operations are rejected.
Nested application data can use the same name.
The first accepted configuration op adds the attributes marker before notifying the DDS.
Without injected configuration support, the kernel retains its existing ordinary dispatch and does not reserve this property.

For every incoming logical message on a configured channel, in order:

1. If the reserved own top-level property is absent, decode and deliver the ordinary payload through the normal DDS data-op path.
   Preserve DDS op events, local metadata, and local/remote acknowledgement behavior.
   Add no configuration revision or provenance metadata.
2. Otherwise, route the raw content to the configuration handler.
   The controller parses the configuration op and validates its expected revision as a non-negative safe integer.
   An expected revision less than current is a CAS conflict.
   Consume the op without changing state or calling the DDS configuration callback.
3. If the expected revision equals current, validate the proposed configuration and transition.
   Replace the values, increment the revision, then synchronously notify the active DDS.
4. An expected revision greater than current, an unknown configuration protocol version, or an invalid configuration op is a processing error.
   These checks do not apply to ordinary DDS payloads.

A losing configuration proposal does not require DDS-specific validation of its obsolete values.
A matching-revision proposal that this client cannot understand fails the client; it must not
continue under the previous configuration. Ordinary payload validation remains the DDS's job.
Primitive, array, and object payloads keep their existing shapes.
The shared wrapper neither selects a DDS decoder nor suppresses an ordinary op because it was authored before a configuration change.

Even a successful replacement with identical values advances the revision and calls the
configuration callback. It is still an explicitly requested barrier, but does not invalidate
pending ordinary ops. Reject revision overflow rather than reusing an identity.

Split grouped collections only around configuration ops, preserving contiguous ordinary-op runs.
Deliver each run under the configuration active at that point in the stream.
Configuration callbacks run synchronously before later ordinary ops reach handle decoding or DDS op events.
Grouping must not move a configuration callback across an ordinary op.

### Example

Both clients start at revision 7. A requests configuration X while B submits an ordinary op
and independently requests configuration Y.

| Stream position | Message | Shared-layer result |
| --- | --- | --- |
| 100 | A: configuration, expected revision 7, values X | Applied; configuration is X at revision 8. |
| 101 | B: ordinary op authored while configuration revision 7 was current | Delivered normally on all clients under current configuration X at revision 8, without provenance metadata. B uses its normal local-acknowledgement path. |
| 102 | B: configuration, expected revision 7, values Y | CAS conflict; no callback and no revision change. |
| 103 | A: ordinary op submitted after observing revision 8 | Delivered normally under current configuration X, without provenance metadata. |

If B's ordinary op had sequenced before position 100, the current configuration at delivery
would still have been revision 7. Neither ordering causes the shared layer to discard the op.
The barrier does not undo committed or optimistic edits or drain outstanding submissions.

## DDS-facing internal APIs

All new symbols below are `@internal`; they are not application-facing promises of the existing
`SharedMap`, `SharedString`, or `SharedTree` APIs. API snippets specify contracts, not full class
implementations.

```typescript
import type { IRuntimeMessageCollection } from "@fluidframework/runtime-definitions/internal";
import type { Listenable } from "@fluidframework/core-interfaces";

export interface ChannelConfigurationDefinition<
    TConfig extends ChannelConfiguration,
> {
    // Stable values that describe existing behavior on every client.
    readonly defaultConfiguration: TConfig;

    // Checks supported schemas, keys, and values, including during creation and loading.
    assertValidConfiguration(values: ChannelConfiguration): asserts values is TConfig;

    // Checks live replacements only, after support validation.
    assertValidTransition(previous: TConfig, next: TConfig): void;
}

export interface ChannelConfigurationAttachedContext {
    readonly source: "sequenced";
    readonly sequenceNumber: number;
    readonly clientSequenceNumber: number;
    readonly messageIndex: number;
    readonly local: boolean;
}

export interface ChannelConfigurationDetachedContext {
    readonly source: "local";
    readonly local: true;
}

export type ChannelConfigurationChangeContext =
    | ChannelConfigurationDetachedContext
    | ChannelConfigurationAttachedContext;

export type ChannelConfigurationChange<TConfig extends ChannelConfiguration> = {
    readonly previous: ChannelConfigurationState<TConfig>;
    readonly current: ChannelConfigurationState<TConfig>;
} & ChannelConfigurationChangeContext;

export type ConfigurationChangeResult<TConfig extends ChannelConfiguration> =
    | ({
          readonly status: "applied";
          readonly current: ChannelConfigurationState<TConfig>;
      } & ChannelConfigurationChangeContext)
    | ({
          readonly status: "conflict";
          readonly current: ChannelConfigurationState<TConfig>;
      } & ChannelConfigurationAttachedContext);

export type SharedKernelMessageCollection = IRuntimeMessageCollection;

export interface ChannelConfigurationEvents<TConfig extends ChannelConfiguration> {
    changed(change: ChannelConfigurationChange<TConfig>): void;
    processed(result: ConfigurationChangeResult<TConfig>): void;
    disposed(error: unknown): void;
}

export interface ChannelConfigurationFacet<
    TConfig extends ChannelConfiguration,
> {
    readonly current: ChannelConfigurationState<TConfig>;
    set(next: TConfig): void;
    readonly events: Listenable<ChannelConfigurationEvents<TConfig>>;
}
```

`makeSharedKernelConfiguration` receives the reader definition and optional creation values.
`SharedObjectOptions<T, TConfig>.configuration` injects that support into `SharedObjectFromKernel`.
`KernelArgs<TConfig>.configuration` contains the facet when support is injected.
It is undefined for uninjected kernels.
Unmarked instances start with `defaultConfiguration` at revision zero.
The wrapper creates the facet before calling `factory.create` or `factory.loadCore`.
The kernel can read it during construction and register a listener before loading its state.
Existing submission, load, summary, GC, connection, resubmission, stashed-op, and rollback hooks
remain available for ordinary DDS operations.
`messageIndex` is the logical position within the delivered collection, not a globally unique
service position. It can differ after stash reconstruction and must not be persisted as identity.
The channel configuration revision uniquely identifies each accepted barrier,
including when grouped messages share a service sequence number.

### Requesting a configuration change

`set` captures the current revision and replacement values
synchronously at invocation, before any asynchronous work.
It validates locally, then submits its control op if the channel is attached.
It never changes attached configuration optimistically.
For an unattached channel, it replaces the authoritative state and synchronously notifies listeners
before returning, without submitting any op or waiting for a connection.
This is a final local change, not an optimistic proposal.
Changes and results distinguish `source: "local"` from `source: "sequenced"`; only sequenced
changes carry service sequence information.
The controller does not read the runtime's message-size limit or add a detached size limit.
Attached proposals use the normal submission path, including its message-size handling.

Configuration requests made reentrantly during submission are unsupported.
Normal control-op acknowledgement, resubmission, stash, and rollback handling applies.

The shared mechanism, not the DDS, decides and reports `"applied"` or `"conflict"`.
The synchronous `"processed"` event reports sequenced outcomes after the change callback and after the controller's processing guard resets.
It is not a per-request acknowledgement, and `set` returns no completion handle.
There is no automatic merge, retry, or retagging against a newer
revision. A caller wishing to try again must explicitly construct a fresh proposal from the
current state.

Configuration requests synchronously throw for attempts from read-only clients, a closed instance, or a lifecycle
phase in which submission is prohibited. Ordinary submission retains its existing runtime/DDS
rules. Lack of a current network connection alone does not imply read-only: writable clients may
queue submissions offline. Read-only and summarizer clients still process remote barriers and
ordinary data ops normally.

Multiple proposals may be outstanding.
Proposals made before any barrier is observed have the same expected revision, so at most one can succeed.
New configuration submissions carry undefined local metadata.
The controller maintains no pending-request map or request-correlation state.

### Applying changes to a live DDS

The facet is initialized once, before kernel construction.
For load it exposes the snapshot's validated configuration, or the definition's defaults when unmarked, not the latest configuration from buffered ops.
Reading that initial snapshot is not a configuration-change notification.
The configuration handler distinguishes creation settings from configuration read from channel attributes on load.
Factory support is separate from these lifecycle states.
The controller validates defaults, creation values, and loaded snapshots with `assertValidConfiguration`.
It does not call `assertValidTransition` during initialization.
This is not a transition from the defaults: a configuration can be valid to load even when changing existing data to use it would be unsafe.
Live proposals receive support validation before `assertValidTransition`, both before submission and before applying a winning proposal.

The `"changed"` listener runs synchronously for every accepted barrier, local or remote,
including barriers replayed during load. The controller's getter already exposes `current`.
It does not run for conflicts. The next ordinary op cannot reach the DDS until this callback
returns. It also runs for each final local change while unattached.

Validation and the callback's effects on committed state must be deterministic and independent of
local feature gates, connection state, wall-clock time, and local pending requests. A callback may
also update a local view/cache consistently with the DDS's existing optimistic-state model; those
local effects must not change the configuration CAS result or the shared state transition.
Callbacks cannot await work. The wrapper rejects reentrant configuration/data submission from
load or configuration callbacks;
callers may schedule work afterward. This prevents partially reconfigured state from escaping.

The callback can replace codecs, update behavior, or perform deterministic synchronous state
changes. It must not make external side effects or assume it is running only on an interactive
client: replay and summarizers execute it too. Async migrations require a separately designed
protocol, not an async callback.

A callback or receive-side validation failure is a fatal processing failure. Do not catch it and
continue under either configuration. A local validation failure throws without
emitting an op. The getter exposes readonly state; changes must use `set`.

The facet exposes listener registration, not emission.
Subscribers own their unsubscribe functions, including paired `"disposed"` cleanup; cleanup must not throw.
The attribute-persistence listener is installed before kernel construction only when defaults are initially unmarked.
It removes itself and its disposal listener after activation or closure.
Explicit initial configuration persists immediately without installing those listeners.
The host registers telemetry once through `"processed"` and removes that subscription on disposal.
Outcome observer errors propagate outside the controller's fatal validation boundary; they do not themselves dispose the controller.

### Ordinary ops and configuration changes

Keep `submitLocalMessage(contents, localOpMetadata)` and the DDS's existing mutation APIs.
The wrapper leaves ordinary messages unchanged and adds no configuration revision metadata. It does not
change when the DDS applies local edits, emits events, resolves its own promises, or reconciles
acknowledgements. There is no shared `"dropped"` result or new acknowledgement-based data API.

`SharedKernel.processMessagesCore` receives the normal `IRuntimeMessageCollection`, with no added fields.
The current configuration is available through the facet's `current`.
An op authored before a configuration change can arrive afterward and is delivered normally.
There is no ordinary-op configuration revision on the wire or in delivered metadata.
A future DDS-specific invalidation design must address local optimistic state, acknowledgements,
and events. This proposal does not add that behavior or prescribe an invalidation API.

The revision identifies configuration history, not an op codec or a full snapshot of earlier
values. The common layer does not retain a revision-to-configuration history. DDSes whose op
encoding depends on configuration must retain their existing format-compatibility mechanisms
(for example, self-describing payloads); receiving a later barrier does not make older payloads
undecodable or dispensable.

There is intentionally no queue holding ordinary ops behind a pending configuration proposal.
The current configuration remains unchanged until the barrier is observed.
Callers needing specific configuration values observe changes and re-read the current configuration before constructing dependent ops.
Submitting a proposal does not guarantee that its proposed values become current.

For example, a summary-only setting need not affect ordinary ops at all:

```typescript
public setSummaryCompression(enabled: boolean): void {
    return this.configuration.set({
        ...this.configuration.current.values,
        summaryCompression: enabled,
    });
}

private onConfigurationChanged(change: ChannelConfigurationChange<MyConfig>): void {
    this.summaryCompressionEnabled = change.current.values.summaryCompression;
}

public processMessagesCore(messages: SharedKernelMessageCollection): void {
    this.processDataMessages(messages);
}
```

`MyConfig`, the summary setting, and `processDataMessages` are DDS-specific illustrative code.
Here the existing data handler retains its normal optimistic and acknowledgement behavior.
CAS remains entirely in the shared configuration mechanism.

### Shared wrapper integration

`SharedObjectCore` adapts its ordinary processing, stash, resubmission, rollback, and connection hooks once into an `IDeltaHandler`.
It places that handler and the lower-level transport in a stable `SharedObjectMessageRouting` sidecar.
The runtime remains connected to the sidecar, which initially delegates directly to the ordinary handler.
The sidecar is associated with its `SharedObjectCore` through a package-internal `WeakMap`; it is not exposed through the protected or public `SharedObjectCore` API.

`SharedObjectFromKernel` installs optional configuration routing before initialization or service connection.
With no injected configuration factory, it retains the original ordinary message path and does not reserve configuration messages.
When configuration support is injected, `SharedObjectFromKernel` uses the package-internal installer to replace the sidecar's delegate with `KernelMessageRouter`.
The router classifies messages by marker presence, routes raw configuration content to `ChannelConfigurationHandler`, and routes ordinary collections to the original endpoint.
It splits ordinary runs around control ops, preserving the original envelope, message metadata, and synchronous ordering.
Kernel hooks remain downstream of ordinary handle decoding and DDS events.
The router also classifies resubmission, stashed-op restoration, and rollback content, but delegates ordinary payloads to the stable DDS endpoint.
`submitLocalMessage` remains the ordinary submission entry point.
Configuration-aware kernel-based channels guard ordinary submission, receive, stash, resubmit, and rollback
against an own top-level `isChannelConfigurationOp` property.
They throw `DataProcessingError` for any value of this reserved property,
preventing ordinary DDS traffic from colliding with configuration messages.
Uninjected kernels treat this property as ordinary application data.
Direct `SharedObject` subclasses are outside this integration and retain their existing ordinary dispatch behavior.
The guard does not inspect nested application data or impose a DDS payload schema.
This reserved-key policy is part of kernel-based persisted configuration, not generic `SharedObject` dispatch.

Controller proposals use a dedicated control submission entry and never pass through the kernel's
ordinary `submitLocalMessage` callback.
Ordinary kernel operations retain the normal `SharedObject` submission path.
Participating kernels validate the reserved marker before calling that path, so marker validation
still precedes handle binding or encoding.
Both paths reach the original delta connection, preserving real stashed-op capture and pending metadata.

The core retains the package-internal sidecar installation function, lifecycle notifications, and ordinary hook adapters.
The configuration handler receives attachment and closed-state checks, transport preparation and submission, runtime disposal and read-only state, a disposal subscription, attributes, and a logger.
It does not receive the entire runtime or protected subclass API.
It prepares the readable facet before kernel construction and before `factory.create` or `factory.loadCore`.
`SharedObjectFromKernel` owns the per-instance attributes clone and the enumerable configuration getter.
The core records its first close error before notifying the layer to dispose configuration.
The public channel object and its Fluid handle identity do not change.

An `IDeltaConnection` decorator alone would be too late for outbound validation and handle preparation, and would miss detached edits before services exist.
A router implemented only in `SharedKernel.processMessagesCore` would be too late for inbound handle decoding and DDS events.
Installing routing in `SharedObjectFromKernel` through the core's internal seam spans those boundaries without proxying the public channel object or duplicating lifecycle handling.

Integrate at the `SharedObjectCore` dispatch boundary: configured kernel dispatch identifies configuration ops before
handle decoding and DDS `pre-op`/`op` events.
All ordinary ops, including those authored before a configuration change, use the existing handle serializer and event/error machinery.
Configuration control messages do not become DDS data-op events. Runtime-level raw-op observability may still report
that they sequenced.

Processing errors propagate to the existing `ChannelDeltaConnection` error boundary, including buffered replay.
Internal configuration contracts and invariants use assertions, not `UsageError`, which is for incorrect API use by external consumers.
The existing op-processing boundary converts assertion failures to `DataProcessingError`.
There is no configured-only error wrapper in `SharedObjectCore`.
Configuration parsing, validation, and callback failures dispose the controller before rethrowing.
The same configuration-owned validation boundary applies to sequenced processing, resubmission, stashed-op restoration, and rollback.
The router uses only the reserved marker to classify raw content and does not parse it before this cleanup boundary.
Runtime disposal closes the controller for other fatal failures.
Rollback validates the original proposal without changing accepted state or producing a cancellation result.
A supplied closure failure is propagated unchanged.
Existing DDS event-listener error handling is unchanged.

## Creation, attachment, load, and summaries

At creation the injected configuration factory uses the initial values supplied to `makeSharedKernelConfiguration`, when provided.
Otherwise, a supporting factory uses its stable `defaultConfiguration`.
Explicit initial values activate persistence immediately, even when they equal the defaults.
The DDS author owns rollout policy; choosing explicit activation can sacrifice compatibility with older clients.
Loading uses persisted configuration when present and the same stable defaults when absent.
It never uses creation values to replace loaded state.
Reading defaults does not add an attributes marker; the first accepted replacement adds it, including a replacement with identical values.
Once present, the marker remains even when all settings return to defaults.

Until attachment, configuration replacements apply locally and immediately through the same
validation and readonly state path. Repeated replacements, including identical values, advance
the revision and notify the active DDS. These changes require no control op.
An unbound channel in an attached container is also
unattached. After attachment, every replacement requires an actual sequenced barrier;
disconnecting an already-attached channel does not restore local authority.

Unattached channels retain the DDS's existing local-edit and initialization behavior. Local data
included in the initial snapshot must not also be sent as trailing ops. The configuration mechanism
does not introduce a separate local-commit handler or result for ordinary edits.

`SharedObjectCore.isAttached()` chooses between local changes and sequenced proposals, as it does for ordinary DDS ops.
A bound channel in an attaching or attached datastore submits configuration ops, including while disconnected.
An unbound channel or a channel in a detached datastore applies configuration changes locally.
There is no separate publication flag, callback, or submission queue.
The `SharedObjectFromKernel` constructor installs configuration routing before constructing the kernel.
An instance with persisted configuration requires an injected configuration factory.
This change does not address the existing attach re-entrancy issue caused by synchronous DDS edits from dirty callbacks during incomplete binding.

Detached serialization does not attach the channel.
Later configuration changes still apply locally, and the actual attach summary includes the latest attributes.
Detached rehydration restores persisted configuration instead of applying new factory defaults.
Interrupted attachment uses the existing runtime pending attachment machinery.

For loading an attached channel:

1. Read the instance's channel attributes and validate the persisted configuration's required properties, version, revision, and object value bag.
2. Construct the controller and DDS, and validate configuration against the local reader's definition.
   If configuration is absent, use `definition.defaultConfiguration` at revision zero without adding a marker.
3. Initialize configuration-dependent components, then load DDS state from the same snapshot.
4. Preserve configured attributes through the instance's authoritative configuration getter.
   The datastore does not verify this preservation; it is the DDS implementation's responsibility.
   An unmarked input must remain unmarked after initialization; factory creation settings must not activate it.
5. Replay buffered messages through the controller in original order, including intermediate
   configuration callbacks and normal delivery of ordinary ops without added metadata.
6. Expose the channel only after replay finishes. Also prevent DDS load hooks from submitting
   ops against a partially replayed configuration.

When an old attach message has no attributes, the runtime uses the factory attributes.
If those attributes contain configuration, it removes configuration from the load fallback without changing the factory object.
Unmarked factory attributes retain their object identity.
Explicit persisted attributes always take precedence.

Do not pre-apply the latest configuration and then replay old DDS ops. Those ops may need earlier
configurations to be decoded or applied correctly. Likewise, do not collapse multiple barriers to
their final values: callbacks may have changed persisted DDS state.

Normal and attach summaries write the controller's authoritative revision and values with `version: 1` via the instance's
`attributes`. No pending configuration proposal, local desired configuration, or configuration
request promise is summarized. DDS data follows the existing summary contract, including correct
handling of optimistic/pending state. The persisted configuration and DDS data must represent
the same stream prefix.

A configuration-only accepted op is a summary-relevant change even if the DDS's ordinary data
is unchanged. Preserve channel/datastore summarizer invalidation, so an old whole-channel summary
handle cannot hide changed attributes. A full summary of a changed lazy channel realizes and
replays it before writing; an unchanged lazy channel can retain its previous summary handle.

Removing/disabling a configuration key does not erase historical format requirements. A DDS
must retain decoders for previously written data and reject transitions that cannot preserve
the current stored data. Changing a write format does not automatically convert all existing
data or make an older reader compatible.

## Pending ops, reconnect, and failure semantics

Configuration-control ops use shared CAS bookkeeping. Ordinary ops retain the DDS's existing
pending-state, rebase, acknowledgement, and rollback behavior; adding the configuration protocol
must not replace those paths with identity-only replay.

| Flow | Required behavior |
| --- | --- |
| Disconnect/offline submission after attachment | Retain each configuration proposal's expected revision. Ordinary edits may be optimistic as usual; an offline configuration proposal is not locally activated. |
| Reconnect | Preserve a configuration proposal's expected revision. For ordinary ops, invoke the DDS's normal resubmission/rebase hooks without adding revision metadata. |
| Stashed state | Restore configuration requests without applying their proposed values. Restore ordinary payloads through the DDS's existing `applyStashedOp` behavior, including optimistic state, at the loader's historical replay position. |
| Local acknowledgement | Consume configuration requests in the shared layer. Deliver all ordinary acknowledgements, including ops authored before a configuration change, through the existing DDS path without double application or leaked pending counts. |
| Staging/squashing | Keep configuration barriers distinct and ordered. Ordinary DDS squash remains available; do not combine outputs across configuration/control boundaries. |
| Rollback of unsent staged ops | Validate the original configuration proposal without changing accepted state. For ordinary ops, run the DDS's normal rollback, including undoing optimistic state. |
| Disposal or fatal failure | Emit configuration disposal once with its original reason and reject subsequent operations synchronously; ordinary promises retain DDS lifecycle handling. Disposal does not assert that an already submitted operation can never commit. |

Ordinary transport retries, resubmission, and stashed-op restoration add no configuration revision or provenance metadata.
There is no revision-preservation or `replayRevision` machinery for ordinary ops.
This also applies to one-to-many resubmission and stashed-op reconstruction.
The DDS still owns rebase semantics and payload format compatibility.
Any future invalidation policy must specify how it interacts with that DDS's rebase/squash behavior.

Do not copy `DocumentSchema`'s resubmission behavior for configuration proposals, which may
regenerate a schema proposal. Changing the expected revision during replay could unexpectedly
make a previously losing configuration change succeed. Retain it until the caller explicitly
requests a new proposal.

`ChannelDeltaConnection`'s stashed metadata handling keeps reconstructed ordinary contents and existing local metadata without adding configuration metadata.
Configuration ops must not reach the DDS's `applyStashedOp` at all. Deduplication and
detection of already-acknowledged batches remain the responsibility of existing runtime machinery.

Sequenced configuration outcomes emit synchronously after their change callback completes or a CAS conflict is determined.
Resubmission retains supplied local metadata and the original proposal revision and values.
Stashed configuration replay submits with undefined metadata.
Neither replay path revalidates supported values or transitions, activates configuration, or retries a conflict against a newer revision.
There is no per-request promise to restore after reload and no timeout that silently cancels an op that might already have reached the service.

## Compatibility limitations

This change does not ensure that all clients write channel attributes correctly.
An older summarizer can omit persisted configuration.
On a subsequent load, a supporting DDS then uses `definition.defaultConfiguration` at revision zero and remains unmarked, even if its creation values were different.
Missing configuration is not rejected, automatically migrated, or reconstructed from creation settings.
Until mixed-version safeguards are added, persisted configuration must not be enabled when an older summarizer can write the channel.

This change does not provide mixed-version protection.
There is no document-level gate, runtime readiness plumbing, cross-layer feature advertisement, or generation/release enforcement in this change.
Preserving ordinary DDS wire formats does not mean arbitrary older clients understand configuration-control ops or configuration-dependent data formats.
No production DDS adopter is introduced.

The shared controller still validates the configuration format, protocol version, safe-integer revision, and local reader support before using persisted configuration.
It validates accepted replacements and transitions through the DDS's definition.
Those local checks do not establish support on other clients or prevent an older summarizer from losing attributes.

There is no channel or factory capability marker and no datastore post-load preservation check.
The runtime checks only the generic persisted envelope before `factory.load`.
The injected configuration factory validates supported values before constructing or loading the kernel,
and the wrapper preserves them through the instance attributes.
These local checks do not establish peer readiness or provide an automatic saturation gate before configuration-op submission.
Before production adoption, ship compatible readers and enforce the adopting feature through the
document schema and runtime option, including both compatibility maps and cross-version tests.

Supporting factories expose stable defaults on unmarked instances without changing their summaries.
The first accepted configuration replacement activates persistence.
With this shared infrastructure,
a kernel-based channel participates in configuration dispatch only when support is injected.
An uninjected kernel retains ordinary dispatch for the same payload.
Lazy replay must apply activation before exposing or summarizing the channel.
A changed channel cannot reuse a summary handle that omits activation.

Normal stable unconfigured summaries remain readable.

Record configuration proposal outcomes and compatibility/processing failures with channel type,
protocol version, revision, and sequencing context. Do not log arbitrary configuration values or
DDS payloads: they may contain application data.
Ordinary ops authored before a configuration change are not errors or drops in this protocol;
DDS-specific invalidation events and telemetry are outside this design.

## Implementation boundaries

| Area | Current implementation |
| --- | --- |
| `datastore-definitions` | Internal persisted-state and wire-format types, without new required members on legacy channel contracts. |
| `shared-object-base` | Package-internal `WeakMap` routing sidecar; optional configuration composition and per-instance attribute persistence in `SharedObjectFromKernel`; marker-only routing in `KernelMessageRouter`; configuration-owned parsing, validation, lifecycle handling, and outcome events; kernel facet; reserved-key guards for participating kernels; normal DDS attachment state. |
| Existing datastore/runtime paths | Retain instance-attribute persistence, lazy replay ordering, ordinary stashed-op handling, pending accounting, and summary invalidation; no compatibility gates are added. |
| Test kernels | Exercise configured and unconfigured kernel factories, stable defaults, creation values, loaded state, synchronous change callbacks, and ordinary lifecycle behavior. |

Share the existing base's serializer, telemetry, error handling, and summary support through the package-internal routing sidecar.
Do not duplicate the `SharedObjectCore` lifecycle or change the legacy inheritance dispatch path.
Generated API reports are regenerated through existing build tasks, never hand-edited.

## Infrastructure coverage

Use controller tests and test DDSes in the existing shared-object and runtime test harnesses.
The key scenarios are:

| Scenario | Expected result |
| --- | --- |
| Two configuration proposals based on one revision | Exactly one wins, on every supporting client; loser never invokes the change callback. |
| Old data op before versus after a winning barrier | Delivered in both cases without configuration revision metadata; the current configuration reflects stream order and normal data-op events/acknowledgements are preserved. |
| Identical replacement; A-to-B-to-A replacement | Each successful barrier has a distinct revision; returning to earlier values does not reset the configuration revision. |
| Barrier and data ops in one grouped envelope | Preserve logical order and callback boundaries, including shared sequence numbers. |
| Multiple DDSes | Configuration and its revision for one channel do not affect another. |
| Existing local application | Optimistic edits, local events, acknowledgements, and DDS-specific promises behave as before; only attached configuration activation waits for sequencing. |
| Non-invalidating configuration flag | An ordinary op in flight across a flag change reaches the data handler unchanged, without configuration revision metadata. |
| Disable/remove setting | Full replacement persists; no feature-gate/default merging on reload. |
| Configuration callback updates DDS state | Data and configuration summarize/reload consistently; replay reproduces the update. |
| Lazy load with several intervening barriers | Snapshot configuration initializes first; all configuration callbacks and ordinary ops replay in order without ordinary-op revision metadata. |
| Attributes-only change and incremental summary | New configuration cannot be hidden by a stale channel summary handle. |
| New/detached/attaching/rehydrated channel | Normal attachment selects local or sequenced changes; serialization stays local and attachment captures the latest attributes. |
| Reconnect/stashed/already-acked/duplicate batch | Configuration proposals keep their expected revisions; ordinary DDS replay/rebase and local-metadata reconstruction restore optimistic state normally without added configuration metadata, double apply, or leaked pending counts. |
| Staging rollback and disposal | Configuration rollback preserves accepted state; disposal notifies subscribers once and closes future operations; ordinary DDS squash/rollback remains functional without crossing configuration-op boundaries. |
| Future expected revision, malformed configuration op, unsupported winning config | Predictable failure before dependent state is processed. |
| Ordinary primitive, array, and object payloads | Preserve the existing payload shapes; ordinary validation remains the DDS's responsibility. |
| Reserved own top-level property | Any value identifies a configuration candidate only on injected configuration dispatch; parsing requires `true`. Participating kernel submission, receive, stash, resubmit, and rollback reject the property with `DataProcessingError`. Uninjected kernels and direct `SharedObject` subclasses retain ordinary dispatch. |
| Nested application property with the reserved name | Remains ordinary application data; no configuration dispatch or shared rejection. |
| Unsupported obsolete config in a losing proposal | CAS conflict without attempting DDS-specific interpretation. |
| Unsupported persisted configuration | Controller validation fails for malformed state, unknown protocol versions, or locally unsupported values before DDS state is read. |
| Optional DDS participation | Uninjected DDSes retain ordinary dispatch. Supporting DDSes use defaults before activation. |
| Existing unmarked channel | Stable defaults at revision zero; no summary marker until the first accepted replacement. Normal stable summaries remain readable. |
| Creation settings versus loaded state | Explicit creation values apply only at creation. Load uses persisted values when present and definition defaults when absent. |
| Configuration omitted by an older summarizer | Subsequent load uses definition defaults at revision zero, unmarked, even if creation settings differed. No rejection or automatic migration is added. |
| Per-instance attributes | Configuration changes update the actual instance's attributes without changing factory attributes or other instances. Supporting unmarked instances do not acquire a marker merely by loading or summarizing. |

The shared mechanism provides persisted configuration and ordered CAS updates
without changing ordinary DDS wire formats or consistency semantics. Attached configuration activation incurs
acknowledgement latency; unattached changes apply locally and ordinary APIs retain their existing behavior. Flags that invalidate
in-flight ops require a separate DDS-authored design, including reconciliation and events, rather
than a universal dropping rule in the common wrapper.
