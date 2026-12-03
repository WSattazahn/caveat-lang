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
