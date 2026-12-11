# Container runtime development

## How do I run the evals?

The package provides a garbage collection (GC) reasoning eval through Vally.
It is not part of the build, test suite, or check-in gate.

Run these commands from this package directory:

- `npm run eval:lint` checks the eval YAML and grader configuration without model calls.
  Errors and warnings fail the command.
- `npm run eval -- --model "<model-under-test>" --judge-model "<judge-model>"` runs both GC stimuli and grades the responses.

See the [GC eval instructions](./evals/gc-auto-recovery/README.md#how-do-you-run-it) for setup, authentication, output options, and exit-code behavior.
