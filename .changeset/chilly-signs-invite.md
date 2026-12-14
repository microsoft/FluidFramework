---
"@fluidframework/ordered-collection": minor
"__section": legacy
---
Use the queue interface instead of its implementation classes

To keep applications independent of implementation details, the package no longer exports `ConsensusQueueClass` or `ConsensusOrderedCollection`.
As a result, applications can no longer construct or subclass these classes directly.

For instance annotations, use [`IConsensusOrderedCollection<T>`](https://fluidframework.com/docs/api/ordered-collection/iconsensusorderedcollection-interface).
The `ConsensusQueue<T>` type alias is now an alias for `IConsensusOrderedCollection<T>`.
This alias stays deprecated and will be removed in a future release.
To create a queue, use the existing [`ConsensusQueue`](https://fluidframework.com/docs/api/ordered-collection/#consensusqueue-variable) creation value instead of the implementation constructor, as shown below.

```typescript
import {
	ConsensusQueue,
	type IConsensusOrderedCollection,
} from "@fluidframework/ordered-collection/legacy";

const queue: IConsensusOrderedCollection<string> = ConsensusQueue.create(runtime);
const factory = ConsensusQueue.getFactory();
```

These replacements leave collection interfaces, events, factories, handles, and persisted data formats unchanged.
For the removal plan, see [issue #28629](https://github.com/microsoft/FluidFramework/issues/28629).
