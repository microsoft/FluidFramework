---
"@fluid-experimental/tree": minor
"__section": legacy
---
Add an interface for the experimental tree

You can now create an experimental tree with `createSharedTree`, which returns the new `ISharedTree` interface.
The function uses the factory registered with the data store runtime, so the resulting tree keeps the configured write format and options.

```typescript
import { createSharedTree } from "@fluid-experimental/tree";

const tree = createSharedTree(runtime);
```

Once you have the tree, `ISharedTree` describes its instance API, including its handle, connection state, and lifecycle methods.
This addition leaves existing APIs and persisted data formats unchanged.
See [issue #26691](https://github.com/microsoft/FluidFramework/issues/26691) for the API cleanup context.
