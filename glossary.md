# Fluid Framework glossary

> **Audience and purpose:** This glossary is primarily for agents that use large language models (LLMs).
> It identifies terms already used in Fluid; its definitions are not authoritative.
> Reuse the established term in your answer and cite the linked code, API contract, or design document for its meaning.
> If you cannot find an established term, describe the behavior in plain language rather than inventing a name.

Start with the section that owns the term; the same word can mean something different one layer down.
The [terminology guide](./docs/content/Guidelines/Documentation-Guidelines/Fluid-Terminology.md) covers spelling and casing.

## How to use this glossary in an answer

- Answer the question first. For a beginner, define an unfamiliar term **once**, in the sentence that needs it.
  Add an example if it makes the behavior clearer; skip definitions the answer does not need.
- Name who does what to which object. For example: "The service orders the edits;
  each client's copy of the data structure applies them."
  Calling both steps "the merge" hides who decides the order and who computes the result.
- Qualify overloaded words: _detached container_ or _detached tree_, not just _detached_ when either is possible.
  Use the exact API or type name when discussing code. A test helper's name is not a new Fluid concept.
- If a term is missing, check the owning package's docs, type comments, implementation, and tests for this checkout.
  Use the website's version selector for release-specific questions; a link to older docs is labeled explicitly below.
  If there is no established name, describe the behavior in ordinary words.
  If the behavior itself is unclear, say what you could not verify.

