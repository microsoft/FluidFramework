# Copyright (c) Microsoft Corporation and contributors. All rights reserved.
# Licensed under the MIT License.

# DisableDockerDetector "No feasible secure solution for OSS repos yet"

# CI uses the byte-identical image from the Fluid mirror; local builds default to Docker Hub.
ARG BASE_IMAGE_REGISTRY=docker.io
FROM ${BASE_IMAGE_REGISTRY}/library/node:22.22.2-bookworm-slim@sha256:f3a68cf41a855d227d1b0ab832bed9749469ef38cf4f58182fb8c893bc462383 AS runnerbase

ARG SETVERSION_VERSION=dev
ENV SETVERSION_VERSION=$SETVERSION_VERSION

ARG SETVERSION_CODEVERSION=dev
ENV SETVERSION_CODEVERSION=$SETVERSION_CODEVERSION

ARG INTERDEPENDENCY_RANGE=^
ENV INTERDEPENDENCY_RANGE=$INTERDEPENDENCY_RANGE

ARG RELEASE_GROUP=server
ENV RELEASE_GROUP=$RELEASE_GROUP

ARG BUILD_ROOT=/usr/FluidFramework
ARG ROUTERLICIOUS_ROOT=$BUILD_ROOT/server/routerlicious

# CI overrides this host with the mirror that serves Debian's main, updates and security suites.
ARG APT_MIRROR=deb.debian.org
RUN if [ "$APT_MIRROR" != "deb.debian.org" ]; then \
        find /etc/apt -type f \( -name '*.list' -o -name '*.sources' \) \
            -exec sed -i "s/deb.debian.org/$APT_MIRROR/g; s/security.debian.org/$APT_MIRROR/g" {} +; \
    fi

# node-gyp dependencies
RUN apt-get update && apt-get install -y \
    build-essential \
    python3 \
    make \
    git \
    curl \
    g++ \
    openssl \
    libssl-dev \
    ca-certificates

# Add Tini
ENV TINI_VERSION=v0.18.0
ADD https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini /tini
RUN chmod +x /tini

# Lab-only: this release builds on Node 20.19.0, but the mirror only serves the Node 22 image, and the native dependencies
# (zookeeper@5.6.0 with nan@2.17.0) don't compile against Node 22's V8 headers. Keep the mirrored image as the OS base and
# replace its Node with the official Node v20.19.0 linux-x64 release. The pipeline supplies the agent's `n` download of that
# release as the named build context below. Every file is checked against the official release before it is installed.
RUN --mount=type=bind,from=ci-lab-node-v20-19-0,target=/tmp/ci-lab-node-v20.19.0 \
    set -eu; \
    src=/tmp/ci-lab-node-v20.19.0; \
    check() { if [ "$2" != "$3" ]; then echo "CI lab Node bootstrap: $1 is '$2', expected '$3'" >&2; exit 1; fi; echo "CI lab Node bootstrap: $1 $2"; }; \
    digest() { (cd "$1" && shift && find "$@" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1); }; \
    check "source file tree" "$(digest "$src" .)" c90d2497aeea472c7310f773d3d310763323cd97b5072918d74d8677504c9c86; \
    check "source file count" "$(cd "$src" && find . -type f | wc -l)" 4322; \
    check "source symlinks" "$(cd "$src" && find . -type l -printf '%p -> %l\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)" 6136804478f49c729e9d04a8dd120c1504d0ecf8a75a80341f0981dd88917efc; \
    check "source other entries" "$(cd "$src" && find . ! -type f ! -type l ! -type d | wc -l)" 0; \
    check "source headers" "$(digest "$src" ./include/node)" 6783407a81e666a803145de983ae55215d471dad9c57a707a461d311536f7cb0; \
    check "source node binary" "$(sha256sum "$src/bin/node" | cut -d' ' -f1)" 34bc6627675906f8431892630b5e91fc4cc9f1e03ce15e9716025aa551e5c823; \
    echo "CI lab Node bootstrap: source mode tree $(cd "$src" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 stat -c '%a %n' | sha256sum | cut -d' ' -f1) (official 9feae966eb1b920165817fe8cd1905bc30438259907624406ead1c52f16155b9; logged only)"; \
    rm -rf /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/include/node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/share/doc/node /usr/local/share/man/man1/node.1 /usr/local/share/systemtap/tapsets/node.stp \
        /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md; \
    tar -C "$src" -cf - CHANGELOG.md LICENSE README.md bin include lib share | tar -C /usr/local -xf - --no-same-owner; \
    check "installed official files" "$(cd "$src" && find . -type f -print0 | LC_ALL=C sort -z | (cd /usr/local && xargs -0 sha256sum) | sha256sum | cut -d' ' -f1)" c90d2497aeea472c7310f773d3d310763323cd97b5072918d74d8677504c9c86; \
    check "installed Node-owned trees" "$(digest /usr/local ./include/node ./lib/node_modules/npm ./lib/node_modules/corepack)" 1e4222f0387f0b3977ad9ba2871f2b897f8ccdb764d80e8a32ee821323ccff37; \
    check "installed symlinks" "$(cd /usr/local && for link in ./bin/corepack ./bin/npm ./bin/npx; do echo "$link -> $(readlink "$link")"; done | sha256sum | cut -d' ' -f1)" 6136804478f49c729e9d04a8dd120c1504d0ecf8a75a80341f0981dd88917efc; \
    if [ -e /usr/local/bin/nodejs ] || [ -L /usr/local/bin/nodejs ]; then check "nodejs link" "$(readlink -f /usr/local/bin/nodejs)" /usr/local/bin/node; fi

