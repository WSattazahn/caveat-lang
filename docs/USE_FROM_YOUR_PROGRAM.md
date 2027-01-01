# Use Caveat from your program

Caveat is a rules language and decision runtime that can sit beside any
program as its checked "why" layer: your program runs the loops, network
calls, files and tools, and sends declared events to Caveat to record what
each decision rested on, what caveats it carries and what needs revisiting
when evidence changes.

This guide helps you choose between Caveat's five integration surfaces — the
**session library**, the **persisting host**, **`caveat serve`** (stdio or
local HTTP), **generated types (`caveat types`)**, and **MCP** — based on your
language and process model.

Every surface shares the same rule: **a handled request, an accepted event and
a current assessment permitting the intended result are three separate
checks.** Caveat records the evidence you supply; it does not authenticate
senders, sign saves or authorize external actions ([Limits](LIMITS.md),
[Threat model](THREAT_MODEL.md)).

## Choose by language and job

| Language / host | Recommended surface | When to use another surface |
| --- | --- | --- |
| **JavaScript / TypeScript** (Node 20+ or browser) | **Persisting host** (`caveat-lang/starter` + `fileStore` or `indexedDbStore`) for ledgers that survive restarts; **session library** (`caveat-lang/session` + `caveat-lang/node`) for short-lived sessions, game loops or custom storage | Add `caveat types` for static checking; use `host.scope` or `caveat-lang/handoff` when sub-agents send events |
| **Python** (3.9+) | **Persisting host** (`caveat_lang.open_host` + `file_store`) or **session library** (`caveat_lang.open`, `restore`) from `pip install caveat-lang` | Add `caveat types --python` for `mypy`/`pyright` checking; use `caveat serve` over stdio ([agent-evidence example](../kit/examples/agent-evidence/README.md)) if you want WebAssembly process isolation instead of the in-process native module |
| **Go, Java, C#, Rust, Ruby, shell, or any other language** | **`caveat serve --http PORT`** (loopback HTTP with a bearer token and optional `--state FILE`) | Use **`caveat serve`** over stdin/stdout JSON lines when your program spawns the child process directly and wants zero open sockets |
| **MCP host / coding agent** (Claude, Codex, Cursor, goose, etc.) | **MCP server** (`caveat-lang mcp` over stdio, or the [hosted Streamable HTTP server](../hosted-mcp/README.md)) | Switch to the library, host or `caveat serve` when your application needs durable local stores, single-writer locking or high event rates |
| **Running the work a decision asks for** (from 1.7.0) | **Task runner** (`caveat-lang/run` in JavaScript, `caveat_lang.run` in Python, or `caveat run` / `python -m caveat_lang run` for any language over stdio or loopback HTTP) | Put untrusted task code in a **box** (`caveat-lang/box`, `caveat_lang.create_wasmtime_box`): a WebAssembly component that reaches only the files, clock, randomness and web origins it is granted ([examples](../examples/tasks/README.md)) |
| **CI checks, scripts and human inspection** | **CLI** (`caveat-lang validate`, `check`, `test`, `explain`, `dependents`, `review`, `find`, `types`) | — |

The JavaScript WebAssembly package (`caveat-lang` on npm) and the Python
native package (`caveat-lang` on PyPI) compile the same Rust runtime and
produce identical outcomes, snapshots, views, saves and explanation reports.

For a runnable example of independent host evidence gating a toy effect without
reading an agent's private deliberation, see the [opaque action gate experiment](../experiments/opaque-action-gate/README.md).
It uses synthetic requests and demonstrates a host-side boundary, not neuralese
decoding or a model safety guarantee.

## One small API across surfaces

The persisting host exposes the same core operations in JavaScript and Python,
and `caveat serve --http` maps the same lifecycle over local HTTP:

