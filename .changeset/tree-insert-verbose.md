---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
New alpha `TreeAlpha.insertVerbose` and `TreeAlpha.setVerbose` APIs to insert verbose content directly into a tree

`TreeAlpha.insertVerbose(array, index, content)` inserts items in the [VerboseTree](https://fluidframework.com/docs/api/fluid-framework/verbosetree-typealias) format into an array node, and `TreeAlpha.setVerbose(parent, key, content)` sets an object property or a map or record entry to such content.

Inserting content created with `TreeAlpha.importVerbose` checks it against the schema twice and creates a `TreeNode` for every node of it.
These functions check the content once, against the stored schema of the destination tree, and build it directly into the tree's storage without creating nodes.
The edit, its events, and its behavior in transactions and when reverted are those of the equivalent `insertAt` or property assignment.

The content uses stored keys, as produced by `TreeAlpha.exportVerbose` with `KeyEncodingOptions.allStoredKeys`.
Identifier fields without content get new identifiers.
Numbers are stored as when constructing nodes: -0 as 0, and NaN and ±Infinity as `null` where `null` is allowed.
Since the content is only checked against the stored schema, checks which node constructors run from the view schema (for example, those of tables made by `TableSchema`) do not run.

```typescript
const data = TreeAlpha.exportVerbose(section, { keys: KeyEncodingOptions.allStoredKeys });
TreeAlpha.insertVerbose(view.root.sections, index, [data]);
```

Inserting each section of a synthetic 200-section document (about 640 nodes per section) took a median of 1.5 ms with `insertVerbose`, instead of 12.0 ms with `importVerbose` (stored keys, with a view) and `insertAt`, with `ForestTypeOptimized`; with `ForestTypeReference`, 4.8 ms instead of 13.9 ms.
Measured in Node.js 22 with production asserts; results depend on the schema and workload.
