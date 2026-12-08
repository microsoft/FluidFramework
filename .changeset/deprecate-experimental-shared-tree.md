---
"@fluid-experimental/tree": minor
"__section": deprecation
---
Deprecate the experimental SharedTree class

The `SharedTree` class from `@fluid-experimental/tree` is deprecated.
This class will become internal in release 3.20.0.
For new code, use the `SharedTree` from `fluid-framework` instead:

```typescript
import { SharedTree } from "fluid-framework";

const containerSchema = {
	initialObjects: { tree: SharedTree },
	// ...
};
```

See [issue #28630](https://github.com/microsoft/FluidFramework/issues/28630) for details.
