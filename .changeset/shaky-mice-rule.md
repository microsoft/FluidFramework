---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Preserve application classes when generating SharedTree schemas

The existing alpha [generateSchemaFromSimpleSchema](https://fluidframework.com/docs/api/fluid-framework/#generateschemafromsimpleschema-function) utility now accepts an optional `knownTypes` map.
Use it when you build a view from [SimpleTreeSchema](https://fluidframework.com/docs/api/fluid-framework/simpletreeschema-interface) but have application schemas for only some types.
For example, a document inspector can reuse known classes while generating other schemas.

Pass the known schemas and their dependencies in `knownTypes`, keyed by schema identifier.
The utility reuses these schemas without changes and generates the remaining definitions.
If you omit the map, it generates all definitions as before.

For example, suppose an inspector opens `tree`, whose `simpleSchema` allows either a `Task` or a `Note` at the root.
The inspector has the `Task` class below, but no `Note` class.
[TreeViewConfigurationAlpha](https://fluidframework.com/docs/api/fluid-framework/treeviewconfigurationalpha-class) collects `Task` and its dependencies for the map.

```typescript
import { SchemaFactory, Tree } from "fluid-framework";
import {
	generateSchemaFromSimpleSchema,
	TreeViewConfigurationAlpha,
} from "fluid-framework/alpha";

const sf = new SchemaFactory("com.example");
class Task extends sf.object("Task", { title: sf.string }) {
	displayTitle(): string {
		return `Task: ${this.title}`;
	}
}

const applicationSchema = new TreeViewConfigurationAlpha({ schema: Task });
const generated = generateSchemaFromSimpleSchema(simpleSchema, applicationSchema.definitions);
const view = tree.viewWith(new TreeViewConfigurationAlpha({ schema: generated.root }));

if (view.compatibility.canView && Tree.is(view.root, Task)) {
	console.log(view.root.displayTitle());
}
```

The view uses your `Task` class, so its nodes keep the `displayTitle` method.
It can also open a document with a `Note` root because the missing schema is generated.
Without the map, both schemas would be generated and `Task` nodes would not have your custom method.

The utility does not check compatibility or add allowed types to the supplied schemas.
Check compatibility before using the result to view stored data.

For normal typed views, pass your application schema to [ITree.viewWith](https://fluidframework.com/docs/api/fluid-framework/viewabletree-interface#viewwith-methodsignature) instead.
You do not need to call this utility or supply the map.
