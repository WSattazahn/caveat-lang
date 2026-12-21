# Threat model

This page says what Caveat protects, which inputs it treats as untrusted,
what stands between those inputs and the things it protects, and what it
leaves to the host. It covers the `caveat-lang` npm package (CLI, Node and
browser libraries, MCP server and WebAssembly runtime), the `caveat-lang`
Python package on PyPI and the hosted MCP server. The browser games and the
site are demonstrations and hold no user data. Report a gap through the
[security policy](../SECURITY.md).

Review this page whenever a change adds an input, a capability (filesystem,
subprocess, environment or network), a dependency, a hosted service or a
release channel. The release checklist asks for that review each release.

## In short

This summary is for a reader deciding whether to rely on a Caveat record. The
sections below, [what is checked](VERIFICATION.md) and [the limits](LIMITS.md)
have the details, and decide where they differ from it.

**What an accepted event promises.** Once a program loads and the runtime
accepts an event:

- every decision already made keeps exactly the basis and grounds it was made
  on; later caveats, withdrawals and reopenings are added to the record and
  never rewrite it;
- a decision's grounds are what its expression read, and never more than its
  lineage;
- a refused event leaves nothing behind;
- no host code ran, and no file, process or network was touched. The task
  runner is the one part that runs code, and only the caller's own tasks.

**What you still have to trust.**

- **Whoever supplies events, evidence and saves.** Caveat does not check that
  evidence is true, who sent an event, or that a save's history happened. The
  journal is not tamper-evident.
- **The program.** A record says what the program's rules made it say. Read
  the rules, not only the record. A program can pass every scenario and still
  decide on less than it seems; the
  [caveat-author skill](../skills/caveat-author/SKILL.md) says how to break a
  program on purpose to see whether its scenarios notice.
- **The runtime.** The Lean theorems are about a small model of the language,
  not the Rust runtime that ships. The runtime is held to the model by
  sampled comparison and tests, not by proof.
