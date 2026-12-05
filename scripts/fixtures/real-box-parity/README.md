# Real-engine refund parity fixtures

The baseline runs the same handwritten WAT component in both Jco and Wasmtime.
It then runs a copy that instantiates its memory's module a second time: both
engines must refuse that second memory, so every try fails and the request
needs a person, with the same records (D119).
The expanded test builds independent Rust and C implementations from the
repository's `caveat-task-0.1.0.wit`. Neither guest transfers money or has WASI
imports. The host recognizes the request record type alias emitted by the
component toolchain, without granting any additional capabilities.

The test approves a synthetic refund for $500, then approves a corrected
ticket for $450. Each guest reads the approved amount and reports an amount-
specific receipt (`synthetic-500` or `synthetic-450`). Both engines must
preserve the original decision, reopen it on the second approval, and record
the new outcome with its own evidence. The four Rust/C × Jco/Wasmtime runs must
produce byte-identical `events.jsonl` and `runner.json`, and matching views
and explanations. The components themselves must have different hashes.

On a pull request that triggers the Python workflow, open **Checks → Boxed
refund parity (Jco + Wasmtime)**. The report lists the component SHA-256 for
each verified guest, the commit that CI checked out, and a link to the engine
job. A missing receipt or an unsuccessful comparison step leaves the check
red. The report preserves any individual comparisons that completed.

From the repository root, build the native Python package and the JS runtime
as in the Python workflow. Install Jco 1.43.0 and Wasmtime 51.0.0 into the test
environment, not the package. With the repository's pinned Rust compiler and
`wasm32-unknown-unknown` target, wit-bindgen CLI 0.64.0, wasm-tools 1.264.0
and the Clang from WASI SDK 34:

```sh
node scripts/build-refund-guests.mjs /tmp/refund-guests wit-bindgen wasm-tools /path/to/wasi-sdk/bin/clang
node scripts/test-real-box-parity.mjs /path/to/python /path/to/jco-install /tmp/refund-guests/refund-rust.wasm /tmp/refund-guests/refund-c.wasm
```

Omit the two component paths to run only the WAT baseline.