RUN set -eu; \
    check() { if [ "$2" != "$3" ]; then echo "CI lab Node bootstrap: $1 is '$2', expected '$3'" >&2; exit 1; fi; echo "CI lab Node bootstrap: $1 $2"; }; \
    check "node on PATH" "$(command -v node)" /usr/local/bin/node; \
    check "node version" "$(node --version)" v20.19.0; \
    check "node module ABI" "$(node -p process.versions.modules)" 115; \
    check "V8 version" "$(node -p process.versions.v8)" 11.3.244.8-node.26; \
    check "npm version" "$(npm --version)" 10.8.2

FROM runnerbase AS base

# Routerlicious's root release directory has a 'file:' devDependency on this package. Despite it not being used in the docker
# container, we thus copy just the package.json there to ensure this dependency is resolvable. This won't be persisted in the runner image anyway.
WORKDIR $BUILD_ROOT
COPY --from=root packages/tools/changelog-generator-wrapper/package.json packages/tools/changelog-generator-wrapper/

# Copy over and build the server. We use the same directory structure as outside of the docker container to ensure flub works smoothly.
WORKDIR $ROUTERLICIOUS_ROOT

# Copy over the package and package-lock and install prior to the other code to optimize Docker's file system cache on rebuilds
COPY package*.json ./
COPY pnpm*.yaml ./
COPY .npmrc ./
COPY scripts/*.* ./scripts/
COPY patches/*.* ./patches/

COPY packages/gitresources/package*.json packages/gitresources/
COPY packages/kafka-orderer/package*.json packages/kafka-orderer/
COPY packages/lambdas-driver/package*.json packages/lambdas-driver/
COPY packages/lambdas/package*.json packages/lambdas/
COPY packages/local-server/package*.json packages/local-server/
COPY packages/memory-orderer/package*.json packages/memory-orderer/
COPY packages/routerlicious/package*.json packages/routerlicious/
COPY packages/routerlicious-base/package*.json packages/routerlicious-base/
COPY packages/services/package*.json packages/services/
COPY packages/services-client/package*.json packages/services-client/
COPY packages/services-core/package*.json packages/services-core/
COPY packages/services-ordering-kafkanode/package*.json packages/services-ordering-kafkanode/
COPY packages/services-ordering-rdkafka/package*.json packages/services-ordering-rdkafka/
COPY packages/services-ordering-zookeeper/package*.json packages/services-ordering-zookeeper/
COPY packages/services-shared/package*.json packages/services-shared/
COPY packages/services-telemetry/package*.json packages/services-telemetry/
COPY packages/services-utils/package*.json packages/services-utils/
COPY packages/test-utils/package*.json packages/test-utils/
COPY packages/protocol-base/package*.json packages/protocol-base/
COPY packages/tinylicious/package*.json packages/tinylicious/

ENV PNPM_HOME="/pnpm"
# Add package dependency's executables to the PATH. We also add global pnpm executables by including $PNPM_HOME,
# though it's not leveraged currently.
ENV PATH="$PNPM_HOME:$ROUTERLICIOUS_ROOT/node_modules/.bin:$PATH"

# Install the manifest's pinned pnpm using main's registry bootstrap.
# CI supplies its authenticated npm configuration as a BuildKit secret.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    PNPM_VERSION=$(node -e "const p=require('./package.json');console.log(p.packageManager.split('+')[0])") \
    && npm install -g "$PNPM_VERSION" --registry=https://pkgs.dev.azure.com/fluidframework/public/_packaging/publicPackages/npm/registry/

RUN set -eu; \
    check() { if [ "$2" != "$3" ]; then echo "CI lab Node bootstrap: $1 is '$2', expected '$3'" >&2; exit 1; fi; echo "CI lab Node bootstrap: $1 $2"; }; \
    digest() { (cd "$1" && shift && find "$@" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1); }; \
    check "node version before pnpm install" "$(node --version)" v20.19.0; \
    check "node module ABI before pnpm install" "$(node -p process.versions.modules)" 115; \
    check "V8 version before pnpm install" "$(node -p process.versions.v8)" 11.3.244.8-node.26; \
    check "node-gyp headers before pnpm install" "$(digest /usr/local ./include/node)" 6783407a81e666a803145de983ae55215d471dad9c57a707a461d311536f7cb0; \
    echo "CI lab Node bootstrap: pnpm $(pnpm --version)"

# Need to set the --unsafe-perm flag since we are doing the install as root. Consider adding an 'app' account so we
# can do the install as node but then switch to 'app' to run. As app we won't be able to write to installed files
# and be able to change them.
# Using a cache mount for the pnpm store improves the incremental docker build.
# Lab-only: native builds use the verified Node v20.19.0 headers in /usr/local/include/node. Header downloads point at a
# closed loopback port, so any node-gyp download attempt fails the install.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    npm_config_nodedir=/usr/local \
    npm_config_devdir=/tmp/ci-lab-node-gyp-devdir \
    npm_config_dist_url=http://127.0.0.1:9/ci-lab-node-gyp-header-downloads-are-forbidden \
    NODEJS_ORG_MIRROR=http://127.0.0.1:9/ci-lab-node-gyp-header-downloads-are-forbidden \
    pnpm install --unsafe-perm

RUN set -eu; \
    for dir in /tmp/ci-lab-node-gyp-devdir /root/.cache/node-gyp; do \
        if [ -e "$dir" ]; then echo "CI lab Node bootstrap: node-gyp header directory $dir exists; header downloads are forbidden" >&2; exit 1; fi; \
    done; \
    echo "CI lab Node bootstrap: pnpm install created no node-gyp header directories"

# And now copy over our actual code and build
COPY . .

# Copy over fluid config files to allow flub versioning to work
WORKDIR $BUILD_ROOT
COPY --from=root fluidBuild.config.cjs ./fluidBuild.base.config.cjs
COPY --from=root ./server/routerlicious/fluidBuild.docker.config.cjs fluidBuild.config.cjs
WORKDIR $ROUTERLICIOUS_ROOT
ENV _FLUID_ROOT_=$BUILD_ROOT
COPY --from=root /scripts/update-package-version.sh ./scripts/update-package-version.sh
RUN chmod +x ./scripts/update-package-version.sh
RUN set -eu;\
if [ "$SETVERSION_VERSION" != "dev" ]; then\
    echo "Setting package version: $SETVERSION_VERSION";\
    ./scripts/update-package-version.sh;\
else\
    echo "Skipping package version for dev build.";\
fi

RUN pnpm run ci:build

# Build that alfred uses
FROM runnerbase AS runner

WORKDIR /usr/src/server

COPY --from=base $ROUTERLICIOUS_ROOT/node_modules ./node_modules
COPY --from=base $ROUTERLICIOUS_ROOT/packages ./packages

# Expose the port the app runs under
EXPOSE 3000

# Don't run as root user
USER node

# Node wasn't designed to be run as PID 1. Tini is a tiny init wrapper. You can also set --init on docker later than
# 1.13 but Kubernetes is at 1.12 so we prefer tini for now.
ENTRYPOINT ["/tini", "--"]

# And set the default command to start the server
CMD ["npm", "run", "alfred"]
