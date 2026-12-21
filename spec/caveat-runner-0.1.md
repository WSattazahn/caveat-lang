# CAVEAT Task Runner 0.1 — running general work beside a checked record

**Status:** stable from 1.7.0 under the [compatibility commitment](../docs/COMPATIBILITY.md); drafted for 1.7. It builds on
[Agents 0.1](caveat-agents-0.1.md),
[Outcomes 0.1](caveat-outcomes-0.1.md),
[Reading Notes 0.1](caveat-reading-notes-0.1.md),
[Interface 0.1](caveat-interface-0.1.md),
[Serve 0.1](caveat-serve-0.1.md),
[Decision Series Windows 0.1](caveat-decision-windows-0.1.md) and the
integration starter ([`kit/docs/STARTER.md`](../kit/docs/STARTER.md)).

A Caveat program decides; it never calls out to the network, filesystem or
host code. The task runner is the one place general work runs beside a Caveat
ledger: JavaScript functions through `caveat-lang/run` and `caveat run`
(PR 9), and Python functions through `caveat_lang.run` and
`python -m caveat_lang run` (PR 10) under [the general-layer design](../docs/design/general-layer.md).

This specification settles the runner's contract — its API, the request and
`report` objects, the runner's state file (`runner.json`), the `caveat run`
protocol (`caveat-run/0.1`) and exit statuses — so both language bindings
stay identical in behavior, event logs and checkpoints.

## 1. The wall

Every runner keeps these rules for task code that uses what it is handed:

1. **Only an accepted event changes the record.** A task receives no session,
   host, store, runtime or save. Its `report` sends only the events listed in
   its declared agent's `sends` list (from `caveat-interface/0.1`), as that
   agent, through the host's single queue. Events that no agent lists are not
   sent by `report`. Any event outside the task agent's `sends` list is refused
   before reaching the host.
2. **A result is a claim by the task that produced it.** The runner sets
   `payload.revision` to the request's integer revision itself and refuses
   without sending any report whose payload names a different `revision`.
   `runner.send`, `caveat run` stdio and `caveat run --http` refuse the
   runner's agent and every task's agent (`input/wrong_agent`).
3. **The program never calls out.** Loading, checking, testing, explaining,
   replaying and restoring a program run no task. Only the runner invokes the
   task functions the caller supplies.
4. **Reading changes nothing.** The `view` handed to a task is deeply frozen
   (read-only). Reading `request` or calling `request.waiting()` changes no
   session state.
5. **Replay never runs tasks again.** Every start, answer and stop is recorded
   as an ordinary event in the store's event log (`events.jsonl`). Replaying
   that log with `caveat explain` or `replayOnto` rebuilds the exact session
   with no tasks loaded, in a session opened under the
   [defaults](caveat-defaults-0.1.md#asking-for-the-defaults) the runner's
   session has.
6. **One standing answer per request, and no started request is dropped.** Each
   start carries a random idempotency `key` recorded in the start event.
   Retries reuse that exact key. When retries run out, the request reopens or
   the program refuses a task report, the runner calls `lookup` at most once
   (if provided) and sends the task's `stop` event if the request still has no
   answer.
7. **Work starts only for a waiting request, once its start is durable.** A
   request is *waiting* while it is its series' current revision, committed,
   not reopened and not resolved (`host.waitingRequest(series) === id`). The
   runner calls `perform` only after the start event is durable in
   `events.jsonl`. When the request reopens or resolves, the runner aborts the
   running try's `signal` and starts no further tries for it.

In Step 2, JavaScript and Python tasks run in the runner's process and are
trusted caller code (see [the threat model](../docs/THREAT_MODEL.md)). Boxed
WebAssembly tasks (Step 3) enforce the wall against untrusted task code.

## 2. Startup validation

`openRunner(options)` (JavaScript) and `open_runner(...)` (Python) validate
every task against the program's `caveat-interface/0.1` before acquiring or
writing the store:

1. **Store requirements.** The store must support the event log (`readLog`,
   `appendLog`), single-writer lock (`acquireLock`), and runner state
   (`readRunnerState`, `writeRunnerState`). Opening holds the single-writer
   lock until `close()` and refuses any store held by another runner or
   log-backed starter host, any store whose checkpoint is not
   `caveat-starter-log-checkpoint/0.1`, or any store whose log does not start
   at sequence 1 and match the checkpoint's `log_sha256`.
2. **Runner agent.** `options.agent` must name a declared agent in
   `interface.agents`, and no task may use it.
3. **Per-task checks.** For each task `{ agent, answers, start, stop, attempts, timeout, perform, lookup }`:
   - `agent` is a declared agent in `interface.agents`, distinct from the
     runner's agent and every other task's agent.
   - `answers` is a declared decision series in `interface.decisions`, distinct
     from every other task's `answers`. Let `N = series.limit` (whether
     declared `limit N` or `window N`). For a `window N` series (`"window":
     true` in the interface), each `max >= N` below is `max > N` instead: a
     window series numbers its requests without end, so a revision
     parameter's maximum is the most requests the series can ever answer.
     When a request's number passes it, the runtime refuses its start event
     with `input/bound_exceeded` and the request waits in `needsAttention()`
     (`needs_attention()` in Python) as `start_refused`. A program meant to
     run long declares a high maximum, up to `1000000000000`.
   - `agent`'s `sends` list is non-empty, and every event in that `sends` list
     declares a `number` parameter named `revision` with `min <= 1` and
     `max >= N`.
   - `start` is a declared event whose sole sender in `interface.agents` is
     the runner's agent, unused as `start` or `stop` by any other task (and
     distinct from `stop`), declaring exactly two parameters: `revision`
     (`number`, `min <= 1` and `max >= N`) and `key` (`id`).
   - `stop` is a declared event whose sole sender in `interface.agents` is the
     runner's agent, unused as `start` or `stop` by any other task, declaring
     exactly one parameter: `revision` (`number`, `min <= 1` and `max >= N`).
   - `attempts` (optional, default `1`) is a positive safe integer (`>= 1`).
   - `timeout` (optional, default `30000` ms in JS / `30` s in Python) is a
     positive finite number.
   - `perform` is a function; `lookup` (optional) is a function when supplied.

Any validation failure throws `RunnerError('config', ...)` without modifying
the store.

## 3. Request object and `report`

When invoking `perform(request, report)` or `lookup(request, report)`:

