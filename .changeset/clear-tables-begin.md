---
"@fluid-experimental/tree": minor
"__section": legacy
---
Use the experimental tree interface instead of the implementation class

`SharedTree` is now a creation value and a type alias for the `ISharedTree` interface.
Direct construction of the implementation class and inheritance from it are no longer supported.
Use `createSharedTree(runtime)` to create a tree.
`SharedTree.create(runtime)` and `SharedTree.getFactory()` also continue to work.
The factory overloads keep their write-format options.

```typescript
import { createSharedTree, SharedTree, WriteFormat } from "@fluid-experimental/tree";

const tree = createSharedTree(runtime);
const factory = SharedTree.getFactory(WriteFormat.v0_1_1, undefined);
```

The interface keeps typed handles, events, ID conversions, edits, `currentView`, `applyEdit`, and `revert`.
History remains available through `edits` and `logViewer`, including `getRevisionViewInMemory` and the deprecated `getRevisionViewInSession`.

Checkouts, transactions, undo handlers, and migration shims accept the interface.
Implementation state and general event emission remain internal.
This change keeps runtime behavior and persisted data formats.
It does not replace this DDS with modern `@fluidframework/tree`.

See [issue #28630](https://github.com/microsoft/FluidFramework/issues/28630).