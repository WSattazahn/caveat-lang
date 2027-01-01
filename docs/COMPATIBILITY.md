# Caveat compatibility commitment

Status: **the promise for 1.0.0 and every 1.x release, and for 2.0.0 and
every 2.x release**, written under [Path to 1.0](releases/path-to-1.0.md)
(PR A2, blocker B2). Changing it follows the policy below. The 0.1.0 release
candidates came before this promise. Within 1.x, and within 2.x, a later
release keeps everything this page calls stable. 2.0.0 changes only what the
[versioning policy](#versioning-policy) says it changes, and a save a 1.x
release wrote goes on in 2.x as 1.x read it.

The promise covers the `caveat-lang` npm package and the runtime it carries,
and, from its first release on PyPI, the `caveat-lang` Python package as the
Python API row below states. It does not cover the games, the 3D profiles,
the experiments, the Caveatist material or anything else that shares the
repository.

## What is stable

| Surface | What stays | Where it is defined |
| --- | --- | --- |
| Language | Syntax, and what an accepted program computes, decides, refuses and explains | [`spec/caveat-0.1.md`](../spec/caveat-0.1.md) and every implemented profile in `spec/`, listed under "Specifications" below |
| Dispatch outcomes | `accepted` or `rejected`; every rejection's `origin` and `code`; a fatal error is neither | [Dispatch 0.1](../spec/caveat-dispatch-0.1.md), "Origins and codes" |
| CLI | The commands, their arguments, exit statuses and `--json` output. `check` reads a single-file program; it refuses a bundle (`#caveat-bundle 1`) with exit status 2, which `validate`, `test` and the library accept | `caveat-lang --help`; [kit README](../kit/README.md) |
| Library | The package's exports: `./session`, `./node`, `./scenarios`, `./explain`, `./serve`, `./check`, `./types`, `./handoff` (sessions scoped to some events, and replay between sessions), `./saves` (from 1.4.0: a replay save's events read back by name, and replayed onto a changed program), the integration starter's `./starter` and `./starter/node`, `./run` (the task runner, from 1.7.0) and `./box` (the capability-boxed WebAssembly task runner, from 1.7.0), with their TypeScript declarations | `kit/package.json`, `kit/lib/*.d.mts` |
| Python API | The `caveat_lang` module's public names (`__all__`): `CHECKPOINT_SCHEMA`, `COMPONENT_WORLD`, `DEFAULTS`, `DEPENDENTS_SCHEMA`, `DISPATCH_SCHEMA`, `EXPLAIN_SCHEMA`, `HOST_INTERFACE`, `LOG_CHECKPOINT_SCHEMA`, `ORIGINS`, `RUN_SCHEMA`, `RUNNER_STATE_SCHEMA`, `TRY_INPUTS_SCHEMA`, `TRY_VERIFY_SCHEMA`, `UNDO_SCHEMA`, `VIEW_FIELDS`, `Accepted`, `AcceptedDelta`, `AcceptedView`, `CaveatError`, `ClosedError`, `Defaults`, `FatalError`, `FileStore`, `Host`, `LoadError`, `MemoryStore`, `ModuleBindings`, `Origin`, `PayloadError`, `Rejected`, `RestoreError`, `RunServer`, `Runner`, `RunnerError`, `ScopedHost`, `ScopedSession`, `Session`, `SessionState`, `StarterError`, `Store`, `TaskGround`, `TaskRequest`, `TaskSummary`, `ThreadError`, `ViewField`, `check`, `create_run_server`, `create_wasmtime_box`, `decision_history`, `dependents`, `explain`, `file_store`, `format_dependents`, `format_explanation`, `format_try_verify`, `format_undo_list`, `inspect_component`, `interface`, `is_allowed_component_import`, `is_blocked_ip`, `memory_store`, `open`, `open_host`, `open_runner`, `parse_try_inputs`, `payload_text`, `replay_onto`, `restore`, `scope_session`, `source_digest`, `undo_list`, `validate_task_component` and `verify_try_inputs` (the task runner and boxed WebAssembly task names from 1.7.0 on, the optional try-input log from 1.8.0, offline try verification from 1.9.0 and the choice of defaults when opening from 1.10.0), with the arguments and results its README documents, on CPython 3.9 and later. Wheels: Linux x86_64 and Linux aarch64 (glibc 2.28 and later), macOS (one universal2 wheel for arm64 and x86_64) and Windows x86_64, and the source distribution. The Linux x86_64 wheel is held to the npm kit's bytes: for every scenario in the repository it returns what the kit returns, and its file store, single-writer lock and task runner interoperate with Node's; the other wheels run the session, explanation, host and runner tests | [`python/README.md`](../python/README.md), "The API" and "Same bytes as the npm kit"; `caveat_lang.run` (from 1.7.0) |
| `serve` | Its request and response lines and operations | [Serve 0.1](../spec/caveat-serve-0.1.md) |
| MCP tools | `caveat_validate`, `caveat_check`, `caveat_test`, `caveat_explain`, `caveat_dependents`, as an authoring bridge, and from 1.5.0 `caveat_dispatch`, which continues one ledger through the save it returns, and `caveat_find`, which searches past decisions ([Find 0.1](../spec/caveat-find-0.1.md)). This checkout adds `caveat_record`, `caveat_what_if` and `caveat_reconsider` for supplied ledgers on the local bridge | [MCP tools](../kit/docs/MCP.md) |
| Schemas | Every schema named below, by its name | the spec that defines it |
| Saves and archives | As stated under "Saves, archives and source" | [Save 0.1](../spec/caveat-save-0.1.md), [Replay Save 0.1](../spec/caveat-replay-save-0.1.md) (from 1.1.0), [Replay Save 0.2](../spec/caveat-replay-save-0.2.md) (from 1.2.0), [Departure 0.1](../spec/caveat-departure-0.1.md) |

