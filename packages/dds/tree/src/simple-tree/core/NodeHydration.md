# Tree Node Hydration

"Hydration" refers to the process of repointing a node to a different data store when it moves from the "newly created but not yet inserted" state to "inserted into a SharedTree".

Node hydration is meant to be part of the "magic" of the [simple tree](../README.md) API.
It builds upon the guarantees that we give to users around JavaScript reference identity.
For example, if you have a reference to a node in a tree, and that node moves elsewhere in the tree (even if a remote client moved it!), your JS reference will continue to point to the node in its new location.
This is intuitive - a reference to a node points to the _logical_ notion of that node, not simply to e.g. its current path/location in the tree.
We implement this by using [JavaScript proxies](../node-kinds/object/objectNode.ts) - which correspond to the logical node - that wrap the [underlying mechanisms](../../core/tree/anchorSet.ts) involved in tracking and properly retrieving nodes as they move around.

Node hydration takes this magic a step further.
When a node is first created/built in a vacuum, it is not yet part of the SharedTree.
It can be read and written to, but the backing data model is completely isolated.
It isn't synchronized across clients, it doesn't interface with Fluid in any way - it's merely backed by a temporary, local in-memory data store.
When the node is eventually inserted into the tree and becomes part of the synchronized data store, the edit adds its content to the SharedTree's [forest](../../core/forest/README.md).
However, even here, we succeed in hiding this process.
If a user has a JS reference to such a newly created ("unhydrated") node, the JS proxy for that reference will be automatically repointed to the data that is now inserted into the SharedTree.
The user can simply keep holding on to the same node reference - it is logically the same node before and after.
If we didn't do this, users would need to "read back" - create a node, insert it, and then throw away the node they created and read the new (copied) node from the tree.

Here is an example:

```ts
function addPoint(curve: Curve, x: number, y: number): Point {
	const point = new Point({ x, y });
	curve.points.insertAtEnd(point);
	// `point` is the same simple-tree node object that you would get from reading it off of its new parent in the tree:
	assert(point === curve.points[curve.points.length - 1]);
	// So, to read the content that was just inserted, the original object can be used and there is no need to read via the parent:
	return point;
	// (rather than: `return curve.points[curve.points.length - 1]`)
}
```

## Implementation

The [node kernel](./treeNodeKernel.ts) stays with the same Simple-Tree object throughout hydration.
What changes is the FlexTree node it uses to read and write data.

### Unhydrated Nodes

A [schema-provided constructor](./treeNodeValid.ts) creates a node backed by an [`UnhydratedFlexTreeNode`](./unhydratedFlexTree.ts):

```ts
const unhydratedPoint = new Point({ x: 3, y: 3 });
```

Adding the node to an unhydrated parent does not hydrate it.
If you later insert that parent into a SharedTree, hydration also binds the existing node objects in its subtree.

### Hydrating Nodes

[Insertion preparation](../prepareForInsertion.ts) walks the content, records the paths of existing node objects, and fills in defaults that need the destination context.
For ordinary inserts, hydration runs when the [forest reports that it created a detached field](../../core/forest/forest.ts) for the new content, before the edit attaches that content at its destination.
This is an internal transition, not a separate state exposed by the API.

[View initialization](../../shared-tree/schematizingTreeView.ts) uses the same binding logic but runs it at the root after the final schema and context are installed, before publishing the root change.

### Hydrated Nodes

The [hydration callback](../prepareForInsertion.ts) uses each recorded path to find or create an [anchor-backed `HydratedFlexTreeNode`](../../feature-libraries/flex-tree/lazyNode.ts).
[`TreeNodeKernel.hydrate`](./treeNodeKernel.ts) switches the kernel to that backing node, stores the original Simple-Tree object on the anchor, and moves any existing event subscriptions to the anchor.
On readback, [`getOrCreateNodeFromInnerNode`](./getOrCreateNode.ts) uses that cache to return the same object rather than creating another one.
The [hydration tests](../../test/simple-tree/unhydratedNode.spec.ts) cover both reference identity and event subscriptions across this transition.