| Question / operation | JavaScript (`caveat-lang/starter`) | Python (`caveat_lang`) | Any language (`caveat serve --http`) |
| --- | --- | --- | --- |
| Open a persisted ledger | `openHost({ runtime, source, store })` | `open_host(source, store=DIR)` | `caveat serve PROGRAM --http PORT --state FILE` |
| Send an event (optional agent) | `await host.send(event, payload, { agent })` | `host.send(event, payload, agent=...)` | `POST /` `{"op":"dispatch","event":...,"payload":...,"agent":...}` |
| Restrict a sub-agent to some events | `host.scope(sends, { agent })` | `host.scope(sends, agent=...)` | None: whoever holds the bearer token is the host |
| Is a decision currently in force? | `host.permits(decision)` | `host.permits(decision)` | `{"op":"view"}` (read `commitments` / `decision_series`) |
| Is a revision waiting for an outcome? | `host.waitingRequest(series)` | `host.waiting_request(series)` | `{"op":"view"}` |
| What does a decision rest on? | `host.assessment(decision)`, `host.history(decision)` | `host.assessment(decision)`, `host.history(decision)` | `{"op":"explain"}` |
| What rests on this evidence or caveat? | `host.dependents(name)` | `host.dependents(name)` | `{"op":"dependents","of":name}` |

**`permits` vs. `waitingRequest` / `waiting_request`:** in Caveat, resolving a
decision (`resolve`) records its outcome without reopening it
([Outcomes 0.1](../spec/caveat-outcomes-0.1.md)). So `permits(series)` stays
`true` after an outcome is recorded; use `permits` for decisions that are not
resolved (such as an approval gate), and `waitingRequest` / `waiting_request`
when a decision represents work waiting for one standing answer.

## Library vs. persisting host (JavaScript and Python)

### When to use the session library directly

Use `runtime.open(source)` / `runtime.restore(source, save)` in JavaScript
(`caveat-lang/session`, `caveat-lang/node`) or `caveat.open(source)` /
`caveat.restore(source, save)` in Python when:

- the ledger lives for one request, test, notebook cell or batch run;
- you already own persistence (such as storing `session.save({ compact: true })`
  inside your own database transaction);
- you need per-frame views (`dispatchView(..., { fields })`,
  `dispatchView(..., { reuse: true })`, `dispatchViewDelta`) or hypothetical
  checks (`whatIf` / `what_if`).

For sub-agent work on a bare session, `scopeSession` / `replayOnto`
(`caveat-lang/handoff` in JS; `scope_session` / `replay_onto` in Python)
restrict a sub-agent to listed events, record accepted events and replay them
onto the parent session while reporting conflicts
([handoff example](../kit/examples/handoff/README.md)).

### When to use the persisting host

Use `openHost` (`caveat-lang/starter`) in JavaScript or `open_host`
(`caveat_lang`) in Python when the ledger lives across restarts. The host:

1. separates `handled`, `accepted`, `durable` and `archived` on every send so
   a refused event or failed disk write never reads as persisted success;
2. checkpoints the save, the source text's SHA-256 and runtime identity;
3. retains drained archive chunks across store errors until appended
   ([History integration](../kit/docs/HISTORY.md));
4. lets you hand a sub-agent `host.scope(events, { agent })` /
   `host.scope(events, agent=...)` so its sends still go through the host's
   queue, checkpoint, log and archive.

**JavaScript (Node 20+):**

```js
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { openHost } from 'caveat-lang/starter';
import { fileStore } from 'caveat-lang/starter/node';

const runtime = await loadRuntimeFromDirectory();
const source = await readFile('assessment.cav', 'utf8');
const host = await openHost({
  runtime,
  source,
  store: await fileStore('ledger-store'),
  log: true,
});

const sent = await host.send('observe', { confidence: 85 });
if (sent.handled && sent.accepted && sent.durable && host.permits('assessment')) {
  // Act according to your application's own authorization rules.
}
await host.close();
```

In a browser, load the runtime from `caveat-lang/session` (`loadRuntime`) and
use `indexedDbStore('ledger-store')` (without `log: true`, which requires a
log-capable store). See [Integration starter](../kit/docs/STARTER.md) for the
full JavaScript host guide.

