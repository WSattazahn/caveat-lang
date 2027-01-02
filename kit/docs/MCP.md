# MCP authoring tools

<!-- caveat-package:identity -->
Package: **`caveat-lang@2.2.0`**.
<!-- /caveat-package:identity -->

This package lets a local MCP host record decisions from supplied facts or
work with a Caveat program. No MCP desktop host is installed by the release
or development process.
The command was introduced in rc.7; historical rc.6 does not include it.
The bridge speaks MCP **2026-07-28** and, through that revision's deprecation
window, the **2025-11-25** profile. A 2026-07-28 client may call
`server/discover` first, then send `tools/list` and `tools/call` with
`io.modelcontextprotocol/protocolVersion` and
`io.modelcontextprotocol/clientCapabilities` in each request's `_meta`; no
`initialize` is needed. Each of those results carries `resultType: "complete"`
and `io.modelcontextprotocol/serverInfo`, and an unsupported version returns
`UnsupportedProtocolVersionError` (-32022) listing both supported versions. A
2025-11-25 client initializes, sends `notifications/initialized`, then lists
and calls tools exactly as in earlier releases (rc.12 added 2026-07-28).

The three Ripple tools require 2.2.0 or later. In a checkout, run `npm run build` and use
`["/absolute/checkout/kit/bin/caveat.mjs", "mcp"]` for `args` in the configuration
below. The 2.1.0 installation has the seven original tools.

Configure your host to run Node with the absolute path to your installed CLI:

```json
{
  "mcpServers": {
    "caveat-language": {
      "command": "node",
      "args": ["/absolute/project/node_modules/caveat-lang/bin/caveat.mjs", "mcp"]
    }
  }
}
```

For goose, add the same command as a stdio extension in
`~/.config/goose/config.yaml` (or through `goose configure`, "Add Extension",
"Command-line Extension"):

```yaml
extensions:
  caveat:
    name: caveat
    type: stdio
    cmd: node
    args: ["/absolute/project/node_modules/caveat-lang/bin/caveat.mjs", "mcp"]
    enabled: true
    timeout: 300
```

Replace that path with the actual installation (Windows JSON paths can use
forward slashes). This is a host configuration example, not an automatic
installation. `node` must resolve to Node 20 or newer. Either protocol works
from the same configuration.
The process writes protocol messages on stdout and no startup banner.

## Available tools

