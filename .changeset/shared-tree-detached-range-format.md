---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt in to more efficient retained detached content

SharedTree can retain ranges of detached nodes in a single field, which reduces storage and processing overhead for operations such as removing or moving multiple nodes.
Set `minVersionForCollab` to `FluidClientVersion.v3_18` (`"3.18.0"`) or newer to opt in to this format optimization.
Only opt in when every client in the collaboration session supports this format.
The default remains unchanged.

```typescript
import { configuredSharedTree, FluidClientVersion } from "fluid-framework/alpha";

const SharedTreeWithRanges = configuredSharedTree({
	minVersionForCollab: FluidClientVersion.v3_18,
});
```
