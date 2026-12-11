# Caveat task language: experiment 0.0

This draft explores [Step 4](general-layer.md#step-4-a-caveat-task-language).
Caveat's existing program decides what is approved, what counts as evidence,
and when an old decision reopens. A task only responds to a request the
program already authorized; a task report is not a payment or a decision.

The first slice asks whether the Step 3 refund guest can be written as a short
checked task instead of hand-written Rust or C. It has a separate
`.cavtask` extension. The checker reads the actual Caveat program interface
and rejects bad report events, agent permissions and payloads before a guest
is built. Both task bodies run in the existing WebAssembly box with no WASI
imports. No main program syntax, runner API, grants or package exports change.

The checker serializes checked operations and embeds them in a fixed Rust
interpreter at build time. The builder emits a sidecar naming the program's
exact source hash, the expected agent and the component hash. The separate
checked loaders in JavaScript and Python compare these against what they
are about to use and pass the checked bytes into the real engine. The
generic box can still run raw Wasm by design; the experimental examples all
use the checked loader. An operator must trust the build record. It is an
integrity check, not a signature or certification. The runner still owns
revision stamping, authority and resource restrictions.

See [draft rules](../../spec/caveat-task-draft.md). Defer ability-bearing tasks
until grant review can be tested end to end. The 1.8 runner can record boxed inputs. The refund parity test
checks the compiled task's two inputs and reports on Jco and Wasmtime.
Playing back recorded task inputs remains separate from ledger replay. The [three-language authoring trial](../../experiments/task-language/refund-trial/README.md)
now measures detection of four seeded refund mistakes. Its original
receipt comparison is extended with a separate reported amount, checked
against the exact approved revision, and a corrected report after refusal.
The [two-measure evaluation](../../experiments/task-language/two-measures/README.md)
adds blind record-only wrong-report review and blind agent authoring cost
(tokens, time, size, and first-time pass) on three unseen `abilities none;`
tasks. The historical review predates input logging.

The trial's result gate requires the two stale-report cases to pass their
source checkers and actually execute. A static rejection in either case fails
the trial. The amount case must show the exact policy refusal, unchanged
records and successful correction on the same ledger; the receipt case must
show the accepted wrong identifier and the independent comparison detecting
it. Mutation checks exercise these requirements against each run's real
observations.

The runnable [JavaScript and Python refund adapters](../../examples/tasks/refund-agent/README.md#check-a-receipt-against-the-provider-record)
also reconcile proposed reports with a provider record read by the runner's
idempotency key. They bind it to the frozen order and check its amount, receipt
and status before reporting. This is a trusted host integration using a
synthetic provider. The three-language trial continues to measure direct
reporting, and ability-bearing tasks still need the input and grant review
described above.

## Second experiment: changed document

The existing claim checker expects a number, not an ID. A bounded conditional
and load-time checks for both numeric outcomes were enough to reuse the same
interpreter. The experiment uses predetermined scores for two fixture document
versions; it does not read documents or replace the existing offline or model
judge. An unknown version stops for human review instead of inventing a score.
The comparison covers identical records, reopening after withdrawal and the original
decision's frozen grounds. A real document-judging task will need an explicit
input boundary reviewed separately.

## Frozen document follow-up

The local host reads a bounded fixture bundle when handling requests, freezes
its classifications and computes content IDs. The example accepts two exact
data records: "Runtime dependencies: none." and "Runtime dependencies:
present." Unrecognized or ambiguous prose is routed to human review. The
ledger receives only the typed fact, version and content ID. The component
does not contain or receive document text, needs no rebuild when the
document changes, and has no added imports. The judgment binds to the
current ledger ground and cites its hash. Tests inspect Wasm and event
bytes for the absence of fixture text.

This demonstrates traceability from a trusted local source adapter, not
semantic validation or proof that the adapter reported truthfully. A
compromised host or forged build record is outside the prototype's threat
model. A governed, signed build record and real-document adapters are
separate design work.