| Tool | Inputs | Result |
| --- | --- | --- |
| caveat_record | entries and/or ledger | Record new entries or replay a ledger, returning the ledger to keep |
| caveat_what_if | ledger, fact | Preview which decisions would reopen, leaving the ledger unchanged |
| caveat_reconsider | ledger, fact, reason | Append a withdrawal to the returned ledger and report which decisions reopen |
| caveat_validate | source | Whether the program loads and what it declares |
| caveat_check | source, optional strict, optional caveat2 | Existing diagnostics and suppressed warnings (`caveat2` from 1.10.0) |
| caveat_test | source, scenarios, optional defaults | Existing scenario results and invariant checks, with the program's check warnings under `check` (rc.15; `defaults` from 1.10.0) |
| caveat_explain | source, optional events, optional brief, optional currentOnly, optional undoList, optional defaults | Decisions, exact grounds, caveats and history (`brief` / `currentOnly` from 1.9.0; `undoList` and `defaults` from 1.10.0) |
| caveat_dependents | source, subject, optional events, optional defaults | What depends on the named evidence, stream or caveat (`defaults` from 1.10.0) |
| caveat_dispatch | source, optional save, optional moduleBindings, optional events, optional brief, optional currentOnly, optional undoList, optional defaults | One step of a running ledger: the explanation after the events, and the save to pass back (from 1.5.0; `brief` / `currentOnly` from 1.9.0; `undoList` and `defaults` from 1.10.0) |
| caveat_find | source, records, query, optional defaults | Past decisions in the records whose names, evidence, sources, claims or caveats hold every word, with their standing (from 1.5.0, [Find 0.1](https://github.com/WSattazahn/caveat-lang/blob/main/spec/caveat-find-0.1.md); `defaults` from 1.10.0) |

## Record a decision without writing a program

Check the server's `tools/list` for `caveat_record` first. Hosted servers
can run a different version. The tools accept only the data you pass in. Keep the returned `report.ledger`
and send it back unchanged as `ledger` to continue. The server remembers
nothing between calls.

For example, send this tool name and arguments in a `tools/call` request.
For 2026-07-28 also send the required `_meta` as above.

```json
{
  "name": "caveat_record",
  "arguments": {
    "entries": [
      { "kind": "fact", "id": "room", "text": "The hall is available." },
      { "kind": "decision", "id": "book", "text": "Book the hall.", "because": ["room"] },
      { "kind": "decision", "id": "invite", "text": "Send hall directions.", "because": ["book"] },
      { "kind": "fact", "id": "speaker", "text": "The speaker confirmed." },
      { "kind": "decision", "id": "agenda", "text": "Keep the talk.", "because": ["speaker"] }
    ]
  }
}
```

With `ledger` set to the returned array, use these arguments in order.

1. Call `caveat_what_if` with `{ ledger, fact: "room" }`. The preview
   reopens `book` and `invite` and leaves `agenda` standing. Its ledger
   still contains the original five entries.
2. If the hall really is unavailable, call `caveat_reconsider` with
   `{ ledger, fact: "room", reason: "Double booking." }`. The returned
   ledger now ends with
   `{"kind":"withdraw","fact":"room","reason":"Double booking."}`.
   Keep this six-entry ledger for the next call.
3. A teammate can pass just `{"ledger":[...]}` to `caveat_record` to
   reproduce the corrected status. `affected` is empty on replay. It
   counts only decisions newly reopened by this call.

For a shorter response, add `"brief":true` to any of the three requests.
It omits `decisions`, keeping the complete ledger and all three ID lists.

Previews and corrections include the requested `fact` ID.
The `caveat-ripple/0.1` report lists decision IDs in `standing`,
`reopened` and `affected`. Each item in `decisions` shows the direct
references in `because`, the underlying fact IDs in `grounds` and a
`status`. Here `invite` depends on `book` and ultimately rests on
`room`. Reopening a decision never cancels a booking or recalls an
invitation. The host decides what to do.

Use unique IDs matching `^[a-z][a-z0-9_]{0,47}$`. Each decision names
1 to 16 distinct earlier facts or decisions in `because`. A new decision
cannot cite a withdrawn fact or a reopened decision. Supply nonblank
text and reasons of at most 1,024 UTF-16 code units. Start with at least one
fact in `entries` and use `caveat_reconsider` for withdrawals.
The ledger can hold up to 96 entries including additions and withdrawals.
A preview also needs room for the hypothetical withdrawal.
These tools accept no `source`, paths, permission flags or session saves.

## The same workflow from the command line

Use `caveat-lang ripple record request.json --json` with the arguments
object above. Use `ripple what-if` and `ripple reconsider` with their
respective arguments. `ripple replay` reads a previous CLI report or the
ledger array, recomputes statuses and ignores any supplied conclusion.
Replaying a preview shows the unchanged record. All four commands also
read stdin. `caveat-lang ripple --help` shows the request shapes.

For repeated calls, start `caveat-lang ripple stream` once and send one
JSON object per line. Use `{"operation":"caveat_record","arguments":{...}}`
and the same three tool names. Each reply occupies one line. The process
reuses its runtime but opens a fresh session for each request. It keeps
no ledgers. An invalid line receives an error and the next line can run.
This is local JSON over pipes, separate from the isolated MCP server.

### Compact CLI handoffs

In a built development checkout, save this object as `task.json` and run
`node kit/bin/caveat.mjs ripple handoff task.json --json`. This is an
unreleased local CLI command. The 2.2.0 MCP tools still use ledger entries.

```json
{
  "facts": {"W": "Windows passed", "L": "Linux passed", "N": "Notes approved"},
  "because": {"Ship": ["Win.zip", "Linux.zip", "N"], "Win.zip": ["W"], "Linux.zip": ["L"], "Trailer": ["N"]},
  "withdrawals": [{"fact": "W", "reason": "The check ran on yesterday's build"}],
  "preview": "N"
}
```

The first correction reopens `Win.zip` and `Ship`. The preview shows that
withdrawing `N` would additionally reopen `Trailer`. Both `Trailer` and
`Linux.zip` still stand. Each `changes[i].affected` lists just the new
impact of that withdrawal. A correction can affect zero decisions.

Pass only the resulting `handoff` object to the next session. It contains
the original descriptions, direct dependencies and ordered withdrawals.
Append a confirmed correction to its `withdrawals` and run the command
again. To check the current status, `ripple replay` accepts the object
or the whole report. It recomputes from the record, ignoring reported
statuses and hypothetical results. It cannot authenticate the inputs.

- Use unique case-sensitive IDs, up to 128 UTF-16 code units each, without
  control characters. The maps share one namespace. `W` and `w` are distinct.
- List 1–16 distinct direct dependencies per decision. All are required.
  Decisions may appear in any order. Missing or circular references fail.
- Supply nonblank fact descriptions and withdrawal reasons of at most 1024
  UTF-16 code units each. Withdraw a fact at most once. Both `withdrawals`
  and `preview` are optional. The preview follows all confirmed corrections.
- Keep the request under 1 MiB and the combined count of facts, decisions,
  withdrawals and preview at most 96. For decisions recorded **after** a
  correction, use the ordered Ripple ledger above.

## Work with a Caveat program

Choose `caveat_validate` for a load/declaration check, `caveat_check` for static
authoring diagnostics, and `caveat_test` to assert behavior after events. A
successful load or a clean check does not establish that a scenario passes.
Use `caveat_explain` to understand the resulting decisions and their reasons;
use `caveat_dependents` to trace the impact of one named evidence item, reading
stream, reading record or caveat. Use `caveat_find` before deciding, to ask
whether past runs of the program already decided the same question, on what,
and whether that still stands: each record is one past run's events. Each call
starts fresh, so supply the event history again when moving from an
explanation to a dependency query.

`strict` defaults to `false`. With `true`, any unsuppressed diagnostic makes
`caveat_check` return `exitCode: 1`; suppressed diagnostics do not count. The
check does not send events. `caveat_test` checks the program first and stops
before scenarios if it finds an error-severity diagnostic; advisory diagnostics
are included in its report and do not stop the scenarios.

`source` is inline program text. Events are objects with `event`, optional
`payload` and optional `agent` (naming a declared sender under
[Agents 0.1](../../spec/caveat-agents-0.1.md)). `scenarios` is a
[scenario document](../../spec/caveat-scenarios-0.1.md) whose source, including
per-scenario overrides, must be `inline.cav`. The bridge has no user-file
lookup: the supplied text is its only virtual source file. Unknown argument
fields are rejected.

For example, this tool name and arguments check an event's effect. Wrap them
in your protocol's `tools/call` request; for 2026-07-28, also add the required
`_meta` fields inside the request's `params` as described above:

```json
{
  "name": "caveat_test",
  "arguments": {
    "source": "state count = 0; event increment; on increment set count = count + 1;",
    "scenarios": {
      "schema": "caveat-scenarios/0.1",
      "source": "inline.cav",
      "scenarios": [{
        "id": "increments",
        "title": "An event increments the count",
        "steps": [
          { "send": "increment" },
          { "expect": { "/values/count": 1 } }
        ]
      }]
    }
  }
}
```

For `caveat_explain`, `caveat_dependents`, `caveat_dispatch` and `caveat_find`,
each event takes `event` (naming a declared event), optional `payload`
(defaulting to `{}`), and optional `agent` (a non-empty string naming a
declared agent when the program uses [Agents 0.1](../../spec/caveat-agents-0.1.md);
an unlisted or undeclared agent is refused as `input/wrong_agent`). For
`caveat_explain` or `caveat_dependents`, `events` defaults to `[]` (the initial
state). Entries run in order. A rejected event is recorded and replay continues;
a fatal event ends replay at the last good snapshot. Inspect each reported
outcome. For `caveat_dependents`, `subject` is an evidence name such as `probe`,
a stream such as `readings`, a record ID such as `readings@1`, or a caveat name;
an unknown subject returns `exitCode: 2`.

## Keeping one ledger across calls

`caveat_dispatch` (from 1.5.0) lets an agent keep one ledger for a whole task
without replaying its history each time. The first call sends the program and
its first events and no `save`. Each result's `report.save` is the session's
save text; the next call passes it back unchanged as `save`, with the same
source, and sends only the new events. It is the smallest save the session
holds: the positional replay save while the accepted events fit in one
([Replay save 0.2](../../spec/caveat-replay-save-0.2.md), 4,096 bytes), and the
state save after that (including whenever an event names an `agent`, since
replay saves carry no agents). Both restore to the same session. An agent writes the
save back on every call, so the smaller save saves it tokens: a six-event
ledger's save is about 80 tokens instead of 1,100. The server keeps nothing between calls,
so the host or agent holds the ledger, and any number of independent ledgers
can share one server.

The report is `caveat-dispatch-step/0.1`: the `caveat-explain/0.1` report (or,
with `brief: true` from 1.9.0, `caveat-explain-brief/0.1`) of the state after
this call's events (named in `explainSchema`), plus `restored` (whether a save
was restored) and `save`. Its `events` list only this call's events. With
`brief: true`, the report drops `observed_by`, repeated `source_sha256`, nested
`outcome.schema`, accepted event outcomes, empty or `null` defaults and
`lineage` equal to `grounds`, preserves the first observing event (`event`,
`sequence`, and `agent` when present) per evidence ID on `evidence[]` whenever
known from the snapshot or this call's events, and attaches each reading's
`note` (when present) on `evidence[].note`. It omits the observer when a
declaration or an earlier call already established the observation and the
snapshot lacks its event. A later `reveal` adding a stance does not supply
the missing observer. A reinstatement records its own event and sender
(if named), so the brief report can still show them after restore.
`currentOnly: true` (requiring `brief: true`) keeps evidence whose stance
changed in this call and prunes untouched superseded revisions and
unreferenced evidence, adding `total_revisions` and `total_evidence` when
pruned. For evidence first observed in an earlier call, the full report's
`observed_by` entry sets `event`, `payload` and `sequence` to `null` because
only this call's events are listed. Grounds, caveats and withdrawals remain.
The departure archive is not part of a save (Departure 0.1), so archive history
covers only this call.

A save binds its exact source: with any other source, or text that is not a
save, the call returns `exitCode: 2` with `restored: false` and the restore
error. Restoring never repairs a save. A successful restore (`restored: true`)
means the restore checks passed, not that the recorded events or decisions
actually happened. Keep the original save text in host-controlled storage
and retain an independently protected event log when you need to audit
the history. The source digest is not a signature; restore does not
authenticate the history or grant permission to act. See the
[restore trust boundary](https://github.com/WSattazahn/caveat-lang/blob/main/docs/RESTORE_TRUST_BOUNDARY.md).

To change the program, replay the events against the new source instead.
A fatal event stops the step with `exitCode: 1` and returns the explanation
and save of the last good state. A save is limited to 2 MiB in both directions.

A save that a release wrote of a bundle whose modules use `hold` or
`release` may need its history named: where releases before 1.2.0 and
releases from 1.2.0 to 1.4.1 could both have written it and read it
differently, the call returns `exitCode: 2` with `restored: false` and an
error that asks for `moduleBindings`
([Save 0.1](../../spec/caveat-save-0.1.md#module-binding-interpretation)).
Pass it beside `save`: `scoped` reads the bundle as a fresh session does,
each module's `hold` and `release` its own, and `legacy-hold-capture` as
1.2.0 to 1.4.1 read it. The save the call returns names that reading, so
later calls omit `moduleBindings`; a choice that differs from a save's own is
refused.

Every completed operation returns `caveat-authoring/0.1` with operation,
runtime identity, exitCode, report and a digest. Program tools include
`sourceSha256` of the exact source. The three tools without source include
`inputSha256` of the UTF-8 bytes of `JSON.stringify(arguments)` in received
key order. Both the JSON
text and structuredContent carry that same object. Read exitCode: a completed
operation may report invalid source (2), failing scenarios or strict warnings
(1), or success (0). An authored event rejection is still an event outcome,
not a bridge failure. Invalid tool arguments, busy/limit conditions, runtime
loading failure and worker failure use `isError: true` and a stable error kind.
No report authorizes an external action or authenticates its evidence.

## The undo list

After a withdrawal, the question for a host is what already went out on the
withdrawn evidence. With `undoList: true` (from 1.10.0), `caveat_explain` and
`caveat_dispatch` add `report.undo_list`, the `caveat-undo/0.1` report of the
state the call explains
([Untrusted Sources 0.1](../../spec/caveat-untrusted-sources-0.1.md), section 3):
every decision revision, current or past, whose grounds hold withdrawn
evidence, with its status (`in force`, `reopened` or `superseded`),
`irreversible: true` where it cannot be called back, and the withdrawal
records. A withdrawal whose evidence was since reinstated carries
`reinstated`. For `caveat_dispatch` the list covers the whole restored ledger,
not only this call's events.

`brief` and `currentOnly` do not prune the list. A `currentOnly` explanation
drops superseded revisions, and a superseded revision that acted on withdrawn
evidence is what the list is for, so ask for both to keep the report short
without losing it. The list reads the record: it reopens nothing, undoes
nothing and does not judge whether a withdrawal was right. A source that does
not load (`exitCode: 2`) has no list.

When the host has called a listed action back, the program records it as that
revision's outcome (`resolve revision(SERIES, K) = VALUE because EVIDENCE`,
[Outcomes 0.1](../../spec/caveat-outcomes-0.1.md)), and the entry then carries
`outcome`.

## Caveat 2's defaults

Caveat 2.0 changes what a program means in three places where the program
does not say ([Upgrading to Caveat 2.0](../../docs/UPGRADING_TO_2.0.md)).
Two arguments, both from 1.10.0, are for that change: one finds the places,
and one keeps a record on the reading it was accepted under. Neither changes
anything for a call that does not send it.

`caveat2: true` on `caveat_check` adds the three warnings that say where a
program is one the two releases read differently: C014
`caveat-2-routed-work`, C015 `caveat-2-irreversible-lineage` and C016
`caveat-2-min-max`
([Check 0.1](../../spec/caveat-check-0.1.md#c014-caveat-2-routed-work-c015-caveat-2-irreversible-lineage-and-c016-caveat-2-min-max)).
A program that gets none of them reads the same under both. With
`strict: true` they count like any other warning.

`defaults` names the defaults a session reads its program under: `1` for
Caveat 1's, as every 1.x release reads it, and `2` for Caveat 2's
([Defaults 0.1](../../spec/caveat-defaults-0.1.md#asking-for-the-defaults),
from 2.0.0-rc.1). `caveat_test`, `caveat_explain`, `caveat_dependents` and
`caveat_find` take it, for every session the call opens, and so does a
`caveat_dispatch` call that passes no `save`. Without it a session has the
defaults of the release that serves the call. In a 1.x release `defaults: 1`
asks for what is already so. From 2.0.0-rc.1 on it reads a list of events as the
1.x release that accepted them read the program, so pass it wherever the
events are the record of a 1.x session. The hosted server follows the latest
release, which makes the argument the way to keep such a record on its
reading there.

A server opens no session under later defaults than its own: `defaults: 2`
in a 1.x release is refused with `isError: true` and the error kind
`runtime`, before the source is read. A `caveat_dispatch` call that passes
`save` takes no `defaults` and is refused as invalid arguments if it sends
one. The session it restores keeps the defaults it was opened under: its
save names them wherever they change what the program means, and a release
that does not read a program under them refuses the save instead of reading
it another way. So a ledger that was started with `defaults: 1` stays on
that reading through each save it is passed back.

## Limits and lifecycle

Each call starts a fresh subprocess and runtime and retains no session handle,
under either protocol. `tools/list` returns the same ten tools in a fixed
order; 2026-07-28 results mark it cacheable for an hour (`ttlMs: 3600000`,
`cacheScope: "public"`), since the list changes only with the installed package.
Only one call runs at once; concurrent calls receive a busy error. A tool gets
10 seconds including startup. Source and serialized event/scenario data are
limited to 1 MiB each. For the three tools without source the complete
serialized arguments are limited to 1 MiB. Protocol input/output is limited
to 4 MiB. Additional limits are
1,000 events, 32 scenarios, 2,000 scenario steps, 1,000 expanded sends, nesting
64, and 4,096 request IDs per connection (reconnect afterward). Reports that
exceed the limit fail explicitly rather than being truncated.

Cancellation, connection close, timeout and output overflow terminate the
worker. A failed call cannot poison a later call's WASM instance. This is
subprocess containment, not an OS sandbox or a bound on total process memory.
The host owns authorization and the server process. A trusted runtime override
is available at startup with `--runtime DIRECTORY`, never as a tool argument.
There are no persistent-session, file-writing or network tools.

## Worker environment

The worker uses the running Node executable, an absolute first-party worker
path, an explicit runtime directory and stdio. Its authoring operations need no
application configuration from environment variables. The bridge therefore
passes `env: {}` when spawning each child, rather than copying its parent's
application environment. Unrelated application secrets, `NODE_OPTIONS` and
`NODE_PATH` are not explicitly forwarded by the bridge. The server's own
startup environment remains the host's responsibility.

An empty environment option is not a promise that the resulting process has
zero variables. Node and its platform support library may add process-support
variables; on Windows, libuv supplies standard entries such as `SystemRoot`,
`PATH`, temporary-directory and user-profile variables. The regression checks
inspect a real child for an unrelated synthetic secret and Node preload
controls, then run the real authoring worker. Ordinary calls and failure,
timeout, cancellation and recovery retain separate checks.

This reduces unnecessary environment exposure. It does not turn the subprocess
into an operating-system sandbox, authenticate the selected runtime, or mean
that a third-party scanner's capability notices have been cleared.
The [interface review](../../docs/MCP_AUTHORING_DESIGN.md) defines the
protocol choices, resource limits and required regression evidence. The
[agent quickstart](AGENT_START.md) introduces the same tools through the CLI.
