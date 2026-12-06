# Design note: capability-boxed WebAssembly tasks (Step 3)

Status: proposed 2026-12-02, for PR 13 of
[the general-layer design note](general-layer.md#pull-requests-in-order).
This note settles the four Step 3 design questions, pins the `caveat:task@0.1.0`
WIT world and capability-grant contract, and records the threat model's new
promise before implementation begins in PRs 14, 15 and 16. It adds no syntax
and changes no existing runtime, CLI or library behavior. Receipts are
`path: Lx–Ly` at `main` `6eb307e7`.

## Why Step 3 matters

Step 2 shipped the JavaScript and Python task runners (`kit/lib/run.mjs`,
`python/caveat_lang/run.py`) and three worked examples
(`examples/tasks/README.md`). As [the general-layer design](general-layer.md#who-the-wall-holds-against)
states, Step 2 tasks are trusted host code running in the runner's own process:
the wall guards against ordinary bugs, not against untrusted code or a
prompt-injected agent trying to bypass `report` and tamper with the store or
read host files.

Step 3 closes that boundary by running a task as a **WebAssembly Component**
compiled from any language, isolated inside a capability box that gives it only:

1. its read-only request (`caveat:task/host@0.1.0`),
2. `waiting()` and a request-bound `report(event, payload-json)`, and
3. the narrow capabilities the operator explicitly grants (such as specific
   HTTPS hosts or specific non-code directories), with every other WASI
   interface linked as an inert stub that denies access.

The decision record, `events.jsonl`, `runner.json`, start/stop protocol,
retries, `lookup` and replay rules (`spec/caveat-runner-0.1.md`) remain
unchanged. Step 3 adds a new way to supply a task (`component` + `grant`) beside
Step 2's JavaScript and Python functions; neither replaces the other.

## Settling the four Step 3 questions

From [the four open questions in Step 3](general-layer.md#step-3-tasks-in-any-language-boxed-in):

### 1. Which WASI release?

**Decision:** Target **WASI 0.2 (`0.2.x`, Preview 2)** as the required Step 3
baseline; keep **WASI 0.3** additive for a later step.

Why:

- WASI 0.3 (`0.3.0`) shipped on 11 June 2026 with native async primitives
  (`async func`, `stream<T>`, `future<T>`) and removed `wasi:io`, and is
  supported in Wasmtime 46+ and `@bytecodealliance/jco` (`preview3-shim`)
  ([WASI roadmap](https://wasi.dev/roadmap)).
- However, broad guest-language toolchains (Rust `wasm32-wasip2`, TinyGo/Go
  `wasip2`, `componentize-py`, `componentize-js`, `wasi-sdk`) stably target
  **WASI 0.2** today, which PR 16 (compiling the refund task from two
  languages) depends on.
- `wasmtime-py` exposes WASI 0.2 component bindings (`add_wasip2()`) cleanly
  across 64-bit Python 3.9+, while its Python bindings do not yet offer full
  WASI 0.3 async export invocation (`docs/design/general-layer.md: L839-842`).
- Because every boxed try already runs **off the runner's thread** (a Node
  `Worker` or a Python child process), synchronous `perform` / `lookup` exports
  over WASI 0.2 never block the runner's event loop, timers or application
  `send` calls.
- WASI 0.3 runtimes remain backwards-compatible with WASI 0.2 components, so
  adding WASI 0.3 support later breaks no Step 3 component.

**Allowed component imports at startup:** When `openRunner` / `open_runner`
inspects a component before touching the store (runner step 2), it accepts only:

- `caveat:task/host@0.1.0`, and
- the standard WASI `0.2.x` interfaces the box provides: `wasi:io/error`,
  `poll` and `streams`; `wasi:cli/environment`, `exit`, `stdin`, `stdout`,
  `stderr` and the five `terminal-*` interfaces; `wasi:clocks/wall-clock` and
  `monotonic-clock`; `wasi:random/random`, `insecure` and `insecure-seed`;
  `wasi:filesystem/types` and `preopens`; `wasi:http/types` and
  `outgoing-handler`; and the seven `wasi:sockets/*` interfaces, which always
  deny.

Any import outside this set, such as `wasi:cli/run`, `wasi:clocks/timezone` or
`wasi:http/incoming-handler`, causes startup to fail closed with
`RunnerError('config', ...)` naming the unrecognised import, before any start
event is recorded (D131; before, those passed startup and failed each try). Every allowed WASI interface that is **not** explicitly
enabled by the task's `grant` is linked with an inert stub returning a clean
denial/empty result (empty env, empty args, no preopened directories, denied
HTTP, denied raw sockets). **`wasi:sockets/*` is never granted in Step 3** —
all granted network access goes exclusively through `wasi:http/outgoing-handler`
so host allowlists, TLS, DNS-rebinding checks and redirect policies cannot be
bypassed via raw sockets.

### 2. Which engine?

**Decision:**

| Runner | Component engine | Isolation boundary per try | WASI host implementation |
| --- | --- | --- | --- |
| **JavaScript (Node 20+)** | `@bytecodealliance/jco` transpilation to ES/Wasm modules, instantiated inside a Node `worker_threads.Worker` | Fresh worker (or clean per-try worker termination) killed via `worker.terminate()` on timeout or `close()` | Caveat's own deny-by-default WASI 0.2 host shim inside the worker, with `waiting()`, `report()` and allowlisted HTTP bridged to the runner/host policy |
| **Python (CPython 3.9+, 64-bit)** | `wasmtime` (`wasmtime.component`) with `epoch_interruption` enabled, executed inside an isolated spawned child process | Child process killed via `terminate()` / `kill()` on timeout, cancellation or `close()` (with epoch ticks as defense-in-depth for CPU loops) | Caveat's own deny-by-default WASI 0.2 host (`caveat_lang/_box_wasi.py`) and host interface on `wasmtime.component.Linker` inside the child, giving the same answers as the Node shim; every file and web call crosses to the parent runner, which confines it to the grant. With a `wasmtime` too old to define host resources (51.0.0 is tested), a component that imports a WASI interface is refused at startup (D117) |

Why this split:

1. **Preempting infinite loops and hung I/O.** On the main JS thread, a Wasm
   infinite loop cannot be interrupted by timers (`docs/design/general-layer.md: L780-788`).
   Running inside a `worker_threads.Worker` lets `worker.terminate()` stop both
   CPU loops and hung network calls cleanly when `task.timeout` expires while
   keeping the runner's event loop responsive for concurrent `runner.send(...)`
   calls.
2. **Isolating OOM and hung I/O in Python.** Wasmtime's `epoch_interruption`
   stops Wasm bytecode loops, not blocking host HTTP calls or native OOM in the
   host process (`docs/THREAT_MODEL.md: L63-72`). Spawning an isolated child
   process with no store path lets the runner hard-kill both CPU loops and
   stalled HTTP calls, and contains guest OOM to the child process so the
   runner process stays alive and records `stop` cleanly.
3. **Never trusting default WASI shims for policy.** `@bytecodealliance/preview2-shim`
   exposes host filesystem/env/network unless explicitly stripped, and its
   network toggle is coarse on/off; `wasmtime-py`'s prebuilt bindings do not
   provide host-allowlisted `wasi:http/outgoing-handler` (`docs/design/general-layer.md: L836-847`).
   Both runners therefore bind **Caveat's own deny-by-default WASI 0.2 host
   layer**: the Node shim in the worker, and `caveat_lang/_box_wasi.py` in the
   Python child, which imports nothing that reaches outside and never
   configures Wasmtime's own WASI. Its clocks, random numbers, files and web
   calls come from the child's bridge, and files and web calls cross to the
   parent, which applies the grant. A guest makes the same calls and gets the
   same answers on both, as a Rust program built for `wasm32-wasip2` shows in
   CI (`scripts/fixtures/real-box-parity/rust-wasi/`).
4. **Synchronous `report` / `waiting` across the isolation boundary.**
   - In Node, the `Worker` communicates `waiting()` and `report(event, payloadJson)`
     back to the runner thread synchronously via `MessagePort` +
     `SharedArrayBuffer` / `Atomics.wait` (standard Node 20+ built-ins; zero
     store or session objects cross into the worker).
   - In Python, the child process communicates `waiting()` and
     `report(event, payload_json)` over a dedicated framed pipe to the parent
     runner's `_HostActor` (the child never opens `file_store` or holds
     `store.lock`).
5. **Insulating against `wasmtime-py`'s monthly major releases.** Because
   `wasmtime-py` cuts a new major version every month with possible breaking
   API changes (`docs/design/general-layer.md: L842-845`), all `wasmtime`
   calls live behind a small internal engine adapter protocol so runner logic
   stays decoupled from upstream binding churn.

### 3. How does the engine arrive?

**Decision:** Keep both published `caveat-lang` packages (**npm** and **PyPI**)
**strictly zero-dependency**, and have the caller supply the engine module
through an opt-in adapter — the exact pattern `openHost({ runtime })` already
uses (`kit/lib/starter.mjs: L265`, `docs/PACKAGE_SECURITY.md: L45-46`, `L135-137`).

- **JavaScript:**
  - `kit/package.json` adds **no** `dependencies`, `optionalDependencies`,
    `peerDependencies` or `bundledDependencies`. The npm packed-candidate
    security gate (`scripts/audit-kit-security.mjs`) remains zero-dependency.
  - A new subpath export `caveat-lang/box` (PR 14) provides
    `createJcoBox({ jco })`: the caller installs `@bytecodealliance/jco` in
    their own project and passes the imported module (or passes `box` into
    `openRunner({ runtime, source, store, agent, box, tasks })`).
  - On the CLI (`caveat run`), when a task declares `component`, the CLI loads
    `@bytecodealliance/jco` on demand, looking from the folder it runs in
    first (so a project's own copy works under `npx` or a global install),
    then beside the package, and fails with exit status `2` and an actionable
    message if it is not installed there (D125).
  - All `worker_threads`, `fs` (component loading & `realpath` checks), and
    outbound `http`/`https` capabilities live solely in `kit/lib/box-node.mjs`
    (declared in `scripts/kit-capabilities.mjs` and `docs/PACKAGE_SECURITY.md`
    in PR 14); `kit/lib/run.mjs` remains free of filesystem, subprocess and
    network capabilities.
- **Python:**
  - `python/pyproject.toml` adds **no** `dependencies` or `Requires-Dist`
    entries (`scripts/pypi-publish.mjs: L303` continues to require zero
    declared dependencies on every wheel and sdist).
  - A new helper `create_wasmtime_box(wasmtime_module)` (PR 15) accepts the
    caller's installed `wasmtime` package and returns a `ComponentBox` passed
    to `open_runner(..., box=...)`. On the CLI (`python -m caveat_lang run`),
    boxed tasks import `wasmtime` on demand inside the strictly-scoped box
    module and fail with exit status `2` if absent.
  - All subprocess, `realpath`, outbound HTTP, and `wasmtime` adapter imports
    live solely in `caveat_lang/_box.py` (declared per file in
    `PYTHON_FILE_IMPORTS` in `scripts/pypi-publish.mjs` and
    `docs/PACKAGE_SECURITY.md` in PR 15); `caveat_lang/run.py` remains free of
    filesystem, subprocess, dynamic-import and network capabilities.

Why caller-supplied instead of adding a core dependency:

1. Users who only need the Caveat decision runtime, CLI, MCP server or Step 2
   tasks pay zero install weight and zero new supply-chain risk.
2. `wasmtime-py`'s monthly major releases and 64-bit-only wheel matrix never
   pin or break `caveat-lang`'s own PyPI releases.
3. Optional extras (`pip install "caveat-lang[box]"`) or bundled engines remain
   possible later through an explicit security contract review
   (`docs/PACKAGE_SECURITY.md: L45-46`) if real adoption warrants it.

### 4. What does the threat model promise?

**Decision:** Add **Boxed WebAssembly task components (`.wasm`)** to
[docs/THREAT_MODEL.md](../THREAT_MODEL.md) as a new **untrusted executable
input** (explicitly marked as a Step 3 design promise until PRs 14–15 ship),
with these exact guarantees and explicit non-guarantees:

**Promises (enforced by PRs 14 and 15):**

1. **Wall rules hold against hostile task code.** A boxed component cannot read
   or write the Caveat store (`checkpoint.json`, `events.jsonl`, `archive.jsonl`,
   `runner.json`, `store.lock`), cannot forge another agent's events, and
   cannot name another revision on `report` (`revision` is stamped outside the
   box by the runner).
2. **Deny by default.** An ungranted capability is absent: empty environment
   and argv, no filesystem, no network, no raw sockets, no host clock or
   randomness unless explicitly granted, and any import outside
   `caveat:task/host@0.1.0` and WASI `0.2.x` refuses startup before recording a
   start.
3. **No grant may reach the store or code the runner loads.** Startup resolves
   symlinks (`realpath`) on every `grant.dirs` entry and refuses any directory
   that equals, contains, or lies inside the store directory, the `.cav`
   program path, any `--tasks` module or `.wasm` component path, or the Caveat
   package directory itself.
4. **HTTP grants enforce host allowlists, SSRF defense, and redirect checks.**
   A task granted `http: ['api.payments.example']` can reach only that exact
   origin over HTTPS (unless local HTTP is explicitly opted into for loopback
   testing), with automatic redirects disabled (or re-validated per hop against
   the allowlist), DNS resolution pinned before connect, and private/loopback/
   link-local/metadata IP ranges (`127.0.0.0/8`, `::1`, `10.0.0.0/8`,
   `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`)
   blocked by default even if an allowed hostname resolves to one.
5. **Bounded execution and failure containment.** Every try runs off the
   runner's thread with a linear-memory ceiling (`grant.memoryMb`, clamped on
   core WebAssembly memory limits before compilation; a try may create only
   one linear memory, so the ceiling covers the whole try, D119), startup component and
   transpile caps (`maxComponentBytes`, `prepareTimeout`), bounded HTTP/report
   payload sizes and handle counts, and forced termination (`worker.terminate()`
   / child process kill) on `timeout` or `close()`. A guest trap, infinite loop
   or hung HTTP call ends only that try and never stalls concurrent
   `runner.send(...)` calls or corrupts the store. **Process-level OOM scope:**
   in Node, `Worker` `resourceLimits` bound V8's managed JS heap and do not
   cover external/native allocations or prevent the host OS process from
   aborting under global memory exhaustion; operators needing OS-level total
   memory isolation run the Node runner inside a memory-capped OS process or
   container, or use the Python child-process box (PR 15) with OS resource
   limits.

**Explicit limits (what the box does NOT promise):**

- **Total host-process memory isolation in a Node `Worker`.** Node's `Worker`
  shares the host process's OS address space; while Caveat clamps core Wasm
  linear memory (`grant.memoryMb`), caps component/transpile/HTTP/report
  buffers and sets `Worker` `resourceLimits`, an external allocation spike or
  global host memory exhaustion can still abort the Node process.
- **Compile-time denial of service on arbitrary adversarial binaries.**
  `maxComponentBytes` and `prepareTimeout` bound startup loading and
  transpilation, but engine-level compilation complexity remains subject to the
  underlying engine (`jco` / V8 / `Wasmtime`, whose security policy explicitly
  excludes compile-time DoS).

- **External code running from a granted write folder.** The runner cannot see
  every external build tool or script on the machine; granting write access to
  a directory that outside code executes or builds from lets the component
  affect that outside code (`docs/design/general-layer.md: L774-776`).
- **Truthfulness of allowed reports.** A boxed task can still send a false
  payload on an event its agent is allowed to send (Wall Rule 2: a result is a
  claim by the task, not authenticated proof).
- **Exfiltration across granted capabilities.** If an operator grants both read
  access to sensitive files and HTTPS access to a host, the box does not stop
  the component from sending those bytes to that allowed host.
- **Engine soundness and microarchitectural side channels.** Sandboxing rests
  on the WebAssembly engine (`V8` + `jco` in Node; `Wasmtime` in Python) and
  does not mitigate speculative-execution side channels across threads in the
  same process.
- **External side effects already sent before termination.** Killing a timed-out
  worker prevents further work, not a remote call already received by an
  external service (handled by `request.key` idempotency, `lookup` and `stop`
  under Wall Rule 6).

## Settled WIT world: `caveat:task@0.1.0`

The canonical WIT source lives in [`spec/wit/caveat-task-0.1.0.wit`](../../spec/wit/caveat-task-0.1.0.wit)
(tested against this block by `kit/test/box.test.mjs`). Building Step 2's three
worked examples (`examples/tasks/README.md`) surfaced two refinements over the
initial sketch (`docs/design/general-layer.md: L796-811`):

1. **`value: option<f64>` instead of `f64`:** Decisions committed with
   `citing ...` (such as `publish_report` in `examples/tasks/selective-pipeline/pipeline.cav`)
   carry `null` / `None` as `request.value` and pass their inputs via
   `request.grounds`. Making `value` optional lets boxed tasks answer both
   `using` and `citing` series identically to Step 2 JS/Python tasks.
2. **`revision: u64` instead of `u32`:** Windowed decision series
   (`spec/caveat-decision-windows-0.1.md`, §7) allow cumulative revisions up to
   Caveat's `1e12` numeric bound, which exceeds `u32::MAX`.
3. **Structured `refusal` and `interface host`:** Grouping host imports under
   `interface host` produces clean bindings across Rust, Go, Python, JS and C++
   component toolchains, and returning `{ origin, code, message }` preserves
   `Dispatch 0.1` refusal codes (such as `evaluation/already_resolved` vs.
   `policy/reject`).

```wit
package caveat:task@0.1.0;

interface host {
  record ground {
    name: string,
    value: option<f64>,
    note: option<string>,
  }

  record request {
    id: string,
    revision: u64,
    key: string,
    value: option<f64>,
    grounds: list<ground>,
  }

  record refusal {
    origin: string,
    code: string,
    message: string,
  }

  variant reply {
    accepted,
    refused(refusal),
  }

  // True while this request is still committed, not reopened and not resolved.
  waiting: func() -> bool;

  // Send one declared event for this task's agent, stamped with req.revision.
  // payload-json must be a UTF-8 JSON object (without a conflicting revision).
  report: func(event: string, payload-json: string) -> reply;
}

world task {
  import host;
  use host.{request};

  // Called once per try while the request is waiting.
  export perform: func(req: request) -> result<_, string>;

  // Called at most once when tries are exhausted or the request stopped waiting
  // after starting. Tasks with nothing to look up return err("no lookup") or
  // ok(_) without calling report; the runner then sends its stop event.
  export lookup: func(req: request) -> result<_, string>;
}
```

A boxed task receives **no** `view`, **no** `signal`, **no** session, **no**
host, **no** store and **no** archive. It checks `waiting()` before making an
external call; if the request reopens or is resolved mid-flight, `waiting()`
returns `false` immediately, any in-flight host HTTP call is aborted, and a
late `report` obeys the exact same Wall Rules 1, 2 and 6 as Step 2 tasks.

## Grant schema and CLI flags

### Library task definition (`openRunner` / `open_runner`)

A boxed task entry replaces `perform` / `lookup` with `component` (a path or
`Uint8Array`/`bytes` of a `.wasm` component) and an explicit `grant` object
(default `{}` = zero external capabilities):

```js
tasks: [{
  agent: 'payments',
  answers: 'refund',
  start: 'refund_started',
  stop: 'refund_stopped',
  attempts: 3,
  timeout: 30_000,
  component: './pay.wasm',
  grant: {
    http: ['https://api.payments.example'], // exact origins; bare hostnames default to https://
    dirs: [],                               // [{ path, guest, mode: 'ro' | 'rw' }]
    clock: false,                           // true grants wall + monotonic clock
    random: false,                          // true grants wasi:random
    memoryMb: 64,                           // hard linear-memory cap per try (default 64 MiB)
    maxHttpBytes: 4 * 1024 * 1024,          // cap per HTTP request/response body (default 4 MiB)
    allowLoopbackHttp: false,               // opt-in only for explicit 127.0.0.1 / [::1] test origins
  },
}]
```

Python uses the matching snake_case keys (`memory_mb`, `max_http_bytes`,
`allow_loopback_http`) and also accepts `component` + `grant` in task dicts or
`@runner.component_task(...)`. It validates a grant the same way and opens
the same WASI interfaces under it.

### Startup validation rules on `grant`

Every rule below is checked at `openRunner` / `open_runner` startup (before
opening or writing to the store) and raises `RunnerError('config', ...)`:

1. **Mutually exclusive task kind:** A task must specify either `perform`
   (Step 2 host function) or `component` (Step 3 Wasm component), never both
   and never neither. Specifying `grant` on a non-component task is refused.
2. **Engine required:** If any task specifies `component`, `box` (or a CLI
   resolvable engine) must be provided; otherwise startup fails closed.
3. **Component import check:** The `.wasm` bytes must parse as a WebAssembly
   Component implementing `caveat:task@0.1.0` (`perform` and `lookup` exports)
   and importing only `caveat:task/host@0.1.0` plus allowed WASI `0.2.x`
   interfaces. Its core modules, at any nesting depth, may define at most one
   linear memory between them (D119), so `memoryMb` holds for the whole try.
4. **Protected-path exclusion on `grant.dirs`:**
   - Every granted host `path` must exist as a directory and is canonicalised
     with `realpath`.
   - `mode` must be `'ro'` or `'rw'` (no ambient default).
   - `guest` must be a clean relative or POSIX virtual mount path (no `..`
     segments, no null bytes).
   - Every protected path is canonicalised with `realpath` when present:
     - the store directory (when using a `fileStore` / `file_store`),
     - the `.cav` program file's real path (and its parent directory if a
       granted `'rw'` directory is an ancestor of the program file),
     - every `--tasks` module path and every task `.wasm` component path,
     - the installed Caveat package root (`kit/` or `caveat_lang/`).
   - Refusal rule:
     - **No `'ro'` or `'rw'` grant** may equal, be an ancestor of, or lie
       inside the store directory, any task module/component path, or the
       Caveat package root.
     - **No `'rw'` grant** may equal or be an ancestor of the `.cav` program
       path or any directory on the process's module/import search path that
       the runner itself loaded code from.
     - **In Python, no `'rw'` grant** may equal, contain or lie inside a folder
       each try's box child loads code from: the folder holding `caveat_lang`,
       the engine module's folder, the standard library and the Python
       installation (`sys.prefix`, `sys.exec_prefix` and their bases). The
       child runs in the folder holding `caveat_lang`, with `-s` (and `-P` on
       Python 3.11 and later), so the runner's working folder and the user's
       site folder are not on its module path (D121).
   - Inside a granted directory, every guest file operation is confined to the
     preopened directory descriptor and refuses symlinks whose resolved target
     escapes the granted root.
5. **Strict origin validation on `grant.http`:**
   - Each entry must be an origin (`https://host[:port]`, or a bare `host[:port]`
     normalised to `https://host[:port]`). No wildcards (`*`), no userinfo
     (`user:pass@`), no path, query or fragment.
   - Plain `http://` is refused unless `allowLoopbackHttp` /
     `allow_loopback_http` is `true` **and** the host is strictly `127.0.0.1`
     or `[::1]` with an explicit port (intended for local integration tests and
     loopback sidecars).
   - When the task builds a request, its path, authority, method and scheme,
     and each field, are checked by the rules of WASI's reference host
     (Wasmtime's `wasi-http`, through the `http` crate), with the same answers
     on both runners: a field with a malformed or forbidden name, or a value
     with a control character, is refused when set; a request's and a
     response's own headers cannot be changed; and a body, its stream and a
     response's body are each taken once, a second take answering an error
     rather than trapping (D132, D133, D134, D136).
   - The request goes out with its path as the task set it, without its
     fragment and with each byte outside printable ASCII percent-encoded, and
     header values cross as bytes both ways (D132, D133). Only `http` and
     `https` are sent; any other scheme is `HTTP-protocol-error`. A try holds
     at most 32 responses it can still read; one it drops or reads to its end
     no longer counts (D135).
   - At request time:
     - Check scheme + host + effective port against the normalised allowlist.
     - Resolve DNS once in the host, reject any resolved IP in loopback,
       private (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata
       (`169.254/16`, `fe80::/10`), ULA (`fc00::/7`), unspecified (`0.0.0.0`,
       `::`) or multicast ranges (unless that exact loopback origin was
       explicitly allowed via `allowLoopbackHttp`), and connect directly to the
       verified IP with TLS SNI set to the allowed hostname (preventing DNS
       rebinding TOCTOU).
     - Disable automatic HTTP redirects (`redirect: 'manual'`); return `3xx`
       responses directly to the guest, or if the guest follows `Location`,
       every new hop passes through the exact same origin + DNS + IP check.
     - Enforce `maxHttpBytes` on both request and response bodies and bind the
       request lifetime to the try's abort/deadline controller.

### CLI flags (`caveat run` and `python -m caveat_lang run`)

Existing `--tasks MODULE` continues to work identically for Step 2 host tasks
and can also export boxed task definitions (`{ component, grant, ... }`). For
running a single boxed component directly without writing a JS/Python tasks
file, PRs 14 and 15 may also expose explicit flags (exact flag grammar
finalised in PR 14's runner spec update):

```text
--component <agent>:<answers>:<start>:<stop>=<file.wasm>
--grant-http <agent>=<origin>
--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>
--grant-clock <agent>
--grant-random <agent>
```

CLI invocations with `--tasks` still treat the `--tasks` file itself as trusted
host code (Step 2); only the `.wasm` component runs inside the Step 3 box.

## Delivery plan and required tests (PRs 14–16)

Mapping directly to [Pull requests, in order](general-layer.md#pull-requests-in-order):

- **PR 14 — JavaScript boxed runner (`caveat-lang/box`, `kit/lib/box-node.mjs`):**
  1. Component importing anything outside `caveat:task/host@0.1.0` and WASI
     `0.2.x` fails `openRunner` before recording any start.
  2. Grants reaching the store (direct, parent, child or via symlink), a task
     module, a `.wasm` component, the program file, or the Caveat package fail
     `openRunner`.
  3. A component granted one HTTP origin (`http://127.0.0.1:PORT_A` with
     `allowLoopbackHttp: true`) reaches `PORT_A`, is denied on `PORT_B`, is
     denied when `PORT_A` redirects (`302`) to `PORT_B`, and reads zero host
     environment variables.
  4. A component in an infinite CPU loop and a component blocked on a hung HTTP
     endpoint are each terminated when `timeout` fires, retried with the same
     `request.key`, and concurrent `runner.send(...)` calls succeed while they
     run.
  5. A component attempting to report an event outside its agent's `sends` list
     or with another `revision` receives `refused(refusal)` and leaves
     `events.jsonl` byte-for-byte unchanged.
  6. Update `scripts/kit-capabilities.mjs`, `docs/PACKAGE_SECURITY.md`,
     `docs/THREAT_MODEL.md` (promote Step 3 JS status from design to 1.7 draft),
     and `spec/caveat-runner-0.1.md`.
- **PR 15 — Python boxed runner (`caveat_lang._box`, `create_wasmtime_box`):**
  - Passes the exact same six test groups as PR 14 plus the shared JS/Python
    parity fixture (`tests/fixtures/runner-parity/refund.fixture.json`) using a
    compiled `.wasm` component, proving byte-for-byte identical `events.jsonl`,
    `runner.json`, snapshots, views and explanations between Node and Python
    boxed runners.
  - Updates `PYTHON_FILE_IMPORTS` in `scripts/pypi-publish.mjs`,
    `docs/PACKAGE_SECURITY.md`, and `docs/THREAT_MODEL.md`.
- **PR 16 — Two-language refund component:**
  - Compiles the refund task from two distinct languages (e.g., Rust
    `wasm32-wasip2` and TinyGo/Go or Python/JS component) targeting
    `caveat:task@0.1.0`, and runs each component under **both** the JavaScript
    runner and the Python runner to identical `events.jsonl`, `runner.json` and
    `explain` bytes.

## Precedents

Checked on 2026-12-02 (credibility 0–10 for the stated point):

- **WASI Roadmap** (official WASI site, `wasi.dev/roadmap`; 9): WASI 0.2 has
  been stable since January 2024; WASI 0.3.0 shipped on 11 June 2026 with
  native `async func`/`stream<T>`/`future<T>` (removing `wasi:io`), enabled in
  Wasmtime 46+ and `jco`, while runtimes continue supporting WASI 0.2
  components.
- **Bytecode Alliance `jco`** (official package/repo,
  `@bytecodealliance/jco`, `@bytecodealliance/preview2-shim`; 9): transpiles
  Wasm components to ES modules for Node; `jco run` inherits ambient host
  permissions unless explicitly sandboxed (`--sandbox`), and host-level HTTP
  allowlisting requires a custom WASI `outgoing-handler` host implementation.
- **`wasmtime-py`** (official PyPI project `wasmtime`; 9): supports WebAssembly
  components (`wasmtime.component`, `add_wasip2()`) and `epoch_interruption` on
  64-bit Python 3.9+, follows Wasmtime's monthly major release cadence (with
  possible breaking changes per major), and does not expose host-allowlisted
  WASI-HTTP in prebuilt Python bindings.
- **SSRF & redirect TOCTOU defenses for WASI-HTTP hosts** (standard web
  security practice; 9): enforcing host allowlists requires disabling automatic
  redirect following, validating resolved IPs against private/loopback/metadata
  ranges before connecting, and pinning the resolved IP to prevent DNS
  rebinding.
- **In this repository** (10): `kit/lib/starter.mjs: L265` (caller-supplied
  `runtime`), `docs/PACKAGE_SECURITY.md: L45-46` and `L107-137` (zero-dependency
  npm and PyPI gates + per-file declared capabilities),
  `kit/lib/run.mjs` / `python/caveat_lang/run.py` (Step 2 runners), and
  `examples/tasks/README.md` (Step 2 worked examples showing `citing` null
  values and windowed `revision` ordinals).

## What this note does not do

- It does not add any npm or PyPI dependency to `caveat-lang`.
- It does not implement PR 14, PR 15 or PR 16 or claim that Step 3 sandboxing
  is already enforced on Step 2 JS/Python tasks.
- It does not design Step 4's Caveat task language (PR 17 starts with its own
  design note after PR 14 lands) or replay-from-kept-inputs logs (PR 18).
- It does not change any existing `.cav` syntax, runtime semantics, save schema
  or compatibility commitment.
