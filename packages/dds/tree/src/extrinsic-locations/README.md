# Extrinsic Locations

An extrinsic location describes a position in a tree using data stored elsewhere in the same tree.
For example, a comment can refer to a range of text without adding markers to the text.
The comment and its endpoints must survive summary and reload, and clients must agree on what the comment covers after merging edits.
Locations stored outside the tree and purely in-memory anchors have different requirements.

## Status

Extrinsic ranges for arrays and formatted text are available as an early `@alpha` minimum viable product (MVP) and are not yet production-ready.

The MVP stores numeric endpoints and updates them alongside the content.
It can reject an edit to prevent inconsistent results, even when the concurrent edit is unrelated.
The longer-term goal is to merge edits without those rejections and without sending a separate update for each affected endpoint.
These are distinct problems: a compact operation need not produce correct merge results, and a correct merge can still require a large op.

- **Use the feature:** Start with [usage](#usage) and [current limitations](#current-mvp-limitations).
- **Maintain it:** See the [implementation and tests](#implementation-structure) and [why locations are stored as ordinary data](#historical-decisions).
- **Plan further work:** See [planned work](#planned-work) for dependencies and [experiments](#experimental-evidence) for supporting evidence.
- **Investigate a design:** Check [endpoint merge semantics](#endpoint-merge-semantics), [bulk editing](#bulk-editing), and [the delta contract](#constant-size-ops-and-the-delta-contract).

## Usage

For arrays, see the API documentation in [extrinsicLocationsNamespace.ts](./extrinsicLocationsNamespace.ts) and the [executable usage example](../test/extrinsic-locations/arrayWithExtrinsicRanges.example.spec.ts).
For formatted text, see the [text documentation](../text/README.md).

### Why range support uses separate schema factories

Persisted ranges need storage for their endpoints and application-defined data.
`ExtrinsicLocations.createArraySchema` creates an object schema that contains both a content array and a range collection.
It does not add fields to an existing array node.

For formatted text, `FormattedText.createSchemaWithRanges` adds optional range storage to the existing text schema.
Using a separate factory makes this schema change opt-in and leaves `FormattedText.createSchema` unchanged.
Existing documents require an explicit [schema upgrade](../text/README.md#upgrade-existing-formatted-text), after which views using the old schema are incompatible.
This also lets applications choose whether to adopt the current alpha implementation and its limitations.

## Current MVP limitations

The current MVP has the following requirements and limitations:

- SharedTree must be configured with `minVersionForCollab` of at least `2.80.0`.
- Concurrent changes anywhere in the document can reject an entire structural content edit, range creation/removal, or bound change, even when the changes affect unrelated content.
  Applications that need to report or retry rejected edits must observe commit outcomes.
  Undo and redo can also be rejected after intervening changes.
  Range data edits use ordinary tree editing semantics and do not add these constraints.
- All writers must use the provided content and range editing APIs to keep range endpoints correct.
  The array API exposes a read-only content type and provides mutable access only inside `transactOnContent`.
  This type-level restriction does not prevent other view schemas, import operations, type assertions, or agents from bypassing the editing APIs.
  Such edits can leave stale endpoints that refer to the wrong content or fall outside the array.
  Editing fields of object items or range data directly is allowed because it does not change array positions.
- Content-editing callbacks must be synchronous, and editing scopes on the same array cannot be nested.
  Mutable content arrays obtained through a callback must not be used for editing outside that callback.
  Nested `runTransaction` calls within a content-editing callback are supported.
  If a nested transaction rolls back, the tracker restores its range endpoints before the transaction call returns.
- Adding or removing ranges and explicitly changing their bounds during calls to [`transactOnContent`](./extrinsicLocationsNamespace.ts) or structural formatted-text editing methods throws a `UsageError`.
  This restriction applies to the collection whose content is being edited.
  Reading ranges and editing their data remain allowed.
  Perform range membership and bound changes before or after the content edit, optionally within an enclosing transaction.
- Change listeners can observe stale range positions alongside updated content, including positions outside the current array bounds.
  This known anchor bug affects some listeners during individual edits and descendant-node listeners during merged batches.
  Position reads after an edit returns within the callback are current.
  The independent [anchor regression-test PR](https://github.com/microsoft/FluidFramework/pull/28465) documents these cases.
- Edits to unhydrated nodes cannot roll back.
  If a content-editing callback throws, completed edits and their endpoint updates remain.

## Implementation structure

The editing APIs maintain persisted numeric endpoints in a string-keyed map of range nodes.
The array and formatted-text integrations share the same tracker.
During a structural edit, temporary array place anchors track the endpoints as sequence deltas are applied.
The tracker writes the resulting positions back to the range nodes in the same transaction.
`NoChangeConstraint` protects the assumptions made when computing those writes.
For example, a range added concurrently would otherwise be missing from the set of endpoints updated by the edit.

Each `ExtrinsicLocations.TrackedRange` exposes borrowed endpoint anchors whose `index` getters resolve through the tracker.
These anchors require no cleanup and must not be disposed by the caller; doing so throws a `UsageError`.
Remove the persisted range with `ExtrinsicLocations.RangeCollection.removeTrackedRange` instead.
Assigning `ExtrinsicLocations.TrackedRange.data` replaces its data without changing its identity or endpoints.

- [extrinsicLocationsNamespace.ts](./extrinsicLocationsNamespace.ts): Public namespace, shared range interfaces, and array schema integration.
- [extrinsicRangeTracker.ts](./extrinsicRangeTracker.ts): Internal tracker, guarded transactions, temporary anchors, and storage access.
- [textDomainFormatted.ts](../text/textDomainFormatted.ts): Formatted-text integration, schema upgrades, and lazy range storage.
- [Array tests](../test/extrinsic-locations/arrayWithExtrinsicRanges.spec.ts): Insertion boundaries, removals, moves, and rejection of conflicting edits and undo.
- [Tracker tests](../test/extrinsic-locations/extrinsicRangeTracker.spec.ts): Range operations and content-editing scopes.
- [Formatted-text tests](../test/text/textDomainFormattedRanges.spec.ts) and [executable example](../test/text/textDomainFormattedRanges.example.spec.ts): How text editing and range tracking interact.

## Planned work

The following directions are not commitments or a fixed implementation order.
The MVP can improve independently of a new field kind.
Two investigations can also proceed in parallel: how to merge edits to a single index, and how to apply a compact operation to many values.
Removing the range-maintenance constraints requires correct endpoint and collection membership semantics, not just a smaller op.

### Reducing conflicts in the MVP

Investigate a shallow `NoChangeConstraint` that detects changes to a collection without rejecting edits to unrelated descendants.
This could also benefit tables and should work across field kinds.
Check which changes invalidate each read before narrowing a constraint: unchanged membership alone does not protect a write computed from an old endpoint value.

If an index field can merge endpoint edits before bulk editing is available, the tracker could still enumerate ranges and guard just the membership of the range map.
An alternative to a shallow constraint is to replace a sentinel node whenever membership changes and apply `NodeInDocumentConstraint` to the previous sentinel.
Both are interim approaches: they can still reject concurrent range creation and require per-range edits.

Applications would benefit from an example that records rejections and retries a command against the new state.
The unit of retry may be the enclosing application transaction, not just the range edit.

### Index-field and bulk-editing work

- **Index field:** Prototype a field that stores a numeric child but accepts position adjustments rather than just replacements.
  First test [convergence, composition, and undo](#endpoint-merge-semantics) independently of the schema and API.
- **Bulk editing:** Define [which endpoints an edit targets](#bulk-editing) when the collection changes concurrently.
  This affects merge results, not just encoding.
- **Delta processing:** Establish [where existing values are read](#constant-size-ops-and-the-delta-contract) before relying on constant-size ops.
  A batch of counter additions can exercise this boundary without first solving index rebasing.

### Schema evolution and production readiness

The [formatted-text upgrade](../text/README.md#upgrade-existing-formatted-text) adds optional range storage without rewriting existing content.
It does not solve changing the field kind of already persisted endpoints.
An experiment can use explicitly enabled message and history formats, as the counter experiment did.
Before rollout, define how readers and writers negotiate support, how existing documents upgrade, and how unsupported combinations produce useful errors rather than assertions.

Investigate schema versioning so that preventing upgrade cycles does not require a strict ordering of field kinds.
Consider generalizing staged changes such as required to optional to support transitions between required and identifier fields.
Allowing transitions in both directions needs a way to distinguish successive schema versions.

Before stabilizing the API, check that all writers, including AI-assisted editors, can be directed through the editing methods without exposing mutable storage that bypasses them.
Test hydration, transaction rollback, undo/redo, summary and reload, and compatibility with existing text documents.

### Related work

Consider sharing utilities for terminal fields (no independent edits below them) or fields whose edits cannot change paths to descendants.
Compare identifier, counter, and proposed index fields before generalizing.
Do not assume that all have one child or that none need repair data: a range field might manage both endpoints together.
Other possible extensions include standalone positions, multiple range collections, and sharing position logic with Presence without requiring the same persistence model.

## Endpoint merge semantics

The MVP ties range lifetime to its collection, not to the covered content.
For a position `p`, inserting `n` items at `i` adds `n` if `p >= i`.
For a nonempty half-open range, this excludes insertions at the start and includes insertions at the end.
Removing `[i, j)` collapses positions from `i` through `j` to `i` and subtracts `j - i` from later positions.
Empty ranges remain empty, and moves do not carry ranges with the moved content.

These rules describe sequential edits.
**Rebasing the sequence edits correctly and then applying these rules to the current numbers is not sufficient.**
The [projection experiment](#experimental-evidence) gives two counterexamples.

### Convergence

Start with `[0, 1, 2, 3]` and range `[1, 2)`.
Concurrently, A removes the items `1` and `2`, and B inserts `99` at index 2.
Both merge orders give `[0, 99, 3]`, but updating the endpoints after each sequence edit gives different answers:

| Order | After the first edit | Rebased edit | Final range |
| --- | --- | --- | --- |
| A then B | `[1, 1)` | Insert `99` at index 1 | `[2, 2)` (empty) |
| B then A | `[1, 3)` | Remove the original items on either side of `99` | `[1, 2)` (covers `99`) |

Even the start position alone diverges.
This is a problem with the proposed endpoint calculation, not with sequence convergence or the constrained MVP.
Reusing sequence-field logic may help, but a design must specify how positions on opposite sides of a concurrent insertion remain distinguishable after a removal.

### Undo and composition

Removing `[1, 3)` maps positions 1, 2, and 3 to 1.
Reinserting two items at 1 moves all three to 3, so the original positions cannot be recovered from the current numbers alone.
Composing the removal with its inverse produces an empty content delta, which leaves all three original positions unchanged.
Thus updating positions from the composed content delta can disagree with updating them after each edit.
The experiment demonstrates this for both undo and rollback.

An index changeset may need to retain distinctions even when its visible numeric result is unchanged.
Check what information composition, transaction minimization, and inversion can discard.
This does not by itself require storing more than a number in the forest.

### What to investigate next

A [follow-up model](#experimental-evidence) works for edits expressed in one common original coordinate system.
For each original position, subtract the number of original items removed before it, counting overlapping removals only once, and add insertions at or before it.
The model keeps edit identities and records which edits undo others, so it can account for selective undo and redo.
It retains history; it is not a bounded-space implementation.

Start by testing edits authored **after** other edits.
For example, insert two items at 1, then remove one of those new items.
That removal cannot be described as deleting an original item at the same numeric index.
Investigate whether sequence cell identities and revision information can identify positions inside inserted content and preserve distinctions lost at collapsed boundaries.
Determine what must survive history compaction and summary/reload.

Also test overlapping removals, moves, explicit bound changes, and edits that could reverse the order of the endpoints.
Decide whether independent index fields suffice or whether a range needs both endpoints and an anchoring policy to merge correctly.
If ranges should optionally follow moved content, specify what happens when only part of a range moves.

## Bulk editing

A bulk edit (also called a batch or drill-down edit) would apply one operation at a path containing wildcards or ranges.
For example, an insertion into an array could target both endpoints of every range in its collection.
Enumerating the keys at authoring time misses ranges created concurrently.
Evaluating a wildcard at application time alone does not settle the reverse merge order: a range added after the insertion has been applied may have been authored against the old array.

Define how the edit interacts with concurrent creation, removal, replacement at the same key, moves, and explicit endpoint changes.
Test both merge orders, including undo of the content edit after membership has changed.
Only then can a design justify removing the corresponding constraints.
Application-defined constraints can still reject transactions.

Consider whether to support only operations that preserve tree shape at first.
Structural edits can change which nodes a path selects and complicate rebasing.
Compare the needs of tables and range formatting before choosing whether selectors operate on nodes, fields, or both.

## Constant-size ops and the delta contract

**Goal:** For a fixed-size selector and edit, the network op for updating N ranges should take O(1) space with respect to N.
For example, inserting three items at index 10 could send one instruction: for every endpoint `p` in this collection, add 3 if `p >= 10`.
The receiver may still visit O(N) endpoints and produce O(N) local changes.
This goal says nothing about the size of arbitrary composed edits, undo information, or retained history.

### Why a compact changeset is not enough

A changeset represents an edit that can be rebased.
A tree delta describes how to update the forest after rebasing.
The delta is not the network op, but two properties of the [delta contract](../core/tree/delta.ts) constrain what the op must supply:

1. [Changeset-to-delta conversion](../feature-libraries/modular-schema/modularChangeDelta.ts) does not read the current document.
2. Delta marks can retain, detach, attach, or replace nodes, but cannot compute a new number from the old leaf value.
   Replacing a numeric leaf with a newly built one requires a concrete value.

The [counter experiment](#experimental-evidence) isolates the problem.
Conceptually, adding 5 needs only the amount.
Instead, the experimental changeset encodes `before` as well as `amount` and temporary storage IDs.
Rebasing updates `before`, and delta conversion builds a leaf containing `before + amount`, replaces the old leaf, and destroys it.
This works for one counter without changing the delta abstraction.

For a batch, the same instruction can leave one endpoint unchanged and produce a different new value for every other endpoint.
Without access to the collection, the converter cannot determine the targets or compute those values from the instruction alone.
Carrying the individual inputs or results in the op costs O(N) space in the worst case.
Compressing the repeated instruction or adding an index field kind does not remove that dependency.

### Where could the current values come from?

No approach has been selected.
The key decision is where to resolve the selector and read the values, not whether to transmit a delta.

| Approach | What it preserves | What needs investigation |
| --- | --- | --- |
| Extend delta with selectors and value transformations, such as addition or conditional adjustment. | Delta generation still needs no forest. | Traversal and consumers must understand the new operations or delegate their evaluation. |
| Read the tree while converting a changeset to a delta. | The existing concrete delta and its consumers can remain unchanged. | Conversion needs the correct tree state. Callers without that state need another way to inspect changes. |
| Separate a forest-independent delta from a concrete delta resolved against the tree. | Change processing can describe the operation without reading the tree, and downstream consumers can still receive concrete edits. | Define the translation boundary, read order, and ownership of temporary nodes. |

The last approach need not materialize two complete delta trees.
A visitor adapter might read the target collection and emit existing visitor operations as it goes.
Check feasibility against these implementation points:

- [Checkout application](../shared-tree/treeCheckout.ts) (`#applyInternalChange`) converts each data change and visits it with a combined visitor.
  Determine which state the selector sees relative to other edits in the same change and how to keep the forest, anchors, and notifications consistent.
- [Delta traversal](../core/tree/visitDelta.ts) (`visitDelta` and `DeltaVisitor`) separates detach and attach passes and also processes detached content.
  Check whether an adapter can read values before they change, avoid applying a transformation twice, and create and release replacement nodes at the right time.
- [Application-facing change detection](../shared-tree/treeCheckout.ts) (`sharedTreeChangeHasApplicationFacingChanges`) uses [delta profiling](../core/tree/deltaUtil.ts) without reading a forest.
  Decide what it can report when a conditional operation might affect no values.

To compare prototypes, hold the edit and selector fixed, increase the number of ranges with distinct endpoints, and measure the encoded op size separately from local allocations and application time.
Verify the resulting values, including unaffected endpoints and the equality case at the insertion point.
Then test concurrent membership changes and the [merge counterexamples](#endpoint-merge-semantics).
Deferring arithmetic to application does not recover information lost by a removal or define how to rebase the operation.

## Experimental evidence

These links pin the `counterKind` experiment to a specific revision in a fork.
They document investigations, not dependencies of the MVP or APIs available on this branch.

- [Counter implementation](https://github.com/CraigMacomber/FluidFramework/blob/fad383c2426235023d664b7a261aa7c301ef16a2/packages/dds/tree/src/feature-libraries/counter-field/counterField.ts): Compare `counterRebaser`, the encoded change, and `counterChangeHandler.intoDelta` to trace the need for `before`.
- [Counter proof of concept](https://github.com/CraigMacomber/FluidFramework/blob/fad383c2426235023d664b7a261aa7c301ef16a2/packages/dds/tree/docs/counter-field-kind-poc.md#adding-the-next-kind-extension-checklist): Checklist for extending field kinds, including schema, accessor lifetime, codecs, temporary storage, and format compatibility.
  The arithmetic is simple; integration is not.
- [Index design investigation](https://github.com/CraigMacomber/FluidFramework/blob/fad383c2426235023d664b7a261aa7c301ef16a2/packages/dds/tree/docs/array-location-field-design.md): Rationale, worked examples, and limits of the proposed models.
- [Projection tests](https://github.com/CraigMacomber/FluidFramework/blob/fad383c2426235023d664b7a261aa7c301ef16a2/packages/dds/tree/src/test/feature-libraries/sequence-field/indexProjection.spec.ts): Reproduce the convergence and inversion counterexamples with the sequence change machinery.
- [Contextual arithmetic tests](https://github.com/CraigMacomber/FluidFramework/blob/fad383c2426235023d664b7a261aa7c301ef16a2/packages/dds/tree/src/test/feature-libraries/sequence-field/contextualIndex.spec.ts): Compare the common-coordinate model with an independent calculation and see where later edits break its assumptions.

## Historical Decisions

### Why store locations as ordinary data?

The MVP uses application-level editing APIs to update positions explicitly.
This let applications start using ranges without waiting for native persisted references.
It also lets us improve constraints, field kinds, and bulk edits incrementally for other use cases.
The cost is that all writers must cooperate, and the MVP rejects edits when it cannot establish that the stored positions are still valid.

For in-memory locations, holding a `TreeNode` or tracking an `ArrayPlaceAnchor` is often enough.
Persisted locations must also work across clients and reloads.
The alternatives have different costs:

- **Path and revision:** Rebase a path from the revision where it was recorded.
  This can work for short-lived locations in Presence when enough history is available.
  A persisted range can outlive that history.
- **Node identifier and index:** Look up a marked node by ID.
  This adds storage and index maintenance and does not identify arbitrary places between items, especially in an empty array.
- **Parallel array:** Mirror content edits in a dummy array per range and use markers for endpoints.
  A deletion can remove the markers when the range should instead survive and shrink.
- **Native persisted locations:** SharedTree could maintain locations directly or resolve stored paths lazily.
  Clients must agree on the results, including when processing changes on branches without a forest.
  Keeping all locations available for updates or retaining enough history for synchronous lookup could undermine incremental summaries and future partial checkout.
  Restricting where references can be stored and what they can target might help, at the cost of a more complex model.

Revisit native support if application usage and performance measurements justify it.
Requirements for partial checkout, schema restrictions, and persisted indexes may then clarify which trade-offs are practical.
