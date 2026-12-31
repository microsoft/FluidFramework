# SharedTree client bundle sizes: Tinylicious, Sea with Fluid, and direct Sea

Measured on 2026-12-31 at revision `1e8ac5f32d06f0e0479aea93241d86818c4b2eae` with webpack 5.109.0 in production mode.
See the [per-asset measurements for 27 variants](historical/measurements/client-bundles-20261231.csv).

**Hosting SharedTree directly saved about 92 KiB of Brotli-compressed JavaScript on either Sea transport.**
The WebAssembly (WASM) binary was the same with and without the Fluid container.
It accounted for about half of each direct client's compressed size.

For a minimal collaborative application, direct Sea over WebTransport was **5.8% smaller** than the Tinylicious service client with Brotli.
Direct Sea over WebSocket was **7.6% larger**.
Without HTTP compression, both direct clients were larger than Tinylicious.

## What the application downloads

These applications used the same SharedTree schema: a root object with one numeric field.
Each collaborative client created a document, opened it in a second client, and verified edits in both directions in Chromium.
The [Fluid adapter](packages/sea-driver/README.md) runs a conventional Fluid container.
The [direct host](packages/sea-tree/README.md) runs a SharedTree kernel without that container and is not a replacement for applications that require other distributed data structures or container services.

All sizes in this report are in KiB (1,024 bytes), rounded after summing the individual files.
The JavaScript columns include the generated WASM bindings.

| Client | Raw total | Gzip total | Brotli JavaScript | Brotli WASM | Brotli total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tinylicious `ServiceClient` | 1,305.5 | 362.8 | 301.3 | 0 | 301.3 |
| `TinyliciousClient` | 1,352.5 | 373.4 | 310.1 | 0 | 310.1 |
| Sea + Fluid, WebTransport | 1,801.4 | 468.1 | 235.1 | 140.9 | 376.0 |
| Sea + direct SharedTree, WebTransport | 1,374.9 | 353.8 | 142.9 | 140.9 | **283.8** |
| Sea + Fluid, WebSocket | 2,202.7 | 532.5 | 236.3 | 180.0 | 416.3 |
| Sea + direct SharedTree, WebSocket | 1,776.2 | 418.0 | 144.1 | 180.0 | **324.1** |
| Independent SharedTree view, no collaboration (static control) | 492.6 | 142.7 | 120.7 | 0 | 120.7 |

Holding the transport fixed, going direct removed about 427 KiB of raw JavaScript, or 114 KiB with gzip.
With Brotli, that reduced the **whole download** by 24.5% on WebTransport and 22.1% on WebSocket.
The webpack module lists showed that the direct builds omitted the container loader, container runtime, and data store packages.
The direct clients still included SharedTree, the ID compressor, parts of the Sea driver, and transport bindings.
Together they required only 22–23 KiB more Brotli-compressed JavaScript than the independent view.

## What the driver adds to a Fluid application

To isolate driver cost, a second comparison used the same Fluid `Loader`, container runtime factory, and SharedTree schema.
The baseline with no concrete driver was 222.5 KiB with Brotli.
Each row subtracts that baseline from a separate application build, so the difference accounts for dependencies already present in the application.
These are **not** standalone driver sizes or differences from the `ServiceClient` rows above.

| Driver and supporting code | Added JavaScript | Added WASM | Total added (Brotli) | Evidence |
| --- | ---: | ---: | ---: | --- |
| OneDrive and SharePoint (ODSP) factory and URL resolver | 19.5 | 0 | 19.5 | Static |
| Routerlicious factory | 23.3 | 0 | 23.3 | Static |
| Tinylicious, including token provider and URL resolver | 86.9 | 0 | 86.9 | Chromium |
| Sea, WebTransport | 20.4 | 140.9 | 161.3 | Chromium |
| Sea, WebSocket | 21.8 | 180.0 | 201.8 | Chromium |

The Sea JavaScript cost was comparable to the ODSP and Routerlicious controls, but the WASM binary alone was larger than either control's incremental cost.
Those two controls include only the initial JavaScript, not application-specific authentication or chunks that a live connection might load.
The [Tinylicious token provider](../packages/drivers/tinylicious-driver/src/insecureTinyliciousTokenProvider.ts) brings in `jsrsasign`, which appeared in the webpack module graph.
Tinylicious is therefore not representative of the smallest conventional Fluid driver.

## WASM packaging and compiler settings

The following measurements cover the generated browser `.wasm` files alone, before adding JavaScript.
Here, **compression** in a configuration name means support for compressing Sea application payloads, not HTTP compression of the binary.

