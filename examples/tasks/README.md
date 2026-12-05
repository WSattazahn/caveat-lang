# Task runner worked examples (from 1.7.0)

Three end-to-end examples for the Step 2 task runner
([Runner 0.1](../../spec/caveat-runner-0.1.md), `caveat-lang/run`,
`caveat_lang.run`, `caveat run`, and `python -m caveat_lang run`), completing
PR 11 of [the general-layer design note](../../docs/design/general-layer.md#pull-requests-in-order).

| Example | Program & scenarios | Live runner tasks | What it demonstrates |
| --- | --- | --- | --- |
| [1. Refund agent](refund-agent/README.md) | [`refund.cav`](refund-agent/refund.cav), [`refund.scenarios.json`](refund-agent/refund.scenarios.json) | JS ([`tasks.mjs`](refund-agent/tasks.mjs), [`run_demo.mjs`](refund-agent/run_demo.mjs)) and Python ([`tasks.py`](refund-agent/tasks.py), [`run_demo.py`](refund-agent/run_demo.py)) | Idempotent start keys, timeout followed by a late receipt, restart while a started request is no longer waiting, Wall Rule 2 wrong-revision refusal, and `ops` handoff. |
| [2. Selective-rerun pipeline](selective-pipeline/README.md) | [`pipeline.cav`](selective-pipeline/pipeline.cav), [`pipeline.scenarios.json`](selective-pipeline/pipeline.scenarios.json) | JS ([`tasks.mjs`](selective-pipeline/tasks.mjs), [`run_demo.mjs`](selective-pipeline/run_demo.mjs)) and Python ([`tasks.py`](selective-pipeline/tasks.py), [`run_demo.py`](selective-pipeline/run_demo.py)) | Windowed three-stage DAG (`decisions ... window 16`, `journal window 64`). Retracting one upstream input reopens and reruns only the steps resting on it; untouched branches stay resolved and never rerun. |
| [3. Claim checker (no-tools Claude task)](claim-checker/README.md) | [`claim_checker.cav`](claim-checker/claim_checker.cav), [`claim_checker.scenarios.json`](claim-checker/claim_checker.scenarios.json) | Python ([`tasks.py`](claim-checker/tasks.py), [`run_demo.py`](claim-checker/run_demo.py)) | Adapts [`python/examples/claim_checker.py`](../../python/examples/claim_checker.py) to a task with zero file-reading or code-running tools (`--tools ""` in `--claude` mode), separating host file reads and policy verdicts from model scoring. |

## Run every example and check

From the repository root (after `npm run build`):

```sh
npm run test:task-examples
```

With `caveat_lang` installed in Python:

```sh
python -m unittest discover -s python/tests -p 'test_task_examples.py' -v
```

## Summary of what the language made authors work around

Each example's README documents its specific authoring friction in detail. Across
all three programs, the concrete workarounds map directly to the open questions
in [the design note](../../docs/design/general-layer.md#what-the-first-version-cannot-do)
and [Decision Series Windows 0.1](../../spec/caveat-decision-windows-0.1.md#9-not-in-this-profile):

1. **Manual revision counters for windowed decision series.** In Example 2
   (`pipeline.cav`), `decisions ... window 16` lifts Limit 5 cleanly, but
   because `history_count(SERIES)` caps at the window size (16), every windowed
   stage must maintain its own `state *_rev` counter. A built-in
   `current_revision(SERIES)` expression would remove this boilerplate across
   all windowed runner programs.
2. **One waiting request per series (Limit 1) and manual reopen-to-advance.**
   All three examples serialize work per series, and Example 1 must reopen a
   settled refund to ask for the next one (recording a `reopened` journal entry
   on normal succession).
3. **One numeric value per request + prefix scanning `request.grounds` (Limit 2).**
   Passing string IDs (`order`, `batch`, `doc_id`) or multiple numeric inputs
   (`cleaned_prices` + `cleaned_rates`) requires reading notes (`noting ...`) or
   multi-reading `citing ...` commitments, with tasks locating arguments by
   scanning `request.grounds` for `"<stream>@"`. Large document bodies
   (Example 3) stay outside the identifier table (1 MiB session cap) via a
   host-supplied lookup map keyed by short `doc_id`.
4. **No automatic provenance flow across task boundaries.** Because task
   outputs arrive as fresh external events (Wall Rule 2), Example 2 must
   explicitly cite raw upstream readings alongside cleaned readings on
   `publish_report` so `rests_on_withdrawn(publish_report)` triggers when a raw
   feed is retracted, and must duplicate fan-in join rules under each upstream
   completion event.
5. **Irreversible multi-request series (Limit 4) and per-stage lifecycle
   boilerplate.** Real payments (Example 1) cannot use `irreversible strict`
   across multiple refunds because irreversible series hold `limit 1` revision;
   every task stage repeats ~10 lines of `started`/`stopped` states, streams,
   and guard rules.
6. **Identifier ceiling on long-running ledgers (Limit 5).** Even with
   decision windows, programs with `id` parameters (such as `order`, `key`, and
   `receipt`) remain bounded by `identifiers limit` (up to 65,536 texts / 1 MiB)
   and rotate ledgers per period or tenant for higher volume.
7. **Late answers on superseded revisions require separate output streams.**
   Because Caveat permits a late answer to resolve an earlier superseded
   revision and has no `outcome_value(SERIES)` expression, Example 2 splits
   current-revision output streams (`cleaned_prices` / `cleaned_rates`) from
   late-answer streams (`late_cleaned_prices` / `late_cleaned_rates`) guarded
   by plain `state` counters so delayed results stay in history without
   poisoning `latest(cleaned_prices)` or leaking reopening provenance.
