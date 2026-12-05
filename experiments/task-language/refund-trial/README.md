# When does a wrong refund report get caught?

The ledger approves a synthetic refund of 500, then a corrected refund of 450.
The expected receipt IDs are `synthetic-500` for revision 1 and `synthetic-450`
for revision 2. Each language starts with a working report, then changes one
source fragment at a time. Each case gets a fresh ledger.

| Case | .cavtask | Typed Python | TypeScript |
| --- | --- | --- | --- |
| Correct report | Both receipts correct | Both receipts correct | Both receipts correct |
| Omit the required receipt field | Before execution | Before execution | Before execution |
| Have the manager report the refund | Before execution | Before execution | Before execution |
| Always report `synthetic-500` | Record comparison | Record comparison | Record comparison |

The draft checker rejected the empty report body with the generic diagnostic
`unknown statement`. It named the unauthorized agent and event for the second
mistake. The generated Python and TypeScript interfaces both require a
receipt and allow `payments` or `ops` as the named sender of `refunded`.
With the updated declarations, TypeScript 5.9.3 rejected the `manager`
call with `TS2345` before the ledger opened for that case.

The stale literal was a valid receipt ID in all three implementations.
All three accepted the report and recorded `synthetic-500` for the second
revision while its approved value was 450. The independent expected-receipt
comparison caught the mistake. For the compiled stale task, Jco and Wasmtime
also agreed on the event bytes, runner state, views and explanations.

## Baseline on the original PR head

At 02:08 UTC on December 5, 2026, the original comparison ran on PR #543
at `dbe89f3bfc229abdd96a04b6778043ad94d0b9e5`. TypeScript 5.9.3 accepted
the manager as the sender of `refunded`. The runtime returned
`input/wrong_agent` on the first report, and the receipt stream stayed empty.
[Original comparison source](https://github.com/WSattazahn/caveat-lang/blob/dbe89f3bfc229abdd96a04b6778043ad94d0b9e5/experiments/task-language/refund-trial/typescript/test.mjs) · [GitHub Actions output](https://github.com/WSattazahn/caveat-lang/actions/runs/47464772506/job/145500179983)

## What was measured

The [existing .cavtask](../refund.cavtask) runs as a checked WebAssembly
component on both real engines. The [Python](python/refund.py) and
[TypeScript](typescript/refund.mts) authors call the generated session
interfaces against the native Python and JavaScript/Wasm Caveat runtimes.
Each uses the repository's [refund program](../../../examples/tasks/refund-agent/refund.cav).
The experiment compares the first detection stage for these three source
edits. The typed host examples use direct session dispatch. Packaging them as
boxed guests, measuring author time, and testing whether a human notices the
stale receipt are separate Step 4 questions.

## Reproduce

On the PR, open the Python workflow and the **same bytes as the npm kit** job.
The **Compare three seeded refund mistakes** step prints the table and raw
observations. The workflow summary also shows the table.

For a local run, use the same dependencies as the existing task-language CI
build, including the built JS runtime and Python wheel, Jco 1.43.0, Wasmtime
51.0.0, wasm-tools 1.264.0, and the pinned Rust toolchain. The TypeScript
trial invokes the pinned TypeScript 5.9.3 compiler through npm. From the
repository root, with the test Python environment active:

```sh
trial=experiments/task-language/refund-trial
python -m pip install mypy==1.19.1
python "$trial/python/trial.py" --repo . > python-trial.json
node "$trial/typescript/test.mjs" > typescript-trial.json
node "$trial/cavtask/run.mjs" --repo . --python "$(command -v python)" \
  --jco-root /path/to/jco-install --wasm-tools /path/to/wasm-tools > cavtask-trial.json
node "$trial/summarize.mjs" cavtask-trial.json python-trial.json typescript-trial.json
```