### Schemas

`caveat-dispatch/0.1`, `caveat-reactive-view/0.1`, `caveat-reactive-view/0.2`,
`caveat-reactive-view-delta/0.2`,
`caveat-reactive-view-patch/0.1` (from 1.5.0),
`caveat-reactive-save/0.1`, `caveat-replay-save/0.1` (from 1.1.0),
`caveat-replay-save/0.2` (from 1.2.0), `caveat-explain/0.1`,
`caveat-explain-brief/0.1` (from 1.9.0), `caveat-dependents/0.1`,
`caveat-check/0.1`, `caveat-interface/0.1`, `caveat-archive-provenance/0.1`,
`caveat-dispatch-step/0.1` (from 1.5.0), `caveat-find/0.1` (from 1.5.0),
`caveat-starter-checkpoint/0.1`, `caveat-starter-log-checkpoint/0.1` (from 1.6.0),
`caveat-run/0.1`, `caveat-runner-state/0.1` (from 1.7.0), `caveat-try-inputs/0.1` (from 1.8.0), `caveat-try-verify/0.1` (from 1.9.0).
1.x and 2.x do not rename them. A schema changes its version only by a new
name beside the old one.

### Rejection origins and codes

The origins are `policy`, `input`, `evaluation` and `limit`. The codes in
[Dispatch 0.1](../spec/caveat-dispatch-0.1.md) are permanent: `reject`,
`not_permitted`, `unknown_event`, `payload_invalid`, `bound_exceeded`,
`decision_in_force`, `ungrounded_citation`, `empty_caveated_selection`,
`unobserved_evidence`, `not_committed`, `expression`, `requirement_failed`,
`attention_limit`, `work_limit`, `depth_limit`, `history_limit`,
`identifier_limit`, `renewal_limit`, `scheduled_limit`, from 1.1.0
`already_committed`, from 1.2.0 `foreclosed` and
`caveated_irreversible`, from 1.3.0 `already_resolved` and
`not_retained`, and from 1.4.0 `reason_spent`, `provenance_limit`,
`evaluation_limit` and `wrong_agent`, and from 1.4.1 `text_limit`, and from 1.5.0 `unset_state`, and from 1.9.0 `withdrawn_reason`.
No 1.x or 2.x release renames or removes one, and 2.0.0 keeps them all.
Within 1.x, and within 2.x, a release never moves an input from one code to
another, except by a fix that makes behavior match a documented promise, as
the route-reading correction below does for some events. It may add a code only
for an input that was refused or fatal before, or for new syntax. Hosts should
treat an unknown code as a refusal.

