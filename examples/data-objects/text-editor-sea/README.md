# @fluid-example/text-editor-sea

Minimal sample demonstrating direct SharedTree integration with the SEA Rust service and Quill.
Unlike `@fluid-example/text-editor`, this app does not use a Fluid container or select between service clients.
It connects each simulated user directly through `@fluidframework/sea-tree` to the SEA WebSocket server on port 8081.
The app uses `ws://localhost:8081/sea/websocket` locally and derives the corresponding secure forwarded URL when it runs in GitHub Codespaces.
Direct clients select `blobLoading: "eager"` and request up to 4,096 additional snapshot content items, including descendant blobs.
The host retains summary and application blob payloads before opening completes, independently of the driver's bounded cache.
Other applications can use the default lazy policy to leave application blob handles unloaded.

## Getting Started

Complete these steps to run the example:

1. Run `corepack enable` to enable Corepack.
2. From the `FluidFramework` root directory, run `pnpm install`.
3. From the `FluidFramework` root directory, run `pnpm run build:fast --nolint @fluid-example/text-editor-sea`.
4. Start the SEA server with its WebSocket listener on port 8081 and allow the `http://localhost:8082` origin.
5. Run `pnpm exec webpack serve --config webpack.config.mjs --port 8082` from this directory and open <http://localhost:8082> in a web browser.

The app creates a new SEA document when it starts and demonstrates collaboration between the simulated users on that page.
It writes the SEA document ID to the URL hash.
Open that URL in another browser or send it to another collaborator to connect direct SharedTree clients to the same document.

## Summaries and connection recovery

Each user panel shows connection state, pending edits, and the number of summaries that client has published.
The SEA-nominated client summarizes acknowledged state after 512 application operations or five seconds of inactivity.
During continuous typing this limits repeated uploads of SharedTree's retained edit history to roughly two per 1,024-operation collaboration window.
The tradeoff is a longer operation tail when opening a document during an editing burst.
Reopening a document loads the latest summary and applies newer operations.
The panel indicates when it loaded a summary.
Loading does not download operations before that summary.
The editor uses its schema annotations to reuse unchanged plain-text and formatted-text regions in incremental summaries.
Only new blobs and explicitly represented directories are uploaded; each snapshot root still describes the complete document.
The current direct snapshot format is version 4, with native blob-reference edges alongside each serialized summary blob.
Version 2 and 3 snapshots load normally and establish a new incremental baseline on the next summary.
Version 1 experimental snapshots are rejected; remove the URL hash and reload to create a fresh document for those snapshots.
Update all clients before editing a document with version 4 summaries.

Use **Disconnect** to pause one simulated user, edit both that user and a connected peer, then use **Reconnect**.
The existing view is retained while pending edits are reconciled and rebased.
Unexpected connection loss triggers automatic reconnect.
Errors are displayed rather than leaving an apparently connected editor.
Pending edits exist only in the current tab: do not reload or close it until the pending count reaches zero.
You cannot remove a user with pending edits. Reconnect that user and wait for synchronization before removing them.

When forwarding the app to a different local port, also forward server port 8081 and add the browser's exact origin to `SEA_WEBSOCKET_ORIGINS`.
For example, an app opened at `http://localhost:8083` requires that origin even when its remote development server listens on port 8082.

## Testing

Run the in-memory React component tests with Mocha:

```bash
pnpm test:mocha
```

Run the direct SEA browser tests with Playwright:

```bash
pnpm test:playwright
```

Playwright starts the webpack development server on port 8082.
The tests require the SEA WebSocket server to be running on port 8081 and to allow the `http://localhost:8082` origin.
They cover two-page collaboration, full and incremental rich-text summary reload, explicit disconnect/reconnect, and real WebSocket loss with edits made during the outage.