### `request` (frozen / read-only)

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Revision identifier, e.g. `"refund@2"`. |
| `series` | `string` | Decision series name, e.g. `"refund"`. |
| `revision` | `number` | Positive integer cumulative ordinal, e.g. `2`. |
| `key` | `string` | Idempotency key recorded in the request's `start` event. |
| `value` | `number \| null` | The revision's frozen `commitment_bases[id].value` (or `null` when committed with `citing`). |
| `grounds` | `readonly TaskGround[]` | Frozen list of `{ name, value, note }` for each evidence name in `commitment_grounds[id].evidence`, where `value` and `note` come from the snapshot's reading streams (`null` for non-reading evidence or unnoted readings). |
| `signal` | `AbortSignal` | Aborts when the request reopens or resolves, when the try's `timeout` expires, or when `runner.close()` is called. |
| `waiting` | `() => boolean` | Returns `true` iff `id` is still the current, committed, non-reopened, unresolved revision of `series` (and the runner is open). |
| `view` | `DeepReadonly<View>` | Deeply frozen read-only `View` taken when the try began. |

No property on `request` or `report` exposes the session, host, store, runtime
or save.

### `report(event, payload = {})`

Bound to one try (or one `lookup` call) of one request:

1. If the try has already finished, timed out, or the runner closed, returns
   `{ handled: false, accepted: false, durable, error: { kind: 'closed', message } }`
   without touching the host.
2. If `event` is not in the task agent's declared `sends` list, returns
   `{ handled: true, accepted: false, durable, rejection: { origin: 'input', code: 'unknown_event', message }, sequence }`
   without touching the host.
3. If `payload` is not a plain object, returns a `payload` unhandled result; if
   `'revision' in payload && payload.revision !== request.revision`, returns
   `{ handled: true, accepted: false, durable, rejection: { origin: 'input', code: 'payload_invalid', message }, sequence }`
   without touching the host.
4. Otherwise sets `revision: request.revision`, sends through the task agent's
   scoped host handle (`{ agent: task.agent }`), retries `flush()` until
   durable if accepted, and returns the host's `SendResult`.

## 4. Execution lifecycle and restart

At open and after every durable accepted event, the runner inspects the view
and event log:

1. **Durability first.** If any accepted event is not yet durable in
   `events.jsonl`, the runner retries `host.flush()` before starting any task.
2. **Signals.** For every running try whose request is no longer waiting, the
   runner aborts its `signal`.
3. **Starting a waiting request.** If a task's series has a waiting current
   revision `id` that has neither a `start` event in `events.jsonl` nor a
   recorded `refused_start` in `runner.json`, the runner generates a fresh
   128-bit key (or calls `options.generateKey` when supplied) and sends
   `task.start` as the runner's agent with `{ revision, key }`.
   - If `generateKey` throws, the runner does not start `id` in this pass,
     reports the error (section 6, `step: 'key'`) and goes on to the other
     tasks' requests. The next accepted send, flush or finished try asks for
     a key again.
   - If the program refuses the start, the runner records `refused_start` in
     `runner.json`, never starts `id` again (including across restarts), and
     lists `id` in `runner.needsAttention()` while it remains waiting.
   - Once the start is accepted and durable, the runner begins tries for `id`.
4. **Tries (`perform`).** Before each call to `perform`, the runner increments
   `requests[id].attempts` and persists `runner.json`. After that write
   completes, the runner re-checks that the runner is still open, the request
   is still unanswered, and the request is still waiting (`host.waitingRequest`
   still equals `id`) before invoking `perform(request, report)` bounded by
   `task.timeout` (preventing a task from starting if the request was reopened
   or resolved while `runner.json` was being written).
   - **Success:** the program accepts a report from `task`, or refuses a report
     with `evaluation/already_resolved` (another answer landed first), or the
     request becomes resolved. The runner closes the try's `report` and sends
     no `stop`.
   - **Retry:** `perform` throws, times out, or returns without an accepted
     answer while the request is still waiting and `attempts < task.attempts`.
     The runner closes that try's `report` and retries with the same `key`.
   - **Why a try failed:** a try that ends without an answer while the
     request is still waiting, whether or not another try follows, is added
     to `requests[id].failures` in `runner.json` with its `attempt` number
     and its reason: `error` (it threw), `timed_out` (it ran past
     `task.timeout`) or `no_answer` (it returned without an accepted answer).
     A boxed try that traps, exits, would create a second memory, or whose box
     worker or process stops, is an `error` too. The runner also reports it
     with the value thrown (section 6). A try the runner ended by closing, or
     whose request was reopened or answered meanwhile, is not recorded, nor is
     a try with a refused report, whose `refused_reports` entry already says
     why.
   - **Refused report:** the program refuses a task report with any code other
     than `evaluation/already_resolved`. The runner records the refused report
     in `runner.json` and stops retrying `perform`.
5. **Give-up (`lookup` and `stop`).** When a started request has no answer and
   will not be tried again (tries exhausted, request reopened/superseded, or
   report refused):
   - If the task has a `lookup` function and `!requests[id].lookup_called`, the
     runner sets `lookup_called = true`, persists `runner.json`, and invokes
     `lookup(request, report)` bounded by `task.timeout`. A lookup that ends
     without an answer is recorded and reported the same way, with
     `step: 'lookup'` and no `attempt`.
   - If the request still has no answer after `lookup` (or the task has no
     `lookup`) and no `stop` event has been recorded for `id`, the runner sends
     `task.stop` as the runner's agent with `{ revision }`. If `task.stop` is
     refused because an answer arrived first (`resolved`), the request ends;
     otherwise any refusal is recorded in `runner.json` (`refused_stop`) so the
     runner never loops sending a refused stop.
   - Stopped, start-refused and stop-refused requests remain listed in
     `runner.needsAttention()` until resolved (or cleared by the program).
6. **Restart.** Reopening a store reads `events.jsonl` to recover every
   started request's `key` and every recorded `stop`, and reads `runner.json`
   for `attempts`, `lookup_called`, `refused_start`, `refused_stop`,
   `refused_reports` and `failures`:
   - A started, unanswered, unstopped request that is still waiting with
     `attempts < task.attempts`, `!lookup_called` and no refused reports
     resumes `perform` with its recorded `key`.
   - A started, unanswered, unstopped request that was reopened meanwhile, ran
     out of attempts, had a refused report, or already recorded
     `lookup_called` skips `perform` and proceeds directly to the give-up path
     (calling `lookup` only if `!lookup_called`, then sending `stop` if still
     unanswered).

