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
ticket for $450. Each guest reads the approved amount and reports it as the
numeric `amount` field. The Rust and C guests also use amount-specific receipt
IDs (`synthetic-500` or `synthetic-450`); the WAT baseline uses the opaque ID
`real-engine-fixture`. Both engines must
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

The Python driver's optional `checked-refund-trial` mode is used by the
task-language comparison. It observes the real component's report callback
to check atomic refusal of a stale amount, records the runner's subsequent
stop separately, and reconciles the corrected amount through `ops` on the
same ledger. The default `run` and `checked-run` modes remain strict parity
controls requiring both component reports to succeed.

## WASI calls

`rust-wasi/` is a synthetic task written as an ordinary Rust program for
`wasm32-wasip2`: it reads its environment and arguments, the clocks and random
numbers, lists, reads and writes files in its granted folders, tries to leave
them through `..` and a link, opens one file 70 times, and makes web calls to
an allowed loopback server, a refused port, a name that resolves to loopback
and a name that does not resolve. It then drops 33 responses, holds 32 and asks
for a 33rd; tries the request parts and fields WASI's reference host (Wasmtime's
`wasi-http`) accepts or refuses, and what it may take only once; sends an
`ftp` request; sends a path and header bytes the server echoes back; and opens
a socket. Every step turns its outcome into a short word, and the receipt joins
them, so a refusal shows as plainly as a success. It moves no money.

Jco must run it to the expected receipt; Wasmtime must then give the same
records, view and explanations, send the server the same path and header bytes,
and leave the same files in the read-write folder. Build it with the repository's pinned Rust compiler and its
`wasm32-wasip2` target:

```sh
rustup target add wasm32-wasip2
cargo build --locked --release --target wasm32-wasip2 \
  --manifest-path scripts/fixtures/real-box-parity/rust-wasi/Cargo.toml --target-dir /tmp/wasi-guest
node scripts/test-real-box-parity.mjs /path/to/python /path/to/jco-install \
  --wasi /tmp/wasi-guest/wasm32-wasip2/release/caveat_wasi_fixture.wasm
```

The report's **Rust WASI** row gives this component's SHA-256.
