# Two decisions, one corrected record

A small runnable comparison of an ordinary TypeScript decision dependency graph and Caveat 1.7.0, inspired by a [blind model recommendation experiment](../agent-discoverability/README.md). It complements the [agent undo-list tutorial](../../docs/tutorials/agent-undo-list/README.md) and [Glowcap comparison](../glowcap/RESULTS.md): here both implementations face the exact same assertions, including correction of an older reading after a newer observation has arrived.

## The fictional museum

`inspect_catalog` and `inspect_condition` record favorable, synthetic observations. `approve_loan` rests on the current catalog reading; `schedule_cleaning` rests independently on the condition reading. `correct_catalog` takes `{"item":1}` (or another held 1-based catalog reading number), records an observed reason, withdraws that exact reading, and runs the authored reopening policy. It does not silently replace the old reading. No real artifact is lent or cleaned.

With the first four events committed, `correct_catalog {"item":1}` leaves the loan in `review` and cleaning `scheduled`. The original decision is still on `catalog_rec@1`; the journal records both its commitment and reopening. If a second catalog reading arrives first, withdrawing the unused second reading does **not** reopen a loan made on the first. A loan reopened by correcting the first can be committed again from the newer unwithdrawn observation, creating a new revision with separate grounds.

## Reproduce

In a new folder, copy the four source and fixture files from this directory. With Node.js 22.18 or newer (the TypeScript baseline uses built-in type stripping), run:

```sh
npm install --no-save caveat-lang@1.7.0
npx --no-install caveat-lang --version
npx --no-install caveat-lang check --strict museum.cav
npx --no-install caveat-lang test museum.scenarios.json
node verify.ts
```

Verified on 2026-12-08 with Node.js 24.22.3 and the published npm tarball `caveat-lang@1.7.0` (SHA-256 `fe3e85ee9983a18327108325f159f66b1a845eba2564aaf1c0e3ab8e648bb0ec`): `validate` loaded the program, strict `check` reported no warnings, and both test commands reported six passed, zero failed. The shared fixture covers the nominal five events, action and correction order, duplicate requests, correction of an earlier vs. unused reading, preservation of frozen grounds across multiple decisions, and the bounded reading history. It makes 45 event attempts, eight expected refusals, in each implementation. `verify.ts` reads the same fixture as the Caveat test command; it checks the specified projection, not every field in a Caveat snapshot. It also checks that refusals do not change the TypeScript projection.

## What each implementation owns

| | Caveat | Dependency-free TypeScript |
|---|---|---|
| Evidence identity and withdrawal | Runtime primitives | Indexed observations and append-only withdrawal records |
| Frozen grounds and revision identities | Runtime decision series | Explicit record construction and stable IDs |
| Selective reconsideration | Generic procedure checks `rests_on_withdrawn` on each candidate; the author chooses when to call it | Generic loop scans current decision records and matches their evidence IDs against withdrawals |
| Ordered history | Runtime journal | Explicit journal appends |
| Rejected events | Runtime transaction | Isolated candidate state via `structuredClone`, published only on success |
| Decision status labels | Declarative bindings | Computed snapshot projection |

This implementation is 52 lines of Caveat (43 nonblank) and 112 lines of TypeScript (109 nonblank, including comments), excluding the test fixture and TypeScript's fixture adapter. The TypeScript reproduces Caveat's exact snapshot shape so that one fixture can check both, which adds code a plain TypeScript app would not need. Line counts are descriptive and style-dependent; neither authoring time nor runtime performance was measured. A more general TypeScript library or a database could supply the same bookkeeping, and a small existing TypeScript project may be simpler to extend. This example is bounded, in memory, and uses simple policies; it does not establish full semantic equivalence, scalability, production safety, or superiority over other rule systems. Its point is to show which bookkeeping lives in application code and which the Caveat runtime supplies.

The policy still decides what gets reconsidered. Caveat records supplied evidence, not whether the evidence is true; it does not execute or reverse an external action. See [Limits](../../docs/LIMITS.md).
