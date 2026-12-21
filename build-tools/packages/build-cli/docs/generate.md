`flub generate`
===============

Generate commands are used to create/update code, docs, readmes, etc.

* [`flub generate assertTags`](#flub-generate-asserttags)
* [`flub generate buildVersion`](#flub-generate-buildversion)
* [`flub generate bundleAnalysisRepo`](#flub-generate-bundleanalysisrepo)
* [`flub generate bundleAnalysisReposWithComparison`](#flub-generate-bundleanalysisreposwithcomparison)
* [`flub generate bundleStats`](#flub-generate-bundlestats)
* [`flub generate changelog`](#flub-generate-changelog)
* [`flub generate changeset`](#flub-generate-changeset)
* [`flub generate compatLayerGeneration`](#flub-generate-compatlayergeneration)
* [`flub generate entrypoints`](#flub-generate-entrypoints)
* [`flub generate entrypointSources`](#flub-generate-entrypointsources)
* [`flub generate node10Entrypoints`](#flub-generate-node10entrypoints)
* [`flub generate packlist`](#flub-generate-packlist)
* [`flub generate releaseNotes`](#flub-generate-releasenotes)
* [`flub generate typetests`](#flub-generate-typetests)
* [`flub generate upcoming`](#flub-generate-upcoming)

## `flub generate assertTags`

Tags asserts by replacing their message with a unique numerical value.

```
USAGE
  $ flub generate assertTags [-v | --quiet] [--disableConfig] [--validate] [--requireTagged] [--concurrency <value>]
    [--branch <value> [--changed | [--all | --dir <value>... | --packages | -g
    client|server|azure|build-tools|gitrest|historian|all... | --releaseGroupRoot
    client|server|azure|build-tools|gitrest|historian|all...]]] [--private] [--scope <value>... | --skipScope
    <value>...]

FLAGS
  --concurrency=<value>  [default: 25] The number of tasks to execute concurrently.
  --requireTagged        Error if changes would be made instead of making them.
  --validate             Validate that asserts are well-formed such that future tagging will not fail.

PACKAGE SELECTION FLAGS
  -g, --releaseGroup=<option>...      Run on all child packages within the specified release groups. This does not
                                      include release group root packages. To include those, use the --releaseGroupRoot
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>
      --all                           Run on all packages and release groups. Cannot be used with --dir, --packages,
                                      --releaseGroup, or --releaseGroupRoot.
      --branch=<value>                [default: main] Select only packages that have been changed when compared to this
                                      base branch. Can only be used with --changed.
      --changed                       Select packages that have changed when compared to a base branch. Use the --branch
                                      option to specify a different base branch. Cannot be used with --all.
      --dir=<value>...                Run on the package in this directory. Cannot be used with --all.
      --packages                      Run on all independent packages in the repo. Cannot be used with --all.
      --releaseGroupRoot=<option>...  Run on the root package of the specified release groups. This does not include any
                                      child packages within the release group. To include those, use the --releaseGroup
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

TESTING FLAGS
  --disableConfig  Disable filtering based on the fluid-build config in the repo. Useful for testing.

PACKAGE FILTER FLAGS
  --[no-]private          Only include private packages. Use --no-private to exclude private packages instead.
  --scope=<value>...      Package scopes to filter to. If provided, only packages whose scope matches the flag will be
                          included. Cannot be used with --skipScope.
  --skipScope=<value>...  Package scopes to filter out. If provided, packages whose scope matches the flag will be
                          excluded. Cannot be used with --scope.

DESCRIPTION
  Tags asserts by replacing their message with a unique numerical value.

  Tagged asserts are smaller because the message string is not included, and they're easier to aggregate for telemetry
  purposes.
  Which functions and which of their augments get tagging depends on the configuration which is specified in the package
  being tagged.
  Configuration is searched by walking from each package's directory up to its parents recursively looking for the first
  file matching one of ["assertTagging.config.mjs"].
  The format of the configuration is specified by the "AssertTaggingPackageConfig" type.
```

_See code: [src/commands/generate/assertTags.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/assertTags.ts)_

## `flub generate buildVersion`

This command is used to compute the version number of Fluid packages. The release version number is based on what's in the release group root package.json. The CI pipeline will supply the build number and branch to determine the prerelease suffix if it is not a tagged build.

```
USAGE
  $ flub generate buildVersion --build <value> [-v | --quiet] [--testBuild <value>] [--release release|prerelease|none]
    [--patch <value>] [--base <value>] [--tag <value>] [-i <value>] [--packageTypes none|alpha|beta|public|untrimmed]

FLAGS
  -i, --includeInternalVersions=<value>  [env: VERSION_INCLUDE_INTERNAL_VERSIONS] Include Fluid internal versions.
      --base=<value>                     The base version. This will be read from package.json if not provided.
      --build=<value>                    (required) [env: VERSION_BUILDNUMBER] The CI build number.
      --packageTypes=<option>            [default: none, env: PACKAGE_TYPES_FIELD] If provided, the version generated
                                         will include extra strings based on the TypeScript types that are expected to
                                         be used. This flag should only be used in the Fluid Framework CI pipeline.
                                         <options: none|alpha|beta|public|untrimmed>
      --patch=<value>                    [env: VERSION_PATCH] Indicates the build should use "simple patch versioning"
                                         where the value of the --build flag is used as the patch version.
      --release=<option>                 [env: VERSION_RELEASE] Indicates the build is a release build.
                                         <options: release|prerelease|none>
      --tag=<value>                      [env: VERSION_TAGNAME] The tag name to use.
      --testBuild=<value>                [env: TEST_BUILD] Indicates the build is a test build.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  This command is used to compute the version number of Fluid packages. The release version number is based on what's in
  the release group root package.json. The CI pipeline will supply the build number and branch to determine the
  prerelease suffix if it is not a tagged build.

EXAMPLES
  $ flub generate buildVersion
```

_See code: [src/commands/generate/buildVersion.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/buildVersion.ts)_

## `flub generate bundleAnalysisRepo`

Build and collect a bundle, either from the outer enlistment (local mode) or from a separate inner enlistment checked out to a specific revision (revision mode). The outer repo's working tree, branch, and stash are never modified.

```
USAGE
  $ flub generate bundleAnalysisRepo [-v | --quiet] [--revision <value> | --merge-base <value>] [--package-dir <value>]
    [--webpack-dir <value>]

FLAGS
  --merge-base=<value>   Collect a bundle for the merge-base of HEAD and this committish (the fork point). Selects
                         revision mode and is mutually exclusive with --revision. Also used as the label (the
                         subdirectory name the bundle's stats are saved under).
  --package-dir=<value>  [default: .] Package root whose 'build:compile' is run to compile the package and its
                         dependencies.
  --revision=<value>     Collect a bundle for this committish (branch, tag, commit SHA, or any committish like HEAD~2),
                         resolved as-is via 'git rev-parse'. Selects revision mode and is mutually exclusive with
                         --merge-base; omit both to collect the local working tree. Also used as the label (the
                         subdirectory name the bundle's stats are saved under).
  --webpack-dir=<value>  Directory whose 'webpack' build is run and whose analyzer.json is collected. Defaults to
                         --package-dir. Set this when the webpack config lives in a different directory than the package
                         being compiled (e.g. a scenario subdirectory that reuses its parent package's compiled output).
                         The collected stats are saved under this directory's compareBundlesOutput.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Build and collect a bundle, either from the outer enlistment (local mode) or from a separate inner enlistment checked
  out to a specific revision (revision mode). The outer repo's working tree, branch, and stash are never modified.

  To learn more see the detailed documentation at
  https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/docs/bundleAnalysisRepoDetails.md

EXAMPLES
  $ flub generate bundleAnalysisRepo

  $ flub generate bundleAnalysisRepo --revision main

  $ flub generate bundleAnalysisRepo --merge-base main

  $ flub generate bundleAnalysisRepo --revision client_v2.100.0
```

_See code: [src/commands/generate/bundleAnalysisRepo.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/bundleAnalysisRepo.ts)_

## `flub generate bundleAnalysisReposWithComparison`

Collect the local bundle and the base-revision (merge-base) bundle, then compare them. The outer repo's working tree, branch, and stash are never modified.

```
USAGE
  $ flub generate bundleAnalysisReposWithComparison [-v | --quiet] [--base-revision <value>] [--exact-base] [--package-dir <value>]
    [--webpack-dir <value>] [--keep-base-repo]

FLAGS
  --base-revision=<value>
      Revision to use as the comparison baseline (branch, tag, or commit SHA). The actual base used is the merge-base of
      HEAD and this revision (the fork point), so worktree-based setups where 'main' is in an unusual location still
      produce the expected comparison. When omitted, the baseline is auto-detected as the freshest 'main' of a remote
      pointing at microsoft/FluidFramework — the local 'main' is not used, since it may be stale. An explicit value
      (including 'main') is always honored as given. Pass --exact-base to use the revision as-is instead.

  --exact-base
      Use --base-revision exactly as given (resolved via 'git rev-parse') instead of taking the merge-base with HEAD.
      Useful for comparing the working tree against a specific commit, e.g. the current commit's parent.

  --keep-base-repo
      For debugging only: keep the inner base-repo clone after collecting the base bundle. By default the inner repo is
      deleted once stats are saved, since it can be re-created cheaply via shallow clone on the next run. Pass this flag
      to inspect the inner repo's working tree or build output (e.g. when a build is failing inside the inner repo).

  --package-dir=<value>
      [default: .] Package root whose 'build:compile' is run to compile the package and its dependencies.

  --webpack-dir=<value>
      Directory whose 'webpack' build is run and compared. Defaults to --package-dir. Set this when the webpack config
      lives in a different directory than the package being compiled (e.g. a scenario subdirectory). The comparison
      reports are written under this directory's compareBundlesOutput.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Collect the local bundle and the base-revision (merge-base) bundle, then compare them. The outer repo's working tree,
  branch, and stash are never modified.

  To learn more see the detailed documentation at
  https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/docs/bundleAnalysisRepoDetails.md

EXAMPLES
  $ flub generate bundleAnalysisReposWithComparison

  $ flub generate bundleAnalysisReposWithComparison --base-revision main

  $ flub generate bundleAnalysisReposWithComparison --base-revision client_v2.100.0

  $ flub generate bundleAnalysisReposWithComparison --base-revision 18062854f25 --exact-base

  $ flub generate bundleAnalysisReposWithComparison --keep-base-repo
```

_See code: [src/commands/generate/bundleAnalysisReposWithComparison.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/bundleAnalysisReposWithComparison.ts)_

## `flub generate bundleStats`

Find all bundle analysis artifacts and copy them into a central location to upload as build artifacts for later consumption

```
USAGE
  $ flub generate bundleStats [-v | --quiet] [--smallestAssetSize <value>]

FLAGS
  --smallestAssetSize=<value>  [default: 100] The smallest asset size in bytes to consider correct. Adjust when testing
                               for assets that are smaller.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Find all bundle analysis artifacts and copy them into a central location to upload as build artifacts for later
  consumption
```

_See code: [src/commands/generate/bundleStats.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/bundleStats.ts)_

## `flub generate changelog`

Generate a changelog for packages based on changesets. Note that this process deletes the changeset files!

```
USAGE
  $ flub generate changelog -g <value> [-v | --quiet] [--version <value>]

FLAGS
  -g, --releaseGroup=<value>  (required) The name of a release group.
      --version=<value>       The version for which to generate the changelog. If this is not provided, the version of
                              the package according to package.json will be used.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Generate a changelog for packages based on changesets. Note that this process deletes the changeset files!

ALIASES
  $ flub generate changelog

EXAMPLES
  Generate changelogs for the client release group.

    $ flub generate changelog --releaseGroup client
```

## `flub generate changeset`

Generates a new changeset file. You will be prompted to select the packages affected by this change. You can also create an empty changeset to include with this change that can be updated later.

```
USAGE
  $ flub generate changeset [--json] [-v | --quiet] [-b <value>] [--empty -g
    client|server|azure|build-tools|gitrest|historian] [--all] [--uiMode default|simple]

FLAGS
  -b, --branch=<value>         [default: main] The branch to compare the current changes against. The current changes
                               will be compared with this branch to populate the list of changed packages. You must have
                               a valid remote pointing to the microsoft/FluidFramework repo.
  -g, --releaseGroup=<option>  [default: client] Name of a release group.
                               <options: client|server|azure|build-tools|gitrest|historian>
      --all                    Include ALL packages, including examples and other unpublished packages.
      --empty                  Create an empty changeset file. If this flag is used, all other flags are ignored. A new,
                               randomly named changeset file will be created every time --empty is used.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

GLOBAL FLAGS
  --json  Format output as json.

EXPERIMENTAL FLAGS
  --uiMode=<option>  [default: default] Controls the mode in which the interactive UI is displayed. The 'default' mode
                     includes an autocomplete filter to narrow the list of packages. The 'simple' mode does not include
                     the autocomplete filter, but has better UI that may display better in some terminal configurations.
                     This flag is experimental and may change or be removed at any time.
                     <options: default|simple>

ALIASES
  $ flub changeset add

EXAMPLES
  Create an empty changeset using the --empty flag.

    $ flub generate changeset --empty

  Create a changeset interactively. Any package whose contents has changed relative to the 'main' branch will be
  selected by default.

    $ flub generate changeset

  You can compare with a different branch using --branch (-b).

    $ flub generate changeset --branch next

  By default example and private packages are excluded, but they can be included with --all.

    $ flub generate changeset --all
```

_See code: [src/commands/generate/changeset.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/changeset.ts)_

## `flub generate compatLayerGeneration`

Updates the generation of a package for layer compatibility. To opt in a package, add an empty "fluidCompatMetadata" object to its package.json.

```
USAGE
  $ flub generate compatLayerGeneration [-v | --quiet] [--generationDir <value>] [--outFile <value>] [--minimumCompatWindowMonths
    <value>] [--concurrency <value>] [--branch <value> [--changed | [--all | --dir <value>... | --packages | -g
    client|server|azure|build-tools|gitrest|historian|all... | --releaseGroupRoot
    client|server|azure|build-tools|gitrest|historian|all...]]] [--private] [--scope <value>... | --skipScope
    <value>...]

FLAGS
  --concurrency=<value>                [default: 25] The number of tasks to execute concurrently.
  --generationDir=<value>              [default: ./src] The directory where the generation file is located.
  --minimumCompatWindowMonths=<value>  [default: 3] The minimum compatibility window in months that is supported across
                                       all Fluid layers. Must be at least 1
  --outFile=<value>                    [default: layerGenerationState.ts] Output the results to this file.

PACKAGE SELECTION FLAGS
  -g, --releaseGroup=<option>...      Run on all child packages within the specified release groups. This does not
                                      include release group root packages. To include those, use the --releaseGroupRoot
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>
      --all                           Run on all packages and release groups. Cannot be used with --dir, --packages,
                                      --releaseGroup, or --releaseGroupRoot.
      --branch=<value>                [default: main] Select only packages that have been changed when compared to this
                                      base branch. Can only be used with --changed.
      --changed                       Select packages that have changed when compared to a base branch. Use the --branch
                                      option to specify a different base branch. Cannot be used with --all.
      --dir=<value>...                Run on the package in this directory. Cannot be used with --all.
      --packages                      Run on all independent packages in the repo. Cannot be used with --all.
      --releaseGroupRoot=<option>...  Run on the root package of the specified release groups. This does not include any
                                      child packages within the release group. To include those, use the --releaseGroup
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

PACKAGE FILTER FLAGS
  --[no-]private          Only include private packages. Use --no-private to exclude private packages instead.
  --scope=<value>...      Package scopes to filter to. If provided, only packages whose scope matches the flag will be
                          included. Cannot be used with --skipScope.
  --skipScope=<value>...  Package scopes to filter out. If provided, packages whose scope matches the flag will be
                          excluded. Cannot be used with --scope.

DESCRIPTION
  Updates the generation of a package for layer compatibility. To opt in a package, add an empty "fluidCompatMetadata"
  object to its package.json.
```

_See code: [src/commands/generate/compatLayerGeneration.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/compatLayerGeneration.ts)_

## `flub generate entrypoints`

Generates type declaration entrypoints for Fluid Framework API levels (/alpha, /beta. etc.) as found in package.json "exports"

```
USAGE
  $ flub generate entrypoints [-v | --quiet] [--mainEntrypoint <value>] [--resolutionConditions <value>...] [--outDir
    <value>] [--outFilePrefix <value>] [--outFileAlpha <value>] [--outFileBeta <value>] [--outFilePublic <value>]
    [--outFileLegacyAlpha <value>] [--outFileLegacyBeta <value>] [--outFileLegacyPublic <value>] [--outFileSuffix
    <value>] [--node10TypeCompat]

FLAGS
  --mainEntrypoint=<value>           [default: ./src/index.ts] Main entrypoint file containing all untrimmed exports.
  --node10TypeCompat                 Optional generation of Node10 resolution compatible type entrypoints matching
                                     others.
  --outDir=<value>                   [default: ./lib] Directory to emit entrypoint declaration files.
  --outFileAlpha=<value>             [default: alpha] Base file name for alpha entrypoint declaration files. To opt out
                                     of generating this entrypoint, set to `none`.
  --outFileBeta=<value>              [default: beta] Base file name for beta entrypoint declaration files. To opt out of
                                     generating this entrypoint, set to `none`.
  --outFileLegacyAlpha=<value>       Base file name for legacyAlpha entrypoint declaration files. To opt into generating
                                     this entrypoint, set to a value other than `none`.
  --outFileLegacyBeta=<value>        Base file name for legacyBeta entrypoint declaration files. To opt into generating
                                     this entrypoint, set to a value other than `none`.
  --outFileLegacyPublic=<value>      Base file name for legacyPublic entrypoint declaration files. To opt into
                                     generating this entrypoint, set to a value other than `none`.
  --outFilePrefix=<value>            File name prefix for emitting entrypoint declaration files. Pattern of
                                     '{@unscopedPackageName}' within value will be replaced with the unscoped name of
                                     this package.
  --outFilePublic=<value>            [default: public] Base file name for public entrypoint declaration files. To opt
                                     out of generating this entrypoint, set to `none`.
  --outFileSuffix=<value>            [default: .d.ts] File name suffix including extension for emitting entrypoint
                                     declaration files.
  --resolutionConditions=<value>...  [default: ] Import resolution conditions used while resolving imports. If neither
                                     "import" nor "require" are specified, one of those will be inferred based on
                                     mainEntrypoint file extension and package.json "type" field.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Generates type declaration entrypoints for Fluid Framework API levels (/alpha, /beta. etc.) as found in package.json
  "exports"
```

_See code: [src/commands/generate/entrypoints.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/entrypoints.ts)_

## `flub generate entrypointSources`

Generates TypeScript entrypoint sources defined by package.json "exports", with contents determined by API tags.

```
USAGE
  $ flub generate entrypointSources [-v | --quiet] [--mainEntrypoint <value>] [--outDir <value>] [--tsconfigMain <value>]
    [--tsconfigEntrypoints <value>]

FLAGS
  --mainEntrypoint=<value>       [default: ./src/index.ts] Main source file containing all untrimmed exports.
  --outDir=<value>               [default: ./src/entrypoints] Directory to contain the generated entrypoint sources.
  --tsconfigEntrypoints=<value>  TypeScript configuration file for output sources. Defaults to searching for
                                 "<outDir>/tsconfig.json", "./tsconfig.entrypoints.json", then a "tsconfig.json" from
                                 outDir up.
  --tsconfigMain=<value>         TypeScript configuration file for the given mainEntrypoint file. Defaults to searching
                                 from mainEntrypoint directory up for tsconfig.json.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Generates TypeScript entrypoint sources defined by package.json "exports", with contents determined by API tags.

  Exports for any given entrypoint source is determined by the API tags present in its file name, separated by dots,
  hyphens, or underscores. For example "legacy.beta.js" would correspond to the "@legacy @beta" tag set.
```

_See code: [src/commands/generate/entrypointSources.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/entrypointSources.ts)_

## `flub generate node10Entrypoints`

Generates node10 type declaration entrypoints for Fluid Framework API levels (/alpha, /beta, /internal etc.) as found in package.json "exports"

```
USAGE
  $ flub generate node10Entrypoints [-v | --quiet]

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

DESCRIPTION
  Generates node10 type declaration entrypoints for Fluid Framework API levels (/alpha, /beta, /internal etc.) as found
  in package.json "exports"
```

_See code: [src/commands/generate/node10Entrypoints.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/node10Entrypoints.ts)_

## `flub generate packlist`

Outputs a list of files that will be included in a package based on its 'files' property in package.json and any .npmignore files.

```
USAGE
  $ flub generate packlist [-v | --quiet] [--out <value>] [--concurrency <value>] [--branch <value> [--changed | [--all
    | --dir <value>... | --packages | -g client|server|azure|build-tools|gitrest|historian|all... | --releaseGroupRoot
    client|server|azure|build-tools|gitrest|historian|all...]]] [--private] [--scope <value>... | --skipScope
    <value>...]

FLAGS
  --concurrency=<value>  [default: 25] The number of tasks to execute concurrently.
  --out=<value>          [default: packlist.txt] File to output the pack list to. This path is relative to the package
                         whose contents is being listed.

PACKAGE SELECTION FLAGS
  -g, --releaseGroup=<option>...      Run on all child packages within the specified release groups. This does not
                                      include release group root packages. To include those, use the --releaseGroupRoot
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>
      --all                           Run on all packages and release groups. Cannot be used with --dir, --packages,
                                      --releaseGroup, or --releaseGroupRoot.
      --branch=<value>                [default: main] Select only packages that have been changed when compared to this
                                      base branch. Can only be used with --changed.
      --changed                       Select packages that have changed when compared to a base branch. Use the --branch
                                      option to specify a different base branch. Cannot be used with --all.
      --dir=<value>...                Run on the package in this directory. Cannot be used with --all.
      --packages                      Run on all independent packages in the repo. Cannot be used with --all.
      --releaseGroupRoot=<option>...  Run on the root package of the specified release groups. This does not include any
                                      child packages within the release group. To include those, use the --releaseGroup
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

PACKAGE FILTER FLAGS
  --[no-]private          Only include private packages. Use --no-private to exclude private packages instead.
  --scope=<value>...      Package scopes to filter to. If provided, only packages whose scope matches the flag will be
                          included. Cannot be used with --skipScope.
  --skipScope=<value>...  Package scopes to filter out. If provided, packages whose scope matches the flag will be
                          excluded. Cannot be used with --scope.

DESCRIPTION
  Outputs a list of files that will be included in a package based on its 'files' property in package.json and any
  .npmignore files.
```

_See code: [src/commands/generate/packlist.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/packlist.ts)_

## `flub generate releaseNotes`

Generates release notes from individual changeset files.

```
USAGE
  $ flub generate releaseNotes -g client|server|azure|build-tools|gitrest|historian -t major|minor --outFile <value>
    [--json] [-v | --quiet] [--includeUnknown] [--headingLinks] [--excludeH1]

FLAGS
  -g, --releaseGroup=<option>  (required) Name of a release group.
                               <options: client|server|azure|build-tools|gitrest|historian>
  -t, --releaseType=<option>   (required) The type of release for which the release notes are being generated.
                               <options: major|minor>
      --excludeH1              Pass this flag to omit the top H1 heading. This is useful when the Markdown output will
                               be used as part of another document.
      --headingLinks           Pass this flag to output HTML anchor anchor tags inline for every heading. This is useful
                               when the Markdown output will be used in places like GitHub Releases, where headings
                               don't automatically get links.
      --includeUnknown         Pass this flag to include changesets in unknown sections in the generated release notes.
                               By default, these are excluded.
      --outFile=<value>        (required) [default: RELEASE_NOTES.md] Output the results to this file.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

GLOBAL FLAGS
  --json  Format output as json.

EXAMPLES
  Generate release notes for a minor release of the client release group.

    $ flub generate releaseNotes -g client -t minor

  You can output a different file using the --out flag.

    $ flub generate releaseNotes -g client -t minor --out RELEASE_NOTES/2.1.0.md
```

_See code: [src/commands/generate/releaseNotes.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/releaseNotes.ts)_

## `flub generate typetests`

Generates type tests for a package or group of packages.

```
USAGE
  $ flub generate typetests [-v | --quiet] [--entrypoint <value>] [--outDir <value>] [--outFile <value>]
    [--publicFallback] [--skipVersionOutput] [--concurrency <value>] [--branch <value> [--changed | [--all | --dir
    <value>... | --packages | -g client|server|azure|build-tools|gitrest|historian|all... | --releaseGroupRoot
    client|server|azure|build-tools|gitrest|historian|all...]]] [--private] [--scope <value>... | --skipScope
    <value>...]

FLAGS
  --concurrency=<value>  [default: 25] The number of tasks to execute concurrently.
  --entrypoint=<value>   What entrypoint to generate tests for. Use "public" or "" for the default entrypoint. If this
                         flag is provided it will override the typeValidation.entrypoint setting in the package's
                         package.json.
  --outDir=<value>       [default: ./src/test/types] Where to emit the type tests file.
  --outFile=<value>      [default: validate{@unscopedPackageName}Previous.generated.ts] File name for the generated type
                         tests. The pattern '{@unscopedPackageName}' within the value will be replaced with the unscoped
                         name of this package in PascalCase.
  --publicFallback       Use the public entrypoint as a fallback if the requested entrypoint is not found.
  --skipVersionOutput    [env: FLUB_TYPETEST_SKIP_VERSION_OUTPUT] Skip updating version information in generated type
                         test files. When set, preserves existing version information instead of updating to current
                         package versions.

PACKAGE SELECTION FLAGS
  -g, --releaseGroup=<option>...      Run on all child packages within the specified release groups. This does not
                                      include release group root packages. To include those, use the --releaseGroupRoot
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>
      --all                           Run on all packages and release groups. Cannot be used with --dir, --packages,
                                      --releaseGroup, or --releaseGroupRoot.
      --branch=<value>                [default: main] Select only packages that have been changed when compared to this
                                      base branch. Can only be used with --changed.
      --changed                       Select packages that have changed when compared to a base branch. Use the --branch
                                      option to specify a different base branch. Cannot be used with --all.
      --dir=<value>...                Run on the package in this directory. Cannot be used with --all.
      --packages                      Run on all independent packages in the repo. Cannot be used with --all.
      --releaseGroupRoot=<option>...  Run on the root package of the specified release groups. This does not include any
                                      child packages within the release group. To include those, use the --releaseGroup
                                      argument. Cannot be used with --all.
                                      <options: client|server|azure|build-tools|gitrest|historian|all>

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

PACKAGE FILTER FLAGS
  --[no-]private          Only include private packages. Use --no-private to exclude private packages instead.
  --scope=<value>...      Package scopes to filter to. If provided, only packages whose scope matches the flag will be
                          included. Cannot be used with --skipScope.
  --skipScope=<value>...  Package scopes to filter out. If provided, packages whose scope matches the flag will be
                          excluded. Cannot be used with --scope.

DESCRIPTION
  Generates type tests for a package or group of packages.
```

_See code: [src/commands/generate/typetests.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/typetests.ts)_

## `flub generate upcoming`

Generates a summary of all changesets. This is used to generate an UPCOMING.md file that provides a single place where developers can see upcoming changes.

```
USAGE
  $ flub generate upcoming -g client|server|azure|build-tools|gitrest|historian -t major|minor [--json] [-v | --quiet]
    [--out <value>]

FLAGS
  -g, --releaseGroup=<option>  (required) Name of a release group.
                               <options: client|server|azure|build-tools|gitrest|historian>
  -t, --releaseType=<option>   (required) The type of release for which the upcoming file is being generated.
                               <options: major|minor>
      --out=<value>            [default: UPCOMING.md] Output the results to this file.

LOGGING FLAGS
  -v, --verbose  Enable verbose logging.
      --quiet    Disable all logging.

GLOBAL FLAGS
  --json  Format output as json.

EXAMPLES
  Generate UPCOMING.md for the client release group using the minor changesets.

    $ flub generate upcoming -g client -t minor

  You can output a different file using the --out flag.

    $ flub generate upcoming -g client -t minor --out testOutput.md
```

_See code: [src/commands/generate/upcoming.ts](https://github.com/microsoft/FluidFramework/blob/main/build-tools/packages/build-cli/src/commands/generate/upcoming.ts)_
