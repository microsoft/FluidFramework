---
"@fluidframework/driver-definitions": minor
"@fluidframework/shared-object-base": minor
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": feature
---
Use shared objects as container roots and nest data stores

The alpha ServiceClient API accepts a shared object such as SharedTree directly as a container root or another container-level item.
You can also create a data store inside another data store; it shares the garbage-collection lifetime of its container-level ancestor.
To use either capability, set `oldestSupportedClient` to `3.17.0` or later.
Existing data stores containing only distributed data structures still work at older targets.

In alpha initialization callbacks, use the data store creator for both kinds of content:

```typescript
// Before
const tree = await rootCreator.createSharedObject(SharedTreeAlpha);
// After
const tree = await rootCreator.createDataStore(SharedTreeAlpha);
```

Replace `sharedObjectRegistryFromIterable` with `dataStoreRegistryFromIterable`; custom registries now resolve each kind asynchronously instead of resolving the whole registry at once.
Place `instantiateFirstTime` before `view` in the `defineDataStore` options to infer the view’s root parameter from the created root without explicit type arguments.
Stable shared object APIs are unchanged.