### Specifications

Stable: every file in `spec/` except those listed here. Each spec's status
line, under its title, says which it is, and `kit/test/compatibility.test.mjs`
checks that the two agree.

- Drafts: `caveat-0.2-draft.md`, `caveat-0.3-draft.md`, `caveat-0.4-draft.md`,
  `caveat-0.5-draft.md` and `caveat-member-symbols-0.1.md`, which nothing
  implements yet.
- Games and presentation: `game-session-0.1.md`, `caveat3d-0.1.md`,
  `caveat3d-0.2.md` and `presentation.md`.
- Native only: `caveat-rs-0.1.md`, `source-library-0.1.md` and
  `caveat-map-0.1.md`, which the npm package does not ship.
- Timing: `caveat-incremental-evaluation-0.1.md`, a performance design whose
  observable behavior the stable profiles state (see "Limits").
- Repository process: `caveat-verification-0.1.md`, a repository process CI
  runs; it promises nothing to a host.

`caveat-0.1.md` is the founding vocabulary. It is stable, and the reactive
profiles define what the package does with it.

[Defaults 0.1](../spec/caveat-defaults-0.1.md) is stable from 2.0.0. It says
what 2.0 changes in what a program means where it does not say, which
defaults a session reads its program under, and the save marker that keeps a
1.x save on the 1.x reading. No 1.x release opens a session under Caveat 2's
defaults, and every 1.x release refuses a save that names them. From 1.10.0 a
host may name the defaults a session is opened under (the command line's
`--defaults`, the kit's `defaults` option, Python's `defaults=`, the MCP
tools' `defaults`), so a call that names Caveat 1's keeps an old record on
the 1.x reading in 2.x too. From 1.10.0 `caveat check --caveat-2`, and
`caveat_check` with `caveat2` over MCP, report where a program is one the two
read differently ([Check 0.1](../spec/caveat-check-0.1.md), C014 to C016), and
[Upgrading to Caveat 2.0](UPGRADING_TO_2.0.md) says what to do about it.

## What is not stable

- **Games and presentation.** `game-session-0.1`, `caveat3d-0.1`,
  `caveat3d-0.2`, `presentation.md`, the `games` Cargo feature, `web/` and
  `game/`. They may change in any release.
- **The specifications listed as not stable** under "Specifications" above.
- **`./runtime/*` paths** in the package. They are how the library loads its
  WebAssembly, not an API.
- **Host conformance and `origin: "host"`.** These are future components. No
  1.0 integration depends on them, and they stay in the package README's
  "Not yet" list.
- **The Python package's private modules and builds.** `caveat_lang._runtime`
  (the native module) and the package's other underscore-prefixed private
  modules (`_display`, `_json`, `_archive`, `_explain`, `_handoff`, `_host`,
  `_store`, `_http`, `_cli`, `_box`, `_box_policy`), and how the wheels are built and named. The Python package carries
  the npm package's runtime as native code, so the WebAssembly sandbox does not
  cover it ([threat model](THREAT_MODEL.md)).
- **Native Rust API.** The `runtime/` crate is not published. Its public items
  are not a promise, and neither are the profiles that exist only there:
  `caveat-rs-0.1` (a bootstrap experiment), `source-library-0.1` and the
  semantic map `caveat-map-0.1` with its `caveat-map` command.
- **Diagnostics and messages.** A rejection's `message`, CLI prose, `check`
  warning text and fatal-error text can change. Their codes and statuses
  cannot.
- **Timing, memory and sizes.** See "Limits". This includes
  `caveat-incremental-evaluation-0.1`, whose observable behavior the stable
  profiles state.
- **The verification record.** `caveat-verification-0.1` is a repository
  process CI runs; it promises nothing to a host.

## Visible but not promised

With enough users, every behavior a host can observe will be depended on by
somebody, promised or not. This section names behaviors a host can see today
that neither 1.x nor 2.x promises, and what to depend on instead. It narrows nothing
above: where "What is stable", the versioning policy or a stable spec keeps
something, that promise stands.

- **Text written for people.** The text form of a report, printed without
  `--json`, has no schema. `explain`'s text, and `formatExplanation` in
  `caveat-lang/explain`, list each refused or fatal event with its `message`,
  which "Diagnostics and messages" above leaves free to change, so those lines
  change when a message does. Read `--json`, or the report the library
  returns. The one message a host may match is a `policy` rejection's, which is
  exactly the program's quoted literal ([Dispatch 0.1](../spec/caveat-dispatch-0.1.md),
  "The view path"); a `check` diagnostic's `message` and `suggestion` are text
  for people as well ([Check 0.1](../spec/caveat-check-0.1.md)).