- **The release.** The npm and PyPI packages are built by CI from the named
  revision, with provenance; see [supply chain](#supply-chain-and-release).

**Where a record can read differently than it seems.** These hold under
Caveat 1's defaults, which every 1.x session has and a session restored from a
1.x save keeps. Under Caveat 2's, which a session opened fresh has from
2.0.0-rc.1 ([Defaults 0.1](../spec/caveat-defaults-0.1.md)), the first two
change as they say; the [2.0 list](2.0-CANDIDATES.md) records why.

- `min`, `max` and `if` rest on every value they compared, not only the one
  they returned, so a withdrawn reading that never won still marks the result.
  `lowest`, `highest` and `choose` rest only on the value returned, and so do
  `min` and `max` under Caveat 2's defaults.
- An irreversible commit is refused for an unnamed caveat on its grounds, but
  not for one on the evidence that only opened its gate (its guard or grant)
  unless its series says `strict`. Under Caveat 2's defaults every
  irreversible commit reads its whole lineage.
- A decision that reads `withdrawn(…)` in its expression rests on the
  withdrawal's reason as well.
- A procedure's arguments pass their evidence to everything the procedure
  does, even steps that never read them.
- What a guard read is lineage, not grounds; `explain` lists it under "could
  also have been influenced by".

**How it has been tested.** Lean theorems about the model, sampled
conformance between the runtimes and the model, mutation controls that the
checks must catch, and the runtime's Rust, kit, scenario, browser and
installed-package tests ([what is checked](VERIFICATION.md)). Reviews and
randomized bug hunts have found and fixed defects numbered up to D138 in the
release records, and new reviews still find them, so expect more. Report one
through the [security policy](../SECURITY.md).

## What Caveat protects

1. **The meaning of a decision record.** A recorded decision keeps exactly the
   basis and grounds it was made on; later qualifications add doubt without
   rewriting it ([Late Qualification 0.1](../spec/caveat-late-qualification-0.1.md),
   [decision journal](../spec/caveat-decision-journal-0.1.md)).
2. **The host process.** Running a program, an event or a save must not
   execute host code, touch files, start processes or reach the network. The
   task runner (`caveat-lang/run` and `caveat run` in the npm package, and
   `caveat_lang.run` and `python -m caveat_lang run` in the Python package;
   from 1.7.0) is the only part of either package that invokes caller-supplied
   task code when events arrive; every other CLI command, library call, starter
   host, `serve` server and MCP tool runs no task code.
3. **The integrity of what is shipped.** A user installs the bytes that CI
   tested, built from the revision the release names.

Caveat does not protect the truth of the evidence it is given. It records
what a host tells it; it does not authenticate that evidence, the sender of
an event or the history behind a save, and the runtime never acts or
authorizes actions outside itself. The task runner starts only the
caller-supplied tasks it is given, for requests waiting when it starts them.

## Trust boundaries and untrusted inputs

| Input | Who controls it | Treated as |
| --- | --- | --- |
| Program source (`.cav`) | Author, agent or MCP client | Untrusted text: parsed and checked, never executed as host code |
| Events and scenario files | Host, agent or test author | Untrusted data: each event is accepted or refused as a whole |
| Agent named on an event (from 1.4.0) | Host | The host's word, not authenticated: the runtime checks that the program lets that agent send the event and records the name, not who really sent it ([Agents 0.1](../spec/caveat-agents-0.1.md)) |
| Saves | Whoever stored them | Untrusted data checked against the program, not authenticated |
| Starter event log and lock file (`events.jsonl`, `store.lock`) | Whoever writes the store directory | Untrusted JSON lines verified against the checkpoint's `log_sha256` and replayed through normal event rules; never authenticated |
| `caveat serve --log` event log | Whoever writes the log file | Untrusted JSON lines replayed through normal event rules (and verified against `--state` when both are used); never authenticated; single-writer concurrency is the host's responsibility |
| Task code (`caveat-lang/run`, `caveat run`, `caveat_lang.run`, `python -m caveat_lang run`; from 1.7.0) | Host author (their own JavaScript or Python module or functions) | Trusted host code invoked by the task runner alone with the process's access; never loaded or run by any other Caveat surface |
| Boxed WebAssembly task components (`.wasm`; `caveat-lang/box` and `caveat_lang.create_wasmtime_box`, from 1.7.0) | Third-party, generated or untrusted task author | Untrusted executable code confined to `caveat:task/host@0.1.0` (`spec/wit/caveat-task-0.1.0.wit`) plus explicit operator `grant` capabilities ([boxed tasks design](design/boxed-tasks.md)); never given the store, ambient host access or runner code paths |
| Runner operational state (`runner.json`; from 1.7.0) | Whoever writes the store directory | Untrusted JSON verified for schema and `source_sha256`, never read by the Caveat record; tracks try counts, `lookup` calls and refused starts/reports across restarts |
| Local HTTP requests (`caveat serve --http`, `caveat run --http`, `python -m caveat_lang run --http`) | Local caller holding the ready line's bearer token | Loopback-only, token-authenticated host requests; browser and DNS-rebinding requests refused before touching the session |
| MCP requests (stdio or HTTP) | Any connected client | Untrusted JSON-RPC with size, depth and time limits |
| npm tarball and crates | The release workflow and crates.io | Verified by hash, provenance and audit before publishing |
| Python wheels, source distribution and crates | The PyPI publish workflow and crates.io | Verified by hash, RustSec audit and a capability scan before publishing, and uploaded with PyPI attestations |

## Threats and mitigations

### Hostile program source or events

- **Host code execution.** The language has no foreign calls, no `eval`, no
  file, process, host clock or network access (session time advances only by
  events); a program reaches the outside only
  through the values a host reads from it. The runtime is Rust compiled to
  WebAssembly, so a runtime fault traps inside its sandbox instead of
  corrupting host memory.
- **The Python package runs natively.** `caveat_lang` compiles the same
  runtime into a native module that runs in the host's Python process, not in
  WebAssembly, so the sandbox, and the fresh instance after memory
  exhaustion, hold for the WebAssembly runtime only. In Python a runtime panic
  raises `Trap` and leaves that session unusable
  ([python/src/lib.rs](../python/src/lib.rs)), but a failed allocation ends
  the whole process. The language and its work limits are the same, and so is
  a refused event leaving the session as it was. A Python host that runs
  programs or restores saves from a party it does not trust bounds their size
  first, or uses the npm package's WebAssembly runtime instead.
- **Resource exhaustion.** Each event and each procedure is bounded by a work
  limit (`MAX_EVENT_STEPS`, `MAX_PROCEDURE_STEPS` in
  [reactive.rs](../runtime/src/reactive.rs)) and refused when it exceeds it.
  A program that declares `work skips other routes;`
  ([Routed Work 0.1](../spec/caveat-routed-work-0.1.md), from 1.5.0) does
  not count the rules an event's payload routes elsewhere; their cost is
  bounded by the program's size instead: the rules on the event and, in a
  program with a window, the procedures they call. Under Caveat 2's defaults
  ([Defaults 0.1](../spec/caveat-defaults-0.1.md), from 2.0.0-rc.1; no 1.x
  session has them) every program is counted that way. From 1.4.0 an expression
  whose lineage or evaluation would outgrow its caps is refused as
  `limit/provenance_limit` or `limit/evaluation_limit`
  instead of ending the session, and from 1.4.1 a text value past 65,536
  bytes as `limit/text_limit`;
  streams and decision series have declared limits. Memory
  exhaustion traps the instance, and the kit reports it as `fatal` and loads a
  fresh one ([kit README](../kit/README.md)).
- **A partial update.** A refused event leaves the session exactly as it was
  (`runtime/tests/atomic_refusal.rs`), so a bad event cannot leave a
  half-applied decision. Reused views (`dispatchView(..., { reuse: true })`,
  from 1.5.0) validate every patch before applying it and report a malformed
  binary or JSON patch as `fatal` rather than returning a partial view.

### Tampered or forged saves

- Restore checks the save's schema, its source's SHA-256 fingerprint, and that
  its graph, values, journal and qualifications are ones the source's
  mechanisms can produce ([save contract](../spec/caveat-save-0.1.md#restore-validation),
  [restore trust boundary](RESTORE_TRUST_BOUNDARY.md)).
- The fingerprint identifies the source; it is not a signature. Restore does
  not prove a save came from a real event history. A host that needs that
  stores saves where they cannot be altered, or keeps the event log and
  replays it.
- Restore does not bound a state save's size: nothing bounds the size of the
  state save a session writes, and restoring one costs time and memory that
  grow with it. A save too large for the runtime's memory traps the instance
  and every session on it rather than being refused. A host that restores
  saves from a party it does not trust bounds their size first, as the MCP
  server's `caveat_dispatch` does at 2 MiB ([MCP server](../kit/docs/MCP.md)).

### Starter event log and single-writer lock

- When `openHost` opens a store with `{ log: true }`, the checkpoint uses
  `caveat-starter-log-checkpoint/0.1` and records `log_sha256`, the SHA-256 of
  the LF-terminated lines `1..sequence` of `events.jsonl`. Opening verifies the
  log's line format, length and digest against the checkpoint before replaying
  any lines past it, truncates a torn trailing incomplete line, and refuses a
  store whose log conflicts with its checkpoint or whose replayed lines are
  refused by the program. A host opened without `log: true` refuses a
  log-backed checkpoint by its schema name. As with saves, `log_sha256` checks
  consistency, not authenticity: anyone who can write both the checkpoint and
  the log can rewrite history, so protect the store directory accordingly.
- `fileStore` (Node `lib/starter-node.mjs`) and `file_store` (Python
  `caveat_lang/_store.py`) read and write only the caller-supplied store
  directory (`checkpoint.json`, `archive.jsonl`, and with `log: true` /
  `log=True`, `events.jsonl`, `store.lock`, `store.lock.reclaim` and, for the
  task runner, `runner.json`); Caveat
  program source cannot name or reach paths in the store. Both enforce a single
  writer across Node and Python processes with `store.lock`
  (`caveat-starter-lock/0.1`) paired with an ephemeral loopback TCP listener
  bound to `127.0.0.1` only (never opened unless `log` is enabled). Incoming
  connections receive a fixed one-line nonce banner and are closed immediately
  without reading any input bytes; when the holder exits or is killed, the OS
  closes the socket so the next opener detects the dead lock and reclaims it
  atomically. The nonce identifies the lock instance on loopback and grants no
  access to the store. `caveat_lang/_store.py` is the only Python module in the
  wheel permitted filesystem or loopback socket imports.
- `caveat serve --log FILE` writes accepted events in the same JSONL format
  (`{ event, payload, [agent] }`, synced per line) so `caveat review` and
  `caveat explain` can inspect a `serve` session's history. On startup it
  validates every complete line and checks any missing-LF tail before modifying
  disk (refusing non-log files and leaving them untouched, and refusing `--log`
  naming the program file or `--state`), truncates a torn `{"event":"…` tail
  only after replay and `--state` verification succeed, and disables `restore`
  so the log stays contiguous. Unlike the starter store's `store.lock`,
  `caveat serve --log` does not hold a cross-process lock; the host must not
  run two writers against the same `--log` file, and the log is not
  authenticated at rest.

### The local HTTP server (`caveat serve --http`)

- **Same-machine and browser exposure.** Binding `127.0.0.1` keeps out other
  machines, not other local processes or a web page in a browser on the same
  machine. The server therefore requires a fresh 256-bit random bearer token
  emitted once on the ready line (checked in constant time), refuses any
  request carrying an `Origin` header, refuses any `Host` header that does not
  name the loopback listener (blocking DNS rebinding), requires `POST /` with
  `Content-Type: application/json` and valid UTF-8 JSON object bodies, and
  never sends CORS headers ([Serve 0.1](../spec/caveat-serve-0.1.md#local-http)).
- **High-impact operations off by default.** `restore`, `drainArchive` and
  `close` are refused over HTTP unless explicitly turned on at start
  (`--allow-restore`, `--allow-drain-archive`, `--allow-close`). Leaving
  `restore` off avoids exposing arbitrary save replacement and its unbounded
  memory cost to HTTP callers unless the host asks for it.
- **Token authority.** Whoever holds the bearer token is treated as the host
  and may name any `agent` on `dispatch` requests, as on standard input. Keep
  the token out of logs, command lines and untrusted processes.

### The task runner (`caveat-lang/run`, `caveat run`, `caveat_lang.run`, `python -m caveat_lang run`; from 1.7.0)

- **Trusted caller task code.** The task runner
  ([Runner 0.1](../spec/caveat-runner-0.1.md)) is the only surface in either
  package that runs caller-supplied task code when events arrive. JavaScript
  tasks run inside the Node process and Python tasks run natively inside the
  Python process, each with that process's OS permissions. In Python,
  `caveat_lang/_cli.py` is the only module permitted to dynamically import a
  `--tasks` file or module (`importlib.util.spec_from_file_location` /
  `importlib.import_module`), which executes that module's top-level code as
  well as its task callbacks; treat `--tasks` strictly as trusted host code and
  never pass untrusted files or module names. Untrusted task code runs
  instead as a boxed WebAssembly component, below
  ([boxed tasks design](design/boxed-tasks.md)).
- **Boxed WebAssembly tasks (`caveat-lang/box` and `caveat_lang.create_wasmtime_box`, from 1.7.0).**
  Unlike Step 2 JS/Python tasks, a boxed `.wasm` component implementing
  `caveat:task@0.1.0` ([`spec/wit/caveat-task-0.1.0.wit`](../spec/wit/caveat-task-0.1.0.wit))
  is treated as untrusted executable code
  ([boxed tasks design](design/boxed-tasks.md)):
  - *Deny by default:* ungranted WASI `0.2.x` imports are linked to Caveat's own
    inert stubs (empty env/args, no directories, no HTTP, no raw sockets, zeroed
    clock/seed, denied cryptographic randomness), and any import outside
    `caveat:task/host@0.1.0` and the WASI `0.2.x` interfaces the box provides
    fails startup before calling the engine or touching the store (D131). Both
    runners give a component the same WASI answers: Node through its shim,
    Python through `caveat_lang/_box_wasi.py` in the box child. With a
    `wasmtime` too old to define host resources, the Python runner refuses
    every WASI import at startup (D117), and with one whose component API does
    not fit Caveat's host, it refuses the component when the runner opens
    (D138).
  - *No store or host-code grants:* startup resolves symlinks (`realpath`) and
    refuses any `grant.dirs` entry that equals, contains or lies inside the
    store directory, any `.wasm` component or `--tasks` module path, the `.cav`
    program path, or the installed Caveat package (and, in Python, any
    read-write entry that overlaps a folder the box child loads code from,
    D121); runtime file operations walk
    every path segment and refuse traversal (`..`) and symlink escapes outside
    the granted root.
  - *Allowlisted HTTP only:* `wasi:sockets/*` is never granted; `grant.http`
    permits exact HTTPS origins (plus opt-in `127.0.0.1` / `[::1]` loopback
    origins with explicit ports for local tests), disables automatic redirects,
    pins resolved DNS IPs before connecting with TLS SNI bound to the allowed
    host, and blocks private, loopback, link-local and cloud-metadata IP ranges
    by default.
  - *Preemptive termination and resource bounds:* each try runs off the runner's
    thread — in JavaScript inside a Node `Worker` (`kit/lib/box-worker.mjs`,
    terminated via `worker.terminate()`, with all filesystem and HTTP calls
    executed and aborted in `kit/lib/box-node.mjs`) and in Python inside a fresh
    spawned child process (`python -m caveat_lang._box`, with clean environment,
    `wasmtime` `epoch_interruption` and `Store.set_limits`, only Caveat's
    host interface and Caveat's own WASI host linked, every file and web call
    crossing to the parent runner, and forced `terminate()`/`kill()` on
    `timeout`, cancellation or `close()`). A try gets one linear memory, capped by
    `grant.memoryMb` / `memory_mb`: a component whose core modules define more
    than one is refused at startup, and a try that would create a second memory
    fails (D119). `maxComponentBytes` / `max_component_bytes`
    and `prepareTimeout` / `prepare_timeout` bound startup loading and
    compilation/transpilation, and `maxHttpBytes` / `maxReportBytes` /
    open-handle caps bound host-side buffers.
  - *Limits of the box:* in Node, a `Worker` shares the host process's OS address
    space, so `Worker` `resourceLimits` cover V8's managed JS heap and do not
    cover external native allocations or prevent the host OS process from
    aborting under global memory exhaustion (operators needing OS-level total
    memory isolation run the Node runner inside a memory-capped OS process or
    container, or use the Python child-process box, where a child OOM or native
    crash ends only the child process). Compile-time DoS against arbitrary
    adversarial binaries remains engine-dependent beyond `maxComponentBytes` and
    `prepareTimeout`. The box also does not authenticate the truth of an allowed
    `report` payload, does not stop exfiltration across capabilities the
    operator explicitly granted together, cannot protect external code that
    later executes or builds from a granted writable directory, relies on the
    underlying WebAssembly engine (`V8` + `jco` / `Wasmtime`) without mitigating
    microarchitectural side channels, and cannot undo an external HTTP call
    already received before timeout termination.
- **Program-side isolation and startup checks.** Before touching the store, the
  runner checks every task against `caveat-interface/0.1`: distinct agents,
  exclusive runner ownership of `start`/`stop`, and `revision` bounds. A task
  receives only a frozen request object (deeply read-only `view`) and a
  request-bound `report` function that refuses events outside its declared
  agent's `sends` list and refuses payloads naming another revision without
  touching the session or store. Application callers (`runner.send`, stdio and
  `--http`) are refused as `input/wrong_agent` if they name the runner's agent
  or any task's agent. Both runners re-check that a request is still waiting
  after persisting the attempt count to `runner.json` and before calling
  `perform`.
- **Operational state (`runner.json`) and backup restores.** The runner keeps
  `runner.json` (`caveat-runner-state/0.1`) beside the store's checkpoint and
  event log to count tries, bound `lookup` to at most one call per request, and
  remember refused starts and reports across restarts. The Caveat record never
  reads `runner.json`, and replaying `events.jsonl` alone reproduces the full
  decision record. Restoring a store from an older backup forgets starts
  recorded since the backup, so those requests can start again under fresh
  idempotency keys and repeat external work; inspect the external service for
  work performed since the backup before restoring an older store.
- **Optional per-try boxed input log (`try-inputs.jsonl`, `caveat-try-inputs/0.1`).**
  Off by default; enabled only when the operator passes `recordTryInputs: true` /
  `record_try_inputs=True` or `--record-try-inputs`. Because `try-inputs.jsonl`
  lives inside the store directory, `validateProtectedDirs` / `store.lock`
  prevent any boxed component or concurrent writer from reading or writing it,
  and host directory paths are never written (only guest mount paths such as
  `/docs`). To prevent a noisy or hostile boxed task from exhausting host memory
  or disk, every try is hard-capped at 256 recorded calls and a 256 KiB total
  serialized UTF-8 line budget counting every field (URLs, headers, paths,
  directory listings, reports, inline bodies, and JSON framing; inline bodies
  are also capped at 64 KiB per call while retaining full `bytes` and `sha256`,
  and omitted entries increment `omitted_events` with `truncated: true`).
  Sensitive HTTP headers (such as `Authorization`, `Proxy-Authorization`,
  `Cookie`, `Set-Cookie`, `X-Api-Key`, `X-Goog-Api-Key`, `*Token*`, `*Secret*`,
  `*Password*`, `*Credential*`, `*Signature*`, and `*Session*`), URL userinfo,
  and sensitive URL query/fragment parameters (such as `?key=`, `?api_key=`,
  `?access_token=`, `?token=`, `?secret=`, `?sig=`, `#access_token=`) are
  redacted to `"[REDACTED]"`. From 1.9.0, tries ending with `outcome: "error"`
  record by default only a closed `error_code` and a fixed, safe `error` string
  derived strictly from structural failure markers — never arbitrary exception
  text — so unlabeled secrets thrown inside an exception are not written.
  Operators who explicitly opt in via `recordTryErrorMessages: true` /
  `record_try_error_messages=True` / `--record-try-error-messages` (requiring
  `recordTryInputs` / `record_try_inputs` / `--record-try-inputs`) also record a
  single-line `error_detail` capped at 1 KiB UTF-8
  (`error_detail_truncated: true` when clipped, counting toward the 256 KiB line
  cap), with granted host directory paths rewritten to guest mount paths and
  embedded URL credentials/query secrets, sensitive header/key-value assignments
  and `Bearer` tokens redacted to `"[REDACTED]"`. That redaction is
  **best-effort**: it cannot catch unlabeled secrets, custom formats, or
  ungranted host paths, so enable it only in trusted debugging environments.
  However,
  `try-inputs.jsonl` intentionally captures file bytes and HTTP response bodies
  that a boxed task reads so an auditor can inspect what a report rested on;
  operators must protect `try-inputs.jsonl` with the same access controls as the
  store and the granted data. Like `events.jsonl` and `runner.json`, it is not
  cryptographically signed at rest against a host-level attacker, and neither
  `caveat explain`, `replay` nor runner startup ever reads it. To re-check a
  recorded `try-inputs.jsonl` without trusting the live environment,
  `verifyTryInputs` / `verify_try_inputs` and `caveat verify-try` /
  `python -m caveat_lang verify-try` (`caveat-try-verify/0.1`, from 1.9.0) are
  read-only and replay each try inside a fresh isolated worker or child process
  with zero network/DNS, zero host filesystem, zero host clock and zero host
  randomness (granting only synthetic guest paths from the record). They reject
  lines over 1 MiB (4× the writer cap) and `grant.memory_mb` outside `1..4096`,
  verify SHA-256 digests on the supplied component (when recorded) and on
  decoded input bytes (strict base64 and well-formed UTF-8), abort immediately
  on the first call/report divergence or timeout, optionally cross-check
  accepted reports 1-to-1 against `events.jsonl`, and mark omitted calls,
  truncated input bytes and `timed_out`/`closed` outcomes as `unreplayable`.
  A clipped outgoing HTTP request can still be checked against its full byte
  count and digest, including when an earlier writer flagged the whole log as
  truncated solely for this reason.
- **Local HTTP (`caveat run --http` and `python -m caveat_lang run --http`).**
  Both enforce loopback binding (`127.0.0.1`), 256-bit constant-time bearer
  token authentication, `Host` and `Origin` checks, and `POST /` UTF-8 JSON
  object body checks. `close` is disabled by default (`--allow-close`), and
  `restore` and `drainArchive` are permanently refused over both stdio and HTTP.

### The MCP server

- Tools take program source, event/record data, saves and scenario text as
  arguments, not file paths, and do their work in an isolated worker process
  with a timeout; messages are capped at 4 MiB, JSON nesting at 64 levels,
  request IDs per connection at 4,096, `caveat_dispatch` saves at 2 MiB, and
  `caveat_find` inline records at 64 records / 1 MiB ([mcp.mjs](../kit/lib/mcp.mjs)).
- The hosted server runs the published package in a Cloudflare Worker,
  stores and logs nothing, and adds a per-address rate limit and a step cap
  on `caveat_test` ([hosted MCP README](../hosted-mcp/README.md)).
- A client that sends source can always learn what that source computes;
  that is the service, not a leak.

### Supply chain and release

- The package has no npm dependencies. Its compiled-in Rust crates are
  pinned by `runtime/Cargo.lock`, listed in
  [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), and audited with
  RustSec before every candidate ([package security gate](PACKAGE_SECURITY.md)).
- The WebAssembly build is reproducible byte for byte (CI job
  "reproducible WebAssembly"), and the npm tarball's declared filesystem,
  subprocess, environment and network capabilities are checked against the
  files that use them.
- npm publishing uses trusted publishing from one workflow and environment,
  so no npm token is stored; it publishes only the tarball that a Runtime run
  pushed to `main` or to a `release/MAJOR.MINOR.x` maintenance branch tested,
  waits for the owner's approval, and attaches npm provenance.
  The GitHub release refuses bytes whose SHA-256 differs from the tested
  tarball.
- The Python package has no Python dependencies. Its compiled-in crates are
  pinned by `python/Cargo.lock` (the runtime's crates and PyO3), listed in
  [python/THIRD_PARTY_NOTICES.md](../python/THIRD_PARTY_NOTICES.md), and
  audited with RustSec before each PyPI publication, and the Python files in
  each wheel are scanned per file for their declared capabilities (only
  `caveat_lang/_store.py` declares filesystem and loopback-only socket imports
  for `file_store` and `store.lock`, `caveat_lang/_http.py` declares loopback
  HTTP imports for `python -m caveat_lang run --http`, `caveat_lang/_box.py`
  declares subprocess, filesystem, allowlisted HTTP/HTTPS and `importlib`
  imports for isolated capability-boxed WebAssembly tasks via
  `create_wasmtime_box`, `caveat_lang/_cli.py` declares `importlib` and CLI
  imports for loading `--tasks` modules, and `caveat_lang/__main__.py`
  declares `sys`; `caveat_lang/run.py`, `caveat_lang/_box_policy.py` and every
  other Python file declare zero filesystem, subprocess, environment, dynamic
  import or network capability; see
  [the Python package's checks](PACKAGE_SECURITY.md#the-python-package)).
  PyPI publishing uses trusted publishing from one workflow and environment,
  so no PyPI token is stored; it publishes only the wheels and source
  distribution that a python run pushed to `main` or to a release branch
  built and tested, at a revision the release gate allows, waits for the
  owner's approval, and uploads a PyPI attestation (PEP 740) for each file.

### Sensitive data in records

Caveat keeps every source a decision used, in plain text. Saves, event logs,
scenario files, `explain` and `dependents` output and the project's ledger hold
evidence and caveat names, reading values, decision bases and the event
history behind them. None of it is encrypted, redacted or access-controlled by
Caveat.

- Protect saves, event logs and ledgers as you protect the data their
  evidence came from: the same access rules, retention and storage.
- Do not put secrets, credentials or personal data in evidence, caveat or
  stream names, or in reading values. Use an opaque identifier and keep the
  mapping to the real record in the host, where its own controls apply.
- Before sharing `explain` output or a save, for example in a bug report,
  check what it names; the [security policy](../SECURITY.md) accepts a reduced
  program instead.
- The [PR ledger Action](../actions/pr-ledger/README.md) pushes its record to a
  branch of the same repository, so on a public repository that record (pull
  request numbers, check names, reviewers and authors) is public too.
- Proving what a decision rested on without revealing the evidence is not a
  1.x feature.

## Out of scope

- The truth of evidence, readings and event senders a host supplies.
- Keeping saves, event logs and ledgers confidential or unaltered at rest;
  see [Sensitive data in records](#sensitive-data-in-records).
- Authorizing the actions a host takes on a decision.
- Side channels such as timing differences between programs.
- Vulnerabilities in Node.js, CPython, browsers, WebAssembly engines or
  Cloudflare.
