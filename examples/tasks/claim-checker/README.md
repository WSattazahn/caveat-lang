# Example 3: Claim checker with Claude as a task (no file or code tools)

Adapts [`python/examples/claim_checker.py`](../../../python/examples/claim_checker.py)
into a Step 2 task-runner application following
[the general-layer design note](../../../docs/design/general-layer.md#who-the-wall-holds-against).

Instead of giving the model tools that read files or run code, the **host**
reads `RELEASE_NOTES.md`, records a document snapshot ID (`notes-0.1.0`), and
asks Caveat for a check. The runner invokes the `judge` task with only the
host-supplied text and a request-bound `report` callback. In `--claude` mode,
Claude is invoked with `--tools ""` so it has no filesystem or shell tools, and
its reply is strictly parsed as a single integer `0..100` before reporting
`claim_judged`. The Caveat program — not the model — decides whether the claim
is approved and reopens the standing approval when the file changes.

| File | What it is |
| --- | --- |
| [`claim_checker.cav`](claim_checker.cav) | Two-series Caveat program: `check` (the task request answered by `judge` or human `reviewer`) and `approval` (the standing verdict owned by policy). |
| [`claim_checker.scenarios.json`](claim_checker.scenarios.json) | Three scenarios (`C01`–`C03`): approve then reopen on file change and recheck; late high-confidence answer on a changed document cannot approve; stopped check handoff to human `reviewer`. |
| [`tasks.py`](tasks.py) | Python task module (`keyword_judge` by default, `claude_no_tools_judge` using `claude -p --tools ""`, strict `parse_judge_score`). |
| [`run_demo.py`](run_demo.py) | End-to-end Python demo (`python run_demo.py` offline, or `--claude` with the Claude CLI). |

## Run it

From the repository root (after `npm run build`):

```sh
node kit/bin/caveat.mjs check --strict --unused --withdrawals --names examples/tasks/claim-checker/claim_checker.cav
node kit/bin/caveat.mjs test examples/tasks/claim-checker/claim_checker.scenarios.json
```

With `caveat_lang` installed in Python:

```sh
python examples/tasks/claim-checker/run_demo.py            # offline keyword judge
python examples/tasks/claim-checker/run_demo.py --claude   # Claude CLI with --tools ""
```

## Security boundary in Step 2

As [the general-layer design note](../../../docs/design/general-layer.md#who-the-wall-holds-against)
explains, Step 2 tasks run in the host's Python process, so a model given file
or shell tools could be steered by untrusted text inside a document to tamper
with the store directly. Keeping the boundary clean here means:

1. **The host reads files; the task only scores text.** `run_demo.py` reads
   `RELEASE_NOTES.md` and stores its contents in an in-memory map keyed by
   `doc` ID. The task looks up only `documents[doc_id]`.
2. **Claude runs with zero tools and coordinated cancellation.**
   `claude_no_tools_judge` passes `--tools ""` and `--permission-mode dontAsk`,
   disabling file reads, edits, and command execution. It uses `subprocess.Popen`
   coordinated with the runner's `timeout` (default 30 s) and `request.signal`
   so a slow or reopened request terminates the child process rather than
   letting it outlive its attempt.
3. **Narrow typed report.** The task parses a single integer `0..100`
   (`parse_judge_score`) and sends only `claim_judged { confidence }`, stamped
   with the request's `revision` by the runner.
4. **Policy owns approval and reopening.** Even if a delayed high-confidence
   reply lands after `document_changed` reopened `check@1`, Caveat records it
   on `check@1` for the audit log without committing `approval`.

## What the language made the author work around

1. **Document text cannot travel in the event payload or identifier table.**
   Caveat's `id` parameters share a 1 MiB session-wide text budget and are meant
   for short identifiers, not arbitrary documents
   ([Identifiers 0.1](../../../spec/caveat-identifiers-0.1.md)). The program
   therefore passes only a short `doc` ID (`notes-0.1.0`) as a reading note on
   `docs`, while the host passes the actual text out-of-band via an in-memory
   mapping. Replay (`caveat explain`) reproduces every decision and score
   without re-running the model, but inspecting the original document text
   requires keeping the host's document snapshots beside the ledger.
2. **Separating the work request (`check`) from the standing verdict (`approval`).**
   Because resolving a decision does not reopen it and a task answers one
   series (`check`), using a single series would conflate "the judge answered
   with score 10" with "the claim is approved". Splitting `check` (always
   resolved by `claim_judged`) from `approval` (committed only when
   `confidence >= 70` on a non-withdrawn document, and reopened on
   `document_changed`) keeps both lifecycles clear, at the cost of a second
   decision series and duplicated guard conditions on `on claim_judged`.
3. **Stateless model calls have no remote `lookup`.** Unlike a payment API that
   accepts an idempotency key and supports `findByKey(request.key)`, a
   stateless LLM completion cannot be queried by `request.key` after a timeout.
   The task omits `lookup`, so exhausted tries go directly to `check_stopped`
   and wait for a human `reviewer` (or a fresh `document_changed` +
   `request_check`).
4. **Extracting `doc_id` from `request.grounds` by stream-name prefix (Limit 2).**
   `check@N` holds only the numeric `version` as `request.value`; the task
   retrieves `doc_id` by scanning `request.grounds` for the reading whose
   `name` starts with `"docs@"`.
5. **One active claim check at a time (Limit 1).** Checking multiple claims
   against a release concurrently requires either serializing requests on
   `check` or declaring a routed `for` block over fixed claim slots.
