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

Each trial uses a fresh, shallow, sparse clone of public Fluid Framework revision `84015f846aa88483e74e95f30930feb8607290e7`.
It includes the runtime packages and end-to-end GC tests.
It does not include this new eval, its rubric, or its reference answers.
No local working-tree changes or host session history are copied into the trial.
The prompt prohibits external searches, host-file inspection, edits, and dependency installation.
These instructions are not an operating-system security sandbox; use Vally's container backend if evaluating untrusted agents.

The eval is source-only.
It does not require building Fluid Framework or accept invented claims of executing the reported PoC.
The original report did not supply an accessible attachment.
Its logs are part of the claim under evaluation, not verified test evidence.

`golden_trajectory` contains hand-authored reference answers for Vally's oracle command.
They are not recorded model runs and make no claims of executing tests.
Normal eval runs grade the actual agent trajectory, not these reference answers.

## How do you run it?

Use Node.js 22.14 or later, Git, and an authenticated Copilot CLI.
These commands pin Vally to `0.19.0` without changing Fluid Framework's dependencies or installing Vally globally.
Run them from the repository root in PowerShell.

Validate the spec without model calls:

```powershell
npx --yes --package @microsoft/vally-cli@0.19.0 vally lint --eval-spec .\evals\gc-auto-recovery\eval.yaml --strict
```

Choose the model under test and judge explicitly when running an evaluation.
The model names below are placeholders for models available to your account.
The opt-in environment variable lets Vally use your existing Copilot login.
Do not add `--in-place`: it bypasses the isolated, pinned source setup.

```powershell
$env:EVALUATE_USE_HOST_COPILOT_HOME = "1"
npx --yes --package @microsoft/vally-cli@0.19.0 vally eval --eval-spec .\evals\gc-auto-recovery\eval.yaml --model "<model-under-test>" --judge-model "<judge-model>" --runs 3 --workers 1 --max-retries 0 --require-pass --output-dir "$env:TEMP\fluid-gc-eval-results"
```

Three trials per stimulus produce six agent trials and six semantic judgments.
Use `--runs 1` for a smoke run.
Use `--tag case=claim` or `--tag case=counterfactuals` to select one stimulus.
Results are written outside the repository.
Review the per-criterion evidence as well as pass rates; a semantic judge is not deterministic ground truth.

## How do you check the grader?

Materialize the pinned environment and parse the reference trajectories without running an agent or judge:

```powershell
npx --yes --package @microsoft/vally-cli@0.19.0 vally oracle --eval-spec .\evals\gc-auto-recovery\eval.yaml --skip-grade
```

Check that the semantic grader accepts the reference answers:

```powershell
npx --yes --package @microsoft/vally-cli@0.19.0 vally oracle --eval-spec .\evals\gc-auto-recovery\eval.yaml --judge-model "<judge-model>"
```

Check an empty-answer negative control:

```powershell
npx --yes --package @microsoft/vally-cli@0.19.0 vally oracle --eval-spec .\evals\gc-auto-recovery\eval.yaml --no-golden-input --judge-model "<judge-model>"
```

The negative control should exit with code `1`: `completed` and `prompt` must fail.
The `diff-empty` guard should pass because doing nothing makes no source changes.
Vally 0.19.0 reports this as `baseline PROBLEM` because it flags any grader that passes without a golden answer.
For this read-only eval, that specific diagnostic is expected: the empty answer scores only `0.1`, below the required `1`.
Do not remove the no-edit guard to make that diagnostic disappear.
This control checks that an absent answer is rejected; it does not measure the judge's ability to reject plausible but incorrect explanations.
Before using scores as a release gate, also re-grade deliberately flawed answers that stop at the exact-key map update, omit the previous graph, claim permanent retention, or claim late recovery cancels an emitted Sweep op.
The last two commands make judge calls but do not run a model under test.

Keep the source revision, rubrics, and reference answers aligned when updating this benchmark.
Changing only the revision can invalidate the expected results and source line citations.
