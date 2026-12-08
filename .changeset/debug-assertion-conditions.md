---
"@fluidframework/core-utils": minor
"__section": other
---
Omit debug assertions from production bundles without disabling them in minified development builds

Debug checks run when the package resolver selects `development` or plain `node`.
The `production` condition takes precedence, and resolvers that match none of these conditions get the production no-op.
This lets minifiers discard debug predicates without extra configuration. Ordinary assertions still run in either mode.
