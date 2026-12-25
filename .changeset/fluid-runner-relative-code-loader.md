---
"@fluidframework/fluid-runner": minor
"__section": fix
---
Resolve a relative codeLoader path from the working directory in fluid-runner

The `--codeLoader` option of `fluid-runner exportFile` now accepts a path relative to the working directory, like the other path options.
Previously, such a path was only read as a package name or as a path relative to the installed module, so the command failed with "Unexpected error" when nothing was found there.
That lookup still comes first, and the file in the working directory is used when it finds nothing.
