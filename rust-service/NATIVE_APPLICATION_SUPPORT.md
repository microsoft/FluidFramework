# Incremental paths to native Fluid and SharedTree applications

**Architecture proposal, 2026-12-31.** This report describes possible migrations, not implemented features or a release plan.

A team might want to run a background service that edits the same documents as its browser application, without rewriting the application or requiring JavaScript on the server.
There are two separate decisions: **where application code runs** and **which collaboration components it needs**.
Embedding a JavaScript engine could let a Rust host reuse existing application logic, but it would still run JavaScript on the server.
Moving SharedTree into Rust could remove the engine entirely for tree-only applications.
Porting the Fluid runtime would extend that option to applications that need containers and multiple distributed data structures (DDSes).

| Path | What application developers write | What runs natively | What still needs JavaScript |
| --- | --- | --- | --- |
| 1. Embed a JavaScript engine | Existing TypeScript application logic, optionally called from Rust | Host, Sea sessions, and selected services | SharedTree, application logic, and any Fluid runtime in use |
| 2. Share a Rust SharedTree implementation | Existing TypeScript APIs or a typed Rust API | SharedTree and a direct Sea host | Only the JavaScript-facing API and applications that use it |
| 3. Put a Rust Fluid runtime behind `ServiceClient` | Existing applications migrated to `ServiceClient`, or native applications | Container services and supported DDSes | Any remaining JavaScript data stores, DDSes, or application callbacks |

These paths can coexist. A native service could start on path 1 and move to path 2 without waiting for path 3.
An application that needs a Fluid container could use the SharedTree work from path 2 without adopting the direct Sea document format.

## Starting point

Sea already has a [shared native and browser transport implementation](crates/sea-webtransport/README.md).
The [Rust counter example](examples/sea-counter/README.md) demonstrates a native application using a local Sea session, but it does not interpret SharedTree documents.
Today, both the [direct SharedTree host](packages/sea-tree/README.md) and the [Fluid driver](packages/sea-driver/README.md) use TypeScript above the Sea session layer.
The direct host removes the container runtime, **not** the JavaScript engine.

The distinction matters for interoperability.
Sea sequences opaque events and stores snapshots; it does not define what those events and snapshots mean to an application.
A direct SharedTree document and a Fluid container holding a SharedTree use different envelopes, identifiers, and summary layouts.
Sharing a Rust implementation would not make those documents interchangeable.
Keep the existing host and document format when changing the implementation language.
Treat moving an existing document between hosts as a separate migration requiring an explicit conversion or compatibility adapter.

## 1. Run existing TypeScript logic inside a native host

Start with a small Rust wrapper that opens a document, invokes an application operation, waits for acknowledgment, and closes the session.
For example, a native indexing service could call a TypeScript function that reads a typed tree and returns an index update.
Compile the TypeScript to JavaScript at build time and package it with the host.
Application authors can keep their schema classes and editing code.