## 5. The runner's state file (`runner.json`)

Persisted beside `checkpoint.json` and `events.jsonl` via atomic temp-file
write + fsync + rename (through `store.readRunnerState` /
`store.writeRunnerState`). The Caveat program and runtime never read this
file; it is operational state for the runner alone.

```json
{
  "schema": "caveat-runner-state/0.1",
  "source_sha256": "<64-char lowercase hex>",
  "requests": {
    "refund@1": {
      "attempts": 2,
      "lookup_called": true,
      "refused_start": null,
      "refused_stop": null,
      "refused_reports": [
        {
          "event": "refunded",
          "payload": { "revision": 1, "receipt": "r1" },
          "rejection": { "origin": "policy", "code": "reject", "message": "..." }
        }
      ],
      "failures": [
        { "step": "perform", "attempt": 1, "reason": "error" },
        { "step": "lookup", "reason": "no_answer" }
      ]
    }
  }
}
```

Optional keys (`refused_start`, `refused_stop`, `refused_reports`, `failures`)
may be omitted when empty/absent. `failures` lists, in order, each try
(`"step": "perform"`, with its `attempt`) and lookup (`"step": "lookup"`)
that ended without an answer, and its `reason`: `error`, `timed_out` or
`no_answer` (section 4). It holds no message: what a task throws can differ
between languages and engines and can hold secrets, so the value thrown goes
only to `onError` / `on_error` and the CLIs' stderr. Opening refuses a
`runner.json` with a different `schema`, malformed JSON, a malformed
`failures` entry, or a `source_sha256` that differs from the program.
Restoring a store from an older backup forgets starts recorded since that
backup; a person restores one only after checking external services for work
done since the backup.

### 5a. Optional per-try boxed input log (`try-inputs.jsonl`)

When opened with `recordTryInputs: true` (JavaScript), `record_try_inputs=True`
(Python), or `--record-try-inputs` on `caveat run` / `python -m caveat_lang run`,
the runner keeps an append-only JSONL record of every boxed WebAssembly try
(`perform` and `lookup`) in `try-inputs.jsonl` beside `events.jsonl` and
`runner.json` (via `store.appendTryInput` / `store.append_try_input`). When the
option is off (the default), no `try-inputs.jsonl` file is created and existing
store bytes are unchanged.

Each completed or terminated boxed try appends one compact JSON line:

```json
{
  "schema": "caveat-try-inputs/0.1",
  "id": "check@2",
  "series": "check",
  "revision": 2,
  "key": "check:2:k2",
  "agent": "judge",
  "step": "perform",
  "attempt": 1,
  "component_sha256": "<64-char lowercase hex or null>",
  "grant": { "http": [], "dirs": [{ "guest": "/docs", "mode": "ro" }], "clock": false, "random": false, "memory_mb": 64 },
  "request": { "id": "check@2", "revision": 2, "key": "check:2:k2", "value": 2, "grounds": [] },
  "outcome": "returned",
  "inputs": [
    { "seq": 1, "op": "waiting", "result": true },
    { "seq": 2, "op": "fs_open", "dir": "/docs", "path": "doc-v2.txt", "mode": "r", "ok": true, "fd": 1 },
    { "seq": 3, "op": "fs_read", "dir": "/docs", "path": "doc-v2.txt", "offset": 0, "ok": true, "eof": false, "bytes": 49, "sha256": "...", "utf8": "..." },
    { "seq": 4, "op": "report", "event": "claim_judged", "payload": { "revision": 2, "confidence": 10 }, "outcome": "accepted" }
  ],
  "truncated": false
}
```

