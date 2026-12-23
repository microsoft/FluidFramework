---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Attach custom metadata when initializing a SharedTree

To record information about how a tree was created, pass [`initialCommitMetadata`][initial-commit-metadata] to the alpha API [`TreeViewAlpha.initializeNew`][initialize-new] or [`TreeViewAlpha.initialize`][initialize] through the new optional [`InitializeOptions`][initialize-options] argument.
The metadata is attached to the same commit that sets the initial stored schema and content, so you no longer need to wrap initialization in an outer transaction.

To save this metadata in the document and share it with other clients, configure SharedTree with [`minVersionForCollab`][min-version-for-collab] set to `"2.117.0"` or later before initializing the tree.
With an older collaboration format, the metadata remains local to the current session instead.

Enabling serialization does not keep creation metadata available indefinitely, because the metadata is retained only with its commit.
With the default [`retainHistory: false`][retain-history], the attach summary can trim detached creation history, leaving a client that loads the document without the creation metadata.
To keep that metadata after attachment, configure [`retainHistory`][retain-history] before initializing the tree.
A limit of `1` covers the creation commit alone; if you make subsequent edits, the limit must also cover those newer commits or the creation commit can be trimmed.
Set [`retainHistory: true`][retain-history] to retain all available history, at the cost of increasing memory usage and document size over time.

Retention is local to each SharedTree instance, so apply the policy to clients that need this history or can write summaries.
Increasing retention after the creation commit has been trimmed cannot restore its metadata.

After configuring the collaboration format and history retention, you can initialize the tree and annotate its creation in one call:

```typescript
const view = TreeViewAlpha.initializeNew(tree, config, initialContent, {
	initialCommitMetadata: { action: "create" },
});
```

Like metadata passed to [`runTransaction`][run-transaction], initialization metadata follows the JSON serialization rules described by [`RunTransactionParamsAlpha.customMetadata`][transaction-metadata].
Its value is snapshotted before the initial content is prepared, so metadata getters can safely read unhydrated input nodes.
If metadata validation fails, initialization makes no edit and you can retry with valid metadata.

[initialize-options]: https://fluidframework.com/docs/api/tree/initializeoptions-interface
[initial-commit-metadata]: https://fluidframework.com/docs/api/tree/initializeoptions-interface#initialcommitmetadata-propertysignature
[initialize-new]: https://fluidframework.com/docs/api/tree/treeviewalpha-namespace/#initializenew-function
[initialize]: https://fluidframework.com/docs/api/tree/treeviewalpha-interface#initialize-methodsignature
[min-version-for-collab]: https://fluidframework.com/docs/api/tree/codecwriteoptionsbeta-interface#minversionforcollab-propertysignature
[retain-history]: https://fluidframework.com/docs/api/tree/sharedtreeoptions-interface#retainhistory-propertysignature
[run-transaction]: https://fluidframework.com/docs/api/tree/untypedtreeviewalpha-interface#runtransaction-methodsignature
[transaction-metadata]: https://fluidframework.com/docs/api/tree/runtransactionparamsalpha-interface#custommetadata-propertysignature
