# tinylicious

Tinylicious is a minimal, self-contained, test implementation of the Fluid Framework service that is much smaller (tinier!) than Routerlicious, our reference implementation of the service.

## What is this for?

Tinylicious includes most of the basic features needed to **test** data stores and containers. While we use the [Local Server](../local-server) as an in-browser service for much of our data store and container development, Tinylicious offers some advantages because it's a standalone process. For instance, testing a Fluid Container from 2+ simultaneously connected clients can be easier using Tinylicious.

If you're looking for a reference implementation of the Fluid service, don't look here! Go check out [Routerlicious](../routerlicious).

## Getting Started

You can build this service by running the following in the /server/routerlicious directory (NOT in this directory):

```sh
npm i -g pnpm@11.27.0
pnpm i
pnpm build
```

Afterwards, you can start and stop this service with the following commands in this directory:

```sh
pnpm start
pnpm stop
```

## Configuration

### Port

Tinylicious uses port 7070 by default.
You can change the port number by passing a `--port` command line argument, or by setting an environment variable named PORT to the desired number.
If both are provided, the `--port` argument takes precedence.
For example:

```sh
# Using the command line argument:
pnpm start -- --port 6502

# Using the environment variable:
$env:PORT=6502
pnpm start
```

### Logging

By default, tinylicious logs all output to stdout. You can adjust the logging level using the `logger__level`
environment variable. For example, setting `logger__level=error` will log only errors. Using the level `crit` will hide
all output.

### Storage

The config.json file can be used to configure the Tinylicious service.

| Parameter     | Description                                                    | Default                |
| :------------ | :------------------------------------------------------------- | :--------------------- |
| `db.inMemory` | Boolean indicating whether ops are stored in memory or to disk | true                   |
| `db.path`     | If `db.inMemory` is false the folder on disk to store the ops  | "/var/tmp/db"          |
| `storage`     | Storage path for snapshots                                     | "/var/tmp/tinylicious" |

See config.json for more settings and their defaults.

Tinylicious writes each Git object to a temporary file before publishing its final filename, so concurrent readers do not see partial writes.
It prefers atomic hard links and falls back to atomic rename on filesystems that do not support them.
This protects object publication across Tinylicious processes that use this implementation, but does not synchronize document state or reference updates between servers.

### Shutdown

When stopping, Tinylicious waits for its server, then its documents' orderers, and then its database to close.
Each of these fails if it doesn't finish within `shared.runnerServerCloseTimeoutMs` milliseconds (30000 by default), which can also be set with the `shared__runnerServerCloseTimeoutMs` environment variable.
If the server fails to close, or Tinylicious stops because of an uncaught exception, it exits with an error code.
Failures closing the orderers or the database are logged.
