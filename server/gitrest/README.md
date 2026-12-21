# gitrest

Provides a REST API to a GitHub repository. It's API is based off of GitHub's REST APIs.

## Building and running

We reuse our production container for this purpose. In development mode this does a double build (once in the
container build and a second time when mounting your source directory). Future work may want to create a development
specific container.

You can build the container by running.

`docker build -t gitrest .`

And then mount it for development by running.

`docker run -it -v "$(pwd):/home/node/server" -p 3000:3000 gitrest /bin/bash`

If you want to debug and test

`docker run -p 3000:3000 -p 9229:9229 --rm -t gitrest node --inspect=0.0.0.0:9229 dist/www.js`

Alternatively, for development, use docker-compose to start a mounted container

```shell
npm run start:dev
```

Then, when making changes, to update the running container code

```shell
npm run build
docker-compose restart gitrest
```

### Build and run alongside local R11s

1. Comment out all services in `gitrest/docker-compose.yml` except for gitrest,
   then save.
1. Comment out the gitrest service within `routerlicious/docker-compose.yml`,
   then save.
1. Start Routerlicious by following instructions within
   `server/routerlicious/README.md`.
1. Run `npm run start:dev` from gitrest.
1. Troubleshooting: if you see gitrest errors like `Repo does not exist /home/node/documents/fluid/fluid`, run `docker-compose restart` from within `server/routerlicious`.

## Testing

`docker run -t gitrest npm test`

## Git directory discovery

`git:enableGitDirectoryDiscoveryReuse` defaults to `false`.
When enabled for ephemeral or durable storage, each repository manager's Git filesystem view reuses an exact repository-root `stat` only after storage confirms that it is a directory.
The original storage-facing filesystem is unchanged.
File results, failed stats, other paths, and stats with options are not cached.
Root mutations through the view invalidate the result.
Another request can still delete the root while a manager holds a directory result; this option does not replace ownership validation, storage proof, or deletion checks.
The locked Git engine predates these discovery probes; the option targets engines that perform them without changing the engine dependency.

## Document repositories

GitRest stores each Fluid document in a separate Git repository.
Repository reads and writes require a `Storage-Routing-Id: <tenantId>:<documentId>` header.
Tenant-shared repositories are not supported, and the `git:repoPerDocEnabled` setting has been removed.
Existing deployments that already use repo-per-document keep their storage layout.
Data in tenant-shared repositories must be migrated before upgrading; this change does not provide a migration tool.

The legacy repository creation and lookup endpoints remain compatibility no-ops.
Write APIs create document repositories as needed.

## Example REST API usage

Acknowledge the legacy repository creation request (does not create storage)

```
curl -H "Content-Type: application/json" -X POST -d '{"name": "test"}' --verbose localhost:3000/prague/repos
```

Create a first commit and update main ref

```
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"content": "Hello, World!", "encoding": "utf-8"}' --verbose localhost:3000/repos/prague/test/git/blobs
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"tree": [{"path": "file.txt", "mode": "100644", "type": "blob", "sha": "b45ef6fec89518d314f546fd6c3025367b721684"}]}' --verbose localhost:3000/repos/prague/test/git/trees
curl -H "Storage-Routing-Id: test:document1" --verbose localhost:3000/repos/prague/test/git/trees/bf4db183cbd07f48546a5dde098b4510745d79a1
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"message": "first commit", "tree": "bf4db183cbd07f48546a5dde098b4510745d79a1", "parents": [], "author": { "name": "Kurt Berglund", "email": "kurtb@microsoft.com", "date": "Thu Jul 13 2017 20:17:40 GMT-0700 (PDT)" }}' --verbose localhost:3000/repos/prague/test/git/commits
curl -H "Storage-Routing-Id: test:document1" --verbose localhost:3000/repos/prague/test/git/commits/38421e18f9cf4ec024ae98f687e79c0bdf8f3f18
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"ref": "refs/heads/main", "sha": "38421e18f9cf4ec024ae98f687e79c0bdf8f3f18"}' --verbose localhost:3000/repos/prague/test/git/refs
curl -H "Storage-Routing-Id: test:document1" --verbose http://localhost:3000/repos/prague/test/git/refs
```

