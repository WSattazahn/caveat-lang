# Caveat task-language experiment

Read the [design note](../../docs/design/task-language.md) and the
[one-page draft](../../spec/caveat-task-draft.md). This is an experiment,
not a release or an alternative to the Caveat decision language. The task
only reports the approved synthetic amount back to the existing ledger.

From the repository root, after building the Caveat JavaScript runtime
(`npm run build`, or point `CAVEAT_TEST_RUNTIME` at a local build):

```sh
node experiments/task-language/task.mjs check experiments/task-language/refund.cavtask examples/tasks/refund-agent/refund.cav
node --test experiments/task-language/check.test.mjs
node experiments/task-language/task.mjs build experiments/task-language/refund.cavtask examples/tasks/refund-agent/refund.cav /tmp/task-demo wasm-tools
```

The build needs the repo-pinned Rust toolchain and `wasm32-unknown-unknown`,
plus `wasm-tools` (tested with 1.264.0). With the Rust and C fixture components,
the built Python runtime and the engines installed as in the
[real-engine baseline](../../scripts/fixtures/real-box-parity/README.md):

```sh
node scripts/test-real-box-parity.mjs /path/to/python /path/to/jco-install /tmp/refund-guests/refund-rust.wasm /tmp/refund-guests/refund-c.wasm /tmp/task-demo/task.wasm
```

The test checks matching refund records, including the original $500 decision
and the corrected $450 decision. Nothing is sent to a payment provider.

The [refund authoring trial](refund-trial/README.md) compares the draft checker
with Caveat-generated Python and TypeScript types on three deliberate mistakes.
Its CI summary shows the first stage at which each mistake was detected.

The [two-measure evaluation](two-measures/README.md) tests Step 4 item 19's
blind record-only review (seeded wrong reports) and blind agent authoring cost
(tokens, wall-clock time, code size, and first-time pass rate) across
`.cavtask`, Typed TypeScript, and Typed Python.

## Claim-checker experiment

A second task uses the existing claim-checking ledger. It supplies fixture
scores without calling a model or reading text in the box. The test compares
both real engines and the existing offline Python checker on document withdrawal,
the lower score on recheck, and the stop for an unknown document version.
Event bytes, views and explanations agree in all three runs. The boxed
runner state also matches across engines; the offline reference does not
record a lookup attempt because it has no lookup function.

```sh
node experiments/task-language/task.mjs build experiments/task-language/claim_checker.cavtask examples/tasks/claim-checker/claim_checker.cav /tmp/claim-task-demo wasm-tools
node experiments/task-language/test-claim-parity.mjs /path/to/python /path/to/jco-install /tmp/claim-task-demo/task.wasm
```

## Snapshot-backed trial

Build the guest without any document input. The host adapter consumes the
fixture when it prepares a request, and only sends a typed fact and the
document fingerprint to Caveat. Unrecognized prose stops for human review.

~~~sh
node experiments/task-language/task.mjs build experiments/task-language/snapshot_claim.cavtask experiments/task-language/snapshot_claim.cav /tmp/snapshot-task-demo wasm-tools
node experiments/task-language/test-snapshot-parity.mjs /path/to/python /path/to/jco-install /tmp/snapshot-task-demo/task.wasm
~~~

Keep the trusted `task-binding.json` file created beside `task.wasm`:
the checked loaders refuse an incorrect program, agent, or artifact.
This is an integrity check, not a signature or proof of authorship.
