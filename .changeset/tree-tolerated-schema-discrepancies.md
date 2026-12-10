---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Schema compatibility reports differences that do not prevent viewing or upgrading

The new [`SchemaCompatibilityStatusBeta.toleratedDiscrepancies`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#tolerateddiscrepancies-propertysignature) property lists the differences between the view schema and the stored schema that do not prevent viewing or upgrading.
Examples are a [staged node type](https://fluidframework.com/docs/api/fluid-framework/schemafactorybeta-class#staged-property), a [staged optional field](https://fluidframework.com/docs/api/fluid-framework/schemafactoryalpha-class#stagedoptional-property), and an [unknown optional field](https://fluidframework.com/docs/api/fluid-framework/objectschemaoptions-interface#allowunknownoptionalfields-propertysignature).
[`SchemaCompatibilityStatusBeta.view`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#view-propertysignature) and [`SchemaCompatibilityStatusBeta.upgrade`](https://fluidframework.com/docs/api/fluid-framework/schemacompatibilitystatusbeta-interface#upgrade-propertysignature) do not change: their `incompatibilities` list only the differences that prevent viewing or upgrading.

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
const { compatibility } = view;
// `compatibility.view.isCompatible` is true: no difference prevents viewing.
// `compatibility.toleratedDiscrepancies` has one entry for the `nickname` field:
// [{
//   mismatch: "fieldKind",
//   location: { nodeType: "com.example.Person", fieldKey: "nickname" },
//   view: "Forbidden",
//   stored: "Optional",
//   reason: 'Can view field "nickname" of node type "com.example.Person": the view permits no children, but the stored schema permits zero or one child.',
// }]
```