Evaluate the [Deno project's Rust bindings for V8](https://github.com/denoland/rusty_v8) and a smaller embeddable engine such as [QuickJS](https://bellard.org/quickjs/).
An engine alone does not provide the browser or Node.js environment.
Inventory the APIs the chosen application uses, including timers, module loading, text encoding, and asynchronous work.
For Sea, expose the native session through the existing TypeScript session contract rather than requiring the embedded engine to run the browser WebAssembly (WASM) transport.

Keep the interface between Rust and JavaScript at the level of application operations or batches, not one call per node property.
Define who owns buffers, drives pending promises, cancels work, and releases handles when a document closes.
Move independent operations into Rust as measurements justify it.
This can be a useful endpoint for applications with substantial custom JavaScript logic, even if the engine never goes away.

**First experiment:** Run the same headless TypeScript edit and reload against both engines.
Compare deployable size, cold start, memory per open document, and the amount of host-specific code needed.
Include a disconnect during an edit to verify that the wrapper distinguishes a lost acknowledgment from a rejected write.

## 2. Share one SharedTree implementation between native Rust and WASM

The proposed end state has two language-specific APIs over one implementation of collaborative editing:

```text
TypeScript application                         Rust application or service
Existing schema classes and node proxies        Typed Rust nodes and schema macros
                 |                                          |
            WASM bindings                              Native Rust API
                 |                                          |
           Same Rust SharedTree implementation, compiled for each target
                 |                                          |
           Host adapter for the document's sequencing and persistence format
```

Port the implementation below the application API, not the TypeScript application model.
The [direct kernel interface](../packages/dds/tree/src/shared-tree/sharedTree.ts) already separates tree editing from host responsibilities such as message submission, ID creation ranges, and handle serialization.
Use that boundary to test a replacement kernel without also rewriting the container runtime.
Keep Sea independent of SharedTree's schema and editing rules.

### Migration sequence

1. **Capture compatibility tests first.** Record documents, edits, summaries, and expected results from the TypeScript implementation.
   Include concurrent moves, transactions, undo, schema upgrades, and edits made offline.
2. **Build a read-only Rust consumer.** Load a direct snapshot and apply its suffix.
   Compare the resulting view against TypeScript, including stable node identities and application blob references.
   Reject unsupported formats explicitly rather than producing a partial view.
3. **Add native editing.** Port the [forest, checkout, and change family](../glossary.md#sharedtree-editing-internals) in testable increments.
   Verify that each implementation can author edits, consume the other's edits, and reopen summaries written by the other.
   Port the remaining direct-host responsibilities, including ID compression, pending-edit reconciliation, and snapshot publication, before claiming a JavaScript-free client.
4. **Use the Rust kernel from TypeScript through WASM.** Keep the existing schema construction APIs, generated classes, and JavaScript proxies where used.
   Preserve synchronous reads and edits, object identity, event ordering, and transaction boundaries.
   Test handle lifetimes and reentrant callbacks; avoid copying an entire tree across the boundary to service a property read.
5. **Retire duplicate algorithms only after parity.** Keep the TypeScript implementation as a reference during migration, not as a second long-term source of collaboration semantics.

### A native API at the same abstraction level

Rust application authors should work with typed objects, sequences, maps, and transactions rather than raw operations or serialization formats.
Procedural macros could derive schema definitions and typed accessors from Rust declarations.
For example, a task with a required title and an optional assignee could expose a typed setter for the title and an `Option` for the assignee.
The macro could point at a duplicate stored key or an unsupported field type in the declaration itself.

Use stable schema identifiers and stored field keys shared with the TypeScript schema, not names inferred solely from Rust modules or fields.
Compare the resulting stored schemas in tests, including after a language-specific rename.
Compile-time diagnostics cannot replace runtime checks that a view can read or upgrade an existing document.
Use handles that preserve node identity across moves and make invalidation explicit, rather than lending Rust references into storage that a remote edit can change.

This path would let a JavaScript application keep its existing API while a native service operates on the same **direct** document.
For a conventional Fluid document, the Rust kernel would still need a compatible container host, initially JavaScript or eventually path 3.

## 3. Port the container runtime behind a smaller application API

For applications that use multiple DDSes, data stores, or cross-object handles, a direct tree host is insufficient.
The proposed compatibility boundary is [`ServiceClient`](../packages/common/driver-definitions/src/serviceClient.ts), currently an alpha API.
The [Sea service client](packages/sea-driver/README.md#serviceclient) already implements that contract using the TypeScript Fluid runtime.

The proposed order is:

1. Complete the API simplification proposed in [microsoft/FluidFramework#28666](https://github.com/microsoft/FluidFramework/pull/28666), which would unify support for shared objects and data stores at this layer.
   Landing that proposal would not by itself stabilize the API.
2. Review and stabilize the smaller contract, including creation, attachment, loading, registries, errors, and disposal.
   Migrate applications incrementally. Document gaps before deprecating and eventually removing the superseded surface through the normal compatibility process.
3. Implement the runtime behind that contract in Rust, keeping the JavaScript and TypeScript entry points available through bindings.
   Start with a container holding one SharedTree, then add multiple stores, handle resolution, summaries, garbage collection, and reconnect behavior.
   Preserve compatibility with existing container documents and supported services rather than making Sea a requirement of the runtime.
4. Add native DDS implementations as applications need them.
   A host could run a legacy JavaScript DDS in an embedded engine during migration, provided it preserves operation ordering, synchronous callbacks, and handle ownership across the boundary.
   A deployment is fully native only when every required DDS, data store, and application callback has a native implementation.

The main reason to narrow the API first is to avoid reproducing every historical loader and runtime extension point in two languages.
If applications still depend on those extension points, keep them on the existing runtime until there is a supported migration.

## How to decide whether to proceed

Start with a browser client and a headless service editing the same direct Sea document.
Use the [integration harness](tests/sea-integration-tests/README.md) to compare the existing TypeScript host, an embedded host, and eventually Rust and WASM implementations.
Check convergence, stable identities, compatible summaries, and exactly-once recovery of pending edits before comparing performance.
Test mixed versions in both directions; agreement between two new clients is not enough.

Measure native startup and memory separately from browser download, WASM initialization, editing latency, and the cost of crossing the language boundary.
The [client bundle size report](CLIENT_BUNDLE_SIZE_REPORT.md) measured about 92 KiB of Brotli-compressed JavaScript savings from removing the Fluid container, but the Sea transport alone already required 141–180 KiB of compressed WASM.
Those measurements do **not** predict the size or speed of a Rust SharedTree kernel.
Measure the JavaScript actually removed as well as the WASM added.

Prefer the embedded host if it meets deployment needs at acceptable cost.
Prioritize the direct Rust kernel when a JavaScript-free service is required.
Commit to a full runtime port only when applications need container semantics and the smaller compatibility boundary has proved sufficient.
