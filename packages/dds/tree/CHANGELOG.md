# @fluidframework/tree

## 3.17.0

### Minor Changes

#### Fix reads that returned a fork's root before it was merged ([#28912](https://github.com/microsoft/FluidFramework/pull/28912)) [66de5cad7c9](https://github.com/microsoft/FluidFramework/commit/66de5cad7c9d1f5662298204c37b18641acc6694)

When using `ForestTypeOptimized`, reading the original view's root could return a value set only on a fork.
For example, this could happen if you forked the view, ran a transaction on the original with a `nodeInDocument` precondition but no edits, and then replaced the fork's root.

#### Preserve stored schema declarations when copying ([#28941](https://github.com/microsoft/FluidFramework/pull/28941)) [03d2257e112](https://github.com/microsoft/FluidFramework/commit/03d2257e112b5938d1c389fd43786d98096e7a8b)

Stored simple-schema copying preserves all supplied definitions, including definitions that can describe detached content even when unreachable from the root.
It also preserves allowed-type references without definitions, which permit no nodes of the missing type, and retains schema versions and persisted metadata.

#### Make SchemaFactory alpha and beta APIs easier to access ([#28535](https://github.com/microsoft/FluidFramework/pull/28535)) [aa777a2b878](https://github.com/microsoft/FluidFramework/commit/aa777a2b8787d7d248568941836c766f313cbb77)

Use `asBeta` and `asAlpha` to access experimental APIs on a factory created with the public `SchemaFactory` constructor.
Both functions return the same factory, preserving its scope and cached schemas.
You can keep using the public API elsewhere without changing the factory declaration.

```typescript
import { SchemaFactory } from "@fluidframework/tree";
import { asBeta } from "@fluidframework/tree/beta";
import { asAlpha } from "@fluidframework/tree/alpha";

const factory = new SchemaFactory("com.example");
const allowedTypes = asBeta(factory).types([factory.string, factory.number]);
class Item extends asAlpha(factory).objectAlpha("Item", {
  value: allowedTypes,
  count: asAlpha(factory).withDefault(factory.required(factory.number), 0),
}) {}
```

#### Dirty tracking and tree indexes now handle document root edits ([#28949](https://github.com/microsoft/FluidFramework/pull/28949)) [c8acb1cc413](https://github.com/microsoft/FluidFramework/commit/c8acb1cc41308a590b04a394795831a18c4902d3)

When you clear or replace the document root, `trackDirtyNodes` marks the old root node as `"moved"` unless it is already marked `"new"` or `"changed"`.
Setting the root to a newly created node marks that node as `"new"`.

Indexes created with `createTreeIndex` also stay current when the root is cleared or replaced.
Changing a node's indexed key before removing it no longer causes an error when SharedTree discards the removed node.

#### Schema compatibility reports differences that do not prevent viewing or upgrading ([#28894](https://github.com/microsoft/FluidFramework/pull/28894)) [65856632d56](https://github.com/microsoft/FluidFramework/commit/65856632d569ce83d6da27604ded0ef778ccab0c)

The new [`SchemaCompatibilityStatusBeta.toleratedDiscrepancies`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#tolerateddiscrepancies-propertysignature) property lists the differences between the view schema and the stored schema that do not prevent viewing or upgrading.
Examples are a [staged node type](https://fluidframework.com/docs/api/fluid-framework/schemafactorybeta-class#staged-property), a [staged optional field](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class#stagedoptional-property), and an [unknown optional field](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature).
[`SchemaCompatibilityStatusBeta.view`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#view-propertysignature) and [`SchemaCompatibilityStatusBeta.upgrade`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#upgrade-propertysignature) do not change: their `incompatibilities` list only the differences that prevent viewing or upgrading.

##### Example

A document has a `Person` with an optional `nickname` field.
The view does not declare `nickname`, but allows unknown optional fields:

```typescript
const sf = new SchemaFactoryBeta("com.example");
class Person extends sf.object(
  "Person",
  { name: sf.string },
  { allowUnknownOptionalFields: true },
) {}

const view = asBeta(
  tree.viewWith(new TreeViewConfiguration({ schema: Person })),
);
const { compatibility } = view;
// `compatibility.view.isCompatible` is true: no difference prevents viewing.
// `compatibility.toleratedDiscrepancies` has one entry for the `nickname` field:
// [{
//   mismatch: "fieldKind",
//   location: { nodeType: "com.example.Person", fieldKey: "nickname" },
//   view: "Forbidden",
//   stored: "Optional",
//   reason: 'Can view field "nickname" of node type "com.example.Person": the view permits no children, but the stored schema permits zero or one child.',
// }]
```

## 3.16.0

### Minor Changes

#### Honor staged upgrade policies when checking schema compatibility ([#28886](https://github.com/microsoft/FluidFramework/pull/28886)) [50b1ad696f2](https://github.com/microsoft/FluidFramework/commit/50b1ad696f2f93c05adfee090c0a11fbe8d4c7d4)

`checkCompatibility` now uses the document configuration's staged upgrade policy to derive its initial stored schema and the client configuration's policy to determine which upgrades are permitted.
Previously, it ignored both policies and used restrictive defaults, which could produce incorrect compatibility results.
The comparison represents a document initialized from the supplied configuration, not its later upgrade history.

#### Add an alternative flow for loading and initializing tree views ([#28821](https://github.com/microsoft/FluidFramework/pull/28821)) [6b3696e4dfd](https://github.com/microsoft/FluidFramework/commit/6b3696e4dfd3da0faad17d0f482494de82982312)

Use `TreeViewAlpha.initializeNew(tree, config, initialContent)` when creating a tree, and `TreeViewAlpha.openExisting(tree, config)` when loading an initialized document.
The first returns the editable view directly.
The second applies a permitted upgrade only when needed and returns either a view or structured diagnostics explaining why viewing the tree isn't possible.

Use `tree.viewWith(config)` if you need to inspect compatibility and decide whether to upgrade yourself.

##### Caller experience

Both of the following examples use the same note schema and a configured Fluid client named `client`.
The container schema identifies the SharedTree; the view configuration describes the note stored in it.
Whether you create or load a note, you get a `NoteDocument` with the open container and the editable view.

```typescript
import {
  SchemaFactory,
  SharedTree,
  TreeViewConfiguration,
  type IFluidContainer,
} from "fluid-framework";
import { TreeViewAlpha } from "@fluidframework/tree/alpha";

const schemaFactory = new SchemaFactory("notes");
class Note extends schemaFactory.object("Note", {
  title: schemaFactory.string,
}) {}
const treeViewConfig = new TreeViewConfiguration({ schema: Note });
const containerSchema = { initialObjects: { tree: SharedTree } } as const;

interface NoteDocument {
  readonly container: IFluidContainer<typeof containerSchema>;
  readonly view: TreeViewAlpha<typeof Note>;
}
```

###### Creating a new document

When creating a container, prefer to initialize its tree before attaching it so other clients cannot open the tree before it is ready.

```typescript
async function createNote(title: string): Promise<NoteDocument> {
  const { container } = await client.createContainer(containerSchema, "2.0.0");
  try {
    const view = TreeViewAlpha.initializeNew(
      container.initialObjects.tree,
      treeViewConfig,
      { title },
    );
    try {
      await container.attach();
    } catch (error) {
      view.dispose();
      throw error;
    }
    return { container, view };
  } catch (error) {
    container.dispose();
    throw error;
  }
}
```

###### Loading an existing document

`loadNote` loads the container by its saved ID, then calls `TreeViewAlpha.openExisting` with the note schema.
If the note is already compatible or a permitted upgrade makes it compatible, the function returns the view in `result.view`.
If neither is possible, `result.canView` is `false` and `result.incompatibilities` explains why.
An uninitialized tree is different: there is no existing note to open, so `openExisting` throws a usage error.

```typescript
async function loadNote(documentId: string): Promise<NoteDocument> {
  const { container } = await client.getContainer(
    documentId,
    containerSchema,
    "2.0.0",
  );
  try {
    const result = TreeViewAlpha.openExisting(
      container.initialObjects.tree,
      treeViewConfig,
    );
    if (!result.canView) {
      throw new Error("This version of the app cannot open the note.", {
        cause: result.incompatibilities,
      });
    }
    return { container, view: result.view };
  } catch (error) {
    container.dispose();
    throw error;
  }
}
```

On success, the caller can read or edit `view.root.title` immediately.
The caller owns the returned view and container and disposes both when it closes the note.

#### Tree views remain usable after initialization rejects invalid content ([#28844](https://github.com/microsoft/FluidFramework/pull/28844)) [f545462d85f](https://github.com/microsoft/FluidFramework/commit/f545462d85fe8a481057aa9dbe9252e552b04bfb)

If [`view.initialize(content)`](https://fluidframework.com/docs/api/fluid-framework/treeview-interface#initialize-methodsignature) rejects content that does not match the schema, you can now correct the content and retry on the same view.
Calling it on an already initialized tree still throws, but leaves the existing content and view usable.

#### Reduced the size of minified client bundles ([#28881](https://github.com/microsoft/FluidFramework/pull/28881)) [892e3171f93](https://github.com/microsoft/FluidFramework/commit/892e3171f936747d99d8906b54d19aba048ad488)

Client packages now use native JavaScript private members for more of their internal state and methods.
This lets minifiers shorten those names without renaming public properties.
The size reduction depends on the application's imports and bundler; no application changes are required.

#### Preserve stored schema versions during application rollbacks ([#28846](https://github.com/microsoft/FluidFramework/pull/28846)) [ca59c926b5e](https://github.com/microsoft/FluidFramework/commit/ca59c926b5ecd48553ce1fe0550b7185c9524de6)

Additive schema upgrades already compose schema changes while preserving previously allowed content.
This change makes schema versions compose as well: SharedTree keeps the highest version for each identifier and retains stored identifiers that the application's configuration omits.
Rolling back the application does not roll back the document's schema versions.

##### Example

The original application uses schema version `1` and allows numbers, with string support staged.
It can handle strings in documents that already allow them, but does not enable strings itself.
A newer release uses version `2` and enables strings.
The application is then rolled back to the original release.
The table follows the same document from creation by the original release, through an upgrade by the newer release, to reopening after rollback:

| Application         | Configured schema version | Stored schema after upgrade | Stored schema version |
| ------------------- | ------------------------- | --------------------------- | --------------------- |
| Original release    | `1`                       | Numbers                     | `1`                   |
| Newer release       | `2`                       | Numbers or strings          | `2`                   |
| Rolled-back release | `1`                       | Numbers or strings          | `2`                   |

The rolled-back application retains this existing document's string support and stored version `2`.
Its staged string support lets it continue to read and write either type.
Calling the upgrade again does not submit another schema change just because the application configures version `1`.

Documents created by the rolled-back release start with numbers only and stored schema version `1`.
Opening these new documents again with the rolled-back release leaves their stored schema and version unchanged.
If the newer release later opens and upgrades one of these documents, it enables string support and stores version `2`.

##### What is allowed

- Rolling back to a configuration with lower or omitted schema versions; the document retains its stored versions.
- Adding allowed content with lower, unchanged, or omitted schema versions.
- Reusing a schema version for additive changes, such as adding allowed types or making required fields optional.
  For example, a release can allow numbers at version `1`, and a later release can add strings while keeping version `1`.
  The shared version does not make these schemas identical; schema compatibility checks still use their allowed content.
- Adding or increasing named versions while retaining the others.
  For example, an existing document stores schema versions `{ A: 2, B: 1 }`.
  If a view configured with `{ A: 1, C: 0 }` makes an additive upgrade, the document stores `{ A: 2, B: 1, C: 0 }`: it keeps the higher `A`, retains the omitted `B`, and adds `C`.

##### What is not allowed

- Removing previously allowed content, even with higher schema versions.
- Reversing a field-kind change in the stored schema without increasing schema versions, even alongside another additive change.
  For example, a version-2 upgrade changes a required string field to an identifier field in the stored schema.
  Rolling back to a compatible version-1 view leaves that stored schema unchanged; opening the document does not restore the required string field or require an upgrade.
  If another change requires a stored-schema upgrade that also restores the required string field, the configuration must use version `3` or higher.
  With version `1` or `2`, `upgradeSchema()` throws instead of applying that upgrade.
- Using lower, unchanged, or omitted versions to authorize non-monotonic structural changes, such as switching between required string and identifier fields.
  For example, a configuration with `{ A: 1, B: 2 }` cannot change a required string field to an identifier field in a document storing `{ A: 2, B: 1 }`.
  Increasing `B` does not compensate for decreasing `A`; a configuration with `{ A: 2, B: 2 }` can authorize this change instead.
- Skipping schema compatibility checks: the upgraded document must still work with the application's view.

For field-kind changes that require a version increase, the configuration must include every stored version identifier without decreasing any value, and must increase at least one value or add an identifier.
The upgrade must save that increase in the document; retaining a higher version already stored in the document does not count as increasing it.

#### Improve position lookup in chunked SharedTree fields ([#28785](https://github.com/microsoft/FluidFramework/pull/28785)) [0f72f25b092](https://github.com/microsoft/FluidFramework/commit/0f72f25b09211b05867e7f066d5d505691258a08)

The optimized SharedTree forest now locates positions in long sequences in logarithmic rather than linear time in the number of chunks.
It maintains indexed chunk lengths and balances chunk groups during edits.

#### Improve editing performance in wide SharedTree fields ([#28785](https://github.com/microsoft/FluidFramework/pull/28785)) [0f72f25b092](https://github.com/microsoft/FluidFramework/commit/0f72f25b09211b05867e7f066d5d505691258a08)

Small insertions and deletions in grouped fields now repair the affected chunk path instead of regrouping boundary fragments across the field.
Unchanged subtrees remain shared when editing a cloned tree.

## 3.15.0

### Minor Changes

#### Import trees that contain unknown optional fields ([#28676](https://github.com/microsoft/FluidFramework/pull/28676)) [1582be0f290](https://github.com/microsoft/FluidFramework/commit/1582be0f2901eb3c90d852922c23d1c8ca67c107)

[`TreeAlpha.importVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#importverbose-methodsignature) now supports [`KeyEncodingOptions.allStoredKeys`](https://fluidframework.com/docs/api/fluid-framework/keyencodingoptions-enum#allstoredkeys-enummember).
Before this change, you could use `allStoredKeys` only for export.
Data that [`TreeAlpha.exportVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#exportverbose-methodsignature) exports with `allStoredKeys` includes [unknown optional fields](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature), and the import could not read them.
Now you can export a tree and import it again without losing data.

To import with `allStoredKeys`, use the new [`TreeImportOptions`](https://fluidframework.com/docs/api/fluid-framework/treeimportoptions-typealias).
Set `keys` to `KeyEncodingOptions.allStoredKeys`.
Set `view` to a view of the document.
The import then uses the stored schema of the view's document.
All of the data must agree with this stored schema, and you can insert the result into that document.
The view must be able to view its document (see [`TreeView.compatibility`](https://fluidframework.com/docs/api/fluid-framework/treeview-interface#compatibility-propertysignature)).
The import must use the same schema objects as the view.
Each node schema in the schema that you give to the import must come from the `TreeViewConfiguration` of the view.
If you give a different schema object that has the same identifier, the import throws an error.
This occurs also if the two schema objects define the same schema.

To find the unknown optional fields in the imported tree, use [`TreeContextAlpha.unknownFieldSchemas`](https://fluidframework.com/docs/api/fluid-framework/treecontextalpha-interface#unknownfieldschemas-propertysignature) of the view.

##### Example

Version 1 of an application defines a `Person` with a `name` field, and allows unknown optional fields:

```typescript
const sf = new SchemaFactoryBeta("com.example");
class Person extends sf.object(
  "Person",
  { name: sf.string },
  { allowUnknownOptionalFields: true },
) {}
```

Version 2 of the application adds an optional `nickname` field to `Person`:

```typescript
class Person extends sf.object(
  "Person",
  { name: sf.string, nickname: sf.optional(sf.string) },
  { allowUnknownOptionalFields: true },
) {}
```

After version 2 upgrades the schema of a document, the `nickname` field is unknown to version 1.
Version 1 can export a `Person`, keep the data outside of the tree, and import it again without losing `nickname`:

```typescript
// In version 1 of the application:
// `importVerbose` needs an alpha view: use `asAlpha` to get one from a `TreeView`.
const view = asAlpha(
  tree.viewWith(new TreeViewConfiguration({ schema: Person })),
);
const person = view.root;
const data = TreeAlpha.exportVerbose(person, {
  keys: KeyEncodingOptions.allStoredKeys,
});
// { type: "com.example.Person", fields: { name: "Alice", nickname: "Al" } }

// Keep `data` outside of the tree, for example in a file.
// ...

// Later, import `data` into the same document:
const copy = TreeAlpha.importVerbose(Person, data, {
  keys: KeyEncodingOptions.allStoredKeys,
  view,
});
view.root = copy; // The copy keeps `nickname`.
```

#### SharedTree preserves the schema of an initialized empty root ([#28826](https://github.com/microsoft/FluidFramework/pull/28826)) [e5a14807d81](https://github.com/microsoft/FluidFramework/commit/e5a14807d816431c267d11ee8072e5da119314b3)

An empty tree is not necessarily a new tree.
Previously, if you initialized a tree with an optional root that allowed no node types, reopening it reported `view.compatibility.canInitialize` as `true`.
A second call to `view.initialize()` could then replace its schema.
Now `canInitialize` is `false`, and a second initialization throws without replacing the schema.

#### SharedTree applies schema upgrades needed to make a view usable ([#28827](https://github.com/microsoft/FluidFramework/pull/28827)) [ddca9a51a39](https://github.com/microsoft/FluidFramework/commit/ddca9a51a3944489db5544c086c729b335b6a478)

Previously, `view.upgradeSchema()` could return successfully while `view.compatibility.canView` remained `false`.
It now applies the permitted schema change needed to make the view usable.

## 3.14.0

### Minor Changes

#### Experimental preview of application-defined schema versions ([#28176](https://github.com/microsoft/FluidFramework/pull/28176)) [7976bb94e4](https://github.com/microsoft/FluidFramework/commit/7976bb94e4bf7c96613c8afb38071df73e7516f1)

As an application evolves, different parts of its schema may change at different times.
Application-defined schema versions describe the schema with a single version number or multiple version numbers for different parts of the schema.
SharedTree stores these versions with the schema and uses them to order upgrades, so older application versions cannot undo a versioned upgrade.
The application controls version granularity, but the versions must not decrease across schema upgrades.

**Experimental preview: The experimental stored-schema format is not suitable for production applications.**
Persisting these versions currently requires an experimental format.
The configuration below explicitly overrides normal format selection and can therefore break collaboration with client versions the application supports.
The experimental format will not necessarily be supported long-term, so documents written with it are not guaranteed to remain readable by future Fluid Framework versions.
For preview testing, every client that loads or collaborates on the document must use the same Fluid Framework version.
This constraint does not make the format suitable for production use.

##### Single application-wide version

An application that only needs one version can specify a non-negative safe integer in the `schemaVersion` option of [`identifySchema`](https://fluidframework.com/docs/api/fluid-framework/identifyschema-function):

```typescript
import {
  identifySchema,
  SchemaFactory,
  TreeViewConfigurationAlpha,
} from "fluid-framework/alpha";

const schemaFactory = new SchemaFactory("com.example");
class Note extends schemaFactory.object("Note", {
  id: schemaFactory.identifier,
  text: schemaFactory.string,
}) {}

const config = new TreeViewConfigurationAlpha({
  schema: Note,
  schemaIdentity: identifySchema({
    schemaVersion: 1,
  }),
});
```

The returned identity configures versioning through the [`schemaIdentity`](https://fluidframework.com/docs/api/fluid-framework/treeviewconfigurationalpha-class#schemaidentity-property) property of [`TreeViewConfigurationAlpha`](https://fluidframework.com/docs/api/fluid-framework/treeviewconfigurationalpha-class).
Persisting the version during document initialization or upgrade also requires [`configuredSharedTreeAlpha`](https://fluidframework.com/docs/api/fluid-framework/configuredsharedtreealpha-function) to use the experimental stored-schema format.
This configuration requires [`allowPossiblyIncompatibleWriteVersionOverrides`](https://fluidframework.com/docs/api/fluid-framework/codecwriteoptions-interface#allowpossiblyincompatiblewriteversionoverrides-propertysignature) to be `true` and [`writeVersionOverrides`](https://fluidframework.com/docs/api/fluid-framework/codecwriteoptions-interface#writeversionoverrides-propertysignature) to include `["Schema", "schemaVersion"]`, as shown in the next example.

##### Independent versions for parts of the schema

When parts of a schema evolve independently, a version map can replace the single number.
Each key identifies a part of the schema, and its value is a non-negative safe integer.
Stable, globally unique string identifiers, such as package names or domain-based names, avoid conflicts with other libraries.

The following example defines notes and comments as application data and gives each node schema its own version.
It uses each schema's `identifier` as the map key and a static `version` property to keep the corresponding version near its schema definition.
These static properties are an application convention: SharedTree reads the map passed to `schemaVersion`, not the properties on the classes.

```typescript
import {
  configuredSharedTreeAlpha,
  identifySchema,
  SchemaFactory,
  TreeViewConfigurationAlpha,
} from "fluid-framework/alpha";

const schemaFactory = new SchemaFactory("com.example");
class Note extends schemaFactory.object("Note", {
  id: schemaFactory.identifier,
  text: schemaFactory.string,
}) {
  static readonly version = 3;
}

class Comment extends schemaFactory.object("Comment", {
  id: schemaFactory.identifier,
  text: schemaFactory.string,
}) {
  static readonly version = 1;
}

class AppSchema extends schemaFactory.object("App", {
  notes: schemaFactory.array("Notes", Note),
  comments: schemaFactory.array("Comments", Comment),
}) {}

const SharedTree = configuredSharedTreeAlpha({
  allowPossiblyIncompatibleWriteVersionOverrides: true,
  writeVersionOverrides: new Map([["Schema", "schemaVersion"]]),
});

const config = new TreeViewConfigurationAlpha({
  schema: AppSchema,
  schemaIdentity: identifySchema({
    schemaVersion: {
      [Note.identifier]: Note.version,
      [Comment.identifier]: Comment.version,
    },
  }),
});
```

In this example, the next release changes the notes schema but leaves comments unchanged.
That release increases `Note.version` from `3` to `4` while keeping `Comment.version` at `1`.
The map then records which feature's schema changed without assigning a new version to the unchanged parts of the application.

##### Consistent schema upgrades

An upgrade to an existing document must preserve its version identifiers and must not decrease their values.
These rules prevent an older application from reversing an upgrade made by a newer one.
Existing additive schema upgrades do not require a version increase.
To make a change outside those rules, both the stored and new schemas must have version maps, and at least one version must increase or a new identifier must be added.
Even then, the new schema must still accept all content allowed by the stored schema.
Adding a version map for the first time does not bypass the additive upgrade rules.

`upgradeSchema` currently treats a version identifier missing from the view configuration as an attempt to remove that identifier from the stored schema.
This includes configurations that declare no schema versions at all.
Because upgrades cannot remove identifiers or decrease their values, an older application must declare every stored identifier with at least its stored version to make any schema upgrade, even an additive one.
These version requirements apply to schema upgrades, not to reading or editing a document whose content is compatible with the view.

The single-number shorthand uses the identifier `"schemaVersion"` and follows the same upgrade rules as other identifiers.
This identifier is not reserved: an application can use `"schemaVersion"` explicitly in a version record, and that entry refers to the same version as the single-number shorthand.
Switching from `schemaVersion: 3` to `schemaVersion: { schemaVersion: 3 }` therefore preserves the existing version rather than creating a new identifier.
If the application later adds feature versions, this entry must remain alongside the new identifiers rather than being replaced.
Its value can stay unchanged while only the feature versions increase.

##### Optional schema hashing

[`identifySchema`](https://fluidframework.com/docs/api/fluid-framework/identifyschema-function) provides versions without hashing.
It does not compute hashes or log hash telemetry, avoiding the bundle-size cost of schema hashing.
[`identifySchemaWithHash`](https://fluidframework.com/docs/api/fluid-framework/identifyschemawithhash-function) supports both hash telemetry and versions.
Both factories remain alpha APIs imported from `fluid-framework/alpha`, but their names no longer include the `Alpha` suffix.

The hash-enabled factory also accepts `expectedHash` to check the configured schema during view construction.
Versions are not included in the hash, so changing only the version map does not require a new `expectedHash`.

Separating the version-only and hash-enabled factories and removing the suffix is a breaking change for existing alpha API users of `identifySchemaAlpha`.
Calls that enable hash checks or telemetry must switch to [`identifySchemaWithHash`](https://fluidframework.com/docs/api/fluid-framework/identifyschemawithhash-function), keeping the same options.
This includes calls with no options, which previously enabled hash telemetry.

```typescript
// Before
const identity = identifySchemaAlpha({ expectedHash });

// After
const identity = identifySchemaWithHash({ expectedHash });
```

`IdentifySchemaOptions` types reusable options objects for the version-only factory, while `IdentifySchemaWithHashOptions` does the same for the hash-enabled factory.

##### Compatibility investigation

A schema compatibility investigation can start by comparing the versions the application expects with those stored in the document.
On [`TreeViewAlpha`](https://fluidframework.com/docs/api/fluid-framework/treeviewalpha-interface), [`schemaVersion`](https://fluidframework.com/docs/api/fluid-framework/treeviewalpha-interface#schemaversion-property) returns a [`TreeViewSchemaVersions`](https://fluidframework.com/docs/api/fluid-framework/treeviewschemaversions-interface) object: `schemaVersion.view` contains the configured versions, and `schemaVersion.stored` contains the document's current versions.
Each map uses the shared read-only [`SchemaVersions`](https://fluidframework.com/docs/api/fluid-framework/schemaversions-typealias) type, which documents version ordering and upgrade rules.
A map is `undefined` when its schema has no application-defined versions.
The stored versions are also available through [`ViewableTreeAlpha.storedSchemaVersion`](https://fluidframework.com/docs/api/fluid-framework/viewabletreealpha-interface#storedschemaversion-property).

```typescript
const configuredNotesVersion = view.schemaVersion.view?.get(Note.identifier);
const storedNotesVersion = view.schemaVersion.stored?.get(Note.identifier);
```

For example, the application might expect notes version `4` while the document stores version `3`.
If both still use comments version `1`, the mismatch points to the notes schema as a useful starting point.
The versions help explain the difference, but compatibility checks determine whether the document can be viewed or upgraded.

Version identifiers can also identify documents created by an experimental schema library, even after the experiment ends.
Giving that library its own identifier distinguishes its documents from those that only use the rest of the application schema.

##### Versioned compatibility snapshots

For snapshot-based compatibility testing, [`exportCompatibilitySchemaSnapshot`](https://fluidframework.com/docs/api/fluid-framework/exportcompatibilityschemasnapshot-function) captures the configured versions alongside the schema.
This lets compatibility checks between releases account for version changes as well as schema structure.

After the earlier example increases `Note.version` to `4`, its snapshot contains the following version entries.

```json
{
  "version": 2,
  "schemaVersion": [
    ["com.example.Comment", 1],
    ["com.example.Note", 4]
  ]
}
```

The top-level `version` identifies the snapshot format, not an application release or a node schema version.
The application-defined versions appear in `schemaVersion`.

[`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/fluid-framework/snapshotschemacompatibility-function) also associates each snapshot file with a separate release version supplied through [`SnapshotSchemaCompatibilityOptions.version`](https://fluidframework.com/docs/api/fluid-framework/snapshotschemacompatibilityoptions-interface#version-propertysignature), typically the application or package version.
Increasing `Note.version` changes the snapshot, but does not automatically increase that release version.
In `"assert"` mode, the check reports an out-of-date snapshot if the existing snapshot still contains the previous node schema version.
To also prevent `"update"` mode from overwriting a snapshot under the same release version, set [`rejectSchemaChangesWithNoVersionChange`](https://fluidframework.com/docs/api/fluid-framework/snapshotschemacompatibilityoptions-interface#rejectschemachangeswithnoversionchange-propertysignature) to `true`.
The application must then advance the snapshot release version before saving the changed schema and its versions.

#### Reduce view maintenance overhead for some SharedTree edits ([#28742](https://github.com/microsoft/FluidFramework/pull/28742)) [9707aadbcf](https://github.com/microsoft/FluidFramework/commit/9707aadbcf5557d31ccca7616230f8c97fff725a)

When configured with [ForestTypeOptimized](https://fluidframework.com/docs/api/v3/tree#foresttypeoptimized-variable),
SharedTree reduces the cost of clearing cached navigation state during edits and the memory retained by that cleared state.
Results depend on the document schema, workload, and environment; not all operations improve.

##### Example measurements

An application-level benchmark measures the first edit after initializing an array of 1,000 points with numeric `x` and `y` fields.
It sets `point.x = 1001` on the middle point.
Initialization leaves cached navigation state for many nodes, which this first edit clears.
The comparison isolates this change from the subsequent in-place leaf-editing optimization.

| Metric                                           | Before    | After     | Change    |
| ------------------------------------------------ | --------- | --------- | --------- |
| First local edit time after initialization       | 0.780 ms  | 0.655 ms  | 16% less  |
| Memory retained by the tree view after that edit | 2.662 MiB | 2.532 MiB | 4.9% less |

These results do not imply a comparable improvement for repeated edits to an already-edited document.
The memory reduction comes from smaller retained navigation state, not a more compact representation of the document content.

Measurements use Node.js 22.23.2 and report means across two runs per implementation in an interleaved comparison.
Timing covers the property assignment, excluding document initialization, point lookup, and result verification.
Memory figures are per document after garbage collection, including content and editing history retained by the tree view; they do not measure peak memory.

#### Reduce the cost of reading nodes of a schema type for the first time ([#28715](https://github.com/microsoft/FluidFramework/pull/28715)) [ded708ebaa](https://github.com/microsoft/FluidFramework/commit/ded708ebaace392dc2b7c222672ce7afcc40fc70)

A node created by reading it from a tree no longer creates a default context for its schema, which only nodes created outside a tree use.
The first use of a node schema whose containing schema was already validated no longer validates it again.
This reduces the cost of reading nodes of many schema types for the first time, for example when loading a document.

#### Optional fields can be removed from application schema without blocking later upgrades ([#28778](https://github.com/microsoft/FluidFramework/pull/28778)) [b066596550](https://github.com/microsoft/FluidFramework/commit/b066596550e3670e367962cb6fde357c697f7ad8)

Object schema with [`allowUnknownOptionalFields`](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) enabled can now omit previously stored optional fields and still upgrade existing documents.
SharedTree retains those fields and the node definitions they require, preserving their content for clients that still declare them.
This supports rolling back schema changes or retiring features while continuing to evolve the schema.

For example, an application can remove `notes` and later add an unrelated optional field:

```typescript
const factory = new SchemaFactory("tasks");

// Earlier application version.
class Before extends factory.object("Task", {
  title: factory.string,
  notes: factory.optional(factory.string),
}) {}

// Later application version: remove `notes` and add `isApproved`.
class After extends factory.object("Task", {
  title: factory.string,
  isApproved: factory.optional(factory.boolean),
}) {}

// Open a document initialized by the earlier version.
const view = tree.viewWith(new TreeViewConfiguration({ schema: After }));
if (view.compatibility.canUpgrade) {
  view.upgradeSchema();
}
```

In the above example, the stored schema upgrade adds `isApproved` while preserving the existing `notes` field.

> [!IMPORTANT]
> A field's stored identifier (its stored key) is permanent in existing documents.
> Removing the field from a view does not free that identifier for reuse with an incompatible definition.
>
> For example, suppose a later version of `Task` declares `notes: factory.optional(factory.array(factory.string))` using the same stored key as the original optional string field.
> That view cannot load or safely upgrade documents whose stored schema still permits the original string-valued `notes` field.
> This conflict exists even if the document contains no data under the old `notes` definition, because the stored schema still permits strings that another client could write later.
>
> Use a different stored key for a different, incompatible field.
>
> To detect such conflicts before releasing a schema change, keep historical schema snapshots and use [`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/fluid-framework/index#snapshotschemacompatibility-function) tests.

##### Schema Compatibility Snapshot Testing

Schema compatibility snapshot checks now accept either direct viewing or a safe upgrade in both directions, rather than only supporting upgrade in a forwards direction.
For versions within `minVersionForCollaboration`, [`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/fluid-framework/index#snapshotschemacompatibility-function) requires `canView || canUpgrade` for each version viewing documents created with the other schema.
The current version must also be able to view or upgrade documents from every historical snapshot outside that collaboration window.
Clients that can already view a document remain supported even when they cannot upgrade it; clients that can do neither are rejected.

> [!IMPORTANT]
> Snapshot checks evaluate historical schemas using the currently installed Fluid Framework library versions, not the versions deployed with older clients.
> Before relying on older clients to upgrade while retaining unknown optional fields, deploy a version of the application that uses Fluid Framework library version `3.14.0` or higher.

#### Fix a memory leak where rewinding a view kept old history forever ([#28780](https://github.com/microsoft/FluidFramework/pull/28780)) [e30b274895](https://github.com/microsoft/FluidFramework/commit/e30b2748955ed4d2fe2a747790fa2e622fb8c60a)

[rewindTo](https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface#rewindto-methodsignature) now disposes the branch it replaces, as its documentation says.
Before this fix, the replaced branch stayed alive and kept SharedTree from trimming old history.
That history stayed in memory for as long as the tree was loaded, even after the view was disposed.

#### Schema compatibility snapshot errors explain viewing and upgrade failures ([#28786](https://github.com/microsoft/FluidFramework/pull/28786)) [d6ab2dae19](https://github.com/microsoft/FluidFramework/commit/d6ab2dae19f448c7087f8199c187ba5e1a48a237)

Errors from [`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/tree#snapshotschemacompatibility-function) now include the diagnostic reasons for each failed comparison with a historical schema.
For each failed comparison, separate sections explain why neither viewing nor upgrading is possible.
The messages identify affected fields and node types, and preserve nested viewing reasons when a proposed schema upgrade would still prevent viewing.
Compatibility requirements and snapshot update behavior are unchanged.

The following examples assume snapshots for versions `1.0.0` and `2.0.0` already exist and the latest snapshot matches the current schema.
The snapshot directory is illustrative.

##### The current schema can neither view nor upgrade historical documents

Now suppose version `1.0.0` allows a number or a string at the root, but version `2.0.0` removes string support.
Even with `minVersionForCollaboration: "2.0.0"`, the current schema must still support historical documents.
The proposed upgrade preserves their allowed string values, but the current view cannot handle them, so the error includes the nested viewing reason:

```text
Schema compatibility check failed:
 - Current version "2.0.0" can neither view nor upgrade documents from "1.0.0".
   - Viewing failed:
     - Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.
   - Upgrade failed:
     - Cannot upgrade: the resulting stored schema would still prevent the view from reading or writing the document.
       - Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.
Snapshots in: "/app/schema-snapshots"
Snapshots exist for versions: [
	"1.0.0",
	"2.0.0"
].
```

##### Historical clients can neither view nor upgrade current documents

Suppose version `1.0.0` allows only a number at the root, while version `2.0.0` allows a number or a string.
With `minVersionForCollaboration: "1.0.0"`, the check fails because historical clients cannot handle the newly allowed strings:

```text
Schema compatibility check failed:
 - Historical version "1.0.0" can neither view nor upgrade documents from "2.0.0": these versions are expected to be able to collaborate due to the selected `minVersionForCollaboration` "1.0.0".
   - Viewing failed:
     - Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.
   - Upgrade failed:
     - Cannot upgrade: the resulting stored schema would still prevent the view from reading or writing the document.
       - Cannot view the root field: the stored schema allows node types ["com.fluidframework.leaf.string"] that the view does not allow.
Snapshots in: "/app/schema-snapshots"
Snapshots exist for versions: [
	"1.0.0",
	"2.0.0"
].
```

#### New compatibility APIs explain viewing and upgrade incompatibilities ([#28789](https://github.com/microsoft/FluidFramework/pull/28789)) [2d212fefe2](https://github.com/microsoft/FluidFramework/commit/2d212fefe2c4fced69b6a384b86fea8b8a50fbb1)

When your view schema is incompatible with a document's stored schema, you need to know whether you can view the document, upgrade its schema, or do neither.
The new beta APIs, [`asBeta(view).compatibility.view`](https://fluidframework.com/docs/api/tree/schemacompatibilitystatusbeta-interface#view-propertysignature) and [`.upgrade`](https://fluidframework.com/docs/api/tree/schemacompatibilitystatusbeta-interface#upgrade-propertysignature), explain these two operations separately.
Each returns a [`CompatibilityResult`](https://fluidframework.com/docs/api/tree/compatibilityresult-typealias): `isCompatible: true` means the operation is permitted, while `isCompatible: false` includes a nonempty `incompatibilities` list explaining what prevents it.

Start by checking `compatibility.view.isCompatible` before accessing the tree root.
If viewing is blocked, its `incompatibilities` explain why, and you can check `compatibility.upgrade.isCompatible` to see whether a schema upgrade would allow you to proceed.
If upgrading is also blocked, its own `incompatibilities` explain the schema requirements that prevent that option.
Because these permissions are independent, a viewable document can still have a blocked upgrade, and a permitted upgrade is not necessarily needed.

To help you diagnose either failure, every [`SchemaViewIncompatibility`](https://fluidframework.com/docs/api/tree/schemaviewincompatibility-typealias) and [`SchemaUpgradeIncompatibility`](https://fluidframework.com/docs/api/tree/schemaupgradeincompatibility-typealias) includes a human-readable `reason` explaining the failed schema requirement and its location.
Use these reasons for logging and debugging, or use `mismatch` and the structured fields when your application needs to handle a failure programmatically.
The reasons describe schema requirements rather than application intent, so they do not prescribe a fix.

You can adopt the new results without replacing existing compatibility checks: [`canView`](https://fluidframework.com/docs/api/tree/schemacompatibilitystatus-interface#canview-propertysignature) and [`canUpgrade`](https://fluidframework.com/docs/api/tree/schemacompatibilitystatus-interface#canupgrade-propertysignature) remain available for their respective operations.
The existing [`discrepancies`](https://fluidframework.com/docs/api/tree/schemacompatibilitystatusbeta-interface#discrepancies-propertysignature) and [`SchemaDiscrepancy`](https://fluidframework.com/docs/api/tree/schemadiscrepancy-typealias) also remain available for viewing failures; `SchemaViewIncompatibility` adds `reason` to those same details.
The new APIs use "incompatibility" to align with compatibility terminology, while existing API names are retained for compatibility.
This change does not deprecate the existing APIs.

Here's an example of how the new APIs can be used:

```typescript
import { asBeta } from "@fluidframework/tree/beta";

const { compatibility } = asBeta(view);
if (!compatibility.view.isCompatible) {
  for (const { reason } of compatibility.view.incompatibilities) {
    console.error(reason);
  }
  if (compatibility.upgrade.isCompatible) {
    view.upgradeSchema();
  } else {
    for (const { reason } of compatibility.upgrade.incompatibilities) {
      console.error(reason);
    }
  }
}
```

#### Reduce the cost of trimming history that has no repair data ([#28728](https://github.com/microsoft/FluidFramework/pull/28728)) [8f79e45a76](https://github.com/microsoft/FluidFramework/commit/8f79e45a76589d16ada688ca44ace40ea6842057)

When commits leave the collaboration window, their repair data (the content of removed nodes) is destroyed.
Commits without repair data, such as inserts, no longer edit the forest when they are trimmed.
This reduces the cost of receiving edits.

#### Preserve compact storage when replacing SharedTree leaf values ([#28731](https://github.com/microsoft/FluidFramework/pull/28731)) [d375e23e57](https://github.com/microsoft/FluidFramework/commit/d375e23e571f3975ab5a95c993b5d2f4d0477cf9)

When configured with [ForestTypeOptimized](https://fluidframework.com/docs/api/v3/tree#foresttypeoptimized-variable),
SharedTree preserves compact storage for compatible leaf-value replacements.
This reduces editing overhead and retained memory in some workloads.

The optimization applies when editing locally, receiving edits from another client, or merging edits from a fork.
Edits that cannot preserve the existing storage layout continue to use the general editing path.
The effect depends on the document schema, workload, and environment.

##### Example measurements

Local benchmarks set `bold` from `false` to `true` across a fresh 1,000-character formatted-text document using [`formatRange(0, 1000, { bold: true })`](https://fluidframework.com/docs/api/v3/tree/formattedtext-namespace/members-interface#formatrange-methodsignature).
Each character has five formatting properties: bold, italic, underline, size, and font.
The comparison isolates these editing changes from earlier read-traversal improvements.

| Metric                                   | Before    | After     | Change   |
| ---------------------------------------- | --------- | --------- | -------- |
| Local edit time                          | 191 ms    | 147 ms    | 23% less |
| Memory retained by the edited tree view  | 15.12 MiB | 12.85 MiB | 15% less |
| Receive queued edits from another client | 70.4 ms   | 34.4 ms   | 51% less |
| Merge edits from a fork                  | 61.4 ms   | 29.6 ms   | 52% less |

Measurements use Node.js 22.23.2 and report means across two runs per implementation in an interleaved comparison.
Local edit timing excludes document initialization and result verification.
Memory figures are per document after garbage collection, including content and editing history retained by the tree view; they do not measure peak memory.

Remote-receive timing covers decoding and applying already-received edits in an in-memory test environment, excluding sender work and network delay.
Fork-merge timing excludes creating and editing the fork.
Neither incoming-edit case includes concurrent local edits on the receiver.

## 3.13.0

### Minor Changes

#### Type-checking schemas that use large enums from enumFromStrings is much faster ([#28497](https://github.com/microsoft/FluidFramework/pull/28497)) [99c70281137](https://github.com/microsoft/FluidFramework/commit/99c702811376dc0bddb236a18b4df8bfb471410e)

The type of the `schema` property returned by [`enumFromStrings`](https://fluidframework.com/docs/api/tree/#enumfromstrings-function) is now computed by mapping the provided array of members directly, instead of converting the union of members back into a tuple.
The cost of type-checking code that uses `schema` (for example, as a field's allowed types) now grows linearly with the number of members rather than roughly quadratically.

For example, type-checking a field whose allowed types are a 250-member enum created with `enumFromStrings` takes about 1.4 seconds instead of about 19 seconds with TypeScript 6, and requires about 8 times fewer type instantiations.

`schema` is still a tuple with one entry per member, and its entries are in the same order as the members passed to `enumFromStrings`.
When the members are not a tuple type (for example, a `string[]`), `schema` is typed as an array instead of a single-element tuple, matching its runtime value.

#### Refactor detached changeset model ([#28667](https://github.com/microsoft/FluidFramework/pull/28667)) [34ab100160d](https://github.com/microsoft/FluidFramework/commit/34ab100160d74b620890e1f4164dff9281eb851a)

This change is a stepping stone toward future SharedTree features.

This change is expected to have zero impact on existing APIs, persisted/wire formats, or execution behaviors.
However, because of the large amount of code changes, it is worth calling out in case these changes cause unexpected issues.

#### Customizable record nodes work when JavaScript private fields are transpiled to symbol-keyed properties ([#28684](https://github.com/microsoft/FluidFramework/pull/28684)) [31505b4f6a4](https://github.com/microsoft/FluidFramework/commit/31505b4f6a49e2126bd18609e569aa44f14c0837)

Fluid Framework targets ES2022, which supports JavaScript private fields (`#field`) natively.
Some tools transpile them to symbol-keyed properties for older runtimes, for example Babel with its `privateFieldsAsSymbols` assumption.
Fluid doesn't directly support those runtimes, but such tools are used to bundle applications.
With them, every tree node gets a non-configurable symbol-keyed property in place of a private field that the node's base class declares.

Previously, `Object.keys`, `Reflect.ownKeys`, object spread and similar operations threw a `TypeError` on a customizable record node (one declared as a class extending `SchemaFactory.record`) that had such a property.
A customizable record node now reports its symbol-keyed own properties to these operations.
Reading or writing a symbol-keyed property through the node is unchanged.

`Object.keys` still reports only the record's entries, since symbol-keyed properties are not string keys.
Transpiled private fields are not enumerable, so object spread still copies only the record's entries.

#### Improve SharedTree decoding performance ([#28708](https://github.com/microsoft/FluidFramework/pull/28708)) [3968eef2a31](https://github.com/microsoft/FluidFramework/commit/3968eef2a31523f3b6f4b3fb6d9356960f1b18c2)

SharedTree decoding has been optimized.
Formatted-text benchmarks measured the following median decoding times on Node.js 22:

| Document size     |    Before |     After | Time reduction |
| ----------------- | --------: | --------: | -------------: |
| 1,000 characters  |  1.665 ms |  1.637 ms |           1.7% |
| 10,000 characters | 17.298 ms | 16.648 ms |           3.8% |

#### Schema upgrades preserve already-enabled staged changes ([#28695](https://github.com/microsoft/FluidFramework/pull/28695)) [ebac34442d7](https://github.com/microsoft/FluidFramework/commit/ebac34442d7158ee0413ccff9594190e6cc38f0e)

Schema upgrades now preserve already-enabled staged allowed types and optionality at each stored location, even when the view's staged-upgrade policy does not enable those changes.
Previously, the default restrictive policy could cause an upgrade to be rejected because its proposed schema excluded changes already enabled in the document.
The policy now controls only which new staged changes are introduced when upgrading a schema.

Preservation does not enable a shared upgrade token at additional locations.
If a token is only partially enabled, explicitly enable it with [`StagedSchemaUpgradePolicy.enabledStagedUpgrades(token)`](https://fluidframework.com/docs/api/fluid-framework/stagedschemaupgradepolicyfactory-interface#enabledstagedupgrades-methodsignature) to apply it at the remaining locations.

The alpha `StagedSchemaUpgradePolicy.includeAlreadyEnabledUpgrades` option has been removed because preservation is now automatic.

#### Optimize tree decoding ([#28664](https://github.com/microsoft/FluidFramework/pull/28664)) [b73dd7cde2c](https://github.com/microsoft/FluidFramework/commit/b73dd7cde2c2b612eda5952ed196c30c7e88eccc)

SharedTree now better preserves compression when decoding subtrees.
This improves performance for loads and remote inserts, and additionally saves memory if using [ForestTypeOptimized](https://fluidframework.com/docs/api/v3/tree#foresttypeoptimized-variable).

##### Example measurements

In a local benchmark with 10,000-character documents using [ForestTypeOptimized](https://fluidframework.com/docs/api/v3/tree#foresttypeoptimized-variable), the median results before and after this change were:

| Metric                                       | Formatted text, before to after       | Plain text, before to after        |
| -------------------------------------------- | ------------------------------------- | ---------------------------------- |
| Retained tree heap after loading             | 30.6 MiB to 25.4 MiB (17% less)       | 2.72 MiB to 0.316 MiB (88% less)   |
| Retained attached-content heap after loading | 10.5 MiB to 10.5 MiB (about the same) | 0.114 MiB to 0.0778 MiB (32% less) |
| Summary load time                            | 214 ms to 210 ms (about the same)     | 33.5 ms to 17.4 ms (48% faster)    |
| Receive insertion time                       | 431 ms to 428 ms (about the same)     | 72.0 ms to 65.6 ms (9% faster)     |
| Local insertion time                         | 1,335 ms to 1,332 ms (about the same) | 146 ms to 150 ms (about the same)  |

These measurements use Node.js 22.23.2, in-memory summary storage, and a mocked runtime, with 18 timed samples per case after warmup across two process orders.
Both variants include the existing optimized-forest compaction; the comparison includes the decoding optimization and its accompanying editing fixes.
Summary load times include mock runtime and storage setup but exclude subsequent content verification.
Receive insertion times include message synchronization and the sender's acknowledgement.

Heap measurements report median per-document retained heap from six batches of four loaded documents after garbage collection, with separate heap warmups.
The attached-content measurement retains only the root-field chunks, excluding the tree and checkout.
Shared summary fixtures and their ID compressor are excluded from heap deltas.
These measurements do not measure peak memory.

Both document types use less memory in these scenarios.
Plain-text summary loading is faster, while formatted-text timing differences are small and vary between process runs.
Formatted-text attached-content heap is essentially unchanged because its enclosing polymorphic structures do not use the fixed-shape sequence path.
Small timing differences can be noise, and preparing a decoder for a custom leaf type can cost more than the general path for a tiny batch.
Results depend on the document schema, workload, and environment.

## 3.12.0

### Minor Changes

#### Array move events now behave consistently before and after hydration ([#28487](https://github.com/microsoft/FluidFramework/pull/28487)) [1038bf6d64d](https://github.com/microsoft/FluidFramework/commit/1038bf6d64d663da816edbe9df299123d7787599)

Range moves on unhydrated arrays now produce change events and deltas consistent with hydrated arrays, including when the destination is within the source range and the contents remain unchanged.
This also makes insertion anchors update consistently before and after hydration.

Moving an empty range on unhydrated arrays no longer emits change events, matching hydrated arrays.

#### Reduce optimized forest memory overhead after loading and receiving inserted content ([#28653](https://github.com/microsoft/FluidFramework/pull/28653)) [8331b103730](https://github.com/microsoft/FluidFramework/commit/8331b1037304a0fe346bf1b4c60b98b68f4b347f)

SharedTree configured with [ForestTypeOptimized](https://fluidframework.com/docs/api/v3/tree#foresttypeoptimized-variable) now uses compact in-memory storage for eligible content loaded from summaries or received in insertion operations.

##### Example measurements

In a local benchmark with 10,000-character documents, the median results before and after this change were:

| Metric                                       | Formatted text, before to after   | Plain text, before to after      |
| -------------------------------------------- | --------------------------------- | -------------------------------- |
| Retained tree heap after loading             | 39.9 MiB to 30.6 MiB (23% less)   | 5.12 MiB to 2.79 MiB (46% less)  |
| Retained attached-content heap after loading | 19.8 MiB to 10.5 MiB (47% less)   | 2.44 MiB to 0.113 MiB (95% less) |
| Summary load time                            | 140 ms to 212 ms (51% slower)     | 28.5 ms to 40.2 ms (41% slower)  |
| Receive insertion time                       | 271 ms to 428 ms (58% slower)     | 242 ms to 63.0 ms (74% faster)   |
| Local insertion time                         | 1,109 ms to 1,224 ms (10% slower) | 137 ms to 130 ms (5% faster)     |

These measurements use Node.js 22, in-memory storage, and a mocked runtime, with 18 timed samples per case across two process orders.
Heap measurements use six batches of loaded documents after garbage collection and do not measure peak memory.
The memory savings can come with additional processing time, particularly when loading summaries or receiving formatted text.
Results depend on the document schema, workload, and environment.

#### Manage branch state independently of views ([#28520](https://github.com/microsoft/FluidFramework/pull/28520)) [9ea98a15a67](https://github.com/microsoft/FluidFramework/commit/9ea98a15a67e51642eaa343bb570329404ac9acd)

You can now create and retain an independent branch without keeping a typed view alive.
This lets you separate the lifetime of branch state and history from the schema-configured view used to read and edit it.

This change is a step toward separating branch management from views and reducing the current one-view-per-branch restriction.
It does not enable multiple active views of the same branch: each branch still supports one active view at a time.

Use the new alpha method `tree.forkBranch()` to create a `TreeBranchHandleAlpha` without a source view or schema configuration.
Use `branch.viewWith(config)` when you need to read or edit the branch.
Disposing that view preserves the branch so you can create another view later.
Edits remain isolated until you merge them into another view.

```typescript
import {
  asAlpha,
  SchemaFactory,
  TreeViewConfiguration,
} from "@fluidframework/tree/alpha";

const sf = new SchemaFactory("counter");
class Counter extends sf.object("Counter", {
  count: sf.number,
}) {}

const config = new TreeViewConfiguration({ schema: Counter });

// `tree` is an `ITree` initialized with this schema and { count: 0 }.
// It has no active view.
const branch = asAlpha(tree).forkBranch();
const branchView = branch.viewWith(config);
const view = asAlpha(tree.viewWith(config));

branchView.root.count = 5;
console.log(view.root.count); // 0: the branch edit is isolated.

view.merge(branchView); // Also disposes branch and branchView.
console.log(view.root.count); // 5
```

You own each branch and must dispose it when you no longer need it.
Disposing a branch also disposes its active view.

Use `branch.fork()` to create an independent child branch.
Existing `view.fork()` behavior is unchanged: the returned view owns its branch, and disposing that view also disposes its branch.

See [Indexes and Branches](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/docs/main/indexes-and-branches.md) for more details.

#### Deprecate isEquivalent compatibility flag ([#28655](https://github.com/microsoft/FluidFramework/pull/28655)) [8c51cdeac2d](https://github.com/microsoft/FluidFramework/commit/8c51cdeac2dc2c238a8e97fd61e0a1206a7eb336)

[`SchemaCompatibilityStatus.isEquivalent`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatus-interface#isequivalent-propertysignature) is deprecated.
Use [`canView`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatus-interface#canview-propertysignature) to determine whether you can read and edit a document with your view schema.
Use [`canUpgrade`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatus-interface#canupgrade-propertysignature) to determine whether you can upgrade the document's stored schema.
For details about differences that prevent viewing, use [`SchemaCompatibilityStatusBeta.discrepancies`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#discrepancies-propertysignature).

There is no direct replacement for schema equivalence.
The property remains available until a future major release.

## 3.11.0

### Minor Changes

#### Reduce repeated schema processing in SharedTree ([#28530](https://github.com/microsoft/FluidFramework/pull/28530)) [4890b806f9b](https://github.com/microsoft/FluidFramework/commit/4890b806f9b61176f7d52f29a8b900ac7f49dc9e)

SharedTree reuses schema analysis and view-schema definitions across overlapping and recursive schemas, reducing repeated work during view configuration, context creation, index setup, and schema export.

Schema definitions without reachable staged upgrades can also share conversions across upgrade policies.

Definition map iteration order may change but remains unspecified.
Schema hashes and persisted schema encoding are unchanged.

These changes can reduce startup time and memory use for applications with large schemas.

## 3.10.0

### Minor Changes

#### Object schemas support unknown optional fields by default ([#28606](https://github.com/microsoft/FluidFramework/pull/28606)) [5a4b8c2d28c](https://github.com/microsoft/FluidFramework/commit/5a4b8c2d28c107084891a5975048dc44c1623c39)

Object schemas created by [`SchemaFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class), [`SchemaFactoryBeta`](https://fluidframework.com/docs/api/fluid-framework/schemafactorybeta-class), and [`SchemaFactoryAlpha`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class) now allow unknown optional fields by default universally.
This makes older application versions forward-compatible with documents whose stored schema has added optional fields, without requiring every object schema to specify `allowUnknownOptionalFields: true`.

Applications that require an exact match between the object view schema and stored schema can retain the previous behavior by explicitly setting `allowUnknownOptionalFields: false`.
The `allowUnknownOptionalFields` option is available on the public [`SchemaFactory.object`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#object-methodsignature) API:

```typescript
const schemaFactory = new SchemaFactory("com.example");

class StrictPerson extends schemaFactory.object(
  "Person",
  {
    name: schemaFactory.string,
  },
  {
    allowUnknownOptionalFields: false,
  },
) {}
```

Applications can also set `allowUnknownOptionalFields: false` once on the public [`SchemaFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class) to preserve the previous default for all object schemas created by that factory.
Set the factory's [`objectOptions`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryoptions-interface#objectoptions-propertysignature) property bag when constructing it:

```typescript
const factory = new SchemaFactory({
  scope: "com.example",
  objectOptions: {
    allowUnknownOptionalFields: false,
  },
});
```

Individual schemas can still override this factory default.

##### Behavior to review

Code that reads only known properties does not observe unknown fields.
As a result, application implementations of cloning, equality, serialization, or object reconstruction may omit unknown data even though SharedTree preserves it internally.
Spreading a node into a new object also includes only the known view-schema properties.
Review any code that round-trips a node by reading its known properties and constructing a replacement, since such code may silently discard unknown fields.

For example, an older client may define `Person` with only a `name` field:

```typescript
class Person extends schemaFactory.object("Person", {
  name: schemaFactory.string,
}) {}
```

After a newer client adds an optional `nickname` field, the older client can still read the document, but this custom clone loses the unknown field:

```typescript
function clonePerson(person: Person): Person {
  return new Person({ name: person.name });
}
```

Calling `clonePerson` omits `nickname` because the older view does not expose that property, even though SharedTree preserved it on the original node.

Use [`TreeBeta.clone`](https://fluidframework.com/docs/api/fluid-framework/treebeta-interface#clone-methodsignature) to clone a hydrated tree, which will preserve unknown fields and the source document's schema context.
When exporting, [`TreeAlpha.exportVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#exportverbose-methodsignature) preserves unknown fields only when configured to use all stored keys.

```typescript
const exported = TreeAlpha.exportVerbose(person, {
  keys: KeyEncodingOptions.allStoredKeys,
});
```

Using `KeyEncodingOptions.knownStoredKeys` or `KeyEncodingOptions.usePropertyKeys` omits unknown optional fields.
Unhydrated nodes created using constructors or insertable content have no source document schema from which unknown fields could be interpreted.
[`TreeAlpha.importVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#importverbose-methodsignature) currently rejects unexpected fields, including when the target schema allows unknown optional fields.
Support for preserving these fields through import and export should be added in follow-up work.

Applications whose code depends on enumerating every field, reconstructs nodes from their known properties, or requires schema equality rather than forward compatibility should set `allowUnknownOptionalFields: false` on the affected object schemas:

```typescript
class StrictPerson extends schemaFactory.object(
  "Person",
  {
    name: schemaFactory.string,
  },
  {
    allowUnknownOptionalFields: false,
  },
) {}
```

##### Schema compatibility snapshots

Applications using [`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/fluid-framework/alpha/snapshotschemacompatibility-function) with object schemas from any schema factory will see snapshot-test failures because the serialized view schema changes from `allowUnknownOptionalFields: false` to `allowUnknownOptionalFields: true`.
Review the affected schemas, retain historical snapshots unchanged, and generate a current-version snapshot to record the new forward-compatible behavior.
Alternatively, explicitly set `allowUnknownOptionalFields: false` to retain the previous behavior and avoid a new snapshot.

For example, if the snapshot directory contains `3.9.0.json`, leave that file unchanged and regenerate snapshots so a new `3.10.0.json` records `allowUnknownOptionalFields: true`:

```text
schema-compatibility-snapshots/
├── 3.9.0.json  # Retained with allowUnknownOptionalFields: false
└── 3.10.0.json # Added with allowUnknownOptionalFields: true
```

If the schema must remain strict instead, opt out before rerunning the snapshot test:

```typescript
class StrictPerson extends schemaFactory.object(
  "Person",
  {
    name: schemaFactory.string,
  },
  {
    allowUnknownOptionalFields: false,
  },
) {}
```

Snapshot failures identify schemas whose compatibility contract changed, but do not verify that application cloning, equality, serialization, or reconstruction code safely handles unknown fields.

Compatibility snapshot files are now written with a trailing newline so regenerating them does not create formatting-only diffs.

#### Applications can configure the policy for tolerating unknown optional fields through the public API ([#28603](https://github.com/microsoft/FluidFramework/pull/28603)) [5e94cbfa279](https://github.com/microsoft/FluidFramework/commit/5e94cbfa27965a98428f7d26b69dd5b0a8abeb0d)

[`SchemaFactory.object`](https://fluidframework.com/docs/api/tree/schemafactory-class#object-method) and [`SchemaFactory.objectRecursive`](https://fluidframework.com/docs/api/tree/schemafactory-class#objectrecursive-method) now accept the [`allowUnknownOptionalFields`](https://fluidframework.com/docs/api/tree/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) option through the public API.
The option defaults to `true`.

This option controls how an object node's view schema handles optional fields that are declared in the document's stored schema but not in the view schema:

- Set `allowUnknownOptionalFields` to `true` to let an older application version continue to view and edit a document after a newer version adds new optional fields to the object schema, provided the schemas are otherwise compatible.
  The older version cannot access those fields through its view.
  Copying nodes by reading their fields or spreading them into new nodes can drop data in the unknown fields.
- Set `allowUnknownOptionalFields` to `false` to prevent viewing documents whose stored schema declares additional optional fields for that object.
  After a newer application version adds an optional field to the object schema, older versions with this policy cannot view the document until their view schemas include that field.

```typescript
import { SchemaFactory } from "@fluidframework/tree";

const factory = new SchemaFactory("com.example");

class Person extends factory.object(
  "Person",
  { name: factory.string },
  // Reject documents with additional optional fields on Person.
  { allowUnknownOptionalFields: false },
) {}
```

The beta `ObjectSchemaOptions` type is renamed to `ObjectSchemaOptionsBeta`.
If you reference the beta type directly, update those references to the new name.

#### Configure public schema factories with reusable object defaults ([#28604](https://github.com/microsoft/FluidFramework/pull/28604)) [1642d661617](https://github.com/microsoft/FluidFramework/commit/1642d661617465c74ffb6f2d27665d7ea400e254)

[`SchemaFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class) now accepts an options object with the scope and an [`objectOptions`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryoptions-interface#objectoptions-propertysignature) property bag through the public API.
The property bag provides reusable defaults for [`object`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#object-method) and [`objectRecursive`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#objectrecursive-method), including the public `allowUnknownOptionalFields` option.
Options passed directly to an object schema override factory defaults through a shallow merge.

```typescript
import { SchemaFactory } from "fluid-framework";

const sf = new SchemaFactory({
  scope: "com.example",
  objectOptions: {
    allowUnknownOptionalFields: true,
  },
});

class Person extends sf.object("Person", { name: sf.string }) {}

// Override the default for one schema.
class StrictPerson extends sf.object(
  "StrictPerson",
  { name: sf.string },
  { allowUnknownOptionalFields: false },
) {}
```

You can read and extend factory settings without changing the original factory:

- [`settings`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#settings-property) provides the factory's options without its scope.
- [`scopedFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#scopedfactory-method) creates a child factory by merging provided object-option properties with the current settings, without changing the original factory.

```typescript
const extended = sf.scopedFactory("strict", {
  objectOptions: {
    allowUnknownOptionalFields: false,
  },
});
```

Passing `{}` or `{ objectOptions: {} }` preserves inherited settings.
Metadata and persisted metadata, when supported, are replaced as whole objects when provided; they are not deep-merged.
To start without inherited settings, construct a new factory with the desired scope.

The beta and alpha schema factories support their corresponding tier-specific options.

#### Fix SharedTree history length tracking during trimming ([#28522](https://github.com/microsoft/FluidFramework/pull/28522)) [77e3f67ccc8](https://github.com/microsoft/FluidFramework/commit/77e3f67ccc8226ec48559a733da8addaa0da44cc)

Reading branch history no longer causes a commit-count assertion when rebasing a branch triggers history trimming.
Branch lengths are now directly computed and cached on the branch itself rather than relying on event listening, which is subject to timing issues and interleaving.
Reading a branch's history length after the branch is disposed now throws an error.

#### Remove deprecated TreeBranch and TreeBranchAlpha type aliases ([#28284](https://github.com/microsoft/FluidFramework/pull/28284)) [326214df95f](https://github.com/microsoft/FluidFramework/commit/326214df95f8109543075832b248609c89faa395)

The deprecated `TreeBranch` and `TreeBranchAlpha` compatibility aliases have been removed. Use [`UntypedTreeView`](https://fluidframework.com/docs/api/tree/untypedtreeview-interface) and [`UntypedTreeViewAlpha`](https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface) instead.

```typescript
// Before
import type { TreeBranch } from "fluid-framework/beta";
import type { TreeBranchAlpha } from "fluid-framework/alpha";

// After
import type { UntypedTreeView } from "fluid-framework/beta";
import type { UntypedTreeViewAlpha } from "fluid-framework/alpha";
```

#### Track annotations across array and formatted text edits ([#27621](https://github.com/microsoft/FluidFramework/pull/27621)) [93bacfe2fb3](https://github.com/microsoft/FluidFramework/commit/93bacfe2fb3e8894a2584eb6ebfe6e98846bf5d5)

You can now track ranges with application-defined data, such as review comments, through edits to arrays and formatted text.
The new alpha APIs `ExtrinsicLocations.createArraySchema` and `FormattedText.createSchemaWithRanges` provide this capability.
Both expose ranges and their associated data through a `ranges` property.

These APIs are early `@alpha` features and are not yet production-ready.
Configure SharedTree with `minVersionForCollab` of at least `2.80.0`.
In this early `@alpha` version, concurrent changes anywhere in the document can reject a content or range edit rather than merge it: this version is intended for API experimentation and feedback, not production use.

##### Arrays

Use [`ExtrinsicLocations`](https://fluidframework.com/docs/api/tree/extrinsiclocations-namespace) to create an array schema with tracked ranges.
Edit content through `transactOnContent` to maintain ranges across insertions, removals, and moves.
You can use synchronous nested `runTransaction` calls inside its callback.
If a nested transaction rolls back content edits, the range endpoints are restored before that transaction call returns.

```typescript
import {
  ExtrinsicLocations,
  SchemaFactoryBeta,
} from "@fluidframework/tree/alpha";

const sf = new SchemaFactoryBeta("com.example.review");
class Document extends ExtrinsicLocations.createArraySchema({
  schemaFactory: sf,
  rangeDataSchema: sf.string,
  contentSchema: sf.string,
}) {}

const document = Document.create(["Plan", "Build", "Ship"]);
const comment = document.ranges.trackRange(
  "comment",
  { start: 1, end: 3 },
  "Check these steps",
);
document.transactOnContent((content) => content.insertAt(0, "Design"));
document.content.slice(comment.start.index, comment.end.index); // ["Build", "Ship"]
```

##### Formatted text

Use [`FormattedText.createSchemaWithRanges`](https://fluidframework.com/docs/api/tree/formattedtext-namespace) for text whose existing editing methods maintain ranges automatically.
It accepts named options for the schema factory, formatting, additional atom schemas, default formatting, and range data schema.

Formatted text implementations now reserve the `ranges` property name, including schemas created with the existing `FormattedText.createSchema` Alpha API.
If your subclass defines this property, rename it to avoid a collision with the implementation.
Assignments to this property can now throw a `TypeError`, even though the existing factory's return type does not prevent the collision.

```typescript
import {
  FormattedText,
  SchemaFactoryBeta,
  TreeViewConfiguration,
  createIndependentTreeAlpha,
} from "@fluidframework/tree/alpha";

const sf = new SchemaFactoryBeta("com.example.annotatedText");
class Format extends sf.object("Format", { bold: sf.boolean }) {}
class Comment extends sf.object("Comment", { message: sf.string }) {}
class Text extends FormattedText.createSchemaWithRanges({
  schemaFactory: sf,
  formatSchema: Format,
  extraAtoms: [],
  defaultFormatInsertable: { bold: false },
  rangeDataSchema: Comment,
}) {}

const view = createIndependentTreeAlpha({
  minVersionForCollab: "2.80.0",
}).viewWith(new TreeViewConfiguration({ schema: Text }));
view.initialize(Text.fromString("Hello world"));
const text = view.root;
const comment = text.ranges.trackRange(
  "comment",
  { start: 6, end: 11 },
  { message: "Review this word" },
);
text.insertAt(0, "Say: ");
const { start, end } = comment; // start.index === 11, end.index === 16
text.getString(start.index, end.index); // "world"
```

Existing formatted text can be upgraded to support ranges without rewriting its content.
See the `FormattedText` namespace documentation for details.

#### Preserve array and map node types when accessing alpha APIs ([#28579](https://github.com/microsoft/FluidFramework/pull/28579)) [1c8dc497191](https://github.com/microsoft/FluidFramework/commit/1c8dc497191420e3bdc590520151e160b69ef5a1)

Calling [`asAlpha`](https://fluidframework.com/docs/api/fluid-framework#asalpha-function) on an array or map node now preserves its read and insertion types, customized subclass members, and schema identity.
The additional alpha methods use the node's existing read and insertion types, so valid content remains accepted and invalid content remains rejected.

Omit the type arguments to preserve the complete node type automatically.
If you already specify the allowed types explicitly, that call remains supported, but it does not preserve customized members in the returned type.
Specify the node type as the second type argument to preserve those members too.

```typescript
import { asAlpha, SchemaFactory } from "fluid-framework/alpha";

const sf = new SchemaFactory("example");
class Numbers extends sf.array("Numbers", sf.number) {
  public label = "numbers";
}
const numbers = new Numbers([1, 2]);

// Recommended: infer the element type and preserve the custom label property.
const inferred = asAlpha(numbers);
inferred.unshift(0);
inferred.label; // string

// An explicit allowed-types argument still supports numeric array operations.
const explicit = asAlpha<typeof sf.number>(numbers);
explicit.unshift(3);

// Also specify the node type to preserve the custom label property.
const explicitNode = asAlpha<typeof sf.number, Numbers>(numbers);
explicitNode.label; // string
```

The same type-argument guidance applies to map nodes.
The conversion still returns the original node without changing runtime behavior.

#### Reduce navigation overhead for SharedTree reads and edits ([#28554](https://github.com/microsoft/FluidFramework/pull/28554)) [53f3c89dbfd](https://github.com/microsoft/FluidFramework/commit/53f3c89dbfdbeeae87bdc4ea45d3d825eceefb9e)

SharedTree reads, edits, and parent/key queries have lower overhead, including in deeply nested trees.
No application code or stored document format changes are required.

##### Performance measurements

Benchmarks on trees nested ten levels deep measure improvements with both the [reference (default) forest](https://fluidframework.com/docs/api/tree/#foresttypereference-variable) and the [optimized forest](https://fluidframework.com/docs/api/tree/#foresttypeoptimized-variable).
Times are microseconds per benchmark iteration.

| Forest              | Workload               | Before  | After   | Less elapsed time |
| ------------------- | ---------------------- | ------- | ------- | ----------------- |
| Reference (default) | Object and array reads | 5.349   | 1.626   | 69.6%             |
| Reference (default) | Edits                  | 138.518 | 115.525 | 16.6%             |
| Reference (default) | Parent/key queries     | 13.577  | 0.728   | 94.6%             |
| Optimized           | Object and array reads | 3.610   | 1.593   | 55.9%             |
| Optimized           | Edits                  | 112.610 | 97.693  | 13.2%             |
| Optimized           | Parent/key queries     | 7.011   | 0.635   | 90.9%             |

Results are means from two fresh processes per version, run serially in balanced order on Linux x64 with Node.js 22.22.3 and production emulation enabled.
These are workload-specific results on a shared host, not whole-application speedups.
Edit measurements are noisier, with relative margins of error up to approximately 20%, so treat those differences with caution.

#### Preserve alpha capabilities when configuring SharedTree kinds ([#28583](https://github.com/microsoft/FluidFramework/pull/28583)) [742ef2f981f](https://github.com/microsoft/FluidFramework/commit/742ef2f981f305210dada8b52932bbcc49845d5c)

[`configuredSharedTreeAlpha`](https://fluidframework.com/docs/api/fluid-framework/#configuredsharedtreealpha-function) now returns [`SharedObjectKindAlpha`](https://fluidframework.com/docs/api/shared-object-base/sharedobjectkindalpha-interface), matching the capabilities exposed by [`SharedTreeAlpha`](https://fluidframework.com/docs/api/fluid-framework/#sharedtreealpha-variable).
This exposes the [`type`](https://fluidframework.com/docs/api/driver-definitions/registrykey-interface#type-propertysignature) and [`adapt`](https://fluidframework.com/docs/api/driver-definitions/registrykey-interface#adapt-methodsignature) members needed to use configured kinds as registry keys.
Existing uses of the returned [`SharedObjectKind`](https://fluidframework.com/docs/api/shared-object-base/sharedobjectkind-interface) remain supported, and runtime behavior is unchanged.

#### Add an alpha API to check if a node has content in unknown optional fields ([#28529](https://github.com/microsoft/FluidFramework/pull/28529)) [657114536e8](https://github.com/microsoft/FluidFramework/commit/657114536e84ed307f0dec9bd24325773485b6fb)

Object nodes whose schema sets [allowUnknownOptionalFields](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) can contain optional fields that are not in the view schema.
The content of these fields is not available through the node's properties.

The new `TreeAlpha.hasUnknownChildren` API returns `true` if a node has content in at least one unknown optional field.
To read that content, use `TreeAlpha.exportVerbose` with `KeyEncodingOptions.allStoredKeys`.

```typescript
const sf = new SchemaFactoryBeta("com.example");
class Person extends sf.object(
  "Person",
  { name: sf.string },
  { allowUnknownOptionalFields: true },
) {}

// ...

// A newer version of the application added a `nickname` field.
if (TreeAlpha.hasUnknownChildren(person)) {
  const content = TreeAlpha.exportVerbose(person, {
    keys: KeyEncodingOptions.allStoredKeys,
  });
  // { type: "com.example.Person", fields: { name: "Alice", nickname: "Ali" } }
}
```

#### Fix nodeChanged events for changes to unknown optional fields ([#28577](https://github.com/microsoft/FluidFramework/pull/28577)) [7a49a6eea05](https://github.com/microsoft/FluidFramework/commit/7a49a6eea054b594a0c0dba7a8abd2e6bef35cd7)

When another client changed an [unknown optional field](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) of an object node, subscribing to `nodeChanged` on that node caused an error to be thrown when the change was applied.
This also affected `TreeAlpha.trackObservations`, `TreeAlpha.trackObservationsOnce`, and React components using observation tracking from `@fluidframework/react`, such as `useTreeObservations` and `withTreeObservations`.

Now `nodeChanged` is emitted for these changes.
Unknown optional fields have no property, so they are not included in `changedProperties`.
Instead, the new `changedUnknownProperties` property of the event data lists their stored keys.
If only unknown optional fields changed, `changedProperties` is empty.

```typescript
TreeBeta.on(
  node,
  "nodeChanged",
  ({ changedProperties, changedUnknownProperties }) => {
    // changedProperties: property keys of known fields that changed.
    // changedUnknownProperties: stored keys of unknown optional fields that changed, or undefined if none changed.
  },
);
```

Observation tracking is invalidated when an unknown optional field changes if the tracked code observed it, for example by calling `TreeAlpha.hasUnknownChildren`.

#### Add an alpha API to get the schema of unknown fields ([#28563](https://github.com/microsoft/FluidFramework/pull/28563)) [35adb671665](https://github.com/microsoft/FluidFramework/commit/35adb671665bfbace1c52ccddc808eb3509c168d)

The new `TreeContextAlpha.unknownFieldSchemas` property maps each object node schema that has [unknown fields](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) to the schema of those fields, keyed by stored key.
The value updates when the document's stored schema changes: listen to the view's [`schemaChanged`](https://fluidframework.com/docs/api/fluid-framework/treeviewevents-interface#schemachanged-methodsignature) event to know when to read it again.
It is available on [`TreeViewAlpha`](https://fluidframework.com/docs/api/fluid-framework/treeviewalpha-interface) and on the [context](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#context-methodsignature) of any hydrated node.
It is `undefined` for [unhydrated](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) nodes, which have no view schema.

To read the content of these fields, use [`TreeAlpha.exportVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#exportverbose-methodsignature) with [`KeyEncodingOptions.allStoredKeys`](https://fluidframework.com/docs/api/fluid-framework/keyencodingoptions-enum#allstoredkeys-enummember).

##### Example

Version 1 of an application defines a `Person` with a `name` field, and allows unknown optional fields.
[`allowUnknownOptionalFields`](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature) will be enabled by default in the 3.10 release.

```typescript
const sf = new SchemaFactoryBeta("com.example");
class Person extends sf.object(
  "Person",
  { name: sf.string },
  { allowUnknownOptionalFields: true },
) {}
```

Version 2 of the application adds an optional `nickname` field:

```typescript
class Person extends sf.object(
  "Person",
  { name: sf.string, nickname: sf.optional(sf.string) },
  { allowUnknownOptionalFields: true },
) {}
```

Version 1 can still open a document after version 2 upgrades its schema, but the `nickname` field is unknown to it.
Version 1 can use `unknownFieldSchemas` to find the schema of that field, then use `exportVerbose` to read its content:

```typescript
// In version 1 of the application:
const fieldSchemas = TreeAlpha.context(person).unknownFieldSchemas?.get(Person);
// Map { "nickname" => { kind: FieldKind.Optional, simpleAllowedTypes: Map { "com.fluidframework.leaf.string" => ... }, ... } }

const content = TreeAlpha.exportVerbose(person, {
  keys: KeyEncodingOptions.allStoredKeys,
});
// { type: "com.example.Person", fields: { name: "Ali", nickname: "Al" } }
```

## 3.7.0

### Minor Changes

#### Configure how much SharedTree edit history to retain ([#28511](https://github.com/microsoft/FluidFramework/pull/28511)) [9c5a7ccd293](https://github.com/microsoft/FluidFramework/commit/9c5a7ccd293633c1359e3f572f85e0966aeed8ab)

The existing alpha SharedTree [`retainHistory`](https://fluidframework.com/docs/api/tree/sharedtreeoptions-interface#retainhistory-propertysignature) option now accepts a number in addition to a boolean.
Pass a nonnegative safe integer to retain the newest specified number of available sequenced main-branch commits, `true` to retain all available history, or `false` or `0` to disable extra retention.

```typescript
import { configuredSharedTree } from "fluid-framework/alpha";

const SharedTree = configuredSharedTree({ retainHistory: 20 });
```

Collaboration and existing branches can require retaining more commits than the configured number.
After loading a summary, trimming waits for the collaboration boundary to be reported.
The count applies to sequenced commits, not file versions or snapshots.
The policy is local to each SharedTree instance and is not persisted or sent to other clients.
History that has already been removed cannot be recovered by increasing retention.

The existing boolean behavior is unchanged, and omitting `retainHistory` still defaults to `false`.

#### TreeArrayNodes correctly handle null elements during iteration and removal ([#28519](https://github.com/microsoft/FluidFramework/pull/28519)) [8defa178a08](https://github.com/microsoft/FluidFramework/commit/8defa178a083468b6160508f35fb67026329ec34)

Null elements in a [`TreeArrayNode`](https://fluidframework.com/docs/api/fluid-framework/treearraynode-interface) are now handled correctly during iteration and by the alpha `splice` method.
Previously, encountering a `null` element during iteration or removing one with `splice` incorrectly threw an out-of-bounds error.

#### Adds debug-only checks to facilitate root cause analysis of SharedTree bugs ([#28435](https://github.com/microsoft/FluidFramework/pull/28435)) [2e08a3a09ad](https://github.com/microsoft/FluidFramework/commit/2e08a3a09adc8c4765656bb0bcad7ad305f53338)

This version adds additional runtime checks to detect errors in the rebasing (commit merging) layer.
These checks can be used by application authors when faced with a SharedTree rebasing bug.
For example:

```typescript
import { RebaseValidation } from "@fluidframework/tree/alpha";

it("repro SharedTree bug", () => {
  // Reproduce the SharedTree bug under strict rebase validation level.
  RebaseValidation.runWithLevel(RebaseValidation.Level.Strict, () => {
    // Buggy scenario
    // ...
  });
});
```

Running the test with strict validation is more likely to yield actionable feedback for SharedTree maintainers.

These checks are tree-shaken out of production builds, so they have no impact on shipped applications.

There are three levels of checking available:

- `RebaseValidation.Level.None`: No rebase validation is performed.
- `RebaseValidation.Level.Cheap`: A minimal amount of rebase validation is performed, with minimal performance overhead.
- `RebaseValidation.Level.Strict`: Extensive rebase validation is performed, with the highest performance overhead.

The level is set to `RebaseValidation.Level.Cheap` by default.
Debug builds may therefore experience asserts in scenarios where they did not before.
The level can be adjusted by calling `RebaseValidation.setLevel` or `RebaseValidation.runWithLevel`.

#### Slightly faster SharedTree initialization ([#28527](https://github.com/microsoft/FluidFramework/pull/28527)) [7402252137c](https://github.com/microsoft/FluidFramework/commit/7402252137c5f5177e127b44303e2a2b0bbcc5ae)

[`TreeView.initialize()`](https://fluidframework.com/docs/api/fluid-framework/treeview-interface#initialize-methodsignature) is now slightly faster for large schemas when debug-only checks are disabled or optimized out.
See [non-production conditional code](https://fluidframework.com/docs/api/core-utils/#nonproductionconditionalsincluded-function) for details on how bundlers remove these checks from production builds.

For a synthetic schema with **240 object types and 1,200 fields** (five fields per object type), plus an array root allowing all 240 types, warm initialization took about 7% less time in a local benchmark:

| Measurement               | Before  | After   |
| ------------------------- | ------- | ------- |
| `TreeView.initialize([])` | 5.21 ms | 4.83 ms |

The tree was initialized with an empty array: these numbers measure schema-related initialization work, not loading 240 objects.
Measurements used Node.js with debug-only checks disabled and exclude view creation.
Results depend on the schema and environment.

#### Reduce the bundle size of schema hashing ([#28496](https://github.com/microsoft/FluidFramework/pull/28496)) [c98cc8b1bde](https://github.com/microsoft/FluidFramework/commit/c98cc8b1bde38af7ead14562e02382e7d4c6a2a2)

Schema hashing uses a browser-oriented SHA-256 implementation without Node.js Buffer compatibility dependencies.
This reduces browser bundle size when using [`identifySchemaAlpha`](https://fluidframework.com/docs/api/tree#identifyschemaalpha-function).

#### Simplify the alpha schema identity API ([#28496](https://github.com/microsoft/FluidFramework/pull/28496)) [c98cc8b1bde](https://github.com/microsoft/FluidFramework/commit/c98cc8b1bde38af7ead14562e02382e7d4c6a2a2)

The alpha `identifySchema` function is renamed to [`identifySchemaAlpha`](https://fluidframework.com/docs/api/tree#identifyschemaalpha-function).
The alpha `computeSchemaHash` function is no longer exported.
To check a schema against an expected hash, pass a schema identity to the view configuration:

```typescript
const config = new TreeViewConfigurationAlpha({
  schema: MySchema,
  schemaIdentity: identifySchemaAlpha({ expectedHash: savedHash }),
});
```

If the expected hash does not match, the view construction error includes the actual hash.

#### Use stable definition ordering in schema exports ([#28544](https://github.com/microsoft/FluidFramework/pull/28544)) [30b0ce86b9c](https://github.com/microsoft/FluidFramework/commit/30b0ce86b9cdd8104b7affd25e46a86d8ec693ed)

SharedTree JSON Schema exports and schema compatibility snapshots now write node definitions in a stable identifier order, independent of definition map insertion order and locale.
Field and allowed-type ordering is unchanged.

Newly generated output may differ in definition ordering from older output.
Existing compatibility snapshots remain usable without regeneration, and ordering alone does not change schema compatibility results.
Schema hashes and persisted schema encoding are unchanged.

#### Unsafe array-to-tuple conversion is available for allowed schemas ([#28502](https://github.com/microsoft/FluidFramework/pull/28502)) [1b8870908cb](https://github.com/microsoft/FluidFramework/commit/1b8870908cb4d93d543f37f8a77f1e4ce492e539)

The alpha API `unsafeArrayToTuple` is now exported from `@fluidframework/tree/alpha` and `fluid-framework/alpha`.
It returns the original array with its type converted using [`UnionToTuple`](https://fluidframework.com/docs/api/fluid-framework/uniontotuple-typealias), allowing insertable content APIs to work when tuple type information has been lost.
Prefer preserving the tuple type with `as const` when possible.
The helper does not validate the array: if its element type includes a schema that is absent at runtime, TypeScript can accept content that fails at runtime.

See [Why is my insertable content getting typed as `never`?](https://github.com/microsoft/FluidFramework/tree/main/packages/dds/tree#why-is-my-insertable-content-getting-typed-as-never) for examples and an explanation of the runtime risks.

## 3.6.0

### Minor Changes

#### Plain and formatted text nodes support moving character ranges ([#28440](https://github.com/microsoft/FluidFramework/pull/28440)) [3eb861c0c18](https://github.com/microsoft/FluidFramework/commit/3eb861c0c1815e874f8ef00f6f0ee217515883d5)

The [PlainText.Members](https://fluidframework.com/docs/api/tree/plaintext-namespace/members-interface) API now exposes `moveRangeToIndex`, matching the existing [TreeArrayNode.moveRangeToIndex](https://fluidframework.com/docs/api/tree/treearraynode-interface#moverangetoindex-methodsignature) operation.
Both plain text and [formatted text](https://fluidframework.com/docs/api/tree/formattedtext-namespace/members-interface) nodes can now reorder ranges of text without removing and reinserting characters.

```typescript
import { PlainText } from "@fluidframework/tree/alpha";

const text = PlainText.Tree.fromString("abcdef");
text.moveRangeToIndex(4, 0, 2);
console.log(text.fullString()); // "cdabef"
```

#### Support record and map formatting in formatted text ranges ([#28458](https://github.com/microsoft/FluidFramework/pull/28458)) [6180bb2162d](https://github.com/microsoft/FluidFramework/commit/6180bb2162d68d88e7d4915a6b95139735f547ee)

`FormattedText.Members.formatRange` now supports record and map format nodes in addition to object format nodes.
Updates preserve entries not included in the update.
Set an entry to `undefined` to remove it.
Map formats accept either an object containing entries or a readonly map.
Node-valued properties and entries are cloned independently for each atom, including when copied from an existing hydrated format.
This also fixes copying hydrated node-valued properties in object formats.

```typescript
text.formatRange(0, 5, { bold: true });
text.formatRange(0, 5, { bold: undefined });
// For map formats:
text.formatRange(0, 5, new Map([["bold", true]]));
```

#### Revert to a commit directly from branch history ([#28399](https://github.com/microsoft/FluidFramework/pull/28399)) [14cfce7daed](https://github.com/microsoft/FluidFramework/commit/14cfce7daed3979b4345e283b3ac5f17da05f0e6)

Commit metadata now has a `revertTo()` method that reverts later changes on the branch from which the commit was obtained.
This supersedes the existing `revertTo()` API on the view (though that API remains available).

```typescript
// Given some arbitrary commit in the history of a particular view...
const commit = view.branchHistory.getHead()?.getParent();
// ...check whether that commit can still be reverted, then revert if so
if (commit?.revertTo === undefined) {
  throw new Error("Sorry, the requested revert can't be completed");
}
commit.revertTo();
```

If the commit is no longer reachable on its original branch, the original branch has been replaced or disposed, or a later commit changes the schema, then the revert is not possible.
In any of these cases, the `revertTo()` method will be absent (`undefined`) from the commit metadata object.
The method is also unavailable while a transaction is in progress or during change events.
Read `revertTo` from the commit metadata before each call rather than retaining the function; each obtained function can be called only once.

Custom metadata supplied to transactions and reverts is read and serialized while edits to the target checkout are disallowed.
Getters and serialization hooks that attempt to edit that tree throw an error before the edit is applied.

#### Unhydrated array range moves preserve content when the destination overlaps the source ([#28441](https://github.com/microsoft/FluidFramework/pull/28441)) [5c61971ff70](https://github.com/microsoft/FluidFramework/commit/5c61971ff709120cfe11546ef94797760ff85393)

Calling [`TreeArrayNode.moveRangeToIndex`](https://fluidframework.com/docs/api/fluid-framework/treearraynode-interface#moverangetoindex-methodsignature) with a destination gap inside the source range now leaves an [`Unhydrated`](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) array unchanged, matching the resulting array contents in the hydrated case.
Previously, these moves could reorder the array incorrectly and emit change deltas that did not match its content.

The destination gap is a position between items before the move, not an index in the resulting array.
For example, calling `array.moveRangeToIndex(1, 0, 2)` on an array containing `["a", "b", "c", "d", "e", "f"]` now leaves that array unchanged.
These overlapping moves do not emit change events on unhydrated arrays.
Hydrated arrays may still emit change events even though their content remains unchanged.

#### Add optional checksums to help catch unintended schema changes ([#28462](https://github.com/microsoft/FluidFramework/pull/28462)) [5c2ac041189](https://github.com/microsoft/FluidFramework/commit/5c2ac041189a0825272ba4311bdeb503cf12cbef)

SharedTree adds an optional schema checksum to help catch unintended view schema changes, ideally during the testing stage.

The checksum is a hash saved in application code to guard against unintended schema changes.
To enable this check, pass the saved hash as `expectedHash` to the separately imported [`identifySchema`](https://fluidframework.com/docs/api/tree#identifyschema-function) function and provide its result as the optional [`schemaIdentity`](https://fluidframework.com/docs/api/tree/treeviewconfigurationalpha-class#schemaidentity-property).
Calling `identifySchema()` without an expected hash enables schema hash telemetry without a construction check.

##### Configure the expected hash

To set the initial hash, use a non-empty placeholder and run a test that constructs the view.
Replace the placeholder with the computed hash from the error message.

```typescript
import {
  identifySchema,
  SchemaFactoryAlpha,
  StagedSchemaUpgradePolicy,
  TreeViewConfigurationAlpha,
} from "fluid-framework/alpha";

const sf = new SchemaFactoryAlpha("com.example");
const stagedNumber = sf.staged(sf.number);
class Note extends sf.object("Note", {
  text: sf.types([sf.string, stagedNumber]),
}) {}
const stagedUpgradePolicy = StagedSchemaUpgradePolicy.enabledStagedUpgrades(
  stagedNumber.metadata.stagedSchemaUpgrade!,
);

const expectedSchemaHash = "replace-with-computed-hash-from-error";

const config = new TreeViewConfigurationAlpha({
  schema: Note,
  stagedUpgradePolicy,
  schemaIdentity: identifySchema({
    // Optional.
    expectedHash: expectedSchemaHash, // Optional: enables the hash check.
  }),
});
// Throws if expectedHash does not match the current schema hash.
const view = tree.viewWith(config);
// initialize and upgradeSchema emit the target hash in Fluid Framework telemetry when schemaIdentity is provided.
view.initialize({ text: "Hello" });
```

Keep the expected hash fixed until a schema change is intentional.
If a test reports a mismatch, review the schema change.
If the change is intentional, update the expected hash with the computed hash from the error message.

#### Resolve historical node selections and text positions for presence ([#28446](https://github.com/microsoft/FluidFramework/pull/28446)) [7d20e3b8239](https://github.com/microsoft/FluidFramework/commit/7d20e3b8239418c38eea10dd955ff23572c4f53f)

The new alpha `TreeViewAlpha.locations` API allows capturing a _location_ on one view and resolving it in another view (possibly one on a different client).
The resolved position accounts for intervening edits and moves.
The primary use case for this functionality is for presence scenarios.
Selections can target entire nodes (e.g. "whole paragraph," or "todo item") or a gap within a sequence of nodes (e.g. "text caret position").

The following pseudocode illustrates how an application may use this API.

```typescript
// Use an attached main view with acknowledged edits and no open transaction.
const capture = view.locations.capture([
  { kind: "node", node: selectedImage },
  { kind: "sequence", node: characters, index: focusIndex },
  { kind: "sequence", node: characters, index: anchorIndex },
]);

// Send to another client, typically using the presence API.
publishSelection({ capture });

// On receipt, with the editor model synchronized to the local tree:
const results = view.locations.resolve(message.capture);
for (const entry of results) {
  if (entry.status === "resolved") {
    const location = entry.location;
    if (location.kind === "node") {
      highlightNode(location.node); // A local SimpleTree object.
    } else {
      showCaret(location.node, location.index); // Current array and gap.
    }
  }
  // Otherwise, entry.status is "unavailable" and entry.reason explains why,
  // or entry.status is "revision-unavailable".
  // The receiving client may be behind the sender: retry after applying
  // the inbound operations for that revision.
  // If the revision has expired instead and been trimmed, wait for a fresh presence update.
}

// Single locations do not require arrays.
const caret = view.locations.captureGap(characters, focusIndex);
const caretResult = view.locations.resolve(caret);
const selectedNode = view.locations.captureNode(selectedImage);
```

`capture` and `resolve` accept either one location or an array and return the corresponding single result or array.
The array overloads have identical per-location semantics and are more performant for many locations captured from the same revision.

Captures are opaque JSON-serializable payloads designed for transmission between clients of the same SharedTree.
Their representation is hidden with `ErasedType`; applications should transmit them unchanged (but are free to
nest them within other presence data).
For more details on the full API surface and current limitations, see the [TreeLocationResolver documentation](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/src/simple-tree/api/locations.ts).

#### Capture and resolve presence positions in plain and formatted text ([#28466](https://github.com/microsoft/FluidFramework/pull/28466)) [d603008a6c3](https://github.com/microsoft/FluidFramework/commit/d603008a6c37a1ac2d9a77c7c81469e64caaa429)

The alpha `TreeLocationResolver.captureGap` method and `kind: "sequence"` capture inputs now accept `PlainText.Tree` and schemas produced by `FormattedText.createSchema`, including subclasses, as well as array nodes.

```typescript
const selection = view.locations.captureGap(view.root.text, 2, {
  affinity: "after",
});
// selection can be resolved on another client, typically after being sent using presence APIs.
const result = otherView.locations.resolve(selection);
```

Text-based gap locations treat the string as a sequence of characters and have semantics analogous to those documented for sequences.
Their resolved indices are character indices within the string (see the documentation on `PlainText.Members` for the distinction between character indices and UTF-16 code-unit indices).

## 3.5.0

### Minor Changes

#### Add a format validator for environments that disallow dynamic code generation ([#28430](https://github.com/microsoft/FluidFramework/pull/28430)) [e3c7f0105f](https://github.com/microsoft/FluidFramework/commit/e3c7f0105fc5b16e7edff852733f4b7aeee5a5f1)

The new alpha `FormatValidatorInterpreted` validates persisted SharedTree data using TypeBox's JSON schema interpreter.
Unlike `FormatValidatorBasic`, it does not generate JavaScript functions at runtime, so it works with Content Security Policies that omit `unsafe-eval`.
Interpreted validation is slower than compiled validation, so applications without this restriction should continue to use `FormatValidatorBasic`.
SharedTree sandbox protocol validation now uses the interpreted validator so it also works in these restricted environments.

```typescript
import {
  FormatValidatorInterpreted,
  configuredSharedTreeAlpha,
} from "@fluidframework/tree/alpha";

const SharedTree = configuredSharedTreeAlpha({
  jsonValidator: FormatValidatorInterpreted,
});
```

#### Preserve tagged diagnostics when reporting sandbox session errors ([#28401](https://github.com/microsoft/FluidFramework/pull/28401)) [bcd245bd23](https://github.com/microsoft/FluidFramework/commit/bcd245bd234ed5b0549000f63cc8a2b5d142c70d)

Sandbox session errors retain their original cause and tagged telemetry properties.
Failure notifications include a validated classification code and separate protocol-only and sensitive diagnostic fields.
The Host tags protocol-only text received from the Guest as `SandboxGuestData`, and sensitive text as `UserData`.
Applications that use the Guest as a security boundary must treat this tag as untrusted, potentially sensitive data.
The Host does not send sensitive diagnostics to the Guest.
Unknown error messages are not included in the telemetry-safe session error message.
Blob-resolution errors are logged on the Host, while the Guest receives a fixed message that the service failed to resolve the handle.

#### SharedTree commit settlement events and no-change constraints are available in beta and legacy ([#28254](https://github.com/microsoft/FluidFramework/pull/28254)) [f557bb4670](https://github.com/microsoft/FluidFramework/commit/f557bb4670380db6a4bd47884403b8f3b4be6098)

You can now observe whether a local SharedTree commit is applied or dropped after the sequencing service orders it without using alpha APIs.
`CommitOutcome` and `LocalCommitEvents` are available from the `/beta` and `/legacy` entry points of `@fluidframework/tree` and `fluid-framework`.
The `changed` event is available on `TreeViewBeta` and `UntypedTreeView`, with `ChangeMetadataBeta` and `TreeBranchEventsBeta` describing its beta API.

```typescript
import { asBeta, CommitOutcome } from "fluid-framework/beta";

// ...
const betaView = asBeta(view);
const unsubscribe = betaView.events.on("changed", (metadata) => {
  if (metadata.isLocal) {
    metadata.events.on("settled", (outcome) => {
      if (outcome === CommitOutcome.FullyApplied) {
        console.log("Changes saved.");
      } else {
        console.log("Changes rejected.");
      }
    });
  }
});
```

Register the `changed` listener before making the edit or running the transaction.
Do not edit the tree synchronously from a settlement callback; schedule any retry asynchronously.

You can also use `NoChangeConstraint` through the beta transaction APIs to require that the document has not changed before a transaction is applied.
`TransactionConstraintBeta` includes this constraint, which you can supply in `RunTransactionParamsBeta.preconditions`.
These APIs are available through both `/beta` and `/legacy`.

```typescript
betaView.runTransaction(
  () => {
    // Make edits.
  },
  { preconditions: [{ type: "noChange" }] },
);
```

You can separately constrain a later revert by returning `preconditionsOnRevert: [{ type: "noChange" }]` from the transaction callback.
This option is available on `TransactionCallbackStatusBeta` and requires that the document has not changed since the transaction before applying its revert.

#### Export stored content and schema from alpha viewable trees ([#28383](https://github.com/microsoft/FluidFramework/pull/28383)) [8150149578](https://github.com/microsoft/FluidFramework/commit/8150149578686358518caedf1c4019f78c55011d)

The new `ViewableTreeAlpha` interface provides `exportVerbose` and `exportSimpleSchema` methods.
Use `asAlpha(viewableTree)` to inspect stored tree content and schema without first creating a schematized view.

## 3.4.0

### Minor Changes

#### Add experimental SharedTree sandboxing APIs ([#28382](https://github.com/microsoft/FluidFramework/pull/28382)) [e41dc04d41](https://github.com/microsoft/FluidFramework/commit/e41dc04d41d1cb21ccd48a2a1b44d817f1a33c0c)

The new alpha `Sandboxing.createHost` and `Sandboxing.createGuest` APIs synchronize a SharedTree [`ViewableTree`](https://fluidframework.com/docs/api/fluid-framework/viewabletree-interface) across a `MessagePort`.
The Host remains connected to Fluid services while the Guest exposes a normal schema-aware tree view on the other side of the message channel.

> [!IMPORTANT]
> To use Sandboxing, you must set the container runtime's [`oldestSupportedClient`](https://fluidframework.com/docs/api/container-runtime/loadcontainerruntimeparams-interface#oldestsupportedclient-propertysignature) option to `"3.4.0"` or later.

```typescript
import { asBeta } from "@fluidframework/tree/beta";
import { FormatValidatorBasic, Sandboxing } from "@fluidframework/tree/alpha";

// Create the application-owned view that remains connected to Fluid services.
const hostView = asBeta(tree.viewWith(config));

// Create the message channel that crosses the sandbox boundary.
const channel = new MessageChannel();

// Connect the Host endpoint to the collaborative tree.
const host = Sandboxing.createHost({ main: hostView, port: channel.port1 });

// Create the independent Guest tree on the other side of the channel.
const guest = await Sandboxing.createGuest({
  port: channel.port2,
  treeOptions: { jsonValidator: FormatValidatorBasic },
});

// Open a schema-aware view for application code running in the sandbox.
const guestView = guest.tree.viewWith(config);
```

#### Add an alpha incremental-summary field property ([#28285](https://github.com/microsoft/FluidFramework/pull/28285)) [5d1392bb81](https://github.com/microsoft/FluidFramework/commit/5d1392bb8170cb3dbdc6745b8e01227a20a4d75f)

The new alpha `summarizeIncrementally` property on [`FieldPropsAlpha`](https://fluidframework.com/docs/api/tree/fieldpropsalpha-interface) marks a field as an incremental-summary boundary without requiring direct use of allowed-types metadata or the [`incrementalSummaryHint`](https://fluidframework.com/docs/api/tree/#incrementalsummaryhint-variable) symbol.
This property is the preferred way to configure incremental summarization.
[`SchemaFactoryAlpha.requiredRecursive`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#requiredrecursive-property) and [`optionalRecursive`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#optionalrecursive-property) provide the same field configuration for recursive allowed types with relaxed compile-time constraints.
The [`SchemaFactoryAlpha.stagedOptional`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#stagedoptional-property) and [`stagedOptionalRecursive`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#stagedoptionalrecursive-property) field constructors also accept this option.

```typescript
const sf = new SchemaFactoryAlpha("example");

class Document extends sf.objectAlpha("Document", {
  sections: sf.required(sf.map(Section), { summarizeIncrementally: true }),
}) {}
```

## 3.3.0

### Minor Changes

#### Bug fix: revert preconditions no longer cause document corruption and other errors ([#28317](https://github.com/microsoft/FluidFramework/pull/28317)) [b4384d78657](https://github.com/microsoft/FluidFramework/commit/b4384d786575a2588b43df420d935ab749008a95)

Before this release, when a SharedTree client specified a [constraint](https://fluidframework.com/docs/data-structures/tree/transactions#constraints) as a [precondition for a revert](https://fluidframework.com/docs/api/fluid-framework/transactioncallbackstatusalpha-typealias) and (whether or not a revert was performed) such a constraint was violated,
that client could later error during the rebasing of its shared branches (when processing peer changes) or local branches
and was liable to generate invalid edits that would cause document corruption in the meantime.

#### Preserve custom commit metadata when applying serialized changes ([#28330](https://github.com/microsoft/FluidFramework/pull/28330)) [89dc7355be6](https://github.com/microsoft/FluidFramework/commit/89dc7355be6e83d18d1a02a061e9aa0987844b7a)

Changes returned by `LocalChangeMetadata.getChange()` now include the commit's custom metadata, including metadata from nested transactions.
Applying these changes to another view preserves that metadata in its branch history.

#### Reject reverts across schema changes ([#28320](https://github.com/microsoft/FluidFramework/pull/28320)) [ca6f67c1218](https://github.com/microsoft/FluidFramework/commit/ca6f67c12187c5ee423cbc2387b18e142869f015)

[`UntypedTreeViewAlpha.revertTo()`](https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface#revertto-methodsignature) now throws a usage error if any commit being reverted contains a schema change.
The operation leaves the document unchanged, preserving transaction atomicity for commits that contain both schema and data changes.
You can still revert data changes made after a schema upgrade by targeting the revision of that upgrade or a later revision.

#### createIndependentTreeAlpha no longer has the unused TSchema type parameter ([#28349](https://github.com/microsoft/FluidFramework/pull/28349)) [071fa2a9008](https://github.com/microsoft/FluidFramework/commit/071fa2a90080b9e8996a6dbe86c183dea6815aeb)

The unused `TSchema` type parameter has been removed from `createIndependentTreeAlpha`.
Calls that explicitly supply a type argument to `createIndependentTreeAlpha` must remove it.

`createIndependentTreeBeta` keeps its deprecated type parameter temporarily for compatibility, but the type parameter continues to have no effect.
Callers should omit it.

#### Record node property read types now include undefined ([#28163](https://github.com/microsoft/FluidFramework/pull/28163)) [2de794b4a74](https://github.com/microsoft/FluidFramework/commit/2de794b4a74774f3686c65e64b8fee7d7e14e481)

Reading a property from a record node is now typed as `T | undefined` instead of `T`, matching the existing runtime behavior when the key is absent.
Consumers must narrow the result before using it as `T`.

```typescript
const value = record.foo;
if (value !== undefined) {
  // Use value as T.
}
```

This is a bug fix to the `@beta` record node APIs: the previous typing incorrectly claimed that reading any key would produce a value, which could result in unexpected `undefined` values at runtime.

Note that this does not change what a record node can store; entries are still always defined.
Assigning `undefined` to a key continues to remove that entry, as before.

#### Optimize memory use of arrays when using ForestTypeOptimized ([#27386](https://github.com/microsoft/FluidFramework/pull/27386)) [0735ff53d5c](https://github.com/microsoft/FluidFramework/commit/0735ff53d5cf384ce61aef039ab3c9414871fd73)

[`ForestTypeOptimized`](https://fluidframework.com/docs/api/fluid-framework#foresttypeoptimized-variable) now more efficiently deduplicates structural information for adjacent children in [array nodes](https://fluidframework.com/docs/api/tree/treearraynode-interface) after edits.
For arrays of small, uniformly shaped subtrees, such as [`PlainText`](https://fluidframework.com/docs/api/fluid-framework/plaintext-namespace), this reduces fragmentation and can reduce memory use by approximately 60%.

## 3.2.0

### Minor Changes

#### createIdentifierIndex handles schemas with multiple identifiers consistently ([#28233](https://github.com/microsoft/FluidFramework/pull/28233)) [7663ec8ca5d](https://github.com/microsoft/FluidFramework/commit/7663ec8ca5df5ec6f60d0c6a4e9991fbb0fa5d04)

[`createIdentifierIndex`](https://fluidframework.com/docs/api/tree/#createidentifierindex-function) now indexes a node only when its schema has exactly one [`identifier`](https://fluidframework.com/docs/api/tree/schemafactory-class#identifier-property) field.
Schemas with multiple identifier fields are skipped instead of arbitrarily indexing the first identifier field.
This avoids field-order-dependent behavior while allowing identifier indexes to be created for trees containing such schemas.

Identifier indexes now also take advantage of identifier fields being immutable.
This avoids unnecessarily re-indexing existing nodes after tree edits while continuing to index newly created nodes and filter detached nodes from index results.

#### createTreeIndex now interprets object field selectors as property keys ([#28233](https://github.com/microsoft/FluidFramework/pull/28233)) [7663ec8ca5d](https://github.com/microsoft/FluidFramework/commit/7663ec8ca5df5ec6f60d0c6a4e9991fbb0fa5d04)

[`createTreeIndex`](https://fluidframework.com/docs/api/tree/#createtreeindex-function) previously interpreted keys returned by [`TreeIndexKeyFieldSelector`](https://fluidframework.com/docs/api/tree/treeindexkeyfieldselector-typealias) as stored keys. This was inconsistent with the Simple Tree schema API and caused indexes to fail when an object field's property key differed from its stored key. Object field selectors are now translated from property keys to stored keys internally. Selectors must return `undefined` for non-object schemas.

## 3.1.0

### Minor Changes

#### Fix an infinite loop bug in revertTo ([#28219](https://github.com/microsoft/FluidFramework/pull/28219)) [8c8ca60891d](https://github.com/microsoft/FluidFramework/commit/8c8ca60891da0286a5f4382323a3379369bd3847)

Fixes a bug in [`UntypedTreeViewAlpha.revertTo`](https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface#revertto-methodsignature) which could trigger an infinite loop when called.
This bug is not known to cause document corruption.

#### Fix a bug in revertTo ([#28202](https://github.com/microsoft/FluidFramework/pull/28202)) [acaed12e86d](https://github.com/microsoft/FluidFramework/commit/acaed12e86dd650cc6274beeb43e15faf8c59cf6)

Fixes a bug in [`UntypedTreeViewAlpha.revertTo`](https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface#revertto-methodsignature) which could trigger assert codes `0x7ce`, `0x8a1`, `0x695`, and possibly others.
This bug is not known to cause document corruption.

#### Support flexible indexers when creating tree indexes ([#28210](https://github.com/microsoft/FluidFramework/pull/28210)) [3920a9a6665](https://github.com/microsoft/FluidFramework/commit/3920a9a66656594a07d8e985d98732028010d90b)

[`createTreeIndex`](https://fluidframework.com/docs/api/tree/#createtreeindex-function) now accepts the new `TreeIndexKeyFieldSelector` type: either a pure callback or an object with a `get` method. This simplifies the factory to two overloads while continuing to support `Map` and `ReadonlyMap` values.

#### Fields defined with `SchemaFactoryAlpha.identifier()` now generate identifiers when omitted ([#28178](https://github.com/microsoft/FluidFramework/pull/28178)) [cf51fdd7e09](https://github.com/microsoft/FluidFramework/commit/cf51fdd7e09bceaf3ce671aa0c47715dea827e3c)

Fields defined with [`SchemaFactoryAlpha.identifier()`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#identifier-property) now correctly generate identifiers when omitted.

## 3.0.0

### Minor Changes

#### asAlpha now supports ITree ([#28011](https://github.com/microsoft/FluidFramework/pull/28011)) [4ef2d87f605](https://github.com/microsoft/FluidFramework/commit/4ef2d87f605f6d8947b691da4fbce3af6338f9b1)

The `asAlpha` function now accepts an `ITree` and returns its `ITreeAlpha` API.

```typescript
import { asAlpha, type ITree } from "@fluidframework/tree/alpha";

declare const tree: ITree;
const alphaTree = asAlpha(tree);
```

#### Require oldest supported clients to use Fluid Framework 2.0 or later ([#28127](https://github.com/microsoft/FluidFramework/pull/28127)) [98956144ada](https://github.com/microsoft/FluidFramework/commit/98956144ada9cfc3a278e73adb2d5812b5ce2a67)

Client 3.0 narrows
[`OldestSupportedClientVersion`](https://fluidframework.com/docs/api/runtime-definitions/oldestsupportedclientversion-typealias)
to stable 2.x versions and 3.x minor checkpoints whose patch is zero. The deprecated
[`MinimumVersionForCollab`](https://fluidframework.com/docs/api/runtime-definitions/minimumversionforcollab-typealias)
alias inherits the same restriction and remains available until Client 4.0.

Container runtimes now reject values below `"2.0.0"` and prerelease values. APIs that still
permit the setting to be omitted use `"2.0.0"`, with the same runtime defaults and validation
as explicitly passing `"2.0.0"`.

Before upgrading an application to Client 3.0, upgrade every active deployment that must
collaborate to Fluid Framework 2.0.0 or later. Explicit compatibility settings must use the
canonical property or Azure, ODSP, or Tinylicious service-client argument with a stable 2.x
version or a 3.x minor checkpoint such as `"3.1.0"`:

```typescript
const { container } = await azureClient.getContainer(
  id,
  schema,
  "2.0.0", // oldestSupportedClient
);
```

See [microsoft/FluidFramework#27460](https://github.com/microsoft/FluidFramework/issues/27460)
for migration context.

#### Create an independent TreeView with beta APIs ([#28138](https://github.com/microsoft/FluidFramework/pull/28138)) [1886c795d85](https://github.com/microsoft/FluidFramework/commit/1886c795d85e0ad15fa0ecf7443974a59bbaa34f)

The new [`createIndependentTreeView`](https://fluidframework.com/docs/api/tree#createindependenttreeview-function) function creates a non-collaborative [`TreeViewBeta`](https://fluidframework.com/docs/api/tree/treeviewbeta-interface) directly from a [`TreeViewConfiguration`](https://fluidframework.com/docs/api/tree/treeviewconfiguration-class).
Use this function for local data or tests that need beta view APIs without a Fluid container.

```typescript
import {
  createIndependentTreeView,
  SchemaFactory,
  TreeViewConfiguration,
} from "@fluidframework/tree/beta";

const view = createIndependentTreeView(
  new TreeViewConfiguration({ schema: SchemaFactory.number }),
);
view.initialize(42);
```

#### Rename TreeBranch and TreeBranchAlpha to UntypedTreeView ([#27932](https://github.com/microsoft/FluidFramework/pull/27932)) [22e5b4ee1cd](https://github.com/microsoft/FluidFramework/commit/22e5b4ee1cd24467e3ba5be96f5f62eb54d5249d)

`UntypedTreeView` and `UntypedTreeViewAlpha` replace the beta `TreeBranch` and alpha `TreeBranchAlpha` interfaces, clarifying that they represent tree views without known schemas. The old names remain available as deprecated compatibility aliases and will be removed in a future release.

Update API imports and type annotations to use the new names:

```typescript
// Before
import type { TreeBranch } from "fluid-framework/beta";
import type { TreeBranchAlpha } from "fluid-framework/alpha";
const betaBranch: TreeBranch = betaView.fork();
const alphaBranch: TreeBranchAlpha = alphaView.fork();

// After
import type { UntypedTreeView } from "fluid-framework/beta";
import type { UntypedTreeViewAlpha } from "fluid-framework/alpha";
const betaForkedView: UntypedTreeView = betaView.fork();
const alphaForkedView: UntypedTreeViewAlpha = alphaView.fork();
```

#### New alpha API for attaching custom metadata to commits ([#28064](https://github.com/microsoft/FluidFramework/pull/28064)) [90337165bf7](https://github.com/microsoft/FluidFramework/commit/90337165bf7f1bbe431ff6b342a457a30db7a051)

Applications can now attach arbitrary, JSON-serializable metadata to a commit, replicate it to collaborating clients, and persist it in the document.

Supply it via the new `customMetadata` field on [`RunTransactionParamsAlpha`](https://fluidframework.com/docs/api/fluid-framework/runtransactionparamsalpha-interface):

```typescript
view.runTransaction(
  () => {
    view.root.insertAtEnd("new item");
  },
  { customMetadata: { author: "alice", intent: "add-item" } },
);
```

The commit produced by reverting a `Revertible`, or by `revertTo`, can be annotated the same way via a new options argument:

```typescript
revertible.revert({
  customMetadata: { author: "alice", intent: "undo-add" },
});
view.revertTo(revision, {
  customMetadata: { author: "alice", intent: "undo-add" },
});
```

Read it back while walking the branch's [history](https://fluidframework.com/docs/api/fluid-framework/treebranchhistory-interface), via the new `custom` property on `TreeBranchCommitMetadata`:

```typescript
for (
  let commit = view.branchHistory.getHead();
  commit !== undefined;
  commit = commit.getParent()
) {
  const metadata = commit.custom;
}
```

Because a commit may be produced by nested transactions, each of which may supply metadata, `custom` is the flattened combination of them all, with the outermost transaction winning on conflicting properties.
The structural view is available as `commit.customTree`, a `CustomMetadataTree` mirroring the transaction nesting — the same relationship `labels.tree` has to a change's label set.

Metadata shares the lifetime of the commit it is attached to, so it is dropped when that commit is trimmed from the trunk, or lasts as long as the document under the `retainHistory` option on `SharedTreeOptions`.
It also travels on every annotated op and occupies summary space for as long as its commit survives, so it should be kept small.

Persisting the metadata requires new op and summary format versions, which are written only when `minVersionForCollab` is set to `2.117.0` or later; until then, metadata is kept in memory for the local session but is neither replicated nor persisted.
Raising that floor makes every subsequent op and summary use the new versions, whether or not any commit carries metadata, so deploy metadata-capable code everywhere first.
Lowering it again is lossy: a client configured to write the older format can still read metadata but strips it when encoding.

#### Tree contexts now support beta transactions ([#28116](https://github.com/microsoft/FluidFramework/pull/28116)) [9e036be7459](https://github.com/microsoft/FluidFramework/commit/9e036be7459a9a55059e662e44cd9336150e1c11)

The new [`TreeBeta.context`](https://fluidframework.com/docs/api/tree/treebeta-interface#context-methodsignature) method gets a [`TreeContextBeta`](https://fluidframework.com/docs/api/tree/treecontextbeta-interface) for a tree node.
Use this context to run synchronous or asynchronous transactions on hydrated and unhydrated nodes.
The transaction methods accept [`RunTransactionParamsBeta`](https://fluidframework.com/docs/api/tree/runtransactionparamsbeta-interface), which supports transaction labels.

Use `isView()` to determine if the context is associated with an [`UntypedTreeView`](https://fluidframework.com/docs/api/tree/untypedtreeview-interface).
If `isView()` returns `true`, TypeScript narrows the context to `UntypedTreeView`.
The view-specific transaction overloads are then available.
These overloads let a transaction callback request a rollback and return a value for each result.

The following example runs a transaction on any tree node context.
It then uses `isView()` to run a transaction that can request a rollback.

```typescript
import { TreeBeta } from "@fluidframework/tree/beta";

// ...
const context = TreeBeta.context(myNode);

const updateResult = context.runTransaction(() => {
  myNode.title = "Updated title";
  return { value: myNode.title };
});

if (context.isView()) {
  const validatedResult = context.runTransaction(() => {
    myNode.title = proposedTitle;

    // Roll back all edits in this transaction when the title is not valid.
    if (proposedTitle.length === 0) {
      return { rollback: true, value: "Title must not be empty" };
    }

    return { rollback: false, value: myNode.title };
  });

  if (!validatedResult.success) {
    showValidationError(validatedResult.value);
  }
}
```

#### Removal of direct CommonJS support ([#28124](https://github.com/microsoft/FluidFramework/pull/28124)) [0f84e3b8878](https://github.com/microsoft/FluidFramework/commit/0f84e3b8878a5e75b2253976d98fd963bbd9db88)

Direct `require()` import is no longer directly supported.
Package is transpiled as ECMAScript Module.

See [Removal of direct CommonJS support in v3.0](https://github.com/microsoft/FluidFramework/issues/27444) for more information.

#### Bug fix: forking during changed event callback is now safe ([#28008](https://github.com/microsoft/FluidFramework/pull/28008)) [53eb97dcb06](https://github.com/microsoft/FluidFramework/commit/53eb97dcb06a9563caf37275f89f20b28104461d)

[Forking](https://fluidframework.com/docs/api/fluid-framework/treeviewbeta-interface#fork-methodsignature) (beta) a view during the callback for the ["changed" event](https://fluidframework.com/docs/api/fluid-framework/treebranchevents-interface#changed-methodsignature) (alpha) emitted when a transaction is committed would create a fork with malformed change data.
This could result in asserts being triggered when utilizing the fork (including, but not limited to, error code `0x7ce`).

#### Formatted text uniform runs now account for optional formatting fields ([#28014](https://github.com/microsoft/FluidFramework/pull/28014)) [7781c1ab75f](https://github.com/microsoft/FluidFramework/commit/7781c1ab75fac1eae68725d9f01375705373296a)

`FormattedText.Members.getUniformRun` now ends a uniform run when an optional formatting field is present on only one side of a character boundary.
This prevents characters with different formatting from being included in the same uniform run.

#### Text nodes can now track insertion positions across edits ([#28045](https://github.com/microsoft/FluidFramework/pull/28045)) [8c209dcfabd](https://github.com/microsoft/FluidFramework/commit/8c209dcfabdcd204ac727a0bf553c5c8b16b56e4)

`PlainText` and `FormattedText` nodes now provide `createInsertionAnchor`, which returns an `ArrayPlaceAnchor` whose character index updates as the text is edited. Dispose the anchor when it is no longer needed.

#### Preserve enabled staged schema upgrades by default ([#28165](https://github.com/microsoft/FluidFramework/pull/28165)) [3f82e18c5f2](https://github.com/microsoft/FluidFramework/commit/3f82e18c5f2a089203605ad8fa5545d1fad9d546)

[`TreeView.upgradeSchema()`](https://fluidframework.com/docs/api/tree/treeview-interface#upgradeschema-method) now includes staged schema upgrades that are already enabled in the document, even when the view's staged upgrade policy does not select them.
This prevents a schema upgrade from accidentally attempting to narrow stored schema enabled by another client.

Set [`includeAlreadyEnabledUpgrades`](https://fluidframework.com/docs/api/tree/stagedschemaupgradepolicy-interface#includealreadyenabledupgrades-property) to `false` when creating the staged upgrade policy to require upgrades to be selected explicitly:

```typescript
const config = new TreeViewConfigurationAlpha({
  schema: AppSchema,
  stagedUpgradePolicy: {
    includeAlreadyEnabledUpgrades: false,
    ...StagedSchemaUpgradePolicy.enabledStagedUpgrades(myUpgrade),
  },
});
```

#### Remove the deprecated TreeAlpha.branch API ([#27932](https://github.com/microsoft/FluidFramework/pull/27932)) [22e5b4ee1cd](https://github.com/microsoft/FluidFramework/commit/22e5b4ee1cd24467e3ba5be96f5f62eb54d5249d)

The deprecated alpha `TreeAlpha.branch(node)` API has been removed. Use [`TreeAlpha.context(node)`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#context-methodsignature) and check [`isView()`](https://fluidframework.com/docs/api/fluid-framework/treecontextalpha-interface#isview-methodsignature) to access the untyped view for a hydrated node:

```typescript
const context = TreeAlpha.context(node);
if (context.isView()) {
  // `context` is an UntypedTreeViewAlpha here.
}
```

#### Expose schema incompatibility details on TreeViewBeta ([#28142](https://github.com/microsoft/FluidFramework/pull/28142)) [9c11c86e171](https://github.com/microsoft/FluidFramework/commit/9c11c86e171a67d8a6d9bb081895b971eeb6d5e2)

`TreeViewBeta.compatibility.discrepancies` now provides typed `SchemaDiscrepancy` objects when a view cannot access a tree because its view schema is incompatible with the stored schema.
The readonly array may include application-defined schema identifiers and field keys.
Each entry includes a `mismatch` discriminator so consumers can distinguish allowed-type, field-kind, value-schema, and node-kind differences.
Allowed-type discrepancies include staged types that are absent from the stored schema in `stagedView`, while discrepancies on staged optional fields include `viewIsStagedOptional: true`.
Staged-only differences remain compatible and do not produce discrepancies by themselves.

```typescript
const sf = new SchemaFactory("com.example");
class Todo extends sf.object("Todo", {
  title: sf.number,
}) {}

const view = asBeta(tree.viewWith(new TreeViewConfiguration({ schema: Todo })));
if (!view.compatibility.canView) {
  console.error(view.compatibility.discrepancies);
}
```

If the stored schema allows `string` for `Todo.title`, the output is:

```json
[
  {
    "mismatch": "allowedTypes",
    "location": { "nodeType": "com.example.Todo", "fieldKey": "title" },
    "view": ["com.fluidframework.leaf.number"],
    "stored": ["com.fluidframework.leaf.string"]
  }
]
```

Applications can see from `mismatch: "allowedTypes"` that the schemas differ in their allowed types, compare `view` with `stored` to determine which types each schema permits, and use `location` to find the field where the mismatch occurs.

#### SharedTree schema errors now explain the mismatch ([#27950](https://github.com/microsoft/FluidFramework/pull/27950)) [0e44043224e](https://github.com/microsoft/FluidFramework/commit/0e44043224e1ac08433f71917e4350aa7f3e4047)

Schema validation errors now report the mismatch category and attach relevant diagnostic context. Depending on the mismatch, tagged telemetry properties identify the node type, field kind, child count, expected leaf value type, actual value type, unexpected fields, or path, making invalid content easier to diagnose while allowing consumers to filter potentially sensitive user data.

When a view schema cannot access a document's stored schema, the error now reports the first schema mismatch and explains whether to initialize the document, upgrade its stored schema, use a compatible view schema, or explicitly migrate the document.

#### Require modern TypeScript module resolution ([#27970](https://github.com/microsoft/FluidFramework/pull/27970)) [325e2016ca9](https://github.com/microsoft/FluidFramework/commit/325e2016ca9978d4a1f7552c97ba34feac9df41f)

Fluid Framework Client packages no longer include type declaration compatibility entrypoints for TypeScript's legacy Node10 resolution mode (`"moduleResolution": "node"` or `"node10"`).
Applications upgrading to Fluid Framework 3.0 must use one of the following supported configurations:

- `"module": "Node16"` with `"moduleResolution": "Node16"`
- `"module": "NodeNext"` with `"moduleResolution": "NodeNext"`
- `"module": "ESNext"` with `"moduleResolution": "Bundler"`

Existing public package entrypoints exposed through `package.json` exports, including `/alpha`, `/beta`, and `/legacy`, remain available under supported module resolution modes.

See [Removal of Node10 resolutions in v3.0](https://github.com/microsoft/FluidFramework/issues/27457) for more information.

#### Schema compatibility snapshots support custom filename prefixes and suffixes ([#28100](https://github.com/microsoft/FluidFramework/pull/28100)) [8de621252b7](https://github.com/microsoft/FluidFramework/commit/8de621252b72a09bb85a9280248b03a5749af8f2)

[`snapshotSchemaCompatibility`](https://fluidframework.com/docs/api/tree#snapshotschemacompatibility-function) now accepts `snapshotFileNameFormat`, which can add a prefix and suffix around the version in generated snapshot filenames. The same format is used to discover historical snapshots, allowing multiple schema snapshot sets or unrelated JSON files to share a directory.

```typescript
snapshotSchemaCompatibility({
  // Existing options...
  snapshotFileNameFormat: {
    prefix: "point-schema-",
    suffix: "-snapshot",
  },
});
```

#### Promote array node change event deltas to beta ([#27942](https://github.com/microsoft/FluidFramework/pull/27942)) [01619385f2c](https://github.com/microsoft/FluidFramework/commit/01619385f2c4a8d5a7b38796ba8e101d3b4223ae)

[`TreeBeta.on`](https://fluidframework.com/docs/api/fluid-framework/treebeta-interface#on-methodsignature) now provides detailed delta payloads for array nodes.
The [`nodeChanged`](https://fluidframework.com/docs/api/fluid-framework/treechangeeventsbeta-interface#nodechanged-propertysignature) event reports retain, insert, and remove operations for direct array changes.
The [`treeChanged`](https://fluidframework.com/docs/api/fluid-framework/treechangeeventsbeta-interface#treechanged-propertysignature) event also identifies retained elements whose subtrees changed.

The array delta payload and operation types are now exported from the beta entrypoint.
Existing [`TreeAlpha.on`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#on-methodsignature) support remains, but is now deprecated in favor of the `TreeBeta` API.

##### Examples

For example, inserting `99` at index 1 in an array containing `[1, 2, 3]` produces the following delta.

```typescript
[
  { type: "retain", count: 1 },
  { type: "insert", count: 1 },
  { type: "retain", count: 2 },
];
```

Removing the value at index 1 from an array containing `[1, 2, 3]` produces the following delta.

```typescript
[
  { type: "retain", count: 1 },
  { type: "remove", count: 1 },
  { type: "retain", count: 1 },
];
```

The following example applies an array node's direct changes to an external array without comparing full snapshots.

```typescript
TreeBeta.on(arrayNode, "nodeChanged", ({ delta }) => {
  // Fall back to a full synchronization when a granular delta is unavailable.
  if (delta === undefined) {
    synchronizeAllItems(arrayNode);
    return;
  }

  // Track the current position in both the tree array and the displayed array.
  let index = 0;
  for (const operation of delta) {
    switch (operation.type) {
      case "retain":
        // Skip elements that were not inserted or removed.
        index += operation.count;
        break;
      case "remove":
        // Remove elements at the current position without advancing it.
        displayedItems.splice(index, operation.count);
        break;
      case "insert":
        // Read inserted values from the updated tree and add them to the display.
        displayedItems.splice(
          index,
          0,
          ...arrayNode.slice(index, index + operation.count),
        );
        index += operation.count;
        break;
    }
  }
});
```

#### Rename the alpha independent TreeView creation API ([#28138](https://github.com/microsoft/FluidFramework/pull/28138)) [1886c795d85](https://github.com/microsoft/FluidFramework/commit/1886c795d85e0ad15fa0ecf7443974a59bbaa34f)

The alpha [`independentView`](https://fluidframework.com/docs/api/tree#independentview-function) function is now deprecated.
Use [`createIndependentTreeViewAlpha`](https://fluidframework.com/docs/api/tree#createindependenttreeviewalpha-function) instead.

The function signature and behavior are unchanged.

#### Deprecated Tree APIs are removed for 3.0 ([#27911](https://github.com/microsoft/FluidFramework/pull/27911)) [c0f78a74690](https://github.com/microsoft/FluidFramework/commit/c0f78a74690726e457689bafe7aa2b38865246fe)

The following deprecated APIs have been removed:

- The `IsListener`, `Listenable`, `Listeners`, and `Off` type aliases. Import [IsListener](https://fluidframework.com/docs/api/core-interfaces/islistener-typealias), [Listenable](https://fluidframework.com/docs/api/core-interfaces/listenable-interface), [Listeners](https://fluidframework.com/docs/api/core-interfaces/listeners-typealias), and [Off](https://fluidframework.com/docs/api/core-interfaces/off-typealias) from `@fluidframework/core-interfaces` or `fluid-framework` instead.
- `asTreeViewAlpha`. Use [asAlpha](https://fluidframework.com/docs/api/fluid-framework#asalpha-function) instead.
- `TreeAlpha.branch`. Use [TreeAlpha.context(node)](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#context-methodsignature) and call [isBranch()](https://fluidframework.com/docs/api/fluid-framework/treecontextalpha-interface#isbranch-methodsignature) on the returned context to narrow it to a branch.
- The `TableSchema.InsertColumnsParameters`, `TableSchema.InsertRowsParameters`, and `TableSchema.SetCellParameters` interfaces and the Table methods that accepted them. Use the positional [insertColumns](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/table-interface#insertcolumns-methodsignature), [insertRows](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/table-interface#insertrows-methodsignature), and [setCell](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/table-interface#setcell-methodsignature) overloads instead.
- The `TableSchema.Table.removeCell(key)` overload. Pass the row and column as separate arguments to [removeCell](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/table-interface#removecell-methodsignature) instead.

The deprecated `@system` `typeNameSymbol` API has been replaced by `schemaIdentifierBrand`, which remains `@system` but is not deprecated.
The brand is retained as a compile-time optimization that enables TypeScript to handle larger schema unions.
Neither symbol is available as a runtime export; they appear only in type declarations.
Most users do not need to refer to either symbol.
Code that explicitly referenced `typeNameSymbol` should reference `schemaIdentifierBrand`.

#### The treeChanged event reserves its listener argument for event data ([#27951](https://github.com/microsoft/FluidFramework/pull/27951)) [33d86240fd4](https://github.com/microsoft/FluidFramework/commit/33d86240fd4faf63478da28e826f4c300a257c4a)

[`TreeChangeEvents.treeChanged`](https://fluidframework.com/docs/api/tree/treechangeevents-interface#treechanged-method) now declares its first listener argument as optional `unknown`.
The event's runtime behavior has not changed, but the declaration reserves that position for event data that experimental or future APIs may provide.

Most listeners require no changes.
Listeners that declare their own optional first parameter should remove it or use a wrapper so they do not interpret event data as application data.
Such listeners were already unlikely to function correctly - these changes just make the contract for use more explicit.
For example, use a zero-argument inline callback when subscribing to the stable event:

```typescript
Tree.on(node, "treeChanged", () => {
  // Read the updated tree here.
});
```

#### retainHistory now retains history in summaries ([#28036](https://github.com/microsoft/FluidFramework/pull/28036)) [3b665a2a873](https://github.com/microsoft/FluidFramework/commit/3b665a2a8731b1fd5f75dbb2dabbb42f00a10384)

The `retainHistory` option on `SharedTreeOptions` is documented as causing growth in summaries/snapshots as well as in memory, but it only ever prevented trunk commits from being evicted from memory.
Summaries continued to contain just the collaboration window, so retained history was discarded at the next summary and was unavailable to clients that loaded from it.

Summaries produced by a client with `retainHistory` enabled now contain the full trunk, matching the option's documented behavior.
History accumulated while the flag is enabled survives summarization and is available to clients that join later.
History is only retained from the point at which the flag is enabled: commits that were already evicted by a prior session cannot be recovered.

There is no change to the default (`retainHistory: false`) behavior, and no change to the persisted format.

#### Fixed bug in no-change constraint revert precondition ([#27989](https://github.com/microsoft/FluidFramework/pull/27989)) [f02e424e5d0](https://github.com/microsoft/FluidFramework/commit/f02e424e5d05f88edf2b7dcfc3b5346aeb1d997e)

The [`no-change` constraint](https://fluidframework.com/docs/api/fluid-framework/nochangeconstraint-interface),
when evaluated as a [precondition to revert](https://fluidframework.com/docs/api/fluid-framework/transactioncallbackstatusalpha-typealias),
is now violated by concurrent changes made to already removed content.
Before this version, it was only violated by concurrent changes made in the document tree.
This shift makes the behavior of the constraint consistent across revert and non-revert usages.

#### Bug fix: commit metadata access after history trimming ([#28135](https://github.com/microsoft/FluidFramework/pull/28135)) [1e5847fb3cf](https://github.com/microsoft/FluidFramework/commit/1e5847fb3cfe33c13555068a968be65997ad58b5)

Before this change, accessing the properties on a `TreeBranchCommitMetadata` object could throw an error with any the following error codes: `0xa5e`, `0xa5f`, `0xa60`, `0xd36`.
This would happen when the access was made after the corresponding commit was trimmed from history:

```typescript
const commitMetadata = view.branchHistory.getHead();

// ...History trimming occurs...

// Would assert:
console.log(commitMetadata.revision);
```

The properties now remain safe to access after the corresponding commit is trimmed from history.

#### TreeViewAlpha can now query whether a staged schema upgrade has been applied ([#27829](https://github.com/microsoft/FluidFramework/pull/27829)) [223545bdcdf](https://github.com/microsoft/FluidFramework/commit/223545bdcdff87b5dd3f117f6c35a7c3ac280e22)

A new [`isStagedUpgradeEnabled`](https://fluidframework.com/docs/api/tree/treeviewalpha-interface#isstagedupgradeenabled-methodsignature) method on [`TreeViewAlpha`](https://fluidframework.com/docs/api/tree/treeviewalpha-interface) checks whether a given [`SchemaUpgrade`](https://fluidframework.com/docs/api/tree/schemaupgrade-typealias) token has already been applied to a document's stored schema.

This is useful when gradually rolling out a staged schema upgrade via feature flags — for example, to conditionally include the upgrade token in the view configuration after a flag rollback, or to show UI that depends on the upgraded schema.

```typescript
const view = tree.viewWith(
  new TreeViewConfigurationAlpha({
    schema: mySchema,
    stagedUpgradePolicy: featureFlag.isEnabled
      ? StagedSchemaUpgradePolicy.enabledStagedUpgrades(myUpgrade)
      : StagedSchemaUpgradePolicy.restrictive,
  }),
);

// Show a "create poll" button only if the document supports the new poll schema
if (view.isStagedUpgradeEnabled(myUpgrade)) {
  showCreatePollButton();
}
```

#### Client packages now target ES2022 ([#27846](https://github.com/microsoft/FluidFramework/pull/27846)) [91c78541bdd](https://github.com/microsoft/FluidFramework/commit/91c78541bddcbca5d6c5f357b023eeaee617d885)

The TypeScript compilation `target` and `lib` for the Fluid Framework client packages have been raised from ES2021/ES2020 to **ES2022**.
The published JavaScript now uses ES2022 language features (with correspondingly less down-leveling), so consuming these packages requires a runtime that supports ES2022.
All actively supported Node.js versions and evergreen browsers already meet this requirement.

Note that Fluid Framework has not officially supported targets older than ES2022 since before 2.0: this is documented in [ClientRequirements.md](https://github.com/microsoft/FluidFramework/blob/main/ClientRequirements.md) as well as the README for every client package.

It is possible this change could impact users of less up to date JavaScript runtimes.
Impacted users can use a tool like [babel](https://babeljs.io/) to transpile out unsupported language features.

#### New alpha APIs for inspecting history and restoring past states ([#28012](https://github.com/microsoft/FluidFramework/pull/28012)) [920e94699cd](https://github.com/microsoft/FluidFramework/commit/920e94699cddb3bc77bbcc4a35bfffb228a74fce)

`UntypedTreeViewAlpha` (formerly [`TreeBranchAlpha`](https://fluidframework.com/docs/api/fluid-framework/treebranchalpha-interface)) now exposes a `branchHistory` property which returns a `TreeBranchHistory` object with:

- `commitCount`: the number of commits currently in the branch's history.
  This number grows when a new edit is made on the branch, when a branch containing new commits is merged into it, or when it is rebased onto a branch containing new commits.
  It shrinks when past commits are trimmed from the history.
- `getHeadCommit()`: returns the `TreeBranchCommitMetadata` for the branch's head commit, or `undefined` if the branch has no commits.
  Each `TreeBranchCommitMetadata` exposes the commit's `revision` string and its `parent` commit metadata, so the history can be walked backwards from the head.

A `revision` obtained this way can be passed to either of two new methods on `UntypedTreeViewAlpha` implementations:

- `revertTo(revision)`: applies a new change which reverts all changes made since `revision`.
  The generated change is subject to the same merge semantics as the reverts of individual commits, so concurrent changes sequenced before the revert which affect different parts of the document are not overwritten.
- `rewindTo(revision)`: switches the view to a new underlying branch whose head is the commit at `revision`, without applying a change.
  The original underlying branch is disposed unless it is the main branch or a shared branch, so consider `fork()`ing before rewinding if it needs to be retained.

How much history is available depends on how many commits the client retains; see the `retainHistory` option on `SharedTreeOptions`.

#### Tree containers use Fluid-owned collection types ([#27908](https://github.com/microsoft/FluidFramework/pull/27908)) [5035f7cfed4](https://github.com/microsoft/FluidFramework/commit/5035f7cfed4dedec8ded17b29be97f91f2a4b675)

[`ReadonlyArrayNode`](https://fluidframework.com/docs/api/tree/readonlyarraynode-interface), [`TreeMapNode`](https://fluidframework.com/docs/api/tree/treemapnode-interface), and [`TreeRecordNode`](https://fluidframework.com/docs/api/tree/treerecordnode-interface) now use [`FluidReadonlyArray`](https://fluidframework.com/docs/api/core-interfaces/fluidreadonlyarray-interface), [`FluidReadonlyMap`](https://fluidframework.com/docs/api/core-interfaces/fluidreadonlymap-interface), and [`FluidIterableIterator`](https://fluidframework.com/docs/api/core-interfaces/fluiditerableiterator-interface) instead of TypeScript's built-in collection and iterator types.
This prevents changes to TypeScript's standard library from introducing unintended requirements for Tree implementations.

##### Migration

Most existing assignments remain structurally compatible.
Methods available only on newer built-in collection types, such as `toReversed` and `toSorted`, are not available on Tree containers.

#### Build with TypeScript 6 ([#28052](https://github.com/microsoft/FluidFramework/pull/28052)) [7ab015c49de](https://github.com/microsoft/FluidFramework/commit/7ab015c49deec84833cdfe1fb5e1606b901f6e81)

FluidFramework Client SDK is now built using TypeScript 6. Consumers should build with TypeScript v6 or v7 or compatible tooling.

## 2.116.0

### Minor Changes

#### Improve validation in SharedTree forests ([#27920](https://github.com/microsoft/FluidFramework/pull/27920)) [9c67a984ca](https://github.com/microsoft/FluidFramework/commit/9c67a984cacefffb0c5bd0c85e9e5b838c6d72eb)

Our [ForestType](https://fluidframework.com/docs/api/tree/foresttype-interface) implementations now have better and more consistent validation of changes being applied.
This should only impact cases which have hit bugs, resulting in edits which are not valid for the tree they are being applied to.
Now the asserts should be more specific, helping to triage such issues.
This also reduces the risk of document corruption by catching invalid data earlier and more consistently.

#### Additional change validation options ([#27977](https://github.com/microsoft/FluidFramework/pull/27977)) [d3a9a3e1bf](https://github.com/microsoft/FluidFramework/commit/d3a9a3e1bf5b45f5e9bc050759729515ba070367)

Adds the following new options to `SharedTreeOptions` (alpha):

- `validateCommitsOnFirstSubmission`: (default: `false`) When `true`, validates that commits being submitted for the first time can be applied without errors to a view.
- `validateRebasedCommitsBeforeResubmission`: (default: `false`) When `true`, validates that the commits being resubmitted can be applied without errors to a view.

In the event that a commit cannot be applied, SharedTree will throw an error and will enter a "broken" state, preventing the offending commit (and any further commits) from being submitted.
This can be enabled (at the cost of performance) to improve safety against document corruption in the event of a bug in the SharedTree code:
when the additional validation is enabled, a client will error instead of potentially corrupting the document.

These flags are experimental.
We recommend turning them on (first `validateRebasedCommitsBeforeResubmission` and, if needed, `validateCommitsOnFirstSubmission`)
when trying to mitigate bugs in SharedTree or performing root cause analysis.

We recommend [configuring SharedTree](https://fluidframework.com/docs/api/fluid-framework/forestoptions-interface#forest-propertysignature) with the [optimized forest implementation](https://fluidframework.com/docs/api/tree#foresttypeoptimized-variable) to reduce the performance impact of this validation.

#### Rename minVersionForCollab to oldestSupportedClient ([#27806](https://github.com/microsoft/FluidFramework/pull/27806)) [86b912170c](https://github.com/microsoft/FluidFramework/commit/86b912170c0e12ebeb481c5201f923c72bf94498)

The cross-client compatibility parameter has new names:

- The
  [`MinimumVersionForCollab`](https://fluidframework.com/docs/api/runtime-definitions/minimumversionforcollab-typealias)
  type is now
  [`OldestSupportedClientVersion`](https://fluidframework.com/docs/api/runtime-definitions/oldestsupportedclientversion-typealias).
- [`LoadContainerRuntimeParams.minVersionForCollab`](https://fluidframework.com/docs/api/container-runtime/loadcontainerruntimeparams-interface#minversionforcollab-propertysignature)
  is now
  [`LoadContainerRuntimeParams.oldestSupportedClient`](https://fluidframework.com/docs/api/container-runtime/loadcontainerruntimeparams-interface#oldestsupportedclient-propertysignature).
- [`BaseContainerRuntimeFactoryProps.minVersionForCollab`](https://fluidframework.com/docs/api/aqueduct/basecontainerruntimefactoryprops-interface#minversionforcollab-propertysignature)
  is now
  [`BaseContainerRuntimeFactoryProps.oldestSupportedClient`](https://fluidframework.com/docs/api/aqueduct/basecontainerruntimefactoryprops-interface#oldestsupportedclient-propertysignature).
- [`createTreeContainerRuntimeFactory`](https://fluidframework.com/docs/api/fluid-static/#createtreecontainerruntimefactory-function)
  now accepts `oldestSupportedClient`.
  `minVersionForCollaboration` remains available as a deprecated overload.
- `@fluidframework/driver-definitions` now exports its minor-only version type as
  [`OldestSupportedServiceClientVersion`](https://fluidframework.com/docs/api/driver-definitions/oldestsupportedserviceclientversion-typealias),
  and
  [`ServiceOptions.oldestSupportedClient`](https://fluidframework.com/docs/api/driver-definitions/serviceoptions-interface#oldestsupportedclient-propertysignature)
  is available.
- [`AzureClient`](https://fluidframework.com/docs/api/azure-client/azureclient-class),
  [`OdspClient`](https://fluidframework.com/docs/api/odsp-client/odspclient-class),
  and
  [`TinyliciousClient`](https://fluidframework.com/docs/api/tinylicious-client/tinyliciousclient-class)
  methods now use `oldestSupportedClient` and
  [`OldestSupportedClientVersion`](https://fluidframework.com/docs/api/runtime-definitions/oldestsupportedclientversion-typealias)
  in their signatures.

The previous property and type names in `@fluidframework/runtime-definitions`,
`@fluidframework/container-runtime`, `@fluidframework/aqueduct`, and
`@fluidframework/fluid-static` are deprecated and will be removed in future
releases. Where both old and new property names remain available, specifying both
is an error. The alpha `MinimumVersionForCollaboration` type and
`ServiceOptions.minVersionForCollaboration` property are replaced directly rather
than retained as aliases.

```typescript
// Before
const runtime = await loadContainerRuntime({
  context,
  registryEntries,
  provideEntryPoint,
  minVersionForCollab: "2.40.0",
});

// After
const runtime = await loadContainerRuntime({
  context,
  registryEntries,
  provideEntryPoint,
  oldestSupportedClient: "2.40.0",
});
```

Telemetry property names are unchanged.

## 2.115.0

### Minor Changes

#### Promote FormattedText APIs to alpha ([#27843](https://github.com/microsoft/FluidFramework/pull/27843)) [71895da92a](https://github.com/microsoft/FluidFramework/commit/71895da92ad598a366694ae6cd2cd8c296533804)

The [`FormattedText`](https://fluidframework.com/docs/api/fluid-framework/formattedtext-namespace) namespace is now available from the `fluid-framework/alpha` entrypoint.
It provides a generic, collaborative rich-text domain built on SharedTree, parameterized by the formatting you want to associate with each unit of text and by any extra "atom" (embedded object) types you want to allow alongside plain characters.

Use `FormattedText.createSchema` to generate a text schema for your chosen formatting, then treat the resulting node like a formatted string.

```typescript
import { SchemaFactory } from "fluid-framework";
import { SchemaFactoryBeta } from "fluid-framework/beta";
import { FormattedText } from "fluid-framework/alpha";

// Note that a beta schema factory is currently required for use with `FormattedText`
const schemaFactory = new SchemaFactoryBeta("com.example.doc");

// Describe the formatting associated with each character.
class CharacterFormat extends schemaFactory.object("CharacterFormat", {
  bold: SchemaFactory.boolean,
  italic: SchemaFactory.boolean,
}) {}

// Generate the formatted-text schema. The last argument is the format applied
// to text inserted through the non-formatted APIs (for example `fromString`).
class RichText extends FormattedText.createSchema(
  schemaFactory,
  CharacterFormat,
  [], // No extra embedded atom types.
  { bold: false, italic: false },
) {}
```

Once you have a schema, you can construct and edit formatted text:

```typescript
// Create some text using the default format.
const text = RichText.fromString("hello world");

// Append more text with an explicit format.
text.insertAt(text.characterCount(), "!", { bold: true, italic: false });

// Bold everything from index 0 up to (but not including) index 5.
text.formatRange(0, 5, { bold: true });

// Read back the content with its associated formatting.
for (const atom of text.charactersWithFormatting()) {
  console.log(atom.content, atom.format.bold, atom.format.italic);
}
```

`FormattedText` is currently surfaced as an alpha API and is subject to change.

#### Array node deltas now cover the complete array ([#27809](https://github.com/microsoft/FluidFramework/pull/27809)) [6af2aba044](https://github.com/microsoft/FluidFramework/commit/6af2aba044e050b20386ae9e67111693117da5bd)

`ArrayNodeDeltaOp` and `ArrayNodeTreeChangedDeltaOp` sequences now include a final retain operation for an unchanged trailing portion of the array. Consumers can process the operations as a complete delta without separately retaining an omitted suffix.

Text deltas inherit the same complete-coverage behavior.

This should not break any existing users as this behavior was allowed under the old specification, but may allow some users to simplify their processing of the delta.

#### Settled change notification ([#27814](https://github.com/microsoft/FluidFramework/pull/27814)) [73360b3d70](https://github.com/microsoft/FluidFramework/commit/73360b3d7036a5ce8be1f88a1ada3cfbe680541b)

`LocalChangeMetadata` now exposes an `events: Listenable<LocalCommitEvents>` property that fires a `"settled"` event once a commit has been ordered by the sequencing service.

Once a commit is sequenced, the following guarantees hold:

1. The changes carried by the commit have been persisted and other peers are able to see them.
2. There can be no more concurrent changes sequenced before this commit, which means this commit has reached its settled form.

The `"settled"` event provides details about the outcome of applying this settled form.
This can be used by an application to determine whether any constraints associated with the commits were violated.

This event can be used by applications to inform the end user that their changes have been saved (`CommitOutcome.FullyApplied`) or rejected (`CommitOutcome.FullyDropped` and `CommitOutcome.NewContentOnly`).
It can also be used to queue up a new attempt at making the rejected changes. Note however that new edits must be made outside of the event callback.

Example:

```typescript
// Use `asAlpha` API to access the settled event API
const view = asAlpha(tree.viewWith(config));

// Function to clear all contents of the tree, with a precondition that no changes have occurred.
const clearAllContents = () => {
  view.runTransaction(
    () => {
      // Remove all contents at the root
      view.root.removeRange();
    },
    { preconditions: [{ type: "noChange" }] },
  );
};

// Register the logic for notifying the user of the outcome and allow them to retry
view.events.on("changed", (metadata) => {
  if (metadata.isLocal) {
    metadata.events.on("settled", (outcome) => {
      if (outcome === CommitOutcome.FullyApplied) {
        alert("Clear operation succeeded.");
      } else {
        const shouldTryAgain = confirm(
          "The contents have changed. Do you still want to clear everything?",
        );
        if (shouldTryAgain) {
          // It is invalid to make edits during the event callback, so we schedule the retry to occur asynchronously.
          setTimeout(clearAllContents);
        } else {
          alert("Clear operation aborted.");
        }
      }
    });
  }
});

// First attempt to clear all contents.
// This will synchronously trigger the changed "event" and register the listener for the settled event.
clearAllContents();
```

#### SharedTree now emits telemetry when it heals an unresolvable identifier on decode ([#27756](https://github.com/microsoft/FluidFramework/pull/27756)) [e5ada10ff4](https://github.com/microsoft/FluidFramework/commit/e5ada10ff41a959abe599bb407300e42e1008be3)

When [`SharedTreeOptionsBeta.healUnresolvableIdentifiersOnDecode`](https://fluidframework.com/docs/api/tree/sharedtreeoptionsbeta-interface#healunresolvableidentifiersondecode-propertysignature) is enabled and an unresolvable identifier is healed while loading a summary, SharedTree now records a `HealUnresolvableIdentifierOnDecode` telemetry event (at `LogLevel.essential`). This lets applications relying on the healing workaround detect which documents actually required healing.

This only affects applications that have opted into `healUnresolvableIdentifiersOnDecode`; the telemetry is emitted through the same logger the DDS already uses, and no behavior other than the added telemetry has changed.

#### Array insertion anchors now track their index from change deltas ([#27697](https://github.com/microsoft/FluidFramework/pull/27697)) [99d71d7054](https://github.com/microsoft/FluidFramework/commit/99d71d7054dd3ae5b2451c902bb7f7daf925c9f3)

The `@alpha` [`ArrayPlaceAnchor`](https://fluidframework.com/docs/api/tree/arrayplaceanchor-interface) returned by [`createArrayInsertionAnchor`](https://fluidframework.com/docs/api/tree/#createarrayinsertionanchor-function) now maintains its `index` incrementally from the array node's change delta instead of re-deriving it from the child that happened to sit at the anchor point when it was created. Inserts and removes before the anchor shift it, while edits after it leave it in place.

As a result, removing the child originally at the anchor's index no longer sends the anchor to the end of the array: it now stays in the gap between the surviving neighbors, which is the behavior an insertion point (such as a text cursor) needs.

Because the anchor now holds a subscription to the array node to receive those deltas, `ArrayPlaceAnchor` gained a `dispose()` method. Call it when the anchor is no longer needed to release the subscription. Interacting with an anchor after it has been disposed is invalid and will throw.

```typescript
const anchor = createArrayInsertionAnchor(array, 1);
// ... use anchor.index as content is inserted and removed around it ...
anchor.dispose(); // release the subscription when done
```

#### Rename the TextAsTree domain to PlainText ([#27853](https://github.com/microsoft/FluidFramework/pull/27853)) [cd26d781f4](https://github.com/microsoft/FluidFramework/commit/cd26d781f436da469abb79c9d63e40d3c3b8c5dc)

The experimental (`@alpha`) text domain namespace exported from `@fluidframework/tree` has been renamed: `TextAsTree` is now `PlainText`.
This is a breaking rename.

Consumers should update their imports and usages accordingly. For example:

```typescript
// Before
import { TextAsTree } from "@fluidframework/tree/alpha";
const node = TextAsTree.Tree.fromString("hello");

// After
import { PlainText } from "@fluidframework/tree/alpha";
const node = PlainText.Tree.fromString("hello");
```

The persisted schema identifiers for this domain are unchanged, so existing documents remain compatible.

#### Add getOrInsert and getOrInsertComputed methods to TreeMapNodeAlpha ([#27787](https://github.com/microsoft/FluidFramework/pull/27787)) [e84cb5f754](https://github.com/microsoft/FluidFramework/commit/e84cb5f754d4e916b02896c128c11b6526c8cef3)

[`TreeMapNodeAlpha`](https://fluidframework.com/docs/api/fluid-framework/treemapnodealpha-interface) now has `getOrInsert` and `getOrInsertComputed` methods, further aligning it with JavaScript's built-in Map API.
Both return the value at a key, first inserting a value if the map has no entry for that key: `getOrInsert` takes the fallback value directly, while `getOrInsertComputed` takes a callback which is only invoked (with the key) when an insert is needed, which is preferable when producing the fallback value is expensive.

When the fallback value is inserted and is not already a [`TreeNode`](https://fluidframework.com/docs/api/fluid-framework/treenode-class), the inserted and returned value is the result of implicitly constructing a node from it.

These methods are available on `TreeMapNodeAlpha`, which can be obtained from an existing `TreeMapNode` via `asAlpha`, or by declaring the schema with `SchemaFactoryAlpha`'s `mapAlpha`.

```typescript
const schemaFactory = new SchemaFactoryAlpha("example");
class Inventory extends schemaFactory.mapAlpha(
  "Inventory",
  schemaFactory.number,
) {}

const inventory = new Inventory(
  new Map([
    ["apples", 5],
    ["pears", 3],
  ]),
);

inventory.getOrInsert("apples", 10); // 5 (existing value returned, not overwritten)
inventory.getOrInsert("oranges", 10); // 10 (inserted and returned)

inventory.getOrInsertComputed("pears", () => computeRestockAmount()); // 3 (existing value returned, callback not invoked)
inventory.getOrInsertComputed("plums", () => computeRestockAmount()); // inserts and returns the computed value

inventory.size; // 4
```

## 2.114.0

### Minor Changes

#### Add clear method to TreeMapNodeAlpha ([#27765](https://github.com/microsoft/FluidFramework/pull/27765)) [30c889b99c](https://github.com/microsoft/FluidFramework/commit/30c889b99caca3d6ad1ab276761092d94118eab1)

[`TreeMapNodeAlpha`](https://fluidframework.com/docs/api/fluid-framework/treemapnodealpha-interface) now has a `clear` method, further aligning it with JavaScript's built-in Map API. It removes all elements from the map.

The merge semantics of `clear` are loosely specified: either of the following may occur:

- `clear` may remove all elements that were in the map when the edit was authored, even if some of those elements have since been moved elsewhere in the tree (in which case they are removed from their new location).
- `clear` may remove all elements that are in the map when the edit is sequenced, even if some of those elements were not yet in the map when the edit was authored.

This method is available on `TreeMapNodeAlpha`, which can be obtained from an existing `TreeMapNode` via `asAlpha`, or by declaring the schema with `SchemaFactoryAlpha`'s `mapAlpha`.

```typescript
const schemaFactory = new SchemaFactoryAlpha("example");
class Inventory extends schemaFactory.mapAlpha(
  "Inventory",
  schemaFactory.number,
) {}

const inventory = new Inventory(
  new Map([
    ["apples", 5],
    ["pears", 3],
  ]),
);

inventory.size; // 2
inventory.clear();
inventory.size; // 0
```

#### Add new @alpha ServiceClient API for creating and loading Fluid containers ([#27693](https://github.com/microsoft/FluidFramework/pull/27693)) [ee47192d4a](https://github.com/microsoft/FluidFramework/commit/ee47192d4ae91bc28f9154c4d1ead2acad762f3c)

This introduces an experimental (`@alpha`), service-agnostic API for working with Fluid containers whose root is an arbitrary data store, along with an in-memory implementation for testing.

The new surface is made up of:

- `ServiceClient` (`@fluidframework/driver-definitions`): the entry point for creating and loading containers. Along with it come the supporting container types (`FluidContainer`, `FluidContainerWithService`, `FluidContainerAttached`), the data store model (`DataStoreKind`, `DataStoreKey`, `DataStoreRegistry`, `DataStoreCreator`), and the generic registry primitives (`Registry`, `RegistryKey`, `lookupInRegistry`, `createBasicRegistryKey`).
- `defineDataStore` and `sharedObjectRegistryFromIterable` (`@fluidframework/shared-object-base`): build a `DataStoreKind` from a root shared object and a registry of shared object kinds.
- `defineTreeDataStore` and `instantiateTreeFirstTime` (`@fluidframework/tree`): a SharedTree-specific convenience wrapper that produces a `DataStoreKind` backed by a `TreeView`.
- `startEphemeralService` (`@fluidframework/local-driver`): starts an in-memory `EphemeralService` for tests. The service owns the lifetime of the in-memory documents and resources, and produces `ServiceClient`s connected to it (via `EphemeralService.newClient` or `EphemeralService.defaultClient`). The helpers `cleanupEphemeralService` and `getDefaultEphemeralService` manage an optional default service instance.

Apart from the `@fluidframework/local-driver` helpers (which come from `@fluidframework/local-driver/alpha`), these APIs are also re-exported from `fluid-framework`. None reference any `@legacy` types.

Example:

```typescript
import { startEphemeralService } from "@fluidframework/local-driver/alpha";
import {
  ServiceClient,
  defineTreeDataStore,
  TreeViewConfiguration,
  SchemaFactory,
} from "fluid-framework/alpha";
import { strict as assert } from "node:assert";

// Start an ephemeral in-memory service and get a ServiceClient connected to it.
const service = startEphemeralService();
const client: ServiceClient = service.defaultClient;
// Define a DataStoreKind which uses a SharedTree.
// In this case the schema is for a single number with an initializer that starts the it at 1.
// This schema is captures in the type allowing for strongly typed access to the data in the tree,
// where the type matches the schema based runtime enforcement of the schema.
const numberStore = defineTreeDataStore({
  type: "my-app-root",
  config: new TreeViewConfiguration({ schema: SchemaFactory.number }),
  initializer: () => 1,
});

// Create a container in the service with the above DataStoreKind.
// Ideally this creation would use a service independent API, and only the attach call would be service dependent,
// but that is not supported yet.
const detachedContainer1 = await client.createContainer(numberStore);
const container1 = await detachedContainer1.attach();

// We now have easy and type safe access to the data in the tree, which will be synced over the service.
assert.equal(container1.data.root, 1);

// A second client can load the same container from the service, and will see the same data.
const container2 = await client.loadContainer(container1.id, numberStore);
assert.equal(container2.data.root, 1);

// Both clients can modify the data, and the changes will be synced over the service.
container2.data.root = 2;
// Since we are using an ephemeral service, we can await the synchronization using service.synchronize.
await service.synchronize();

// And now the changes are visible for all clients.
assert.equal(container1.data.root, 2);
assert.equal(container2.data.root, 2);
```

Note that this example does a couple of things which are difficult to do with the other API surfaces:

1. It creates a container, then loads a second copy of it, allowing for collaboration. There is currently no non-legacy API surface which allows this without spawning a server process. This is also cleaner than the exacting legacy API options, and can replace the test specific APIs for this as well.
2. It creates a container which has a SharedTree at the root, and nothing else. This avoids depending on legacy DDS implementations, which is great for long-term document support and bundle size. This is currently impossible using `fluid-static`, which forces a special root data store. It is also impossible if using `aqueduct`, which forces a root directory in every data store. It can be done using the low level legacy APIs directly, but this new API for it is much simpler.
3. There is a common interface all services implement (`ServiceClient`), making the container creation part of the code work for any service implementation.

## 2.113.0

### Minor Changes

#### Enable select staged schema upgrades at runtime via view configuration ([#27542](https://github.com/microsoft/FluidFramework/pull/27542)) [44f40e8411](https://github.com/microsoft/FluidFramework/commit/44f40e8411d53bc22939a8f53343863f420bb0de)

SharedTree now supports enabling selected staged schema upgrades when initializing or upgrading a document's stored schema.
This lets applications deploy code that understands a schema change before enabling that change in documents.
It separates code rollout from feature rollout.

##### API

Pass `stagedUpgradePolicy` in the configuration object to
[`ITreeAlpha.viewWith`](https://fluidframework.com/docs/api/tree/viewabletree-interface#viewwith-methodsignature)
to select which schema upgrades to enable at runtime.

Use `StagedSchemaUpgradePolicy.enabledStagedUpgrades(...)` with `SchemaUpgrade` objects from
[`SchemaFactoryBeta.staged`](https://fluidframework.com/docs/api/tree/schemastaticsbeta-interface#staged-propertysignature)
or [`SchemaFactoryAlpha.stagedOptional`](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class#stagedoptional-property):

The following example defines a staged type, extracts its `SchemaUpgrade` token, and passes it to the view configuration so the staged type is enabled when the schema is upgraded:

```typescript
const sf = new SchemaFactoryBeta("my-app");

class ChecklistItem extends sf.object("ChecklistItem", { text: sf.string }) {}

// `staged` wraps the type so it can be enabled at runtime.
const stagedChecklist = SchemaFactoryBeta.staged(ChecklistItem);
// The SchemaUpgrade token identifies this staged type.
const checklistUpgrade = stagedChecklist.metadata.stagedSchemaUpgrade;

class AppSchema extends sf.object("AppSchema", {
  items: sf.array([sf.string, stagedChecklist]),
}) {}

const view = tree.viewWith(
  new TreeViewConfigurationAlpha({
    schema: AppSchema,
    stagedUpgradePolicy:
      StagedSchemaUpgradePolicy.enabledStagedUpgrades(checklistUpgrade),
  }),
);
```

When `stagedUpgradePolicy` is omitted or `undefined`, the default is
`StagedSchemaUpgradePolicy.restrictive`.
This excludes all staged schema upgrades, producing the most conservative stored schema.

Advanced callers can provide a custom `StagedSchemaUpgradePolicy` object:

```typescript
const enabledFeatures = new Set<SchemaUpgrade>([checklistUpgrade]);

const view = tree.viewWith(
  new TreeViewConfigurationAlpha({
    schema: AppSchema,
    stagedUpgradePolicy: {
      includeStaged: (upgrade) => enabledFeatures.has(upgrade),
      includeStagedOptional: (upgrade) => enabledFeatures.has(upgrade),
    },
  }),
);
```

This is useful for fine-grained rollout control or integration tests.

##### Pre-built Policies

The `StagedSchemaUpgradePolicy` namespace provides convenient pre-built policies:

- **`restrictive`** (default): excludes all staged upgrades.
- **`permissive`**: includes all staged upgrades. Useful in tests.
- **`enabledStagedUpgrades(...)`**: includes only the specified upgrades.

##### Production

Applications can use feature flags to control when staged schema upgrades are enabled.
Previously, enabling a staged schema required a code change that removed the staged wrapper.
With this API, the staged wrapper stays in code while `stagedUpgradePolicy` decides at runtime which documents enable it.

For example, an application adding checklist items can deploy clients that understand the new schema first,
then enable the stored-schema upgrade only where a feature flag is active:

```typescript
const sf = new SchemaFactoryBeta("example-app");

class ChecklistItem extends sf.object("ChecklistItem", {
  text: sf.string,
}) {}

const stagedChecklistItem = SchemaFactoryBeta.staged(ChecklistItem);
const checklistItemSchemaUpgrade =
  stagedChecklistItem.metadata.stagedSchemaUpgrade;

class AppSchema extends sf.object("AppSchema", {
  // `taskItem` allows plain text today; the staged type is added for future rollout.
  taskItem: sf.optional([sf.string, stagedChecklistItem]),
}) {}

const enableChecklistItems = featureFlags.enableChecklistItems;

const view = tree.viewWith(
  new TreeViewConfigurationAlpha({
    schema: AppSchema,
    stagedUpgradePolicy: enableChecklistItems
      ? StagedSchemaUpgradePolicy.enabledStagedUpgrades(
          checklistItemSchemaUpgrade,
        )
      : undefined,
  }),
);

if (view.compatibility.canInitialize) {
  // New documents include the checklist schema only while the rollout is enabled.
  view.initialize(initialContent);
} else if (view.compatibility.canUpgrade) {
  // Writes the staged type into the stored schema for this document.
  view.upgradeSchema();
}
```

Once a staged schema upgrade has been written to a document's stored schema, that change is permanent.
If `upgradeSchema` is later called from a view that does not include the previously enabled token,
it throws a `UsageError` because the new target would narrow the stored schema.

In practice, keep the upgrade token configured for as long as any document may have been upgraded.
Once the staged wrapper is removed from the code, the token is no longer needed.

##### Testing

Tests can verify that the current application version handles documents with staged types enabled.
Without such testing, it is hard to confirm that staging prepared the application—not just the schema—for the new types.

```typescript
const currentView = currentAppTree.viewWith(
  new TreeViewConfiguration({ schema: CurrentAppSchema }),
);
currentView.initialize(existingTaskDocument);
await ensureSynchronized();

const nextView = asAlpha(nextAppTree).viewWith(
  new TreeViewConfigurationAlpha({
    schema: AppSchemaWithStagedChecklist,
    stagedUpgradePolicy: StagedSchemaUpgradePolicy.enabledStagedUpgrades(
      checklistItemSchemaUpgrade,
    ),
  }),
);

// The next version can read the document, but the checklist shape is not yet
// in stored schema and cannot be written.
assert.throws(() =>
  addChecklistItem(nextView.root, { text: "Review rollout" }),
);

nextView.upgradeSchema();
await ensureSynchronized();

// Older clients are now incompatible; the next version can use the staged shape.
assert.equal(currentView.compatibility.canView, false);
addChecklistItem(nextView.root, { text: "Review rollout" });
await validateChecklistScenario(nextView);
```

#### Fix assert when inserting the same node multiple times ([#27734](https://github.com/microsoft/FluidFramework/pull/27734)) [b509d00166](https://github.com/microsoft/FluidFramework/commit/b509d00166773585c42c60e97ec30a86fbd20cd5)

When inserting the same node multiple times in a single array insertion, a `UsageError` is now thrown instead of an assert `0xa2b`.

For example, this now throws a `UsageError` with message `A "ArrayNodeTest.Item" node was provided more than once in a single insertion. A node may not be in more than one place in the tree.`:

```TypeScript
array.insertAtEnd(item, item);
```

## 2.112.0

### Minor Changes

#### Add Component utilities for composing open-polymorphic schema ([#27628](https://github.com/microsoft/FluidFramework/pull/27628)) [7a56d096bf](https://github.com/microsoft/FluidFramework/commit/7a56d096bffab133ab4e7ab9c8f9c465b7ba9e81)

A new `@alpha` `Component` namespace is now exported from `@fluidframework/tree` (and re-exported from `fluid-framework`). It provides utilities for composing independently authored application "components" that contribute to a shared configuration, which is useful for implementing ["open polymorphism"](<https://en.wikipedia.org/wiki/Polymorphism_(computer_science)>) schema patterns where the set of allowed types for a field or collection can be extended by separate libraries.

Each component is expressed as a `Component.Factory`: a function which receives a lazy reference to the composed configuration and returns the content that component contributes. Because the configuration is provided lazily, components may reference (including recursively) types contributed by other components. `Component.compose` combines a set of components into a `Component.Composed`, from which the aggregated configuration and per-component content can be read.

```typescript
/** Example application component content type. */
interface MyAppComponentContent {
  /**
   * Item types contributed by this component.
   * We are just typing them as TreeNodeSchema here to keep things simple.
   * Real use would often provide some static factory to be able to create instances, as well as some APIs all item nodes should implement.
   */
  readonly items: Component.LazyArray<TreeNodeSchema>;
}

type MyAppComponent = Component.Factory<MyAppComponentContent>;

// A simple component, which does not depend on any other context.
const textComponent: MyAppComponent = () => ({
  items: () => [() => TextItem],
});

// A component which creates an item type which recursively depends on all item types.
const containerComponent: MyAppComponent = (config) => ({
  items: () => [
    () => class extends sf.array("Container", config().getComposed("items")) {},
  ],
});

const appConfig = Component.compose([containerComponent, textComponent]);

// The config's items can now be used to create a TreeViewConfiguration, root schema, or whatever else is needed.
class Root extends sf.object("Root", {
  content: appConfig.getComposed("items"),
}) {}
```

See the worked examples in [openPolymorphism.integration.ts](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/src/test/openPolymorphism.integration.ts) for end-to-end usage with SharedTree schema.

#### Independent tree views now accept an optional telemetry logger ([#27567](https://github.com/microsoft/FluidFramework/pull/27567)) [5fbbcab0af](https://github.com/microsoft/FluidFramework/commit/5fbbcab0aff87519ae6f112611f0c1e62f30d97e)

The alpha `independentView`, `independentInitializedView`, and `createIndependentTreeAlpha` APIs now accept an optional `logger` on their options.
Previously these standalone (non-`SharedTree`) views had no way to surface telemetry,
so internal events—including those emitted when the tree enters a broken state—were dropped.
Passing a logger forwards those events to the caller's telemetry pipeline.
This makes it possible to diagnose failures in scenarios that use independent tree views, such as snapshot import/export, schema migration, and other out-of-container workflows.

Events emitted by an independent tree view are tagged with the `independentView` namespace.
If no logger is provided, behavior is unchanged and telemetry events continue to be dropped.

The `logger` option is typed as `ITelemetryBaseLogger` from `@fluidframework/core-interfaces`,
so any standard Fluid telemetry logger can be passed directly.

```typescript
// ...
const view = independentView(new TreeViewConfiguration({ schema: MySchema }), {
  logger: myTelemetryLogger,
});
// ...
```

#### Shared branch names ([#27708](https://github.com/microsoft/FluidFramework/pull/27708)) [1f08b9210b](https://github.com/microsoft/FluidFramework/commit/1f08b9210bf7ba3adbc98c45b02ab8a6a58929f5)

The existing [`createSharedBranch`](https://fluidframework.com/docs/api/tree/itreealpha-interface#createsharedbranch-methodsignature) alpha API now takes an optional `name` string parameter that is associated with the shared branch.
This name can be retrieved by passing the shared branch ID to `getSharedBranchName`.

Note that, unlike the shared branch IDs, shared branch names are not guaranteed to be unique.

##### Compatibility Implications

This change breaks compatibility in the following ways:

- A document written by a client running an earlier FF version cannot be opened by a client running this version.
- A document written by a client running this version cannot be opened by a client running an earlier FF version.
- Clients running earlier FF versions will crash upon receiving ops from clients running this version.
- Clients running this version will crash upon receiving ops from clients running earlier FF versions.

These breaks are only applicable for clients with `enableSharedBranches` turned on. Other clients are unaffected.

#### Add at, pop, shift, unshift, findLast, and findLastIndex methods to TreeArrayNodeAlpha ([#27686](https://github.com/microsoft/FluidFramework/pull/27686)) [59669008b9](https://github.com/microsoft/FluidFramework/commit/59669008b9f9f70ccb94030a6382afcdf8f28cd4)

`TreeArrayNodeAlpha` now has `at`, `pop`, `shift`, `unshift`, `findLast`, and `findLastIndex` methods, further aligning it with JavaScript's built-in Array API:

- `at(index)` `at` was already implemented at runtime, and consumers compiling with `lib: ES2022` or later could already see it through the inherited `ReadonlyArray` typings. This change adds no new runtime behavior, but makes `at` an explicitly declared, documented part of the API, independent of the consumer's TypeScript `lib` configuration.
- `unshift(...items)` is an alias for `insertAtStart`, mirroring how `push` aliases `insertAtEnd`: it inserts new item(s) at the start of the array. Unlike `Array.prototype.unshift`, it does not return the new length of the array.
- `pop()` removes and returns the last item in the array, or returns `undefined` (without modifying the array) if it is empty.
- `shift()` removes and returns the first item in the array, or returns `undefined` (without modifying the array) if it is empty.
- `findLast(predicate, thisArg?)` and `findLastIndex(predicate, thisArg?)` search the array from the last item to the first, returning the last matching item (or `undefined`) and its index (or `-1`) respectively, like their `Array.prototype` equivalents. As with `Array.prototype.findLast`, passing a type guard as the `findLast` predicate narrows the returned item's type.

These methods are available on `TreeArrayNodeAlpha`, which can be obtained from an existing `TreeArrayNode` via `asAlpha`, or by declaring the schema with `SchemaFactoryAlpha`'s `arrayAlpha`.

##### Usage

```typescript
import { SchemaFactory, asAlpha } from "@fluidframework/tree/alpha";

const sf = new SchemaFactory("example");
const Inventory = sf.array("Inventory", sf.string);
const inventory = asAlpha(new Inventory(["Apples", "Bananas", "Pears"]));

// inventory: ["Apples", "Bananas", "Pears"]
inventory.unshift("Oranges", "Grapes");
// inventory: ["Oranges", "Grapes", "Apples", "Bananas", "Pears"]

inventory.at(0); // "Oranges"
inventory.at(-1); // "Pears"
inventory.at(10); // undefined

inventory.findLast((item) => item.startsWith("G")); // "Grapes"
inventory.findLastIndex((item) => item.startsWith("G")); // 1

// inventory: ["Oranges", "Grapes", "Apples", "Bananas", "Pears"]
inventory.pop(); // "Pears"
// inventory ["Oranges", "Grapes", "Apples", "Bananas"]

inventory.shift(); // "Oranges"
// inventory: ["Grapes", "Apples", "Bananas"]
```

#### Retain history option ([#27696](https://github.com/microsoft/FluidFramework/pull/27696)) [2fa44c6ed2](https://github.com/microsoft/FluidFramework/commit/2fa44c6ed222a8ed88a632a0bf3cad0c26e72514)

Adds a new `retainHistory` flag to [`SharedTreeOptions`](https://fluidframework.com/docs/api/tree/sharedtreeoptions-interface) (defaults to `false`).
Setting `retainHistory` to `true` will prevent SharedTree from garbage-collecting historical data about old changes.
Note that this will cause unbounded growth both in memory on the client and in summaries/snapshots (the at-rest data representing a Fluid document).
For these reasons, this option is only intended for debugging and experimentation.

### Patch Changes

#### Fix insertable types when using typesRecursive with multiple allowed types ([#27698](https://github.com/microsoft/FluidFramework/pull/27698)) [b72f836d09](https://github.com/microsoft/FluidFramework/commit/b72f836d09437654e0ef5787625073f9da41cf9f)

The allowed types produced by `SchemaFactoryBeta.typesRecursive` (and `SchemaFactoryAlpha.typesRecursive`) are now processed correctly when used in a recursive schema that permits more than one type.

Previously, passing their output to a recursive schema (for example `factory.arrayRecursive` or `factory.mapRecursive`) computed the node's insertable content type as `never`.
This caused valid insertions to fail to compile.
Recursive schemas built from a `typesRecursive` list with two or more types now accept insertable content for each of the allowed types as expected.
Recursive schemas that use a single type were unaffected.

## 2.111.0

### Minor Changes

#### Add an opt-in postProcessor option when running a transaction ([#27610](https://github.com/microsoft/FluidFramework/pull/27610)) [ee981100f3f](https://github.com/microsoft/FluidFramework/commit/ee981100f3fa5fb9b5ea26b9ef62efa7e0691b69)

`RunTransactionParams` now accepts an optional `postProcessor` (used by `runTransaction` and `runTransactionAsync`). When supplied, the edits made during the transaction are post-processed when the transaction is committed, transforming the resulting squashed change. For example, post-processing could be used to "minimize" the change so that it contains no extraneous information. Such extraneous information includes data for nodes that were both created and removed within the transaction, or changes whose effects cancel out to nothing.

`postProcessor` is a type-erased handle (`TransactionPostProcessor`) whose concrete representation is an implementation detail of `@fluidframework/tree`. It is opt-in: when it is omitted the existing behavior is preserved.

Note: minimization is the first intended implementation and use of post-processing, but it is not yet available.

#### TreeView transaction APIs have been promoted to beta ([#27592](https://github.com/microsoft/FluidFramework/pull/27592)) [1ed11dbeddd](https://github.com/microsoft/FluidFramework/commit/1ed11dbeddd98fd0b788aad6f74b6d480249ce28)

The [TreeViewBeta](https://fluidframework.com/docs/api/fluid-framework/treeviewbeta-interface) interface exposes `runTransaction` and `runTransactionAsync` methods.

The [asBeta](https://fluidframework.com/docs/api/fluid-framework/#asbeta-function) helper function can be used to down-cast a `TreeView` to a `TreeViewBeta`.

```typescript
import { asBeta } from "fluid-framework/beta";
// ...
const view = asBeta(tree.viewWith(config));
const result = view.runTransaction(() => {
  // ... make edits to the tree ...
});
if (result.success === false) {
  // ... handle the failed transaction ...
}
```

> [!IMPORTANT]
> Transaction constraints are not yet available as a part of the beta transaction APIs.
> These capabilities can still be accessed via the updated alpha APIs.

**Type Name Changes**

With the introduction of new beta types, existing alpha types have been replaced with new alpha and beta variants.

| Old                             | New Alpha                            | New Beta                            |
| ------------------------------- | ------------------------------------ | ----------------------------------- |
| `RunTransactionParams`          | `RunTransactionParamsAlpha`          | `RunTransactionParamsBeta`          |
| `TransactionCallbackStatus`     | `TransactionCallbackStatusAlpha`     | `TransactionCallbackStatusBeta`     |
| `VoidTransactionCallbackStatus` | `VoidTransactionCallbackStatusAlpha` | `VoidTransactionCallbackStatusBeta` |

**Other Renames**

- `TransactionResult` (alpha) -> `TransactionVoidResult` (beta)
- `TransactionResultExt` (alpha) -> `TransactionValueResult` (beta)

## 2.110.0

### Minor Changes

#### TreeBranchAlpha.isMissingEditsFrom ([#27583](https://github.com/microsoft/FluidFramework/pull/27583)) [ef92f1f1cd8](https://github.com/microsoft/FluidFramework/commit/ef92f1f1cd880ed361e9f8efa49fb23c4ee64ca3)

Adds a new method (`isMissingEditsFrom(branch: TreeBranch): boolean`) to `TreeBranchAlpha`.
`isMissingEditsFrom` can be used to determine whether there are edits on the given `branch` that have not yet been merged into this branch.

#### Forks created on "changed" event are no longer auto-disposed ([#27580](https://github.com/microsoft/FluidFramework/pull/27580)) [ae64be7688e](https://github.com/microsoft/FluidFramework/commit/ae64be7688e26da9bfc5c0286e50d3df0647ff3a)

The "changed" event is emitted from a `TreeBranch` when a change is made to the branch.
Previously, when this event was fired due to a transaction being committed, it was possible to fork the branch in response to the "changed" event, but such a fork would be automatically disposed immediately after the event callback.
This was a bug. Such forks are no longer disposed automatically.

#### Editing a SharedTree during its change-event callbacks now consistently throws ([#27285](https://github.com/microsoft/FluidFramework/pull/27285)) [255d4505ed5](https://github.com/microsoft/FluidFramework/commit/255d4505ed574676735c6f2078199e5b29dede2a)

Editing a `SharedTree` from inside one of its change-event callbacks has always been forbidden, but some paths were not being caught: edits and the start of a transaction (along with branch operations, reverts, etc.) made while the tree was emitting its post-change notification ran to completion instead of throwing.

Such edits would apply to the tree, trigger further change notifications, and could re-enter the same listener for the resulting commits.
This can produce infinite edit loops, redundant work across clients, incorrect attribution, broken undo/redo grouping, and pollution of the outer commit's label data.

This release closes those gaps: both editing the tree and starting a transaction during a change-event callback now throw the same canonical `UsageError` as the other change-event callbacks:

> Editing the tree is forbidden during a change event callback

> Running a transaction is forbidden during a change event callback

More generally, edits should not be made in response to changes to the document.
See [Editing in response to change events](https://fluidframework.com/docs/data-structures/tree/events#editing-in-response-to-change-events) for why, and for the recommended alternatives.

#### TableSchema (beta) methods now accept positional arguments ([#27545](https://github.com/microsoft/FluidFramework/pull/27545)) [e121ff71f3e](https://github.com/microsoft/FluidFramework/commit/e121ff71f3ebed80c656315486933fe2d6859b32)

The `insertColumns`, `insertRows`, `setCell`, and `removeCell` methods on `TableSchema.Table` now accept positional arguments in addition to the existing property-bag form.
The new overloads remove a layer of object construction at call sites and make the common cases more concise.

The existing property-bag overloads continue to work but are now deprecated.
They will be removed in a future release.

##### Migration

```typescript
// ...

// Before
table.insertColumns({ columns: [columnA, columnB] });
table.insertColumns({ index: 0, columns: [columnA] });
table.insertRows({ rows: [rowA, rowB] });
table.insertRows({ index: 0, rows: [rowA] });
table.setCell({ key: { column, row }, cell });
table.removeCell({ column, row });

// After
table.insertColumns([columnA, columnB]);
table.insertColumns([columnA], 0);
table.insertRows([rowA, rowB]);
table.insertRows([rowA], 0);
table.setCell(row, column, cell);
table.removeCell(row, column);
```

## 2.103.0

Dependency updates only.

## 2.102.0

Dependency updates only.

## 2.101.0

### Minor Changes

#### Add SharedTreeOptionsBeta.healUnresolvableIdentifiersOnDecode to recover documents with corrupted identifiers ([#27281](https://github.com/microsoft/FluidFramework/pull/27281)) [d9205ddcd6a](https://github.com/microsoft/FluidFramework/commit/d9205ddcd6a9f0ec11d5422b38e30a6a91a9258c)

A SharedTree bug can result in corrupted documents due to their attach summary compressing identifier-field values in a way that cannot be uncompressed.
This bug manifested as remote clients processing the op throwing an error with the message "Unknown op space ID.".

This change adds an option (`healUnresolvableIdentifiersOnDecode`) to `configuredSharedTreeBetaLegacy` which will allow documents affected by this bug to load again when enabled.
Enabling this option carries some risk, see documentation on the interface itself for more details.

##### Who is affected

Only SharedTrees attached to a container that was already attached can be impacted.
Furthermore, this bug only occurs when the attached tree contains [`identifier`](https://fluidframework.com/docs/api/tree/schemafactory-class#identifier-property) fields which contain implicitly generated default values.

#### Fix a SharedTree document corruption bug ([#27292](https://github.com/microsoft/FluidFramework/pull/27292)) [6f4cdcb7a0a](https://github.com/microsoft/FluidFramework/commit/6f4cdcb7a0a76ba215a361c7b3a12943750fe286)

A SharedTree bug which could corrupt documents when attaching them to containers has been fixed.
See `healUnresolvableIdentifiersOnDecode` on `configuredSharedTreeBetaLegacy` for a potential mitigation path for documents that were already corrupted by this bug.

##### Who is affected

Only SharedTrees attached to a container that was already attached can be impacted.
Furthermore, this bug only occurs when the attached tree contains [`identifier`](https://fluidframework.com/docs/api/tree/schemafactory-class#identifier-property) fields which contain implicitly generated default values.

## 2.100.0

### Minor Changes

#### Node 22 is now the minimum supported Node.js version ([#27116](https://github.com/microsoft/FluidFramework/pull/27116)) [e8214d29663](https://github.com/microsoft/FluidFramework/commit/e8214d29663f5ee98d737daed82506a25d8de8d0)

All Fluid Framework client packages now require Node.js 22 or later. This aligns with the standing Node upgrade policy as Node 20 reaches end-of-life on April 30, 2026.

#### Add SchemaFactoryAlpha.stagedOptionalRecursive for recursive staged-optional fields ([#27042](https://github.com/microsoft/FluidFramework/pull/27042)) [a6e084e2b66](https://github.com/microsoft/FluidFramework/commit/a6e084e2b66a1dd020aecafc74d163806481e55c)

`SchemaFactoryAlpha.stagedOptionalRecursive(T)` is the recursive-type variant of `stagedOptional` (released in [2.93.0](https://github.com/microsoft/FluidFramework/pull/26918)). Use it for schemas whose types are recursive - the relaxed type constraints work around TypeScript's limitations with recursive schema definitions. Pair it with `ValidateRecursiveSchema` for improved type safety.

Example:

```typescript
const sf = new SchemaFactoryAlpha("my-app");
class TreeNode extends sf.objectRecursiveAlpha("TreeNode", {
  value: sf.number,
  child: sf.stagedOptionalRecursive([() => TreeNode]),
}) {}
type _check = ValidateRecursiveSchema<typeof TreeNode>;
```

See `stagedOptional` for the migration pattern (required to stagedOptional to optional).

#### Fixed incremental summary bug in SharedTree that may cause repeated summary failures eventually leading to document corruption ([#26990](https://github.com/microsoft/FluidFramework/pull/26990)) [1514c310319](https://github.com/microsoft/FluidFramework/commit/1514c310319074fca0c45449527a336d48801b84)

Incremental summary for SharedTree is off by default. This bug only affects applications that have explicitly enabled incremental summarization.

**Affected configurations**

A session could be affected if all the following were true:

- Incremental summarization was enabled (opt-in feature, off by default).
- The SharedTree schema had incremental fields nested at least 2 levels deep. For example, a map field marked with `incrementalSummaryHint` that contains objects which themselves have a map field also marked with `incrementalSummaryHint`.
- The document was summarized multiple times, with the outer incremental field changing in at least one summary while the inner incremental field remained unchanged.

**Symptoms**

Summaries would fail. Depending on the storage service, the error may appear as:

- `TypeError: Cannot read properties of undefined (reading 'trees')` (for example, when using SharePoint storage)

Repeated summary failures can cause a session to accumulate ops without a summary. Once the limit of ops without a summary is reached (~10k), further ops will be rejected, making the document read-only for that session.

**Mitigation and recovery**

- If a session is already affected, turning off incremental summarization will allow summaries to succeed again.
- Upgrade to this version to prevent further summary failures.

## 2.93.0

### Minor Changes

#### Add Fluid-controlled map and iterator interfaces ([#26951](https://github.com/microsoft/FluidFramework/pull/26951)) [4735742f15](https://github.com/microsoft/FluidFramework/commit/4735742f15718419e974ead1d5e2e809863d3723)

`TreeIndex` now extends `FluidReadonlyMap` instead of the built-in `ReadonlyMap`, and `TreeMapNodeAlpha` which extends `FluidReadonlyMap` instead of the built-in `ReadonlyMap` has been added.
This works to uncouple Fluid's public API surface to the TypeScript standard library's map types, preventing future breakage when those types change.

#### Add SchemaFactoryAlpha.stagedOptional for incremental required-to-optional field migrations ([#26918](https://github.com/microsoft/FluidFramework/pull/26918)) [fb808eb085d](https://github.com/microsoft/FluidFramework/commit/fb808eb085d17612cfb96f2731457f9851986429)

`SchemaFactoryAlpha.stagedOptional(T)` enables incremental migration of a field from required to
optional. It creates a field that is optional in the view schema but stored as required in the
stored schema until all clients have been upgraded, avoiding the need for a coordinated
simultaneous deployment.

Migration path:

1. Start with `sf.required(T)` - all clients require the field.
2. Deploy `sf.stagedOptional(T)` - new clients see the field as optional and can read documents
   whether the field is present or absent, but the stored schema stays required so old clients
   are not broken. Writing `undefined` is blocked at runtime during this phase.
3. Deploy `sf.optional(T)` once all clients have been updated - the stored schema becomes
   optional and the field can be cleared.

#### Promote tree index APIs from alpha to beta ([#26993](https://github.com/microsoft/FluidFramework/pull/26993)) [37f2f17c118](https://github.com/microsoft/FluidFramework/commit/37f2f17c118baea142b0e842f5b262255d8bb12c)

The following APIs have been promoted from `@alpha` to `@beta`:

- `TreeIndex`
- `TreeIndexKey`
- `TreeIndexNodes`
- `createTreeIndex`
- `IdentifierIndex`
- `createIdentifierIndex`

Additionally, the following `@fluidframework/core-interfaces` types have been promoted from `@alpha` to `@beta`:

- `FluidReadonlyMap`
- `FluidIterable`
- `FluidIterableIterator`
- `FluidMap`

## 2.92.0

### Minor Changes

#### The deprecated getBranch API has been removed ([#26796](https://github.com/microsoft/FluidFramework/pull/26796)) [e80a48e25e](https://github.com/microsoft/FluidFramework/commit/e80a48e25ebab540ce9a0093edc12b9aa5ab03fb)

To obtain a branch-like object, create a view from your tree via `viewWith`.
Or, use `TreeAlpha.context` to get a view from a `TreeNode`.

#### Array node nodeChanged events now include a delta payload (via TreeAlpha) ([#26677](https://github.com/microsoft/FluidFramework/pull/26677)) [bf02e33aed](https://github.com/microsoft/FluidFramework/commit/bf02e33aed74295840ffa5b6ef889860d58f5654)

The `nodeChanged` event for array nodes (accessed via `TreeAlpha.on`) now provides a `delta` field, a sequence of `ArrayNodeDeltaOp` values that describe exactly what changed in the array. This lets you efficiently sync an external representation with tree changes, without taking a snapshot of the old state or diffing the entire array.

The delta follows [Quill](https://quilljs.com/docs/)-style semantics: each op covers a contiguous run of positions in the array before the change.

- `{ type: "retain", count: N }`—N elements stayed in place. Their positions are unchanged, though their contents may have changed (which would fire separate `nodeChanged` events on those elements).
- `{ type: "insert", count: N }`—N elements were inserted; read their values from the current tree at these positions.
- `{ type: "remove", count: N }`—N elements were removed.

Trailing unchanged elements are not represented by a trailing `"retain"` op.

Use `TreeAlpha.on` to subscribe to the richer alpha events. The data passed to the callback is typed as `NodeChangedDataAlpha<TNode>`:

- Object, map, and record nodes receive `NodeChangedDataProperties` (with a required `changedProperties` set).
- Array nodes receive `NodeChangedDataDelta` (with a `delta` field).

`TreeBeta.on` is unchanged and does not include delta information.

##### Example: Applying a Delta to a Plain Array Mirror

```typescript
// Walk the delta to keep a plain JS array in sync with an array node.
// retain = advance past unchanged elements,
// insert = splice in new elements,
// remove = splice out removed elements.
const mirror: number[] = [1, 2, 3];

TreeAlpha.on(myArrayNode, "nodeChanged", ({ delta }) => {
  let readPos = 0; // position in the current (post-change) tree
  let writePos = 0; // position in the mirror array

  for (const op of delta ?? []) {
    if (op.type === "retain") {
      writePos += op.count;
      readPos += op.count;
    } else if (op.type === "insert") {
      const newItems = Array.from(
        { length: op.count },
        (_, i) => myArrayNode[readPos + i],
      );
      mirror.splice(writePos, 0, ...newItems);
      writePos += op.count;
      readPos += op.count;
    } else if (op.type === "remove") {
      mirror.splice(writePos, op.count);
    }
  }
});
```

##### Example: Narrowing the Union in a Generic Handler

```typescript
TreeAlpha.on(node as TreeNode, "nodeChanged", (data) => {
  if ("delta" in data) {
    // Array node — data is NodeChangedDataDelta
    console.log("array changed, delta:", data.delta);
  } else {
    // Object/map/record node — data is NodeChangedDataProperties
    console.log("properties changed:", data.changedProperties);
  }
});
```

> **Note:** The `delta` value may be `undefined` in two cases:
>
> - The node was created locally and has not yet been inserted into a document tree (a known temporary limitation).
> - The document was updated in a way that required multiple internal change passes in a single operation (for example, a data change combined with a schema upgrade).

#### Add TreeArrayNodeAlpha with a new splice method ([#26740](https://github.com/microsoft/FluidFramework/pull/26740)) [f2b0cf9176](https://github.com/microsoft/FluidFramework/commit/f2b0cf917609b84952db2b9492867e70e0d57981)

Adds a `splice` method on `TreeArrayNodeAlpha` that supports removing and inserting items in a single operation to align with JavaScript's Array splice API.
Returns the removed items as an array.
Supports negative `start` indices (wraps from end).
Optional `deleteCount` (omitting removes everything from `start` onward).
The alpha API is accessible by an `asAlpha` cast on existing TreeArrayNodes, or using `schemaFactoryAlpha`.
`arrayAlpha` nodes are accepted wherever `TreeArrayNode` is expected, but not the reverse.
`asAlpha` is bidirectional since it's the same underlying schema.

##### Usage

```typescript
import {
  SchemaFactory,
  SchemaFactoryAlpha,
  asAlpha,
} from "@fluidframework/tree";

// Using asAlpha to cast an existing TreeArrayNode
const sf = new SchemaFactory("example");
const Inventory = sf.array("Inventory", sf.string);
const inventory = new Inventory(["Apples", "Bananas", "Pears"]);
const inventoryAlpha = asAlpha(inventory);

// Using SchemaFactoryAlpha so splice is available directly
const sf = new SchemaFactoryAlpha("example");
const Inventory = sf.arrayAlpha("Inventory", sf.string);
const inventoryAlpha = new Inventory(["Apples", "Bananas", "Pears"]);

// Remove 2 items starting at index 0, insert new items in their place
const removed = inventoryAlpha.splice(0, 2, "Oranges", "Grapes");
// removed: ["Apples", "Bananas"]
// inventory: ["Oranges", "Grapes", "Pears"]

// Removed everything from index 1 onward (omitting deleteCount)
const rest = inventoryAlpha.splice(1);
// rest: ["Grapes", "Pears"]
// inventory: ["Oranges"]
```

## 2.91.0

### Minor Changes

#### Adds withDefault API to allow defining default values for required and optional fields ([#26502](https://github.com/microsoft/FluidFramework/pull/26502)) [44fdd9421e4](https://github.com/microsoft/FluidFramework/commit/44fdd9421e4d0bfa3cdfa9ab3672ebf3c0ad20a6)

The `withDefault` API is now available on `SchemaFactoryAlpha`. It allows you to specify default values for fields,
making them optional in constructors even when the field is marked as required in the schema.
This provides a better developer experience by reducing boilerplate when creating objects.

The `withDefault` API wraps a field schema and defines a default value to use when the field is not provided during
construction. The default value must be of an allowed type of the field. You can provide defaults in two ways:

- **A value**: When a value is provided directly, the data is copied for each use to ensure independence between instances
- **A generator function**: A function that is called each time to produce a fresh value

Defaults are evaluated eagerly during node construction.

##### Required fields with defaults

```typescript
import { SchemaFactoryAlpha, TreeAlpha } from "@fluidframework/tree/alpha";

const sf = new SchemaFactoryAlpha("example");

class Person extends sf.objectAlpha("Person", {
  name: sf.required(sf.string),
  age: sf.withDefault(sf.required(sf.number), -1),
  role: sf.withDefault(sf.required(sf.string), "guest"),
}) {}

// Before: all fields were required
// const person = new Person({ name: "Alice", age: -1, role: "guest" });

// After: fields with defaults are optional
const person = new Person({ name: "Alice" });
// person.age === -1
// person.role === "guest"

// You can still provide values to override the defaults
const admin = new Person({ name: "Bob", age: 30, role: "admin" });
```

##### Optional fields with custom defaults

Optional fields (`sf.optional`) already default to `undefined`, but `withDefault` allows you to specify a different
default value:

```typescript
class Config extends sf.object("Config", {
  timeout: sf.withDefault(sf.optional(sf.number), 5000),
  retries: sf.withDefault(sf.optional(sf.number), 3),
}) {}

// All fields are optional, using custom defaults when not provided
const config = new Config({});
// config.timeout === 5000
// config.retries === 3

const customConfig = new Config({ timeout: 10000 });
// customConfig.timeout === 10000
// customConfig.retries === 3
```

##### Value defaults vs function defaults

When you provide a value directly, the data is copied for each use, ensuring each instance is independent:

```typescript
class Metadata extends sf.object("Metadata", {
  tags: sf.array(sf.string),
  version: sf.number,
}) {}

class Article extends sf.object("Article", {
  title: sf.required(sf.string),

  // a node is provided directly, it is copied for each use
  metadata: sf.withDefault(
    sf.optional(Metadata),
    new Metadata({ tags: [], version: 1 }),
  ),

  // also works with arrays
  authors: sf.withDefault(sf.optional(sf.array(sf.string)), []),
}) {}

const article1 = new Article({ title: "First" });
const article2 = new Article({ title: "Second" });

// each article gets its own independent copy
assert(article1.metadata !== article2.metadata);
article1.metadata.version = 2; // Doesn't affect article2
assert(article2.metadata.version === 1);
```

Alternatively, you can use generator functions to explicitly create new instances:

```typescript
class Article extends sf.object("Article", {
  title: sf.required(sf.string),

  // generators are called each time to create a new instance
  metadata: sf.withDefault(
    sf.optional(Metadata),
    () => new Metadata({ tags: [], version: 1 }),
  ),
  authors: sf.withDefault(sf.optional(sf.array(sf.string)), () => []),
}) {}
```

Insertable object literals, arrays, and map objects can be used in place of node instances in both static defaults
and generator functions:

```typescript
class Article extends sf.object("Article", {
  title: sf.required(sf.string),

  // plain object literal instead of new Metadata(...)
  metadata: sf.withDefault(sf.optional(Metadata), () => ({
    tags: [],
    version: 1,
  })),

  // plain array instead of new ArrayNode(...)
  authors: sf.withDefault(sf.optional(sf.array(sf.string)), () => [
    "anonymous",
  ]),
}) {}
```

###### Dynamic defaults

Generator functions are called each time a new node is created, enabling dynamic defaults:

```typescript
class Document extends sf.object("Document", {
  id: sf.withDefault(sf.required(sf.string), () => crypto.randomUUID()),
  title: sf.required(sf.string),
}) {}

const doc1 = new Document({ title: "First Document" });
const doc2 = new Document({ title: "Second Document" });
// doc1.id !== doc2.id (each gets a unique UUID)
```

Generator functions also work with primitive types:

```typescript
let counter = 0;

class GameState extends sf.object("GameState", {
  playerId: sf.withDefault(sf.required(sf.string), () => `player-${counter++}`),
  score: sf.withDefault(sf.required(sf.number), () =>
    Math.floor(Math.random() * 100),
  ),
  isActive: sf.withDefault(sf.required(sf.boolean), () => counter % 2 === 0),
}) {}
```

##### Recursive types

`withDefaultRecursive` is available for use inside recursive schemas. Use `objectRecursiveAlpha` (rather than
`objectRecursive`) when defining recursive schemas with defaults, as it correctly makes defaulted fields optional in
the constructor for all field kinds including `requiredRecursive`. It works the same as `withDefault` but is
necessary to avoid TypeScript's circular reference limitations.

```typescript
class TreeNode extends sf.objectRecursiveAlpha("TreeNode", {
  value: sf.number,
  label: SchemaFactoryAlpha.withDefaultRecursive(
    sf.optional(sf.string),
    "untitled",
  ),
  child: sf.optionalRecursive([() => TreeNode]),
}) {}

// `label` is optional in the constructor — the default is used when omitted
const leaf = new TreeNode({ value: 1 });
// leaf.label === "untitled"

const root = new TreeNode({ value: 0, label: "root", child: leaf });
// root.label === "root"
// root.child.label === "untitled"
```

> **Warning:** Be careful about using the recursive type itself as a default value — this is likely to cause
> infinite recursion at construction time, since creating the default value would trigger the same default again.
> Instead, use a primitive or a separate node type as the default:
>
> ```typescript
> const DefaultTag = sf.objectRecursiveAlpha("Tag", {
>   id: sf.number,
>   child: sf.optionalRecursive([() => TreeNode]),
> });
>
> class TreeNode extends sf.objectRecursiveAlpha("TreeNode", {
>   value: sf.number,
>   // ✅ Safe: default is a non-recursive node
>   tag: SchemaFactoryAlpha.withDefaultRecursive(
>     sf.optional(DefaultTag),
>     () => new DefaultTag({ id: 0, child: new DefaultTag({ id: 1 }) }),
>   ),
>   child: sf.optionalRecursive([() => TreeNode]),
> }) {}
> ```
>
> The following definition for child would cause infinite recursion at construction time:
>
> ```typescript
> child: SchemaFactoryAlpha.withDefaultRecursive(
>   sf.optionalRecursive([() => TreeNode]),
>   () => new TreeNode({ value: 0 }),
> );
> ```

> The infinite recursion can be solved by passing in undefined explicitly but it is
> recommended to not use defaults in this case:
>
> ```typescript
> child: SchemaFactoryAlpha.withDefaultRecursive(
>   sf.optionalRecursive([() => TreeNode]),
>   () => new TreeNode({ value: 0, child: undefined }),
> );
> ```

##### Type safety

The default value (or the value returned by a generator function) must be of an allowed type for the field. TypeScript
enforces this at compile time:

```typescript
// ✅ Valid: number default for number field
sf.withDefault(sf.optional(sf.number), 8080);

// ✅ Valid: generator returns string for string field
sf.withDefault(sf.optional(sf.string), () => "localhost");

// ❌ TypeScript error: string default for number field
sf.withDefault(sf.optional(sf.number), "8080");

// ❌ TypeScript error: generator returns number for string field
sf.withDefault(sf.optional(sf.string), () => 8080);
```

## 2.90.0

### Minor Changes

#### Add alpha TextAsTree domain for collaboratively editable text ([#26568](https://github.com/microsoft/FluidFramework/pull/26568)) [06736bd81de](https://github.com/microsoft/FluidFramework/commit/06736bd81dea4c8e44cb13304f471a7b1bca42bd)

A newly exported `TextAsTree` alpha namespace has been added with an initial version of collaboratively editable text.
Users of SharedTree can add `TextAsTree.Tree` nodes to their tree to experiment with it.

#### Added new TreeAlpha.context(node) API ([#26432](https://github.com/microsoft/FluidFramework/pull/26432)) [ffa62f45e2c](https://github.com/microsoft/FluidFramework/commit/ffa62f45e2ca6c6106c67ed94f69359336823516)

This release introduces a node-scoped context that works for both hydrated and [unhydrated](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) [TreeNodes](https://fluidframework.com/docs/api/fluid-framework/treenode-class).
The new `TreeContextAlpha` interface exposes `runTransaction` / `runTransactionAsync` methods and an `isBranch()` type guard.
`TreeBranchAlpha` now extends `TreeContextAlpha`, so you can keep using branch APIs when available.

##### Migration

If you previously used `TreeAlpha.branch(node)` to discover a branch, switch to `TreeAlpha.context(node)` and check `isBranch()`:

```ts
import { TreeAlpha } from "@fluidframework/tree/alpha";

const context = TreeAlpha.context(node);
if (context.isBranch()) {
  // Same branch APIs as before
  context.fork();
}
```

`TreeAlpha.branch(node)` is now deprecated.
Prefer the context API above.

##### New transaction entry point

You can now run transactions from a node context, regardless of whether the node is hydrated:

```ts
// A synchronous transaction without a return value
const context = TreeAlpha.context(node);
context.runTransaction(() => {
  node.count += 1;
});
```

```ts
// An asynchronous transaction with a return value
const context = TreeAlpha.context(node);
const result = await context.runTransactionAsync(async () => {
  await doWork(node);
  return { value: node.foo };
});
```

#### Promote checkSchemaCompatibilitySnapshots to beta ([#26288](https://github.com/microsoft/FluidFramework/pull/26288)) [eb4ef62672d](https://github.com/microsoft/FluidFramework/commit/eb4ef62672d33f6a903e3726b58d1f65c24d9150)

[`checkSchemaCompatibilitySnapshots`](https://fluidframework.com/docs/api/fluid-framework#checkschemacompatibilitysnapshots-function) has been promoted to `@beta`.
It is recommended that all SharedTree applications use this API to write schema compatibility tests.

Usage should look something like:

```typescript
import fs from "node:fs";
import path from "node:path";

import { snapshotSchemaCompatibility } from "@fluidframework/tree/beta";

// The TreeViewConfiguration the application uses, which contains the application's schema.
import { treeViewConfiguration } from "./schema.js";
// The next version of the application which will be released.
import { packageVersion } from "./version.js";

// Provide some way to run the check in "update" mode when updating snapshots is intended.
const regenerateSnapshots = process.argv.includes("--snapshot");

// Setup the actual test. In this case using Mocha syntax.
describe("schema", () => {
  it("schema compatibility", () => {
    // Select a path to save the snapshots in.
    // This will depend on how your application organizes its test data.
    const snapshotDirectory = path.join(
      import.meta.dirname,
      "../../../src/test/snapshotCompatibilityCheckerExample/schema-snapshots",
    );
    snapshotSchemaCompatibility({
      snapshotDirectory,
      fileSystem: { ...fs, ...path },
      version: packageVersion,
      minVersionForCollaboration: "2.0.0",
      schema: treeViewConfiguration,
      mode: regenerateSnapshots ? "update" : "assert",
    });
  });
});
```

## 2.83.0

### Minor Changes

#### Fix false positive error from FormatValidator ([#26372](https://github.com/microsoft/FluidFramework/pull/26372)) [adad917d30](https://github.com/microsoft/FluidFramework/commit/adad917d30e251f4bfd510e7a1ebc4a73bd1f7ee)

Users of the alpha API [FormatValidatorBasic](https://fluidframework.com/docs/api/fluid-framework/#formatvalidatorbasic-variable)
could hit an "Invalid JSON." error when parsing data.
This would occur where the result of evaluating "[MinimumVersionForCollab](https://fluidframework.com/docs/api/runtime-definitions/minimumversionforcollab-typealias) \< 2.74.0"
differed between the client encoding the data and the client decoding it.
For example opening an old document with a new client that sets `MinimumVersionForCollab = 2.74.0` would throw this error.
This has been fixed: this case will no longer throw.

#### New beta ExtensibleUnionNode API ([#26438](https://github.com/microsoft/FluidFramework/pull/26438)) [05f716ffb5](https://github.com/microsoft/FluidFramework/commit/05f716ffb56e280624e65853dd9291411ee752ff)

The new `ExtensibleUnionNode` API allows for creation of unions which can tolerate future additions not yet known to the current code.

```typescript
const sf = new SchemaFactoryBeta("extensibleUnionNodeExample.items");
class ItemA extends sf.object("A", { x: sf.string }) {}
class ItemB extends sf.object("B", { x: sf.number }) {}

class AnyItem extends ExtensibleUnionNode.createSchema(
  [ItemA, ItemB], // Future versions may add more members here
  sf,
  "ExtensibleUnion",
) {}
// Instances of the union are created using `create`.
const anyItem = AnyItem.create(new ItemA({ x: "hello" }));
// Reading the content from the union is done via the `union` property,
// which can be `undefined` to handle the case where a future version of this schema allows a type unknown to the current version.
const childNode: ItemA | ItemB | undefined = anyItem.union;
// To determine which member of the union was present, its schema can be inspected:
const aSchema = Tree.schema(childNode ?? assert.fail("No child"));
assert.equal(aSchema, ItemA);
```

#### Improve error messages when failing to construct nodes ([#26433](https://github.com/microsoft/FluidFramework/pull/26433)) [8c612c6f2b](https://github.com/microsoft/FluidFramework/commit/8c612c6f2bc04a1fc1cdc54e620c2180eb73b107)

The error messages when constructing tree nodes have been improved.
Several cases now list not only the schema identifiers, but also schema names which can help when there are identifier collisions and make it easier to find the implementations.
Additionally some cases which did not include what schema were encountered and which were allowed now include both.

## 2.82.0

### Minor Changes

#### Promote MinimumVersionForCollab to beta ([#26342](https://github.com/microsoft/FluidFramework/pull/26342)) [2bb53c5c3f1](https://github.com/microsoft/FluidFramework/commit/2bb53c5c3f1aa9e3232d4a1f1e4a6a32d09248eb)

Promotes the [MinimumVersionForCollab](https://fluidframework.com/docs/api/runtime-definitions/minimumversionforcollab-typealias) type to beta, and adds option to [configuredSharedTreeBeta](https://fluidframework.com/docs/api/fluid-framework#configuredsharedtreebeta-function) for specifying it when creating a new `SharedTree`.

This allows users to opt into new features and optimizations that are only available when certain minimum version thresholds are guaranteed.
For more details, see [FluidClientVersion](https://fluidframework.com/docs/api/fluid-framework#fluidclientversion-variable)

##### Example usage

```typescript
// Configure SharedTree DDS to limit the features it requires of collaborators and future document users to only those available in version `2.80.0` and later, overriding the `MinimumVersionForCollab` provided by the runtime (default: "2.0.0").
// Edits made to this DDS by this client might cause clients older than the specified version to be unable to open the document and/or error out of collaboration sessions.
const SharedTree = configuredSharedTreeBeta({
  minVersionForCollab: FluidClientVersion.v2_80,
});
```

#### Add "push" as alias for insertAtEnd on TreeArrayNode ([#26260](https://github.com/microsoft/FluidFramework/pull/26260)) [e2ed71b014d](https://github.com/microsoft/FluidFramework/commit/e2ed71b014d44762e433841cada4667dd501e9c1)

Adds `push` as an alias to make the API more intuitive and reduce friction for both `LLM`-generated code and developers familiar with JavaScript array semantics.

##### Usage

```typescript
import { TreeArrayNode } from "@fluidframework/tree";

// `inventory` is a TreeArrayNode from your schema.
inventory.push({ name: "Apples", quantity: 3 });

// Insert multiple items in one call.
inventory.push(
  TreeArrayNode.spread([
    { name: "Oranges", quantity: 2 },
    { name: "Bananas", quantity: 5 },
  ]),
);
```

#### Promote TableSchema APIs to beta ([#26339](https://github.com/microsoft/FluidFramework/pull/26339)) [36a625a3058](https://github.com/microsoft/FluidFramework/commit/36a625a305878a267d2010ace377ff0d80d3367d)

Promotes the `SharedTree` [TableSchema](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace) from alpha to beta.
These APIs can now be imported via `@fluidframework/tree/beta`.
Documents from before this are not supported with the beta version of the schema to ensure orphan cell invariants can be guaranteed.

#### Fix bug in multi-step move of array elements ([#26344](https://github.com/microsoft/FluidFramework/pull/26344)) [1bca56c3fb2](https://github.com/microsoft/FluidFramework/commit/1bca56c3fb2ade3ad876e8761366053e5295490b)

A multi-step move can be authored by moving the same array element multiple times within the scope of a single transaction.
Such multi-step would lead to errors in the following scenarios:

- Reverting a multi-step move would fail with error code 0x92a on the peer attempting the revert, thus putting the peer in a broken read-only state without corrupting the document.
- If the set of pending edits generated by a peer included an edit with a multi-step move, followed by further edits to any of the moved items, reconciling these edits with concurrent edits sequenced earlier could lead to a document corruption with error code 0x9c7.

These operations are now safe.

#### Adds optional "label" parameter to runTransaction for grouping changes ([#25938](https://github.com/microsoft/FluidFramework/pull/25938)) [cca4db29c72](https://github.com/microsoft/FluidFramework/commit/cca4db29c722aca3fbfa5c0b45a852cd8499a17a)

Transaction labels can be used to group multiple changes for undo/redo, where groups of changes with the same label can be undone together. When multiple labels are used in nested transactions, only the outermost label will be used.

The following example demonstrates how to implement label-based undo/redo grouping. It listens to the `changed` event on the checkout to collect all commits with the same label into a group. When `undoLatestGroup()` is called, all transactions in that group are reverted together with a single operation.

```typescript
interface LabeledGroup {
  label: unknown;
  revertibles: { revert(): void }[];
}

const undoGroups: LabeledGroup[] = [];

// The callback on the "changed" event can be used to group the commits.
view.checkout.events.on("changed", (meta, getRevertible) => {
  // Only process local edits, not remote changes or Undo/Redo operations
  if (getRevertible !== undefined && meta.kind === CommitKind.Default) {
    const label = meta.label;
    const revertible = getRevertible();

    // Check if the latest group contains the same label.
    const latestGroup = undoGroups[undoGroups.length - 1];
    if (
      label !== undefined &&
      latestGroup !== undefined &&
      label === latestGroup.label
    ) {
      latestGroup.revertibles.push(revertible);
    } else {
      undoGroups.push({ label, revertibles: [revertible] });
    }
  }
});

const undoLatestGroup = () => {
  const latestGroup =
    undoGroups.pop() ?? fail("There are currently no undo groups.");
  for (const revertible of latestGroup.revertibles.reverse()) {
    revertible.revert();
  }
};

// Group multiple transactions with the same label
view.runTransaction(
  () => {
    view.root.content = 1;
  },
  { label: "EditGroup" },
);
view.runTransaction(
  () => {
    view.root.content = 2;
  },
  { label: "EditGroup" },
);
view.runTransaction(
  () => {
    view.root.content = 3;
  },
  { label: "EditGroup" },
);

// This would undo all three transactions together.
undoLatestGroup();
// view.root.content is now back to 0 (the initial state).
```

## 2.81.0

### Minor Changes

#### `getRevertible` has moved onto `ChangeMetadata` ([#26215](https://github.com/microsoft/FluidFramework/pull/26215)) [922f579381](https://github.com/microsoft/FluidFramework/commit/922f5793816586c18594e0880ccc0f37b22dc895)

The `getRevertible` factory provided by the `changed` event is now exposed on the `ChangeMetadata` object instead of as
the second callback parameter. The second parameter is deprecated and will be removed in a future release.

##### Why this change?

Keeping all per-change data on `ChangeMetadata` makes the API:

1. Easier to discover.
1. Easier to ignore.
1. Require less parameter churn to use.
1. Consistent with the `getChange` API, which is also only available on local commits.

##### Migration

**Before (deprecated):**

The `getRevertible` argument passed to the event had the following shape:

|               | Data change        | Schema change |
| ------------- | ------------------ | ------------- |
| Local change  | `() => Revertible` | `undefined`   |
| Remote change | `undefined`        | `undefined`   |

```typescript
checkout.events.on("changed", (_data, getRevertible) => {
  if (getRevertible !== undefined) {
    const revertible = getRevertible();
    // ...
  }
});
```

**After:**

The new `getRevertible` property has the following shape:

|               | Data change        | Schema change     |
| ------------- | ------------------ | ----------------- |
| Local change  | `() => Revertible` | `() => undefined` |
| Remote change | `undefined`        | `undefined`       |

```typescript
checkout.events.on("changed", ({ getRevertible }) => {
  const revertible = getRevertible?.();
  if (revertible !== undefined) {
    // ...
  }
});
```

This applies potentially anywhere you listen to `changed` (for example on `TreeViewAlpha.events`/`TreeBranchEvents`).

## 2.80.0

### Minor Changes

#### TreeBranch operations throw when called during transactions ([#26097](https://github.com/microsoft/FluidFramework/pull/26097)) [33b1ec0827c](https://github.com/microsoft/FluidFramework/commit/33b1ec0827c433ce9afc126f26457a9245bd43eb)

This breaking change only affects the behavior of `TreeBranch` methods (currently released as beta).

- Invoking `TreeBranch.fork()` now throws an error if a transaction is ongoing on the branch.
- Invoking `TreeBranch.merge(sourceBranch)` now throws an error if a transaction is ongoing on the source branch.
  As before, it also throws an error if a transaction is ongoing on the target (i.e., `this`) branch.
- Invoking `TreeBranch.rebaseOnto(targetBranch)` now throws an error if a transaction is ongoing on the target branch.
  As before, it also throws an error if a transaction is ongoing on the source (i.e., `this`) branch.

These new restrictions insulate branches and their dependents from experiencing incomplete transaction changes.
This is important because incomplete transaction changes may not uphold application invariants.

In scenarios that experience the new errors, application authors should consider whether the ongoing transaction can safely be closed before invoking these methods.

## 2.74.0

### Minor Changes

#### Fixed bug in sending of revert edits after an aborted transaction ([#25978](https://github.com/microsoft/FluidFramework/pull/25978)) [93ec6c77dab](https://github.com/microsoft/FluidFramework/commit/93ec6c77dab27bd65c2b04862f578ac3876b2cbe)

Aborting a transaction used to put the tree in a state that would trigger an assert when sending some undo/redo edits to peers.
This would prevent some undo/redo edits from being sent and would put the tree in a broken state that prevented any further edits.
This issue could not have caused document corruption, so reopening the document was a possible remedy.
Aborting a transaction no longer puts the tree in such a state, so it is safe to perform undo/redo edits after that.

## 2.73.0

### Minor Changes

#### Schema snapshot compatibility checker ([#25861](https://github.com/microsoft/FluidFramework/pull/25861)) [e5be416321](https://github.com/microsoft/FluidFramework/commit/e5be4163210ef68b7f8a7c10502f4871c30ec9f3)

This change adds alpha APIs for creating snapshots of view schema and testing their compatibility for the purposes
of schema migrations.

New APIs:

- `checkCompatibility` - Checks the compatibility of the view schema which created the document against the view schema
  being used to open it.
- `importCompatibilitySchemaSnapshot` - Parse a JSON representation of a tree schema into a concrete schema.
- `exportCompatibilitySchemaSnapshot` - Returns a JSON representation of the tree schema for snapshot compatibility checking.

##### Example: Current view schema vs. historical view schema

An application author is developing an app that has a schema for storing 2D Points.
They wish to maintain backwards compatibility in future versions and avoid changing their view schema in a way that breaks
this behavior.
When introducing a new initial schema, they persists a snapshot using `exportCompatibilitySchemaSnapshot`:

```ts
const factory = new SchemaFactory("test");

// The past view schema, for the purposes of illustration. This wouldn't normally appear as a concrete schema in the test
// checking compatibility, but rather would be loaded from a snapshot.
class Point2D extends factory.object("Point", {
  x: factory.number,
  y: factory.number,
}) {}
const viewSchema = new TreeViewConfiguration({ schema: Point2D });
const encodedSchema = JSON.stringify(
  exportCompatibilitySchemaSnapshot(viewSchema),
);
fs.writeFileSync("PointSchema.json", encodedSchema);
```

Next they create a regression test to ensure that the current view schema can read content written by the original view
schema (`SchemaCompatibilityStatus.canUpgrade`). Initially `currentViewSchema === Point2D`:

```ts
const encodedSchema = JSON.parse(fs.readFileSync("PointSchema.json", "utf8"));
const oldViewSchema = importCompatibilitySchemaSnapshot(encodedSchema);

// Check to see if the document created by the historical view schema can be opened with the current view schema
const compatibilityStatus = checkCompatibility(
  oldViewSchema,
  currentViewSchema,
);

// Check to see if the document created by the historical view schema can be opened with the current view schema
const backwardsCompatibilityStatus = checkCompatibility(
  oldViewSchema,
  currentViewSchema,
);

// z is not present in Point2D, so the schema must be upgraded
assert.equal(backwardsCompatibilityStatus.canView, false);

// The schema can be upgraded to add the new optional field
assert.equal(backwardsCompatibilityStatus.canUpgrade, true);
```

Additionally, they a regression test to ensure that older view schemas can read content written by the current view
schema (`SchemaCompatibilityStatus.canView`):

```ts
// Test what the old version of the application would do with a tree using the new schema:
const forwardsCompatibilityStatus = checkCompatibility(
  currentViewSchema,
  oldViewSchema,
);

// If the old schema set allowUnknownOptionalFields, this would be true, but since it did not,
// this assert will fail, detecting the forwards compatibility break:
// this means these two versions of the application cannot collaborate on content using these schema.
assert.equal(forwardsCompatibilityStatus.canView, true);
```

Later in the application development cycle, the application author decides they want to change their Point2D to
a Point3D, adding an extra field:

```ts
// Build the current view schema
const schemaFactory = new SchemaFactory("test");
class Point3D extends schemaFactory.object("Point", {
  x: factory.number,
  y: factory.number,

  // The current schema has a new optional field that was not present on Point2D
  z: factory.optional(factory.number),
}) {}
```

The test first compatibility test will pass as the Point2D schema is upgradeable to a Point3D schema.
However, the second compatibility test fill fail as an application using the Point2D view schema cannot collaborate on
content authored using the Point3D schema.

## 2.72.0

### Minor Changes

#### `formatVersion` removed from the options passed to `configuredSharedTree` ([#25752](https://github.com/microsoft/FluidFramework/pull/25752)) [df533906e3](https://github.com/microsoft/FluidFramework/commit/df533906e3a8e5d54024009704ca0c0eedb95e95)

Note: this change may break users of alpha APIs. See below for details.

`SharedTreeOptions` (which is passed to `configuredSharedTree`) no longer includes a `formatVersion: SharedTreeFormatVersion[keyof SharedTreeFormatVersion]` field.
The concept of `SharedTreeFormatVersion` has been removed altogether.
Instead, users are expected to leverage the already existing `minVersionForCollab` field.

For migration purposes, the mapping from `SharedTreeFormatVersion` to `minVersionForCollab` is as follows:

- `SharedTreeFormatVersion.v1`: no supported equivalent
- `SharedTreeFormatVersion.v2`: no supported equivalent
- `SharedTreeFormatVersion.v3`: `minVersionForCollab: FluidClientVersion.v2_0`
- `SharedTreeFormatVersion.v5`: `minVersionForCollab: FluidClientVersion.v2_43`
- `SharedTreeFormatVersion.vSharedBranches`: `minVersionForCollab: FluidClientVersion.v2_43` + `SharedTreeOptions.enableSharedBranches`

The values for which there is no supported equivalent `minVersionForCollab` were never given official support.
[Contact](https://github.com/microsoft/FluidFramework/issues) the Fluid Framework team if you need help migrating away from them.

#### Expose staged, types, stagedRecursive and typesRecursive on SchemaFactoryBeta ([#25779](https://github.com/microsoft/FluidFramework/pull/25779)) [75d7f113e4](https://github.com/microsoft/FluidFramework/commit/75d7f113e4a5492221201f7ee3585a16e5d1790f)

These APIs were previously only available on `SchemaFactoryAlpha`, but are now available on `SchemaFactoryBeta`.

## 2.71.0

### Minor Changes

#### delete keyword support for ObjectNodes ([#25738](https://github.com/microsoft/FluidFramework/pull/25738)) [31dca54e30](https://github.com/microsoft/FluidFramework/commit/31dca54e303003fde9eddbaab56f89671a1b5884)

Added support for using the `delete` keyword to remove content under optional fields for ObjectNodes.

```ts
// This is now equivalent to node.foo = undefined
delete node.foo;
```

#### Add IndependentTree API ([#25785](https://github.com/microsoft/FluidFramework/pull/25785)) [21c4245a25](https://github.com/microsoft/FluidFramework/commit/21c4245a25f60f939434b65c5555b13a4d54ea17)

New `IndependentTreeAlpha` and `IndependentTreeBeta` APIs provide similar utility to the existing alpha [`IndependentView`](https://fluidframework.com/docs/api/tree#independentview-function) API, except providing access to the [`ViewableTree`](https://fluidframework.com/docs/api/fluid-framework/viewabletree-interface).

This allows for multiple views (in sequence, not concurrently) to be created to test things like schema upgrades and incompatible view schema much more easily (see example below).
For `IndependentTreeAlpha`, this also provides access to `exportVerbose` and `exportSimpleSchema` from [`ITreeAlpha`](https://fluidframework.com/docs/api/tree/itreealpha-interface).

An example of how to use `createIndependentTreeBeta` to create multiple views to test a schema upgrade:

```typescript
const tree = createIndependentTreeBeta();

const stagedConfig = new TreeViewConfiguration({
  schema: SchemaFactoryAlpha.types([
    SchemaFactory.number,
    SchemaFactoryAlpha.staged(SchemaFactory.string),
  ]),
});
const afterConfig = new TreeViewConfigurationAlpha({
  schema: [SchemaFactory.number, SchemaFactory.string],
});

// Initialize tree
{
  const view = tree.viewWith(stagedConfig);
  view.initialize(1);
  view.dispose();
}

// Do schema upgrade
{
  const view = tree.viewWith(afterConfig);
  view.upgradeSchema();
  view.root = "A";
  view.dispose();
}

// Can still view tree with staged schema
{
  const view = tree.viewWith(stagedConfig);
  assert.equal(view.root, "A");
  view.dispose();
}
```

## 2.70.0

### Minor Changes

#### All non-structurally named beta schema factory APIs now support node schema metadata ([#25685](https://github.com/microsoft/FluidFramework/pull/25685)) [6d8c0ca181](https://github.com/microsoft/FluidFramework/commit/6d8c0ca181c7ed7c600e56197ed4bc75cfbba3db)

The "options" parameter which allows providing metadata for `TreeNodeSchema` is now available consistently on `SchemaFactoryBeta`,
not just `SchemaFactoryAlpha` and a subset of `SchemaFactoryBeta`.

#### A minimal set of branching APIs has been promoted to beta. ([#25744](https://github.com/microsoft/FluidFramework/pull/25744)) [32cc2c75d8](https://github.com/microsoft/FluidFramework/commit/32cc2c75d82c35403caa91e67e81f71baee5d092)

The following APIs have been promoted to beta in `@fluidframework/tree`:

- `TreeBranch.fork()`
- `TreeBranch.merge()`
- `TreeBranch.rebaseOnto()`
- `TreeBranch.dispose()`
- `TreeView.fork()`

These APIs enable applications to implement basic local branching flows.

#### Promote FluidSerializableAsTree APIs from alpha to beta ([#25693](https://github.com/microsoft/FluidFramework/pull/25693)) [43fbc54d05](https://github.com/microsoft/FluidFramework/commit/43fbc54d05351d06c4bc20d1e6f5ca732775f605)

`FluidSerializableAsTree` may now be imported from `/beta`.

#### Update TableSchema APIs (alpha) to accept SchemaFactoryBeta in addition to SchemaFactoryAlpha ([#25613](https://github.com/microsoft/FluidFramework/pull/25613)) [1bdf44ac5a](https://github.com/microsoft/FluidFramework/commit/1bdf44ac5a93bcd1956e15e54c46a16ad2d1c005)

Makes the [TableSchema](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace) APIs more flexible, and prepares them for future promotion to beta themselves.

#### Added `Tree.ensureSchema` ([#25740](https://github.com/microsoft/FluidFramework/pull/25740)) [8213407b3f](https://github.com/microsoft/FluidFramework/commit/8213407b3fe93f0e35925b1dcd7e799501cb0e92)

This helper function allows content to be tagged with a schema type before being inserted into the tree.
This allows content that would otherwise be ambiguous to be well-defined, without having to wrap it in a node constructor.

Example:

```typescript
const sf = new SchemaFactory("example");
class Dog extends sf.object("Dog", { name: sf.string() }) {}
class Cat extends sf.object("Cat", { name: sf.string() }) {}
class Root extends sf.object("Root", { pet: [Dog, Cat] }) {}
// ...
const pet = { name: "Max" };
view.root.pet = pet; // Error: `pet` is ambiguous - is it a Dog or a Cat?
view.root.pet = new Dog(pet); // This works, but has the overhead of creating a Dog node before the insertion actually happens.
TreeAlpha.ensureSchema(Dog, pet); // Instead, this tags the `pet` object as a Dog...
view.root.pet = pet; // So now there is no error for a normal insertion - it's a Dog.
```

This function works by leveraging the new `schemaSymbol`, which is also available for use.
See its documentation for more information.

## 2.63.0

### Minor Changes

#### Stabilize allowUnknownOptionalFields to beta [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

When constructing object node schema with `SchemaFactoryBeta.object` or `SchemaFactoryBeta.objectRecursive` you can now provide the `allowUnknownOptionalFields` option as well as other `metadata` which were previously only available in `SchemaFactoryAlpha.objectAlpha` and `SchemaFactoryAlpha.objectRecursive`.

Additionally the alpha interface `SchemaFactoryObjectOptions` has been renamed to `ObjectSchemaOptionsAlpha` to better align with the other related types.

#### Alpha APIs for annotated allowed types have been refactored [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

Staged allowed types must now be run through `SchemaFactoryAlpha.types` to convert them into an [`AllowedTypes`](https://fluidframework.com/docs/api/tree/allowedtypes-typealias).
This change also means that it is now possible to use the produced `AllowedTypesFull` in non-alpha APIs since it implements `AllowedTypes`.

Reading data out of `ImplicitAllowedTypes` should now be done via `normalizeAllowedTypes` which now returns a `AllowedTypesFull` providing access to all the data in a friendly format.

#### Add TreeBeta.create [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

Adds `TreeBeta.create`, which is a more stable version of the existing [`TreeAlpha.create`](https://fluidframework.com/docs/api/tree/treealpha-interface#create-methodsignature).
The only difference is the new `TreeBeta.create` does not support the `@alpha` [`UnsafeUnknownSchema`](https://fluidframework.com/docs/api/tree/unsafeunknownschema-typealias) option.

#### Add SchemaFactoryAlpha.typesRecursive and SchemaFactoryAlpha.stagedRecursive [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

With these new APIs, it is now possible to [`stage`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class#staged-property) changes to recursive types.

#### Add FluidSerializableAsTree domain for representing trees of serializable data (alpha) [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

Like [JsonAsTree](https://fluidframework.com/docs/api/tree/jsonastree-namespace/), but also supports [Fluid Handles](https://fluidframework.com/docs/concepts/handles).

#### Promote Record node types and factories to beta [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

Record tree node schema may now be declared using [SchemaFactoryBeta](https://fluidframework.com/docs/api/tree/schemafactorybeta-class) in addition to [SchemaFactoryAlpha](https://fluidframework.com/docs/api/tree/schemafactoryalpha-class).

#### Promote importConcise and exportConcise to beta [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

`importConcise` and `exportConcise` were previously available via [TreeAlpha](https://fluidframework.com/docs/api/tree/treealpha-interface).
They may now also be accessed via [TreeBeta](https://fluidframework.com/docs/api/tree/treebeta-interface).

Note that the beta form of `importConcise` does not support [UnsafeUnknownSchema](https://fluidframework.com/docs/api/fluid-framework/unsafeunknownschema-typealias).

#### MinimumVersionForCollab is now used in place of tree's alpha FluidClientVersion [9b89d8f90f8](https://github.com/microsoft/FluidFramework/commit/9b89d8f90f8a4533d3cda786189421f48d6d4bab)

`FluidClientVersion`: No longer used as the type for Fluid Client versions in APIs/codecs (for example, `oldestCompatibleClient`).
Additionally, `FluidClientVersion` is now a const object with members that declare specific [`MinimumVersionForCollab`](https://fluidframework.com/docs/api/runtime-definitions/minimumversionforcollab-typealias) versions.
These are intended to be used with APIs that require a version (such as `TreeAlpha.exportCompressed`).

`CodecWriteOptions` and `SharedTreeOptions`: `oldestCompatibleClient` has been replaced by `minVersionForCollab`.
See migration guide below.

`TreeAlpha.exportCompressed`: The `options` parameter previously had `oldestCompatibleClient` and now has `minVersionForCollab`.
Migrating requires a rename. Existing `FluidClientVersion.*` values are now `MinimumClientVersion`s.

##### Migrating

If an application is calling `loadContainerRuntime` directly and previously specified the minimum client version when
initializing Shared Tree like:

```ts
    const factory = configuredSharedTree({ ..., oldestCompatibleClient: FluidClientVersion.v2_52 });
```

Then the new implementation depends on how the application initializes Fluid.

###### Applications using `AzureClient`/`OdspClient`

If an application is using the declarative model (for example, `AzureClient`/`OdspClient`), it should continue to call `configuredSharedTree`
but specify `minVersionForCollab` instead:

```ts
    const factory = configuredSharedTree({ ..., minVersionForCollab: "2.52.0" });
```

###### Applications calling `loadContainerRuntime`

If an application is initializing the `ContainerRuntime` directly, it should now specify the `minVersionForCollab` there:

```ts
    const runtime = await loadContainerRuntime({ ..., minVersionForCollab: "2.52.0" });
```

## 2.62.0

### Minor Changes

#### `asTreeViewAlpha` has been deprecated in favor of `asAlpha`. ([#25512](https://github.com/microsoft/FluidFramework/pull/25512)) [7f1cb9174c](https://github.com/microsoft/FluidFramework/commit/7f1cb9174c78c7888d7d7e290ea9320a746784d7)

Please replace usages with of `asTreeViewAlpha` with `asAlpha` - the function signature remains the same.

#### Add configuredSharedTreeBeta ([#25531](https://github.com/microsoft/FluidFramework/pull/25531)) [1e2d48fd8c](https://github.com/microsoft/FluidFramework/commit/1e2d48fd8cf34e63310718c2ffa68bb919d8131a)

A limited subset of the options from the existing `@alpha` [`configuredSharedTree`](https://fluidframework.com/docs/api/fluid-framework#configuredsharedtree-function) API have been stabilized to `@beta` in the form of `configuredSharedTreeBeta`.

```typescript
import {
  configuredSharedTreeBeta,
  ForestTypeExpensiveDebug,
} from "fluid-framework/beta";
const SharedTree = configuredSharedTreeBeta({
  forest: ForestTypeExpensiveDebug,
});
```

#### Remove JsonValidator ([#25381](https://github.com/microsoft/FluidFramework/pull/25381)) [64a9b88b00](https://github.com/microsoft/FluidFramework/commit/64a9b88b001aeed19311d403c7cf2ac304787d90)

The `@alpha` API `JsonValidator` has been removed: its replacement `FormatValidator` must now be used.

As part of this:

- `typeboxValidator` has been replaced with `FormatValidatorBasic`.
- `noopValidator` has been replaced with `FormatValidatorNoOp`.

#### Added APIs for tracking observations of SharedTree content for automatic invalidation ([#25459](https://github.com/microsoft/FluidFramework/pull/25459)) [21d45d5948](https://github.com/microsoft/FluidFramework/commit/21d45d5948b961a82c77ed5154fc42e456d85ee4)

`TreeAlpha.trackObservations` and `TreeAlpha.trackObservationsOnce` have been added.
These provide a way to run some operation which reads content from [TreeNodes](https://fluidframework.com/docs/api/tree/treenode-class), then run a call back when anything observed by that operation changes.

This functionality has also been exposed in the form of React hooks and React higher order components via the `@fluid-experimental/tree-react-api` package.
It is now possible to use these utilities to implement React applications which pass TreeNodes in their props and get all necessary invalidation from tree changes handled automatically.
The recommended pattern for doing this is to use `treeDataObject` or `TreeViewComponent` at the root, then `withTreeObservations` or `withMemoizedTreeObservations` for any sub-components which read from TreeNodes.
Alternatively more localized changes can be made by using `PropNode` to type erase TreeNodes passed in props, then use one of the `usePropTreeNode` or `usePropTreeRecord` hooks to read from them.

These APIs work with both hydrated and [un-hydrated](https://fluidframework.com/docs/api/tree/unhydrated-typealias) TreeNodes.

##### React Support

Here is a simple example of a React components which has an invalidation bug due to reading a mutable field from a TreeNode that was provided in a prop:

```typescript
const builder = new SchemaFactory("example");
class Item extends builder.object("Item", { text: SchemaFactory.string }) {}
const ItemComponentBug = ({ item }: { item: Item }): JSX.Element => (
	<span>{item.text}</span> // Reading `text`, a mutable value from a React prop, causes an invalidation bug.
);
```

This bug can now easily be fixed using `withTreeObservations` or `withMemoizedTreeObservations`:

```typescript
const ItemComponent = withTreeObservations(
	({ item }: { item: Item }): JSX.Element => <span>{item.text}</span>,
);
```

For components which take in TreeNodes, but merely forward them and do not read their properties, they can use `PropTreeNode` as shown:

```typescript
const ItemParentComponent = ({ item }: { item: PropTreeNode<Item> }): JSX.Element => (
	<ItemComponent item={item} />
);
```

If such a component reads from the TreeNode, it gets a compile error instead of an invalidation bug.
In this case the invalidation bug would be that if `item.text` is modified, the component would not re-render.

```typescript
const InvalidItemParentComponent = ({
	item,
}: { item: PropTreeNode<Item> }): JSX.Element => (
	// @ts-expect-error PropTreeNode turns this invalidation bug into a compile error
	<span>{item.text}</span>
);
```

To provide access to TreeNode content in only part of a component the `usePropTreeNode` or `usePropTreeRecord` hooks can be used.

##### TreeAlpha.trackObservationsOnce Examples

Here is a rather minimal example of how `TreeAlpha.trackObservationsOnce` can be used:

```typescript
cachedFoo ??= TreeAlpha.trackObservationsOnce(
  () => {
    cachedFoo = undefined;
  },
  () => nodeA.someChild.bar + nodeB.someChild.baz,
).result;
```

That is equivalent to doing the following:

```typescript
if (cachedFoo === undefined) {
  cachedFoo = nodeA.someChild.bar + nodeB.someChild.baz;
  const invalidate = (): void => {
    cachedFoo = undefined;
    for (const u of unsubscribe) {
      u();
    }
  };
  const unsubscribe: (() => void)[] = [
    TreeBeta.on(nodeA, "nodeChanged", (data) => {
      if (data.changedProperties.has("someChild")) {
        invalidate();
      }
    }),
    TreeBeta.on(nodeB, "nodeChanged", (data) => {
      if (data.changedProperties.has("someChild")) {
        invalidate();
      }
    }),
    TreeBeta.on(nodeA.someChild, "nodeChanged", (data) => {
      if (data.changedProperties.has("bar")) {
        invalidate();
      }
    }),
    TreeBeta.on(nodeB.someChild, "nodeChanged", (data) => {
      if (data.changedProperties.has("baz")) {
        invalidate();
      }
    }),
  ];
}
```

Here is more complete example showing how to use `TreeAlpha.trackObservationsOnce` invalidate a property derived from its tree fields.

```typescript
const factory = new SchemaFactory("com.example");
class Vector extends factory.object("Vector", {
  x: SchemaFactory.number,
  y: SchemaFactory.number,
}) {
  #length: number | undefined = undefined;
  public length(): number {
    if (this.#length === undefined) {
      const result = TreeAlpha.trackObservationsOnce(
        () => {
          this.#length = undefined;
        },
        () => Math.hypot(this.x, this.y),
      );
      this.#length = result.result;
    }
    return this.#length;
  }
}
const vec = new Vector({ x: 3, y: 4 });
assert.equal(vec.length(), 5);
vec.x = 0;
assert.equal(vec.length(), 4);
```

## 2.61.0

Dependency updates only.

## 2.60.0

### Minor Changes

#### FormatValidator added to replace JsonValidator ([#25311](https://github.com/microsoft/FluidFramework/pull/25311)) [9db6e08ec12](https://github.com/microsoft/FluidFramework/commit/9db6e08ec12973e7cc4f7fe86fecd054bafcd1c0)

The existing `@alpha` type [`JsonValidator`](https://fluidframework.com/docs/api/fluid-framework/jsonvalidator-interface) has a new type-erased alternative, `FormatValidator`, which is planned to be stabilized to `@beta` in the future.
It replaces `JsonValidator` in `ICodecOptions`.
Existing code using `ICodecOptions` should migrate to use `FormatValidator`, but this is not required for adopting this release as `JsonValidator` is still supported.

#### Single-node insertion/removal APIs have been removed from TableSchema (alpha) ([#25233](https://github.com/microsoft/FluidFramework/pull/25233)) [99281d2b24e](https://github.com/microsoft/FluidFramework/commit/99281d2b24ec406760c9029aad5aa72a9265a65d)

There is a significant performance benefit to inserting / removing rows / columns in batches.
To help encourage more performant usage patterns, single-node insertion and removal APIs have been removed.
The APIs that operate on batches should be used instead.

Specifically:

- `insertColumn`
  - Use `insertColumns` instead
- `insertRow`
  - Use `insertRows` instead
- `removeColumn`
  - Use `removeColumns` instead
- `removeRow`
  - Use `removeRows` instead

#### Replace "TreeEncodingOptions.useStoredKeys" with "keys" and "KeyEncodingOptions" ([#25263](https://github.com/microsoft/FluidFramework/pull/25263)) [b65f2a86d44](https://github.com/microsoft/FluidFramework/commit/b65f2a86d44d690a675867600a0a7e3c1608a473)

The alpha API `TreeEncodingOptions` has had its `useStoredKeys` `boolean` replaced with `keys` that takes a `KeyEncodingOptions` allowing for three options instead of the previous two.
With the new API, it is now possible to control, for APIs which support it (like [`TreeAlpha.exportVerbose`](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#exportverbose-methodsignature)), if unknown optional fields will be included when exporting data using stored keys.

Additionally, the relevant options interfaces have been marked as `@input`, indicating that more options may be added as optional parameters in the future, and that should be considered non-breaking.

#### SchemaFactoryAlpha.recordRecursive now supports metadata ([#25289](https://github.com/microsoft/FluidFramework/pull/25289)) [83241702d5f](https://github.com/microsoft/FluidFramework/commit/83241702d5fb5608cfa0add569c7803837abcf82)

`SchemaFactoryAlpha.recordRecursive` now support metadata like `SchemaFactoryAlpha.recordAlpha` and the other `TreeNodeSchema` creation methods on `SchemaFactoryAlpha` (except for `SchemaFactoryAlpha.record` which does not support metadata).

#### Range-based row/column removal methods have been added to TableSchema APIs (alpha) ([#25235](https://github.com/microsoft/FluidFramework/pull/25235)) [c803393cec6](https://github.com/microsoft/FluidFramework/commit/c803393cec6847f4294dc34b4a074ec93baf111c)

Adds range-based overloads to `removeColumns` and `removeRows` for removing contiguous ranges of rows and columns.

The `removeAllColumns` and `removeAllRows` methods have been removed, as they can be trivially implemented in terms of the new methods.

#### Hoist runTransaction method from TreeViewAlpha to TreeBranch ([#25280](https://github.com/microsoft/FluidFramework/pull/25280)) [a66b3b77df3](https://github.com/microsoft/FluidFramework/commit/a66b3b77df346d1689ddedcefc16846eda45991a)

Transactions are not view-schema-dependent, so it isn't necessary for them to be exclusive to the view type.
`runTransaction` is now available on `TreeBranch` (alpha).
`TreeViewAlpha` extends `TreeBranch`, so this change strictly makes the API more accessible.

#### Add SchemaFactoryBeta ([#25313](https://github.com/microsoft/FluidFramework/pull/25313)) [dca2361d33d](https://github.com/microsoft/FluidFramework/commit/dca2361d33dd959f5d913cbb59601685f85ff6f0)

`SchemaFactoryBeta` is added to provide a place to partially stabilize APIs from [`SchemaFactoryAlpha`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class).
Initially just one APIs is added as `@beta`: `scopedFactory`.
Users of the existing `@alpha` `scopedFactory` API on `SchemaFactoryAlpha` will need to update to use `scopedFactoryAlpha` if they require the returned factory to be a `SchemaFactoryAlpha` instance.

## 2.53.0

### Minor Changes

#### TableSchema's "removeColumn" API now removes corresponding cells (alpha) ([#25213](https://github.com/microsoft/FluidFramework/pull/25213)) [b665ba8320d](https://github.com/microsoft/FluidFramework/commit/b665ba8320d9ab6d1b87de81bdf54c2fde20e5c1)

Previously, the [removeColumn](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/table-interface#removecolumn-methodsignature) API on Table nodes derived from [TableSchema](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/) (alpha) only removed the `Column` node from the list of columns tracked by the table.
To also remove the corresponding cells from the table (which are stored on the `Row` nodes), the user was required to write a custom transaction that removed the column and cells.

The motivation for this design was due to performance concerns with transactions.
Those concerns are still relevant, but the data leak risk of dropping columns without removing corresponding cells seems a greater risk, and we have plans to address the performance issues with transactions.

#### Adds staged allowed types to SchemaFactoryAlpha ([#25116](https://github.com/microsoft/FluidFramework/pull/25116)) [59baf03ac7f](https://github.com/microsoft/FluidFramework/commit/59baf03ac7f2f2779533c8c63e1de85c01a0d39a)

This adds the `staged` API to [`SchemaFactoryAlpha`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class).
Staged allowed types can be used for schema evolution to add members to an [`AllowedTypes`](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) while supporting cross version collaboration.

Staged allowed types are [allowed types](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) that can be upgraded by [schema upgrades](https://fluidframework.com/docs/api/fluid-framework/treeview-interface#upgradeschema-methodsignature).
Before being upgraded, any attempt to insert or move a node to a location which requires its type to be upgraded to be valid will throw an error.

To add a new member to an `AllowedTypes`, add the type wrapped by `staged`.
For example, migrating an array which previously supported only numbers to support both numbers and strings would start by deploying a version of the app using `staged`:

```typescript
class TestArray extends schemaFactoryAlpha.arrayAlpha("TestArray", [
  SchemaFactoryAlpha.number,
  SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
]) {}
```

Once enough clients have this code update, it is safe to allow writing strings to the array.
To allow writing strings to the array, a code change must be made to remove the staged annotation:

```typescript
class TestArray extends schemaFactoryAlpha.arrayAlpha("TestArray", [
  schemaFactoryAlpha.number,
  schemaFactoryAlpha.string,
]) {}
```

Then when opening old documents [upgradeSchema](https://fluidframework.com/docs/api/fluid-framework/treeview-interface#upgradeschema-methodsignature) is used to upgrade the stored schema:

```typescript
view.upgradeSchema();
```

The `@alpha` API [extractPersistedSchema](https://fluidframework.com/docs/api/fluid-framework#extractpersistedschema-function) now takes the schema as an `ImplicitAnnotatedFieldSchema` and an additional parameter to filter which staged upgrades it includes.

Below is a full example of how the schema migration process works.
This can also be found in the [tests](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/src/test/simple-tree/api/stagedSchemaUpgrade.spec.ts).

```typescript
// Schema A: only number allowed
const schemaA = SchemaFactoryAlpha.optional([SchemaFactoryAlpha.number]);

// Schema B: number or string (string is staged)
const schemaB = SchemaFactoryAlpha.optional([
  SchemaFactoryAlpha.number,
  SchemaFactoryAlpha.staged(SchemaFactoryAlpha.string),
]);

// Schema C: number or string, both fully allowed
const schemaC = SchemaFactoryAlpha.optional([
  SchemaFactoryAlpha.number,
  SchemaFactoryAlpha.string,
]);

// Initialize with schema A.
const configA = new TreeViewConfiguration({
  schema: schemaA,
});
const viewA = treeA.viewWith(configA);
viewA.initialize(5);

// Since we are running all the different versions of the app in the same process making changes synchronously,
// an explicit flush is needed to make them available to each other.
synchronizeTrees();

assert.deepEqual(viewA.root, 5);

// View the same document with a second tree using schema B.
const configB = new TreeViewConfiguration({
  schema: schemaB,
});
const viewB = treeB.viewWith(configB);
// B cannot write strings to the root.
assert.throws(() => (viewB.root = "test"));

// View the same document with a third tree using schema C.
const configC = new TreeViewConfiguration({
  schema: schemaC,
});
const viewC = treeC.viewWith(configC);
// Upgrade to schema C
viewC.upgradeSchema();
// Use the newly enabled schema.
viewC.root = "test";

synchronizeTrees();

// View A is now incompatible with the stored schema:
assert.equal(viewA.compatibility.canView, false);

// View B can still read the document, and now sees the string root which relies on the staged schema.
assert.deepEqual(viewB.root, "test");
```

#### Allow edits in arrays to be concurrent to dependent edits of transactions with violated constraints ([#25191](https://github.com/microsoft/FluidFramework/pull/25191)) [ef64bae6ab2](https://github.com/microsoft/FluidFramework/commit/ef64bae6ab2848c67d778d14ad56ae021f54ac7a)

Before this release, making concurrent edits to an array could lead to assertion error `0x8a2` being thrown if the following conditions were met:

- Some edit `e1` was a transaction with a constraint that turned out to be violated by edits concurrent to (and sequenced before) `e1`
- Some edit `e2` was dependent on `e1` (from before the violation of its constraint)
- Some edit `e3` was concurrent to and sequenced after both `e1` and `e2`
- `e3` was either concurrent to or the revert of some other edit `e0` that predated `e1`, `e2`, and `e3`.
- `e0` and `e2` made edits to the same gap (that is, in the same space between nodes) in the sequence/array.

After this release, these scenarios will work as expected (that is, no assertion error thrown).

#### Export TreeNode not only as a type ([#25226](https://github.com/microsoft/FluidFramework/pull/25226)) [eefb9522c01](https://github.com/microsoft/FluidFramework/commit/eefb9522c019ac68d8b4f40d7134116c78a1f2a5)

`TreeNode` can now be used as a runtime object.
This enables checking if an object is a `TreeNode` with `instanceof`.
`TreeNode` has customized `instanceof` support so it can detect `TreeNode` instances, even if they hide their prototype like [POJO mode nodes](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#schemafactory-remarks) do.

## 2.52.0

### Minor Changes

#### Change and clarify limitations related to alpha features allowUnknownOptionalFields and importVerbose ([#25074](https://github.com/microsoft/FluidFramework/pull/25074)) [62dc0b0095](https://github.com/microsoft/FluidFramework/commit/62dc0b0095226ade66648f6fd6b4f13b8c7880d8)

[allowUnknownOptionalFields](https://fluidframework.com/docs/api/fluid-framework/schemafactoryobjectoptions-interface#allowunknownoptionalfields-propertysignature) currently has some limitations.
To mitigate some bugs, [importVerbose](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#importverbose-methodsignature) has dropped support for unknown optional fields.
Previously `importVerbose` would tolerate some unknown optional fields, but could not validate they comply with the document stored schema.
This could cause some crashes, and likely document corruption.
This support has been removed: now trying to create nodes containing unknown optional fields via `importVerbose` will throw a `UsageError`.
There is no longer a way to create and insert nodes which contain subtrees for which there is no schema.

Ideally `exportVerbose` and `importVerbose` could be used to round trip data while optionally preserving unknown optional fields, but this is currently not working and thus not supported.

If exporting using [useStoredKeys](https://fluidframework.com/docs/api/fluid-framework/treeencodingoptions-interface#usestoredkeys-propertysignature), the unknown optional fields will be preserved but may not be able to be imported.
If exporting not using `useStoredKeys`, unknown optional fields will be omitted.

#### Support unknown optional fields in TreeBeta.clone, TreeAlpha.exportConcise and TreeAlpha.exportVerbose ([#25106](https://github.com/microsoft/FluidFramework/pull/25106)) [e3a126ffac](https://github.com/microsoft/FluidFramework/commit/e3a126ffac46bb91e8b553535410d5532b05e662)

Trees with [unknown optional fields](https://fluidframework.com/docs/api/fluid-framework/schemafactoryobjectoptions-interface#allowunknownoptionalfields-propertysignature) are now supported in [TreeBeta.clone](https://fluidframework.com/docs/api/tree/treebeta-interface#clone-methodsignature), [TreeBeta.exportConcise](https://fluidframework.com/docs/api/tree/treealpha-interface#exportconcise-methodsignature) and [TreeBeta.exportVerbose](https://fluidframework.com/docs/api/tree/treealpha-interface#exportverbose-methodsignature).

Previously, attempts to clone or export such nodes could error in some cases, but should now work robustly.

#### Fix independentInitializedView when used with ForestTypeExpensiveDebug ([#25083](https://github.com/microsoft/FluidFramework/pull/25083)) [2570b650b6](https://github.com/microsoft/FluidFramework/commit/2570b650b64f261fdf8cbfbfddaf3174577a5da2)

Previously, when using [independentInitializedView](https://fluidframework.com/docs/api/tree/#independentinitializedview-function) with [ForestTypeExpensiveDebug](https://fluidframework.com/docs/api/tree/#foresttypeexpensivedebug-variable) and the root schema was not an optional field, an error was thrown about the tree being out of schema.
This has been fixed.

#### Allow attaching a SharedTree to an already attached container ([#25102](https://github.com/microsoft/FluidFramework/pull/25102)) [3e03f94f0e](https://github.com/microsoft/FluidFramework/commit/3e03f94f0e3529094304e272df75dae4bf43618e)

Before this release, attaching a SharedTree instance to an already attached container would fail with assert code `0x88f` if that instance needed to include data about removed nodes in its attach summary.
(This is the case when nodes are removed before attaching and there is a local branch that forks from a commit that made such a removal or from an earlier commit. This is also the case when retaining `Revertible` objects for those commits).

After this release, the behavior depends on the `CodecWriteOptions.oldestCompatibleClient` value:

- For values < `FluidClientVersion.v2_52`, the behavior is the same.
- For values >= `FluidClientVersion.v2_52`, the attach will succeed, but use a newer storage format.

Applications should take care to saturate their clients with FF version `2.52` (or greater) before using a `CodecWriteOptions.oldestCompatibleClient` that is equal to or greater than `FluidClientVersion.v2_52`.
Failure to do so may lead clients with `CodecWriteOptions.oldestCompatibleClient` equal to or greater than `FluidClientVersion.v2_52` to attach SharedTree instances using a storage format that is not supported by FF versions before `2.52`.
This means that application versions using FF versions before `2.52` will be unable to open documents where such an operation has happened.

## 2.51.0

### Minor Changes

#### Fix adaptEnum's handling of numeric enums ([#24957](https://github.com/microsoft/FluidFramework/pull/24957)) [7535d31fa61](https://github.com/microsoft/FluidFramework/commit/7535d31fa61a535bf58bb88fc597e6e4f64c5b23)

Enum entries whose values are numeric get additional properties on TypeScript's generated Enum object.
These values were getting treated like enum entries at runtime by `adaptEnum` (`@beta`).
This has been fixed and the runtime behavior now matches the types in this case.

If any documents were created with this API which were impacted by this bug and keeping them openable is required, they will need a workaround.
Impacted schema using the union from `adaptEnum` can need to be updated to explicitly include the previously erroneously generated schema.

Before:

```typescript
enum Mode {
  a = 1,
}
const ModeNodes = adaptEnum(schemaFactory, Mode);
const union = ModeNodes.schema;
```

After:

```typescript
enum Mode {
  a = 1,
}
const ModeNodes = adaptEnum(schemaFactory, Mode);
// Bugged version of adaptEnum used to include this: it should not be used but must be included in the schema for legacy document compatibility.
class Workaround extends schemaFactory.object("a", {}) {}
const union = [...ModeNodes.schema, Workaround] as const;
```

To help detect when schema contain unexpected content, and to ensure workarounds like this are implemented properly, applications should include tests which check the schema for compatibility.
See [tree-cli-app's schema tests](https://github.com/microsoft/FluidFramework/blob/main/examples/apps/tree-cli-app/src/test/schema.spec.ts) for an example of how to do this.

The schema returned by `adaptEnum` have also been updated to `toString` to include the value of the particular enum entry: this has no effect on the nodes, just the schema.

#### Make POJO mode TreeArrayNodes report the array constructor as their constructor ([#24988](https://github.com/microsoft/FluidFramework/pull/24988)) [7b4d0abe90f](https://github.com/microsoft/FluidFramework/commit/7b4d0abe90f50075bb06ef73ceceff2529ef78f5)

Make POJO mode TreeArrayNode's inherited `constructor` property report `Array` instead of the `TreeNodeSchema` class.
This is necessary to make `TreeArrayNode`s appear equal to arrays according to NodeJS's `assert.strict.deepEqual` in NodeJS 22.

#### "rootChanged" event is no longer skipped if first change is setting the root to undefined ([#24994](https://github.com/microsoft/FluidFramework/pull/24994)) [e6f25875794](https://github.com/microsoft/FluidFramework/commit/e6f258757947b72b6a9d19c79f5717eccd44452b)

A bug has been fixed where [rootChanged](https://fluidframework.com/docs/api/fluid-framework/treeviewevents-interface#rootchanged-methodsignature) would not be fired if the change is the first change since the [TreeView](https://fluidframework.com/docs/api/fluid-framework/treeview-interface) became in-schema, and the change was setting the document root to `undefined`.

## 2.50.0

### Minor Changes

#### Record node kind was added (alpha) ([#24908](https://github.com/microsoft/FluidFramework/pull/24908)) [b25667bcdc](https://github.com/microsoft/FluidFramework/commit/b25667bcdcad5584f35783f6a32270803b6dfb1c)

Adds a new kind of node to SharedTree that models a TypeScript record.
As is the case with map nodes, record nodes only support string keys.

```typescript
class MyRecord extends schemaFactory.record("my-record", [
  schemaFactory.number,
  schemaFactory.string,
]) {}
const myRecord = new MyRecord({
  foo: 42,
  bar: "Hello world!",
});

const foo = myRecord.foo; // 42

delete myRecord.foo;

myRecord.baz = 37;

const keys = Object.keys(myRecord); // ["bar", "baz"]
const values = Object.values(myRecord); // ["Hello world!", 37]
const entries = Object.entries(myRecord); // [["bar", "Hello world!"], ["baz", 37]]
```

##### `NodeKind` enum update

This change includes the addition of a new flag to the [NodeKind](https://fluidframework.com/docs/api/fluid-framework/nodekind-enum) enum.
This API notes in its documentation that users should not treat its flags as an exhaustive set.

This change may break code that treats it that way.
We recommend updating your code to be more tolerant of unknown node kinds going forward.

Also see alternative options for schema-agnostic tree traversal if needed:

- [Tree.parent](https://fluidframework.com/docs/api/fluid-framework/treenodeapi-interface#parent-methodsignature)
- [TreeAlpha.child](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#child-methodsignature)
- [TreeAlpha.children](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#children-methodsignature)

##### Additional features

In addition to the operations afforded by TypeScript records, SharedTree record nodes can be iterated (equivalent to Object.entries).

```typescript
class MyRecord extends schemaFactory.record("my-record", [schemaFactory.number, schemaFactory.string]) {}
const myRecord = new MyRecord({
	foo: 42,
	bar: "Hello world!"
});

for (const [key, value] of myRecord) {
	...
}

const a = { ...myRecord }; // { foo: 42, bar: "Hello world!" }
const b = [...myRecord]; // [["foo", 42], ["bar, "Hello world!"]]
```

##### Recursive records

Recursive record schema can be defined using `recordRecursive` on [SchemaFactoryAlpha](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class).

```typescript
class MyRecord extends schemaFactory.recordRecursive("my-record", [
  schemaFactory.string,
  () => MyRecord,
]) {}
const myRecord = new MyRecord({
  foo: "Hello world!",
  bar: new MyRecord({
    x: "foo",
    y: new MyRecord({}),
  }),
});
```

##### TableSchema update (alpha)

The [TableSchema](https://fluidframework.com/docs/api/fluid-framework/tableschema-namespace/) APIs have been updated to use record nodes in the schema they generate.
Specifically, the `Row` representation now uses a record to store its column-cell pairs, rather than a map.

The node types derived from these APIs model their data in a row-major format.
That is, each row in the table contains the set of cells that belong to that row, where each cell is indexed by its corresponding column.

Previously, this was modeled using a [MapNode](https://fluidframework.com/docs/api/fluid-framework/treemapnode-interface).
This format proved cumbersome to interop with popular table rendering libraries like [tanstack](https://tanstack.com/table), which expect a record-like format.

The persisted format of documents containing trees derived from these APIs is the same, so this change is forward and backward compatible.

##### JsonDomainSchema update (alpha)

[JsonObject](https://fluidframework.com/docs/api/fluid-framework/jsonastree-namespace/jsonobject-class) has been updated to a record rather than a map.

The persisted format of documents containing trees derived from these APIs is the same, so this change is forward and backward compatible.

## 2.43.0

### Minor Changes

#### Tree's enum schema utility are now beta ([#24749](https://github.com/microsoft/FluidFramework/pull/24749)) [a23bc9e4d02](https://github.com/microsoft/FluidFramework/commit/a23bc9e4d025f0925d09daadc2952bf0bfacc06b)

The functions [singletonSchema](https://fluidframework.com/docs/api/tree/#singletonschema-function), [adaptEnum](https://fluidframework.com/docs/api/tree/#adaptenum-function) and [enumFromStrings](https://fluidframework.com/docs/api/tree/#enumfromstrings-function) are now `@beta` instead of `@alpha`.

#### Add TreeAlpha.child and TreeAlpha.children APIs for generic tree traversal ([#24723](https://github.com/microsoft/FluidFramework/pull/24723)) [87941b7fa05](https://github.com/microsoft/FluidFramework/commit/87941b7fa0575e030344079a25f65d25d8457367)

##### TreeAlpha.child

Access a child node or value of a `TreeNode` by its property key.

```typescript
class MyObject extends schemaFactory.object("MyObject", {
	foo: schemaFactory.string;
	bar: schemaFactory.optional(schemaFactory.string);
}) {}

const myObject = new MyObject({
	foo: "Hello world!"
});

const foo = TreeAlpha.child(myObject, "foo"); // "Hello world!"
const bar = TreeAlpha.child(myObject, "bar"); // undefined
const baz = TreeAlpha.child(myObject, "baz"); // undefined
```

```typescript
class MyArray extends schemaFactory.array("MyArray", schemaFactory.string) {}

const myArray = new MyArray("Hello", "World");

const child0 = TreeAlpha.child(myArray, 0); // "Hello"
const child1 = TreeAlpha.child(myArray, 1); // "World
const child2 = TreeAlpha.child(myArray, 2); // undefined
```

##### TreeAlpha.children

Get all child nodes / values of a `TreeNode`, keyed by their property keys.

```typescript
class MyObject extends schemaFactory.object("MyObject", {
	foo: schemaFactory.string;
	bar: schemaFactory.optional(schemaFactory.string);
	baz: schemaFactory.optional(schemaFactory.number);
}) {}

const myObject = new MyObject({
	foo: "Hello world!",
	baz: 42,
});

const children = TreeAlpha.children(myObject); // [["foo", "Hello world!"], ["baz", 42]]
```

```typescript
class MyArray extends schemaFactory.array("MyArray", schemaFactory.string) {}

const myArray = new MyArray("Hello", "World");

const children = TreeAlpha.children(myObject); // [[0, "Hello"], [1, "World"]]
```

#### Rename and change type of annotatedAllowedTypeSet on FieldSchemaAlpha to more closely align with allowedTypesSet ([#24820](https://github.com/microsoft/FluidFramework/pull/24820)) [f4e8dc8cd09](https://github.com/microsoft/FluidFramework/commit/f4e8dc8cd09f052f21e436e2c0584a1a34d2be77)

This changes the `annotatedAllowedTypeSet` property on [`FieldSchemaAlpha`](https://fluidframework.com/docs/api/fluid-framework/fieldschemaalpha-class).
It is now called `annotatedAllowedTypesNormalized` and stores evaluated schemas along with their annotations in a list of objects rather than as a mapping from the schemas to their annotations. This makes the API easier to use and better aligns with the current public APIs.

#### Persisted metadata for Shared Tree schemas (Alpha) ([#24812](https://github.com/microsoft/FluidFramework/pull/24812)) [3f81ab52ff7](https://github.com/microsoft/FluidFramework/commit/3f81ab52ff7265a8533c0e192c8b77d298b70eea)

The persisted metadata feature for Shared Tree allows an application author to write document-persisted metadata along with the schema. This feature is supported for both node and field schemas.

##### Using the persisted metadata feature

As of now, persisted metadata support is available via the SchemaFactoryAlpha API:

```ts
// Construct a schema factory with alpha APIs
const schemaFactory = new SchemaFactoryAlpha("com.example");
```

Persisted metadata can take the shape of any JSON-serializable object, e.g.:

```ts
const persistedMetadata = { a: 2 };
```

##### Feature flag

To enable persisted metadata, use `configuredSharedTree` to specify the format version. The tree that is returned can be substituted in place of the default `SharedTree` object exported by the Fluid Framework. For example:

```ts
const tree = configuredSharedTree({
  formatVersion: SharedTreeFormatVersion.v5,
}).create(runtime);

export const MyContainerSchema = {
  initialObjects: {
    appData: tree,
  },
} satisfies ContainerSchema;
```

##### Examples

###### Field schemas with persisted metadata

```ts
// Construct a schema factory with alpha APIs
const schemaFactory = new SchemaFactoryAlpha("com.example");

// Define metadata. This can take the shape of any JSON-serializable object.
const persistedMetadata = { a: 2 };

// Foo is an object type with metadata
class Foo extends schemaFactory.objectAlpha(
  "Foo",
  {
    // Metadata for a required number field
    bar: schemaFactory.required(schemaFactory.number, { persistedMetadata }),

    // Metadata for an optional string field
    baz: schemaFactory.optional(schemaFactory.string, { persistedMetadata }),
    // Metadata for the object type Foo
  },
  { persistedMetadata },
) {}
```

###### Recursive field schemas

```ts
// Construct a schema factory with alpha APIs
const schemaFactory = new SchemaFactoryAlpha("com.example");

// Define metadata. This can take the shape of any JSON-serializable object.
const persistedMetadata = { a: 2 };

// Recursive object schema with persisted metadata
class RecursiveObject extends schemaFactory.objectRecursive(
  "RecursiveObject",
  {
    x: [() => RecursiveObject, schemaFactory.number],
  },
  { persistedMetadata },
) {}

// Recursive field schema with metadata
const recursiveField = schemaFactory.optionalRecursive(
  [() => RecursiveObject, schemaFactory.number],
  { persistedMetadata },
);
```

###### Recursive object schemas

```ts
// Construct a schema factory with alpha APIs
const schemaFactory = new SchemaFactoryAlpha("com.example");

// Define metadata. This can take the shape of any JSON-serializable object.
const persistedMetadata = { a: 2 };

// Recursive array schema
class Foos extends schemaFactory.arrayRecursive("FooList", [() => Foo], {
  persistedMetadata,
}) {}

// Recursive object schema
class Foo extends schemaFactory.objectRecursive(
  "Foo",
  { fooList: Foos },
  { persistedMetadata },
) {}

// Recursive map schema
class FooMap extends schemaFactory.mapRecursive("FooMap", [() => Foo], {
  persistedMetadata,
}) {}
```

#### Improved Schema Validation ([#24866](https://github.com/microsoft/FluidFramework/pull/24866)) [caae4ae15ed](https://github.com/microsoft/FluidFramework/commit/caae4ae15edeb8aeae33b0520b18dbb1993965f6)

When constructing a [`TreeViewConfiguration`](https://fluidframework.com/docs/api/fluid-framework/treeviewconfiguration-class), the same schema listed more than once in a given [`AllowedTypes`](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) is now an error even when [`preventAmbiguity`](https://fluidframework.com/docs/api/fluid-framework/treeviewconfiguration-class#preventambiguity-property) is false.
Previously a bug resulted in this only being rejected when `preventAmbiguity` was true.

## 2.42.0

### Minor Changes

#### Fix Tree.key and Tree.parent for Unhydrated nodes after edits ([#24708](https://github.com/microsoft/FluidFramework/pull/24708)) [8aa5c233e2](https://github.com/microsoft/FluidFramework/commit/8aa5c233e2d59f440fd9c923bca14687bb958d66)

In some cases, editing [Unhydrated](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) nodes could result in incorrect results being returned from [Tree.key](https://fluidframework.com/docs/data-structures/tree/nodes#treekey) and [Tree.parent](https://fluidframework.com/docs/data-structures/tree/nodes#treeparent).
This has been fixed.

#### Defaulted identifier fields on unhydrated nodes are now enumerable ([#24739](https://github.com/microsoft/FluidFramework/pull/24739)) [3a5d0acfb6](https://github.com/microsoft/FluidFramework/commit/3a5d0acfb65f93a927405241e6047c8a04c8da58)

Previously, there was a special case for defaulted [identifier](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#identifier-property) fields on unhydrated nodes where they were not enumerable.
This special case has been removed: they are now enumerable independent of hydration status and defaulting.

#### Name collisions from structurally named schema now error ([#24707](https://github.com/microsoft/FluidFramework/pull/24707)) [a343f0498f](https://github.com/microsoft/FluidFramework/commit/a343f0498f2039e68aa11e8ede98f32391ce727d)

It is legal to have multiple [TreeNodeSchema](https://fluidframework.com/docs/api/fluid-framework/treenodeschema-typealias) with the same name so long as they are not used together in the same tree.
Using different schema with the same name when building otherwise identical [structurally named](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#schemafactory-remarks) in the same [SchemaFactory](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class) is not valid, however.
Previously doing this would not error, and instead return the first structurally named schema with that name.
Now this case throws an informative error:

```typescript
const factory = new SchemaFactory(undefined);
class Child1 extends factory.object("Child", {}) {}
class Child2 extends factory.object("Child", {}) {}

const a = factory.map(Child1);

// Throws a UsageError with the message:
// "Structurally named schema collision: two schema named "Array<["Child"]>" were defined with different input schema."
const b = factory.array(Child2);
```

## 2.41.0

### Minor Changes

#### TreeAlpha.create now accepts unhydrated nodes ([#24629](https://github.com/microsoft/FluidFramework/pull/24629)) [e63af87aeb](https://github.com/microsoft/FluidFramework/commit/e63af87aeb7ece1ff0969027904c3b18f122d2d1)

[TreeAlpha.create](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#create-methodsignature) now accepts [unhydrated](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) nodes.
`TreeAlpha.create`'s documentation has been updated to clarify that this is supported.

Additionally `TreeAlpha.create` no longer throws a "Tree does not conform to schema" error when given a tree omitting an identifier.
Instead, the identifier behaves like it would for other ways to build unhydrated nodes: remaining unreadable until hydrated.

#### SharedTrees's FluidClientVersion enum (alpha) has been redesigned ([#24638](https://github.com/microsoft/FluidFramework/pull/24638)) [5f3b9d7b7d](https://github.com/microsoft/FluidFramework/commit/5f3b9d7b7d12307d89cbd4b88f5e2d6e1833680d)

Users of [FluidClientVersion](https://fluidframework.com/docs/api/fluid-framework/fluidclientversion-enum)'s `v2_1`, `v2_2`, and `v2_3` entries should specify `v2_0` instead.
This will result in no functional differences since no code currently opts into any additional functionality based on specifying those versions.
The new approach avoids listing versions which there is currently no reason to select, and thus these options have been removed.
If future work adds support to opt into features which only work starting with some of those versions, they will be re-added at that time.

#### ForestTypeExpensiveDebug now validates content against schema ([#24658](https://github.com/microsoft/FluidFramework/pull/24658)) [9d600aae88](https://github.com/microsoft/FluidFramework/commit/9d600aae88b9045392067719638258ea7407c2eb)

When opting into using [ForestTypeExpensiveDebug](https://fluidframework.com/docs/api/fluid-framework/#foresttypeexpensivedebug-variable) using [configuredSharedTree](https://fluidframework.com/docs/api/fluid-framework/#configuredsharedtree-function), the tree is now checked against the schema on load and after every edit.
This should help detect and diagnose document corruption bugs.

```typescript
const DebugSharedTree = configuredSharedTree({
  jsonValidator: typeboxValidator,
  // Now detects corrupted documents which are out of schema.
  forest: ForestTypeExpensiveDebug,
});
```

#### The comparePersistedSchema function (alpha) has had its canInitialize parameter removed ([#24606](https://github.com/microsoft/FluidFramework/pull/24606)) [d083a1780a](https://github.com/microsoft/FluidFramework/commit/d083a1780a1db74a922cbfb451d23ab932c0eb32)

[comparePersistedSchema](https://fluidframework.com/docs/api/tree/#comparepersistedschema-function) has had its `canInitialize` parameter removed.
This parameter was only used to add to the output [SchemaCompatibilityStatus](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatus-interface).
If a full `SchemaCompatibilityStatus` is still desired, the `canInitialize` value can be added to the result:

```typescript
// old
const result = comparePersistedSchema(a, b, canInitialize);
// new
const result = { ...comparePersistedSchema(a, b), canInitialize };
```

#### TreeNodes now implicitly generate identifiers on access instead of throwing ([#24665](https://github.com/microsoft/FluidFramework/pull/24665)) [cd5976b959](https://github.com/microsoft/FluidFramework/commit/cd5976b959d6b7a5259e3bb9ef816f842724bc6e)

Accessing a defaulted [identifier](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#identifier-property) on an [Unhydrated](https://fluidframework.com/docs/api/fluid-framework/unhydrated-typealias) `TreeNode` no longer throws a usage error.
Instead, a new UUID is allocated for the identifier and returned.
These UUIDs will be more compressible than random ones, since they all come from a single sequence (starting with a random UUID).
They will not be fully compressed like the identifiers generated after hydration that leverage the document's [IIdCompressor](https://fluidframework.com/docs/api/id-compressor/iidcompressor-interface).

```typescript
const factory = new SchemaFactory("test");
class HasIdentifier extends schema.object("A", { id: factory.identifier }) {}
// This used to throw an error:
const id = new HasIdentifier({}).id;
```

#### New TableSchema (alpha) APIs ([#24579](https://github.com/microsoft/FluidFramework/pull/24579)) [e565f6838b](https://github.com/microsoft/FluidFramework/commit/e565f6838b31d3e777da942c806606575123f6d6)

A `TableSchema` utility has been added to Shared Tree for managing dynamic, tabular data.
This new `TableSchema` namespace contains APIs for creating column, row, and table [node schema](https://fluidframework.com/docs/api/fluid-framework/treenodeschema-typealias).

Note: these APIs require the use of [SchemaFactoryAlpha](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class).

> [!WARNING]
> These APIs are in preview and are subject to change.
> Until these APIs have stabilized, it is not recommended to use them in production code.
> There may be breaking changes to these APIs and their underlying data format.
> Using these APIs in production code may result in data loss or corruption.

##### Creating a table

You can craft a table schema with `TableSchema.table`.
This includes providing a schema for the cells that will appear in the table:

```typescript
class MyTable extends TableSchema.table({
  schemaFactory,
  cell: schemaFactory.string,
}) {}

const table = new MyTable({
  columns: [{ id: "column-0" }],
  rows: [{ id: "row-0", cells: { "column-0": "Hello world!" } }],
});
```

##### Creating a table with custom column and row schema

To associate additional data with your rows or columns, generate custom row and column schema using `TableSchema.column` and `TableSchema.row`.
These schema can then be provided to `TableSchema.table`:

```typescript
class MyColumn extends TableSchema.column({
  schemaFactory,
  cell: Cell,
  props: schemaFactory.object("TableColumnProps", {
    label: schemaFactory.string,
  }),
}) {}

class MyRow extends TableSchema.row({
  schemaFactory,
  cell: Cell,
}) {}

class MyTable extends TableSchema.table({
  schemaFactory,
  cell: Cell,
  column: MyColumn,
  row: MyRow,
}) {}

const table = new MyTable({
  columns: [
    new MyColumn({ props: { label: "Entry" } }),
    new MyColumn({ props: { label: "Date" } }),
    new MyColumn({ props: { label: "Amount" } }),
  ],
  rows: [],
});
```

##### Interacting with the table

Table trees created using `TableSchema` offer various APIs to make working with tabular data easy.
These include:

- Insertion and removal of columns, rows, and cells.
- Cell access by column/row.

```typescript
// Create an empty table
const table = MyTable.empty();

const column0 = new MyColumn({
  props: { label: "Column 0" },
});

// Append a column to the end of the table.
table.insertColumn({
  column: column0,
});

const rows = [new MyRow({ cells: {} }), new MyRow({ cells: {} })];

// Insert rows at the beginning of the table.
table.insertRows({
  index: 0,
  rows,
});

// Set cell at row 0, column 0.
table.setCell({
  key: {
    column: column0,
    row: rows[0],
  },
  cell: "Hello",
});

// Set cell at row 1, column 0.
table.setCell({
  key: {
    column: column0,
    row: rows[1],
  },
  cell: "World",
});

// Remove the first row.
// Note: this will also remove the row's cell.
table.removeRow(rows[0]);

// Remove the column.
// Note: this will *not* remove the remaining cell under this column.
table.removeColumn(column0);
```

##### Listening for changes

Listening for changes to table trees behaves just like it would for any other nodes in a Shared Tree (see [here](https://fluidframework.com/docs/data-structures/tree/events) for more details).

The most straightforward option is to listen for any changes to the table node and its descendants.
For example:

```typescript
class Cell extends schemaFactory.object("TableCell", {
  value: schemaFactory.string,
}) {}

class Table extends TableSchema.table({
  schemaFactory,
  cell: Cell,
}) {}

const table = new Table({
  columns: [{ id: "column-0" }],
  rows: [{ id: "row-0", cells: {} }],
});

// Listen for any changes to the table and its children.
// The "treeChanged" event will fire when the `table` node or any of its descendants change.
Tree.on(table, "treeChanged", () => {
  // Respond to the change.
});
```

If you need more granular eventing to meet your performance needs, that is possible as well.
For example, if you wish to know when the table's list of rows changes, you could do the following:

```typescript
class Cell extends schemaFactory.object("TableCell", {
  value: schemaFactory.string,
}) {}

class Table extends TableSchema.table({
  schemaFactory,
  cell: Cell,
}) {}

const table = new Table({
  columns: [{ id: "column-0" }],
  rows: [{ id: "row-0", cells: {} }],
});

// Listen for any changes to the list of rows.
// The "nodeChanged" event will fire only when the `rows` node itself changes (i.e., its own properties change).
// In this case, the event will fire when a row is added or removed, or the order of the list is changed.
// But it won't fire when a row's properties change, or when the row's cells change, etc.
Tree.on(table.rows, "nodeChanged", () => {
  // Respond to the change.
});
```

##### Limitations

###### Orphaned cells

Cells in the table may become "orphaned."
That is, it is possible to enter a state where one or more rows contain cells with no corresponding column.
To reduce the likelihood of this, you can manually remove corresponding cells when removing columns.

For example:

```typescript
// Remove column1 and all of its cells.
// The "transaction" method will ensure that all changes are applied atomically.
Tree.runTransaction(table, () => {
  // Remove column1
  table.removeColumn(column1);

  // Remove the cell at column1 for each row.
  for (const row of table.rows) {
    table.removeCell({
      column: column1,
      row,
    });
  }
});
```

> [!WARNING]
> Note that even with the above precaution, it is possible to enter such an orphaned cell state via the merging of edits.
> For example: one client might add a row while another concurrently removes a column, orphaning the cell where the column and row intersected.

#### New TreeAlpha.key2 API ([#24623](https://github.com/microsoft/FluidFramework/pull/24623)) [0ddd6b030b](https://github.com/microsoft/FluidFramework/commit/0ddd6b030bf21ef2f315b84e428954ecfe951728)

The `TreeAlpha.key2` method is meant to eventually replace the public `Tree.key` method.
This new method returns `undefined` in the case where there is a root node.

#### New TreeAlpha identifier APIs for converting, retrieving, and generating identifiers ([#24218](https://github.com/microsoft/FluidFramework/pull/24218)) [e5b2882132](https://github.com/microsoft/FluidFramework/commit/e5b28821323566112096f05805281b8d5321077d)

##### TreeAlpha.identifier

You can retrieve the long identifier with `TreeAlpha.identifier(node)`, where `node` is a `TreeNode`. The long identifier is a stable, compressible UUID generated by the tree.
In cases where the node does not yet have an identifier assigned, this will return `undefined`.
These cases include:

- The node does not contain an identifier field.
- The node is a non-hydrated node with a user provided identifier. Note that if it is a non-hydrated node without an identifier provided, it will throw an error.

##### TreeAlpha.identifier.shorten

You can shorten a long identifier with `TreeAlpha.identifier.shorten(branch, identifier)`, where `branch` is a `TreeBranch`, and `identifier` is a `string`.
If the method returns a valid short identifier, this identifier can be passed into `TreeAlpha.identifier.lengthen`
to get the original valid long `identifier` back.
In the cases where it's not possible to shorten the `identifier`, it will return `undefined`.
These cases include:

- A compressible long identifier, but it is unrecognized by the tree that the node belongs to. This can occur if the identifier is not generated from the tree.
- An identifier which is not compressible by the tree. This can occur if the node's identifier was a user provided string.

##### TreeAlpha.identifier.lengthen

You can lengthen a short identifier with `TreeAlpha.identifier.lengthen(branch, identifier)`, where `branch` is a `TreeBranch`, and `identifier` is a `number`.
If the method returns a valid long identifier, this identifier can be passed into `TreeAlpha.identifier.shorten` to get the original `identifier` back.
In the cases where it's not possible to lengthen the `identifier`, this method will throw an error.
These cases include:

- An unrecognized short identifier. This can occur if the identifier is not generated from the tree.

##### TreeAlpha.identifier.getShort

You can retrieve the short identifier from a node with `TreeAlpha.identifier.getShort(node)` where `node` is a `TreeNode`.
If it is not possible to retrieve the short identifier, it will return `undefined`

###### Example for a node with valid identifier

```typescript
// This will retrieve the short identifier from the node.
const shortIdentifier = TreeAlpha.identifier.getShort(nodeWithValidIdentifier);
```

###### Examples for when you get undefined

In cases where the node provided does not contain an identifier that is recognized or compressible by the tree that the node belongs to, this method will return undefined.
This will occur in the following cases:

- The node is an non-hydrated node with a user provided identifier. Note that if it is an non-hydrated node without an identifier provided, it will throw an error.
- The node does not contain an identifier field.
- The node contains a compressible long identifier, but it is unrecognized by the tree that the node belongs to. This can occur if the identifier is not generated from the tree.
- The node contains an identifier which is not compressible by its id compressor. This can occur if the node's identifier was a user provided string.

```typescript
// This will return undefined
const shortIdentifier = TreeAlpha.identifier.getShort(node);
```

##### TreeAlpha.identifier.create

You can create a long identifier from a branch with `TreeAlpha.identifier.create(branch)` where `branch` is a `TreeBranch`.

```typescript
const createdIdentifier = TreeAlpha.identifier.create(branch);
```

## 2.40.0

### Minor Changes

#### SchemaFactoryAlpha.object has been renamed to SchemaFactoryAlpha.objectAlpha ([#24478](https://github.com/microsoft/FluidFramework/pull/24478)) [12e5ab3b33](https://github.com/microsoft/FluidFramework/commit/12e5ab3b335a8af263e1cc84f8951cf02db79b8b)

This rename was done so that changes can be made to the signature of the class.
This is a breaking change and uses of `SchemaFactoryAlpha.object` may need to be changed to `SchemaFactoryAlpha.objectAlpha`.

#### AllowedTypes array handling has been updated ([#24484](https://github.com/microsoft/FluidFramework/pull/24484)) [f0a71ccce7](https://github.com/microsoft/FluidFramework/commit/f0a71ccce7a055e99ce9f4ba15e1cede529bbc9c)

As an optimization, how [AllowedTypes](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) arrays are processed has changed.
Now much larger arrays can be provided without hitting:

> "Type instantiation is excessively deep and possibly infinite.ts"

Previously, arrays of around 43 schema would start having this issue, but now arrays of hundreds work correctly.

This optimization has resulted in a small change in behavior for how [input types](https://fluidframework.com/docs/api/fluid-framework/input-typealias) are computed.
When the `AllowedTypes` array has a type that is a union of two arrays, and the two arrays start with the same subsequence of types,
previously this would allow the types from the common prefix of the arrays.
For example `[typeof A] | [typeof A, typeof B]` would permit inserting content compatible with `A`.
Now all such unions produce `never` for their insertable node types (just like this example would if the order of the second array were reversed).
This case was not intentionally supported, and as documented in [input types](https://fluidframework.com/docs/api/fluid-framework/input-typealias), non-exact types, like these unions,
are not guaranteed to produce anything other than `never`.

If providing exact schema is impractical and the previous behavior is required, convert the union of arrays to an array of unions.
The above example can be turned into `[typeof A, typeof B | typeof A]`.

This is also fix for a case where
[AllowedTypes](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias)
was order dependent, which violates its documented order independence.

#### A SharedTree document corruption bug has been fixed ([#24565](https://github.com/microsoft/FluidFramework/pull/24565)) [6b3e150395](https://github.com/microsoft/FluidFramework/commit/6b3e15039543a2bab4de5b2e969301f0e7f1f3db)

There was a bug where local changes were not correctly sent to peers.
This could lead to a permanent loss of consistency and ultimately document corruption.
See [PR24561](https://github.com/microsoft/FluidFramework/pull/24561) for details.

#### The extractPersistedSchema (alpha) API has had its arguments adjusted ([#24562](https://github.com/microsoft/FluidFramework/pull/24562)) [2e6b0cfd74](https://github.com/microsoft/FluidFramework/commit/2e6b0cfd74f3c3db5ce3b6b3f8ff8decbfc24ab6)

The [extractPersistedSchema](https://fluidframework.com/docs/api/tree/#extractpersistedschema-function) function has been updated to take in [SimpleTreeSchema](https://fluidframework.com/docs/api/fluid-framework/simpletreeschema-interface).
This makes it possible to use with simple schema derived from stored schema, like those returned from [ITreeAlpha.exportSimpleSchema](https://fluidframework.com/docs/api/fluid-framework/itreealpha-interface#exportsimpleschema-methodsignature).
Like [TreeAlpha.exportCompressed](https://fluidframework.com/docs/api/tree#treealpha-variable), `extractPersistedSchema` now takes in [FluidClientVersion](https://fluidframework.com/docs/api/fluid-framework/fluidclientversion-enum) to make it possible to opt into newer formats when they become available.

Additionally, `persistedToSimpleSchema` has been added to fill in a gap in the API.
Without `persistedToSimpleSchema` it would be impossible to parse the persisted format without a valid compressed tree to provide to [independentInitializedView](https://fluidframework.com/docs/api/tree/#independentinitializedview-functionc).

#### SchemaFactoryAlpha supports adding metadata to AllowedTypes ([#24478](https://github.com/microsoft/FluidFramework/pull/24478)) [12e5ab3b33](https://github.com/microsoft/FluidFramework/commit/12e5ab3b335a8af263e1cc84f8951cf02db79b8b)

This change allows metadata to be added to [`AllowedTypes`](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) as well as individual types in a set of `AllowedTypes`.
Users can define custom metadata by putting their `AllowedTypes` in an object with `metadata` and `types` properties:

```typescript
schemaFactoryAlpha.arrayAlpha({
  metadata: {
    custom: "these allowed types are annotated",
  },
  types: [SchemaFactory.string, SchemaFactory.number],
});
```

This annotation system will also be used to implement future schema features.

## 2.33.0

### Minor Changes

#### Remote edits to nodes which have never been accessed locally correctly trigger "treeChanged" events ([#24421](https://github.com/microsoft/FluidFramework/pull/24421)) [916ad0546f7](https://github.com/microsoft/FluidFramework/commit/916ad0546f772b744e1c150c6e833199c2f713ef)

There was a bug where "treeChanged" events would not always trigger if the node that was edited had never been accessed in the current view.
This has been fixed.

#### Typing derived from unions of AllowedTypes arrays is fixed ([#24441](https://github.com/microsoft/FluidFramework/pull/24441)) [a27ef0a0939](https://github.com/microsoft/FluidFramework/commit/a27ef0a0939a0983be85362d1aa34df7735977ed)

Unions of array types provided as an [AllowedTypes](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias) used to result in incorrectly computed insertable content types.
This happened because [InsertableTreeNodeFromAllowedTypes](https://fluidframework.com/docs/api/fluid-framework/insertabletreenodefromallowedtypes-typealias) distributed over the union, violating the policy documented in [Input](https://fluidframework.com/docs/api/fluid-framework/input-typealias) for how schema-derived input types should be computed.
This has been fixed.
To get usable Input types, SharedTree schema's types should always capture the exact schema provided at runtime and not unions of possible different schema.
Any code impacted by this change should be updated to replace any such unions with more specific types.

#### "Unsafe" @system types moved to System_Unsafe namespace ([#24443](https://github.com/microsoft/FluidFramework/pull/24443)) [dd4abfc4570](https://github.com/microsoft/FluidFramework/commit/dd4abfc4570aff9ce37c3e6bcee23cf4c7eb6e7e)

Working code conforming to the [rules regarding API Support Levels](https://fluidframework.com/docs/build/releases-and-apitags#api-support-levels) should be unaffected, but this resolves an issue which required violating these rules and directly referencing `@system` types.

Sometimes packages exporting SharedTree schema related types for recursive schema could yield errors like:

> error TS2742: The inferred type of 'YourSchema' cannot be named without a reference to '../node_modules/@fluidframework/tree/lib/internalTypes.js'.
> This is likely not portable.
> A type annotation is necessary.

Mitigating this error could require explicitly referencing these `@system` types from `internalTypes`.
Any such references to the moved types should be able to be deleted, as TypeScript will now be able to find them in the new namespace without assistance.

This does not migrate all types out of `internalTypes`, so some occurrences of this issue may remain.

#### allowUnused utility function ([#24076](https://github.com/microsoft/FluidFramework/pull/24076)) [13c62b613e8](https://github.com/microsoft/FluidFramework/commit/13c62b613e8a3f919c0e41d0ffc582c984504f0d)

A new `allowUnused` utility function has been added, which discards its type or runtime argument.
When TypeScript is configured to reject code with unused locals, this function can be used to suppress that error, enabling use of [ValidateRecursiveSchema](https://fluidframework.com/docs/api/fluid-framework/validaterecursiveschema-typealias) to compile.

```typescript
class Test extends sf.arrayRecursive("Test", () => Test) {} // Bad
allowUnused<ValidateRecursiveSchema<typeof Test>>(); // Reports compile error due to invalid schema above.
```

#### Improve handling of deleted nodes ([#24345](https://github.com/microsoft/FluidFramework/pull/24345)) [0ab3e510db5](https://github.com/microsoft/FluidFramework/commit/0ab3e510db5371e40c7f6b0fec3eef40695bcc94)

[TreeNodes](https://fluidframework.com/docs/api/fluid-framework/treenode-class) which are [deleted](https://fluidframework.com/docs/api/fluid-framework/treestatus-enum#deleted-enummember) were not handled correctly.
This has been improved in two ways:

1. Accessing fields of deleted nodes now consistently throws a usage error indicating that doing so is invalid.
   Previously, this would throw an assertion error, which was a bug.
2. When a `TreeNode` is deleted, but that node still exists within the [`ITree`](https://fluidframework.com/docs/api/driver-definitions/itree-interface), then becomes accessible again later, a new `TreeNode` is now allocated instead of trying to reuse the deleted one.
   Note that this can only happen when the entire view of the `ITree` is disposed then recreated.
   This happens when disposing and recreating a [TreeView](https://fluidframework.com/docs/api/fluid-framework/treeview-interface) or when the contents of the view are disposed due to being out of schema (another client did a schema upgrade), then brought back into schema (the schema upgrade was undone).

## 2.32.0

### Minor Changes

#### Cleanup of several tree and schema alpha APIs for content import and export ([#24350](https://github.com/microsoft/FluidFramework/pull/24350)) [fe924a173b](https://github.com/microsoft/FluidFramework/commit/fe924a173b71abd96ba76da787eec3b4c077d32b)

A new `TreeSchema` type has been introduced which extends `SimpleTreeSchema` but contains `TreeNodeSchema` instead of `SimpleNodeSchema`.

`TreeViewConfigurationAlpha` is added which is just `TreeViewConfiguration` but implementing `TreeSchema`.

`SimpleTreeSchema` was modified to have a `root` property instead of implementing `SimpleFieldSchema` directly:
this makes it possible for `TreeViewConfigurationAlpha` to implement `TreeSchema` which extends `SimpleTreeSchema`.

`generateSchemaFromSimpleSchema` now returns the new `TreeSchema` type.

`EncodeOptions` and `ParseOptions` have been unified as `TreeEncodingOptions` which covers both the encoding and parsing cases.

`getJsonSchema` now takes in `ImplicitAllowedTypes` instead of `ImplicitFieldSchema` since it can't handle optional roots.
`getJsonSchema` also takes in the new `TreeSchemaEncodingOptions` to provide options for how to handle stored keys vs property keys, and fields with defaults.

Now that `getJsonSchema` takes in configuration options, its results are no longer cached.

#### Provide alpha APIs for accessing tree content and stored schema without requiring a compatible view schema ([#24350](https://github.com/microsoft/FluidFramework/pull/24350)) [fe924a173b](https://github.com/microsoft/FluidFramework/commit/fe924a173b71abd96ba76da787eec3b4c077d32b)

Adds an `ITreeAlpha` interface (which `ITree` can be down-casted to) that provides access to both the tree content and the schema.
This allows inspecting the content saved in a SharedTree in a generic way that can work on any SharedTree.

This can be combined with the existing `generateSchemaFromSimpleSchema` to generate a schema that can be used with [`ITree.viewWith`](https://fluidframework.com/docs/api/fluid-framework/viewabletree-interface#viewwith-methodsignature) to allow constructing a [`TreeView`](https://fluidframework.com/docs/api/fluid-framework/treeview-interface) for any SharedTree, regardless of its schema.

Note that the resulting TypeScript typing for such a view will not be friendly: the `TreeView` APIs are designed for statically known schema. Using them is possible with care and a lot of type casts but not recommended if it can be avoided: see disclaimer on `generateSchemaFromSimpleSchema`.
Example using `ITreeAlpha` and `generateSchemaFromSimpleSchema`:

```typescript
const viewAlpha = tree as ITreeAlpha;
const treeSchema = generateSchemaFromSimpleSchema(
  viewAlpha.exportSimpleSchema(),
);
const config = new TreeViewConfiguration({ schema: treeSchema.root });
const view = viewAlpha.viewWith(config);
```

`getSimpleSchema` is also added as an `@alpha` API to provide a way to clone schema into the simple schema formats.
Note that when using (or copying) a view schema as a simple schema, more metadata will be preserved than when deriving one from the stored schema using `ITreeAlpha`.

## 2.31.0

### Minor Changes

#### Better type errors for invalid recursive schema ([#24080](https://github.com/microsoft/FluidFramework/pull/24080)) [8ae8d2cb05](https://github.com/microsoft/FluidFramework/commit/8ae8d2cb05f7ce765f1d1997135e72a1ea1e00fb)

Constraints have been added to `*Recursive` [`SchemaFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class) methods to ensure correct use without relying on [`ValidateRecursiveSchema`](https://fluidframework.com/docs/api/fluid-framework/validaterecursiveschema-typealias) as much.

#### Improved type checking for recursive object schema Fields ([#24113](https://github.com/microsoft/FluidFramework/pull/24113)) [5b656f5cb0](https://github.com/microsoft/FluidFramework/commit/5b656f5cb0707c149aa4537017f71052f10467ee)

Most ways to provide incorrectly typed data for fields of [recursive object schema](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#objectrecursive-method) now produce simpler type errors without relying on [ValidateRecursiveSchema](https://fluidframework.com/docs/api/fluid-framework/validaterecursiveschema-typealias).

As a side effect of this work, some schema which violated the documented allowed patterns specified by [SchemaFactory](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#schemafactory-remarks) but used to work (as long as they were not package exported) no longer compile.

The specific case known to break is when:

1. An Object node schema is co-recursive with an Array node schema.
2. The Array does not declare a named subclass.
3. The schema reference from the Object to the Array is not using the [lazy syntax](https://fluidframework.com/docs/api/fluid-framework/lazyitem-typealias).

For example:

```typescript
class Foo extends sf.objectRecursive("Foo", {
  fooList: sf.arrayRecursive("FooList", [() => Foo]), // Bad
}) {}
{
  type _check = ValidateRecursiveSchema<typeof Foo>;
}
```

Such a schema is disallowed according to the documentation. See the
["recursive schema must explicitly declare a named class"](<(https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#schemafactory-remarks)>) remarks.
This restriction is necessary to avoid [generated `.d.ts` files replacing recursive references with `any`](https://github.com/microsoft/TypeScript/issues/55832).
Fixing this code is now also necessary to avoid a compile error.

```typescript
// Fixed
class FooList extends sf.arrayRecursive("FooList", [() => Foo]) {}
{
  type _check = ValidateRecursiveSchema<typeof FooList>;
}
class Foo extends sf.objectRecursive("Foo", {
  fooList: FooList,
}) {}
{
  type _check = ValidateRecursiveSchema<typeof Foo>;
}
```

This change will also result in much nicer IntelliSense and type errors while fixing the typing if the schema is exported.

There are still several cases which compile but violate this policy regarding recursive schema and can cause issues when exporting schema;
these should be migrated to the above pattern as well.
It is still valid to use non-recursive structurally named array and map schema inline; this change does not impact them.

#### Performance enhancements in SharedTree branch-related ops processing ([#24093](https://github.com/microsoft/FluidFramework/pull/24093)) [47b275bcf2](https://github.com/microsoft/FluidFramework/commit/47b275bcf2dd79696387f7c8f3e876d03b2813f8)

SharedTree leverages the "op bunching" feature where contiguous ops in a grouped batch are bunched and processed together
to asymptotically improve the performance of processing ops.
This performance enhancement focuses on the scenario where there are one or more commits in the trunk and one or more peer
commits are received in a bunch. With 1 trunk commits and 10 peer commits, the performance increases by 57%; with 100
trunk commits and 100 peer commits, the performance increases by 97%.

Some example scenarios where the performance will be improved:

- A client makes some local changes and another client simultaneously makes a large number of changes in a single JavaScript turn.
  For example, a client is typing into a canvas while another client pastes a large amount of content into a table.
- A client makes a local branch with some changes and rebases it into the trunk. For example, an AI agent makes changes
  on a local branch which are accepted by a user resulting in the AI's branch being merged into the trunk.

#### Improve tree shaking for code which imports `SharedTreeAttributes` ([#24135](https://github.com/microsoft/FluidFramework/pull/24135)) [eb46f426ff](https://github.com/microsoft/FluidFramework/commit/eb46f426ff1ef6f98a3ffc666030bb59f8c7d22f)

Bundling code that imports `SharedTreeAttributes` from `@fluidframework/tree/legacy` should now better prune out the rest of the tree package's code.
This change reduced the dependency on webpack's
[`usedExports`](https://webpack.js.org/configuration/optimization/#optimizationusedexports) when tree shaking, but other
bundlers should also benefit.

#### `TreeAlpha.exportConcise` now supports `undefined` ([#24187](https://github.com/microsoft/FluidFramework/pull/24187)) [958b9fd8b9](https://github.com/microsoft/FluidFramework/commit/958b9fd8b9a2bd43558fe2a94dc55f8f51d47ea8)

There is a new overload for `TreeAlpha.exportConcise` which makes exporting optional fields easier.
This overload allows `undefined` and returns `undefined` in this case.

#### Improvements to typing of object node schema ([#24143](https://github.com/microsoft/FluidFramework/pull/24143)) [02ecf8dfb2](https://github.com/microsoft/FluidFramework/commit/02ecf8dfb238dc4d1c88610cec34d7895802d28c)

Several tweaks to the typing of object node schema have been made to allow exposing an `@alpha` `ObjectNodeSchema` type.

[SchemaFactoryAlpha](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class)'s `object` and `objectRecursive` now return schema which are compatible with the new `ObjectNodeSchema` type.
This new `ObjectNodeSchema` type exposes a `fields: ReadonlyMap<string, FieldSchemaAlpha & SimpleObjectFieldSchema>` property which provides an easy way to get information about the object's fields.

Additionally an alpha `ObjectNodeSchema` object is added to enable support for `schema instanceof ObjectNodeSchema` to safely narrow `TreeNodeSchema` to this new type.

In support of this work, several typing details were fixed including:

- `info` field of `[typeSchemaSymbol]` type brand on recursive object schema was specified to match non-recursive variants.
- Type of field metadata was correctly plumbed through `optionalReclusive` and `requiredRecursive`.
- When fields object provided to [SchemaFactory.object](https://fluidframework.com/docs/api/fluid-framework/schemafactory-class#object-method) is typed as `RestrictiveStringRecord<ImplicitFieldSchema>` the resulting [TreeObjectNode](https://fluidframework.com/docs/api/fluid-framework/treeobjectnode-typealias) no longer gets a `Record<string, TreeNode | TreeLeafValue>` signature which could incorrectly conflict with custom members added to the object. Instead `{}` is used to provide no information about felids on the type when the schema provides no information about them. Additionally this case is explicitly made non-constructable: the constructor takes in `never` instead of a `Record<string,never>` which could be erroneously satisfied with an empty object due to how TypeScript assignability rules consider records to have all allowed fields, but also allow objects missing those fields to be assigned to them.

Lastly, `metadata` on the various schema types has been made required instead of optional.
This does not impact the APIs for constructing schema: when `undefined` is provided the schema now defaults to `{}` instead of `undefined`.
This reduces the number of cases code reading metadata from schema has to handle.

## 2.30.0

### Minor Changes

#### New SchemaFactoryAlpha.scopedFactory method ([#23987](https://github.com/microsoft/FluidFramework/pull/23987)) [cddd5139c3](https://github.com/microsoft/FluidFramework/commit/cddd5139c3e070ef26db55331528435a99c0a1b1)

The [`SchemaFactoryAlpha.scopedFactory`](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class)
method has been added, providing an easy way to create a new `SchemaFactory` with a nested scope string.

#### TreeBranchEvents now exposes the rootChanged event ([#24014](https://github.com/microsoft/FluidFramework/pull/24014)) [702a08af83](https://github.com/microsoft/FluidFramework/commit/702a08af83206c21e1016ca47051052fa8554aa5)

`TreeBranchEvents` now includes the `rootChanged` event from `TreeViewEvents`.

#### Alpha APIs for replacing handles in export formats have been redesigned ([#24061](https://github.com/microsoft/FluidFramework/pull/24061)) [34b319cae7](https://github.com/microsoft/FluidFramework/commit/34b319cae7a78db5530dc898689e2eb846f1419f)

The various import and export [`VerboseTree`](https://fluidframework.com/docs/api/fluid-framework/verbosetree-typealias) and [`ConciseTree`](https://fluidframework.com/docs/api/fluid-framework/concisetree-typealias) APIs no longer include `valueConverter` options.
Instead the resulting tree can be further processed to do any desired replacements.
The following `@alpha` APIs have been added to assist with this:

1. `cloneWithReplacements`
2. `replaceHandles`
3. `replaceConciseTreeHandles`
4. `replaceVerboseTreeHandles`

#### Rules regarding how and when lazy schema references are resolved have been clarified ([#24030](https://github.com/microsoft/FluidFramework/pull/24030)) [23f32794db](https://github.com/microsoft/FluidFramework/commit/23f32794dbd3672dcc18e2a9ba2f16f4bf1241f0)

A lazy schema reference is a [LazyItem](https://fluidframework.com/docs/api/fluid-framework/lazyitem-typealias) referencing a [TreeNodeSchema](https://fluidframework.com/docs/api/fluid-framework/treenodeschema-typealias).
They typically look like `() => MySchema` and are used when a [forward reference](https://en.wikipedia.org/wiki/Forward_declaration#Forward_reference) from one schema to another is required (including but not limited to recursive and co-recursive schema).

[TreeViewConfiguration](https://fluidframework.com/docs/api/fluid-framework/treeviewconfiguration-class#_constructor_-constructor) now documents its significance with respect to lazy schema references.
Additionally some implicit assumptions like no modifications of [AllowedTypes](https://fluidframework.com/docs/api/fluid-framework/allowedtypes-typealias)
after resolving of lazy schema references have been enforced (such modifications would previously cause undefined behavior in the future, and now an error is thrown when trying to modify them).

`evaluateLazySchema` has been added as an `@alpha` API that is now consistently used by all internal code when evaluating lazy schema references.
This ensures consistent behavior and error reporting, but also adds caching.
Therefore it is now supported for applications to have lazy schema references which compute the schema when invoked,
without having to implement their own caching as long as those applications use `evaluateLazySchema` anytime they need to evaluate a lazy schema reference.

## 2.23.0

### Minor Changes

#### Creating large transactions and processing inbound changes is now faster ([#23929](https://github.com/microsoft/FluidFramework/pull/23929)) [35847b5ffe0](https://github.com/microsoft/FluidFramework/commit/35847b5ffe09d94cef42b74ab59e37c4bd6d8c2d)

SharedTree sometimes composes several sequential changes into a single change.
It does so whenever a transaction is created and when processing inbound changes.

Version 2.23.0 makes this composition process asymptotically faster.
For example, creating a transaction that performs 1000 edits on a single array now takes 170ms instead of 1.5s (an 89% improvement).

See [Change #23902](https://github.com/microsoft/FluidFramework/pull/23902) for more details.

#### Faster processing of events for large transactions ([#23939](https://github.com/microsoft/FluidFramework/pull/23939)) [2a1e7e0617f](https://github.com/microsoft/FluidFramework/commit/2a1e7e0617f618f82134c0bba269119ed980aadc)

In versions prior to 2.23.0, event processing time could scale quadratically (`O(N^2)`) with the change count when
processing a batch of changes.

This performance characteristic has been corrected. See change
[#23908](https://github.com/microsoft/FluidFramework/pull/23908) for more details.

#### Op bunching performance enhancements ([#23732](https://github.com/microsoft/FluidFramework/pull/23732)) [a98b04fc9e0](https://github.com/microsoft/FluidFramework/commit/a98b04fc9e000971bdfa8135251a7dc3e189502c)

`SharedTree` now takes advantage of a new feature called "op bunching" where contiguous ops in a grouped batch are
bunched and processed together. This improves the performance of processing ops asymptotically; as
the number of local ops and incoming ops increase, the processing time will reduce.

For example, with 10 local ops + 10 incoming ops, the performance increases by 70%; with 100 local ops + 100 incoming ops, the performance increases by 94%.

This will help improve performance in the following scenarios:

- A client makes a large number of changes in a single JS turn. For example, copy pasting large data like a table.
- A client has a large number of local changes. For example, slow clients whose changes are slow to ack or clients with
  a local branch with large number of changes.

#### Invalid schema base classes in Tree.is now throw an error instead of returning false ([#23938](https://github.com/microsoft/FluidFramework/pull/23938)) [00995654070](https://github.com/microsoft/FluidFramework/commit/00995654070a4e13b57b2562ff4a5935aba70a2f)

As documented in [`TreeNodeSchemaClass`](https://fluidframework.com/docs/api/fluid-framework/treenodeschemaclass-typealias#treenodeschemaclass-remarks), there are specific rules around sub-classing schema, mainly that only a single most derived class can be used.
One place where it was easy to accidentally violate this rule and get hard-to-debug results was [`Tree.is`](https://fluidframework.com/docs/data-structures/tree/nodes#treeis).
This has been mitigated by adding a check in `Tree.is` which detects this mistake (which used to result in `false` being returned) and instead throws a `UsageError` explaining the situation.
The error will look something like:

> Two schema classes were used (CustomObjectNode and Derived) which derived from the same SchemaFactory generated class ("com.example.Test"). This is invalid.

For applications wanting to test if a given `TreeNode` is an instance of some schema base class, this can be done using `instanceof` which includes base classes when doing the check.

## 2.22.0

### Minor Changes

#### Add `leaves` and statics to `SchemaFactory`. ([#23787](https://github.com/microsoft/FluidFramework/pull/23787)) [efa90f6274](https://github.com/microsoft/FluidFramework/commit/efa90f6274152cadb55329b7bbf6a6cd8e299847)

`SchemaFactory` now has a `leaves` member that is an array of all leaf schema.

`SchemaFactory` now has static members to access leaf schema and create field schema.

## 2.21.0

Dependency updates only.

## 2.20.0

### Minor Changes

#### Events-related interfaces have been moved to core-interfaces ([#23313](https://github.com/microsoft/FluidFramework/pull/23313)) [69a755ebd7](https://github.com/microsoft/FluidFramework/commit/69a755ebd76db36ffd4638d331062f96ec4c0648)

The following interfaces and types have been moved from the `@fluidframework/tree` package into the
`@fluidframework/core-interfaces` package. As such, they are now deprecated in the `@fluidframework/tree` package.

- Listeners
- IsListener
- Listenable
- Off

Users should now import them from either `@fluidframework/core-interfaces` or `fluid-framework`.

These deprecated interfaces will be removed from the `@fluidframework/tree` package in Fluid Framework v3.0.

## 2.13.0

### Minor Changes

#### Metadata can be associated with Node Schema ([#23321](https://github.com/microsoft/FluidFramework/pull/23321)) [58619c3c4e](https://github.com/microsoft/FluidFramework/commit/58619c3c4ee55ca1497a117321ae0b364e6084e6)

Users of TreeView can now specify metadata when creating Node Schema, via `SchemaFactoryAlpha`.
This metadata may include system-understood properties like `description`.

Example:

```typescript
const schemaFactory = new SchemaFactoryAlpha(...);
class Point extends schemaFactory.object("Point", {
	x: schemaFactory.required(schemaFactory.number),
	y: schemaFactory.required(schemaFactory.number),
},
{
	metadata: {
		description: "A point in 2D space",
	},
}) {}

```

Functionality like the experimental conversion of Tree Schema to [JSON Schema](https://json-schema.org/) ([getJsonSchema](https://github.com/microsoft/FluidFramework/releases/tag/client_v2.4.0#user-content-metadata-can-now-be-associated-with-field-schema-22564)) leverages such system-understood metadata to generate useful information.
In the case of the `description` property, it is mapped directly to the `description` property supported by JSON Schema.

Custom, user-defined properties can also be specified.
These properties will not be used by the system by default, but can be used to associate common application-specific properties with Node Schema.

##### `SchemaFactoryAlpha` Updates

- `object` and `objectRecursive`, `arrayRecursive`, and `mapRecursive` now support `metadata` in their `options` parameter.
- (new) `arrayAlpha` - Variant of `array` that accepts an options parameter which supports `metadata`
- (new) `mapAlpha` - Variant of `map` that accepts an options parameter which supports `metadata`

##### Example

An application is implementing search functionality.
By default, the app author wishes for all app content to be potentially indexable by search, unless otherwise specified.
They can leverage schema metadata to decorate types of nodes that should be ignored by search, and leverage that information when walking the tree during a search.

```typescript

interface AppMetadata {
	/**
	 * Whether or not nodes of this type should be ignored by search.
	 * @defaultValue `false`
	 */
	searchIgnore?: boolean;
}

const schemaFactory = new SchemaFactoryAlpha(...);
class Point extends schemaFactory.object("Point", {
	x: schemaFactory.required(schemaFactory.number),
	y: schemaFactory.required(schemaFactory.number),
},
{
	metadata: {
		description: "A point in 2D space",
		custom: {
			searchIgnore: true,
		},
	}
}) {}

```

Search can then be implemented to look for the appropriate metadata, and leverage it to omit the unwanted position data from search.

##### Potential for breaking existing code

These changes add the new property "metadata" to the base type from which all node schema derive.
If you have existing node schema subclasses that include a property of this name, there is a chance for potential conflict here that could be breaking.
If you encounter issues here, consider renaming your property or leveraging the new metadata support.

#### New alpha APIs for schema evolution ([#23362](https://github.com/microsoft/FluidFramework/pull/23362)) [2406e00efe](https://github.com/microsoft/FluidFramework/commit/2406e00efed282be58a9e09cb3478c9a9d170ef0)

There are now `@alpha` APIs for schema evolution which support adding optional fields to object node types without a staged rollout.

SharedTree has many safety checks in place to ensure applications understand the format of documents they must support.
One of these checks verifies that the view schema (defined in application's code) aligns with the document schema (determined by the document data at rest).
This helps to ensure that clients running incompatible versions of the application's code don't collaborate at the same time on some document, which could cause data loss or disrupt application invariants.
One general solution application authors can perform is to stage the rollout of a feature which changes document schema into multiple phases:

1. Release an application version which understands documents written with the new format but doesn't attempt to upgrade any documents
2. Wait for this application version to saturate in the app's ecosystem
3. Release an application version which upgrades documents to start leveraging the new format.

However, this process can be cumbersome for application authors: for many types of changes, an app author doesn't particularly care if older application code collaborates with newer code, as the only downside is that the older application version might not present a fully faithful experience.
As an example, consider an application which renders circles on a canvas (similar to what is presented [here](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/docs/user-facing/schema-evolution.md)).
The application author might anticipate adding support to render the circle with various different other properties (border style, border width, background color, varying radius, etc.).
Therefore, they should declare their schema using `SchemaFactoryObjectOptions.allowUnknownOptionalFields` like so:

```typescript
import { SchemaFactoryAlpha } from "@fluidframework/tree/alpha";
// "Old" application code/schema
const factory = new SchemaFactoryAlpha("Geometry");
class Circle extends factory.object(
  "Circle",
  {
    x: factory.number,
    y: factory.number,
  },
  { allowUnknownOptionalFields: true },
) {}
```

Later, they add some of these features to their application:

```typescript
import { SchemaFactoryAlpha } from "@fluidframework/tree/alpha";
// "New" application code/schema
const factory = new SchemaFactoryAlpha("Geometry");
class Circle extends factory.object(
  "Circle",
  {
    x: factory.number,
    y: factory.number,
    // Note that radius and color must both be declared as optional fields since this application must
    // support opening up existing documents that didn't have this information.
    radius: factory.optional(factory.number),
    color: factory.optional(factory.string), // ex: #00FF00
  },
  { allowUnknownOptionalFields: true },
) {}
```

When they go to deploy this newer version of the application, they could opt to start upgrading documents as soon as the newer code is rolled out, and the older code would still be able to open up (and collaborate on) documents using the newer schema version.
Note that it's only important that the old _application code_ elected to allow opening documents with unknown optional fields.
This policy is not persisted into documents in any form, so applications are free to modify it at any point.

For specific API details, see documentation on `SchemaFactoryObjectOptions.allowUnknownOptionalFields`.
For a more thorough discussion of this topic, see [Schema Evolvability](https://github.com/microsoft/FluidFramework/tree/main/packages/dds/tree#schema-evolvability) in the SharedTree README.

## 2.12.0

Dependency updates only.

## 2.11.0

### Minor Changes

#### Revertible objects can now be cloned using `RevertibleAlpha.clone()` ([#23044](https://github.com/microsoft/FluidFramework/pull/23044)) [5abfa015af](https://github.com/microsoft/FluidFramework/commit/5abfa015aff9d639d82830f3ad828324d5680bd7)

The `DisposableRevertible` interface has been replaced with `RevertibleAlpha`. The new `RevertibleAlpha` interface extends `Revertible` and includes a `clone(branch: TreeBranch)` method to facilitate cloning a Revertible to a specified target branch. The source branch where the `RevertibleAlpha` was created must share revision logs with the target branch where the `RevertibleAlpha` is being cloned. If this condition is not met, the operation will throw an error.

#### Providing unused properties in object literals for building empty ObjectNodes no longer compiles ([#23162](https://github.com/microsoft/FluidFramework/pull/23162)) [dc3c30019e](https://github.com/microsoft/FluidFramework/commit/dc3c30019ef869b27b9468bff59f10434d3c5c68)

ObjectNodes with no fields will now emit a compiler error if constructed from an object literal with fields.
This matches the behavior of non-empty ObjectNodes which already gave errors when unexpected properties were provided.

```typescript
class A extends schemaFactory.object("A", {}) {}
const a = new A({ thisDoesNotExist: 5 }); // This now errors.
```

#### The events library has been moved from the tree package ([#23141](https://github.com/microsoft/FluidFramework/pull/23141)) [cae07b5c8c](https://github.com/microsoft/FluidFramework/commit/cae07b5c8c7904184b5fbf8c677f302da19cc697)

In previous releases, the `@fluidframework/tree` package contained an internal events library. The events-related types and interfaces have been moved to
`@fluidframework/core-interfaces`, while the implementation has been relocated to `@fluid-internal/client-utils`. There are
no changes to how the events library is used; the relocation simply organizes the library into more appropriate
packages. This change should have no impact on developers using the Fluid Framework.

## 2.10.0

### Minor Changes

#### Fix typing bug in `adaptEnum` and `enumFromStrings` ([#23077](https://github.com/microsoft/FluidFramework/pull/23077)) [cfb68388cb](https://github.com/microsoft/FluidFramework/commit/cfb68388cb6b88a0ef670633b3afa46a82c99972)

When using the return value from [`adaptEnum`](https://fluidframework.com/docs/api/v2/tree#adaptenum-function) as a function, passing in a value who's type is a union no longer produced an incorrectly typed return value. This has been fixed.

Additionally [`enumFromStrings`](https://fluidframework.com/docs/api/v2/tree#enumfromstrings-function) has improved the typing of its schema, ensuring the returned object's members have sufficiently specific types.
Part of this improvement was fixing the `.schema` property to be a tuple over each of the schema where it was previously a tuple of a single combined schema due to a bug.

One side-effect of these fixes is that narrowing of the `value` field of a node typed from the `.schema` behaves slightly different, such that the node type is now a union instead of it being a single type with a `.value` that is a union.
This means that narrowing based on `.value` property narrows which node type you have, not just the value property.
This mainly matters when matching all cases like the switch statement below:

```typescript
const Mode = enumFromStrings(schema, ["Fun", "Bonus"]);
type Mode = TreeNodeFromImplicitAllowedTypes<typeof Mode.schema>;
const node = new Mode.Bonus() as Mode;

switch (node.value) {
  case "Fun": {
    assert.fail();
  }
  case "Bonus": {
    // This one runs
    break;
  }
  default:
    // Before this change, "node.value" was never here, now "node" is never.
    unreachableCase(node);
}
```

#### SharedTree event listeners that implement `Listenable` now allow deregistration of event listeners via an `off()` function. ([#23046](https://github.com/microsoft/FluidFramework/pull/23046)) [c59225db03](https://github.com/microsoft/FluidFramework/commit/c59225db033a516ee20e459ae31567d97ce8776c)

The ability to deregister events via a callback returned by `on()` remains the same.
Both strategies will remain supported and consumers of SharedTree events may choose which method of deregistration they prefer in a given instance.

```typescript
// The new behavior
function deregisterViaOff(view: TreeView<MySchema>): {
	const listener = () => { /* ... */ };
	view.events.on("commitApplied", listener); // Register
	view.events.off("commitApplied", listener); // Deregister
}

// The existing behavior (still supported)
function deregisterViaCallback(view: TreeView<MySchema>): {
	const off = view.events.on("commitApplied", () => { /* ... */ }); // Register
	off(); // Deregister
}
```

#### Allow constructing recursive maps from objects ([#23070](https://github.com/microsoft/FluidFramework/pull/23070)) [0185a08c6f](https://github.com/microsoft/FluidFramework/commit/0185a08c6f8bf6e922a6467f11da049503c4d215)

Previously only non-recursive maps could be constructed from objects.
Now all maps nodes can constructed from objects:

```typescript
class MapRecursive extends sf.mapRecursive("Map", [() => MapRecursive]) {}
{
  type _check = ValidateRecursiveSchema<typeof MapRecursive>;
}
// New:
const fromObject = new MapRecursive({ x: new MapRecursive() });
// Existing:
const fromIterator = new MapRecursive([["x", new MapRecursive()]]);
const fromMap = new MapRecursive(new Map([["x", new MapRecursive()]]));
const fromNothing = new MapRecursive();
const fromUndefined = new MapRecursive(undefined);
```

#### Provide more comprehensive replacement to the `commitApplied` event ([#22977](https://github.com/microsoft/FluidFramework/pull/22977)) [e51c94da32](https://github.com/microsoft/FluidFramework/commit/e51c94da3248868de3c0c7fdce568cc425204155)

Adds a new `changed` event to the (currently alpha) `TreeBranchEvents` that replaces the `commitApplied` event on `TreeViewEvents`.
This new event is fired for both local and remote changes and maintains the existing functionality of `commitApplied` that is used for obtaining `Revertibles`.

## 2.5.0

### Minor Changes

#### ✨ New! Alpha APIs for tree data import and export ([#22566](https://github.com/microsoft/FluidFramework/pull/22566)) [18a23e8816](https://github.com/microsoft/FluidFramework/commit/18a23e8816467f2ed0c9d6d8637b70d99aa48b7a)

A collection of new `@alpha` APIs for importing and exporting tree content and schema from SharedTrees has been added to `TreeAlpha`.
These include import and export APIs for `VerboseTree`, `ConciseTree` and compressed tree formats.

`TreeAlpha.create` is also added to allow constructing trees with a more general API instead of having to use the schema constructor directly (since that doesn't handle polymorphic roots, or non-schema aware code).

The function `independentInitializedView` has been added to provide a way to combine data from the existing `extractPersistedSchema` and new `TreeAlpha.exportCompressed` back into a `TreeView` in a way which can support safely importing data which could have been exported with a different schema.
This allows replicating the schema evolution process for Fluid documents stored in a service, but entirely locally without involving any collaboration services.
`independentView` has also been added, which is similar but handles the case of creating a new view without an existing schema or tree.

Together these APIs address several use-cases:

1. Using SharedTree as an in-memory non-collaborative datastore.
2. Importing and exporting data from a SharedTree to and from other services or storage locations (such as locally saved files).
3. Testing various scenarios without relying on a service.
4. Using SharedTree libraries for just the schema system and encode/decode support.

#### Compilation no longer fails when building with TypeScript's libCheck option ([#22923](https://github.com/microsoft/FluidFramework/pull/22923)) [a1b4cdd45e](https://github.com/microsoft/FluidFramework/commit/a1b4cdd45ee9812e2598ab8d2854333d26a06eb4)

When compiling code using Fluid Framework with TypeScript's `libCheck` (meaning without [skipLibCheck](https://www.typescriptlang.org/tsconfig/#skipLibCheck)), two compile errors can be encountered:

```
> tsc

node_modules/@fluidframework/merge-tree/lib/client.d.ts:124:18 - error TS2368: Type parameter name cannot be 'undefined'.

124     walkSegments<undefined>(handler: ISegmentAction<undefined>, start?: number, end?: number, accum?: undefined, splitRange?: boolean): void;
                     ~~~~~~~~~

node_modules/@fluidframework/tree/lib/util/utils.d.ts:5:29 - error TS7016: Could not find a declaration file for module '@ungap/structured-clone'. 'node_modules/@ungap/structured-clone/esm/index.js' implicitly has an 'any' type.
  Try `npm i --save-dev @types/ungap__structured-clone` if it exists or add a new declaration (.d.ts) file containing `declare module '@ungap/structured-clone';`

5 import structuredClone from "@ungap/structured-clone";
                              ~~~~~~~~~~~~~~~~~~~~~~~~~
```

The first error impacts projects using TypeScript 5.5 or greater and either of the `fluid-framework` or `@fluidframework/merge-tree` packages.
The second error impacts projects using the `noImplicitAny` tsconfig setting and the `fluid-framework` or `@fluidframework/tree` packages.

Both errors have been fixed.

This should allow `libCheck` to be reenabled in any impacted projects.

#### A `.schema` member has been added to the alpha enum schema APIs ([#22874](https://github.com/microsoft/FluidFramework/pull/22874)) [645b9ed695](https://github.com/microsoft/FluidFramework/commit/645b9ed69540338843ad14f1144ff4d1f80d6f09)

The return value from `@alpha` APIs `enumFromStrings` and `adaptEnum` now has a property named `schema` which can be used to include it in a parent schema.
This replaces the use of `typedObjectValues` which has been removed.

Use of these APIs now look like:

```typescript
const schemaFactory = new SchemaFactory("com.myApp");
const Mode = enumFromStrings(schemaFactory, ["Fun", "Cool"]);
type Mode = NodeFromSchema<(typeof Mode.schema)[number]>;
class Parent extends schemaFactory.object("Parent", { mode: Mode.schema }) {}
```

Previously, the last two lines would have been:

```typescript
type Mode = NodeFromSchema<(typeof Mode)[keyof typeof Mode]>; // This no longer works
class Parent extends schemaFactory.object("Parent", {
  mode: typedObjectValues(Mode),
}) {} // This no longer works
```

#### TreeNodeSchemaClass now specifies its TNode as TreeNode ([#22938](https://github.com/microsoft/FluidFramework/pull/22938)) [b669a6efdb](https://github.com/microsoft/FluidFramework/commit/b669a6efdba685c71897cade4f907304f1a73910)

`TreeNodeSchemaClass`'s `TNode` parameter was formerly `unknown` and has been improved to be the more specific `TreeNode | TreeLeafValue`.
This change further narrows this to `TreeNode`.

`TreeNodeSchema`, which is more commonly used, still permits `TNode` of `TreeNode | TreeLeafValue`, so this change should have little impact on most code, but in some edge cases it can result in slightly more specific typing.

#### Array and Map nodes can now be explicitly constructed with undefined or no argument ([#22946](https://github.com/microsoft/FluidFramework/pull/22946)) [176335ce88](https://github.com/microsoft/FluidFramework/commit/176335ce88d005159819c559b445a1655ec429d5)

The input parameter to the constructor and `create` methods of Array and Map nodes is now optional. When the optional parameter is omitted, an empty map or array will be created.

##### Examples

```typescript
class Schema extends schemaFactory.array("x", schemaFactory.number) {}

// Existing support
const _fromIterable: Schema = new Schema([]);

// New
const _fromUndefined: Schema = new Schema(undefined);
const _fromNothing: Schema = new Schema();
```

```typescript
class Schema extends schemaFactory.map("x", schemaFactory.number) {}

// Existing support
const _fromIterable: Schema = new Schema([]);
const _fromObject: Schema = new Schema({});

// New
const _fromUndefined: Schema = new Schema(undefined);
const _fromNothing: Schema = new Schema();
```

```typescript
const Schema = schemaFactory.array(schemaFactory.number);
type Schema = NodeFromSchema<typeof Schema>;

// Existing support
const _fromIterable: Schema = Schema.create([]);

// New
const _fromUndefined: Schema = Schema.create(undefined);
const _fromNothing: Schema = Schema.create();
```

```typescript
const Schema = schemaFactory.map(schemaFactory.number);
type Schema = NodeFromSchema<typeof Schema>;
// Existing support
const _fromIterable: Schema = Schema.create([]);
const _fromObject: Schema = Schema.create({});

// New
const _fromUndefined: Schema = Schema.create(undefined);
const _fromNothing: Schema = Schema.create();
```

#### Typing has been improved when an exact TypeScript type for a schema is not provided ([#22763](https://github.com/microsoft/FluidFramework/pull/22763)) [05197d6d3f](https://github.com/microsoft/FluidFramework/commit/05197d6d3f0189ecd61fd74ec55f6836e6797249)

The Tree APIs are designed to be used in a strongly typed way, with the full TypeScript type for the schema always being provided.
Due to limitations of the TypeScript language, there was no practical way to prevent less descriptive types, like `TreeNodeSchema` or `ImplicitFieldSchema`, from being used where the type of a specific schema was intended.
Code which does this will encounter several issues with tree APIs, and this change fixes some of those issues.
This change mainly fixes that `NodeFromSchema<TreeNodeSchema>` used to return `unknown` and now returns `TreeNode | TreeLeafValue`.

This change by itself seems mostly harmless, as it just improves the precision of the typing in this one edge case.
Unfortunately, there are other typing bugs which complicate the situation, causing APIs for inserting data into the tree to also behave poorly when given non-specific types like `TreeNodeSchema`.
These APIs include cases like `TreeView.initialize`.

This incorrectly allowed some usage like taking a type-erased schema and initial tree pair, creating a view of type `TreeView<ImplicitFieldSchema>`, then initializing it.
With the typing being partly fixed, some unsafe inputs are still allowed when trying to initialize such a view, but some are now prevented.

This use-case of modifying trees in code not that is not strongly typed by the exact schema was not intended to be supported.
Despite this, it did mostly work in some cases, and has some real use-cases (like tests looping over test data consisting of pairs of schema and initial trees).
To help mitigate the impact of this change, some experimental `@alpha` APIs have been introduced to help address these previously unsupported but somewhat working use-cases.

Before this change:

```typescript
import { TinyliciousClient } from "@fluidframework/tinylicious-client";
import {
  SchemaFactory,
  SharedTree,
  TreeViewConfiguration,
  type TreeNodeSchema,
} from "fluid-framework";

// Create a ITree instance
const tinyliciousClient = new TinyliciousClient();
const { container } = await tinyliciousClient.createContainer(
  { initialObjects: {} },
  "2",
);
const tree = await container.create(SharedTree);

const schemaFactory = new SchemaFactory("demo");

// Bad: This loses the schema aware type information. `: TreeNodeSchema` should be omitted to preserve strong typing.
const schema: TreeNodeSchema = schemaFactory.array(schemaFactory.number);
const config = new TreeViewConfiguration({ schema });

// This view is typed as `TreeView<TreeNodeSchema>`, which does not work well since it's missing the actual schema type information.
const view = tree.viewWith(config);
// Root is typed as `unknown` allowing invalid assignment operations.
view.root = "invalid";
view.root = {};
// Since all assignments are allowed, valid ones still work:
view.root = [];
```

After this change:

```typescript
// Root is now typed as `TreeNode | TreeLeafValue`, still allowing some invalid assignment operations.
// In the future this should be prevented as well, since the type of the setter in this case should be `never`.
view.root = "invalid";
// This no longer compiles:
view.root = {};
// This also no longer compiles despite being valid at runtime:
view.root = [];
```

For code that wants to continue using an unsafe API, which can result in runtime errors if the data does not follow the schema, a new alternative has been added to address this use-case. A special type `UnsafeUnknownSchema` can now be used to opt into allowing all valid trees to be provided.
Note that this leaves ensuring the data is in schema up to the user.
For now these adjusted APIs can be accessed by casting the view to `TreeViewAlpha<UnsafeUnknownSchema>`.
If stabilized, this option will be added to `TreeView` directly.

```typescript
const viewAlpha = view as TreeViewAlpha<UnsafeUnknownSchema>;
viewAlpha.initialize([]);
viewAlpha.root = [];
```

Additionally, this seems to have negatively impacted co-recursive schema which declare a co-recursive array as the first schema in the co-recursive cycle.
Like the TypeScript language our schema system is built on, we don't guarantee exactly which recursive type will compile, but will do our best to ensure useful recursive schema can be created easily.
In this case a slight change may be required to some recursive schema to get them to compile again:

For example this schema used to compile:

```typescript
class A extends sf.arrayRecursive("A", [() => B]) {}
{
  type _check = ValidateRecursiveSchema<typeof A>;
}
// Used to work, but breaks in this update.
class B extends sf.object("B", { x: A }) {}
```

But now you must use the recursive functions like `objectRecursive` for types which are co-recursive with an array in some cases.
In our example, it can be fixed as follows:

```typescript
class A extends sf.arrayRecursive("A", [() => B]) {}
{
  type _check = ValidateRecursiveSchema<typeof A>;
}
// Fixed corecursive type, using "Recursive" method variant to declare schema.
class B extends sf.objectRecursive("B", { x: A }) {}
{
  type _check = ValidateRecursiveSchema<typeof B>;
}
```

Note: while the following pattern may still compile, we recommend using the previous pattern instead since the one below may break in the future.

```typescript
class B extends sf.objectRecursive("B", { x: [() => A] }) {}
{
  type _check = ValidateRecursiveSchema<typeof B>;
}
// Works, for now, but not recommended.
class A extends sf.array("A", B) {}
```

#### The strictness of input tree types when inexact schemas are provided has been improved ([#22874](https://github.com/microsoft/FluidFramework/pull/22874)) [645b9ed695](https://github.com/microsoft/FluidFramework/commit/645b9ed69540338843ad14f1144ff4d1f80d6f09)

Consider the following code where the type of the schema is not exactly specified:

```typescript
const schemaFactory = new SchemaFactory("com.myApp");
class A extends schemaFactory.object("A", {}) {}
class B extends schemaFactory.array("B", schemaFactory.number) {}

// Gives imprecise type (typeof A | typeof B)[]. The desired precise type here is [typeof A, typeof B].
const schema = [A, B];

const config = new TreeViewConfiguration({ schema });
const view = sharedTree.viewWith(config);

// Does not compile since setter for root is typed `never` due to imprecise schema.
view.root = [];
```

The assignment of `view.root` is disallowed since a schema with type `(typeof A | typeof B)[]` could be any of:

```typescript
const schema: (typeof A | typeof B)[] = [A];
```

```typescript
const schema: (typeof A | typeof B)[] = [B];
```

```typescript
const schema: (typeof A | typeof B)[] = [A, B];
```

The attempted assignment is not compatible with all of these (specifically it is incompatible with the first one) so performing this assignment could make the tree out of schema and is thus disallowed.

To avoid this ambiguity and capture the precise type of `[typeof A, typeof B]`, use one of the following patterns:

```typescript
const schema = [A, B] as const;
const config = new TreeViewConfiguration({ schema });
```

```typescript
const config = new TreeViewConfiguration({ schema: [A, B] });
```

To help update existing code which accidentally depended on this bug, an `@alpha` API `unsafeArrayToTuple` has been added.
Many usages of this API will produce incorrectly typed outputs.
However, when given `AllowedTypes` arrays which should not contain any unions, but that were accidentally flattened to a single union, it can fix them:

```typescript
// Gives imprecise type (typeof A | typeof B)[]
const schemaBad = [A, B];
// Fixes the type to be [typeof A, typeof B]
const schema = unsafeArrayToTuple(schemaBad);

const config = new TreeViewConfiguration({ schema });
```

#### SharedTree branching API has been improved ([#22970](https://github.com/microsoft/FluidFramework/pull/22970)) [80ed0284f0](https://github.com/microsoft/FluidFramework/commit/80ed0284f01107d2ba8bcf2f3ebaf6175367603a)

The alpha SharedTree branching API has been updated to be more accessible and intuitive.
The branching functions (`branch`, `merge`, `rebaseOnto`, etc.) are now directly available on the view object rather than a separate object.
In particular, `TreeViewAlpha` is now a `TreeBranch`, which exposes the methods to coordinate branches.

The existing `TreeBranch` type has been renamed to `BranchableTree` and is now **deprecated**.

See the `TreeBranch` interface for more details.

The new API is used e.g. as follows:

```typescript
const sf = new SchemaFactory("example");
class StringArray extends sf.array("StringArray", sf.string) {}

function example(view: TreeViewAlpha<typeof StringArray>): void {
  // Create a branch
  const branch = view.fork();
  // Modify the branch rather than the main view
  branch.root.insertAtEnd("new string");
  // `view` does not yet contain "new string"
  // ...
  // Later, merge the branch into the main view
  view.merge(branch);
  // `view` now contains "new string"
}
```

Here is the equivalent behavior with the previous API, for reference:

```typescript
const sf = new SchemaFactory("example");
class StringArray extends sf.array("StringArray", sf.string) {}

function example(view: TreeViewAlpha<typeof StringArray>): void {
  // Get the branch for the view
  const branch = getBranch(view);
  const fork = branch.branch();
  // Modify the branch rather than the main view
  fork.root.insertAtEnd("new string");
  // `view` does not yet contain "new string"
  // ...
  // Later, merge the branch into the main view
  branch.merge(fork);
  // `view` now contains "new string"
}
```

Additionally, there is a new API to acquire the branch from a node:

```typescript
// All nodes that have been inserted into the tree belong to a branch - this retrieves that branch
const branch = TreeAlpha.branch(node);
```

To convert the branch object to a view with a known schema, use:

```typescript
if (branch.hasRootSchema(MySchema)) {
  const view = branch; // `branch` is now typed as a `TreeViewAlpha<MySchema>`
}
```

Use the following function to expose the alpha APIs on a `TreeView` that is not typed as a `TreeViewAlpha`:

```typescript
const viewAlpha = asTreeViewAlpha(view);
```

## 2.4.0

### Minor Changes

#### ✨ New! Alpha API for providing SharedTree configuration options ([#22701](https://github.com/microsoft/FluidFramework/pull/22701)) [40d3648ddf](https://github.com/microsoft/FluidFramework/commit/40d3648ddfb5223ef6daef49a4f5cab1cfa52b71)

A new alpha `configuredSharedTree` had been added.
This allows providing configuration options, primarily for debugging, testing and evaluation of upcoming features.
The resulting configured `SharedTree` object can then be used in-place of the regular `SharedTree` imported from `fluid-framework`.

```typescript
import {
  ForestType,
  TreeCompressionStrategy,
  configuredSharedTree,
  typeboxValidator,
} from "@fluid-framework/alpha";
// Maximum debuggability and validation enabled:
const SharedTree = configuredSharedTree({
  forest: ForestType.Expensive,
  jsonValidator: typeboxValidator,
  treeEncodeType: TreeCompressionStrategy.Uncompressed,
});
// Opts into the under development optimized tree storage planned to be the eventual default implementation:
const SharedTree = configuredSharedTree({
  forest: ForestType.Optimized,
});
```

#### ✨ New! Alpha API for snapshotting Schema ([#22733](https://github.com/microsoft/FluidFramework/pull/22733)) [920a65f66e](https://github.com/microsoft/FluidFramework/commit/920a65f66e0caad7e1b5e3df1e0afd3475a87c4a)

`extractPersistedSchema` can now be used to extra a JSON-compatible representation of the subset of a schema that gets stored in documents.
This can be used write tests which snapshot an applications schema.
Such tests can be used to detect schema changes which could would impact document compatibility,
and can be combined with the new `comparePersistedSchema` to measure what kind of compatibility impact the schema change has.

#### Fix reading of `null` from unhydrated trees ([#22748](https://github.com/microsoft/FluidFramework/pull/22748)) [6a75bd0616](https://github.com/microsoft/FluidFramework/commit/6a75bd0616ecd315ae0e9458d88ba1c755dfd785)

Unhydrated trees containing object nodes with required fields set to `null` used to throw an error.
This was a bug: `null` is a valid value in tree's whose schema allow it, and this specific case now correctly returns `null` values when appropriate without erroring.

#### Expose the view schema from the TreeView interface ([#22547](https://github.com/microsoft/FluidFramework/pull/22547)) [2aa29d9a13](https://github.com/microsoft/FluidFramework/commit/2aa29d9a13f099b129ec6834c8cbdaf6a25db114)

Users of TreeView can now access the type-safe view schema directly on the view object via `TreeView.schema`.
This allows users to avoid passing the schema around in addition to the view in scenarios where both are needed.
It also avoids scenarios in which code wants to accept both a view and its schema and thus must constrain both to be of the same schema type.

#### Metadata can now be associated with Field Schema ([#22564](https://github.com/microsoft/FluidFramework/pull/22564)) [1d9f4c97ed](https://github.com/microsoft/FluidFramework/commit/1d9f4c97edf3f2bbf23ca30c35b67f0ec38b728d)

Users of TreeView can now specify metadata when creating Field Schema.
This includes system-understood metadata, i.e., `description`.

Example:

```typescript
class Point extends schemaFactory.object("Point", {
  x: schemaFactory.required(schemaFactory.number, {
    metadata: { description: "The horizontal component of the point." },
  }),
  y: schemaFactory.required(schemaFactory.number, {
    metadata: { description: "The vertical component of the point." },
  }),
}) {}
```

Functionality like the experimental conversion of Tree Schema to [JSON Schema](https://json-schema.org/) (`getJsonSchema`) can leverage such system-understood metadata to generate useful information.
In the case of the `description` property, this is mapped directly to the `description` property supported by JSON Schema.

Custom, user-defined properties can also be specified.
These properties will not be leveraged by the system by default, but can be used as a handy means of associating common application-specific properties with Field Schema.

Example:

An application is implementing search functionality.
By default, the app author wishes for all app content to be indexable by search, unless otherwise specified.
They can leverage schema metadata to decorate fields that should be ignored by search, and leverage that information when walking the tree during a search.

```typescript

interface AppMetadata {
	/**
	 * Whether or not the field should be ignored by search.
	 * @defaultValue `false`
	 */
	searchIgnore?: boolean;
}

class Note extends schemaFactory.object("Note", {
	position: schemaFactory.required(Point, {
		metadata: {
			description: "The position of the upper-left corner of the note."
			custom: {
				// Search doesn't care where the note is on the canvas.
				// It only cares about the text content.
				searchIgnore: true
			}
		}
	}),
	text: schemaFactory.required(schemaFactory.string, {
		metadata: {
			description: "The textual contents of the note."
		}
	}),
}) {}

```

Search can then be implemented to look for the appropriate metadata, and leverage it to omit the unwanted position data from search.

#### ✨ New! Alpha SharedTree branching APIs ([#22550](https://github.com/microsoft/FluidFramework/pull/22550)) [8f4587c912](https://github.com/microsoft/FluidFramework/commit/8f4587c912f955c405d7bbbc5b42f3ffc3b497d7)

Several APIs have been added to allow for creating and coordinating "version-control"-style branches of the SharedTree.
Use the `getBranch` entry point function to acquire a branch.
For example:

```ts
function makeEditOnBranch(mainView: TreeView<typeof MySchema>) {
  mainView.root.myData = 3;
  const mainBranch = getBranch(mainView); // This function accepts either a view of a SharedTree (acquired e.g. via `sharedTree.viewWith(...)`) or a `SharedTree` directly.
  const forkBranch = mainBranch.branch(); // This creates a new branch based on the existing branch.
  const forkView = forkBranch.viewWith(
    new TreeViewConfiguration({ schema: MySchema }),
  ); // Acquire a view of the forked branch in order to read or edit its tree.
  forkView.root.myData = 4; // Set the value on the fork branch to be 4. The main branch still has a value of 3.
  mainBranch.merge(forkBranch); // Merging the fork changes into the main branch causes the main branch to have a value of 4.

  // Note: The main branch (and therefore, also the `forkView`) is automatically disposed by the merge.
  // To prevent this, use `mainBranch.merge(forkBranch, false)`.
}
```

Merging any number of commits into a target branch (via the `TreeBranch.merge` method) generates a revertible for each
commit on the target branch. See [#22644](https://github.com/microsoft/FluidFramework/pull/22644) for more information
about revertible support in the branching APIs.

#### Unhydrated SharedTree nodes now emit change events when edited ([#22661](https://github.com/microsoft/FluidFramework/pull/22661)) [d1eade6547](https://github.com/microsoft/FluidFramework/commit/d1eade65477a4e7fb1f8062cb83dfa03a8b1d800)

Newly-created SharedTree nodes which have not yet been inserted into the tree will now emit `nodeChanged` and `treeChanged` events when they are mutated via editing operations.

```ts
const node = new Foo({ foo: 3 });
Tree.on(node, "nodeChanged", () => {
  console.log("This will fire even before node is inserted!");
});

node.foo = 4; // log: "This will fire even before node is inserted!";
```

#### SharedTree's `RestrictiveReadonlyRecord` is deprecated ([#22479](https://github.com/microsoft/FluidFramework/pull/22479)) [8be73d374d](https://github.com/microsoft/FluidFramework/commit/8be73d374de04ff6226c531ba8b562561572640f)

`RestrictiveReadonlyRecord` was an attempt to implement a version of TypeScript's built-in `Record<TKey, TValue>` type that would prohibit (instead of leaving unrestricted like Record does) values under keys that do not extend `TKey`.

The implementation of `RestrictiveReadonlyRecord` failed to accomplish this except for the edge cases where `TKey` was exactly `string` or exactly `symbol`.
Fixing this bug appears to be impossible within the current limitation of TypeScript, however this library does not require any case other than `TKey` being exactly `string`.

To reduce the risk of users of the tree library using the problematic `RestrictiveReadonlyRecord` type, it has been deprecated and replaced with a more specific type that avoids the bug, `RestrictiveStringRecord<TValue>`.

To highlight that this new type is not intended for direct use by users of tree, and instead is just used as part of the typing of its public API, `RestrictiveStringRecord` has been tagged with `@system`.
See [API Support Levels](https://fluidframework.com/docs/build/releases-and-apitags/#api-support-levels) for more details.

#### Fix `.create` on structurally named MapNode and ArrayNode schema ([#22522](https://github.com/microsoft/FluidFramework/pull/22522)) [b3f91ae91c](https://github.com/microsoft/FluidFramework/commit/b3f91ae91cb750a6a7696ab5ea17c00895bb6d92)

Constructing a structurally named MapNode or ArrayNode schema (using the overload of `SchemaFactory.map` or `SchemaFactory.array` which does not take an explicit name), returned a `TreeNodeSchema` instead of a `TreeNodeSchemaNonClass`, which resulted in the `create` static method not being exposed.
This has been fixed, and can now be used as follows:

```typescript
const MyMap = schemaFactory.map(schemaFactory.number);
type MyMap = NodeFromSchema<typeof MyMap>;
const _fromMap: MyMap = MyMap.create(new MyMap());
const _fromIterable: MyMap = MyMap.create([]);
const _fromObject: MyMap = MyMap.create({});
```

This change causes some types to reference `TreeNodeSchemaNonClass` which did not reference it before.
While `TreeNodeSchemaNonClass` is `@system` (See [Fluid Releases and API Support Levels
](https://fluidframework.com/docs/build/releases-and-apitags/) for details) and thus not intended to be referred to by users of Fluid,
this change caused the TypeScript compiler to generate references to it in more cases when compiling `d.ts` files.
Since the TypeScript compiler is unable to generate references to `TreeNodeSchemaNonClass` with how it was nested in `internalTypes.js`,
this change could break the build of packages exporting types referencing structurally named map and array schema.
This has been mitigated by moving `TreeNodeSchemaNonClass` out of `internalTypes.js`:
any code importing `TreeNodeSchemaNonClass` (and thus disregarding the `@system` restriction) can be fixed by importing it from the top level instead of the `internalTypes.js`

#### Non-leaf field access has been optimized ([#22717](https://github.com/microsoft/FluidFramework/pull/22717)) [6a2b68103c](https://github.com/microsoft/FluidFramework/commit/6a2b68103cc3ad56a9ac0dfcaaa8546978ec29ac)

When reading non-leaf children which have been read previously, they are retrieved from cache faster.
Several operations on subtrees under arrays have been optimized, including reading of non-leaf nodes for the first time.
Overall this showed a roughly 5% speed up in a read heavy test application (the BubbleBench example) but gains are expected to vary a lot based on use-case.

#### ✨ New! Alpha APIs for producing SharedTree schema from enums ([#20035](https://github.com/microsoft/FluidFramework/pull/20035)) [5f9bbe011a](https://github.com/microsoft/FluidFramework/commit/5f9bbe011a18ccac08a70340f6d20e60ce30c4a4)

`adaptEnum` and `enumFromStrings` have been added to `@fluidframework/tree/alpha` and `fluid-framework/alpha`.
These unstable alpha APIs are relatively simple helpers on-top of public APIs (source: [schemaCreationUtilities.ts](https://github.com/microsoft/FluidFramework/blob/main/packages/dds/tree/src/simple-tree/schemaCreationUtilities.ts)):
thus if these change or stable alternatives are needed, an application can replicate this functionality using these implementations as an example.

## 2.3.0

### Minor Changes

#### Add /alpha import path to @fluidframework/tree and fluid-framework packages ([#22483](https://github.com/microsoft/FluidFramework/pull/22483)) [12242cfdb5a](https://github.com/microsoft/FluidFramework/commit/12242cfdb5aa4c342cc62f11cbf1c072840bec44)

`@fluidframework/tree` and `fluid-framework` now have a `/alpha` import path where their `@alpha` APIs are exported.

#### Refactor code for emitting events to make it easier to copy into other projects ([#22275](https://github.com/microsoft/FluidFramework/pull/22275)) [49849bb5f6b](https://github.com/microsoft/FluidFramework/commit/49849bb5f6bf92765bc63e19cdaf4f7d0498bebc)

Factored event emitting utilities into their own file, `events/emitter.ts`.
Applications wishing to use SharedTree's eventing library for custom events can copy this file (and its referenced utility function) as a starting point for defining and emitting their own custom events.
See `createEmitter`'s documentation for example usage.

Currently there are no published or officially supported versions of these utilities, but they are relatively simple, and can be copied and customized as needed.

#### Implicitly constructed object nodes now only consider own properties during validation ([#22453](https://github.com/microsoft/FluidFramework/pull/22453)) [27faa56f5ae](https://github.com/microsoft/FluidFramework/commit/27faa56f5ae334e0b65fdd84c75764645e64f063)

When determining if some given data is compatible with a particular ObjectNode schema, both inherited and own properties were considered.
However, when constructing the node from this data, only own properties were used.
This allowed input which provided required values in inherited fields to pass validation.
When the node was constructed, it would lack these fields, and end up out of schema.
This has been fixed: both validation and node construction now only consider own properties.

This may cause some cases which previously exhibited data corruption to now throw a usage error reporting the data is incompatible.
Such cases may need to copy data from the objects with inherited properties into new objects with own properties before constructing nodes from them.

#### A `@beta` version of `nodeChanged` which includes the list of properties has been added ([#22229](https://github.com/microsoft/FluidFramework/pull/22229)) [aae34dd9fe1](https://github.com/microsoft/FluidFramework/commit/aae34dd9fe1aa6c153c26035f1486f4d8944c810)

```typescript
const factory = new SchemaFactory("example");
class Point2d extends factory.object("Point2d", {
  x: factory.number,
  y: factory.number,
}) {}

const point = new Point2d({ x: 0, y: 0 });

TreeBeta.on(point, "nodeChanged", (data) => {
  const changed: ReadonlySet<"x" | "y"> = data.changedProperties;
  if (changed.has("x")) {
    // ...
  }
});
```

The payload of the `nodeChanged` event emitted by SharedTree's `TreeBeta` includes a `changedProperties` property that indicates
which properties of the node changed.

For object nodes, the list of properties uses the property identifiers defined in the schema, and not the persisted
identifiers (or "stored keys") that can be provided through `FieldProps` when defining a schema.
See the documentation for `FieldProps` for more details about the distinction between "property keys" and "stored keys".

For map nodes, every key that was added, removed, or updated by a change to the tree is included in the list of properties.

For array nodes, the set of properties will always be undefined: there is currently no API to get details about changes to an array.

Object nodes revieve strongly types sets of changed keys, allowing compile time detection of incorrect keys:

```typescript
TreeBeta.on(point, "nodeChanged", (data) => {
  // @ts-expect-error Strong typing for changed properties of object nodes detects incorrect keys:
  if (data.changedProperties.has("z")) {
    // ...
  }
});
```

The existing stable "nodeChanged" event's callback now is given a parameter called `unstable` of type `unknown` which is used to indicate that additional data can be provided there.
This could break existing code using "nodeChanged" in a particularly fragile way.

```typescript
function f(optional?: number) {
  // ...
}
Tree.on(point, "nodeChanged", f); // Bad
```

Code like this which is implicitly discarding an optional argument from the function used as the listener will be broken.
It can be fixed by using an inline lambda expression:

```typescript
function f(optional?: number) {
  // ...
}
Tree.on(point, "nodeChanged", () => f()); // Safe
```

#### Make SharedTree usable with legacy APIs ([#22320](https://github.com/microsoft/FluidFramework/pull/22320)) [bbdf869b8a1](https://github.com/microsoft/FluidFramework/commit/bbdf869b8a1aae266bc8cb6f6016dcd8c22f0f88)

SharedTree was not previously exported in a way that made it usable with @fluidframework/aqueduct or other lower-level legacy APIs. This fixes that issue by making it consistent with other DDSes: such usages can `import { SharedTree } from "@fluidframework/tree/legacy";`.

## 2.2.0

### Minor Changes

#### Compile-time type narrowing based on a TreeNode's NodeKind ([#22222](https://github.com/microsoft/FluidFramework/pull/22222)) [4d3bc876ae](https://github.com/microsoft/FluidFramework/commit/4d3bc876ae32fa3f2568299e29246f6970e48ee0)

`TreeNode`'s schema-aware APIs implement `WithType`, which now has a `NodeKind` parameter that can be used to narrow `TreeNode`s based on `NodeKind`.

Example:

```typescript
function getKeys(node: TreeNode & WithType<string, NodeKind.Array>): number[];
function getKeys(
  node: TreeNode & WithType<string, NodeKind.Map | NodeKind.Object>,
): string[];
function getKeys(node: TreeNode): string[] | number[];
function getKeys(node: TreeNode): string[] | number[] {
  const schema = Tree.schema(node);
  switch (schema.kind) {
    case NodeKind.Array: {
      const arrayNode = node as TreeArrayNode;
      const keys: number[] = [];
      for (let index = 0; index < arrayNode.length; index++) {
        keys.push(index);
      }
      return keys;
    }
    case NodeKind.Map:
      return [...(node as TreeMapNode).keys()];
    case NodeKind.Object:
      return Object.keys(node);
    default:
      throw new Error("Unsupported Kind");
  }
}
```

#### ✨ New! `Record`-typed objects can now be used to construct MapNodes ([#22042](https://github.com/microsoft/FluidFramework/pull/22042)) [25deff344b](https://github.com/microsoft/FluidFramework/commit/25deff344b447380486c1efb64ed69177c32ddc5)

You can now construct MapNodes from `Record` typed objects, similar to how maps are expressed in JSON.

Before this change, an `Iterable<string, Child>` was required, but now an object like `{key1: Child1, key2: Child2}` is allowed.

Full example using this new API:

```typescript
class Schema extends schemaFactory.map("ExampleMap", schemaFactory.number) {}
const fromRecord = new Schema({ x: 5 });
```

This new feature makes it possible for schemas to construct a tree entirely from JSON-compatible objects using their constructors,
as long as they do not require unhydrated nodes to differentiate ambiguous unions,
or IFluidHandles (which themselves are not JSON compatible).

Due to limitations of TypeScript and recursive types,
recursive maps do not advertise support for this feature in their typing,
but it works at runtime.

#### New SharedTree configuration option: `ITreeConfigurationOptions.preventAmbiguity` ([#22048](https://github.com/microsoft/FluidFramework/pull/22048)) [966906a034](https://github.com/microsoft/FluidFramework/commit/966906a03490daa5a914030b37342abb8267c12d)

The new `ITreeConfigurationOptions.preventAmbiguity` flag can be set to true to enable checking of some additional rules when constructing the `TreeViewConfiguration`.

This example shows an ambiguous schema:

```typescript
const schemaFactory = new SchemaFactory("com.example");
class Feet extends schemaFactory.object("Feet", {
  length: schemaFactory.number,
}) {}
class Meters extends schemaFactory.object("Meters", {
  length: schemaFactory.number,
}) {}
const config = new TreeViewConfiguration({
  // This combination of schema can lead to ambiguous cases, and will error since preventAmbiguity is true.
  schema: [Feet, Meters],
  preventAmbiguity: true,
});
const view = tree.viewWith(config);
// This is invalid since it is ambiguous which type of node is being constructed.
// The error thrown above when constructing the TreeViewConfiguration is because of this ambiguous case:
view.initialize({ length: 5 });
```

See the documentation on `ITreeConfigurationOptions.preventAmbiguity` for a more complete example and more details.

#### `Tree.schema` now returns `TreeNodeSchema` ([#22185](https://github.com/microsoft/FluidFramework/pull/22185)) [bfe8310a94](https://github.com/microsoft/FluidFramework/commit/bfe8310a9406a8658c2fac8827c7114844c32234)

The typing of `Tree.schema` has changed from:

```typescript
schema<T extends TreeNode | TreeLeafValue>(node: T): TreeNodeSchema<string, NodeKind, unknown, T>;
```

to:

```typescript
schema(node: TreeNode | TreeLeafValue): TreeNodeSchema;
```

The runtime behavior is unaffected: any code which worked and still compiles is fine and does not need changes.

`Tree.schema` was changed to mitigate two different issues:

1. It tried to give a more specific type based on the type of the passed in value.
   When the type of the input is not known precisely (for example it is a union of node types like `Foo | Bar`, or `TreeNode` or even `TreeNode | TreeLeafValue`), this was fine since schema are covariant over their node type.
   However when the input was more specific that the schema type, for example the type is simply `0`, this would result in unsound typing, since the create function could actually return values that did not conform with that schema (for example `schema.create(1)` for the number schema typed with `0` would return `1` with type `0`).
2. The node type was provided to the incorrect type parameter of TreeNodeSchema.
   The `TNode` parameter is the third one, not the fourth.
   The fourth is `TBuild` which sets the input accepted to its create function or constructor.
   Thus this code accidentally left `TNode` unset (which is good due to the above issue), but invalidly set `TBuild`.
   `TBuild` is contravariant, so it has the opposite issue that setting `TNode` would have: if your input is simply typed as something general like `TreeNode`, then the returned schema would claim to be able to construct an instance given any `TreeNode`.
   This is incorrect, and this typing has been removed.

Fortunately it should be rare for code to be impacted by this issue.
Any code which manually specified a generic type parameter to `Tree.schema()` will break, as well as code which assigned its result to an overly specifically typed variable.
Code which used `typeof` on the returned schema could also break, though there are few use-cases for this so such code is not expected to exist.
Currently it's very difficult to invoke the create function or constructor associated with a `TreeNodeSchema` as doing so already requires narrowing to `TreeNodeSchemaClass` or `TreeNodeSchemaNonClass`.
It is possible some such code exists which will need to have an explicit cast added because it happened to work with the more specific (but incorrect) constructor input type.

#### Recursive SharedTree schemas using MapNodes no longer produce invalid d.ts files ([#22106](https://github.com/microsoft/FluidFramework/pull/22106)) [554fc5a94e](https://github.com/microsoft/FluidFramework/commit/554fc5a94e57e2d109ea9008b7c64517c58a6b73)

Consider a recursive SharedTree schema like the following, which follows all our recommended best practices:

```typescript
export class RecursiveMap extends schema.mapRecursive("RM", [
  () => RecursiveMap,
]) {}
{
  type _check = ValidateRecursiveSchema<typeof RecursiveMap>;
}
```

This schema would work when used from within its compilation unit, but would generate d.ts that fails to compile when exporting it:

```typescript
declare const RecursiveMap_base: import("@fluidframework/tree").TreeNodeSchemaClass<
  "com.example.RM",
  import("@fluidframework/tree").NodeKind.Map,
  import("@fluidframework/tree").TreeMapNodeUnsafe<
    readonly [() => typeof RecursiveMap]
  > &
    import("@fluidframework/tree").WithType<"com.example.RM">,
  {
    [Symbol.iterator](): Iterator<[string, RecursiveMap], any, undefined>;
  },
  false,
  readonly [() => typeof RecursiveMap]
>;
export declare class RecursiveMap extends RecursiveMap_base {}
```

This results in the compile error in TypeScript 5.4.5:

> error TS2310: Type 'RecursiveMap' recursively references itself as a base type.

With this change, that error is fixed by modifying the `TreeMapNodeUnsafe` type it references to inline the definition of `ReadonlyMap` instead of using the one from the TypeScript standard library.

#### ✨ New! When unambiguous, ArrayNodes can now be constructed from Maps and MapNodes from arrays ([#22036](https://github.com/microsoft/FluidFramework/pull/22036)) [25e74f9f3b](https://github.com/microsoft/FluidFramework/commit/25e74f9f3bed6e6ff041c088813c4cc1ea276b9c)

Since the types for ArrayNodes and MapNodes indicate they can be constructed from iterables,
it should work, even if those iterables are themselves arrays or maps.
To avoid this being a breaking change, a priority system was introduced.
ArrayNodes will only be implicitly constructable from JavaScript Map objects in contexts where no MapNodes are allowed.
Similarly MapNodes will only be implicitly constructable from JavaScript Array objects in contexts where no ArrayNodes are allowed.

In practice, the main case in which this is likely to matter is when implicitly constructing a map node. If you provide an array of key value pairs, this now works instead of erroring, as long as no ArrayNode is valid at that location in the tree.

```typescript
class MyMapNode extends schemaFactory.map("x", schemaFactory.number) {}
class Root extends schemaFactory.object("root", { data: MyMapNode }) {}
// This now works (before it compiled, but error at runtime):
const fromArray = new Root({ data: [["x", 5]] });
```

Prior versions used to have to do:

```typescript
new Root({ data: new MyMapNode([["x", 5]]) });
```

or:

```typescript
new Root({ data: new Map([["x", 5]]) });
```

Both of these options still work: strictly more cases are allowed with this change.

#### Implicit TreeNode construction improvements ([#21995](https://github.com/microsoft/FluidFramework/pull/21995)) [977f96c1a0](https://github.com/microsoft/FluidFramework/commit/977f96c1a0dd1d5eb0dbcd087d07cb7510d533ea)

ArrayNodes and MapNodes could always be explicitly constructed (using `new`) from iterables.
The types also allowed using of iterables to implicitly construct array nodes and map nodes,
but this did not work at runtime.
This has been fixed for all cases except implicitly constructing an ArrayNode form an `Iterable` that is actually a `Map`,
and implicitly constructing a MapNode from an `Iterable` that is actually an `Array`.
These cases may be fixed in the future, but require additional work to ensure unions of array nodes and map nodes work correctly.

Additionally MapNodes can now be constructed from `Iterator<readonly [string, content]>` where previously the inner arrays had to be mutable.

#### Support generation of JSON Schema from Shared Tree view schema (alpha) ([#21984](https://github.com/microsoft/FluidFramework/pull/21984)) [9097bf8a44](https://github.com/microsoft/FluidFramework/commit/9097bf8a44310d0dcf1a4d2efc3a6f75997c58b3)

> [!WARNING]
> This API is [alpha quality](https://fluidframework.com/docs/build/releases-and-apitags/#api-support-levels) and may change at any time.

Adds alpha-quality support for canonical [JSON Schema](https://json-schema.org/docs) representation of Shared Tree schema and adds a `getJsonSchema` function for getting that representation for a given `TreeNodeSchema`.
This JSON Schema representation can be used to describe schema requirements to external systems, and can be used with validation tools like [ajv](https://ajv.js.org/) to validate data before inserting it into a `SharedTree`.

##### Example

Given a `SharedTree` schema like the following:

```typescript
class MyObject extends schemaFactory.object("MyObject", {
	foo: schemaFactory.number,
	bar: schemaFactory.optional(schemaFactory.string),
});
```

JSON Schema like the following would be produced:

```json
{
  "$defs": {
    "com.fluidframework.leaf.string": {
      "type": "string"
    },
    "com.fluidframework.leaf.number": {
      "type": "number"
    },
    "com.myapp.MyObject": {
      "type": "object",
      "properties": {
        "foo": { "$ref": "com.fluidframework.leaf.number" },
        "bar": { "$ref": "com.fluidframework.leaf.string" }
      },
      "required": ["foo"]
    }
  },
  "anyOf": [{ "$ref": "#/$defs/com.myapp.MyObject" }]
}
```

#### Enforce use of TreeViewConfiguration's constructor ([#22055](https://github.com/microsoft/FluidFramework/pull/22055)) [e8955579f6](https://github.com/microsoft/FluidFramework/commit/e8955579f6d52a6c7e300642088c60d6ed12d7db)

`TreeViewConfiguration` is `@sealed`, meaning creating custom implementations of it such as assigning object literals to a `TreeViewConfiguration` or sub-classing it are not supported.
This reserved the ability for the Fluid Framework to add members to this class over time, informing users that they must use it in such a way where such changes are non-breaking.
However, there was no compiler-based enforcement of this expectation.
It was only indicated via documentation and an implicit assumption that when an API takes in a typed defined as a class, that an instance of that class must be used rather than an arbitrary object of a similar shape.

With this change, the TypeScript compiler will now inform users when they invalidly provide an object literal as a `TreeViewConfiguration`.

More specifically this causes code like this to produce a compile error:

```typescript
// Don't do this!
const view = tree.viewWith({
  schema: TestNode,
  enableSchemaValidation: false,
});
```

The above was never intended to work, and is not a supported use of the `viewWith` since it requires a `TreeViewConfiguration` which is sealed.
Any code using the above pattern will break in Fluid Framework 2.2 and above. Such code will need to be updated to the pattern shown below.
Any code broken by this change is technically unsupported and only worked due to a gap in the type checking. This is not considered a breaking change.
The correct way to get a `TreeViewConfiguration` is by using its constructor:

```typescript
// This pattern correctly initializes default values and validates input.
const view = tree.viewWith(new TreeViewConfiguration({ schema: TestNode }));
```

Skipping the constructor causes the following problems:

1. `TreeViewConfiguration` does validation in its constructor, so skipping it also skips the validation which leads to much less friendly error messages for invalid schema.
2. Skipping the constructor also discards any default values for options like `enableSchemaValidation`.
   This means that code written in that style would break if more options were added. Since such changes are planned,
   it is not practical to support this pattern.

#### Add a function `isRepoSuperset` to determine if changes to a document schema are backward-compatible ([#22045](https://github.com/microsoft/FluidFramework/pull/22045)) [f6fdc95bb3](https://github.com/microsoft/FluidFramework/commit/f6fdc95bb36a892710bc315aae85fd2c75aec975)

Note: These changes are not customer-facing and make progress toward future plans in Tree's schema evolution space.

#### Add `@alpha` API `FixRecursiveArraySchema` as a workaround around an issue with recursive ArrayNode schema ([#22122](https://github.com/microsoft/FluidFramework/pull/22122)) [9ceacf9b54](https://github.com/microsoft/FluidFramework/commit/9ceacf9b5468ac8280a1dc48ada9d8b46b499f14)

Importing a recursive ArrayNode schema via a d.ts file can produce an error like
`error TS2310: Type 'RecursiveArray' recursively references itself as a base type.`
if using a tsconfig with `"skipLibCheck": false`.

This error occurs due to the TypeScript compiler splitting the class definition into two separate declarations in the d.ts file (one for the base, and one for the actual class).
For unknown reasons, splitting the class declaration in this way breaks the recursive type handling, leading to the mentioned error.

Since recursive type handling in TypeScript is order dependent, putting just the right kind of usages of the type before the declarations can cause it to not hit this error.
For the case of ArrayNodes, this can be done via usage that looks like this:

```typescript
/**
 * Workaround to avoid
 * `error TS2310: Type 'RecursiveArray' recursively references itself as a base type.` in the d.ts file.
 */
export declare const _RecursiveArrayWorkaround: FixRecursiveArraySchema<
  typeof RecursiveArray
>;
export class RecursiveArray extends schema.arrayRecursive("RA", [
  () => RecursiveArray,
]) {}
{
  type _check = ValidateRecursiveSchema<typeof RecursiveArray>;
}
```

#### Fix document-corrupting bug when rebasing over move compositions ([#21993](https://github.com/microsoft/FluidFramework/pull/21993)) [f3af9d1cd3](https://github.com/microsoft/FluidFramework/commit/f3af9d1cd3f7ee1ea3660ae934ddca8473fbdb9b)

Before this fix, if multiple users concurrently performed moves (possibly by reverting prior moves), there was a chance that the document would become corrupted.

## 2.1.0

### Minor Changes

#### Detect arrayNode iterator invalidation ([#21760](https://github.com/microsoft/FluidFramework/pull/21760)) [6fd320c385](https://github.com/microsoft/FluidFramework/commit/6fd320c38561e272a1acaf4248f47fc386c650e4)

When `arrayNode`s are edited concurrently during iteration, an error will be thrown.

#### tree: Improved performance for accessing identifiers in shortId API ([#21944](https://github.com/microsoft/FluidFramework/pull/21944)) [6b4cf26d9c](https://github.com/microsoft/FluidFramework/commit/6b4cf26d9cc14c1a36cf07fd7408f1d1227e373a)

Users should see improved performance when calling the `Tree.shortId` API. Identifier field keys are now cached in the schema for faster access.

#### ✨ New! Debug visualizers for TreeNodes in NodeJS and browsers ([#21895](https://github.com/microsoft/FluidFramework/pull/21895)) [0d197fefec](https://github.com/microsoft/FluidFramework/commit/0d197fefec852df2911151217ac1b71cde528a70)

TreeNodes now have custom debug visualizers to improve the debug experience in NodeJS and in browsers. Note that custom formatters must be enabled in the browser developer tools for that visualizer to be used.

#### Using "delete" on tree fields now throws an error instead of not working correctly ([#21609](https://github.com/microsoft/FluidFramework/pull/21609)) [416849b1fd](https://github.com/microsoft/FluidFramework/commit/416849b1fda029870ee1c1742100de4f8dde45b7)

TypeScript allows `delete` on object node optional fields if the `exactOptionalPropertyTypes` tsconfig setting is not
enabled. This does not work correctly at runtime and now produces an informative error.

#### SharedTree content that is removed is now deleted ([#21372](https://github.com/microsoft/FluidFramework/pull/21372)) [a6e412159a](https://github.com/microsoft/FluidFramework/commit/a6e412159a4df6aceb84aac35288b108a5351905)

SharedTree now supports garbage collection so that removed content is not retained forever.
This is an internal change and users of SharedTree won't need to adapt any existing code.

This change could cause errors with cross-version collaboration where an older client does not send data that a newer
version may need. In this case, a "refresher data not found" error will be thrown.

#### Improved error reporting ([#21940](https://github.com/microsoft/FluidFramework/pull/21940)) [3b8a366dd1](https://github.com/microsoft/FluidFramework/commit/3b8a366dd15660f9c916832040faf772534c0755)

Several cases of invalid usage patterns for tree APIs have gained improved error reporting, as well as improved documentation on the APIs detailing what usage is supported.
These improvements include:

- Unsupported usages of schema classes: using more than one schema class derived from a single SchemaFactory generated base class. This used to hit internal asserts, but now has a descriptive user-facing UsageError. Most of this work was done in [9fb3dcf](https://github.com/microsoft/FluidFramework/commit/9fb3dcf491a7f0d66f4abbdc64ab97ccabef4707).
- Improved detection of when prior exception may have left SharedTree in an invalid state.
  These cases now report a UsageError including a reference to the prior exception. This was mainly done in [9fb3dcf](https://github.com/microsoft/FluidFramework/commit/9fb3dcf491a7f0d66f4abbdc64ab97ccabef4707) and [b77d530](https://github.com/microsoft/FluidFramework/commit/b77d530b9252201c40a90d1a2a6315f76f1a4a4b).

## 2.0.0-rc.5.0.0

### Minor Changes

#### fluid-framework: Type Erase ISharedObjectKind ([#21081](https://github.com/microsoft/FluidFramework/pull/21081)) [78f228e370](https://github.com/microsoft/FluidFramework/commit/78f228e37055bd4d9a8f02b3a1eefebf4da9c59c)

A new type, `SharedObjectKind` is added as a type erased version of `ISharedObjectKind` and `DataObjectClass`.

This type fills the role of both `ISharedObjectKind` and `DataObjectClass` in the `@public` "declarative API" exposed in the `fluid-framework` package.

This allows several types referenced by `ISharedObjectKind` to be made `@alpha` as they should only need to be used by legacy code and users of the unstable/alpha/legacy "encapsulated API".

Access to these now less public types should not be required for users of the `@public` "declarative API" exposed in the `fluid-framework` package, but can still be accessed for those who need them under the `/legacy` import paths.
The full list of such types is:

- `SharedTree` as exported from `@fluidframwork/tree`: It is still exported as `@public` from `fluid-framework` as `SharedObjectKind`.
- `ISharedObjectKind`: See new `SharedObjectKind` type for use in `@public` APIs.
  `ISharedObject`
- `IChannel`
- `IChannelAttributes`
- `IChannelFactory`
- `IExperimentalIncrementalSummaryContext`
- `IGarbageCollectionData`
- `ISummaryStats`
- `ISummaryTreeWithStats`
- `ITelemetryContext`
- `IDeltaManagerErased`
- `IFluidDataStoreRuntimeEvents`
- `IFluidHandleContext`
- `IProvideFluidHandleContext`

Removed APIs:

- `DataObjectClass`: Usages replaced with `SharedObjectKind`.
- `LoadableObjectClass`: Replaced with `SharedObjectKind`.
- `LoadableObjectClassRecord`: Replaced with `Record<string, SharedObjectKind>`.
-

#### tree: Added support for optional schema validation on newly inserted content in SharedTree ([#21011](https://github.com/microsoft/FluidFramework/pull/21011)) [b14e9fa607](https://github.com/microsoft/FluidFramework/commit/b14e9fa607a8281f86d0cfac631e33ef12033e21)

When defining how to view a SharedTree, an application can now specify that new content inserted into the tree should
be subject to schema validation at the time it is inserted, so if it's not valid according to the stored schema in the
tree an error is thrown immediately.

This can be accomplished by passing an `ITreeConfigurationOptions` argument with `enableSchemaValidation` set to `true`
when creating a `TreeConfiguration` to use with the SharedTree.

Since this feature requires additional compute when inserting new content into the tree, it is not enabled by default.

#### Update to TypeScript 5.4 ([#21214](https://github.com/microsoft/FluidFramework/pull/21214)) [0e6256c722](https://github.com/microsoft/FluidFramework/commit/0e6256c722d8bf024f4325bf02547daeeb18bfa6)

Update package implementations to use TypeScript 5.4.5.

#### tree: A new tree status has been added for SharedTree nodes. ([#21270](https://github.com/microsoft/FluidFramework/pull/21270)) [8760e321b0](https://github.com/microsoft/FluidFramework/commit/8760e321b02177babfb187ae293a17a65723f249)

`TreeStatus.Created` indicates that a SharedTree node has been constructed but not yet inserted into the tree.
Constraints passed to the `runTransaction` API are now marked as `readonly`.

#### tree: Adjusted Listenable multi-event subscription policy. ([#21244](https://github.com/microsoft/FluidFramework/pull/21244)) [a0c1d2c5b1](https://github.com/microsoft/FluidFramework/commit/a0c1d2c5b1e20f3dc469377c093649fc5eb8c3dd)

`Listenable.on()` no longer supports the same listener function object being registered twice for the same event.
The deregister function returned by `Listenable.on()` may now be called multiple times with no effect.

#### Update to ES 2022 ([#21292](https://github.com/microsoft/FluidFramework/pull/21292)) [68921502f7](https://github.com/microsoft/FluidFramework/commit/68921502f79b1833c4cd6d0fe339bfb126a712c7)

Update tsconfig to target ES 2022.

#### tree: Event types have been renamed ([#21233](https://github.com/microsoft/FluidFramework/pull/21233)) [4d56fd1f99](https://github.com/microsoft/FluidFramework/commit/4d56fd1f99a25f34c69d1aed2b60fbe156fc068f)

- `ISubscribable` is renamed to `Listenable`.
- `IsEvent` type helper is renamed to `IsListener`.
- `Events` is renamed to `Listeners`.

#### tree: Move several types into InternalTypes ([#21482](https://github.com/microsoft/FluidFramework/pull/21482)) [64d49dd362](https://github.com/microsoft/FluidFramework/commit/64d49dd3629cefe6260a1d6223e58b10c2ac0cb6)

The stable public API surface for Tree has been reduced.
Several types have been moved into InternalTypes, indicating that they are not fully stable nor intended to be referenced by users of Tree.

- NodeBuilderData
- FieldHasDefault
- TreeNodeSchemaNonClass
- TreeArrayNodeBase
- ScopedSchemaName
- DefaultProvider
- typeNameSymbol
- InsertableObjectFromSchemaRecord
- ObjectFromSchemaRecord
- FieldHasDefaultUnsafe
- ObjectFromSchemaRecordUnsafe
- TreeObjectNodeUnsafe
- TreeFieldFromImplicitFieldUnsafe
- TreeNodeFromImplicitAllowedTypesUnsafe
- InsertableTreeNodeFromImplicitAllowedTypesUnsafe
- TreeArrayNodeUnsafe
- TreeMapNodeUnsafe
- InsertableObjectFromSchemaRecordUnsafe
- InsertableTreeFieldFromImplicitFieldUnsafe
- InsertableTypedNodeUnsafe
- NodeBuilderDataUnsafe
- NodeFromSchemaUnsafe
- FlexList
- TreeApi

Additionally a few more types which could not be moved due to technically limitations have been documented that they should be treated similarly.

- TreeNodeApi
- TreeNodeSchemaCore
- All \*Unsafe type (use for construction of recursive schema).
- WithType
- AllowedTypes
- FieldSchemaUnsafe

Also to reduce confusion `type` was renamed to `typeNameSymbol`, and is now only type exported. `Tree.is` should be used to get type information from `TreeNodes` instead.

#### tree: object node fields with statically known default values are now optional ([#21193](https://github.com/microsoft/FluidFramework/pull/21193)) [21eac41660](https://github.com/microsoft/FluidFramework/commit/21eac41660944208bad42b156d7df05fe6dc6b97)

Makes object node fields with statically known default values (i.e., `optional` and `identifier` fields) optional when creating trees, where they were previously required.

Example:

```typescript
class Foo extends schemaFactory.object("Foo", {
  name: schemaFactory.string,
  id: schemaFactory.identifier,
  nickname: schemaFactory.optional(schemaFactory.string),
}) {}

// Before
const foo = new Foo({
  name: "Bar",
  id: undefined, // Had to explicitly specify `undefined` to opt into default behavior
  nickname: undefined, // Had to explicitly specify `undefined` for optional field
});

// After
const foo = new Foo({
  name: "Bar",
  // Can omit `id` and `nickname` fields, as both have statically known defaults!
});
```

#### tree: Breaking change: Removed the `"afterBatch"` event from `Treeview` ([#21406](https://github.com/microsoft/FluidFramework/pull/21406)) [69aceb88e5](https://github.com/microsoft/FluidFramework/commit/69aceb88e525d7fb5c93aaa8328ce26a56e2d9cb)

This event is no longer necessary.
In the past, it provided a means for waiting for a batch of changes to finish applying to the tree before taking some action.
However, the tree change events exposed via `Tree.on` wait for a batch to complete before firing, so the `"afterBatch"` event provides no additional guarantees.
Listeners of this event who wish to respond to changes to the tree view can use `"rootChanged"` instead.

#### tree: Fix AfterBatch event ([#21162](https://github.com/microsoft/FluidFramework/pull/21162)) [cecd740a6c](https://github.com/microsoft/FluidFramework/commit/cecd740a6cadc6d3cdafdba7e22312b3d756c780)

`TreeViewEvents.afterBatch` is now triggered when appropriate instead of never firing.

#### tree: Breaking change: `TreeStatus.Created` is now `TreeStatus.New` ([#21278](https://github.com/microsoft/FluidFramework/pull/21278)) [5a26346a14](https://github.com/microsoft/FluidFramework/commit/5a26346a145ed54d08cd5a9b4f1c9b177711bd7c)

`TreeStatus.Created` has been renamed to `TreeStatus.New`.

#### tree: Implement compatibility-based schema evolution API ([#20815](https://github.com/microsoft/FluidFramework/pull/20815)) [64e5763b70](https://github.com/microsoft/FluidFramework/commit/64e5763b70e269418fbb77f75dbd3c82b91b1aff)

This change adjusts some top-level APIs for using SharedTree to better accommodate applications that need to change their schema.
These changes enable forwards compatibility with future work to relax `SharedTree`'s restrictions around view schema and stored schema compatibility.
That future work will enable more flexible policies around how applications can update their documents' schemas over time.

Application authors are encouraged to develop a compatibility policy which they are comfortable with using the guidance in the
"Schema Evolvability" section of `@fluidframework/tree`'s readme.

To make the details of schema compatibilities that SharedTree supports more clear,
`TreeView.error` has been functionally replaced with the `compatibility` property.
Users desiring the previous strict behavior should use `view.compatibility.isEquivalent` at appropriate places in application logic.

##### `ITree.schematize` removal

`ITree.schematize` (and its argument `TreeConfiguration`) has been removed. Instead, call `ITree.viewWith` and provide it a `TreeViewConfiguration`.
Unlike `schematize`, `viewWith` does not implicitly initialize the document.
As such, it doesn't take an `initialTree` property.
Instead, applications should initialize their trees in document creation codepaths using the added `TreeView.initialize` API.

###### Old

As an example, something like the following code may have been used before for both the document create and document load codepaths:

```typescript
// -- fluid-framework API for statically defined objects in container schema --
const tree = container.initialObjects.myTree;
const view = tree.schematize(
  new TreeConfiguration(Point, () => new Point({ x: 0, y: 0 })),
);

// -- fluid-framework API for dynamically created objects --
const tree = await container.create(SharedTree);
const view = tree.schematize(
  new TreeConfiguration(Point, () => new Point({ x: 0, y: 0 })),
);
```

When using the encapsulated API, creating a tree looks a bit different but the call to `schematize` is the same:

```typescript
// -- encapsulated API --
const tree = SharedTree.create(runtime, "foo");
const view = tree.schematize(
  new TreeConfiguration(Point, () => new Point({ x: 0, y: 0 })),
);
```

###### New

After migrating this code away from `schematize` and onto `viewWith`, it would look like this on the create codepath:

```typescript
const treeConfig = new TreeViewConfiguration({ schema: Point });

// The following line reflects the first-party API (e.g. @fluidframework/aqueduct). If using the third-party API, obtaining
// a SharedTree is unaffected by this changeset.
const tree = SharedTree.create(runtime, "foo");
const view = tree.viewWith(treeConfig);
view.initialize(new Point({ x: 0, y: 0 }));
```

and this on the load codepath:

```typescript
// 'tree' would typically be obtained by retrieving it from a well-known location, e.g. within a `DataObject`'s
// root directory or in `IFluidContainer.initialObjects`
const view = tree.viewWith(treeConfig);
```

Besides only making the initial tree required to specify in places that actually perform document initialization, this is beneficial for mutation semantics: `tree.viewWith` never modifies the state of the underlying tree.
This means applications are free to attempt to view a document using multiple schemas (e.g. legacy versions of their document format) without worrying about altering the document state.

If existing code used schematize in a context where it wasn't known whether the document needed to be initialized, you can leverage `TreeView.compatibility` like so:

```typescript
const view = tree.viewWith(config);
if (view.compatibility.canInitialize) {
  view.initialize(initialTree);
}
```

##### Separate `schemaChanged` event on `TreeView`

The previous `rootChanged` event was called whenever the root was invalidated, which happens on changes to the document schema
as well as changes to the root field (i.e. usage of `TreeView.root`'s setter on a local client, or acking such a change made by
a remote client).

There was no distinct `schemaChanged` event, meaning that any time the root changed,
clients would have needed to check the `error` state on `TreeView` to see if the document's underlying schema had been changed.

Now, the latter case of the document's underlying schema changing has been split off into a `schemaChanged` event, which will
fire before `rootChanged`.
This should allow applications to run slightly less compatibility logic to routine changes to the root field.

#### core-interfaces, tree: Unify `IDisposable` interfaces ([#21184](https://github.com/microsoft/FluidFramework/pull/21184)) [cfcb827851](https://github.com/microsoft/FluidFramework/commit/cfcb827851ffc81486db6c718380150189fb95c5)

Public APIs in `@fluidframework/tree` now use `IDisposable` from `@fluidframework/core-interfaces` replacing `disposeSymbol` with "dispose".

`IDisposable` in `@fluidframework/core-interfaces` is now `@sealed` indicating that third parties should not implement it to reserve the ability for Fluid Framework to extend it to include `Symbol.dispose` as a future non-breaking change.

#### tree: Fix bug where reading tree during events could cause issues ([#21172](https://github.com/microsoft/FluidFramework/pull/21172)) [81a648a984](https://github.com/microsoft/FluidFramework/commit/81a648a9843f7940df318b63258d864d1fa91bc1)

Reading the tree inside of NodeChange and TreeChange events could corrupt internal memory structures leading to invalid data in subsequence reads as well as internal errors being thrown. This bug has been fixed.

## 2.0.0-rc.4.0.0

### Minor Changes

#### Deprecated members of IFluidHandle are split off into new IFluidHandleInternal interface [96872186d0](https://github.com/microsoft/FluidFramework/commit/96872186d0d0f245c1fece7d19b3743e501679b6)

Split IFluidHandle into two interfaces, `IFluidHandle` and `IFluidHandleInternal`.
Code depending on the previously deprecated members of IFluidHandle can access them by using `toFluidHandleInternal` from `@fluidframework/runtime-utils/legacy`.

External implementation of the `IFluidHandle` interface are not supported: this change makes the typing better convey this using the `ErasedType` pattern.
Any existing and previously working, and now broken, external implementations of `IFluidHandle` should still work at runtime, but will need some unsafe type casts to compile.
Such handle implementation may break in the future and thus should be replaced with use of handles produced by the Fluid Framework client packages.

#### Minor API fixes for "@fluidframework/tree" package. [96872186d0](https://github.com/microsoft/FluidFramework/commit/96872186d0d0f245c1fece7d19b3743e501679b6)

Changes constructor for `FieldSchema` from public to private. Users should call `makeFieldSchema` to create instance of `FieldSchema`.

## 2.0.0-rc.3.0.0

### Major Changes

#### Packages now use package.json "exports" and require modern module resolution [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Fluid Framework packages have been updated to use the [package.json "exports"
field](https://nodejs.org/docs/latest-v18.x/api/packages.html#exports) to define explicit entry points for both
TypeScript types and implementation code.

This means that using Fluid Framework packages require the following TypeScript settings in tsconfig.json:

- `"moduleResolution": "Node16"` with `"module": "Node16"`
- `"moduleResolution": "Bundler"` with `"module": "ESNext"`

We recommend using Node16/Node16 unless absolutely necessary. That will produce transpiled JavaScript that is suitable
for use with modern versions of Node.js _and_ Bundlers.
[See the TypeScript documentation](https://www.typescriptlang.org/tsconfig#moduleResolution) for more information
regarding the module and moduleResolution options.

**Node10 moduleResolution is not supported; it does not support Fluid Framework's API structuring pattern that is used
to distinguish stable APIs from those that are in development.**

### Minor Changes

#### Better events [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

We have updated the Events to make it easier to create granular event listeners for single nodes and better support the
undo/redo feature. SharedTree nodes now expose `nodeChanged` and `treeChanged` events that fire in response to changes
in the node, and to changes in the subtree rooted at the node, respectively.

This change was originally made in [#20286](https://github.com/microsoft/FluidFramework/pull/20286) ([ac1e773960](https://github.com/microsoft/FluidFramework/commit/ac1e7739607551abb0dae7fa74dda56aec94b609)).

[Read more about SharedTree Events at fluidframework.com](https://fluidframework.com/docs/data-structures/tree/#event-handling)

#### Recursive schemas [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Schemas are even more powerful now with the added support for recursive types, which allows you to define types that
reference nodes of the same type in their subtree.

Users of the beta APIs via `SchemaFactoryRecursive` can now find them on `SchemaFactory`.

[Read more about Recursive Schema at fluidframework.com](https://fluidframework.com/docs/data-structures/tree/#recursive-schema)

#### Transactions [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

You can group multiple changes such that they are applied atomically, and if they fail, they fail atomically. As a
result of grouping changes in a transaction, you also get a single revertible object making it easier to undo and redo.

[Read more about Transactions at fluidframework.com](https://fluidframework.com/docs/data-structures/tree/#transactions)

#### tree: Empty optional fields on object nodes now are undefined non-enumerable own properties instead of not a property at all. [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Empty optional fields on object nodes now are now undefined non-enumerable own properties.
This improves behavior in cases where they shadow inherited members which no longer have types which differ from the runtime behavior.

#### tree: Allow root editing and make TreeView parameterized over schema. [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

TreeView now is parameterized over the field schema instead of the root field type. This was needed to infer the correct input type when reassigning the root.
Code providing an explicit type to TreeView, like `TreeView<Foo>` can usually be updated by replacing that with `TreeView<typeof Foo>`.

#### fluid-framework: Replace SharedObjectClass with new ISharedObjectKind type. [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

The static objects used as SharedObjectClass now explicitly implement the new ISharedObjectKind type.
SharedObjectClass has been removed as ISharedObjectKind now fills that role.
LoadableObjectCtor has been inlined as it only had one use: an external user of it can replace it with `(new (...args: any[]) => T)`.

#### Undo/Redo [97d68aa06b](https://github.com/microsoft/FluidFramework/commit/97d68aa06bd5c022ecb026655814aea222a062ae)

Added the ability to listen for changes and track revertible objects on your undo/redo stacks. Revertibles allow you to
undo and redo changes even if other changes have been made in remote clients.

[Read more about Undo/redo at fluidframework.com](https://fluidframework.com/docs/data-structures/tree/#undoredo-support)

## 2.0.0-rc.2.0.0

### Minor Changes

#### map, tree: DDS classes are no longer publicly exported ([#19717](https://github.com/microsoft/FluidFramework/issues/19717)) [ae1d0be26d](https://github.com/microsoft/FluidFramework/commits/ae1d0be26d61453cff316b3f622a9f3647149167)

SharedMap and SharedTree now only export their factories and the interface types.
The actual concrete classes which leak implementation details are no longer exported.
Users of the `SharedMap` type should use `ISharedMap`.
Users of the `SharedTree` type should use `ISharedTree`.

#### tree: Minor API fixes for "@fluidframework/tree" package. ([#19057](https://github.com/microsoft/FluidFramework/issues/19057)) [3e0f218832](https://github.com/microsoft/FluidFramework/commits/3e0f21883255317f8bb1f7c420543650502a5b66)

Rename `IterableTreeListContent` to `IterableTreeArrayContent`, inline `TreeMapNodeBase` into `TreeMapNode`, rename `TreeArrayNode.spread` to `TreeArrayNode.spread` and remove `create` which was not supposed to be public (use `TreeArrayNode.spread` instead).

## 2.0.0-rc.1.0.0

### Major Changes

#### @fluid-experimental/tree2 package renamed ([#18851](https://github.com/microsoft/FluidFramework/issues/18851)) [6161193ffe](https://github.com/microsoft/FluidFramework/commits/6161193ffe661c3835c4f1ba2da78078dca10b4b)

The package is now `@fluidframework/tree`.

### Minor Changes

#### Updated server dependencies ([#19122](https://github.com/microsoft/FluidFramework/issues/19122)) [25366b4229](https://github.com/microsoft/FluidFramework/commits/25366b422918cb43685c5f328b50450749592902)

The following Fluid server dependencies have been updated to the latest version, 3.0.0. [See the full changelog.](https://github.com/microsoft/FluidFramework/releases/tag/server_v3.0.0)

- @fluidframework/gitresources
- @fluidframework/server-kafka-orderer
- @fluidframework/server-lambdas
- @fluidframework/server-lambdas-driver
- @fluidframework/server-local-server
- @fluidframework/server-memory-orderer
- @fluidframework/protocol-base
- @fluidframework/server-routerlicious
- @fluidframework/server-routerlicious-base
- @fluidframework/server-services
- @fluidframework/server-services-client
- @fluidframework/server-services-core
- @fluidframework/server-services-ordering-kafkanode
- @fluidframework/server-services-ordering-rdkafka
- @fluidframework/server-services-ordering-zookeeper
- @fluidframework/server-services-shared
- @fluidframework/server-services-telemetry
- @fluidframework/server-services-utils
- @fluidframework/server-test-utils
- tinylicious

#### Updated @fluidframework/protocol-definitions ([#19122](https://github.com/microsoft/FluidFramework/issues/19122)) [25366b4229](https://github.com/microsoft/FluidFramework/commits/25366b422918cb43685c5f328b50450749592902)

The @fluidframework/protocol-definitions dependency has been upgraded to v3.1.0. [See the full
changelog.](https://github.com/microsoft/FluidFramework/blob/main/common/lib/protocol-definitions/CHANGELOG.md#310)

## 2.0.0-internal.8.0.0

### Major Changes

#### datastore-definitions: Jsonable and Serializable now require a generic parameter [9a451d4946](https://github.com/microsoft/FluidFramework/commits/9a451d4946b5c51a52e4d1ab5bf51e7b285b0d74)

The `Jsonable` and `Serializable` types from @fluidframework/datastore-definitions now require a generic parameter and
if that type is `any` or `unknown`will return a new result `JsonableTypeWith<>` that more accurately represents the
limitation of serialization.

Additional modifications:

- `Jsonable`'s `TReplacement` parameter default has also been changed from `void` to `never`, which now disallows
  `void`.
- Unrecognized primitive types like `symbol` are now filtered to `never` instead of `{}`.
- Recursive types with arrays (`[]`) are now supported.

`Serializable` is commonly used for DDS values and now requires more precision when using them. For example SharedMatrix
(unqualified) has an `any` default that meant values were `Serializable<any>` (i.e. `any`), but now `Serializable<any>`
is `JsonableTypeWith<IFluidHandle>` which may be problematic for reading or writing. Preferred correction is to specify
the value type but casting through `any` may provide a quick fix.

## 2.0.0-internal.7.4.0

Dependency updates only.

## 2.0.0-internal.7.3.0

### Minor Changes

#### Rename SchemaCollection.treeSchema to nodeSchema ([#18067](https://github.com/microsoft/FluidFramework/issues/18067)) [be7ee4b383](https://github.com/microsoft/FluidFramework/commits/be7ee4b383c86fbcb60e92b606bbd305d0157acb)

This breaks all existing documents, as well as any users of SchemaCollection.treeSchema.

#### Remove editable-tree-1 ([#18169](https://github.com/microsoft/FluidFramework/issues/18169)) [f0100204bd](https://github.com/microsoft/FluidFramework/commits/f0100204bd19f8be769a1163a655a185e7c1289e)

Remove editable-tree-1 and APIs related to it. Users must migrate to editable-tree-2.

## 2.0.0-internal.7.2.0

### Minor Changes

#### tree2: Rename DocumentSchema and toDocumentSchema ([#17854](https://github.com/microsoft/FluidFramework/issues/17854)) [0b5944050d](https://github.com/microsoft/FluidFramework/commits/0b5944050d3bc4470a87de4a4332235d37cb719c)

The following APIs have been renamed:

- `DocumentSchema` is now `TreeSchema`
- `toDocumentSchema` is now `intoSchema`

#### tree2: Rename SchemaData, FieldSchema, and FieldStoredSchema ([#17888](https://github.com/microsoft/FluidFramework/issues/17888)) [27f5a5e24d](https://github.com/microsoft/FluidFramework/commits/27f5a5e24dda81eafe5678742d68cd7d8afdc060)

The following APIs have been renamed:

- `SchemaData` is now `TreeStoredSchema`
- `FieldSchema` is now `TreeFieldSchema`
- `FieldStoredSchema` is now `TreeFieldStoredSchema`

#### tree2: Add `null` to allowed leaf types ([#17781](https://github.com/microsoft/FluidFramework/issues/17781)) [040e28f3ab](https://github.com/microsoft/FluidFramework/commits/040e28f3aba415e086fe2661e97d984c97b85045)

Replaced the jsonNull schema with a new null leaf schema, and added support for leaf values which are null.

#### tree2: Rename TreeSchema ([#17845](https://github.com/microsoft/FluidFramework/issues/17845)) [908ee8921e](https://github.com/microsoft/FluidFramework/commits/908ee8921eb8d7fc21f64eee88a12c678e9756dd)

The following APIs have been renamed:

- `TreeSchema` is now `TreeNodeSchema`

#### tree2: Rename Struct ([#17899](https://github.com/microsoft/FluidFramework/issues/17899)) [d90af254fe](https://github.com/microsoft/FluidFramework/commits/d90af254fe4224dd6391908e88055f3c98cc1d18)

The following APIs have been renamed:

- `Struct` is now `ObjectNode`

## 2.0.0-internal.7.1.0

### Major Changes

#### tree2: Regressions and new node removal model ([#17304](https://github.com/microsoft/FluidFramework/issues/17304)) [935bae84a5](https://github.com/microsoft/FluidFramework/commits/935bae84a513c7184025784e485ad64d23514f92)

Regression 1: All changes are atomized by the `visitDelta` function. This means that, if you insert/remove/move 2 contiguous nodes, the `visitDelta` function will call the `DeltaVisitor` twice (once for each node) instead of once for both nodes. Anything that sits downstream from the `DeltaVisitor` will therefore also see those changes as atomized.

Regression 2: The forest never forgets removed content so the memory will grow unbounded.

Removed nodes are preserved as detached in the forest instead of deleted. Anchors to removed nodes remain valid.

Change notification for node replacement in optional and required fields are now atomic.

Updated `PathVisitor` API.

Forest and AnchorSet are now updated in lockstep.

### Minor Changes

#### tree2: Allow ImplicitFieldSchema for non-recursive schema building ([#17683](https://github.com/microsoft/FluidFramework/issues/17683)) [c11e1ce593](https://github.com/microsoft/FluidFramework/commits/c11e1ce59310c820117d06e4065bf42bed6b823d)

SchemaBuilder now accepts `ImplicitFieldSchema` in many places which used to require `FieldSchema`.
This allows `Required` fields to be implicitly specified from just their AllowedTypes.
Additionally in these cases the AllowedTypes can be implicitly specified from a single `Any` or `TreeSchema`.

#### Remove SchemaBuilder.leaf ([#17773](https://github.com/microsoft/FluidFramework/issues/17773)) [674565130f](https://github.com/microsoft/FluidFramework/commits/674565130ffdcf8d23dae858273b303d123587c4)

Custom schema should use the predefined leaf domain, or wrap its leaf types instead of defining new leaf schema.

#### tree2: Forest summaries now include detached fields ([#17391](https://github.com/microsoft/FluidFramework/issues/17391)) [5b6bc74ca8](https://github.com/microsoft/FluidFramework/commits/5b6bc74ca85470783c6f48c061385f128f4fc6f9)

Forest summaries now include detached fields. This breaks existing documents.

#### tree2: Rename "Value" Multiplicity and FieldKind ([#17622](https://github.com/microsoft/FluidFramework/issues/17622)) [bb68aeb30c](https://github.com/microsoft/FluidFramework/commits/bb68aeb30cfb3d4e0e82f04f1771ad4cb69e23af)

`Multiplicity.Value` has been renamed to `Multiplicity.Single` and `FieldKinds.value` has been renamed to `FieldKinds.required`.

#### tree2: SharedTreeFactory type changed ([#17588](https://github.com/microsoft/FluidFramework/issues/17588)) [7ebe2b7a79](https://github.com/microsoft/FluidFramework/commits/7ebe2b7a7962e4b9a87c305cc48ffc00b1e57583)

The 'type' field for @fluid-experimental/tree2's exported `IChannelFactory`s has been changed to not overlap with @fluid-experimental/tree's channel type.
This breaks existing tree2 documents: upon loading them, an error with message "Channel Factory SharedTree not registered" will be thrown.
If using the typed-tree API, the message will instead be "Channel Factory SharedTree:<subtype\> not registered" where <subtype\> is the subtype used by
the application when constructing their `TypedTreeFactory`.

Applications which want to support such documents could add an explicit registry entry to their `ISharedObjectRegistry` which maps the type shown in the error message to a factory producing @fluid-experimental/tree2.

## 2.0.0-internal.7.0.0

### Major Changes

#### Dependencies on @fluidframework/protocol-definitions package updated to 3.0.0 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

This included the following changes from the protocol-definitions release:

- Updating signal interfaces for some planned improvements. The intention is split the interface between signals
  submitted by clients to the server and the resulting signals sent from the server to clients.
  - A new optional type member is available on the ISignalMessage interface and a new ISentSignalMessage interface has
    been added, which will be the typing for signals sent from the client to the server. Both extend a new
    ISignalMessageBase interface that contains common members.
- The @fluidframework/common-definitions package dependency has been updated to version 1.0.0.

#### Server upgrade: dependencies on Fluid server packages updated to 2.0.1 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

Dependencies on the following Fluid server package have been updated to version 2.0.1:

- @fluidframework/gitresources: 2.0.1
- @fluidframework/server-kafka-orderer: 2.0.1
- @fluidframework/server-lambdas: 2.0.1
- @fluidframework/server-lambdas-driver: 2.0.1
- @fluidframework/server-local-server: 2.0.1
- @fluidframework/server-memory-orderer: 2.0.1
- @fluidframework/protocol-base: 2.0.1
- @fluidframework/server-routerlicious: 2.0.1
- @fluidframework/server-routerlicious-base: 2.0.1
- @fluidframework/server-services: 2.0.1
- @fluidframework/server-services-client: 2.0.1
- @fluidframework/server-services-core: 2.0.1
- @fluidframework/server-services-ordering-kafkanode: 2.0.1
- @fluidframework/server-services-ordering-rdkafka: 2.0.1
- @fluidframework/server-services-ordering-zookeeper: 2.0.1
- @fluidframework/server-services-shared: 2.0.1
- @fluidframework/server-services-telemetry: 2.0.1
- @fluidframework/server-services-utils: 2.0.1
- @fluidframework/server-test-utils: 2.0.1
- tinylicious: 2.0.1

#### Minimum TypeScript version now 5.1.6 [871b3493dd](https://github.com/microsoft/FluidFramework/commits/871b3493dd0d7ea3a89be64998ceb6cb9021a04e)

The minimum supported TypeScript version for Fluid 2.0 clients is now 5.1.6.

## 2.0.0-internal.6.4.0

### Minor Changes

#### tree2: Replace ValueSchema.Serializable with FluidHandle ([#17306](https://github.com/microsoft/FluidFramework/issues/17306)) [99b1f7192e](https://github.com/microsoft/FluidFramework/commits/99b1f7192ec9fed19e2a76d9251c3fd123ae90e0)

Replace ValueSchema.Serializable with FluidHandle, removing support for arbitrary objects as tree values and preventing "any" type from Serializable from infecting TreeValue.

#### tree2: Restrict struct field names to avoid collisions with schema2 names ([#17089](https://github.com/microsoft/FluidFramework/issues/17089)) [8f8294188f](https://github.com/microsoft/FluidFramework/commits/8f8294188f554e6cc708d6cbbde4ea1dd2e52728)

Struct field names are now restricted to avoid collisions with schema2 names.

## 2.0.0-internal.6.3.0

### Minor Changes

#### Decouple Forest and Schema. ([#17139](https://github.com/microsoft/FluidFramework/issues/17139)) [c6b69f5c19](https://github.com/microsoft/FluidFramework/commits/c6b69f5c1957ceda7bebe6a31a570b49505e298b)

Forest no longer exports the schema, nor invalidates when schema changes.

## 2.0.0-internal.6.2.0

### Minor Changes

#### Remove use of @fluidframework/common-definitions ([#16638](https://github.com/microsoft/FluidFramework/issues/16638)) [a8c81509c9](https://github.com/microsoft/FluidFramework/commits/a8c81509c9bf09cfb2092ebcf7265205f9eb6dbf)

The **@fluidframework/common-definitions** package is being deprecated, so the following interfaces and types are now
imported from the **@fluidframework/core-interfaces** package:

- interface IDisposable
- interface IErrorEvent
- interface IErrorEvent
- interface IEvent
- interface IEventProvider
- interface ILoggingError
- interface ITaggedTelemetryPropertyType
- interface ITelemetryBaseEvent
- interface ITelemetryBaseLogger
- interface ITelemetryErrorEvent
- interface ITelemetryGenericEvent
- interface ITelemetryLogger
- interface ITelemetryPerformanceEvent
- interface ITelemetryProperties
- type ExtendEventProvider
- type IEventThisPlaceHolder
- type IEventTransformer
- type ReplaceIEventThisPlaceHolder
- type ReplaceIEventThisPlaceHolder
- type TelemetryEventCategory
- type TelemetryEventPropertyType

## 2.0.0-internal.6.1.0

Dependency updates only.

## 2.0.0-internal.6.0.0

### Major Changes

#### Upgraded typescript transpilation target to ES2020 [8abce8cdb4](https://github.com/microsoft/FluidFramework/commits/8abce8cdb4e2832fb6405fb44e393bef03d5648a)

Upgraded typescript transpilation target to ES2020. This is done in order to decrease the bundle sizes of Fluid Framework packages. This has provided size improvements across the board for ex. Loader, Driver, Runtime etc. Reduced bundle sizes helps to load lesser code in apps and hence also helps to improve the perf.If any app wants to target any older versions of browsers with which this target version is not compatible, then they can use packages like babel to transpile to a older target.

## 2.0.0-internal.5.4.0

### Minor Changes

#### Remove support for Global Fields ([#16546](https://github.com/microsoft/FluidFramework/issues/16546)) [cade66e2fd](https://github.com/microsoft/FluidFramework/commits/cade66e2fd55e92109e337ad1801e8751000c2bf)

Support for Global fields has been removed.

#### Old SchemaBuilder APIs removed ([#16373](https://github.com/microsoft/FluidFramework/issues/16373)) [38bcf98635](https://github.com/microsoft/FluidFramework/commits/38bcf98635f35c4e0994798e18ae62389da2a773)

Remove old SchemaBuilder APIs in favor of Schema2 design.

## 2.0.0-internal.5.3.0

### Minor Changes

#### Move closeAndGetPendingLocalState to IContainerExperimental ([#16302](https://github.com/microsoft/FluidFramework/issues/16302)) [93151af787](https://github.com/microsoft/FluidFramework/commits/93151af787b76e547cf3460df47f81832131db8c)

This change deprecates the experimental method closeAndGetPendingLocalState on IContainer and moves it to IContainerExperimental.
IContainerExperimental is an interface that is easily casted to, which enables partners to access experimental features for testing and evaluation.
Moving the experimental method off IContainer will reduce exposure and churn on that production interface as we iterate on and finalize our experimental features.
Experimental features should not be used in production environments.

## 2.0.0-internal.5.2.0

Dependency updates only.

## 2.0.0-internal.5.1.0

Dependency updates only.

## 2.0.0-internal.5.0.0

Dependency updates only.

## 2.0.0-internal.4.4.0

Dependency updates only.

## 2.0.0-internal.4.1.0

### Major Changes

#### Renamed from `@fluid-internal/tree` to `@fluid-experimental/tree2` so that this package will be included in releases for experimental use.

### Minor Changes

#### Op compression is enabled by default ([#14856](https://github.com/microsoft/FluidFramework/pull-requests/14856)) [439c21f31f](https://github.com/microsoft/FluidFramework/commits/439c21f31f4a3ea6515f01d2b2be7f35c04910ce)

If the size of a batch is larger than 614kb, the ops will be compressed. After upgrading to this version, if batches exceed the size threshold, the runtime will produce a new type of op with the compression properties. To open a document which contains this type of op, the client's runtime version needs to be at least `client_v2.0.0-internal.2.3.0`. Older clients will close with assert `0x3ce` ("Runtime message of unknown type") and will not be able to open the documents until they upgrade. To minimize the risk, it is recommended to audit existing session and ensure that at least 99.9% of them are using a runtime version equal or greater than `client_v2.0.0-internal.2.3.0`, before upgrading to `2.0.0-internal.4.1.0`.

More information about op compression can be found
[here](./packages/runtime/container-runtime/src/opLifecycle/README.md).

#### @fluidframework/garbage-collector deprecated ([#14750](https://github.com/microsoft/FluidFramework/pull-requests/14750)) [60274eacab](https://github.com/microsoft/FluidFramework/commits/60274eacabf14d42f52f6ad1c2f64356e64ba1a2)

The `@fluidframework/garbage-collector` package is deprecated with the following functions, interfaces, and types in it.
These are internal implementation details and have been deprecated for public use. They will be removed in an upcoming
release.

- `cloneGCData`
- `concatGarbageCollectionData`
- `concatGarbageCollectionStates`
- `GCDataBuilder`
- `getGCDataFromSnapshot`
- `IGCResult`
- `removeRouteFromAllNodes`
- `runGarbageCollection`
- `trimLeadingAndTrailingSlashes`
- `trimLeadingSlashes`
- `trimTrailingSlashes`
- `unpackChildNodesGCDetails`
- `unpackChildNodesUsedRoutes`
