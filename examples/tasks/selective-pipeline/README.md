# Example 2: Selective-rerun pipeline

A three-step pricing pipeline where two independent upstream feeds (`raw_prices`
and `raw_rates`) are cleaned by separate tasks (`price_cleaner` and
`rate_cleaner`) and combined by a downstream task (`report_publisher`).

When QA retracts a bad `raw_prices` batch, Caveat withdraws `raw_prices@1` and
reopens only the decisions whose grounds rest on it (`clean_prices@1` and
`publish_report@1`). `clean_rates@1` rests solely on `raw_rates@1`, so it stays
resolved and `rate_cleaner` is never rerun when corrected prices arrive.

| File | What it is |
| --- | --- |
| [`pipeline.cav`](pipeline.cav) | Windowed three-stage Caveat program (`decisions ... window 16`, `journal window 64`). |
| [`pipeline.scenarios.json`](pipeline.scenarios.json) | Five scenarios (`P01`–`P05`) verifying selective reopening on prices retraction, symmetric selective reopening on rates retraction, late answer on a retracted branch, late answer arriving after a replacement batch without poisoning a later join, and agent/stopped-task guards. |
| [`tasks.mjs`](tasks.mjs) | Runnable JavaScript task module with all three pipeline tasks. |
| [`tasks.py`](tasks.py) | Runnable Python task module registering all three tasks via `@runner.task`. |
| [`run_demo.mjs`](run_demo.mjs) | Live JavaScript demo proving task call counts `{ prices: 2, rates: 1, publish: 2 }` and `dependents('raw_prices')`. |
| [`run_demo.py`](run_demo.py) | Live Python demo proving the exact same selective-rerun counts and grounds. |

## Run it

From the repository root (after `npm run build`):

```sh
node kit/bin/caveat.mjs check --strict --unused --withdrawals --names examples/tasks/selective-pipeline/pipeline.cav
node kit/bin/caveat.mjs test examples/tasks/selective-pipeline/pipeline.scenarios.json
node examples/tasks/selective-pipeline/run_demo.mjs
```

With `caveat_lang` installed in Python:

```sh
python examples/tasks/selective-pipeline/run_demo.py
```

## How selective rerun works

1. `ingest_prices` (batch `P-1`, 100) commits `clean_prices@1` resting on
   `raw_prices@1`; `price_cleaner` runs once and records `cleaned_prices@1`.
2. `ingest_rates` (batch `R-1`, 200) commits `clean_rates@1` resting on
   `raw_rates@1`; `rate_cleaner` runs once and records `cleaned_rates@1`.
3. Once both upstream series are resolved and neither raw input is withdrawn,
   `publish_report@1` commits with `citing latest(cleaned_prices), latest(cleaned_rates), latest(raw_prices), latest(raw_rates)`.
   `report_publisher` runs once and publishes total `200`.
4. `retract_prices` withdraws `raw_prices@1` because `qa_audit`.
   `rests_on_withdrawn(clean_prices)` and `rests_on_withdrawn(publish_report)`
   are true, so both reopen; `rests_on_withdrawn(clean_rates)` is false, so
   `clean_rates@1` stays resolved.
5. `ingest_prices` (batch `P-2`, 120) commits `clean_prices@2`. Only
   `price_cleaner` (call 2) runs; when it reports `cleaned_prices@2`,
   `publish_report@2` commits citing `cleaned_prices@2`, `raw_prices@2`, and
   the **untouched** `cleaned_rates@1` + `raw_rates@1`. `report_publisher`
   (call 2) publishes total `240`. `rate_cleaner` stays at **1 call**.

## What the language made the author work around

1. **Provenance does not propagate automatically across task events.** Because
   `prices_cleaned` enters as a new event sent by `price_cleaner` (Wall Rule 2:
   a task's output is that task's claim), Caveat does not link
   `cleaned_prices@1` to `raw_prices@1` automatically. To make
   `rests_on_withdrawn(publish_report)` fire when `raw_prices@1` is withdrawn,
   `publish_report` must cite **both** the raw upstream readings and the cleaned
   readings (`citing latest(cleaned_prices), latest(cleaned_rates), latest(raw_prices), latest(raw_rates)`).
   In a deeper DAG (4+ hops), repeating every transitive upstream stream on
   every downstream `commit` grows verbose; Step 4's Caveat task language
   addresses carrying input provenance across hops.
2. **Duplicated join rules across every upstream completion event.** Caveat has
   no reactive `when both resolved` trigger independent of an incoming event,
   so the fan-in rules that commit `publish_report` must be written twice —
   once under `on prices_cleaned` and again under `on rates_cleaned`. With `k`
   upstream branches feeding a join stage, those join rules repeat `k` times.
3. **Multi-input task requests read arguments from `request.grounds` (Limit 2).**
   Because `publish_report` combines two numeric inputs (`cleaned_prices` and
   `cleaned_rates`) and two batch IDs (`raw_prices` and `raw_rates`), `commit`
   uses `citing ...` (leaving `request.value` null), and `report_publisher`
   extracts all four values/notes by scanning `request.grounds` by stream-name
   prefix (`name.startsWith('cleaned_prices@')`).
4. **Manual revision counters for windowed decision series.** Using
   `decisions ... window 16` lifts Limit 5 so the pipeline can process more
   than 16 batches, but `history_count(SERIES)` reports the live window count
   (capped at 16) rather than the cumulative revision ordinal. The program
   therefore maintains three manual counters (`prices_rev`, `rates_rev`,
   `publish_rev`) and increments each after `commit` — confirming that a
   built-in `current_revision(SERIES)` expression
   ([Decision Series Windows 0.1](../../../spec/caveat-decision-windows-0.1.md#9-not-in-this-profile))
   would eliminate boilerplate and off-by-one risk in windowed runner programs.
5. **Per-stage start/stop boilerplate.** Each of the three task stages needs
   its own `*_started` / `*_stopped` events, two reading streams, two state
   variables, and six guard/record rules (~10 lines per stage) because Caveat
   has no parameterized event templates or built-in request lifecycle
   predicates.
6. **Serial work per stage (Limit 1).** Each stage processes one batch at a
   time (`ingest_prices` refuses a new batch while `clean_prices` is waiting).
   Concurrent batches for the same stage would require either a routed `for`
   block over fixed slots or a future `Requests` profile.
7. **Separating current-revision outputs from late answers (`late_cleaned_*` streams).**
   Caveat allows a late answer to resolve a superseded revision (`clean_prices@1`)
   after a replacement revision (`clean_prices@2`) has already finished, and has
   no built-in `outcome_value(clean_prices)` or `reading_for(revision)` expression.
   If every answer were appended to `cleaned_prices`, a delayed answer for `P-1`
   would become `latest(cleaned_prices)` and feed stale data into a subsequent
   `publish_report`. The program therefore splits `cleaned_prices` / `cleaned_rates`
   (current non-reopened revisions only) from `late_cleaned_prices` /
   `late_cleaned_rates` (superseded or reopened revisions), retaining late
   answers in history without letting them clobber downstream joins (`P05`).
