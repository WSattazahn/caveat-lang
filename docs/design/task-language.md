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

The draft checker serializes checked operations and embeds them in a fixed
Rust interpreter at build time. This does not yet implement the roadmap's
runner-supplied task file. The embedding is experimental, and its validation
report describes the checked program digest; the artifact alone is not an
attestation that another runner is using that program. The runner still
validates live reports and owns revision stamping, authority and resources.

See [draft rules](../../spec/caveat-task-draft.md). Defer ability-bearing tasks
until grant review can be tested end to end. Per-input provenance and playback
of recorded task inputs are future work, distinct from the ledger replay
exercised here. The refund comparison is not evidence that the language is
better for authoring; seeded mistakes and typed Python/TypeScript comparisons
in Step 4 still have to be measured.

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

The host explicitly supplies a bounded public fixture bundle at build time.
The same verified text bytes used to calculate an ID are embedded in the
component. The task resolves only the snapshot named by its request, and the
experimental ledger requires the matching ID in a current judgment. This
tests traceability without adding imports, granting filesystem access or
changing the existing claim-checker program.

A matching digest pins content; it does not authenticate the document's author
or prove the judgment true. The document bytes are inside the Wasm artifact:
do not share a component that embeds private input. Dynamic snapshot delivery,
support for more document formats, and a full policy for trusted scorers are
not part of this experiment.
