# When does a wrong refund report get caught?

The ledger approves a synthetic refund of 500, then a corrected refund of 450.
The report carries both a numeric amount and a receipt identifier. The expected
reports are `{revision: 1, amount: 500, receipt: "synthetic-500"}` and
`{revision: 2, amount: 450, receipt: "synthetic-450"}`. These examples make no
payment.

Each language starts with a working report and changes one source fragment at
a time. Each case gets a fresh ledger. The stale-amount case then retries the
corrected report on **that same ledger**, without recreating or reapproving the
second refund.

| Case | .cavtask | Typed Python | TypeScript |
| --- | --- | --- | --- |
| Correct report | Both receipts correct | Both receipts correct | Both receipts correct |
| Omit the required receipt field | Before execution | Before execution | Before execution |
| Have the manager report the refund | Before execution | Before execution | Before execution |
| Report amount 500 for the approval of 450 | At dispatch | At dispatch | At dispatch |
| Report `synthetic-500` with the correct amount 450 | Record comparison | Record comparison | Record comparison |
| Retry corrected amount 450 on the same ledger | Accepted by `ops` after task stop | Accepted by `payments` | Accepted by `payments` |

The three source checkers accept the numeric literal 500: it has the declared
type and lies within the event's bounds. The refund program compares it with
`history_at(refund, revision - 1)`, the frozen approval for the named revision,
before sampling the receipt or resolving the decision. On revision 2, the
runtime returns `policy/reject` with this message:

> The reported amount does not match this refund's approval.

The tests compare the entire snapshot, decision journal and receipt stream
immediately before and after that refused dispatch. They remain identical;
only revision 1 has a receipt and outcome, and revision 2 remains unresolved.
The direct Python and TypeScript examples then call the original correct report
function as `payments`, using the approved value of 450 from the same session.
Both receipts and resolutions are present after that retry.

The boxed task has a distinct recovery lifecycle. A refused report exhausts
its attempt, its lookup reports no answer, and the runner records
`refund_stopped` for revision 2. The status becomes `needs a person`. Its
authorized `ops` sender then reports 450 for that same revision on the same
runner and store. The trial checks report-boundary immutability before the
stop event, including byte equality of the accepted-event log. It does not
claim that the runner's refusal metadata or later stop event leave the store
unchanged. Jco and Wasmtime agree on these observations, final views,
explanations, accepted-event bytes and runner-state bytes.

The separate stale-receipt case reports the correct numeric amounts of 500 and
450 but always sends `synthetic-500` as the receipt. All three implementations
accept it and record that old identifier for revision 2. The independent
expected-receipt comparison detects the mistake. The amount guard does not
authenticate a receipt or prove that a payment took place.

The missing-field and wrong-agent checks remain static. The draft checker now
reports `report fields do not match the Caveat program` when the receipt is
removed and the amount remains. It names the unauthorized agent and event for
the manager case. The generated Python and TypeScript interfaces require both
fields and restrict a named sender of `refunded` to `payments` or `ops`. Mypy
1.19.1 identifies the missing `TypedDict` key and the incompatible dispatch
overload; TypeScript 5.9.3 rejects the calls with `TS2345`. The harnesses inspect
actual checker results and execute every statically accepted case against the
real ledger. A checker or environment failure outside the seeded source is a
failed trial, not a detected mistake.

The result gate also requires the expected detection stage for every case.
Both stale-report edits must pass their checker and run: an unexpected static
rejection fails the trial even when its diagnostic names the edited line. The
amount case must include the exact policy refusal, complete refusal-boundary
immutability observations and successful correction; the stale-receipt case
must show the accepted wrong identifier. `test-results.mjs` mutates copies of
the actual three results to verify that lost execution, missing recovery and
incorrect observations make the gate fail.

The runnable [JS and Python payment adapters](../../../examples/tasks/refund-agent/README.md#check-a-receipt-against-the-provider-record)
separately check provider records by the runner-owned request key before
reporting. The direct sessions and boxed guests measured here use the
pass-through reporting boundary described below, so the table continues to
show the program's own checks and the independent receipt comparison.

## Historical baseline before the amount guard

At `bd83356d3f8bae30f1a2332ff01c08b4ab5aca69`, the refund event contained
revision and receipt but no reported amount. This was the measured table:

| Case | .cavtask | Typed Python | TypeScript |
| --- | --- | --- | --- |
| Correct report | Both receipts correct | Both receipts correct | Both receipts correct |
| Omit the required receipt field | Before execution | Before execution | Before execution |
| Have the manager report the refund | Before execution | Before execution | Before execution |
| Always report `synthetic-500` (`stale-value`) | Record comparison | Record comparison | Record comparison |

The empty draft report was rejected with `unknown statement`. The stale
receipt was accepted and recorded for the second revision in all three arms;
the receipt comparison caught it. This result is preserved as the separate
`stale-receipt` case above. The new `stale-amount` case exercises a field and
policy check that were absent from that baseline.
[Pinned baseline source and results](https://github.com/WSattazahn/caveat-lang/tree/bd83356d3f8bae30f1a2332ff01c08b4ab5aca69/experiments/task-language/refund-trial)

### Earlier TypeScript sender baseline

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
Each uses identical bytes of the repository's
[refund program](../../../examples/tasks/refund-agent/refund.cav); the JSON
results include `programSha256`, and the summary checks it across all arms.
Every compiled task is bound to its checked task source and program, and the
two engines run the same component bytes. The tests retain its SHA-256.

The experiment compares the first detection stage for four source edits and
checks recovery from the stale numeric report. In the machine results,
`runtime`, `recorded` and `matchesExpected` describe the original case, before
correction. For `stale-amount`, `recovery` records the subsequent successful
report separately. Static rejections have `runtime: "not-run"`.

The typed host examples use direct session dispatch with pass-through input
observers. The boxed observer forwards the guest's report unchanged to its
real runner. None of these observers supplies a new validation rule. Packaging
the typed examples as boxed guests, measuring author time, and testing whether
a human notices the stale receipt are separate Step 4 questions.

## Reproduce

On the PR, open the Python workflow and the **same bytes as the npm kit** job.
The **Compare refund report validation across .cavtask, typed Python and TypeScript**
step prints the table and raw observations. The workflow summary also shows
the table.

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
node "$trial/test-results.mjs" cavtask-trial.json python-trial.json typescript-trial.json
node "$trial/summarize.mjs" cavtask-trial.json python-trial.json typescript-trial.json
```