Submodule metadata can be represented in a `.gitmodules` blob and then referenced by the SHA returned from the blob-creation request:

```
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"content": "[submodule \"module\"]\n\tpath = module\n\turl = https://example.com/prague/test.git", "encoding": "utf-8"}' --verbose localhost:3000/repos/prague/test/git/blobs
```

Use the returned blob SHA in the subsequent tree payload instead of hard-coding a value from an earlier example.

Reference deletion and tags

```
curl -H "Storage-Routing-Id: test:document1" -X DELETE --verbose http://localhost:3000/repos/prague/test/git/refs/heads/main
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"ref": "refs/heads/main", "sha": "38421e18f9cf4ec024ae98f687e79c0bdf8f3f18"}' --verbose localhost:3000/repos/prague/test/git/refs
# first fails - second works
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X PATCH -d '{"force": false, "sha": "38421e18f9cf4ec024ae98f687e79c0bdf8f3f18"}' --verbose http://localhost:3000/repos/prague/test/git/refs/heads/main
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X PATCH -d '{"force": true, "sha": "38421e18f9cf4ec024ae98f687e79c0bdf8f3f18"}' --verbose http://localhost:3000/repos/prague/test/git/refs/heads/main
curl -H "Storage-Routing-Id: test:document1" -H "Content-Type: application/json" -X POST -d '{"tag": "v1.0", "message": "Hello, World!", "object": "38421e18f9cf4ec024ae98f687e79c0bdf8f3f18", "type": "commit", "tagger": { "name": "Kurt Berglund", "email": "kurtb@microsoft.com", "date": "Thu Jul 13 2017 20:17:40 GMT-0700 (PDT)" }}' --verbose localhost:3000/repos/prague/test/git/tags
curl -H "Storage-Routing-Id: test:document1" --verbose localhost:3000/repos/prague/test/git/tags/2f208d6d4c5698feada2b5dad3886a0ceff4f80b
```

<!-- markdown-magic:begin {"transform":"readme-footer","headingLevel":2} -->
<!-- prettier-ignore-start -->
<!-- NOTE: This section is automatically generated using @fluid-tools/markdown-magic. Do not update these generated contents directly. -->

## Contribution Guidelines

You can [contribute](https://github.com/microsoft/FluidFramework/blob/main/CONTRIBUTING.md) to Fluid Framework in these ways:

- Answer questions in [GitHub Discussions](https://github.com/microsoft/FluidFramework/discussions).
- [Submit bug reports](https://github.com/microsoft/FluidFramework/issues) and help verify fixes.
- Review [source code changes](https://github.com/microsoft/FluidFramework/pulls).
- [Contribute bug fixes](https://github.com/microsoft/FluidFramework/blob/main/CONTRIBUTING.md).

For detailed instructions, read the [repo documentation](https://github.com/microsoft/FluidFramework/blob/main/docs/content/Home.md).

This project follows the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information, read the [Code of Conduct frequently asked questions](https://opensource.microsoft.com/codeofconduct/faq/).
For questions or comments, contact <opencode@microsoft.com>.

This project may contain Microsoft trademarks or logos for Microsoft projects, products, or services.
Use of these trademarks or logos must follow Microsoft’s [Trademark & Brand Guidelines](https://www.microsoft.com/trademarks).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.

## Help

Read the [Fluid Framework documentation](https://fluidframework.com/docs/) for information about Fluid Framework concepts and APIs.

To request information that the documentation does not contain, [create an issue](https://github.com/microsoft/FluidFramework/blob/main/docs/content/Contributing/Submitting-Bugs-and-Feature-Requests.md).

## Trademark

This project may contain Microsoft trademarks or logos for Microsoft projects, products, or services.

Use of these trademarks or logos must follow Microsoft's [Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).

Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.

<!-- prettier-ignore-end -->
<!-- markdown-magic:end -->