**Python (3.9+):**

```python
from pathlib import Path
import caveat_lang as caveat

source = Path("assessment.cav").read_text(encoding="utf-8")
with caveat.open_host(source, store="ledger-store", log=True) as host:
    sent = host.send("observe", {"confidence": 85})
    if sent["handled"] and sent["accepted"] and sent["durable"] and host.permits("assessment"):
        # Act according to your application's own authorization rules.
        pass
```

See [Python guide](../python/README.md) for the full Python API, error types
and Jupyter display.

### Shared disk stores and the opt-in event log (`log: true` / `log=True`)

`fileStore(dir)` in Node and `file_store(dir)` (or `store=dir`) in Python
read and write the exact same files:

- **Default (`log` off):** `checkpoint.json` (`caveat-starter-checkpoint/0.1`)
  and `archive.jsonl`. No lock is held.
- **With `log: true` / `log=True`:** every accepted event appends one synced
  JSON line (`event`, `payload`, optional `agent`) to `events.jsonl` — readable
  directly by `caveat explain PROGRAM ledger-store/events.jsonl` and
  `caveat review PROGRAM DECISION@1 ledger-store/events.jsonl` — beside a
  `caveat-starter-log-checkpoint/0.1` checkpoint carrying `log_sha256`. An
  event is `durable` once its line lands in `events.jsonl`; on restart, any
  complete lines past the checkpoint replay automatically. Both Node and
  Python hold the same loopback `store.lock` (`127.0.0.1`) while open, so a
  ledger written by either opens in the other and each refuses a store another
  process currently holds. A host without `log` refuses a log-backed store by
  its checkpoint schema name.

## Other languages: `caveat serve` (stdio and local HTTP)

Any language that can run a subprocess or make HTTP requests can drive a
session with `caveat serve` ([Serve 0.1](../spec/caveat-serve-0.1.md)):

### Stdio JSON lines (`caveat serve PROGRAM [--state FILE] [--log FILE]`)

Start `caveat-lang serve program.cav` (adding `--state state.json` to persist
across restarts and/or `--log events.jsonl` to append each accepted event as a
JSON line readable by `caveat review` and `caveat explain`). Send one JSON request object per line on stdin and read one
JSON response object per line on stdout. No socket is opened; stdin/stdout
ownership is the boundary. The
[Python `caveat serve` example](../kit/examples/agent-evidence/README.md) shows
a complete client pattern.

### Local HTTP (`caveat serve PROGRAM --http PORT [--state FILE] [--log FILE]`)

For Go, Java, C#, Ruby, shell scripts or anything that prefers HTTP over a
custom stdio framing loop, start `caveat serve` with `--http`:

```sh
npx --no-install caveat-lang serve assessment.cav --http 0 --state assessment.state.json --log assessment.events.jsonl
```

It prints one ready JSON line to stdout containing `http.url` (always
`http://127.0.0.1:<port>/`) and a random `http.token`, then answers one Serve
0.1 request per `POST /`:

```sh
curl -sS -X POST "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"id":1,"op":"dispatch","event":"observe","payload":{"confidence":85}}'

curl -sS -X POST "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"id":2,"op":"explain"}'
```

Built-in protections on `--http`:

- listens on `127.0.0.1` only;
- requires `Authorization: Bearer <token>` (compared in constant time) and
  `Content-Type: application/json`;
- refuses any request carrying an `Origin` header (HTTP `403`, no CORS) or a
  non-loopback `Host` header (HTTP `403`);
- leaves `restore`, `drainArchive` and `close` disabled unless explicitly
  enabled at startup with `--allow-restore`, `--allow-drain-archive` or
  `--allow-close`.

Remember: HTTP `200` with `"ok": true` means the request was handled; inspect
`outcome` (`"accepted"` vs. `"rejected"`) and the current view or explanation
before acting.

## Generated types (`caveat types`)

