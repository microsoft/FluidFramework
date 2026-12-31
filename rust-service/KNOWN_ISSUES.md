# Known Issues

This file tracks current limitations of the experimental Sea implementation and its development tooling.
Historical findings and resolved investigations are retained in [Historical records](historical/README.md).

## Azurite manifest-write timeout during remote-backend validation

- **Status:** Open; cause not established.
- **Area:** Local Azure backend service tests with Azurite 3.35.0.
- **Evidence:** On 2026-11-12, `takeover_fences_old_segment_requests_before_recovery` twice timed out while creating a new document's manifest against the same emulator process.
  Container creation and append-blob creation returned successfully, but the manifest PUT did not return within the client's 30-second deadline.
  An unauthenticated health probe still received an HTTP response.
  A fresh emulator instance passed the targeted test and the complete backend service suite, including session conformance.
- **Disposition:** Replacing the fixture is not a causal fix.
  The backend surfaced an ambiguous result and did not retry the write.
  Real Azure availability-zone failure behavior remains untested.
- **Follow-up:** Capture Azurite debug logs on recurrence and distinguish a stalled emulator write from a client request-body or connection-lifecycle defect.
  See the [Azure backend guide](crates/sea-azure/README.md) for service-test configuration.

## Intermittent native connection timeout

- **Status:** Open; a new recurrence is localized to durable-storage initialization, but its blocking operation remains unidentified.
  The previously reproduced executor-blocking mechanism is fixed.
- **Severity:** Medium
- **Area:** Native WebTransport connection setup and test reliability
- **Evidence:** `host::tests::native_client_round_trip_in_every_storage_mode` failed during initial `NativeSeaClient::connect` with `Transport(Timeout)` in workspace validation on 2026-09-20.
  The original log was machine-local; the test now reports storage mode, elapsed connection time, and server measurements for future failures.
  Passing isolated and workspace retries do not resolve the failure.
  Checkpoint integration at `f1d4a366267` also recorded a durable-file connection timeout before the storage-initialization fixes were merged; isolated and workspace retries passed.
  That occurrence has no captured failing-stage/syscall evidence linking it to the fixed mechanism.
