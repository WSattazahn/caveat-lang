# Example 1: Refund agent

The refund agent from [the general-layer design note](../../../docs/design/general-layer.md#a-worked-example).
Support opens a ticket, a manager approves it, the runner records a durable
`refund_started` event with an idempotency key before invoking the `payments`
task, the task pays and reports `refunded` or `refund_failed`, and a fraud check
can withdraw the ticket and reopen the refund at any point.

| File | What it is |
| --- | --- |
| [`refund.cav`](refund.cav) | The Caveat program (exact program from `docs/design/general-layer.md`). |
| [`refund.scenarios.json`](refund.scenarios.json) | Eleven scenarios (`R01`–`R11`) covering every rule, agent boundary, timeout/stop handoff, late receipt, restart while no longer waiting, stale stop ordering, and amount checks against the named revision. |
| [`tasks.mjs`](tasks.mjs) | Runnable JavaScript task module for `caveat run` and `openRunner` (with an idempotent mock payment provider). |
| [`tasks.py`](tasks.py) | Runnable Python task module for `python -m caveat_lang run` and `open_runner` (using `@runner.task` and `@pay.lookup`). |
| [`run_demo.mjs`](run_demo.mjs) | Live JavaScript runner demo for timeout + late receipt, restart on a reopened request, and a payload naming another request. |
| [`run_demo.py`](run_demo.py) | Live Python runner demo exercising the same three scenarios. |

## Run it

From the repository root (after `npm run build`):

```sh
node kit/bin/caveat.mjs check --strict --unused --withdrawals --names examples/tasks/refund-agent/refund.cav
node kit/bin/caveat.mjs test examples/tasks/refund-agent/refund.scenarios.json
node examples/tasks/refund-agent/run_demo.mjs
```

With `caveat_lang` installed in Python:

```sh
python examples/tasks/refund-agent/run_demo.py
```

Or launch either CLI against a local store directory:

```sh
node kit/bin/caveat.mjs run --tasks examples/tasks/refund-agent/tasks.mjs --store /tmp/refund-store examples/tasks/refund-agent/refund.cav
python -m caveat_lang run --tasks examples/tasks/refund-agent/tasks.py --store /tmp/refund-store examples/tasks/refund-agent/refund.cav
```

## What the live demos show

1. **Time-out followed by a late receipt:** Try 1 exceeds its `timeout`; the
   runner closes try 1's `report` handle so its delayed report is refused
   without changing `events.jsonl`. When tries exhaust and `lookup` finds no
   payout, the runner sends `refund_stopped`, setting `refund.status` to
   `"needs a person"` and listing `refund@1` in `needsAttention()`. A late
   receipt then arrives and is recorded by `ops`, settling `refund@1` and
   reopening the lane for `refund@2`.
2. **Restart while a started request is no longer waiting:** `refund@1` starts
   durably with key `rk_restart_demo`, the runner stops, and `flag_fraud`
   reopens `refund@1` before restart. On restart, `perform` is never called
   again; `lookup` runs once with the recorded key `rk_restart_demo`, and when
   still unanswered the runner sends `refund_stopped` with `waiting: false`.
3. **A payload naming another request:** While handling `refund@1`, the task
   calls `report('refunded', { revision: 2, amount: 15, receipt: 're_wrong' })`. The runner
   refuses it as `input/payload_invalid` before touching the session or store,
   leaving `events.jsonl` byte-for-byte unchanged, then accepts the valid
   report with `revision: 1` stamped by the runner.

## The amount on a receipt

`refunded` requires both the receipt ID and the amount reported by the payment
provider. The JS and Python task modules use the provider's returned `amount`
in both `perform` and `lookup`. The program compares it with the frozen value
of the named `refund@N`, so a report of 500 cannot settle a corrected 450
approval. Refusal leaves the decision, receipts, journal and accepted-event
log unchanged. A corrected report can still settle that same revision.

This check also preserves late receipts: after a newer approval for 450, a
late report for an older 500 revision must still name 500. Receipt IDs remain
opaque; an ID containing `500` with a reported amount of 450 is not an amount
mismatch. The ledger checks the supplied amount against its approval; it does
not independently verify a payment provider's records.

`scripts/test-task-examples.mjs` and `python/tests/test_task_examples.py` exercise
stale provider amounts through both task entry points and verify that the
valid 450 report is accepted after the stale report is refused.

## Check a receipt against the provider record

The runnable JavaScript and Python task modules also check the payment
provider's record before reporting completion. After `refund` returns, the
adapter retrieves the record with the runner-owned `request.key`, using
`findByKey` or `find_by_key`. It checks the proposed result against that record:
the order must match the request's frozen ticket ground, the amount and
receipt must agree, and the status must be an unambiguous payment or decline.
A paid record must have a nonempty receipt ID. The adapter compares IDs as
opaque strings, including when two refunds have the same amount.

A missing, malformed or inconsistent record raises an adapter error before
`report` is called. An unavailable provider read follows the same retry path.
The snapshot and accepted-event log stay unchanged at that verification
boundary. The runner may subsequently recover through `lookup`, retry, or
record its stop and request human attention. A corrected provider record can
settle the original revision on the same ledger.

`lookup` reads by the same recorded key and applies the same order, status and
receipt checks. No record gives no answer. An explicit decline can be reported
as `refund_failed` only when its amount matches the frozen request value;
ambiguous or mismatched evidence leaves the request unresolved. Paid records
continue through the program's amount guard, which compares the supplied
amount with the approval for that revision.

The mock provider returns detached records from payment, lookup and inspection
calls. Changing a proposed receipt therefore cannot change the independent
record used to check it. The integration tests cover a stale receipt with a
correct amount, another order with the same amount, absent or invalid records,
lost responses, and recovery on the same ledger. They also mutate returned
records to check that the provider's stored data remains intact.

This is verification by the host adapter before dispatch. The trusted input
is the provider's by-key read; this in-memory provider is a synthetic example.
The direct-session and boxed [three-language trial](../../../experiments/task-language/refund-trial/README.md)
measures the program's own checks and its independent receipt comparison.
Real provider authentication and payment confirmation require a real provider
integration at this boundary.

## What the language made the author work around

1. **One waiting request at a time per series (Limit 1).** Because only the
   current revision of `decisions refund` can be in force, `request_refund`
   refuses any new ticket while a refund is waiting for its answer, and a
   second unapproved ticket replaces `pending` (causing approval of the older
   order to fail with `policy/not_permitted`). Asking for a second refund after
   the first settles also requires explicitly reopening the settled revision in
   `on approve`, which records `#N approve by manager: reopened because approvals@2`
   in the journal even though the earlier refund was never doubted.
2. **One numeric value per request, plus reading notes for text (Limit 2).**
   `refund@N` carries only `amount` as its decision value. To pass the `order`
   string to the `payments` task, the program attaches `noting order` to
   `tickets`, and the task extracts `order` from `request.grounds` by finding
   the `tickets` reading ground. A request needing multiple string fields would
   require multiple reading streams or an external lookup keyed by one ID.
3. **Irreversible work cannot span multiple revisions on one series (Limit 4).**
   A real payment cannot be undone, so `irreversible strict` would be natural,
   but an irreversible series holds only `limit 1` revision
   ([Foreclosure 0.1](../../../spec/caveat-foreclosure-0.1.md)). Paying
   multiple refunds therefore uses a plain `decisions refund` series rather than
   `irreversible strict`.
4. **Fixed history limit vs. decision windows and identifier ceiling (Limit 5).**
   `refund.cav` keeps the design note's `limit 16` histories, capping one
   ledger at 16 refunds. Switching to `decisions refund window 16` with
   windowed streams and `journal window`
   ([Decision Series Windows 0.1](../../../spec/caveat-decision-windows-0.1.md))
   removes the 16-refund cap, but requires adding a `state` revision counter
   (since `history_count(refund)` caps at 16 and there is no
   `current_revision(refund)` expression yet) and raising the `revision`
   parameters' maximum above 16 (the runner refuses a window series whose
   maximum is not past its window, and the maximum is the most refunds the
   ledger can ever pay, so declare a high one). The amount guard also needs a
   redesign: `history_at(refund, revision - 1)` is valid here because the
   fixed history never prunes earlier revisions. A windowed variant would
   need retained approved amounts keyed by absolute revision, or a mapping
   from retained absolute revisions to their history indices, with an explicit
   policy for receipts whose approval is no longer retained. A revision
   counter alone would not preserve the amount check. Windowing also still
   hits the session-wide identifier table ceiling (~13,000–21,845 refunds with
   `identifiers limit 65536`, three new identifiers per refund: `order`, `key`,
   and `receipt`).
5. **Manual `started` and `stopped` tracking states.** Because the language has
   no built-in `started(series)` / `stopped(series)` status predicate, the
   program maintains `state started = 0;` and `state stopped = 0;` and guards
   `on refund_stopped` with `when revision == history_count(refund)` so a late
   stop for an older reopened request does not overwrite the current request's
   `"needs a person"` status.
