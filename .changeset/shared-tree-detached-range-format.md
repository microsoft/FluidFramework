---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt in to more efficient retained detached content

SharedTree can retain ranges of detached nodes in a single field, reducing storage and processing overhead for operations such as removing multiple nodes.
Set `minVersionForCollab` to `FluidClientVersion.v3_18` (`"3.18.0"`) or newer to select detached-index format v3 and enable grouped detached fields.
The default remains unchanged.
Only opt in when every client that collaborates on or later opens the document supports this format.

```typescript
import { configuredSharedTree, FluidClientVersion } from "fluid-framework/alpha";

const SharedTreeWithRanges = configuredSharedTree({
	minVersionForCollab: FluidClientVersion.v3_18,
});
```

The selected detached-index writer controls whether new detached fields can contain multiple nodes, including when `writeVersionOverrides` selects a different format.
Loading a summary does not upgrade the writer or enable grouping.
A client configured with a legacy writer can read grouped detached fields, but cannot summarize them until they are removed or reduced to singleton fields.
Lowering `minVersionForCollab` is not a document downgrade mechanism.

Independent tree views retain their existing default policy and can opt in through the same codec options.
Loading compressed content into an independent view does not opt in.
The unpublished `vRangeExperimental` wire discriminator is not supported.
Bulk creation and incoming refresher materialization are not optimized by this change.
