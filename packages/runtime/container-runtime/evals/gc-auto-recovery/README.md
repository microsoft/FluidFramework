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

Vally records trajectories, latency, token usage, and per-criterion results.
This eval does not impose a speed or token threshold that could hide a correct but slower investigation.

## How is the evidence kept separate from the answer?

The package runner resolves this checkout's `HEAD` once per invocation and passes its full commit ID to Vally.
It substitutes the source URL and commit ID into a temporary copy of the spec, because Vally 0.21.0's `oracle` command does not accept `--param`.
The runner removes that copy when the command exits.
Keep the spec self-contained; relative file references would resolve from the temporary directory.
Each trial uses a fresh, shallow, sparse clone from this local repository, so unpublished commits work without a push or a network clone.
Only the container-runtime, datastore, and runtime-utils source directories and the end-to-end GC tests are selected.
The eval, its rubric, and its reference answers are outside that selection.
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

`golden_trajectory` contains hand-authored reference answers for Vally's oracle command.
They are not recorded model runs and make no claims of executing tests.
Normal eval runs grade the actual agent trajectory, not these reference answers.

## How do you run it?

Follow the [repository setup instructions](../../../../../README.md#setup-and-building), and authenticate the Copilot CLI.
Vally is a development dependency of `@fluidframework/container-runtime`; the workspace lockfile selects its installed version.
The runner uses that local dependency, not `npx` or a global Vally installation.
Run these commands from the repository root in PowerShell.

Validate the spec without model calls:

```powershell
pnpm --filter @fluidframework/container-runtime eval:lint
```

Choose the model under test and judge explicitly when running an evaluation.
The model names below are placeholders for models available to your account.
The opt-in environment variable lets Vally use your existing Copilot login.
The runner rejects `--in-place`, which would bypass source isolation.
Vally usage telemetry is disabled in this example; model requests and local eval traces remain enabled.
Host-home mode also exposes persisted Copilot settings to the run.
Use token authentication with `COPILOT_GITHUB_TOKEN` instead when you need an isolated runtime configuration.

```powershell
$env:EVALUATE_USE_HOST_COPILOT_HOME = "1"
$env:VALLY_TELEMETRY_OPTOUT = "1"
pnpm --filter @fluidframework/container-runtime eval --model "<model-under-test>" --judge-model "<judge-model>" --runs 3 --workers 1 --output-dir "$env:TEMP\fluid-gc-eval-results"
```

Three trials per stimulus produce six agent trials and six semantic judgments.
Use `--runs 1 --max-retries 0` for a smoke run.
Use `--tag case=claim` or `--tag case=counterfactuals` to select one stimulus.
Results are written outside the repository.
Review the per-criterion evidence as well as pass rates; a semantic judge is not deterministic ground truth.

## How do you compare models?

Use the same source commit, eval, judge, reasoning settings, and trial count for every model.
Vally accepts a comma-separated model list:

```powershell
pnpm --filter @fluidframework/container-runtime eval --model "<small-model>,<midrange-model>,<strong-model>" --judge-model "<fixed-judge>" --runs 1 --workers 2 --max-retries 0 --output-dir "$env:TEMP\fluid-gc-model-comparison"
```

This smoke comparison runs six trials, not enough to establish a reliable model ranking.
Inspect the answers and failed criteria before increasing the trial count.
Distinguish incorrect reasoning from executor, authentication, timeout, and judge failures.
Keep the raw trajectories and results with the commit ID, installed Vally version, model IDs, and judge settings.
Use multiple trials for later comparisons, and compare per-trial pass rates rather than treating pass-at-least-once as reliability.

These commands are not part of `build`, `test`, or a check-in gate.
A future repository-level Node.js runner can discover package-local `evals/**/eval.yaml` files and run them from one job.
Keep the eval content and dependency with the owning package; the root runner should only coordinate discovery, model settings, and results.
A scheduled job could retain those results for iterative improvement and regression alerts.
No job or alert is configured by this change.
Without `--require-pass`, Vally reports valid failing answers without failing the command; infrastructure and grading errors still fail.
Add `--require-pass` only when the caller needs a nonzero exit for any failed eval verdict.

## How do you check the grader?

Materialize the current-commit environment and parse the reference trajectories without running an agent or judge:

```powershell
pnpm --filter @fluidframework/container-runtime eval:oracle --skip-grade
```

Check that the semantic grader accepts the reference answers:

```powershell
pnpm --filter @fluidframework/container-runtime eval:oracle --judge-model "<judge-model>"
```

Check an empty-answer negative control:

```powershell
pnpm --filter @fluidframework/container-runtime eval:oracle --no-golden-input --judge-model "<judge-model>"
```

With Vally 0.21.0, the negative control should report `baseline OK` and exit with code `0`: `completed` and `prompt` must fail.
The `diff-empty` guard should pass because doing nothing makes no source changes; Vally reports that allowed baseline pass as `N/A`.
The empty answer scores only `0.1`, below the required `1`.
Older Vally versions can report `baseline PROBLEM` and exit with code `1` because the no-edit guard passes without a golden answer.
Do not remove the no-edit guard to suppress that older diagnostic.
This control checks that an absent answer is rejected; it does not measure the judge's ability to reject plausible but incorrect explanations.
For stronger grader calibration, also re-grade deliberately flawed answers that stop at the exact-key map update, omit the previous graph, claim permanent retention, or claim late recovery cancels an emitted Sweep op.
The last two commands make judge calls but do not run a model under test.

Keep the rubrics and reference answers aligned with the current source.
Changes to GC can invalidate expected results and source line citations.
The oracle must still accept the reference answers, but that alone does not establish that they remain correct.