Generate static types directly from a program's declared
[interface](../spec/caveat-interface-0.1.md) so misspelled event names,
missing payload fields or wrong binding types fail type-checking before you
run:

- **TypeScript / JSDoc:**
  ```sh
  npx --no-install caveat-lang types program.cav > program.d.ts
  ```
  Wrap a session with `typed<Program>(session)` from `caveat-lang/types` or
  open a typed host with `openHost<Program>(...)` from `caveat-lang/starter`.
  Regenerated declarations also check event senders on the session's `dispatch`
  and `dispatchView`: for example, if only `payments` declares `sends refunded`,
  use `session.dispatch('refunded', { receipt: 'R-1' }, { agent: 'payments' })`.
  An event with no listed sender accepts an anonymous call or any declared agent,
  and older declarations without sender metadata keep their existing signatures.
- **Python (3.9+, stdlib only):**
  ```sh
  npx --no-install caveat-lang types --python program.cav > program_types.py
  ```
  Wrap a session with `typed(session)` from `program_types.py` (uses
  `TypedDict`, `Literal` and `Protocol`; checks clean under `mypy --strict`
  and `pyright` with zero runtime overhead).

Regenerate the file whenever the `.cav` program changes.

## MCP (local stdio and hosted HTTP)

Use MCP when an AI agent or IDE tool host needs Caveat without custom host
glue ([MCP setup and limits](../kit/docs/MCP.md)):

- **Local stdio:** `npx -y caveat-lang@2.2.0 mcp` (or
  `node /path/to/node_modules/caveat-lang/bin/caveat.mjs mcp`), speaking MCP
  `2026-07-28` and `2025-11-25`.
- **Hosted Streamable HTTP:** `https://caveat-mcp.waltersattazahn.workers.dev/mcp`
  ([source and limits](../hosted-mcp/README.md), [2.2.0 live check](releases/v2.2.0-mcp-hosted.json)).

Both servers expose ten tools in 2.2.0.

- **Authoring:** `caveat_validate`, `caveat_check`, `caveat_test`
- **Inspection & search:** `caveat_explain`, `caveat_dependents`, `caveat_find`
- **Ledger stepping:** `caveat_dispatch` (accepts and returns a compact `save`
  so an agent can continue one ledger across stateless tool calls)
- **JSON decisions and corrections** use `caveat_record`, `caveat_what_if`
  and `caveat_reconsider`. Keep `report.ledger` for the next call.

Every event-taking tool (`caveat_explain`, `caveat_dependents`,
`caveat_dispatch`, `caveat_find`) accepts an optional `agent` field on each
event when the program declares [Agents 0.1](../spec/caveat-agents-0.1.md).
On version 1.9.0 or later, pass `brief: true` to `caveat_explain` or
`caveat_dispatch` for a shorter report. Add `currentOnly: true` to focus on
current decisions and their grounds. The hosted service deploys separately,
so check its version when you initialize the connection.

The local server runs each tool call in a fresh subprocess with a 10-second
cap and no file or network access. It never stores your ledger on disk.

## Trust boundaries and process isolation

| Surface | Runtime execution | Memory exhaustion (OOM) | Persistence & access boundary |
| --- | --- | --- | --- |
| JS library / starter host | WebAssembly sandbox in Node or browser | Traps the Wasm instance; caller stays alive and can load a fresh runtime | Host owns files / IndexedDB; saves are unsigned |
| Python library / host (`caveat_lang`) | Native Rust extension in-process | Ends the Python process (use `caveat serve` if you need Wasm isolation) | Host owns directory; `log=True` holds loopback `store.lock`; saves are unsigned |
| `caveat serve` (stdio) | WebAssembly in child Node process | Ends the child process (`status 1` / `2`); parent stays alive | Child stdin/stdout + optional `--state FILE` |
| `caveat serve --http` | WebAssembly in child Node process | Ends the child process; parent stays alive | Loopback `127.0.0.1` + bearer token (bearer is the host); sensitive ops off by default |
| `caveat mcp` | WebAssembly in fresh subprocess per call | Contained to one call (10s cap) | Stateless with inline programs or JSON facts and decisions. No file or network tools. |