| [Build configuration](packages/sea-typescript/scripts/build-wasm.mjs) | Raw | Gzip | Brotli |
| --- | ---: | ---: | ---: |
| `webtransport` | 792.1 | 185.4 | 140.9 |
| `webtransport-compression` | 894.8 | 213.9 | 162.6 |
| `websocket` | 1,186.4 | 248.1 | 180.0 |
| `memory` | 941.0 | 223.1 | 167.7 |
| `memory-compression` | 1,044.0 | 251.7 | 189.1 |
| `combined` | 1,416.9 | 340.0 | 245.3 |
| `combined-compression` | 1,550.1 | 371.0 | 267.6 |

The `websocket` artifact also includes WebTransport and supports transport selection and fallback.
Its 39.1 KiB premium over `webtransport` is not a measurement of a WebSocket-only implementation.
The `combined` artifacts include both local memory service and remote WebTransport capabilities.
Webpack emitted multiple variants in some builds, but Chromium fetched only the chosen WASM binary in each measured Sea application.
See [loader presets](packages/sea-typescript/README.md#loader-presets) and the [Rust feature definitions](crates/sea-wasm/Cargo.toml).

### Size-tuned builds

Two experiments changed the Rust release profile for the browser artifacts only.
Both used fat link-time optimization (`lto = "fat"`) and `codegen-units = 1`.
All four experimental clients passed the same two-way collaboration check.

| Transport | Rust profile | WASM alone (Brotli) | Direct client (gzip) | Direct client (Brotli) |
| --- | --- | ---: | ---: | ---: |
| WebTransport | Repository release | 140.9 | 353.8 | 283.8 |
| WebTransport | `opt-level = "s"` + fat LTO | 128.9 | 332.3 | **271.7** |
| WebTransport | `opt-level = "z"` + fat LTO | 134.0 | 341.2 | 276.8 |
| WebSocket | Repository release | 180.0 | 418.0 | 324.1 |
| WebSocket | `opt-level = "s"` + fat LTO | 154.7 | 372.2 | **298.8** |
| WebSocket | `opt-level = "z"` + fat LTO | 160.2 | 382.7 | 304.2 |

The `s` builds were smaller than the `z` builds on both transports.
With `s`, both direct clients came in below the Tinylicious `ServiceClient` with Brotli, although the WebSocket margin was only 2.5 KiB.
With gzip, the WebSocket client was still larger.
These experiments did not change the repository defaults or isolate the effects of the three compiler settings.

## Text editor cross-check

The production editor builds included React, Quill, styles, and example infrastructure.
Chromium opened two user panels and verified that a plain text edit reached the other panel.

| Example and selected service | Brotli JavaScript | Brotli WASM | Brotli total |
| --- | ---: | ---: | ---: |
| [Standard editor](../examples/data-objects/text-editor/README.md), Tinylicious | 774.6 | 0 | 774.6 |
| Standard editor, Sea WebTransport | 781.5 | 140.9 | 922.4 |
| [Direct editor](../examples/data-objects/text-editor-sea/README.md), Sea WebSocket | 649.7 | 180.0 | 829.6 |

The standard editor selects a service at runtime and ships the same main JavaScript bundle for both choices.
The direct editor has different tooling and uses a different transport.
Use the matched minimal applications, not the difference between these editors, to estimate the savings from removing the container.

## Measurement method and limits

- The minimal applications were separate production webpack builds, not one application with a runtime switch.
  The service clients used `defineTreeDataStore` and `oldestSupportedClient: "2.74.0"`.
  The direct clients used `DirectSharedTreeClient` with `SeaSessionDriverClient` and the transport-specific entry point.
- For the browser runs, count each distinct JavaScript and WASM asset requested through the collaboration check once, including lazy chunks.
  Exclude HTML, source maps, license files, document data, and network framing.
  Later operations such as automatic summarization may load additional chunks.
- Compress each asset separately with gzip level 9 and Brotli quality 11, then sum the byte counts.
  These are calculated payload sizes, not measured HTTP transfer sizes, execution times, or memory costs.
- The [CSV](historical/measurements/client-bundles-20261231.csv) records asset names, exact bytes, build profiles, and `TOTAL` rows.
  `wt` means WebTransport and `ws` means WebSocket.
  `loader-` variants use the common loader; `size-` and `z-` identify the experimental builds.
  Static controls are labeled separately. The temporary webpack entry points are not part of the repository.

To measure the generated artifacts in a new checkout, run the following from the repository root after installing dependencies:

```sh
pnpm --dir rust-service/packages/sea-typescript run build:wasm
node rust-service/packages/sea-typescript/scripts/build-wasm.mjs --measure
```

This measures the generated files, not the application bundles.
The recorded environment used Node.js 22.23.2, Rust 1.98.1, and `wasm-bindgen` 0.2.128 on Linux x64.

## Recommended follow-up

First compare the `s` profile with the repository release profile for cold startup, WASM compilation and initialization, sustained editing throughput, and build time.
If those costs are acceptable, a WASM-specific profile could reduce downloads without changing the direct host or native service.
For applications that need only WebSocket, measure a dedicated artifact without WebTransport before assuming how much of the 39.1 KiB difference can be recovered.
