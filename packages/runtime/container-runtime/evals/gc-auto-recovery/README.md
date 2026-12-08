# GC auto-recovery reasoning eval

This [Vally](https://microsoft.github.io/vally/) capability eval measures whether an agent can explain Fluid Framework garbage collection (GC) across requests, graph construction, recovery messages, and later GC runs.
It does not change production code or run a Fluid Framework regression test.

## What does it measure?

The eval contains two independent stimuli:

| Stimulus | Required reasoning |
| --- | --- |
| `fact-check-dds-recovery-claim` | Assess a persuasive bug report without accepting its claimed proof. Distinguish immediate tracker state from transitive recovery in the next GC. |
| `predict-graph-and-timing-outcomes` | Predict five variants: a registered distributed data structure (DDS), an absent child node, a back-reference present only in the previous graph, a persistent reference, and recovery processed after a Sweep op was submitted. |

The second stimulus prevents a model from passing by repeating "the bug is false".
It must also identify cases where recovery does not protect the parent.
Neither stimulus receives the earlier conversation or its conclusion.

Each stimulus uses `completed`, `diff-empty`, and a semantic `prompt` grader.
The semantic grader scores each criterion as binary and requires a score of `1`.
The aggregate threshold is also `1`, with positive weights for every grader, so completion cannot compensate for incorrect reasoning.
The rubric requires accurate source citations and causal explanations, not keyword matches.

## How is the evidence kept separate from the answer?

The package runner resolves this checkout's `HEAD` once per invocation and passes its full commit ID to Vally.
It supplies the local repository URL and commit ID through Vally's `--param` options.
Each trial uses a fresh, shallow, sparse clone from this local repository, so unpublished commits work without a push or a network clone.
Only the container-runtime, datastore, and runtime-utils source directories and the end-to-end GC tests are selected.
The eval and its rubric are outside that selection.
Uncommitted source changes and host session history are not copied into the trial.
Commit source changes before evaluating them; changes to the eval itself are read from your working tree.
Vally records the selected source commit in the environment configuration.

Sparse checkout is not an access boundary: Git objects can still contain excluded files.
The prompt prohibits Git-history inspection, reads outside the selected source, external searches, host-file inspection, edits, and dependency installation.
These instructions are not an operating-system security sandbox; use Vally's container backend if evaluating untrusted agents.

The eval is source-only.
It does not require building Fluid Framework or accept invented claims of executing the reported PoC.
The original report did not supply an accessible attachment.
Its logs are part of the claim under evaluation, not verified test evidence.

## How do you run it?

Follow the [repository setup instructions](../../../../../README.md#setup-and-building), and authenticate the Copilot CLI.
Vally is a development dependency of `@fluidframework/container-runtime`; the workspace lockfile selects its installed version.
The runner uses that local dependency, not `npx` or a global Vally installation.
Run these commands from the repository root in PowerShell.

Validate the yaml without model calls:

```powershell
npm --prefix packages\runtime\container-runtime run eval:lint
```

Choose the model under test and judge explicitly when running an evaluation.
The model names below are placeholders for models available to your account.
The opt-in environment variable lets Vally use your existing Copilot login.
The runner rejects `--in-place`, which would bypass source isolation.
Vally usage telemetry is disabled in this example; model requests and local eval traces remain enabled.
Host-home mode also exposes persisted Copilot settings to the run.
For pipeline runs, supply `COPILOT_GITHUB_TOKEN` as a secret instead of enabling host-home mode.

```powershell
$env:EVALUATE_USE_HOST_COPILOT_HOME = "1"
$env:VALLY_TELEMETRY_OPTOUT = "1"
npm --prefix packages\runtime\container-runtime run eval -- --model "<model-under-test>" --judge-model "<judge-model>" --runs 1 --workers 1 --max-retries 0 --output-dir "$env:TEMP\fluid-gc-eval-results"
```

This runs one trial per stimulus: two agent trials and two semantic judgments.
Use `--output-dir` to choose where to save reports and trajectories; add `--junit` for a pipeline test report.

The runner currently selects this GC suite.
These commands are not part of `build`, `test`, or a check-in gate.
Without `--require-pass`, Vally reports valid failing answers without failing the command; infrastructure and grading errors still fail.
Add `--require-pass` only when the caller needs a nonzero exit for any failed eval verdict.

Keep the rubrics aligned with the current source when GC behavior changes.