For every surface: bound the size of any save you did not write before
restoring it, keep saves and `events.jsonl` where only your host writes them
([Restore trust boundary](RESTORE_TRUST_BOUNDARY.md)), and never treat an
accepted event or explanation as authentication of its sender or authorization
for an external side effect ([Threat model](THREAT_MODEL.md)).

## Package versions

Check which version you have installed (`caveat-lang --version` or
`python -c "from importlib.metadata import version; print(version('caveat-lang'))"`)
against the [compatibility commitment](COMPATIBILITY.md) and the latest
release record ([2.2.0](releases/v2.2.0.md)):

- **1.5.1** ships the npm CLI, JS/TS session and starter libraries, `caveat
  serve` (stdio and `--state`), `caveat types` (TypeScript), all seven MCP
  tools, and the PyPI `caveat-lang` session/check/interface package.
- **1.6.0** adds `caveat serve --http`, `caveat types --python`, starter
  `agent` / `scope` / `waitingRequest` / `dependents` / `log: true` +
  `store.lock`, Python `explain` / `dependents` / `undo_list` / `what_if` /
  `open_host` / `file_store` / `memory_store` / `scope_session` / `replay_onto`,
  optional `agent` on MCP events, and Choices 0.1 (`choose`, `lowest`,
  `highest`).
- **1.7.0** adds the task runner (`caveat-lang/run`, `caveat run`,
  `caveat_lang.run`, `python -m caveat_lang run`), capability-boxed
  WebAssembly tasks (`caveat-lang/box`, `caveat_lang.create_wasmtime_box`),
  and Decision Series Windows 0.1 (`decisions NAME window N`).
- **1.8.0** adds [evidence triggers](../spec/caveat-evidence-triggers-0.1.md),
  optional event logging with `caveat serve --log`, and the
  `--record-try-inputs` option for boxed tasks.
- **1.9.0** adds [reinstatement](../spec/caveat-reinstatement-0.1.md),
  `caveat explain --json --brief` in Node, compact MCP reports and offline
  replay of recorded boxed tasks with `verify-try` in Node and Python.
- **1.10.0** adds `caveat check --caveat-2` and the `defaults` option
  ([upgrading to 2.0](UPGRADING_TO_2.0.md)), `explain --trusted`, and the undo
  list through MCP, `caveat serve` and `caveat run`.
- **2.0.0** changes four defaults ([upgrading to 2.0](UPGRADING_TO_2.0.md)).
  Saves from 1.x need nothing. A JavaScript host that writes into the view
  `dispatchView` returns passes `{ reuse: false }`.
- **2.1.0** adds `caveat-lang guide` and `caveat-lang demo ripple` to the
  npm CLI. The runtime and the Python package are 2.0.0's.
- **2.2.0** adds `lookup`, `verify`, Ripple and completion checks to the CLI.
  The local and hosted MCP servers support JSON decisions and corrections.

## Further reading

- [Caveat on one page](../kit/docs/REFERENCE.md) and
  [Authoring guide](AI_AUTHORING.md) — writing `.cav` programs
- [Agent quickstart](../kit/docs/AGENT_START.md) — first commands and minimal
  host
- [Integration starter](../kit/docs/STARTER.md) and
  [History integration](../kit/docs/HISTORY.md) — JavaScript host durability
  and archives
- [Python guide](../python/README.md) — native Python API and differential
  testing
- [Serve 0.1](../spec/caveat-serve-0.1.md) — stdio and local HTTP wire
  protocol
- [Runner 0.1](../spec/caveat-runner-0.1.md) and
  [Task runner worked examples](../examples/tasks/README.md) — the task
  runner from 1.7.0 (`caveat-lang/run`, `caveat_lang.run`, `caveat run`,
  `python -m caveat_lang run`)
- [MCP setup and limits](../kit/docs/MCP.md) — local and hosted MCP clients
