---
"@fluidframework/core-utils": minor
"__section": other
---
Disable production debug checks independently of minification

The package condition now determines whether `debugAssert` evaluates its predicate and `skipInProduction` runs its callback.
Previously, production builds relied on the optimizer to disable these checks.

| Build | Before | Now |
| --- | --- | --- |
| Development, unminified | Run | Run |
| Development, minified | Could be disabled by the optimizer | Run |
| Production, unminified | Run | Disabled |
| Production, minified | Normally disabled by the optimizer | Disabled regardless of optimization |

Plain Node.js still runs debug checks by default. To disable them, use `node --conditions=production`; setting `NODE_ENV=production` alone does not select that condition.
The `production` condition takes precedence over `node`. Resolvers that select neither `development` nor `node` use the production fallback.

Disabling a check prevents its callback from running. Whether the callback's code is also removed from the bundle depends on the optimizer.
Ordinary assertions still enforce their conditions in every build.