- **Recorded operations:** `waiting`, `report` (with stamped `revision` and
  `accepted` / `refused` + rejection), granted filesystem calls (`fs_stat`,
  `fs_readdir`, `fs_open`, `fs_read`, `fs_write`, `fs_close`, `fs_mkdir`,
  `fs_unlink` — naming only guest mount paths, never host paths), granted HTTP
  calls (`http`, with sensitive HTTP headers such as `Authorization`,
  `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `*Api-Key*` including
  `X-Goog-Api-Key`, `*Token*`, `*Secret*`, `*Password*`, `*Credential*`,
  `*Signature*`, `*Session*`, URL userinfo, and sensitive URL query/fragment
  parameters such as `key`, `api_key`, `access_token`, `token`, `secret`,
  `password`, `sig`, `signature`, `credential`, `session` redacted to
  `"[REDACTED]"`), and granted clock/random calls (`clock_wall`,
  `clock_monotonic`, `random_bytes`, `insecure_seed`).
- **Byte encoding and hard bounds:** Captured byte payloads always record the
  full byte count (`bytes`) and SHA-256 of the full bytes (`sha256`), plus
  inline `utf8` (for valid UTF-8 without NUL bytes, keeping any leading
  byte order mark) or `base64` capped at
  64 KiB per call (`bytes_truncated: true` when clipped). Every field of every
  recorded entry (URLs, headers, file paths, directory entries, reports,
  captured bodies, and JSON framing) counts against a hard 256 KiB total UTF-8
  line budget per try, and each try records at most 256 calls; calls that
  exceed either bound are omitted and counted in `omitted_events` with
  `truncated: true`. Number the retained calls consecutively starting at 1,
  even when a smaller call fits after a larger one was omitted. Clipping a file
  read, random bytes or a response body sets `truncated: true`. Clipping an
  outgoing HTTP request alone sets only `request_body.bytes_truncated: true`.
- **Error diagnostics on failed tries (from 1.9.0):** When a try ends with
  `outcome: "error"`, the line carries a closed `error_code` and its fixed, safe
  `error` message (both omitted on `"returned"`, `"timed_out"`, and `"closed"`,
  and in earlier logs):

  | `error_code` | Fixed `error` message |
  | --- | --- |
  | `task_error` | `"boxed task failed"` |
  | `box_stopped` | `"boxed task stopped unexpectedly"` |
  | `box_protocol_error` | `"boxed task returned a malformed host message"` |
  | `box_aborted` | `"boxed task was aborted"` |
  | `box_error` | `"boxed task worker failed"` |

  Classification uses only structural failure markers (never `error.message` or
  `str(error)`), so by default **no arbitrary exception text is written** to
  `try-inputs.jsonl`. To additionally record detailed exception text for
  debugging, pass `recordTryErrorMessages: true` (JavaScript),
  `record_try_error_messages=True` (Python), or `--record-try-error-messages`
  (CLI; each requires `recordTryInputs` / `record_try_inputs` /
  `--record-try-inputs` or startup fails). When enabled and the exception yields
  a non-empty message, the line also includes `error_detail`: ASCII control
  characters are collapsed to spaces, lone surrogates are replaced with U+FFFD,
  granted host directory paths (including resolved real paths) are replaced with
  their guest mount paths, URLs apply the same redaction rules as HTTP
  recording, and sensitive header/key-value assignments and `Bearer` tokens are
  redacted to `"[REDACTED]"`. **Redaction is best-effort**: it cannot reliably
  detect unlabeled secrets, custom encodings/formats, or ungranted host paths,
  so treat `error_detail` as potentially sensitive. `error_detail` is capped at
  1 KiB (1,024 UTF-8 bytes) on a Unicode code-point boundary and counts toward
  the 256 KiB total line budget; when clipped, the line includes
  `error_detail_truncated: true` without setting `truncated: true` (so the
  recorded `inputs` remain eligible for offline verification). New writers
  never emit the legacy `error_truncated` field.
- **Replay and failure isolation:** Neither the Caveat runtime, `caveat explain`
  nor `openRunner` startup ever reads `try-inputs.jsonl`. A failed append to
  `try-inputs.jsonl` is reported via `onError` / `on_error` (`step: 'try_inputs'`)
  and does not alter `events.jsonl` or `runner.json`.

### 5b. Offline verification of `try-inputs.jsonl` (`caveat-try-verify/0.1`, from 1.9.0)

`verifyTryInputs` (JS, `caveat-lang/box`), `verify_try_inputs` (Python,
`caveat_lang` / `caveat_lang.run`), `caveat verify-try` and
`python -m caveat_lang verify-try` replay recorded boxed tries strictly offline
against a caller-supplied `.wasm` component (or per-agent component map with
optional `'*'` fallback) and confirm the component reproduces the exact same
sequence of host/WASI calls, reports and final outcome. Both implementations
emit byte-for-byte identical JSON (`caveat-try-verify/0.1`) and formatted text
(`formatTryVerify` / `format_try_verify`).

- **Strict offline guarantee:** Replay executes each try inside a fresh isolated
  worker (`kit/lib/box-worker.mjs`) or child process (`python -m caveat_lang._box`)
  with `recordTryInputs` / `record_try_inputs` enabled and a synthetic grant
  built solely from `record.grant` (guest mount paths only; no host paths,
  no directory access, no network/DNS/sockets, no host clock, and no host RNG).
  Every allowed RPC is served from the recorded `inputs` array in strict
  sequential order (`seq = 1, 2, ...`), and verification is read-only.
- **Input validation and integrity:** Blank lines are skipped while preserving
  1-based physical `line` numbers (leading UTF-8 BOM and `\r\n` are handled).
  Each non-blank line is capped at 1 MiB (UTF-8 bytes; 4× the 256 KiB writer
  cap) and validated against `caveat-try-inputs/0.1` (`grant.memory_mb` in
  `1..4096`, strictly sequential `seq` for replay, known `op`, valid `report` entries,
  optional `error_code` in the closed catalog above, optional non-empty `error`
  and `error_detail` each ≤ 4 KiB UTF-8 permitted only when
  `outcome === "error"` with optional boolean `error_detail_truncated` requiring
  `error_detail`, optional legacy boolean `error_truncated` requiring `error`
  (accepted read-only for compatibility with earlier pre-1.9.0
  `caveat-try-inputs/0.1` recordings and never emitted by new writers), and
  strict finite JSON). Earlier writers numbered omitted calls as well. The
  reader accepts gaps only for `truncated: true` records with strictly increasing
  positive sequence numbers and a total gap count no greater than
  `omitted_events`. This optional count must be a nonnegative integer. Any
  positive count requires `truncated: true` and prevents replay of that try.
  Other tries in the same log remain independently selectable.
  Structural/config errors (invalid JSON, unsupported
  schema, empty log, zero filter matches, missing component, bad `timeout` or
  `line`) throw/raise `RunnerError('config', ...)`. Pre-aborted or cancelled
  `signal` throws/raises `RunnerError('aborted', ...)`.
- **Byte verification and redaction:** Before spawning the worker/child, the
  verifier checks `component_sha256` (when present) and decodes captured input
  bytes (`fs_read`, `random_bytes`, `http.response_body`) using well-formed
  UTF-8 or strict RFC 4648 base64, verifying exact `bytes` length and `sha256`.
  `http.request_body` is validated by length and `sha256` only, so
  `request_body.bytes_truncated: true` remains replayable. This includes earlier
  logs with `truncated: true` where only outgoing requests were clipped and no
  calls were omitted. HTTP request URLs
  and request headers are compared after applying the same redaction rules as
  recording. If any recorded HTTP response header value is `"[REDACTED]"`, the
  verifier sets `redacted_response_headers: true` on that try's result (a
  component that ignores the header still verifies; one that depends on the
  secret value may diverge, and the flag records why).
- **Optional `events.jsonl` cross-check:** When `events` is supplied (or
  automatically when `--store <dir>` contains `events.jsonl` unless overridden
  by `--events`), every recorded report with `outcome: "accepted"` is matched
  1-to-1 against `events.jsonl` by `agent`, `event`, and canonical JSON
  `payload`. When no `line` filter is active, any remaining unmatched event in
  `events.jsonl` from a checked `(agent, revision)` also fails with
  `events_mismatch`.
- **Report shape (`caveat-try-verify/0.1`):**
  - Top level: `schema`, `ok` (`mismatched === 0 && unreplayable === 0`),
    `checked`, `verified`, `mismatched`, `unreplayable`, `events_checked`,
    `tries`.
  - Per try: `line`, `id`, `series`, `revision`, `key`, `agent`, `step`,
    `attempt` (for `perform` only), `status` (`"verified" | "mismatch" | "unreplayable"`),
    `component_sha256`, `recorded_outcome`, `replayed_outcome` (`null` if not
    started or aborted on divergence), `inputs_replayed`, `reports`, optional
    `redacted_response_headers`, optional `reason` and `detail` (when
    `status !== "verified"`), optional `replayed_reports` (when
    `status !== "verified"` and canonical replayed reports differ from
    `reports`), and optional `events_matched` (when `events_checked` is true).
- **Reason codes:**
  - `unreplayable`: `truncated_log` (`truncated: true` except for the
    outgoing-request case above),
    `truncated_input_bytes` (`bytes_truncated: true` on `fs_read`,
    `random_bytes`, or `http.response_body`), `non_deterministic_outcome`
    (recorded `outcome` is `timed_out` or `closed`).
  - `mismatch`: `component_sha256_mismatch`, `corrupted_input` (length,
    SHA-256, base64, UTF-8, or digest field mismatch), `call_mismatch`
    (wrong op, path, mode, offset, URL, redacted headers, request/written body
    bytes, random length, fd, or extra call), `report_mismatch` (wrong event
    name or canonical payload), `outcome_mismatch` (`returned` vs `error`; the
    optional `error_code`, `error`, `error_detail`, `error_detail_truncated`,
    and legacy `error_truncated` fields are diagnostic only and are not compared
    during verification),
    `unconsumed_inputs` (try ended before consuming all recorded inputs),
    `replay_timeout` (exceeded per-try `timeout`; `replayed_outcome` is
    `"timed_out"`), `events_mismatch` (missing accepted report or unaccounted
    event in `events.jsonl`).

## 6. Library APIs (`caveat-lang/run` and `caveat_lang.run`)

### JavaScript (`caveat-lang/run`)

Exports of `caveat-lang/run` (`kit/lib/run.mjs`, `kit/lib/run.d.mts`):

- `RUNNER_STATE_SCHEMA = 'caveat-runner-state/0.1'`
- `RUN_SCHEMA = 'caveat-run/0.1'`
- `TRY_INPUTS_SCHEMA = 'caveat-try-inputs/0.1'`
- `RunnerError` (`kind`: `'config' | 'store' | 'source' | 'agent' | 'fatal' | 'closed' | 'aborted' | 'unknown'`)
- `openRunner(options): Promise<CaveatRunner>` (accepts optional `box` from
  `caveat-lang/box` and `protectedPaths` when any task supplies `component` +
  `grant` instead of `perform` / `lookup`). The optional `onError(report)` is
  called for each failed try (`{ step: 'perform', attempt, reason, id,
  series, revision, error }`), each failed lookup (`{ step: 'lookup', reason,
  id, series, revision, error }`) and each `generateKey` that throws
  (`{ step: 'key', id, series, revision, error }`), with the value thrown as
  `error` (`undefined` when the try timed out or returned). What it returns or
  throws changes nothing.
- `createRunServer({ runner, program }): RunServer`

Exports of `caveat-lang/box` (`kit/lib/box-node.mjs`, `kit/lib/box-node.d.mts`,
Step 3, from 1.7.0):

- `COMPONENT_WORLD = 'caveat:task@0.1.0'`,
  `HOST_INTERFACE = 'caveat:task/host@0.1.0'`
  ([`spec/wit/caveat-task-0.1.0.wit`](wit/caveat-task-0.1.0.wit))
- `inspectComponent(bytes, options?)`, `isAllowedComponentImport(name)`,
  `validateTaskComponent(bytes, options?)`
- `isBlockedIp(ip)`, `isLoopbackIp(ip)`, `normalizeHttpOrigin(entry, options?)`,
  `normalizeGuestMountPath(guest)`, `normalizeGrant(grant?)`,
  `isAncestorOrEqual(ancestor, target, options?)`, `pathsOverlap(a, b, options?)`
- `validateProtectedDirs(dirs, protectedPaths?)`,
  `executeGrantedHttp(request, grant, options?)`
- `createJcoBox({ jco, maxComponentBytes?, maxReportBytes?, prepareTimeout?, lookupFn? })`:
  wraps a caller-supplied `@bytecodealliance/jco` module (`caveat-lang` remains
  strictly zero-dependency) and executes every boxed try inside a Node `Worker`
  (`kit/lib/box-worker.mjs`) with Caveat's deny-by-default WASI 0.2 host shim
  and preemptive `worker.terminate()` on timeout, cancellation or `close()`.
  Also exposes `prepareReplay({ agent, component })` (from 1.9.0) for offline
  verification without touching host directories or `lookupFn`.
- `TRY_VERIFY_SCHEMA = 'caveat-try-verify/0.1'`, `parseTryInputs(text)`,
  `verifyTryInputs({ box, tryInputs, components, events?, id?, agent?, line?, timeout?, signal? })`
  (`timeout` in milliseconds, default `30000`), and `formatTryVerify(report)`
  (from 1.9.0, Section 5b).

`CaveatRunner` members:

- `state`, `agent`, `sourceSha256`, `sequence`, `durable`
- `send(event, payload?, options?)`: sends application events; refuses the
  runner's agent and every task's agent with `input/wrong_agent`.
- `view()`, `snapshot()`, `resync(clientSequence)`, `assessment(decision)`,
  `permits(decision)`, `waitingRequest(series)`, `history(decision)`,
  `dependents(name, options?)`, `archive()`, `explain()`
- `flush()`: retries pending log/checkpoint/archive writes and resumes scheduling.
- `needsAttention()`: returns frozen summaries of requests requiring human
  attention (`reason`: `'stopped' | 'start_refused' | 'stop_refused'`), each
  with its `refusedReports` and its `failures` as `runner.json` records them.
- `idle()`: resolves once all triggered starts, tries, lookups and stops have
  settled (or the runner closes).
- `close()`: aborts running task signals, waits for in-flight workers to
  finish unwinding, and closes the underlying host (releasing `store.lock`).

### Python (`caveat_lang.run` and `caveat_lang.open_runner`)

Exports of `caveat_lang.run` (also re-exported from `caveat_lang`):

- `RUNNER_STATE_SCHEMA = "caveat-runner-state/0.1"`
- `RUN_SCHEMA = "caveat-run/0.1"`
- `TRY_INPUTS_SCHEMA = "caveat-try-inputs/0.1"` (from 1.8.0)
- `TRY_VERIFY_SCHEMA = "caveat-try-verify/0.1"` (from 1.9.0)
- `COMPONENT_WORLD = "caveat:task@0.1.0"`, `HOST_INTERFACE = "caveat:task/host@0.1.0"`
- `RunnerError` (subclass of `CaveatError`, with `.kind`)
- `TaskGround`, `TaskRequest` (`signal: threading.Event`, deeply read-only `view`), `TaskSummary`
- `inspect_component(data, *, max_component_bytes=...)`, `is_allowed_component_import(name)`,
  `validate_task_component(data, *, max_component_bytes=...)`, `is_blocked_ip(ip)`
- `create_wasmtime_box(wasmtime_module, *, max_component_bytes=..., max_report_bytes=..., prepare_timeout=..., lookup_fn=...)`:
  wraps a caller-supplied `wasmtime` module (`caveat-lang` remains strictly
  zero-dependency) and executes each boxed try inside a fresh spawned child
  process (`python -m caveat_lang._box`) with `epoch_interruption`,
  `Store.set_limits`, and forced `terminate()`/`kill()` on timeout,
  cancellation or `close()`. The child links `caveat:task/host@0.1.0` and
  Caveat's own WASI 0.2 host (`caveat_lang/_box_wasi.py`), which gives a
  component the same files, clocks, random numbers and web calls under its
  grant, with the same answers, as the Node runner; every file and web call
  crosses to the parent, which confines it to the grant. With a `wasmtime`
  whose component API cannot define host resources, a component that imports
  a WASI interface is refused when the runner opens, with `RunnerError` kind
  `config`, unless the engine module supplies its own host (`run_component`)
  (D117). The child runs in the folder holding `caveat_lang`, and a
  read-write `grant.dirs` entry may not overlap a folder it loads code from
  (D121).
- `open_runner(source, store, *, agent, tasks=None, generate_key=None, module_bindings=None, flush_retry_delay=0.01, box=None, protected_paths=None, on_error=None, defaults=None) -> Runner`
  (`defaults`, from 1.10.0: the [defaults](caveat-defaults-0.1.md#asking-for-the-defaults)
  a new store's session is opened under, `1` or `2`)
  - Pass `tasks=[...]` to validate and begin scheduling immediately (supporting
    Step 2 `perform`/`lookup` callables and Step 3 `component`/`grant` tasks),
    or omit `tasks` to register tasks with `@runner.task(...)` / `@fn.lookup` or
    `runner.component_task(...)` before `runner.start()`, `runner.send(...)`, or
    `runner.idle()`.
  - `timeout` is specified in seconds (default `30.0`).
  - `on_error(report)` receives the same reports as JavaScript's `onError`,
    as a dict whose `error` is the exception raised (or `None`), on a runner
    thread. What it returns or raises changes nothing. Each
    `needs_attention()` item lists its `failures`.
- `create_run_server(runner, *, program=None, store_path=None, runtime=None) -> RunServer`
- `parse_try_inputs(text)`, `verify_try_inputs(box, try_inputs, components, *, events=None, id=None, agent=None, line=None, timeout=30.0, signal=None)`
  (`timeout` in seconds, default `30.0`, matching `open_runner`; `signal` is an
  optional `threading.Event`), and `format_try_verify(report)` (from 1.9.0,
  Section 5b).

`Runner` is a context manager with snake_case equivalents (`source_sha256`,
`waiting_request`, `needs_attention`, `send`, `flush`, `view`, `snapshot`,
`resync`, `assessment`, `permits`, `history`, `dependents`, `archive`,
`explain`, `idle`, `start`, `close`) and produces byte-for-byte identical
`events.jsonl`, `runner.json`, snapshots, views and explanations to the
JavaScript runner on shared inputs. Python's `idle(timeout=None)` also takes
an optional limit in seconds on the whole wait. It returns `True` once the
work has settled (or the runner is closing) and `False` if the limit passed
first, with work still running.

## 7. `caveat run` and `python -m caveat_lang run` CLIs (`caveat-run/0.1`)

```text
caveat-lang run [--runtime <dir>] [--defaults <1|2>] [--tasks <module>]
                [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]...
                [--grant-http <agent>=<origin>]...
                [--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>]...
                [--grant-clock <agent>]... [--grant-random <agent>]...
                [--allow-loopback-http <agent>]...
                --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>

python -m caveat_lang run [--defaults <1|2>] [--tasks <module_or_file>]
                          [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]...
                          [--grant-http <agent>=<origin>]...
                          [--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>]...
                          [--grant-clock <agent>]... [--grant-random <agent>]...
                          [--allow-loopback-http <agent>]...
                          --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>
```

`--defaults <1|2>` (from 1.10.0) names the defaults a new store's session is
opened under: `1` for Caveat 1's, as every 1.x release opens it, or `2` for
Caveat 2's ([Defaults 0.1](caveat-defaults-0.1.md#asking-for-the-defaults), Caveat
2.0's from 2.0.0-rc.1). A session the runner resumes from the store's
checkpoint keeps the defaults it has. A runtime that opens no session under
the defaults asked for is reported as a runtime that cannot be loaded is: a
ready line with `ready: false` and `"kind":"runtime"`, and exit status `2`.

### Task module format

- **JavaScript (`--tasks`):** loaded as an ES module exporting `agent`
  (optional if `--agent` is passed on the CLI) and `tasks` (array of
  `TaskDefinition`), either as named exports or properties of `default`.
- **Python (`--tasks`):** a `.py` file path or importable module name exporting
  `agent` (optional if `--agent` is passed on the CLI) and either `tasks`
  (sequence of task definition mappings) or `register(runner)` (registering
  tasks with `@runner.task(...)`), plus optional `generate_key`.
- **Boxed component tasks (`--component`, or a task with `component`):** a
  JavaScript `--tasks` module may export `box` (from `createJcoBox`).
  Otherwise `caveat run` imports `@bytecodealliance/jco`, which `caveat-lang`
  does not install, looking from the folder it runs in first and then beside
  the package, so a project's own copy works under `npx` or a global install;
  without one it prints a ready line with `ready: false` and exits `2`. The
  Python CLI imports `wasmtime` from the environment it runs in.

### Ready line and operations

On start, `caveat run` prints one JSON ready line to stdout:

```json
{
  "schema": "caveat-run/0.1",
  "ready": true,
  "program": "refund.cav",
  "agent": "runner",
  "tasks": [{ "agent": "payments", "answers": "refund", "start": "refund_started", "stop": "refund_stopped" }],
  "store": { "path": "refund-store" },
  "runtime": { ... }
}
```

With `--http <port>`, the ready line also includes `http: { url, host, port, token, disabled }`,
enforcing the exact same loopback security rules as `caveat serve --http`
([Serve 0.1](caveat-serve-0.1.md#local-http)): `127.0.0.1` only, 256-bit
constant-time bearer token, refuse any `Origin` header, refuse non-loopback
`Host` headers, `POST /` with `application/json` UTF-8 JSON object bodies, and
`close` disabled over HTTP unless `--allow-close` is passed.

Supported JSON request operations (stdio JSON lines or HTTP `POST /`):

| `op` | Fields | Behavior |
| --- | --- | --- |
| `dispatch` | `event`, `payload?`, `agent?`, `snapshot?`, `view?` | Calls `runner.send(...)`. Refuses runner and task agents (`input/wrong_agent`). |
| `view` | — | Returns `{ id, ok: true, view }`. |
| `snapshot` | — | Returns `{ id, ok: true, snapshot }`. |
| `explain` | — | Explains the current ledger from the store's event log and archive. The log is sent again to a session opened under the defaults the runner's session has. |
| `dependents` | `of` | Returns `runner.dependents(of, { archive })`. |
| `undoList` (from 1.10.0) | — | Returns `{ id, ok: true, report }`, the `caveat-undo/0.1` report of the runner's session ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md), section 3). Read-only. |
| `needsAttention` | — | Returns `{ id, ok: true, requests }`. |
| `idle` | — | Waits for `runner.idle()` and returns `{ id, ok: true, sequence }`. |
| `close` | — | Closes the runner cleanly and exits `0`. |

`restore` and `drainArchive` are **permanently refused** on both stdio and
HTTP, regardless of flags: a restore would replace the record without matching
event-log entries (wall rule 5), and the store already retains the archive.

### Failed tries on stderr

Stdout carries only the ready line and responses. Both CLIs write one line to
stderr for each try, lookup or key that failed, with the message of what was
thrown when there is one:

```text
caveat run: refund@1 perform try 1 error: provider said 502
caveat run: refund@1 perform try 2 timed_out
caveat run: refund@1 lookup no_answer
caveat run: refund@2 key error: key service down
```

### Exit statuses

| Exit | Meaning |
| --- | --- |
| `0` | Closed cleanly (via `close`, stdio EOF, or `SIGINT`/`SIGTERM`). |
| `1` | A fatal session or store error ended the runner. |
| `2` | Invalid arguments, program failed to load, task module failed to load or failed startup validation, store locked/corrupt/mismatched, or HTTP listener failed to bind. |

### `caveat verify-try` and `python -m caveat_lang verify-try` (from 1.9.0)

```text
caveat-lang verify-try [--json] [--timeout <ms>] [--events <events.jsonl>]
                       [--id <rev>] [--agent <name>]
                       [--component <file.wasm> | --component <agent>=<file.wasm>]...
                       [--store <dir> | <try-inputs.jsonl>]

python -m caveat_lang verify-try [--json] [--timeout <ms>] [--events <events.jsonl>]
                                 [--id <rev>] [--agent <name>]
                                 [--component <file.wasm> | --component <agent>=<file.wasm>]...
                                 [--store <dir> | <try-inputs.jsonl>]
```

- Both CLIs accept `--timeout <ms>` as a positive integer in **milliseconds**
  (default `30000`), even though the Python library function
  `verify_try_inputs` takes `timeout` in seconds.
- `--store <dir>` reads `<dir>/try-inputs.jsonl` and also cross-checks accepted
  reports against `<dir>/events.jsonl` when present (unless `--events` names
  another file). Pass either `--store <dir>` or `<try-inputs.jsonl>`, not both.
- `--component` is repeatable: pass at most one unnamed `<file.wasm>` (used as
  the `'*'` fallback) and/or `<agent>=<file.wasm>` mappings.
- Node auto-loads caller-installed `@bytecodealliance/jco` from the current
  working directory first (falling back to package resolution); Python
  auto-loads caller-installed `wasmtime`.
- `--json` writes one compact `caveat-try-verify/0.1` JSON line to stdout;
  without `--json`, stdout receives `formatTryVerify` / `format_try_verify`.
- Exit statuses: `0` every checked try verified (`ok: true`), `1` at least one
  try mismatched or was unreplayable (`ok: false`), `2` invalid arguments,
  unreadable/invalid file, missing component mapping, zero matching tries, or
  missing/unloadable `@bytecodealliance/jco` / `wasmtime`.

## 8. Changes

- 2026-12-01 (0.1, draft for 1.7): initial contract specification for PR 9
  (`caveat-lang/run`, `caveat run`) and PR 10 (`caveat_lang.run`,
  `python -m caveat_lang run`).
- 2026-12-01 (PR 10): implemented Python task runner (`caveat_lang.run`,
  `caveat.open_runner`, `python -m caveat_lang run`), added shared JS/Python
  byte-parity fixture (`tests/fixtures/runner-parity/refund.fixture.json`), and
  re-checked waiting/answered state after persisting `runner.json` attempts
  before calling `perform` in both runners.
- 2026-12-02 (PR 11): added the three Step 2 worked examples
  ([`examples/tasks/README.md`](../examples/tasks/README.md)): refund agent,
  selective-rerun pipeline, and no-tools Claude claim checker, each with
  scenarios, live runner demos, and documented language workarounds.
- 2026-12-02 (PR 13): added Step 3 design note
  ([`docs/design/boxed-tasks.md`](../docs/design/boxed-tasks.md)) settling
  WASI 0.2 baseline (`caveat:task@0.1.0`), engine/isolation architecture,
  zero-dependency caller-supplied engine adapters, and boxed-task threat model
  promises ahead of PRs 14–16.
- 2026-12-02 (PR 14): added canonical WIT contract
  ([`spec/wit/caveat-task-0.1.0.wit`](wit/caveat-task-0.1.0.wit) with
  `use host.{request};`) and implemented the JavaScript capability-boxed
  WebAssembly runner (`caveat-lang/box`, `kit/lib/box.mjs`,
  `kit/lib/box-node.mjs`, `kit/lib/box-worker.mjs`), `openRunner({ box, protectedPaths })`
  component tasks, and `caveat run --component` / `--grant-*` CLI flags.
- 2026-12-02 (PR 15): implemented the Python capability-boxed WebAssembly runner
  (`caveat_lang._box_policy`, `caveat_lang._box`, `create_wasmtime_box`,
  isolated child process `python -m caveat_lang._box`, `open_runner(..., box=...)`,
  `runner.component_task(...)`, and `python -m caveat_lang run --component` /
  `--grant-*` flags) and proved byte-for-byte parity with Node's boxed runner on
  `tests/fixtures/runner-parity/refund.fixture.json`.
- 2026-12-05: the Python boxed runner refuses at startup a component that
  imports a WASI interface (D117), since its child links only
  `caveat:task/host@0.1.0`; before, such a component passed startup and every
  try failed. The Node runner's WASI shim answers `metadata-hash`,
  `metadata-hash-at`, `is-same-object` and `future-trailers`, examines a path
  without following its last link when asked, and answers `unsupported` for
  the file calls it does not provide (D118). A JavaScript scheduling pass
  that throws (a caller's `generateKey`, say) ends that pass, as in Python,
  instead of the process; the next accepted send, flush or finished try
  schedules again (D122).
- 2026-12-05: a boxed try gets one linear memory, so `memoryMb` /
  `memory_mb` holds for the whole try (D119). Both runners refuse at startup a
  component whose core modules define more than one memory, at any nesting
  depth, and fail a try that would create a second memory (a module
  instantiated twice). Before, each memory had its own limit, so a component
  with several memories could use several times its grant.
- 2026-12-05: the Python boxed runner gives a component Caveat's own WASI 0.2
  host (`caveat_lang/_box_wasi.py`): the same files, clocks, random numbers
  and web calls under its grant, with the same answers, as the Node runner,
  shown in CI by a Rust program built for `wasm32-wasip2` on both engines. It
  refuses a WASI-importing component at startup (D117) only when its
  `wasmtime` cannot define host resources. The box child runs in the folder
  holding `caveat_lang`, with `-s` (and `-P` on Python 3.11 and later), so
  modules in the runner's working folder or the user's site folder do not
  load in it, and a read-write `grant.dirs` entry may not overlap the folder
  holding `caveat_lang`, the engine's folder, the standard library or the
  Python installation (D121). Both runners close a file when the guest drops
  its last handle, so the 64 open files a try may hold count only files it
  still holds (D126); name refused web calls `destination-IP-prohibited` and
  give `DNS-error` its record, which the guest would otherwise trap on
  (D127); fail a stream read or write with `last-operation-failed` and the
  file error's code, not a trap (D128); list a folder in name order, by UTF-8
  bytes (D129, which differed on Windows); and answer none from
  `http-error-code` for an error that is not a web call's (D130).
- 2026-12-05: a review of both WASI hosts against Wasmtime's own
  (`wasmtime-wasi-http` 39) fixed eight differences on both runners. Startup
  accepts only the WASI `0.2.x` interfaces the box provides, so a component
  importing `wasi:cli/run`, `wasi:clocks/timezone` or
  `wasi:http/incoming-handler` fails when the runner opens, not at each try
  (D131). A request's path, authority, method and scheme are checked by the
  `http` crate's rules when the task sets them; any scheme other than `http`
  and `https` is `HTTP-protocol-error`; and the path goes out as set, without
  its fragment and with each byte outside printable ASCII percent-encoded,
  where Node had rewritten it as a URL and Python failed on a space or a
  non-ASCII character (D132). Header values cross as bytes both ways, and a
  value with a control character is `invalid-syntax` when set (D133). A
  second `consume`, `stream` or `write` answers an error instead of trapping
  (D134). A response the task drops no longer counts toward the 32 it may
  hold (D135). A request's body is taken once, a request's and a response's
  headers cannot be changed, and fields refuse malformed and forbidden names
  (D136). The Python box gives a folder opened to read its own descriptor
  without opening it as a file, which Windows refuses (D137), and links its
  host when the runner opens, so a `wasmtime` whose component API does not
  fit is refused then rather than failing each try (D138).
- 2026-12-05: for a `window N` decision series, both runners refuse at
  startup a revision parameter whose maximum is not above `N`, on the task's,
  start and stop events. Such a series stopped at its first request past the
  window: that request's start was refused and nothing went further (D120).
  Section 2 now says a window series' revision maximum is the most requests
  it can ever answer. Python's startup messages print revision bounds as
  JavaScript does (`1..8`, not `1.0..8.0`).
- 2026-12-05: Python's `Runner.idle(timeout)` holds to its limit for the
  whole wait and returns whether the work settled. Before, each wake of the
  waiting thread (a finished try or scheduling pass) started the limit again,
  so it could wait far longer than asked, and it returned `None` either way
  (D124).
- 2026-12-05: `caveat run` looks for `@bytecodealliance/jco` from the folder
  it runs in before the package's own folder, so boxed tasks work when the
  command comes from `npx` or a global install and the project has jco
  (D125). Before, it looked only beside the package and told the user to
  install jco in their project even when it was there. A copy that is found
  but fails to load is named in the error.
- 2026-12-05: both runners record why each failed try and lookup failed
  (D122). `runner.json` keeps a `failures` list for each request, with each
  try's number and its reason (`error`, `timed_out` or `no_answer`), and
  `needsAttention()` lists it, so a stopped request says what went wrong.
  What a task threw goes to the new `onError` / `on_error` option, and
  `caveat run` and `python -m caveat_lang run` print one line for each
  failure to stderr. Both boxes now end a try that traps, raises or crashes
  with an error carrying the box's message, where they had ended it as if
  it had returned. A `generateKey` that throws now skips only its own
  request and is reported the same way. Before, nothing recorded or printed
  why a try failed, and a throwing `generateKey` ended the whole scheduling
  pass, so a later task's request did not start while it kept failing.
- 0.1 (1.7.0): promoted to stable under the compatibility commitment.
- 2026-12-15 (for 1.9.0): added offline per-try input verification
  (`caveat-try-verify/0.1`, Section 5b) in both JavaScript (`caveat-lang/box`:
  `TRY_VERIFY_SCHEMA`, `parseTryInputs`, `verifyTryInputs`, `formatTryVerify`,
  and `caveat verify-try`) and Python (`caveat_lang` / `caveat_lang.run`:
  `TRY_VERIFY_SCHEMA`, `parse_try_inputs`, `verify_try_inputs`,
  `format_try_verify`, and `python -m caveat_lang verify-try`), held to
  byte-for-byte JSON and text parity on Jco and Wasmtime.
- 2026-12-20 (for 1.10.0): `--defaults <1|2>` on `caveat run` and
  `python -m caveat_lang run`, and `defaults` on Python's `open_runner`, name
  the defaults a new store's session is opened under
  ([Defaults 0.1](caveat-defaults-0.1.md#asking-for-the-defaults)); in
  JavaScript, pass `withDefaults(runtime, 1)` as the runner's runtime.
  `explain` sends the event log again to a session opened under the defaults
  the runner's session has. Before, it opened that session under the
  runtime's own, which are the same in every 1.x release, so nothing a 1.x
  runner writes or answers changes.
