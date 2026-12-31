# Counter Example

The in-memory backend creates the document and its exclusive view.
The counter submits `2` then `3`, saves `5` in a blob-backed snapshot, and submits `-1`.
`SeaArchive::load` supplies the snapshot and the remaining events for replay.
Every snapshot references a committed event, including a snapshot of initial application state.

From `rust-service/`, run:

```bash
cargo run -p sea-counter
cargo test -p sea-counter --all-targets
```

The executable succeeds only after asserting the recovered value and prints:

```text
recovered counter: 4
```

Snapshot values and event deltas are signed, big-endian 64-bit integers.
Recovery rejects payloads that are not exactly eight bytes.
This bounded example does not provide persistence, networking, multi-process coordination, or a performance measurement.