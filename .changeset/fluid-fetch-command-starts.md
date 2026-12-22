---
"@fluid-tools/fetch-tool": minor
"__section": fix
---
The fluid-fetch command starts again

Every `fluid-fetch` call failed with "ReferenceError: require is not defined in ES module scope" before it read its options.
The command now loads the ES module build of the package.