- **Audit recurrence:** [Iteration 0020 transport validation](historical/iterations/0020/phase-2/transport.md#validation-evidence) recorded a durable-file opening timeout after 5.008 seconds, with nine wire bytes, one active connection, one peak stream, and no completed cleanup.
  The final affected-crate run passed without a targeted timeout repair.
  These observations do not establish a cause or close the issue.
- **Integrated recurrence:** [Iteration 0020 repair validation](historical/iterations/0020/phase-2/integration.md#independent-review) recorded another durable-file timeout after 5.011 seconds with the same nine-byte/one-connection/one-stream measurements.
  The exact test and complete serialized server suite then passed.
  The user accepted a validation exception for closeout while keeping this issue open; serialization is diagnostic evidence, not a causal fix.
- **Investigation:** Temporary diagnostics distinguished handshake, event-stream opening, and author-stream opening timeouts.
  The failure did not recur in 92 server-suite runs, six complete workspace runs, or 80 additional server-suite processes in ten waves of eight concurrent processes.
  No failed stage was captured, and scheduling pressure did not establish a cause.
  Temporary production logging was removed; the round-trip test now reports storage mode, elapsed connection time, and server measurements on failure.
- **Targeted recurrence (2026-09-29):** On `0949d4ae905` with test-only stage diagnostics, the first concurrent server-library run failed in durable-file mode after 5.009 seconds.
  The event-opening request arrived at 10.330 ms, backend initialization was queued at 10.339 ms, and the blocking worker started at 10.386 ms.
  Storage initialization had not returned when the client timed out; document creation and membership opening had not started.
  This localizes this occurrence to the synchronous durable factory constructor, not blocking-worker queue delay.
  The deadline was observed promptly, unlike the earlier executor-blocking incident.
  It does not identify the stalled filesystem operation or establish the cause of the older occurrences.
  The fixture used `TMPDIR=rust-service/target/native-timeout-fixtures` on the workspace ext4 filesystem; the failure retained nine wire bytes, one connection, and one peak stream.
- **Bounded controls:** Nine syscall-traced concurrent server-library runs, twelve subsequent untraced concurrent runs, two serialized runs, and two isolated round-trip runs passed.
  Each run had a 90-second external deadline and stopped its batch on failure.
  The traced runs included synchronizations taking seconds, but no traced connection timeout; they do not attribute the untraced failure.
  Passing controls do not close the issue or justify permanent serialization.
- **Retained diagnostics:** The native round-trip test now reports the fixture root and a bounded, host-local monotonic timeline on connection failure.
  It records server connection setup, event and author opening, backend lock/worker/init progress, document creation/recovery, and membership opening.
  A controlled blocked-initializer test verifies that the trace distinguishes a started worker from completed initialization and survives caller cancellation.
  The diagnostics are compiled only in server unit tests; public APIs, production logging, synchronization guarantees, and the five-second client timeout are unchanged.
- **Committed-baseline continuation:** On diagnostic commit `81699b94228`, six concurrent server-library runs immediately after recompilation and six warm runs passed with `fsync`/`fdatasync` tracing.
  The final nine runs used Linux `strace --seccomp-bpf` to avoid stops for untraced syscalls.
  Recompilation invalidated only the diagnostic source timestamp, not its contents; no shared Cargo target was cleaned.
  Each run used the same workspace-filesystem fixture location and a 90-second external deadline.
  Correlating the native initializer thread's seven namespace synchronizations showed total syscall time between 5.456 ms and 318.363 ms.
  A 2.398-second synchronization belonged to a different checkpoint-storage test, not the native initializer.
  These successful runs do not establish compilation as a cause or explain the earlier failure.
  An initial broader filesystem trace stopped on a connection-close failure in `server_survives_malformed_and_abandoned_response_streams`, whose configured operation timeout is 50 ms; the target round-trip test passed.
  That failure was preserved separately and is not evidence of the durable-initialization timeout or proof that tracing caused it.
- **Workspace continuation (2026-09-30):** On `88bda6b825e`, one bounded `cargo build --workspace --all-targets` followed by the scoped `./test.sh` gate passed.
  The build recompiled the server; native workspace tests ran alongside the scoped package build.
  Only the native test branch used low-overhead filesystem tracing, extended to directory creation, opens, metadata reads, and path resolution.
  The fixture remained on the workspace ext4 filesystem, with external deadlines of 300 seconds for the build and 600 seconds for validation.
  The native initializer's 32 observed calls spanned 9.936 ms from the first namespace-directory creation attempt through the last ancestor synchronization; its seven synchronizations totaled 6.409 ms.
  No connection timeout or tracer fallback warning occurred.
  This successful trace does not explain the earlier failure; stop repeated passing batches and retain diagnostics for a future normal-validation recurrence.
- **Impact:** Native test runs can fail without an established product or test-harness cause.
  The transport timeout must not be classified as harmless host variability or resolved by a passing retry.
- **Storage findings (2026-09-22):** A durable-file connection failed after 74.44 seconds despite a five-second client operation timeout.
  In a separate successful run, syscall tracing measured `fsync("/")` at 0.964 seconds while document-related synchronizations each took less than one millisecond.
  The namespace was on the separate `/tmp` ext4 mount, but initialization also synchronized the unrelated container overlay root on the runtime thread.
  A controlled seven-second `fsync` delay made the original round-trip test take 16.75 seconds without enforcing its operation deadline promptly.
  With initialization offloaded, the same delay injection produced the expected connection timeout at 5.01 seconds while the blocking worker finished independently.
  The original 74-second incident was not syscall-traced, so these results establish a causal stall mechanism, not attribution of every recorded timeout.
- **Repair and regression evidence:** Unix namespace synchronization stops at a different filesystem, preserving bottom-up synchronization and error propagation within the namespace filesystem.
  The built-in host offloads factory initialization, creation, and recovery while retaining cache ownership through caller cancellation.
  Deterministically blocked factory/create/recovery tests verify executor deadlines and cancellation ownership; file tests verify filesystem boundaries and synchronization error propagation.
  These fixes are implemented by `9f22810a2f0` and retained during checkpoint integration; they are not outstanding repair work.
- **Benchmark scope:** The durable startup failures in the [project overview](historical/PROJECT_OVERVIEW.md#storage-and-core-exploration) may share this mechanism.
  Steady-state durable throughput variance remains unisolated: namespace initialization is not performed for every append, and virtualized storage can make necessary journal synchronization variable.
  The file-storage execution refactor additionally isolates blob, snapshot, checkpoint, metadata, and lazy historical I/O on bounded workers.
  This closes those known executor-blocking paths, not the unattributed timeout investigation or filesystem latency variability.
- **Follow-up:** Capture filesystem syscall timings during a failing run of the instrumented test to distinguish directory creation, canonicalization, namespace synchronization, and other constructor work.
  Retain storage mode, fixture filesystem, elapsed time, server measurements, and the opening timeline alongside that trace.
  Start with low-overhead synchronization tracing (`strace -f --seccomp-bpf -ttt -T -yy -e trace=fsync,fdatasync` on supported Linux hosts), and check for tracer fallback warnings.
  Correlate the failing connection's initializer thread rather than attributing another test's slow syscall to it.
  A timely timeout during genuinely slow required synchronization is distinct from executor starvation that prevents the deadline from being observed.
  Preserve the original failure when retrying; do not increase deadlines or suppress the test without causal evidence.
- **Trigger:** Close the remaining unattributed issue only with causal evidence for the remaining failure, not successful retries or the existence of the initialization fix.

## Intermittent Chromium Runner Fixture Timeout

- **Status:** Open; cause not established
- **Area:** Browser runner launch/cleanup test harness
- **Evidence:** The [checkpoint validation](historical/CHECKPOINT_PLAN.md#validation) aggregate run timed out in the Chromium runner launch/cleanup fixture before `f1d4a366267`.
  All nine fixture tests passed in isolation and the aggregate rerun passed without a targeted fix.
- **Disposition:** Separate from native durable connection timeouts.
  No evidence connects this fixture failure to filesystem initialization, so the storage fixes do not close it.
- **Follow-up:** Preserve the failing fixture name, child-process lifecycle output, and timeout/cleanup stage on recurrence.
  Close only after the failing mechanism is identified and a targeted regression validates its repair.

## Client timeout classification can be lost when cleanup fails

- **Status:** Resolved by the primary-reason and supplementary-error API migration
- **Severity:** Medium
- **Area:** Generic client request deadlines and recovery classification
- **Original evidence:** When a finite request timed out and the stream's cancellation also failed, `FramedStream::cancel_on_error` returned the cleanup error instead of the initiating timeout.
  Author and snapshot handling no longer recognized the timeout, so an uncertain submit, membership append, or snapshot publication could lose its promised ambiguous classification.
  The [iteration 0020 transport report](historical/iterations/0020/phase-2/transport.md) records a deterministic failing regression and a successful compound-error experiment.
- **Impact:** Consumers must not interpret the cleanup failure as evidence that the mutating request did not commit.
  Ordinary successful-cleanup paths do not exercise this defect.
- **Disposition:** The user initially deferred compound error variants in [Decision 0030](historical/decisions/0030-defer-compound-client-errors.md), then approved the struct-based representation in [Decision 0031](historical/decisions/0031-primary-client-error-context.md).
  The client now preserves the primary reason, attaches cleanup errors separately, and retains both through ambiguity promotion and typed conversion.
- **Regression evidence:** [Controlled deadline tests](crates/sea-webtransport/src/client/deadline_tests.rs) cover mutating and nonmutating timeouts, cleanup failures and timeouts, terminal reuse, interrupted cleanup, and no request retry.
  [Typed error tests](crates/sea-webtransport/src/native.rs) verify nested diagnostics, classification, display, and primary causal sources.
  This repair does not resolve the independent intermittent native connection timeout above.

## Rust CI support

- **Status:** Open
- **Severity:** High
- **Area:** Azure DevOps continuous integration (CI) and dependency restoration
- **Evidence:** [Build 424362, log 57](https://dev.azure.com/fluidframework/internal/_apis/build/builds/424362/logs/57) fails while building `@fluidframework/sea-typescript` on 2026-09-19.
  Rust 1.98.1 installs successfully, but Cargo cannot connect to `index.crates.io:443` to download the registry configuration and resolve `bytes`.
  This is consistent with CI network isolation; the Azure DevOps pipeline configures npm feeds but has no equivalent Cargo source replacement.
- **Impact:** The client build fails before completing the generated WebAssembly (WASM) artifacts.
- **Follow-up:** Add crates.io as an upstream to the existing Fluid Azure Artifacts feed used for npm, subject to the required approval.
  Configure CI-scoped Cargo source replacement and `CargoAuthenticate@0`, and verify that the build identity has permission to save packages from the upstream.
  Preserve existing dependency declarations and lockfiles, and keep public development independent of internal feed access.
  Provision the pinned Rust toolchain, `wasm32-unknown-unknown` target, and pinned `wasm-bindgen-cli` through approved paths; Cargo feeds do not provide rustup toolchain or target downloads.
  See [Azure Artifacts Cargo upstream guidance](https://learn.microsoft.com/en-us/azure/devops/artifacts/cargo/cargo-upstream-source?view=azure-devops).
- **Trigger:** Close after a fresh network-isolated CI build restores dependencies through the approved feed and completes the WASM and client builds without direct crates.io access.

## VS Code terminal tools can interfere across subagents

- **Status:** Open tooling limitation; not a Sea runtime defect.
- **Impact:** Concurrent shared-terminal calls can interrupt validation or return results from another worktree. Separate worktrees do not isolate terminal state.
- **Workaround:** Follow the current [terminal coordination procedure](../.github/skills/rust-service-coordination/SKILL.md#terminal-coordination), including actual delegate capability checks and attributable completion evidence.
- **Evidence:** The [execution isolation investigation](historical/EXECUTION_ISOLATION_INVESTIGATION.md) and [0017 retrospective](historical/iterations/0017/retrospective.md) describe tested workarounds and unverified scheduling and cancellation behavior.
- **Trigger:** Revalidate when tool capabilities change or interference recurs. A passing workaround does not establish an upstream fix.

## RS-003: Durable storage has qualified guarantees

- **Status:** Open
- **Severity:** High
- **Area:** Durability
- **Evidence:** `sea-file::DurableStorage` appends checksummed frames and synchronizes each event batch before acknowledgment.
  Deterministic tests cover interrupted tails, grouped synchronization failures, lost acknowledgments, and stable sidecar locks across processes.
  The [power-loss model](crates/sea-file/README.md#power-loss-model) requires truthful synchronization and preservation of the synchronized prefix during later appends or recovery truncation, including a shared tail block.
  Document creation also requires crash-atomic rename and durable namespace synchronization.
  Actual power-cut qualification on target filesystems and devices remains outstanding; media failure, external namespace modification, old writers, and remote storage are outside the model.
- **Impact:** `durable-file` must not be interpreted as a production durability claim.
- **Trigger:** Qualify the stated model with platform-specific power-cut testing before using the backend for production data.

## RS-015: Retention and garbage collection are not implemented

- **Status:** Deferred
- **Severity:** Medium
- **Area:** Content and history lifetime
- **Evidence:** All three `SeaStorage` backends retain every event, snapshot, blob, directory, and unattached upload.
  The composed view establishes dependencies before event and snapshot publication, and recovery checks dependency closure, but no root is later released.
- **Impact:** Storage grows monotonically and stale-position or unavailable-history behavior cannot yet be exercised.
- **Trigger:** Add leases, retention boundaries, and collection when a bounded deployment supplies concrete lifetime requirements.

## RS-018: Authentication and tenant policy are host work

- **Status:** Deferred
- **Severity:** High
- **Area:** Security
- **Evidence:** Sessions are archive-bound and do not expose archive-independent content fetches, but the built-in host accepts opaque archive, author, and session bytes without authenticating them.
- **Impact:** The executable is suitable only for controlled experimental environments.
- **Trigger:** Add a host authorization context and policy before exposing Sea across a trust boundary.

## RS-019: Server configuration is intentionally minimal

- **Status:** Deferred
- **Severity:** Low
- **Area:** Deployment
- **Evidence:** The server accepts bind, TLS, data-root, and optional shutdown-marker arguments; `SEA_STORAGE_MODE` selects one of three compiled-in backends.
  `SEA_MAX_CONNECTIONS` overrides the per-listener connection limit with a validated range of 1 through 4096; its default remains 16.
  Frame and stream limits still use library defaults, and backends cannot be omitted with Cargo features.
- **Impact:** Operators cannot tune frame or stream limits or reduce binary size without source changes.
- **Trigger:** Add validated CLI/environment precedence and backend features when a deployment or binary-size measurement requires them.

## RS-020: Transformation metadata remains visible

- **Status:** Deferred
- **Severity:** Medium
- **Area:** Confidentiality and transforms
- **Evidence:** Session decorators transform event payloads and blob leaves.
  Child order, topology, event ordering metadata, and snapshot metadata remain visible so the server can validate references.
  No separate authenticated plaintext identity is exposed.
- **Impact:** Encryption does not hide archive shape. Names stored as blobs use the same encryption as application content.
- **Trigger:** Design topology protection or plaintext identity only for a concrete consumer requirement.

## RS-022: The Fluid adapter is not a production driver

- **Status:** Deferred
- **Severity:** High
- **Area:** Fluid integration
- **Evidence:** The adapter passes generated local-client and real Chromium SharedTree traces, recursive summary reconstruction, handle reuse, explicit reconnect, and caller-driven resubmission.
  The neutral-session path now projects ordered membership and passes the multi-driver lifecycle smoke; legacy injected benchmark clients retain synthetic membership.
  Authentication, automatic reconnect, offline merge, loading groups, and GC policy remain incomplete.
  Application signals now have a neutral reliable relay and opt-in best-effort datagrams; Fluid uses reliable delivery.
  The remote host permits one signal registration per physical connection lifetime and does not authenticate identities or enforce tenant quotas.
  Existing Fluid signal suites pass; a dedicated Presence convergence suite remains follow-up work.
- **Impact:** The adapter is integration evidence, not a Routerlicious or ODSP replacement.
- **Trigger:** Complete the opt-in integration inventory and connection-policy regressions before claiming production support.

## Codespaces forwarding requires the optional WebSocket transport

- **Status:** Open
- **Severity:** Medium
- **Area:** Browser development workflow
- **Evidence:** As checked on 2026-09-18, [GitHub documents Codespaces forwarding as TCP](https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace), but the native SEA listener uses HTTP/3 over QUIC/UDP.
  Public visibility and HTTPS forwarding do not bridge those protocols.
  See the [investigation findings](historical/CODESPACES_WEBTRANSPORT_PLAN.md#initial-findings-2026-09-18) for implementation evidence, alternatives, and unverified routes.
- **Impact:** Making the default QUIC port public is still insufficient.
  The off-by-default `websocket-stream` adapter and separate TCP listener passed actual SEA collaboration through public forwarding in a Windows Chromium-based integrated browser.
  Native `WebSocketStream` preserves receive backpressure; explicit `WebSocket` and `PreferAvailable` modes also permit ordinary WebSocket for Node and browsers without the streaming API.
  Ordinary reception cannot apply backpressure: the adapter fails on queue overflow rather than silently dropping data, and its per-socket limits do not bound runtime or proxy memory.
  It requires explicit endpoint selection, trusted TLS termination, and a backend-visible Origin allowlist; it is not production authentication.
  Node's built-in WebSocket sends no Origin and requires the separate default-off, direct-loopback admission option; do not enable it on public/forwarded endpoints.
- **Trigger:** Integrate the opt-in adapter into an application-level development workflow with an explicit exposure/authentication policy.
  Preserve FIN/cancellation semantics and the strict modes' independent-stream backpressure; opt into ordinary WebSocket only when its weaker receive guarantees are acceptable.
  Local Chromium and Node flows passed; the user also reported a passing Windows Firefox 156 ordinary-WebSocket collaboration flow through public Codespaces forwarding.
  A logged-out browser run remains unverified.
  See [setup and validation](tests/webtransport-browser/README.md#websocketstream-validation).
