---
"@fluidframework/tree": minor
"__section": tree
---
Reduce repeated SharedTree property-read work after edits

SharedTree reuses known cursor positions when reading cached nodes and reads object properties without creating intermediate field wrappers.
These changes reduce internal traversal work for ordinary object-property and array-index access without changing the application API.