- **MCP tool descriptions.** The descriptions of the MCP tools and their
  parameters are text for models and people, and a release may reword them.
  The tools' names, arguments and results are what [MCP tools](../kit/docs/MCP.md)
  defines.
- **An input staying fatal.** A minor may give a code to an input that was
  fatal before (see "Rejection origins and codes"), so a fatal outcome can
  become a rejection. A host should treat a rejection whose code it does not
  know as a refusal, as said above, and should not rely on an input staying
  fatal to stop its own work.
- **A limit refusing.** Refusals at the limits listed under "Limits" may turn
  into acceptance when a release raises the number. A host that needs a bound
  writes it into the program, as a declared `limit` or a rule, where the
  program keeps it.
- **What is not there yet.** An unknown CLI option exits 2 today, and a minor
  may give that option a meaning; minors also add exports, schemas, codes and
  optional fields. Find out what an installed package can do from its
  version (`caveat-lang --version`), not by provoking an error, and ignore
  fields you do not know rather than refusing output that has them.
- **Members the declarations do not name.** The TypeScript declarations in
  `kit/lib/*.d.mts` are the library's shape. A property or method a returned
  object happens to have, and the declarations do not name, may change or go.
- **Guide text.** What `caveat-lang guide` prints, its first page and the
  documents its topics show, is text for people and agents and changes with
  the documents. Its topic names stay, and a minor may add topics.
- **Lookup text.** What `caveat-lang lookup` prints is read from the package's
  reference and check documents, so its prose changes with them. Its category
  names stay, and a minor may add categories or entries.
- **Starting material.** What `caveat-lang init` writes, and the files under
  the package's `templates/` and `examples/`, are material to copy.
  A release may change them; a project keeps the copy it made.
- **Hosted services.** The hosted MCP server runs a published package under its
  own settings, such as the scenario steps `caveat_test` may run per call and
  which version it runs ([hosted MCP README](../hosted-mcp/README.md)). Those
  are the service's settings, not the package's promise, and they can change
  between releases.

## Versioning policy

- **Patch (1.x or 2.x):** a fix that makes behavior match a documented promise.
- **Minor (1.x or 2.x):** additions only. New syntax, schemas, operations, optional
  fields, CLI flags or exports. A program, input, save or archive that worked
  before works the same way, with the same output bytes, unless a fix
  restores a documented promise.
- **Major:** removing or renaming anything stable, changing what an accepted
  program computes, decides or refuses, changing a code, or making a valid
  save of an earlier release unrestorable. 2.0 is the first; the next is 3.0.
