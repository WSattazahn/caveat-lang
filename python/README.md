# CAVEAT Language for Python

A decision ledger for agents: Caveat keeps an AI's reasons in a record you can check. A Caveat program records what each decision
rests on: values carry their evidence and caveats, a decision keeps the
grounds it was made on, and authored policies can reopen decisions when the evidence they rested on
is withdrawn, with their original grounds still on record.

If you know these fields: Caveat addresses a problem shared by truth maintenance, belief revision, and decision provenance (decision lineage): what should be reconsidered when evidence is corrected? It records committed decisions separately from current evidence and uses authored policies to reopen them; it is not a general-purpose truth-maintenance or inference engine. [Related work](https://github.com/WSattazahn/caveat-lang/blob/main/docs/RELATED_WORK.md) describes the distinctions.

This package runs the same Rust runtime as the
[`caveat-lang`](https://www.npmjs.com/package/caveat-lang) npm package,
compiled for Python instead of WebAssembly. It returns the same bytes: every
outcome, snapshot, view and save matches the npm kit on the repository's
whole scenario corpus (see [Same bytes as the npm kit](#same-bytes-as-the-npm-kit)).
It has no Python dependencies.

```python
import caveat_lang as caveat

with open("assessment.cav", encoding="utf-8") as file:
    source = file.read()

with caveat.open(source) as session:
    session.dispatch("observe", {"confidence": 85})   # a tool observation
    outcome = session.dispatch("assess")              # a decision that rests on it
    print(isinstance(outcome, caveat.Accepted))       # True

    session.dispatch("retract")                       # the observation was wrong
    for revision in caveat.decision_history(session.snapshot(), "assessment"):
        print(revision["revision"], revision["status"], revision["committed"]["because"])
        # assessment@1 reopened ['observations@1']
```

The language itself is documented with the npm kit:
[Caveat on one page](https://github.com/WSattazahn/caveat-lang/blob/main/kit/docs/REFERENCE.md) and the
[worked example](https://github.com/WSattazahn/caveat-lang/blob/main/kit/docs/WORKED_EXAMPLE.md).
To compare the Python package with JavaScript, `caveat serve` (stdio or
`--http`), `caveat types` and MCP, read
[Use Caveat from your program](https://github.com/WSattazahn/caveat-lang/blob/main/docs/USE_FROM_YOUR_PROGRAM.md).

## Install

```sh
pip install caveat-lang
```

Python 3.9 or later. Wheels cover Linux x86_64 and aarch64 (glibc 2.28 or
later), macOS (arm64 and x86_64) and Windows x86_64. Elsewhere pip builds the
source distribution, which needs a Rust toolchain and takes a few minutes.
Each release has the npm package's version and carries the same runtime.

From a clone of the repository, with a Rust toolchain:

```sh
pip install ./python
```

This builds the native module once (a few minutes).

## The API

`caveat.open(source)` loads a program and returns a `Session`;
`caveat.restore(source, save)` resumes one from `Session.save()` text, with
the exact source it came from. A session is a context manager. Restore takes a
state save of any size, and a save is not signed: bound the size of a save you
did not write, and keep saves where only your application writes them. A save
that a release up to 1.4.1 wrote of a bundle whose modules use `hold` or
`release` can need its reading named: pass `module_bindings="scoped"` or
`"legacy-hold-capture"` ([Save 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-save-0.1.md#module-binding-interpretation)).

From 1.10.0, `caveat.open(source, defaults=1)` names the defaults the session
reads its program under: `1` for Caveat 1's, as every 1.x release reads a
program, or `2` for Caveat 2's, as Caveat 2.0 reads it from 2.0.0-rc.1. In
1.x the first asks for what is already so, and the second raises `LoadError`;
from 2.0.0-rc.1 the first opens the session a 1.x release opens, and the
second asks for what is already so. It is for a host
that keeps a record of events, not saves: with `defaults=1` it can go on
sending a record that a 1.x release accepted to a session that reads it the
same way under a later release. `caveat.DEFAULTS` is this release's own
number, and `session.defaults` is the number to ask for, to open a session
that reads the program as that one does, so keep it beside a record of
events. `open_host` and `open_runner` take the same keyword for a new store's
session, `host.defaults` answers for a host, and
`python -m caveat_lang run --defaults 1` asks on the command line. A save
needs none of this, because a restored session keeps the defaults it had
([Defaults 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-defaults-0.1.md#asking-for-the-defaults)).

`session.dispatch(event, payload)` sends one event. The payload holds exactly
the parameters the program declares for that event (`event observe
confidence ...;` takes `{"confidence": 85}`), and an event without parameters
takes none; anything else is rejected as `input/payload_invalid`. It returns:

- `Accepted`, with `.snapshot`, the session's state after the event, or
- `Rejected`, with `.origin`, `.code` and `.message`. The session is
  unchanged. Origins and codes are those of
  [Dispatch 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-dispatch-0.1.md).

Tell them apart with `isinstance(outcome, caveat.Rejected)`, which every type
checker understands; then `.code` and `.message`, or `.snapshot`, are typed.
In Python 3.10 and later, `match outcome:` with
`case caveat.Rejected(code=code):` reads the same. Each also has `.accepted`
(`True` or `False`), for printing and logging.

| Method | Returns |
| --- | --- |
| `dispatch(event, payload=None, *, agent=None)` | `Accepted` (snapshot) or `Rejected` |
| `dispatch_view(event, payload=None, *, fields=None, agent=None)` | `AcceptedView` (View 0.1, optionally only `fields`) or `Rejected` |
| `dispatch_view_delta(event, payload=None, *, agent=None)` | `AcceptedDelta` (View 0.2 delta) or `Rejected` |
| `what_if(event, payload=None, *, fields=None, agent=None)` | `AcceptedView` or `Rejected` on a dropped copy; leaves this session unchanged |
| `snapshot()`, `snapshot_text()` | the state, as a dict or the runtime's text |
| `view(schema="0.1")`, `view_text(schema="0.1")` | the per-event view, 0.1 or 0.2 |
| `save(*, compact=False, positional=False)` | JSON text to store |
| `drain_archive()`, `undrained` | departed records ([departure](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-departure-0.1.md)) |
| `close()` | nothing; the session is closed |
| `state` | "open", "closed" or "fatal" |

Module functions:

- `check(source, *, unused=False, records=False, save=None, caveat_2=False)` returns the advisory report. From 1.10.0, `caveat_2=True` adds what the program leaves unsaid that Caveat 2.0's defaults decide otherwise than 1.x's (C014, C015 and C016 of [Check 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-check-0.1.md)); a program that gets none of the three reads the same under both ([Upgrading to Caveat 2.0](https://github.com/WSattazahn/caveat-lang/blob/main/docs/UPGRADING_TO_2.0.md)).
- `interface(source)` returns the program's events and declared names.
- `decision_history(snapshot_or_view, decision)` returns every revision of a decision series with what it was committed on and what reopened it.
- `explain(snapshot, events=None, *, archive=None, later_caveats=False, lineage_notes=False, trusted=False)` builds a structured explanation (`EXPLAIN_SCHEMA = "caveat-explain/0.1"`) from a snapshot, matching the npm kit's `explain`; `format_explanation(report, title="the program")` renders it as text.
- `dependents(snapshot, subject, *, archive=None)` lists every decision, decision change, value, display binding, claim, take-back and withdrawal resting on an evidence name, reading stream or caveat (`DEPENDENTS_SCHEMA = "caveat-dependents/0.1"`), raising `KeyError` when no such name is declared; `format_dependents(report, title="the program", events=0)` renders it as text.
- `undo_list(snapshot)` lists every decision revision whose frozen grounds hold withdrawn evidence (`UNDO_SCHEMA = "caveat-undo/0.1"`); `format_undo_list(report, title="the program", events=0)` renders it as text. From 1.10.0 a withdrawal whose occurrence was since reinstated carries `reinstated` (`occurrence`, `because`, `sequence`, `event`).
- `open_host(source, store, *, module_bindings=None, log=False, defaults=None)` opens a persisting `Host` backed by a `Store` (`file_store(directory)`, `memory_store()`, a directory path, or a custom store). `Host` exposes `send(event, payload=None, *, agent=None)`, `scope(events, *, agent=None)`, `permits(decision)`, `waiting_request(series)`, `assessment(decision)`, `history(decision)`, `dependents(name, *, archive=None)`, `archive()`, `resync(client_sequence)`, `flush()`, `view()`, `snapshot()` and `close()`. With `log=True`, accepted events append to `events.jsonl` beside a `caveat-starter-log-checkpoint/0.1` checkpoint (`LOG_CHECKPOINT_SCHEMA`), verified by `log_sha256`, and `file_store` holds the same `127.0.0.1` `store.lock` as Node's `caveat-lang/starter/node`: a ledger written by either opens in the other, and each refuses a store the other currently holds. `source_digest(source)` computes the SHA-256 checkpoints record.
- `scope_session(session, events, *, agent=None)` returns a `ScopedSession` that refuses events outside `events` as `input/unknown_event` and records accepted events; `replay_onto(session, events)` replays accepted events onto another session and reports conflicts.
- `open_runner(source, store, *, agent, tasks=None, generate_key=None, module_bindings=None, flush_retry_delay=0.01, box=None, protected_paths=None, record_try_inputs=False, on_error=None, defaults=None)` (from 1.7.0, also in `caveat_lang.run`, [Runner 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-runner-0.1.md)) opens a `Runner` on a log-backed store (`file_store`, `memory_store` or directory path) to execute caller-supplied tasks for waiting decision requests, either via `tasks=[...]`, via `@runner.task(...)` and `@fn.lookup` decorators, or via `runner.component_task(...)` with a capability-boxed WebAssembly Component (`caveat:task@0.1.0`) prepared by `create_wasmtime_box(wasmtime)` (using caller-installed `wasmtime` in an isolated child process; policy helpers `COMPONENT_WORLD`, `HOST_INTERFACE`, `inspect_component`, `validate_task_component`, `is_allowed_component_import` and `is_blocked_ip` are exported too). A task's `timeout` is in seconds (default 30), where the JavaScript runner takes milliseconds. The Python box gives a component the same WASI 0.2 files, clocks, random numbers and web calls under its grant, with the same answers, as Node's box, through Caveat's own host; with a `wasmtime` too old to define host resources, a component that imports a WASI interface is refused when the runner opens. Passing `record_try_inputs=True` (or `--record-try-inputs`) optionally records each boxed try's inputs, host calls and reports to `try-inputs.jsonl` (`TRY_INPUTS_SCHEMA = "caveat-try-inputs/0.1"`) beside `events.jsonl` with sensitive HTTP headers redacted and host paths omitted (off by default). For the tasks both run, `Runner` produces the exact same `events.jsonl`, `runner.json`, snapshots, views and explanations as Node's `caveat-lang/run` and `caveat-lang/box`, and `python -m caveat_lang run [--tasks MODULE_OR_FILE] [--component AGENT:ANSWERS:START:STOP=FILE.wasm]... [--grant-http AGENT=ORIGIN]... [--grant-dir AGENT=ro|rw:HOST_DIR:GUEST_DIR]... [--grant-clock AGENT]... [--grant-random AGENT]... [--allow-loopback-http AGENT]... [--record-try-inputs] --store DIR [--agent NAME] [--http PORT] [--allow-close] PROGRAM` (at least one of `--tasks` and `--component`) exposes the `caveat-run/0.1` stdio and loopback HTTP protocol (`create_run_server`).
- `verify_try_inputs(box, try_inputs, components, *, events=None, id=None, agent=None, line=None, timeout=30.0, signal=None)` (from 1.9.0, also in `caveat_lang.run`, along with `TRY_VERIFY_SCHEMA = "caveat-try-verify/0.1"`, `parse_try_inputs` and `format_try_verify`) replays recorded boxed tries strictly offline from `try-inputs.jsonl` in an isolated child process (no network, host directories, clock or randomness) and returns a `caveat-try-verify/0.1` report byte-for-byte identical to Node's `verifyTryInputs` (`timeout` is in seconds, default 30; `signal` is an optional `threading.Event`). `python -m caveat_lang verify-try [--json] [--timeout MS] [--events FILE] [--id REV] [--agent NAME] [--component FILE | --component AGENT=FILE]... [--store DIR | TRY_INPUTS]` takes `--timeout` in milliseconds (default 30000), loads caller-installed `wasmtime`, and exits `0` when all checked tries verify, `1` on mismatch or unreplayable, and `2` on usage, file or engine errors.

Errors are `CaveatError` subclasses: `LoadError` (the program does not load),
`RestoreError` (the save does not restore with this source), `PayloadError`
(the payload cannot be sent as JSON; nothing changed), `FatalError` (the
session failed and cannot be used again), `ClosedError`, `ThreadError`
(the session was used from another thread; nothing changed),
`StarterError` (host/store errors from `open_host` with `.kind` in `"store"`,
`"source"`, `"closed"`, `"fatal"` or `"unknown"`), and `RunnerError` (task
runner configuration, store, source or lifecycle errors from `open_runner`). A
rejected event is never an error.

The package is typed (`py.typed`) and checks clean under `mypy --strict` and
pyright. A session belongs to the thread that made it: open one session in
each thread that needs one. Free-threaded Python builds keep the GIL on while
the package is loaded.

### Agents

When a main agent and a sub-agent send events to one program, the program can
say which agent may send which event
([Agents 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-agents-0.1.md)),
and `agent=` says who sent each one:

```python
session.dispatch("sub_report", {"n": 3}, agent="sub")
```

An event from an agent the program does not allow is rejected as
`input/wrong_agent`, and an accepted event's records carry its agent.

### Payloads

A payload is a dict (or any mapping) of JSON values: None, bools, strings,
ints, floats, lists, tuples and mappings with string keys. Integer types such
as `numpy.int64` count as ints, and `numpy.float64` is a float. Numbers mean
what they mean to the npm kit: `1.0` is sent as `1`, as JavaScript sends it.
An int beyond 2\*\*53, a float that is not finite, a string with a lone
surrogate, and anything else raise `PayloadError`.

### In a notebook

An `Accepted` outcome and an open `Session` show as tables in Jupyter: the
program's bindings, and each decision with its status, what it rests on, its
caveats and what reopened it.

## An agent that records its decisions

[`examples/claim_checker.py`](https://github.com/WSattazahn/caveat-lang/blob/main/python/examples/claim_checker.py) is an agent that
checks a claim against a file with a tool, records the observation, and
approves the claim. The file then changes; the agent reads it again and
withdraws its observation, and Caveat reopens the approval while keeping what
it was made on:

```text
$ python examples/claim_checker.py --claude
First reading: the notes support the claim at 95.
  observe: accepted
  assess: accepted
  verdict: approved
Second reading: the notes support the claim at 2.
  retract: accepted
  verdict: reopened
Decision log:
  assessment@1 is reopened: committed at event 2 on observations@1; reopened at event 3 because of recheck
```

`--claude` has Claude judge through the `claude` command; without it, a
keyword judge runs anywhere. For the task-runner version (from 1.7.0) where Claude
runs as a `caveat_lang.run` task with file and code tools disabled (`--tools ""`),
see [`examples/tasks/claim-checker/README.md`](https://github.com/WSattazahn/caveat-lang/blob/main/examples/tasks/claim-checker/README.md)
(alongside the refund agent and selective-rerun pipeline in
[`examples/tasks/README.md`](https://github.com/WSattazahn/caveat-lang/blob/main/examples/tasks/README.md)).

## Same bytes as the npm kit

`tests/test_differential.py` replays every scenario file in the repository
through the npm kit's WebAssembly runtime and through this package, and
requires identical output at every step: each `what_if` and dispatch outcome
(turning through the three dispatch forms), the final snapshot, both views,
all three saves and their restores, the archive, `explain` and
`format_explanation`, `dependents` and `format_dependents`, `undo_list` and
`format_undo_list`, `check` and `interface`. It also compares payload number
text with JavaScript's on 8,000 values.

```sh
npm run build                                  # the WebAssembly runtime, dist/pkg-reactive
pip install ./python
python -m unittest discover -s python/tests -v
```

Without Node or the WebAssembly build, the differential tests skip; set
`CAVEAT_DIFFERENTIAL=1` to make that a failure.

## Supply chain

- No Python dependencies. The native module compiles the runtime crate
  (`runtime/`) with the locked crate versions the WebAssembly build uses
  (`python/Cargo.lock` adds only PyO3 and what it needs).
- Each wheel carries a CycloneDX bill of materials for the Rust crates in it,
  at `caveat_lang-VERSION.dist-info/sboms/` (PEP 770).
- The crates' license notices are in
  [THIRD_PARTY_NOTICES.md](https://github.com/WSattazahn/caveat-lang/blob/main/python/THIRD_PARTY_NOTICES.md), generated by
  `node scripts/third-party-notices.mjs --python`.
- One wheel per platform serves every CPython from 3.9 on (the stable ABI,
  abi3). The source distribution carries the runtime's source and builds
  alone with maturin and a Rust toolchain, as conda-forge's Rust packages
  do, and its tests run from it.
