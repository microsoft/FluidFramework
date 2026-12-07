---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Schema compatibility reports differences that do not prevent viewing

The new [`SchemaCompatibilityStatusBeta.toleratedDiscrepancies`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#tolerateddiscrepancies-propertysignature) property lists the differences between the view schema and the stored schema that do not prevent viewing.
Examples are a staged node type, a staged optional field, and an unknown optional field.
[`SchemaCompatibilityStatusBeta.discrepancies`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#discrepancies-propertysignature) does not change: it lists only the differences that prevent viewing.

#### Example

A document has a `Person` with an optional `nickname` field.
The view does not declare `nickname`, but allows unknown optional fields:

```typescript
const sf = new SchemaFactoryBeta("com.example");
class Person extends sf.object(
	"Person",
	{ name: sf.string },
	{ allowUnknownOptionalFields: true },
) {}

const view = asBeta(tree.viewWith(new TreeViewConfiguration({ schema: Person })));
const { discrepancies, toleratedDiscrepancies } = view.compatibility;
// `discrepancies` is undefined: no difference prevents viewing.
// `toleratedDiscrepancies` has one entry for the `nickname` field:
// [{
//   mismatch: "fieldKind",
//   location: { nodeType: "com.example.Person", fieldKey: "nickname" },
//   view: "Forbidden",
//   stored: "Optional",
//   reason: 'Can view field "nickname" of node type "com.example.Person": the view permits no children, but the stored schema permits zero or one child.',
// }]
```