- **Deprecation:** announced in the release notes at least one minor release
  before the major that removes or changes it.
- **2.0.0** changes the four defaults that
  [Upgrading to Caveat 2.0](UPGRADING_TO_2.0.md) lists, which 1.10.0's notes
  announced, and nothing else this page promises: a session opened fresh
  reads its program under Caveat 2's defaults ([Defaults 0.1](../spec/caveat-defaults-0.1.md)),
  and a session restored from a 1.x save goes on under Caveat 1's. Its
  release candidates, from 2.0.0-rc.1, carry those changes before it.
- **1.x after 2.0.0:** the only 1.x releases are 1.10.x patches with
  security fixes, until June 30, 2027 ([security policy](../SECURITY.md)).
- The npm version and schema versions move independently.
- The Python package's version is the npm package's version: a check holds
  every version field in `python/` to `kit/package.json`. A release
  candidate's is spelled as PyPI and Cargo spell it: npm's 2.0.0-rc.1 is
  2.0.0rc1 in `pyproject.toml` and `caveat_lang.__version__`, and
  2.0.0-rc.1 in `Cargo.toml`.

## Saves, archives and source

**Module-binding correction (from 1.5.0).** Fresh loads now honor module-local
`hold` and `release` references instead of accidentally capturing a root
name. This is a correction to the scope promise and can change previously
accepted programs' results, or refuse a program that loaded only because it
captured the wrong declaration. Historical saves remain restorable under
their selected interpretation. There is a narrow qualification to automatic
restore: an unmarked save that releases before 1.2.0 and from 1.2.0 to
1.4.1 could both have written, since both could load its source and wrote
its format, and that they read differently, needs an explicit
`moduleBindings` choice. A positional replay save never does where a release
from 1.2.0 to 1.4.1 could load its source, since no earlier release wrote
that format, nor a state save without `source_sha256` where a release before
1.1.0 could, since only release candidates before rc.17 wrote one. Published
1.0 and 1.4 produced byte-identical
initial saves with different continuations, so automatic preservation of
both is impossible. New affected saves record the choice. Unaffected save
bytes remain unchanged. Older runtimes refuse the new marker; removing it is
not a safe downgrade. See
[the save contract](../spec/caveat-save-0.1.md#module-binding-interpretation)
and [the evidence and limits](reviews/2026-11-14-module-binding-correction.md).

**Route-reading correction (from 1.5.1).** [Routed Work 0.1](../spec/caveat-routed-work-0.1.md#compatibility)
ends a guard's route at a `true`, and 1.5.0 read a route past one (finding
D116). Fresh sessions now count work as the text says. This is a correction
to a documented promise. In a program that declares `work skips other routes;`
and has a `true` before a term that 1.5.0 read into a route, it can refuse with
`limit/work_limit` an event 1.5.0 accepted, or one 1.5.0 refused with another
code for something later in the event, and can reach the limit earlier in an
event 1.5.0 refused with `work_limit`. No other program changes. Saves 1.5.0
wrote restore with 1.5.0's count, with no choice to make, and a session
restored from one writes the bytes 1.5.0 would. The saves of a fresh session of
an affected program, and of a session restored from one of them, carry
`"routes":"end-at-true"`; near the 4,096-byte bound, the marker can make a
compact save a state save where 1.5.0 wrote a replay save. 1.5.0 refuses the
marker; removing it is not a safe downgrade. See [the save contract](../spec/caveat-save-0.1.md#route-reading)
and [the correction record](reviews/2026-11-28-route-reading-correction.md).

**Take-back display correction (from 1.5.0).** [Take-back 0.1](../spec/caveat-take-back-0.1.md)
leaves a taken-back `qualifies` relation in the graph, marked by its record,
and later reads no longer take the caveat through it. Before 1.5.0, `explain`
and `dependents` read the relations alone, so after a take-back they still
showed the caveat as carried by the evidence (finding D029). From 1.5.0, in
`caveat-explain/0.1` an evidence item's `caveats` lists only caveats it
carries through a live relation, and a taken-back one appears in the item's
new `taken_back` list instead. In `caveat-dependents/0.1` a caveat now reaches
only evidence that carries it live, the report gains a `taken_back` list, and
a decision that keeps a caveat through its lineage, rather than through its
grounds, has `basis` `"kept"` where it had `"retained"`. This is a correction
to a documented promise. Only reports of sessions that took back a
qualification change; decisions, values, refusals and saves do not.

- A save binds the exact source it was made under. Restore refuses a save made
  under any other source text, including one that differs only in a comment
  ("it belongs to a different program"). This stays as it is in 1.x and 2.x.
- With that same source and any later 1.x or 2.x runtime, a save written by
  an earlier 1.x or 2.x runtime restores, and later events give the outcomes
  the earlier runtime would have given, with the explicit historical
  interpretation required for the ambiguous module-binding case above. A save
  a 1.x runtime wrote goes on under Caveat 1's defaults in 2.x, as
  [Defaults 0.1](../spec/caveat-defaults-0.1.md) says, and so does a save of
  a 2.x session opened under them. A save that names Caveat 2's defaults
  restores in 2.x, and in no 1.x release; removing that marker is not a safe
  downgrade. Saves 2.0.0's release candidates wrote restore in 2.x as 2.0.0's
  do.
- A compact save (`save({ compact: true })`, from 1.1.0) is a replay save
  while the session's accepted events fit in 4,096 bytes and that is smaller,
  and otherwise the same state save `save()` writes. Later 1.x and 2.x
  runtimes restore it like any save. A runtime before 1.1.0 does not, so a host that
  may move saves back to one keeps using `save()`, subject to the
  marker restrictions above.
- A save is not a promise across edited source. A host that changes its
  program starts new sessions, or migrates its own data outside Caveat.
- Archives drained from a 1.x or 2.x session stay readable by `explain` and
  `dependents` in later 1.x and 2.x runtimes.
- Saves record a SHA-256 of their source, and `explain` shows it beside past
  decisions, so a reader can tell which source a historical decision was made
  under. A save made before that field exists shows the source as "not
  recorded". (Owner decision D6, 2026-10-10; implemented by PR A3.)
- Restore checks that a save is possible for its source. It does not
  authenticate a save, an archive or their history, and a matching digest is
  not proof that a save is genuine.

## Limits

Stable does not mean unbounded. These are limits, not defects, and a 1.x or
2.x release may change their numbers only upward:

- **Held records.** A windowed program refuses an event that would hold more
  than 65,536 windowed records ([Withdrawal Collection 0.1](../spec/caveat-withdrawal-collection-0.1.md)).
  Other histories refuse past their declared `limit`.
- **Saves grow.** Windows and collection do not bound a save. A reachable
  reason chain is required and kept (rc.16: 1.24 MB after 3,000 cycles of a
  required chain).
- **Event time.** No constant or bounded event time. A synchronous release of
  3,000 mutual withdrawal cycles took 55–60 ms in rc.16, which is more than
  one 60 Hz frame. Hosts set and test their own budgets.
- **Archives grow.** Draining moves history to the host; the host stores it.
- **Authentication.** Caveat records the evidence supplied to it. It does not
  authenticate evidence, saves or archives.
- **Crash recovery.** None beyond what a host or starter implements and tests.

## Supported environments

- Node 20 or later (`engines` in `kit/package.json`). CI runs Node 22 on Linux,
  and the MCP worker also on Windows.
- Browsers through the WebAssembly build: CI runs the kit in current Chromium.
  The games' QA also runs WebKit, which does not test the kit. Firefox is
  expected to work but is not run in CI.
- CPython 3.9 or later for the Python package (`requires-python` in
  `python/pyproject.toml`), through the wheels the Python API row names. CI
  installs each wheel and runs its session tests, on Python 3.9 and 3.13 for
  the Linux wheels, and runs the differential test on the Linux x86_64 wheel.

## How each promise is checked

Each row names the steps of the runtime workflow
(`.github/workflows/runtime.yml`) that run its checks on every pull request
and on the release candidate; `kit/test/compatibility.test.mjs` checks that
each named step exists. The Python API's own tests run in the python
workflow, and the runtime step its row names holds the row to the package.
On a push that only adds lines to the ledger's events, some of these steps
carry round 1's result, from a tree that differs only by those lines,
instead of running again ([round-1 carry](../scripts/ci-reuse/README.md)); a
release pull request and the run on main always run them.

| Promise | Check | CI steps |
| --- | --- | --- |
| Language and dispatch outcomes | `cargo test` in `runtime/`; the departure gate's no-window sweep against published rc.15 (`experiments/departure-gate/run.mjs`) | "Test the reactive-only runtime"; "Departure save bound, exact rc.15 compatibility, and restore continuation" |
| Rejection codes | the dispatch outcome tests in `runtime/tests/dispatch_outcomes.rs`; `kit/test/compatibility.test.mjs`, which holds the list above to Dispatch 0.1's catalog and the kit's `KnownRejectionCode` | "Test the reactive-only runtime"; "Developer kit session library and scenario runner" |
| CLI, library, `serve`, MCP | `npm run test:kit`, and `npm run test:kit-package` against the packed tarball; the MCP worker on Linux and Windows | "Developer kit session library and scenario runner"; "Pack the developer kit and use it from a fresh install"; "Exercise isolated authoring workers and lifecycle failures" |
| Schemas | `kit/test/compatibility.test.mjs`: each schema named above is written by the kit or the runtime | "Developer kit session library and scenario runner" |
| View 0.2 and its delta | the delta gate over every tracked program | "View 0.2 delta gate over the whole corpus" |
| Saves across versions | the published rc.15 C3 save restore (`experiments/departure-gate/cross-restore.mjs`); a fixture per release from rc.17 (`kit/test/fixtures/saves/`, written by `scripts/save-fixture.mjs` from the published package): this runtime restores each save, and the events after it give the outcomes, View 0.1 and View 0.2 that release gave, except that rc.18 lists binding-explanation evidence in first-observed order, which is held instead to the same events played live, and that 1.1 adds the caveats Caveat Sources 0.1 (D015) brings to `ordered.cav` and `readiness.cav`, whose views may differ only by those added caveats and are held to the same events played live; with each fixture's drained archive, `dependents` gives the reports the same events played live give (`kit/test/save-fixtures.test.mjs`) | "Departure save bound, exact rc.15 compatibility, and restore continuation"; "Developer kit session library and scenario runner" |
| Replay saves | `runtime/tests/replay_save.rs`, and the kit's compact-save tests in `kit/test/session.test.mjs`: a compact save restores the session that wrote it, with the same snapshot, state save and later outcomes, and each malformed or unreplayable save is refused | "Test the reactive-only runtime"; "Developer kit session library and scenario runner" |
| Browsers | the kit's session library and runner in Chromium | "Developer kit session library and runner in Chromium" |
| Python API | the python workflow (`.github/workflows/python.yml`), on every pull request that changes `python/`, `runtime/`, `kit/` or the pinned toolchain and on every push to `main` or a release branch: each wheel installs and passes `python/tests/test_session.py`, `python/tests/test_explain.py` and `python/tests/test_host.py`, and the Linux x86_64 wheel passes `python/tests/test_differential.py` and the cross-process Node/Python store and lock tests in `python/tests/test_host.py` against the kit. `scripts/pypi-publish.test.mjs` holds this row to `__all__`, to `requires-python` and to the wheels the python workflow builds and `publish-pypi.yml` uploads, and `python/` to the npm version | "Python package version rule, compatibility row and PyPI publish checks" |

A promise without a check is not yet a promise. Each release from rc.17 on
adds its save fixture once it is published.
