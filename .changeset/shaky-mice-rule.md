---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Open SharedTree views without knowing every stored type

The alpha `SchemaFactoryAlpha.unknown` symbol lets views read types absent from their view schema while preserving application classes for known types.
The alpha `generateSchemaFromSimpleSchema` utility can also reuse known application schemas when generating schemas explicitly.
See [Unknown Type Support](https://fluidframework.com/docs/data-structures/tree/schema-evolution/unknown-types) for examples, write restrictions, and rollout guidance.