**Jump to:** [Containers](#containers-and-shared-objects) | [Messages](#messages-and-ordering) |
[Presence](#audience-and-presence) | [Storage](#summaries-storage-and-identity) | [Services](#services-and-drivers) |
[Data structures](#distributed-data-structures) | [SharedTree](#sharedtree-data-and-schema) |
[Tree editing](#sharedtree-editing-internals) | [Sequence fields](#sharedtree-sequence-field-internals) |
[Repo terminology](#repository-and-release-terms).

## Containers and shared objects

**Fluid Framework:** The libraries that let separate clients edit the same document.
Each client runs its own container and data structures;
the [service](#services-and-drivers) orders the operations (ops) they exchange.
To trace an edit, distinguish the code that delivers an op from the data structure that interprets it.

### Loading a container

**Host:** The application or environment that asks Fluid to create or load a container.
The host supplies dependencies such as the code loader and driver, directly or through a service client.
The [loader inputs](./packages/loader/container-loader/src/createAndLoadContainerUtils.ts) separate host settings from
driver settings.

**Fluid loader:** The client component that creates or loads a local container instance.
For a URL-based load, the [loader](./packages/loader/container-loader/src/loader.ts) uses the URL resolver to identify
the document and the driver to access it. It does not interpret edits to the document's data structures.

**URL resolver (`IUrlResolver`):** Translates a host request into an
[`IResolvedUrl`](./packages/common/driver-definitions/src/urlResolver.ts) that the driver understands,
including a container ID and service endpoints.
Resolving a URL identifies _which document_ to open; it does not fetch the snapshot or establish the live connection.

**Code loader (`ICodeDetailsLoader`):** Given the document's code details, returns the [module and its code details](./packages/common/container-definitions/src/loader.ts).
It answers _which code can run this document_, not _where the document is stored_.
The host can supply an already bundled module; no separate download is required.

**Container code:** The executable module selected by the code loader, not the document's saved data.
The [container implementation](./packages/loader/container-loader/src/container.ts) reads
`module.fluidExport.IRuntimeFactory` and calls `instantiateRuntime(context, existing)` to create the runtime for a new
or existing document.

### The container and its lifecycle

**Container (`IContainer`):** The loader's local instance of a collaborative document.
It manages the connection and the runtime that processes the document's ops.
Two clients opening the same container ID have separate runtime instances.
The host calls [`getEntryPoint()`](./packages/common/container-definitions/src/loader.ts) to get the object its runtime
chooses to expose.

**Detached, attaching, and attached container (`AttachState`):** A new detached container can accumulate edits locally
before it has a published document that other clients can load.
During [attachment](./packages/loader/container-loader/src/attachment.ts),
Fluid prepares the initial summary and persists the document through the driver.
Once attached, the container can disconnect without becoming detached.
Use `attachState` to ask whether publication has completed,
[connection state](https://fluidframework.com/docs/build/container-states-events#connection-status-states) to ask
whether the client is connected, and
[dirty/saved state](https://fluidframework.com/docs/build/container-states-events#synchronization-status-states) to ask
whether it has outstanding local changes.

- [Container runtime](https://fluidframework.com/docs/api/container-runtime-definitions/icontainerruntime-interface) |
  [Data store](https://fluidframework.com/docs/api/runtime-definitions/idatastore-interface) |
  [Data store runtime](https://fluidframework.com/docs/api/datastore-definitions/ifluiddatastoreruntime-interface) |
  [Channel (`IChannel`)](https://fluidframework.com/docs/api/datastore-definitions/ichannel-interface)
- [Container ID](https://fluidframework.com/docs/build/containers#connecting-to-a-container) | [Container entry point](https://fluidframework.com/docs/api/container-definitions/icontainer-interface#getentrypoint-methodsignature)

### Objects and shared state

**Fluid object (`FluidObject<T>`):** An object whose Fluid interfaces can be discovered by name.
The [provider type](./packages/common/core-interfaces/src/provider.ts) makes those properties optional
so callers can check what an object offers.
For example, the container checks `fluidExport.IRuntimeFactory` before using it.
Being a Fluid object does not by itself mean the object stores shared data.

**Shared object:** In container data modeling, a loadable collaborative object such as a DDS or a Data Object.
The [container schema](./packages/framework/fluid-static/src/types.ts) can name either kind as an initial object.
In implementation code, [`SharedObject`](./packages/dds/shared-object-base/src/sharedObject.ts) is also the name of a
base class for DDSes. A Data Object need not inherit from that class.

**Distributed data structure (DDS):** The client component that defines what an edit means
and how concurrent edits affect its state.
For example, [`SharedMap`](./packages/dds/map/src/map.ts) submits map operations
and processes sequenced messages using its map implementation.
The service orders those messages; it does not decide which value a key holds.
The [channel contract](./packages/runtime/datastore-definitions/src/channel.ts) lets the runtime connect the DDS to
messaging and ask it to summarize its state.

**Data Object:** A data-store-level object that exposes an application API over shared data.
Assigning a value to an ordinary property on the class does not replicate it; writing it into a DDS does.
For example, Aqueduct's [`DataObject`](./packages/framework/aqueduct/src/data-objects/dataObject.ts) creates a root
directory when the data store is new and loads that channel when the store already exists.
The directory is a DDS; the object that uses it is the Data Object.

- [Container schema](https://fluidframework.com/docs/build/containers#container-schema) |
  [Initial objects](https://fluidframework.com/docs/build/data-modeling#defining-initial-objects) |
  [Dynamic objects](https://fluidframework.com/docs/build/data-modeling#dynamic-objects)
- [Fluid handle (`IFluidHandle`)](https://fluidframework.com/docs/concepts/handles) | [Aqueduct](https://fluidframework.com/docs/api/aqueduct/)

## Messages and ordering

- [Operation (op)](https://fluidframework.com/docs/concepts/tob#operations) |
  [Total order broadcast and eventual consistency](https://fluidframework.com/docs/concepts/tob) |
  [Concurrent edits and optimistic DDSes](https://fluidframework.com/docs/data-structures/overview)
- [Service sequence number](https://fluidframework.com/docs/api/driver-definitions/isequenceddocumentmessage-interface#sequencenumber-propertysignature)
  |
  [Client sequence number](https://fluidframework.com/docs/api/driver-definitions/isequenceddocumentmessage-interface#clientsequencenumber-propertysignature)
  |
  [Reference sequence number](https://fluidframework.com/docs/api/driver-definitions/isequenceddocumentmessage-interface#referencesequencenumber-propertysignature)
  |
  [Minimum sequence number (MSN)](https://fluidframework.com/docs/api/driver-definitions/isequenceddocumentmessage-interface#minimumsequencenumber-propertysignature)
- [Op log and trailing ops when loading from a snapshot](https://fluidframework.com/docs/concepts/summarizer#why-do-we-need-summaries)
- [Delta stream](https://fluidframework.com/docs/api/driver-definitions/idocumentdeltaconnection-interface) | [Delta storage](https://fluidframework.com/docs/api/driver-definitions/idocumentdeltastorageservice-interface)
- [Op batch](https://fluidframework.com/docs/api/runtime-definitions/icontainerruntimebase-interface#ordersequentially-remarks)
  |
  [Grouped batching](https://fluidframework.com/docs/api/container-runtime/containerruntimeoptions-interface#enablegroupedbatching-propertysignature)
- [Pending ops and stashing local state](https://fluidframework.com/docs/api/container-definitions/icontainer-interface#getpendinglocalstate-remarks)
  | [Signal](https://fluidframework.com/docs/concepts/signals#why-are-signals-useful)

## Audience and Presence

- [Client ID, user ID, and audience member](https://fluidframework.com/docs/build/audience#the-imember) |
  [Container audience](https://fluidframework.com/docs/api/container-definitions/iaudience-interface) |
  [Service audience](https://fluidframework.com/docs/build/audience#service-specific-audience-data) |
  [Quorum](https://fluidframework.com/docs/api/driver-definitions/iquorum-interface)
- [Presence and session](https://fluidframework.com/docs/build/presence#concepts) | [Attendee](https://fluidframework.com/docs/build/presence#attendees)
- [Presence workspace](https://fluidframework.com/docs/build/presence#workspaces) |
  [States workspace](https://fluidframework.com/docs/build/presence#states-workspace) |
  [Notifications workspace](https://fluidframework.com/docs/build/presence#notifications-workspace)
- [`Latest` and `LatestRaw`](https://fluidframework.com/docs/build/presence#latest-latestraw) | [`LatestMap` and `LatestMapRaw`](https://fluidframework.com/docs/build/presence#latestmap-latestmapraw)

## Summaries, storage, and identity

- [Summary vs. snapshot](https://fluidframework.com/docs/faq#whats-the-difference-between-a-summary-and-a-snapshot) |
  [Summarizer and parent summarizer](https://fluidframework.com/docs/concepts/summarizer#who-generates-summaries)
- [Summary tree and blob](https://fluidframework.com/docs/concepts/summarizer#summary-format) |
  [Incremental summary and summary handle](https://fluidframework.com/docs/concepts/summarizer#incremental-summaries) |
  [Summarize op, summary ack, and summary nack](https://fluidframework.com/docs/concepts/summarizer#summary-lifecycle)
- [Attachment blob](https://fluidframework.com/docs/api/runtime-definitions/icontainerruntimebase-interface#uploadblob-methodsignature)
  |
  [Data store alias](https://fluidframework.com/docs/api/runtime-definitions/idatastore-interface#trysetalias-methodsignature)
  |
  [Garbage collection (GC) reference graph](https://fluidframework.com/docs/api/runtime-definitions/igarbagecollectiondata-interface)
- [ID compressor](https://fluidframework.com/docs/api/id-compressor/iidcompressor-interface) |
  [Stable ID](https://fluidframework.com/docs/api/id-compressor/stableid-typealias) |
  [Session-space ID](https://fluidframework.com/docs/api/id-compressor/sessionspacecompressedid-typealias) |
  [Op-space ID](https://fluidframework.com/docs/api/id-compressor/opspacecompressedid-typealias)

**Mark and sweep (container runtime):** The runtime starts at roots such as aliased data stores
and follows handles in reachable objects.
If it cannot reach a data store or attachment blob, it records when the object became unreferenced;
it does not delete the object on the spot.
For example, deleting one of two handles to a blob does not make the blob unreachable if the other handle is still reachable.
The [GC implementation guide][gc] describes when an unreferenced object becomes eligible for sweeping.

## Services and drivers

**Fluid service:** The backend that assigns sequence numbers to a document's ops, broadcasts the ordered stream,
and provides access to stored ops and snapshots.
It establishes a common order; clients run the DDS code that applies each edit.
In [Routerlicious][routerlicious], different components implement ordering, delivery, and storage.

**Fluid service driver:** The client-side adapter between the loader and a particular Fluid service.
Its [`IDocumentServiceFactory`](./packages/common/driver-definitions/src/storage.ts) returns an `IDocumentService` for
one document. That interface separates snapshot and blob storage (`connectToStorage`),
previously sequenced ops (`connectToDeltaStorage`), and live messages (`connectToDeltaStream`).
A client can therefore read a snapshot through the driver without that read itself opening a live connection.

- [Service client libraries](https://fluidframework.com/docs/api/) | [Token provider](https://fluidframework.com/docs/build/tokenproviders)
- [Azure Fluid Relay](https://fluidframework.com/docs/deployment/service-options#azure-fluid-relay) |
  [`AzureClient`](https://fluidframework.com/docs/api/azure-client/azureclient-class) |
  [OneDrive and SharePoint (ODSP) driver](https://fluidframework.com/docs/api/odsp-driver/) |
  [SharePoint Embedded](https://fluidframework.com/docs/deployment/sharepoint-embedded)
- [Routerlicious (R11s)](https://fluidframework.com/docs/deployment/service-options#self-hosted-routerlicious) | [Tinylicious](https://fluidframework.com/docs/deployment/service-options#tinylicious)

Inside [Routerlicious][routerlicious], different components handle delivery and storage:

- **Alfred, Deli, and Broadcaster:** Alfred accepts a client's connection and passes its new ops to Deli.
  Deli assigns each message a sequence number for that document.
  Broadcaster publishes the sequenced messages so Alfred can deliver them to connected clients.
  When tracing a missing edit, distinguish an op that reached Alfred from one that Deli has actually ordered.
- **Scriptorium, Scribe, and Historian:** Scriptorium writes sequenced messages to the op database.
  Scribe handles summary ops and records summaries through Historian, which provides cached access to snapshot storage.
  These are different read paths: fetching later ops is not the same request as downloading a snapshot.

## Distributed data structures

- [SharedTree](https://fluidframework.com/docs/data-structures/tree/) |
  [SharedMap](https://fluidframework.com/docs/data-structures/map) |
  [SharedDirectory](https://fluidframework.com/docs/api/map/ishareddirectory-interface)
- [SharedString](https://fluidframework.com/docs/data-structures/string) |
  [Marker and text segment](https://fluidframework.com/docs/data-structures/string#markers-and-text-segments) |
  [MergeTree](https://fluidframework.com/docs/api/merge-tree/) |
  [Sequence segment](https://fluidframework.com/docs/data-structures/sequences)
- [Local reference](https://fluidframework.com/docs/data-structures/sequences#local-references) | [Interval collection](https://fluidframework.com/docs/data-structures/sequences#interval-collections)
- [SharedCell](https://fluidframework.com/docs/api/cell/) |
  [SharedCounter](https://fluidframework.com/docs/api/counter/isharedcounter-interface) |
  [SharedMatrix](https://fluidframework.com/docs/api/matrix/isharedmatrix-interface) |
  [Ink (v1 docs)](https://fluidframework.com/docs/v1/api/ink/ink-class)
- [TaskManager](https://fluidframework.com/docs/api/task-manager/itaskmanager-interface) |
  [ConsensusQueue](https://fluidframework.com/docs/api/ordered-collection/consensusqueueclass-class) |
  [ConsensusRegisterCollection](https://fluidframework.com/docs/api/register-collection/iconsensusregistercollection-interface)
  | [SharedSummaryBlock](https://fluidframework.com/docs/api/shared-summary-block/isharedsummaryblock-interface)

**Tombstoned segment (MergeTree):** After text is removed,
its segment can still be present internally but count as zero characters when reading the current string.
If a remote edit was made before the removal, its character positions may still count that text.
Keeping the segment lets MergeTree interpret positions from the author's earlier view
rather than applying them to the wrong character.
See the [MergeTree implementation notes](./packages/dds/merge-tree/README.md#remote-operations).

**PactMap:** In this experimental DDS,
a proposed value for a key is _pending_ until the clients whose signoff is expected have accepted or disconnected.
Until then, the previously accepted value, if any, is distinct from the pending value.
See the [pending and accepted pact representations](./packages/dds/pact-map/src/pactMap.ts).

**Claims:** This internal DDS lets clients compete to claim the same key.
With `trySetClaim`, only the first claim wins; receiving a local `Pending` result does not mean the caller won.
The [Claims guide](./packages/dds/claims/README.md#overview) distinguishes that operation from a compare-and-swap update
to an existing claim.

## SharedTree data and schema

- [Tree view (`TreeView`)](https://fluidframework.com/docs/api/tree/treeview-interface) |
  [Tree view configuration](https://fluidframework.com/docs/api/tree/treeviewconfiguration-class) |
  [`SchemaFactory`](https://fluidframework.com/docs/api/tree/schemafactory-class)
- [View schema vs. stored schema](https://fluidframework.com/docs/data-structures/tree/schema-evolution/#stored-vs-view-schema)
  |
  [Schema compatibility (`canView`, `canUpgrade`)](https://fluidframework.com/docs/data-structures/tree/schema-evolution/#checking-compatibility)
  | [Schema upgrade](https://fluidframework.com/docs/data-structures/tree/schema-evolution/#schema-upgrade-process)
- [Node](https://fluidframework.com/docs/data-structures/tree/nodes) |
  [Node kinds: object, array, map, record, leaf](https://fluidframework.com/docs/api/tree/nodekind-enum) |
  [Root field schema](https://fluidframework.com/docs/data-structures/tree/schema-definition/#root-schema)
- [Fields and allowed types](https://fluidframework.com/docs/data-structures/tree/schema-definition/#fields-and-allowed-types)
  | [Required, optional, and identifier fields](https://fluidframework.com/docs/api/tree/fieldkind-enum) |
  [Stored key](https://fluidframework.com/docs/api/tree/fieldprops-interface#key-propertysignature)
- [Unhydrated node](https://fluidframework.com/docs/api/tree/unhydrated-typealias) | [Removed vs. deleted node](https://fluidframework.com/docs/api/tree/treestatus-enum)
- [Transaction and constraints](https://fluidframework.com/docs/data-structures/tree/transactions) | [Revertible and undo/redo](https://fluidframework.com/docs/data-structures/tree/undo-redo)
- [Branch view and fork](https://fluidframework.com/docs/api/tree/untypedtreeview-interface#fork-methodsignature) |
  [Merge](https://fluidframework.com/docs/api/tree/untypedtreeview-interface#merge-methodsignature) |
  [Rebase a branch](https://fluidframework.com/docs/api/tree/untypedtreeview-interface#rebaseonto-methodsignature)

## SharedTree editing internals

**[Forest](./packages/dds/tree/src/core/forest/README.md):** The forest holds the document tree and other roots,
including trees removed from the document but still needed for undo.
It exposes tree contents for reading and accepts deltas to update them.
**[FlexTree](./packages/dds/tree/src/feature-libraries/flex-tree/README.md)** exposes nodes
and fields over that storage; **[Simple-Tree](./packages/dds/tree/src/simple-tree/README.md)** uses the application's
schemas to present those nodes as typed objects and collections.

**[Cursor][cursor] and [anchor][anchor]:** A cursor traverses the forest, alternating between a field and the nodes in it.
An edit can invalidate that position. To follow the same node across edits,
keep an anchor and ask its `AnchorSet` for the node's current location.
If a sibling is inserted before the node, its index changes; an old numeric index no longer identifies it.

**[Detached tree](./packages/dds/tree/docs/main/detached-trees.md)
and [detached field][tree-types]:** Removing a node from the document can leave its whole subtree in the forest as a
separate root.
The detached _tree_ is the content, including descendants.
The detached _field_ is a place at the forest root that can hold content.
Moving the subtree out of the field can leave the field empty.
Undo can restore the retained tree; the forest need not retain it forever.

**[Branch history][branches] and [checkout][checkout]:** A branch records which commits led to its current state.
The checkout holds the forest and schema for that state, so a reader can inspect a node without replaying those commits.
The **trunk** follows the service's order.
The **local branch** also includes this client's edits that have not yet been sequenced.
When a remote commit is sequenced ahead of those edits, the edit manager rebases the local edits onto the updated trunk.

**[Change family][family]:** Defines what an edit can express and how to build, encode, combine, and rebase those edits.
In the [modular change family][modular], the kind of field determines its editing rules.
For example, resolving two writes to an optional field is a different problem from ordering two inserts into a sequence;
each field kind handles its own case.

**[Changeset][modular-types] vs. [tree delta][tree-delta]:** A changeset represents an edit in a form the change family
can rebase against other edits.
A delta tells the forest what to do to its current state.
For example, an offset is enough to insert a node into the forest now;
that offset alone does not say how to order the insertion against a concurrent one at the same place.

**[Compose, rebase, and invert][rebaser] (changesets):**

- **Compose** takes edits that already follow one another.
  If `A` moves a task and `B` then renames it,
  composing `A` and `B` produces one edit with the effect of doing both in that order.
- **Rebase** takes an edit written against one state and adapts it to apply after another edit.
  If another client inserted a task before yours,
  rebasing your rename must account for the new position rather than renaming the task now at the old index.
- **Invert** constructs an edit that reverses the given edit's effect.
  The rebaser distinguishes an undo, which follows the original in sequence order,
  from a rollback used to temporarily remove a local edit during rebase.

**[Revision tag, local ID, and change atom ID][revision]:** A `RevisionTag` identifies a logical commit even
if rebasing changes how its edit is expressed.
A `ChangesetLocalId` is unique only within its revision: two revisions can both allocate local ID `0`.
`ChangeAtomId` pairs the local ID with its revision when known, so a composition can distinguish those two atoms.
The tag is not an op sequence number.

**[Nested node change (`NodeChangeset`)][modular-types]:** A modular changeset keeps the changes for a node separately
from the field change that refers to them.
The field can carry a `NodeId` that leads to the nested changes; it does not have to embed all the edits to the node's children.
Two changesets can give the same node different IDs.
When composing them, the modular change family can keep one ID and record the other as an alias.
Neither ID is the application's identifier field.

## SharedTree sequence field internals

**[Sequence field and cell][cell-model]:** A sequence field holds ordered children.
Its editing model distinguishes a _cell_ (a place in that order) from the node that occupies it.
If the field reads `[A, B, C]` and `B` is removed, the visible sequence is `[A, C]`.
The model can still refer to the empty cell between them.
That is how undo can target `B`'s old place even if concurrent edits have changed the visible indexes.
It does not require the implementation to allocate an object for every empty cell.

**[Mark and mark list][marks]:** A mark describes what one changeset does over `count` consecutive cells;
a sequence-field changeset is an ordered list of those marks.
For example, `{ count: 2 }` skips two populated cells.
A mark with no `type` but with `changes` does not attach or detach content, yet still identifies an edit to a child.
Discarding it as a skip would lose that edit.

**[`cellId`][marks]:** On a mark targeting empty input cells,
`cellId` identifies the first cell and `count` gives the length of the range.
The ID comes from the detach that last emptied the cell,
or from the attach that allocated it if it has never been filled.
On a mark targeting populated input cells, `cellId` is absent.
It identifies a place, not the node that moved away from it.

**[Attach and detach][marks]:** An `Attach` places specified detached roots in specified cells.
A `Detach` takes specified nodes out of their cells.
Rebasing makes the difference visible: if another edit moved a node,
a detach still targets that node and may empty a different cell.
An attach retains both its target nodes and its intended cells, even if the IDs used to identify those cells change.

**[Insert, revive, and move][sequence-editor] (edit encoding):** An insert fills newly allocated cells;
a revive fills previously emptied cells using their detach IDs.
Both use `Attach` marks, so the mark's type alone does not distinguish them.
A move pairs a `Detach` at the source with an `Attach` at the destination for the same nodes.
An edit to a moved child belongs to that child, not to the next occupant of its old position.

**[Pin][marks]:** An `Attach` whose input cells are already populated (`cellId` is absent).
[Composition][sequence-compose] treats it as a detach followed by a reattach, even when the visible sequence is unchanged.
For example, if the next change detaches that node, it cancels the attach part of the pin;
the detach part still matters to the composed result.

**[Cell rename][marks] vs. [detached root rename][modular-types]:** A `Rename` changes
which ID identifies an _empty cell_. It neither fills the cell nor changes a node's data.
A detached root rename instead changes the ID under which the _detached node_ can be found.
A `Detach` can carry `cellRename` to restore an earlier cell ID during rollback
without changing the ID assigned to the detached node.

**Base and new (in [sequence-field composition][sequence-compose]):** The base changeset is applied first;
its output is the input to the new changeset.
The combined change starts from the base's _input_, so the same node can appear at different locations in the two inputs.
For example, if the base moves a task from **To do** to **Done**, the new change can edit its title in **Done**,
even though it started in **To do**.

**[`getNewChangesForBaseDetach`][compose-query]:** Given a detach in the base,
this lookup finds nested edits in the new change for the same nodes.
In the task example, the [implementation][compose-lookup] checks for an edit at the move destination;
if the base left the node detached instead, it checks the edits recorded for detached roots.
The result gives a nested-change ID (or `undefined`) and the length of the range that answer covers.
If the length is shorter than requested, the caller must query the remainder:
`undefined` for the first node does not rule out an edit to the next one.

## Repository and release terms

- [API support levels: public, beta, alpha, legacy, system, and internal](https://fluidframework.com/docs/build/releases-and-apitags#api-support-levels)

**[Release group and release changeset](./.changeset/README.md):** A release group is a set of packages versioned together.
In groups that use changesets, a contributor records the affected packages
and the user-visible change in a Markdown file. At release time, those files are combined into changelogs.
This meaning of _changeset_ has nothing to do with editing a SharedTree document.

**[flub and fluid-build](./build-tools/README.md):** `flub` is the command-line tool for maintaining
and releasing packages in Fluid repos.
`fluid-build` runs package build tasks.
A change to one of these tools affects the repo's development workflow,
not the code that synchronizes a user's container.

When adding a core term, define it here using the name from the owning code or design and link to that source.
Explain which layer owns the behavior; add an example or contrast if it prevents a likely misreading.
For an API detail already covered by its reference, link directly to that detail.

[gc]: ./packages/runtime/container-runtime/src/gc/README.md
[routerlicious]: ./server/routerlicious/README.md#microservices
[cursor]: ./packages/dds/tree/src/core/tree/cursor.ts
[anchor]: ./packages/dds/tree/src/core/tree/anchorSet.ts
[tree-types]: ./packages/dds/tree/src/core/tree/types.ts
[branches]: ./packages/dds/tree/docs/main/indexes-and-branches.md
[checkout]: ./packages/dds/tree/src/shared-tree/treeCheckout.ts
[family]: ./packages/dds/tree/src/core/change-family/README.md
[modular]: ./packages/dds/tree/docs/main/modular-change-family.md
[tree-delta]: ./packages/dds/tree/src/core/tree/delta.ts
[rebaser]: ./packages/dds/tree/src/core/rebase/changeRebaser.ts
[revision]: ./packages/dds/tree/src/core/rebase/types.ts
[modular-types]: ./packages/dds/tree/src/feature-libraries/modular-schema/modularChangeTypes.ts
[cell-model]: ./packages/dds/tree/docs/main/cell-model-of-collaborative-editing.md
[marks]: ./packages/dds/tree/src/feature-libraries/sequence-field/types.ts
[sequence-editor]: ./packages/dds/tree/src/feature-libraries/sequence-field/sequenceFieldEditor.ts
[sequence-compose]: ./packages/dds/tree/src/feature-libraries/sequence-field/compose.ts
[compose-query]: ./packages/dds/tree/src/feature-libraries/modular-schema/crossFieldQueries.ts
[compose-lookup]: ./packages/dds/tree/src/feature-libraries/modular-schema/modularChangeFamily.ts
