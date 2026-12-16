# SharedTree Schema Evolution: The Design Space of Migration Shortcuts

This document explores the theoretical space of SharedTree schema and document migration.
It's intended for people working on the tree, its schema system, and the APIs we might build on top of it.
Some ideas are already implemented, some have taken a different form, and some are still thought experiments.
This document will begin with some historical context and build up the concepts relevant to schema migration one by one.
The [shortcut matrix](#appendix-a-shortcut-matrix) at the end of the document succintly describes the resulting research space.

> This is not a migration guide or a roadmap.
> For the behavior an application can rely on, see [Schema Evolution](https://fluidframework.com/docs/data-structures/tree/schema-evolution/) and [Types of Schema Changes](https://fluidframework.com/docs/data-structures/tree/schema-evolution/types-of-changes).

## What is a schema?

SharedTree presents data to JavaScript developers as objects, arrays, maps, and other familiar values.
This API is arbitrary (to some degree) in that it is chosen for developer convenience and is _not_ the exact shape of the true underlying data model that hypothetically constrains the SharedTree.
The space of actual possible data that can be modeled by the SharedTree is larger than the current API exposes.
To that end, let's start with this larger model as the foundation for exploring the space of possibilities.

### The Intentional tree data model

The name _Intentional_ comes from the project from which SharedTree originated.
In this model, a tree consists of two things, **nodes** and **fields**, each of which can contain the other.

- A **node** can carry a value and have zero or more child fields.
  Each field is identified by a **field key**, unique under that parent node.
- A **field** contains an ordered sequence of zero or more child nodes.
  The field is identified by its parent and key. It doesn't have a separate identity (that could e.g. move from one parent to another).

Here's a possible tree. Circles are nodes, boxes are fields, and numbers on edges out of a field indicate positions in that field.

```mermaid
flowchart TD
    n0((0)) --> a["A"]
    n0 --> b["B"]
    a -->|0| n1((1))
    b -->|0| n2((2))
    b -->|1| n3((3))
    b -->|2| n4((4))
    n1 --> c["C"]
    c -->|0| n5(("5: value"))
    c -->|1| n6(("6: value"))
    n2 --> d["D"]
    d -->|0| n7(("7: value"))
    n4 --> e["D (empty)"]
```

Field `B` of node 0 has three children. Field `D` of node 2 has one. Field `D` of node 4 has none.
There is no conflict between the two `D`s: their parents are different.
Drawing the empty field is a convenience. There needn't be anything in storage to distinguish an empty sequence from the absence of children at that key.

Every child has one parent. If another node wants to refer to node 2, it can't also put node 2 in one of its own fields.
It could store an identifier (a reference) for node 2 instead. A reference to a node and a second copy of the node are quite different things.
That distinction will matter when we consider replacing one kind of node with another.

For reasoning about the top of the tree, it's convenient to imagine a distinguished **root field** which has no parent.
That is, the tippy top of the tree is logically a field, not a node.
Then the question "What types can be at the root?" (which is akin to asking "What can be stored in this tree?") is the same question we'd ask about any other field.

### What the picture doesn't tell us

Consider node 7.
For whatever application is hosting this tree - is it safe to delete node 7?
Is it safe to insert a second node beside it?
Would it be safe to replace it with node 3 after moving node 3 out of `B`?

The picture tells us what's in the tree. It doesn't tell us what _could_ be in the tree.
That's the job of a schema.

Suppose node 2 is a "dog" in some application, `D` is its name, and node 7 is the string `"Bowser"`.
In our application a dog can have at most one name, but it needn't have one yet.
Now we have answers: we can remove Bowser's name, but we can't give him two names, and we can't put data of the wrong shape (like a boolean, or a cat node) where his name belongs.
We can offer an API that reflects these constraints - e.g. provide a property of type `string | undefined` instead of asking the application to manipulate a sequence of nodes in a field manually.

Four constraints are particularly useful here:

1. **A node has a type.** A type identifier such as `Dog` tells us which rules describe the node. It identifies a _type_, not a particular dog.
2. **The type describes the fields.** `Dog` has a field keyed `name`. A map-like type can instead have a rule for every key, including keys not known when the application was written.
3. **A field has a kind.** The kind determines the edits we can express and how concurrent edits combine. One aspect of the kind is its _multiplicity_: how many children the field may contain.
4. **A field has a set of allowed child types.** `name` allows `String`. A person's `pets` field might allow `Dog`, `Cat`, `Spider`, and `Bird`.

| Multiplicity | Number of children | Example |
| --- | --- | --- |
| Required | Exactly one | A dog must have a name. |
| Optional | Zero or one | A dog may have a name. |
| Sequence | Zero or more | A dog can have several names, in order. |
| Forbidden | Exactly zero | No name may be stored at this key. |

The first three rules for `name` are alternatives, not three descriptions of the same field.
The fourth is useful for reasoning about changes: adding an optional field where no field was previously permitted changes the allowed counts from `{0}` to `{0, 1}`.
Adding a required field changes them from `{0}` to `{1}`. The two sets in that second example have **no count in common**.

### The same tree, with a schema

Let's put the names, values and kinds back into the picture.
The structure hasn't changed.

```mermaid
flowchart TD
    p((Person)) --> todo["todo: sequence"]
    p --> pets["pets: sequence"]
    todo -->|0| g((GroceryList))
    pets -->|0| dog((Dog))
    pets -->|1| spider((Spider))
    pets -->|2| cat((Cat))
    g --> items["items: sequence"]
    items -->|0| food1(("String: Cat food"))
    items -->|1| food2(("String: Dog food"))
    dog --> dn["name: optional"]
    dn -->|0| bowser(("String: Bowser"))
    cat --> cn["name: optional, empty"]
```

Note that the cat still needs a name, but that's okay because the name field is Optional.

Now here's the **schema itself**, rather than a tree that conforms to it.
An arrow out of a field now means "allows this type", not "contains this child".
Each circle denotes a type definition, so multiple arrows to `String` don't give a string _instance_ multiple parents.

```mermaid
flowchart LR
    root["root: required"] --> p((Person))
    p --> todo["todo: sequence"]
    todo --> g((GroceryList))
    todo --> t((TaskList))
    g --> gi["items: sequence"]
    t --> ti["items: sequence"]
    p --> pets["pets: sequence"]
    pets --> dog((Dog))
    pets --> cat((Cat))
    pets --> bird((Bird))
    pets --> spider((Spider))
    dog --> dn["name: optional"]
    cat --> cn["name: optional"]
    bird --> bn["name: optional"]
    gi --> s((String))
    ti --> s
    dn --> s
    cn --> s
    bn --> s
```

There's a `TaskList` in the schema, but no task list in the tree.
Likewise, this person has no birds.
Could we conclude from inspecting this document that it's safe to remove `Bird` from the schema?
Not if another client can still add one. The thing we have to reason about is the set of trees the clients can produce, not just the one we're looking at.

### Where the JavaScript API fits

The distinction between a field and a node gives us two ways to represent the same list of pets:

```mermaid
flowchart TD
    subgraph implicit["Sequence field in the Intentional model"]
        p1((Person)) --> f1["pets: sequence"]
        f1 -->|0| d1((Dog))
        f1 -->|1| s1((Spider))
        f1 -->|2| c1((Cat))
    end
    subgraph explicit["Array node in SharedTree"]
        p2((Person)) --> f2["pets: required"]
        f2 --> a((PetArray))
        a --> entries["empty key: sequence"]
        entries -->|0| d2((Dog))
        entries -->|1| s2((Spider))
        entries -->|2| c2((Cat))
    end
```

On the left, removing all the pets empties the field. On the right, the person still owns an empty array node.
The array can have an identity and move as a unit. If `pets` were optional on the right, _no array_ and _an empty array_ would be distinct states.
An adapter that translates both to an empty sequence loses that distinction (which may be a good thing or a bad thing depending on your perspective).

This is how the [underlying model](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/docs/main/data-model.md#model) relates to the [current representation](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/simple-tree/toStoredSchema.ts#L268-L299):

- **Object nodes** expose a known set of properties. A property can hold at most one child (though that child can be an Array node - see just below).
- **Array nodes** hold their items in a [single sequence field keyed by the empty string](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/simple-tree/toStoredSchema.ts#L373-L384). An object property containing an array isn't itself a sequence field.
- **Map and record nodes** have different JavaScript interfaces but use a common stored model. Think of an optional field at every possible string key, all with the same allowed types.
- **Leaf nodes** represent values. The general model's distinction between a node's payload and its fields doesn't require a JavaScript API that exposes both on every node. Values are nodes, and those nodes are the only nodes that contain values.

Changing _how we present_ the tree, changing _which trees we permit_, and changing _the tree itself_ are three different operations.
Much of the design space comes from asking which of the three we actually need.

## The Evolution of Schema

Sometimes a schema needs to _change_.
In fact, it's common for an application schema to change over time as the application matures.
For example, new features often require new data to be stored in the tree, requiring a change to the schema.
First, we'll identify what the possible changes to a hypothetical schema might be.
Then, we'll explore how these changes can be accomplished by the developer.

The following list describes ways that a developer might wish to change their schema.

1. **Add an allowed type.**
   A developer can expand the set of node types allowed under a particular field, or at the root of the tree.

   > In fact, by modeling the tree as having a single, special root _field_ rather than having a root _node_, there is no distinction between adding a new allowed type at the root field vs. any other field in the tree.

1. **Remove an allowed type.**
1. **Change the type of a node.**
   A developer may want to swap out one allowed type for another (e.g. a field containing "Dog" nodes now contains "Cat" nodes), or they might want to rename the type identifier of a node (e.g. "Dog" -> "Dawg").
1. **Rename a field key.**
   For example, renaming the "Dog" node's "name" field to "nickname".
1. **Add an expected field to a node type.**
   For example, adding a required field with a node of type "Boolean" and field key "doesBark" under the "Dog" node.
1. **Remove an expected field from a node type.**
1. **Change the kind of a field.**
   For example, allow dogs to have multiple names by changing the "name" field of the "Dog" node from an optional field to a sequence field.

---

Suppose that, without any specialized APIs for facilitating these kinds of changes, any change to a node schema requires giving it a new type identifier.
For example, if a developer wanted to add a new field to the "Dog" schema, they'd create a "Dog2" schema with the existing fields of "Dog" ("name") as well as their new field ("doesBark").
If they want a "Person" to be able to own a dog that barks, they'll need to create a "Person2" schema that allows "Dog2" in the "pets" field in addition to the legacy "Dog".
Before they know it, a significant part of their schema has been recreated as the new data format "bubbles up" the tree.

> In this way, if a schema node changes, then all schema nodes that transitively reference/contain that node will also have to change.
> Therefore a typical application schema will observe a "spine" of its schema tree change when _anything_ in the schema changes, climbing up to the application's root node.
> Since the root node's type changes, even a very small change to a leaf schema node results in a "replacement" of the entire schema.
> If, on the other hand, we could just add "Dog2" to the set of types allowed in the "pets" field of "Person" without having to introduce a "Person2", the change would stop there.

Migrating the application from the old schema to the new schema can be difficult.
The next section will detail the worst case scenario, but subsequent sections will explore how the migration might be [made easier for some of the types of changes listed above](#schema-change-shortcuts).

### Migration

Many developers who change their schema will need to think carefully about how they migrate their application from the old schema to the new schema.
It requires thoughtful planning in a production scenario.

An application has its schema encoded in multiple places.

- The **stored schema** is the schema that the tree in the **document** - the persisted state and source of truth for the application's data, shared by all clients - conforms to.
  It is persisted as part of the document.
  All clients reading the document know that the tree stored in that document matches this schema.
- The **view schema** is the schema that a client expects when reading and writing the tree.
  It is part of the application source code loaded by a client.

When an application is first written, these two schemas might be equivalent.
In some environments, the developer can ensure that they remain equivalent as new versions are released.
For example, consider an application where all the documents are stored on a central server.
To release a new version, a developer takes the following steps to upgrade from schema A to schema B:

1. At first, the documents are using stored schema A and the application is written against view schema A.
2. The developer temporarily takes the service offline, suspending application availability, and then upgrades all documents on the server to use stored schema B before re-enabling the service.
   Thereafter, any clients attempting to connect to the service will be prompted to download the new version of the application client first, which is written against view schema B.
3. The migration is complete.

That makes a clean and relatively simple transition.
The diagram below visualizes the clean break between the old and new schema that happens at step 2:

```mermaid
gantt
dateFormat D
axisFormat Step %e
tickInterval 1day
Maintain view schema A in application source code : 1, 1d
Documents contain stored schema A                 : 1, 1d
Maintain view schema B in application source code : 2, 1d
Documents contain stored schema B                 : 2, 1d
```

Unfortunately, many applications operate under additional constraints.
For example, what if the developer does not have control over all the documents?
Perhaps the documents can be stored locally on a user's computer, or can be hosted by another service that is independent of the developer.
What if the developer does not have control over when a client updates their application?
Even "live service" applications, like web apps, might allow users to continue using an older/cached version of an application client long after a deployment of a new version.
In these scenarios, when does the document get upgraded?
When does the client move to the new version of the application?
The developer cannot know, and therefore cannot guarantee that the stored schema and view schema of their application will be the same for all clients and documents.

This is problematic.
If view schema B is deployed to the application, a client might encounter a document that is still using stored schema A (i.e. the view schema is ahead of the stored schema).
Or, a client might avoid updating even after its document has upgraded to the stored schema B (i.e. the view schema is behind the stored schema).
In what sense do the view schema and the stored schema have to agree?

Suppose, for example, that the "pets" field in the stored schema allows only dogs, but the view schema allows dogs and cats.
Is there any problem _reading_ the pets?
No - the application knows perfectly well what to do with a dog.
However, what happens if the application tries to put a cat in the field?
Conversely, if the stored schema allows dogs and cats and the view schema allows only dogs, the application can put a dog in the field, but what is it going to do when it encounters a cat?

How then does a developer in this situation go about upgrading their application schema?
Let's assume for now that the application needs to be able to both read and write, that the two versions are incompatible, and that the developer has a way to convert a document from A to B.
The developer can do a **staged rollout** - an incremental set of application deployments that release client code only when it is safe to do so.

1. Initially, the documents are using stored schema A and the application is written against view schema A.
2. View schema B is written into the application client code.
   The application's UI, etc. is written against it, but the existing code (written against view schema A) continues to be maintained.
   Thus the application logic becomes bifurcated according to the schema.
   If the application loads a document with stored schema A, it views that document with view schema A.
   If instead it loads a document with stored schema B, it views it with view schema B.
   Both versions of the view/UI/application/etc. must continue to be maintained until step 3 or, in some cases, step 4.
   This new version of the application is deployed and clients can begin updating to it.
3. The developer waits until all (or most) clients have upgraded to this new application version.
   The proportion of clients that have moved to the new version is known as the **client saturation**.
   It may be impossible to know for sure when 100% client saturation has been achieved, so a developer may estimate when the client saturation is sufficient - e.g. after 99% of online clients in the last 30 days have updated to the new version.
   After client saturation, the stored schema of the documents can now be upgraded to B.
   It's important that this happens after client saturation of view schema B, or else there will be many clients that fail to open a document with stored schema B because they only know about view schema A.
   A new version of the application is deployed which will upgrade the document to stored schema B when it first loads (or first writes to) a document using stored schema A.

   If every client is guaranteed to have write permissions and can upgrade the document on load, then the developer can also remove view schema A and the code written against it in the same deployment.
   This is because any client that encounters a document with stored schema A can upgrade it to stored schema B before interacting with it.
   However, if the client is a read-only client, then it can't do this, and it needs to retain the code to read view schema A in case it opens a document with stored schema A.
   This caveat is made more manageable by [adapters](#adapters), introduced later in this document.

   > To minimize the time between client saturation and document upgrades, the ability to upgrade the document can be made part of the deployment in step 2 but "shipped dark" and remotely enabled in this step via a feature flight.

4. Wait until all documents have upgraded to the new stored schema.
   After this **document saturation** has been achieved, the application can do another deployment, removing view schema A and all of its related code, if it was not able to do so in step 3 (because some of its clients are read-only).
   It's important that this happens after document saturation, or else there will be read-only clients that fail to open a document with stored schema A because they only know about view schema B.

   > In some environments, there's no guarantee that document saturation will ever occur - and this step is never completed.
   > Old documents can hang around forever if they remain unopened, but must still be supported in the event that someday they are needed.
   > The code that reads view schema A must be maintained forever.
   > Fortunately, this headache can be somewhat mitigated via the use of [adapters](#adapters).

5. Eventually, if step 4 is completed, all clients will have updated to the latest deployment, and all traces of schema A will be gone in both the documents and application source code.

```mermaid
gantt
dateFormat D
axisFormat Step %e
tickInterval 1day
Maintain view schema A in source code (read/write client) : 1, 2d
Maintain view schema A in source code (read-only client)  : 1, 3d
Documents contain stored schema A                         : 1, 3d
Maintain view schema B in source code                     : 2, 3d
Documents contain stored schema B                         : 3, 2d
```

Different applications with different requirements may tweak this process in various ways, but in general doing a staged rollout is a cumbersome endeavor.
It takes time, it requires code bifurcation/duplication, and it's complicated to understand and coordinate.
The next sections will explore ways to reduce the amount of effort a developer must take to change their schema.

### Adapters

A **schema adapter** helps to reduce the code bifurcation/duplication (described in the previous section) that results from doing a staged rollout.
One of the main pain points of the staged rollout process is that the application has to maintain two view schemas while the migration is ongoing (or forever!), since the client might encounter documents of either the old stored schema or the new stored schema.
In practice, this can mean a lot of redundant application code as the UI is bound to two different data models, but only one is ever used at a time.
Allowing legacy code to be removed earlier improves codebase health, aids developer velocity and reduces the size of shipped code.

To facilitate this, an application can write a schema adapter.
The adapter takes a tree of data that conforms to one schema and transforms it to conform to another schema.
In the context of a schema migration, this means that the application can write code (e.g. the code that binds the view schema to the UI) _only against the new view schema_.
The code that binds to the old view schema is deleted at the same time that the new view schema and the new adapter are added.
This is a net benefit if it's simpler to write the adapter's code than it is to write the UI binding code.
During the migration, when the application loads a document with the old stored schema, it first adapts the data in the document to the new view schema before the data is read by the app.
Note that adapting the data in this way needn't change the document at all.

This replaces the view schema bifurcation with the adapter and changes the rollout sequence to:

1. Initially, the documents are using stored schema A and the application is written against view schema A.
2. Write an adapter from schema A to schema B, which will adapt the data in _stored_ schema A into the data in _view_ schema B.
   Replace view schema A with view schema B and deploy a new version of the application.
3. Wait for [client saturation](#migration), then enable the upgrading from stored schema A to stored schema B.
4. If applicable, remove the adapter from the source code and redeploy after [document saturation](#migration).
5. The migration is complete.

```mermaid
gantt
dateFormat D
axisFormat Step %e
tickInterval 1day
Maintain view schema A in source code                      : 1, 1d
Maintain A -> B adapter in source code (read/write) : 2, 1d
Maintain A -> B adapter in source code (read-only)  : 2, 2d
Documents contain stored schema A                          : 1, 3d
Maintain view schema B in source code                      : 2, 3d
Documents contain stored schema B                          : 3, 2d
```

> Similar to a staged rollout without an adapter, read-only clients must preserve the adapter for more of the migration than read/write clients that can upgrade on load.
> Therefore the advantages to using an adapter vs. not (i.e. maintaining the code bifurcation to support the old view schema) are extra valuable for applications with read-only clients.

---

An application could even write a "reverse" adapter to adapt the new schema to the old schema.
This is useful if the application code wishes to move to a new view schema - and begin development on binding the UI to the model as soon as possible - but it can't do any upgrades to the stored schema of the documents yet.
The application can use an adapter from schema A to schema B to read the document, and an adapter from schema B to schema A to write to the document.

> This can be useful for migrations where some data has been removed in the new schema, or when the data is semantically similar in both the old and new schema but has been re-organized.
> If the new schema introduces _new_ data that can't be represented in the old schema, then it can't be written to the document until the stored schema of the document is also upgraded.

For example, suppose we used to allow a dog to have at most one name, and now we'd like to allow it to have several names.
It's easy enough to adapt the old "name" field into a sequence of names - the sequence will have either zero or one name in it.
It's also easy enough to change "Bowser" to "Fido" via the reverse adapter.
But what is the reverse adapter supposed to do if we want to name the dog _both_ "Bowser" and "Fido"?
In fact, even if neither client ever gives the dog more than one name, what happens if two clients each give a hitherto unnamed dog a name at the same time?
Two concurrent insertions into a sequence don't have the same effect as two concurrent assignments to an optional field.

### Schema Change Shortcuts

Many kinds of changes to the stored schema can be accomplished via the expensive staged rollout process described above, and tools like [schema adapters](#adapters) can help to reduce the ensuing code bloat.
However, there are various kinds of changes to the stored schema that, with the proper API available on the view schema, can be accomplished without having to replace the existing view schema.
This means that a staged rollout might not be necessary.
Each kind of schema change enumerated in [The Evolution of Schema](#the-evolution-of-schema) above will be examined below to see whether it requires a staged rollout to accomplish or whether there's a **shortcut** to do it without.

This analysis is also summarized in a succinct table in [Appendix A](#appendix-a-shortcut-matrix).
For now, let's not concern ourselves with whether or not SharedTree actually provides the APIs in question.

1. **Add an allowed type.**

   - We can provide a special "catch-all" type that will be used for any type that is unrecognized.
     For example, imagine a digital whiteboard app that renders various types of content to the screen.
     The developer chooses "Ink", "Sticky Note" and "Unknown" (the catch-all) as the possible node types allowed in the whiteboard canvas field.
     To render an "Unknown", the app makes a gray box that says "This content is not supported, please update to the latest version of the application", but the app otherwise is fully functional as it has been (it is _not_ an error).
     In a future version of the application, the possible node types are increased to "Ink", "Sticky Note", "Unknown" and "Image".
     A version of the app with the original view schema will interpret Images as "Unknown" and render the gray box.
     Therefore the new version, with the new view schema, can go ahead and upgrade the stored schema as well without worrying about doing the staged rollout process.

     > Note that the Image hasn't been replaced with a gray box in the document!
     > If the user of the old client moves the gray box, for example, the user of the new client ought to see the Image move.

     Clearly, when this strategy makes sense for the application, it immensely reduces the amount of work required to add a new node type.
     However, it must be employed preemptively.
     The developer needs to include the "Unknown" type ahead of time, anticipating that "there might be some new stuff here someday".

   - To mitigate that problem, another option would be to have the "Unknown" type be automatic - or "opt-out" rather than "opt-in".
     That is, all applications must handle the "Unknown" type in every field, unless they intentionally make the decision not to.

   - A third approach would be to automatically filter out unrecognized node types where applicable.
     In the example above, the original client would simply not be able to observe that there are Image nodes in the canvas field - the field would appear shorter than it does to the upgraded clients if there are images in it.
     This might be appropriate for sequence fields, but would not work for required fields because a required field must not appear empty.

     > This is one of Noah's off-the-cuff ideas. Whether or not filtering makes sense for optional fields (or at all) is debatable.
     > For example, if there's an Image in an optional field, then as far as the old client is concerned, the field is empty.
     > What happens to the Image if the old client puts a Sticky Note there?
     > Even in the sequence case, if there's an Image between two Sticky Notes and the old client inserts something between the two Sticky Notes, on which side of the Image should it go?

     This strategy could be used in combination with the "Unknown" type - if Unknown is in the field's set of allowed types, then the foreign type will present as an Unknown, otherwise it will be filtered.

1. **Remove an allowed type.**
   This scenario can employ the same strategy as "Add an allowed type" above, namely, the "Unknown" catch-all type.
   The newer schema can simply add the "Unknown" type to the set of allowed types if it doesn't already exist.
   Then the removed type, when present in the document, will present as an "Unknown".

   This does not require the developer to plan ahead - "Unknown" can be added to the new view schema when the type is first removed, rather than having to be added preemptively in the original schema as is the case when adding an allowed type.
   In fact, there's no need to remove the node type from the _stored_ schema at all.
   If we _do_ wish to remove it, it's not sufficient to go through the document and make sure there are no more nodes of that type (recall the person who had no birds).
   So long as an old client exists, it might try to write the removed type into the document, and if the stored schema has already removed that type then it will experience an error.

1. **Change the type of a node.**
   This can be accomplished by removing the old node type from the view schema and adding a new one, according to the processes outlined above.
   Therefore it takes on the drawbacks of both - the "Unknown" type must be added preemptively to the old view schema, and the new client must still be able to deal with nodes of the old type.

   In the event that the developer merely wants to rename the _identifier_ of a node, but otherwise keep the node the same, we can support that with an aliasing feature.
   Specifically, when defining the node in the view schema it can be supplied with both a "view identifier" (the new name) and a "stored identifier" (the existing name).
   The view identifier will show up in the source code when reading/writing the tree, but it will be automatically translated to the legacy stored identifier when reading/writing to the document.

1. **Rename a field key.**
   This can be accomplished via the same technique used to rename node identifiers (see "Change the type of a node") above.
   When defining an expected field in a node schema, both a "view field key" and a "stored field key" may be supplied.

   For example, when one client changes a dog's "nickname" and another client changes the same dog's "name", they're changing the very same field.
   This wouldn't be the case if we had simply added a new "nickname" field and copied the dog's name into it.

1. **Add an expected field to a node type.**
   This scenario is more or less difficult depending on the kind of the field.

   - To add a _required_ field (or more specifically, any field with a multiplicity that does _not_ include zero) to a node without otherwise changing the node, we have a problem.
     This is because the new clients will demand that the field be present for the given node, but older clients will not know that it exists.
     Therefore, new clients will error if they _read_ a dog _before_ its stored schema changes, but old clients will error if they _create_ a dog _after_ its stored schema changes.

     > Notably, old clients are only in danger if they _write_ to the document.
     > After the stored schema has introduced the new field, clients with the old view schema could be permitted to view the document in a "read only" mode.
     > They simply won't see the new field.
     > In fact, is there any reason why an old client shouldn't be able to change Bowser's name?
     > It needn't do anything at all to the "doesBark" field to do so.
     > On the other hand, what value is it going to put in the "doesBark" field of a brand new dog?

     If there's a sensible default for the new field, we might be able to supply it on behalf of the old client, and likewise supply it to the new client when it reads an old dog.
     However, the fact that we don't know whether or not Bowser barks doesn't mean that he doesn't bark.
     Even if we do a staged rollout, we still have to decide what to do about all the existing dogs.

     One way around this is to introduce an entirely new node type that is the same as the old node type but also has the new field - e.g. replace "Dog" with "Dog2" that has a "doesBark" field.
     Then, the developer can use the strategies outlined above (see "Change the type of a node") to migrate from "Dog" to "Dog2".
     However, this may not be a very satisfying resolution because old clients will see "Dog2" as "Unknown" and e.g. will not be able to read or write the "name" field of a "Dog2", even though it has the same meaning as it does in "Dog".
     Additionally, if we wish to convert all "Dog" nodes to "Dog2" nodes, we'll have to keep doing so at least until the old clients stop creating "Dog" nodes.
     And if we replace Bowser with a new "Dog2" node, what happens to a reference to the original "Dog" node elsewhere in the tree?
     Giving the new dog the same name doesn't make it the same node.

   - To add an _optional_ or _sequence_ field (or any field with a multiplicity that _does_ include zero), there is an additional escape hatch.
     Since the field can tolerate being empty, it is (potentially) acceptable if a client which is not aware of the field does not populate it.
     For example, "doesBark" can be added as an optional field to "Dog" in the stored schema without requiring a staged rollout migration, provided the old view schema already tolerates unknown optional fields.
     This is because clients with the new view schema will read and write the new field, but clients with the old view schema can ignore it entirely.
     Old clients will never populate it, but that's okay because new clients handle its absence.

     One danger to this approach is if an old client attempts to _copy_ a node with a new optional field that is invisible to the client.
     Had this copy occurred on a client with the new view schema, the copy would include the optional field, but since the copy occurred on the old client, the client didn't know to also copy the new field.
     Depending on the application scenario, this could be interpreted as data loss.
     Therefore, whether or not to tolerate new optional fields in this way ought to be a policy choice for the application.
     Note that there's a difference here between copying the node itself (including all of its fields) and creating a new node and copying over each of the fields that the application knows about.

1. **Remove an expected field from a node type.**
   This is the inverse of adding an expected field (see above) and has similar properties, but some things are easier.

   If a required field is removed from the view schema but not the stored schema, then it's the _new_ client that can read the document but can't create a dog.
   If the field is also removed from the stored schema, then what happens when an _old_ client tries to read it?

   If instead the entire node is replaced ("Dog" -> "Dog2"), then all the same caveats apply as when using this strategy to add an expected field.
   Old clients will not be able to interact with the individual fields of a "Dog2" node, even if they know about them in the context of a "Dog" node.

   If removing an optional/sequence/multiplicity-includes-zero field from the view schema, no staged rollout is necessarily required.
   Old clients tolerate the field being empty and therefore it is safe for new clients to leave it unpopulated.
   The new clients must, of course, tolerate the field being populated by old clients.
   There's no need to remove the field from the stored schema of an existing document in order to accomplish this.

1. **Change the kind of a field.**
   For example, suppose we used to _require_ that a dog have a name and now we'd like to make it optional.
   The old client can continue to give every dog a name, but what happens when it encounters a dog without one?
   Conversely, the new client can read the name of every dog in an old document, but it can't remove a dog's name until the stored schema has been changed.

   We might think of changing the kind of a field as removing the expected field and adding a new one of the desired kind under the same key.
   However, as we saw in the [discussion of adapters](#adapters), even if we can convert the data in the field, we still have to consider what happens to concurrent edits to that field.
   Directly changing the concurrent merge resolution behavior of a field is unlikely to be a common scenario and it's probably not worth having a special API or mechanism to do it more directly (if one is even possible).

## Modern SharedTree Schema

We've already seen how SharedTree [restricts the Intentional model](#where-the-javascript-api-fits) to make the library more conventional in a JavaScript environment.
Which of the [changes](#the-evolution-of-schema) described above are applicable to the various kinds of nodes?

1. **Object Node:**
   Any of the changes described above are applicable to object nodes, with the restriction that the fields of an object node can't be sequence fields.
   For example, adding an optional field containing an array node to an object node isn't quite the same thing as adding a sequence field to it.
   An old client that creates a new object will leave the optional field empty - it won't put an empty array in it.

2. **Array Node:**
   Because they don't allow arbitrary fields, the only changes that can be made to an array node schema, of the kinds listed above, are to the types allowed in the array (or the type identifier of the array node, if it was user-defined).

3. **Map Node:**
   The values of a given map node are constrained to a particular set of node types by the developer.
   Therefore, like array nodes, the only change that a map node might undergo, of the kinds listed above, is to the node type(s) of its values (or the map node's type identifier).
   The same goes for record nodes.

Whether a node is an object node, array node or map node is a property of the node in the SharedTree schema.
Therefore there is an additional kind of change that can be made to a SharedTree schema - the transition of a node from one of these types to another.
For example, could we convert a map node to an object node, or vice versa?

Recall that we can think of a map node as an object node with an optional field under every possible field key.
Suppose that we have an object node with optional string fields "dog" and "cat".
We could certainly represent `{ dog: "Bowser" }` with either this object node or a map node with string values.
However, what happens when a client using the map node puts something under the key "spider"?
The fact that all of the fields of the object node are optional doesn't mean that it allows a field under every possible key.
Conversely, if we're willing to change the stored schema to allow all of those keys, the fact that the object node used to _require_ a "dog" field needn't prevent us from representing all of the existing objects as maps.

### SharedTree Schema Adapters

A library for authoring [schema adapters](#adapters) could allow convenient and idiomatic use of adapters for customers that need them for migration.
The [older adapter design](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/docs/main/stored-and-view-schema.md#schema-migration-examples) and [commented-out experiment](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/test/feature-libraries/modular-schema/schemaEvolutionExamples.spec.ts#L2679-L2718) describe possibilities, not a shipped general-purpose adapter system.

### Where SharedTree draws the line today

The implementation notes below refer to [Fluid Framework on December 15, 2026](https://github.com/microsoft/FluidFramework/tree/bf665ecc043f55afdc25459567ba7a9a9bd5a91f).
They describe an implementation of the model, not further axioms of the model.

- **Access and upgrades.** [`canView` checks read/write access together](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/simple-tree/api/tree.ts#L1673-L1725). A failed check does not yield a read-only typed view. `canUpgrade` asks a different question: is there a permitted target that preserves allowed content and works for this view? A successful upgrade can exclude other views. It isn't an arbitrary conversion or a downgrade.
- **Names and metadata.** [`FieldProps.key`](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/simple-tree/fieldSchema.ts#L99-L167) separates property names from stored keys. Client-local `metadata` is not persisted metadata. A retired key can remain in a document's schema even if it has no values.
- **Unknown fields.** `allowUnknownOptionalFields` defaults to `true` across factories as of [3.10](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/RELEASE_NOTES/3.10.0.md#L440-L458). [3.14](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/RELEASE_NOTES/3.14.0.md#L310-L335) added preservation of omitted optional fields through later upgrades. A fresh document created by the reduced view has a different history: an older client may have to add the declaration back before viewing it. [Cloning a node and copying its visible properties](https://fluidframework.com/docs/data-structures/tree/schema-evolution/#removing-optional-fields-and-rolling-back-code) are not equivalent.
- **Known future types versus unknown types.** [`staged()`](https://fluidframework.com/docs/data-structures/tree/schema-evolution/allowed-types-rollout) (beta) and [`stagedOptional()`](https://fluidframework.com/docs/data-structures/tree/schema-evolution/testing-schema-upgrades#testing-staged-optional-fields) (alpha) prepare a client for a _specific_ future change. An upgrade flag controls what the client enables, not what it can write where already enabled. [`ExtensibleUnionNode`](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/extensibleUnionNode.ts#L25-L70) (beta) instead uses a wrapper with optional members. An unknown member appears as `undefined` through the wrapper, not as a general-purpose `Unknown` node.
- **Diagnostics.** [3.17's `toleratedDiscrepancies`](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/RELEASE_NOTES/3.17.0.md#schema-compatibility-reports-differences-that-do-not-prevent-viewing-or-upgrading-28894) (beta) distinguishes differences the view tolerates from ones that prevent access. Reporting a difference doesn't make it safe.
- **Representations.** The compatibility tests distinguish [object to map](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/test/simple-tree/api/schemaCompatibilityTester.spec.ts#L2007-L2026) from [map to object](https://github.com/microsoft/FluidFramework/blob/bf665ecc043f55afdc25459567ba7a9a9bd5a91f/packages/dds/tree/src/test/simple-tree/api/schemaCompatibilityTester.spec.ts#L1337-L1359).

## Appendix A: Shortcut Matrix

This table enumerates the kinds of [changes](#the-evolution-of-schema) to a SharedTree application schema that developers are expected to make and the [shortcuts](#schema-change-shortcuts) that might be used to accomplish them without resorting to a [staged rollout migration](#migration).
For each, it lists in what ways the change would be compatible with clients using the old or the new schema, assuming the mechanism in question were available.
Only the last column describes what SharedTree actually supports.

- **A** is the old stored representation. **B** is the representation proposed for coexistence. **Keep** means B retains A's storage rules, even where the new view hides something. **Change** means the rules differ. It does _not_ assert that A can be upgraded in place.
- **Old reads/writes B** asks about the old client on the proposed representation. **New reads/writes A** asks about the new client on an _unchanged_ historical document. Neither side gets a free conversion first. A new writer may need to change the stored schema even when the new reader could make sense of every old value.
- **✅ Yes** means the operation works across the full stated domain. **🟡 Part** means the mechanism gives a useful but incomplete view (a projection or placeholder), or permits only some edits. **❌ No** means there's no such fallback for the affected value. **Open** marks an unresolved design question. A write result concerns the edits themselves, given a target; it doesn't imply that the writer could read that target.
- For writes, assume precise edits that preserve unrelated, hidden content. **✅ Yes** includes creating instances of the writer's own types; it doesn't grant the ability to invent unknown values. A copy that promises fidelity must also preserve hidden content. Unless stated otherwise, keys, identities, meanings and merge rules stay fixed.

For example, in the required-to-optional row an old writer can still supply a name (✅) even though its reader can't display every nameless dog (❌).
A new reader can display every old dog (✅), but its writer can't clear the name in A (🟡).
Today's typed view does not expose those four permissions separately.

| Change | Notes | Old reads B | Old writes B | New reads A | New writes A | Storage | Current support (12/15/2026) |
| --- | --- | :---: | :---: | :---: | :---: | --- | --- |
| Change local metadata | Suppose we change the description of the "name" field in the view schema. That description was never written to the document in the first place. | ✅ | ✅ | ✅ | ✅ | Keep | Supported for client-local metadata. |
| Rename a property | The new client supplies "name" as the stored key for its "nickname" property. When either client renames Bowser, it's editing the very same field. | ✅ | ✅ | ✅ | ✅ | Keep | Supported by `FieldProps.key`. |
| Rename a type in source | We can rename the TypeScript class from `Dog` to `Dawg` without changing the scope or the name we supplied to the schema factory. | ✅ | ✅ | ✅ | ✅ | Keep | Supported. |
| Give a type a different view identifier | What if we also want the new client to see `Dawg` when it asks for Bowser's type identifier? We'd need an alias that translates between `Dawg` and the stored identifier `Dog`. | ✅ | ✅ | ✅ | ✅ | Keep | No general identifier alias. Changing the stored identifier is breaking. |
| Replace a stored key or type identifier outright | Suppose one client requires a field called "name" and the other requires "nickname". Without an alias, neither supplies the field the other expects. | ❌ | ❌ | ❌ | ❌ | Change | Not a supported rename. Copying data once doesn't synchronize edits. |
| Reuse a retired key for an incompatible value | Even if no dog has a name at the moment, an old client might still write a string under "name" where the new client expects an array. | ❌ | ❌ | ❌ | ❌ | Change | Rejected even if the field is currently empty. |
| Add an allowed type, including at the root | If we used to allow only dogs and now allow cats as well, the old client can still add a dog. But what will it do when it encounters a cat? | ❌ | ✅ | ✅ | 🟡 | Change | Widening can upgrade A. The unprepared old view rejects B. |
| Add an allowed type known in advance | We can teach the old client how to read a cat _before_ we allow anybody to put one in the document. Neither client can add a cat to A. | ✅ | ✅ | ✅ | 🟡 | Change | Beta `staged()` prepares that intermediate client. |
| Add an unforeseen type | The old client must _preemptively_ include "Unknown" in its view schema. It needn't know what an Image is to move the gray box representing it. | 🟡 | ✅ | ✅ | 🟡 | Change | Beta `ExtensibleUnionNode` approximates this with a preexisting wrapper. |
| Filter unknown sequence children | Suppose the old client doesn't see the Image between two Sticky Notes. If it inserts a third note between them, on which side of the Image should it go? | 🟡 | Open | ✅ | 🟡 | Change | Research idea. Cannot hide the sole required child this way. |
| Stop interpreting an allowed type | This time it's the _new_ client that needs "Unknown". We can add it when we stop displaying Images, since old clients can still put Images in the document. | ✅ | ✅ | 🟡 | ✅ | Keep | No general opaque fallback for an ordinary union. Retaining type support is different from deleting it. |
| Forbid a formerly allowed type | The old client might still try to add a bird to B. Conversely, the new client might encounter a bird that somebody already added to A. | ✅ | 🟡 | ❌ | ✅ | Change | Existing allowed types cannot be narrowed away by a normal upgrade. |
| Replace `Dog` with `Dog2` alongside old data | B allows both types. If each client sees the other's dogs as "Unknown", neither can read those dogs' names, even though the "name" field hasn't changed! | 🟡 | ✅ | 🟡 | 🟡 | Change | Staging the addition is possible. Automatic conversion and identity preservation are not supplied. |
| Cancel a never-enabled type | We taught the application about birds but never allowed them in any stored schema. That's different from allowing birds and simply not having added one yet. | ✅ | ✅ | ✅ | ✅ | Keep | Supported for a never-enabled staged declaration, not an enabled but unused one. |
| Add an optional field to a closed object | Making "doesBark" optional means the old client needn't supply it. It doesn't mean that client knows what to do when it encounters the field. | ❌ | ✅ | ✅ | 🟡 | Change | A strict old view rejects B. Enabling tolerance only in the new client doesn't help. |
| Add an optional field to a tolerant object | The old client must _already_ tolerate unknown optional fields on `Dog`. It can then ignore "doesBark" on existing dogs and leave it empty on new ones. | 🟡 | ✅ | ✅ | 🟡 | Change | Supported with tolerance. The new typed view needs an upgrade on A. |
| Hide an optional field | The _new_ client can ignore "doesBark" without removing it from the document. If an old client recorded that Bowser barks, it can still read that answer. | ✅ | ✅ | 🟡 | ✅ | Keep | Supported with tolerance. Later upgrades retain it in 3.14 and above. |
| Omit the same field from newly created documents | As far as the old client is concerned, a dog without "doesBark" is perfectly valid. But where can it write the answer if B doesn't even allow the field? | ✅ | 🟡 | 🟡 | ✅ | Change | Old clients must add the field by upgrading fresh B documents. This does not shrink existing A documents. |
| Restore a hidden optional field | If we start declaring "doesBark" again under the same key and with the same type, we can read the answer we stored before we hid it. | 🟡 | ✅ | ✅ | ✅ | Keep | Direct on retained documents. On a fresh document without that key this is an addition. |
| Add a sequence field | Suppose we give dogs a sequence of nicknames. An old client can ignore the field and still create a dog, since the sequence can be empty. | 🟡 | ✅ | ✅ | 🟡 | Change | Conceptual field case. An optional array property also introduces an array node. |
| Hide a sequence field | The new client needn't give a dog any nicknames. If it changes Bowser's name, though, it must leave his existing nicknames alone. | ✅ | ✅ | 🟡 | ✅ | Keep | No arbitrary sequence-valued object property in the typed API. |
| Add a required field | The old client can change Bowser's name without touching "doesBark". But what value is it going to supply for a brand new dog? | 🟡 | 🟡 | ❌ | 🟡 | Change | Blocked in place. The old typed view doesn't get partial access to B. |
| Hide a required field | Now it's the _new_ client that doesn't know about "doesBark". It can rename Bowser, but the stored schema still demands an answer for every dog it creates. | ✅ | ✅ | 🟡 | 🟡 | Keep | Unknown optional field support does not cover required fields. |
| Remove a required field from storage | The old client expects every dog to have a "doesBark" field. In B it can neither find the field on Bowser nor supply it for a new dog. | ❌ | 🟡 | 🟡 | 🟡 | Change | Blocked in place. Hiding the field and erasing it are different operations. |
| Make a required field optional | The old client can go on naming every dog it creates. What happens when it tries to read the name of a dog that hasn't been named yet? | ❌ | ✅ | ✅ | 🟡 | Change | Relaxation can be staged with alpha `stagedOptional()`. |
| Make an optional field required | The old client can no longer clear Bowser's name in B. Conversely, what name is the new client going to read for an unnamed dog in A? | ✅ | 🟡 | ❌ | ✅ | Change | Not a safe narrowing. An old client's possible relaxation of B doesn't fix the new reader on A. |
| Expose a required value over an optional field | We could return `false` when "doesBark" is absent, provided that an empty field means "he doesn't bark" and not "we don't know". | ✅ | ✅ | ✅ | ✅ | Keep | Application-level derived value, not a stored requirement. Construction defaults alone don't adapt old data. |
| Change a singleton to a list | It's easy enough to present Bowser's one name as a list of length one. But how do we write both "Bowser" and "Fido" back to the old field? | ❌ | 🟡 | ✅ | 🟡 | Change | No general edit adapter. Concurrent assignments need not mean sequence insertions. |
| Change merge behavior at the same key | Both clients can read the same list of names. If they each give an unnamed dog a name at the same time, should the dog end up with one name or two? | ✅ | Open | ✅ | Open | Change | Shape compatibility alone is insufficient. |
| Object to map | The map can hold every value of the object's "dog" and "cat" fields. The old client must be able to ignore any additional keys, e.g. "spider". | 🟡 | ✅ | ✅ | 🟡 | Change | A compatible map can upgrade the object, not directly view it. Old object views reject the map. |
| Map to object | Even if every field on the object is optional, what happens when the old client tries to add a "spider" entry and the object only allows "dog" and "cat"? | ✅ | 🟡 | 🟡 | ✅ | Change | Map-to-object upgrade is rejected, even with optional properties. |
| Present the same keyed data as either interface | If both clients allow the same keys, values and edits, why should it matter whether one reads `names.dog` and the other calls `names.get("dog")`? | ✅ | ✅ | ✅ | ✅ | Keep | Map and record share a stored model. This is not a general map/object alias. |
