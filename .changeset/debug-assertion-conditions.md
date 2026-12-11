---
"@fluidframework/core-utils": minor
"__section": other
---
Disable Fluid's internal debug checks in production independently of minification

The package condition now determines whether Fluid runs its internal debug assertions and other development-only checks.
Previously, production builds relied on the optimizer to disable these checks.

| Build | Before | Now |
| --- | --- | --- |
| Development, unminified | Run | Run |
| Development, minified | Could be disabled by the optimizer | Run |
| Production, unminified | Run | Disabled |
| Production, minified | Normally disabled by the optimizer | Disabled regardless of optimization |

Plain Node.js still runs debug checks by default. To disable them, use `node --conditions=production`; setting `NODE_ENV=production` alone does not select that condition.
The `production` condition takes precedence over `node`. Resolvers that select neither `development` nor `node` use the production fallback.

Disabled checks do not run. Whether their code is also removed from the bundle depends on the optimizer.
Ordinary assertions still enforce their conditions in every build.
