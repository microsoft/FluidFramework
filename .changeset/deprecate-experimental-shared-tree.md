---
"@fluid-experimental/tree": minor
"__section": deprecation
---
Deprecate the experimental SharedTree class

The `SharedTree` class is deprecated and will become internal in release 3.20.0.
Use the `ISharedTree` interface, the `createSharedTree` function, and the `SharedTreeFactory` class instead:

- To type a tree instance, use `ISharedTree` instead of `SharedTree`.
- To create a tree, use `createSharedTree(runtime)` instead of `SharedTree.create(runtime)`.
- To register the tree with a data store, use `new SharedTreeFactory(writeFormat, options)` instead of `SharedTree.getFactory(writeFormat, options)`.
  `SharedTree.getFactory()` without arguments is equivalent to `new SharedTreeFactory(WriteFormat.v0_1_1)`.

```typescript
import {
	createSharedTree,
	type ISharedTree,
	SharedTreeFactory,
	WriteFormat,
} from "@fluid-experimental/tree";

// Register the factory with the data store.
const sharedObjects = [new SharedTreeFactory(WriteFormat.v0_1_1)];
// ...

// Create the tree.
const tree: ISharedTree = createSharedTree(runtime);
```

The `Checkout`, `EagerCheckout`, and `LazyCheckout` constructors now accept an `ISharedTree`.
This lets you use a checkout without a reference to the deprecated class.
`Checkout.tree` continues to be `SharedTree` in this release.
In release 3.20.0, `Checkout.tree` will change to `ISharedTree`, and members that only `SharedTree` has, for example `emit` and `listenerCount`, will not be available.
Use `Checkout.tree` only as an `ISharedTree` to prepare for this change.

See [issue #28630](https://github.com/microsoft/FluidFramework/issues/28630) for details.
