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
Once a document has been summarized with detached-index format v3, clients that do not support v3 fail to load that summary.
Clients that support v3 use it for new detaches and subsequent summaries of that document, even if configured to write an older format.
Lowering `minVersionForCollab` is not a document downgrade mechanism.

Independent tree views retain their existing default policy and can opt in through the same codec options.
Loading compressed content into an independent view does not opt in.
The unpublished `vRangeExperimental` wire discriminator is not supported.
Bulk creation and incoming refresher materialization are not optimized by this change.
