---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Open SharedTree views without knowing every stored type

Unknown types are types that are present in the stored schema but not defined in the view schema.
The alpha [SchemaFactoryAlpha.unknown](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class#unknown-property) symbol lets a view accept unknown types.
Add it to the allowed types of a root, object field, or named collection.
The view generates schemas for unknown types while preserving your application classes for known types.

For example, suppose you need to read an existing SharedTree named `tree`.
Its stored schema allows either a `Task` node or a `Note` node at the root.
For your view, `Task` is a known type and `Note` is an unknown type.
A view that allows only `Task` at the root cannot read this document because its schema does not account for the stored `Note` type.

First, define `Task` and include `sf.unknown` alongside it in the view's root schema.
This lets the view accept unknown root types.
If the root is a `Task`, the view uses your `Task` class, including its custom `displayTitle` method.
If the root is a `Note`, the view generates a schema for it from the stored definition.

```typescript
import { Tree } from "fluid-framework";
import { SchemaFactoryAlpha, TreeAlpha, TreeViewConfigurationAlpha } from "fluid-framework/alpha";

const sf = new SchemaFactoryAlpha("com.example");
class Task extends sf.object("Task", { title: sf.string }) {
	displayTitle(): string {
		return `Task: ${this.title}`;
	}
}

const applicationSchema = new TreeViewConfigurationAlpha({
	schema: sf.required([Task, sf.unknown]),
});
```

If you add `sf.unknown` to an application that is already deployed, use a [staged rollout](https://fluidframework.com/docs/data-structures/tree/schema-evolution/allowed-types-rollout) before enabling additional stored types.
First deploy clients that can read those types, either through `sf.unknown` or explicit staged type declarations, while keeping the stored schema unchanged.
Only enable the new stored types after the clients that must continue collaborating can read them.
Adding `sf.unknown` alone does not change the stored schema.

Next, open the existing tree with this view schema:

```typescript
const view = tree.viewWith(applicationSchema);
```

When the view can read the document, use [Tree.is](https://fluidframework.com/docs/api/fluid-framework/treenodeapi-interface#is-methodsignature) to check whether the root is a `Task`.
If it is, you can call the custom method:

```typescript
if (view.compatibility.canView && Tree.is(view.root, Task)) {
	console.log(view.root.displayTitle());
}
```

To detect a root with an unknown type, compare [TreeAlpha.schema](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#schema-methodsignature) with `sf.unknown`.
For the unknown `Note` root in this example, `TreeAlpha.schema(view.root)` equals `sf.unknown`:

```typescript
if (view.compatibility.canView && TreeAlpha.schema(view.root) === sf.unknown) {
	console.log("This node has an unknown type");
}
```

For collection children, include the symbol alongside the known item or value types.
This works with named arrays, maps, records, and their recursive variants:

```typescript
class Items extends sf.arrayAlpha("Items", [Task, sf.unknown]) {}
```

Use the alpha field helpers for roots and object fields, and the `RecursiveAlpha` helpers for recursive schemas that include the marker.
The stable and beta allowed-type APIs do not accept raw marker lists.

The marker applies only to the selected location: adding it to a collection's children does not enable it on the field that contains the collection, or on fields inside its children.
Use `[sf.unknown]` when no types are known at that location.
The marker is view-only and is omitted from stored allowed types and node definitions.
Other compatibility requirements, such as matching node definitions and field kinds, still apply.

Reads from a location with the marker can return any [TreeNode](https://fluidframework.com/docs/api/fluid-framework/treenode-class) or [TreeLeafValue](https://fluidframework.com/docs/api/fluid-framework/treeleafvalue-typealias).
[TreeAlpha.schema](https://fluidframework.com/docs/api/fluid-framework/treealpha-interface#schema-methodsignature) returns `sf.unknown` for unknown nodes.
Leaf values always report their built-in schemas because primitive values carry no view context.
The stable `Tree.schema` lookup is unchanged.
Writes must satisfy both the declared allowed types and the stored schema.
Constructors, root replacement, array insertion, and map setters keep their declared input types.
Direct object and record assignments use the broader property types, so their write restrictions are enforced at runtime.

### Generate schemas explicitly while preserving application classes

The existing alpha [generateSchemaFromSimpleSchema](https://fluidframework.com/docs/api/fluid-framework/#generateschemafromsimpleschema-function) utility now accepts an optional `knownTypes` map.
Use it when you need to generate schemas explicitly from [SimpleTreeSchema](https://fluidframework.com/docs/api/fluid-framework/simpletreeschema-interface).
Pass the known schemas and their dependencies, keyed by schema identifier.
[TreeViewConfigurationAlpha](https://fluidframework.com/docs/api/fluid-framework/treeviewconfigurationalpha-class) collects these definitions for you.

Instead of creating the first view, reuse `applicationSchema` to generate a schema for the unknown type `Note`:

```typescript
import { generateSchemaFromSimpleSchema } from "fluid-framework/alpha";

const generated = generateSchemaFromSimpleSchema(simpleSchema, applicationSchema.definitions);
const generatedView = tree.viewWith(new TreeViewConfigurationAlpha({ schema: generated.root }));

if (generatedView.compatibility.canView && Tree.is(generatedView.root, Task)) {
	console.log(generatedView.root.displayTitle());
}
```

The generated view uses your `Task` class, so its nodes keep the `displayTitle` method.
Without the map, both schemas would be generated and `Task` nodes would not have your custom method.

The utility does not check compatibility or add allowed types to the supplied schemas.
Check compatibility before using the result to view stored data.

For normal typed views, pass your application schema to [ITree.viewWith](https://fluidframework.com/docs/api/fluid-framework/viewabletree-interface#viewwith-methodsignature) instead, as in the first example.
You do not need to call this utility or supply the map.
