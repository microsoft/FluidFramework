---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Attach custom metadata when initializing a SharedTree

To record information about how a tree was created, pass `customMetadata` to the alpha API `TreeViewAlpha.initializeNew` or `TreeViewAlpha.initialize` through the new optional `InitializeOptions` argument.
The metadata is attached to the same commit that sets the initial stored schema and content, so you no longer need to wrap initialization in an outer transaction.

To save this metadata in the document and share it with other clients, configure SharedTree with `minVersionForCollab` set to `"2.117.0"` or later before initializing the tree.
With an older collaboration format, the metadata remains local to the current session instead.

After configuring SharedTree, you can initialize the tree and annotate its creation in one call:

```typescript
const view = TreeViewAlpha.initializeNew(tree, config, initialContent, {
	customMetadata: { action: "create" },
});
```

Like metadata passed to `runTransaction`, initialization metadata follows the JSON serialization rules described by `RunTransactionParamsAlpha.customMetadata`.
It remains available only while the creation commit is retained in history.
