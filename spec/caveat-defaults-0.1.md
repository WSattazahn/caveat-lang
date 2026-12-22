# CAVEAT Defaults 0.1 — what a program means where it does not say

**Status:** stable from 2.0.0 under the [compatibility commitment](../docs/COMPATIBILITY.md). Caveat 2.0's: in 2.0.0, as in its release candidate 2.0.0-rc.1, a session opened fresh reads its program under Caveat 2's defaults. No 1.x release opens a session under Caveat 2's defaults, writes the marker below or restores a save that has it, so every 1.x program, save and output is unchanged. Tested in `runtime/tests/defaults.rs`.

The [2.0 candidates](../docs/2.0-CANDIDATES.md) are changes to what a program
means where it does not say: how an event's work is counted, what an
irreversible commit reads, what a `min` or a `max` rests on. Each shipped in
1.x as a line or a form a program opts into. 2.0 makes them the default, all
at once.

A default cannot simply change under a session that already exists. A save
holds what a session decided, and the session decided it reading the program
one way: an event it accepted might be refused the other way, and a commit it
refused might be accepted. So the defaults belong to the session. It gets them
when it is opened, and keeps them through every save and restore.

## The two defaults

| Where the program does not say | Caveat 1's defaults | Caveat 2's defaults |
| --- | --- | --- |
| A top-level rule the payload routes elsewhere ([Routed Work 0.1](caveat-routed-work-0.1.md)) | counts its work, unless the program declares `work skips other routes;` | costs no work |
| A commit of an irreversible series ([Strict Irreversible 0.1](caveat-strict-irreversible-0.1.md)) | reads its grounds, and its whole lineage only where the series is declared `strict` | reads its whole lineage |
| A call of `min` or `max` ([Choices 0.1](caveat-choices-0.1.md)) | rests on both arguments | rests on the argument it returns, as `lowest` and `highest` do |

Under Caveat 2's defaults each opt-in still loads, and says what is already
so: a program with `work skips other routes;` or `irreversible strict` gives
the same outcomes under either defaults, and `lowest` and `highest` rest on
what they rest on today.

Under Caveat 2's defaults a program that does not declare
`work skips other routes;` is counted exactly as the same program with the
declaration is counted by a fresh session from 1.5.1 on: by its routes as
Routed Work 0.1 reads them, ending at a `true`. No session counted such a
program by its routes before, so there is no earlier reading of them to
continue. A program that does declare the statement is counted alike under
either defaults, and keeps its [route reading](caveat-save-0.1.md#route-reading)
under both.

### `min` and `max`

Under Caveat 2's defaults `min(A, B)` rests on what `lowest(A, B)` rests on,
and `max(A, B)` on what `highest(A, B)` rests on
([Choices 0.1](caveat-choices-0.1.md#meaning)): the argument it returns,
which is B on a tie. Both arguments stay in its lineage.

Nothing else about the call changes. Its value is the same number, bit for
bit. It is still a call of the standard function, at the size every release
expands it to, so the same programs load, under the same
[limits](../docs/LIMITS.md); an evaluation counts the same nodes for it; and
the same releases could have loaded the program, so a bundle links as it did.
A program's own `fn lowest` or `fn highest` has no part in it.

As with `lowest`, there is a choice to make only where the arguments read
evidence. Inside a function body they are the function's parameters, and
what a function's arguments rest on is taken whole where the function is
called ([Choices 0.1](caveat-choices-0.1.md#calling-through-a-source-function)).
So `clamp`, which calls both, rests on all three of its arguments under
either defaults, and so does a program's own function around `min`. A fold
keeps every record it reads whatever its reducer returns, so
`fold_history(H, 0, max)` rests on every record under either defaults.

A session's defaults decide nothing else. Its outcomes, views, explanations,
interface and snapshot do not name them.

## Which defaults a session has

- A session opened fresh has the defaults of the runtime that opens it:
  Caveat 1's in every 1.x release, Caveat 2's from 2.0.0-rc.1 on. A host may
  [ask for earlier ones](#asking-for-the-defaults).
- A restored session has the defaults its save names, and Caveat 1's when the
  save names none. No restore option chooses: the marker, or its absence,
  decides.

So a save that a 1.x release wrote goes on, under any later runtime, as that
release read its program: its later events are counted as 1.x counted them,
its irreversible commits read what they read in 1.x, and its `min` and `max`
rest on both arguments. A replay save's
events are sent again under the same defaults they were first accepted
under, so one is never refused for work 1.x did not count against it or for a
caveat 1.x did not ask about.

## Asking for the defaults

A save says which defaults its session has. A record of events does not. A
host that keeps the events a session accepted, and sends them again to a
session it opens fresh, gets that session's defaults. Under a later runtime
an event the record shows accepted could then be refused, and a decision
could come to rest on other grounds than the release that accepted it gave.

So, from 1.10.0, a host may name the defaults when it opens a session fresh:
the number `1` for Caveat 1's, `2` for Caveat 2's.

- A runtime opens a session under its own defaults or under earlier ones. It
  refuses later ones before it reads the source:

  ```text
  cannot open a session under Caveat 2's defaults, which this release does not read a program under; open it with Caveat 2
  ```

  So in a 1.x release `1` asks for what is already so, and `2` is refused.
  From 2.0.0-rc.1 on, `1` opens the session a 1.x release opens, and `2` asks for
  what is already so.
- A session opened this way is the session a runtime with those defaults
  opens. It gives the same outcomes, views and saves, its saves name its
  defaults [by the same rule](#the-marker), and they restore the same way.
- Only a fresh session takes the choice. A restore takes none
  ([question 4](#questions-settled)), so a host that continues a session
  from its save needs nothing here.

A session also answers which defaults to ask for, to open a session of the
same source that reads the program as it does: the ones its saves name, and
Caveat 1's where they name none. The answer is the same before a save and
after its restore. For a program both defaults read alike it is Caveat 1's
whichever the session was opened under: either reads such a program the same
way, and every release opens a session under Caveat 1's. A host that keeps a
record of events keeps that number beside it.

| Where | How a host asks |
| --- | --- |
| The npm kit | `runtime.open(source, { defaults: 1 })`. `runtime.defaults` is the runtime's own and `session.defaults` the session's answer. `withDefaults(runtime, 1)` is the same runtime with every session it opens fresh opened under Caveat 1's, for the functions that open their own: `runScenarioFile`, `carrySave`, `createServer`, `openHost` and the task runner. |
| The command line | `--defaults <1\|2>` on `test`, `explain`, `dependents`, `review`, `find`, `undo-list`, `replay`, `serve` and `run`, for every session the command opens fresh. |
| Python | `open(source, defaults=1)`, and the same keyword on `open_host` and `open_runner`. `DEFAULTS` is the runtime's own and `session.defaults` the session's answer. |
| The MCP tools | `defaults: 1` among the arguments of `caveat_test`, `caveat_explain`, `caveat_dependents` and `caveat_find`, and of a `caveat_dispatch` call that passes no `save`, for every session the call opens fresh. |

A session continued from a save keeps its defaults wherever it is continued.
`caveat serve --state` and `caveat run` restore theirs from a state file or a
store, so `--defaults` chooses only for the session they open when there is
none yet. A tool that sends its own record again sends it under the defaults
of the session the record belongs to, not under the runtime's:
`caveat serve --state FILE --log FILE` checks its log against the state
file's session that way, and so does the task runner's `explain` with its
event log.

A carry (`carrySave`) decides every event of a save again in a fresh session
of the new source. That session has the runtime's defaults, as any fresh one
has, unless the host asks.

The MCP tools hold no session between calls, so each call asks for itself. A
`caveat_dispatch` call that passes a save restores it, and a restore takes
no choice: such a call is refused as invalid arguments when it names
defaults, whichever it names, and the session goes on under its own. A
request for later defaults than the server's own is the bridge's failure
(`isError: true`, kind `runtime`), made before the source is read, so no
report says of the program that it does not load.

## The marker

The state save and both replay-save formats may carry the optional field
`"defaults":"2"`. It comes after `routes` where that is present, otherwise
after `module_bindings` where that is present, and otherwise right after the
source digest. A present marker must be that string.

A session writes it when it reads its program under Caveat 2's defaults and
the program is [affected](#affected-programs). Every other save omits it and
keeps its bytes: the saves of a session under Caveat 1's defaults, and the
saves of a program both defaults read alike.

A marked save of a program that is not affected restores as an unmarked one
does, since both defaults read it alike, and later saves omit the marker.

The marker's 15 bytes count toward a replay save's 4,096
([Replay Save 0.1](caveat-replay-save-0.1.md)), so near that bound a session
under Caveat 2's defaults can write its state save as its compact save where
the same session under Caveat 1's would still write a replay save.

Each marker chooses its own reading. `module_bindings` says how a bundle is
linked, `routes` how a program that declares `work skips other routes;`
reads its routes, and `defaults` what the program means where it does not
say. None implies another, and restore takes each as written.

Like the other markers, this one is ordinary editable data, not proof of
origin, and every other restore check still applies.

## Affected programs

A program is **affected** when any of these holds:

1. it does not declare `work skips other routes;`, and some top-level rule
   has a route of at least one term
   ([Routed Work 0.1](caveat-routed-work-0.1.md#routes));
2. it declares an irreversible series without `strict`;
3. it calls `min` or `max` outside a function body: in a rule, a procedure,
   a binding, a define or a state's first value, a call inside another
   call's arguments included. Naming one as a fold's reducer is no call.

Each is read from the program when it loads. They mark more programs than
ever differ: a program with a route differs only once an event reaches the
work limit, one with a plain irreversible series only once a commit of it
passes a gate that rests on a caveat of consequence `material` or worse, and
one that calls `min` or `max` only where the argument that is not returned
brings evidence or a caveat that reaches the value no other way. A program
that is not affected has the same outcomes, views and saves, to the byte,
under either defaults.

Once 2.0.0 is released, a later release may show that fewer programs are
affected, and stop marking those; it never marks more. A program that was
marked and no longer is restores either way.

From 1.10.0, `caveat check --caveat-2` says where a program is affected
([Check 0.1](caveat-check-0.1.md#c014-caveat-2-routed-work-c015-caveat-2-irreversible-lineage-and-c016-caveat-2-min-max)):
C014 for the first of the three, at the first event that has a rule with a
route; C015 for the second, at each such series; C016 for the third, at each
statement that writes such a call. Each is the loader's own answer, so a
program is affected exactly when it gets one of them, and a program that
gets none needs nothing for the upgrade.
[Upgrading to Caveat 2.0](../docs/UPGRADING_TO_2.0.md) says what to do about
each.

## What differs for an affected program

From the same state, under Caveat 2's defaults instead of Caveat 1's:

- **Work.** What [Routed Work 0.1](caveat-routed-work-0.1.md#compatibility)
  says of adding the declaration, without the change of source identity: an
  event that was refused with `limit/work_limit` may be accepted; or be
  refused by what the exhausted budget used to stop short of, such as a later
  rule, a later step of a procedure or a binding after the rules, with that
  refusal's own origin and code; or be refused with `work_limit` later in the
  event.
- **Irreversible commits.** A commit of an irreversible series that was
  accepted is refused as `evaluation/caveated_irreversible` when its lineage,
  beyond its grounds, carries a caveat of consequence `material`, `high` or
  `catastrophic` that its `retaining` clause does not name, with the message
  Strict Irreversible 0.1 gives.
- **`min` and `max`.** What [Choices 0.1](caveat-choices-0.1.md#meaning) says
  of writing `lowest` for `min`, without the change of source identity. The
  evidence and the caveats of the argument that is not returned leave the
  grounds of the call's value, and of everything that rests on it, unless
  they reach it another way. So everything that depends on grounds can
  differ: `rests_on_withdrawn`, `in_basis`, `has_caveat`, the pins that keep
  a ground's record, the undo list, the caveats a decision carries and the
  grounds a view, an explanation and a save list. No value differs until a
  rule reads one of those. The lineage keeps both arguments, so a commit
  that reads its whole lineage still asks about a caveat on either.

Once one event's outcome differs, the two sessions' states may differ, and so
may the outcomes of the events after it. No refusal code is new, and none is
renamed.

## In 1.x

No 1.x release opens a session under Caveat 2's defaults, so none writes the
marker, and no program, save, view or outcome of 1.x changes.

Every 1.x release refuses a save that has the marker. Releases that carry this
mechanism say why, once the save is known to be a save of the source:

```text
cannot restore save: its session reads the program under Caveat 2's defaults, which this release does not read; restore it with Caveat 2
```

Earlier releases refuse it as a save with a field its schema lacks. Do not
strip the marker to move a save back to 1.x: the session would go on under
Caveat 1's defaults, counting and deciding otherwise than it has so far.

From 1.10.0 a 1.x release takes a [request for defaults](#asking-for-the-defaults).
Asked for Caveat 1's it opens the session it opens anyway, and asked for
Caveat 2's it refuses, so a host can write the request today and keep it
through the upgrade.

From 1.10.0 `caveat check --caveat-2` reads a program as Caveat 2's defaults
do, to report [where it is affected](#affected-programs). It loads the
program that way, takes what the load found and drops it: no event is sent,
nothing is saved and no host gets a session, so the paragraphs above hold.

## Questions settled

1. **The session has the defaults, not the source.** A line in the source
   that chose them would change the source's identity, and a save restores
   only onto the exact source it was made under
   ([Compatibility](../docs/COMPATIBILITY.md#saves-archives-and-source)), so
   every 1.x save would stop restoring unless its program stayed as it was,
   on the old defaults, for good.
2. **A 1.x save is continued, not converted.** Converting a save to Caveat
   2's defaults would have to decide again, another way, events the session
   has already decided, or leave a record that neither defaults would have
   produced. Continuing it under the defaults it was made under keeps every
   outcome it holds true to how it was reached.
3. **Marked only where it matters.** Most programs read the same under
   either defaults. Their saves keep their bytes, and stay restorable by 1.x.
4. **No restore option.** A host cannot know better than the save which
   defaults its session had, and a wrong choice would not fail: it would go
   on deciding differently.
5. **Affected is decided when the program loads, and errs toward marking.**
   Whether an event will ever reach the work limit, or a gate ever rest on a
   material caveat, depends on events to come. A marker that was missing
   where it mattered could not be added later.
6. **1.x refuses the marker.** A 1.x release that read it would have to
   promise Caveat 2's behavior before 2.0 fixes it.
7. **`min` and `max` change, and `if` does not** (owner decision,
   2026-12-20). A `min` or a `max` picks one of its arguments, and what it
   only compared is no reason for the value it returns. An `if` is how a
   program writes a condition, and the condition is often the reason: when
   the evidence behind it is withdrawn, what was decided on it should still
   be flagged. 105 of the repository's 233 programs use `if`, so changing it
   would have changed far more than the finding behind
   [candidate 2](../docs/2.0-CANDIDATES.md) asked for. A program that wants
   a condition as lineage only writes `choose`.
8. **A host may ask for earlier defaults when it opens a session, and never
   when it restores one** (owner decision, 2026-12-20, for the first half).
   A record of events carries no marker, so only its host knows which
   release accepted it. A save carries its own answer
   ([question 4](#questions-settled)).
9. **A session answers with what its saves name.** Its answer is then the
   same before a save and after its restore, and a release that restores the
   save also opens a session under the defaults the answer names. A session
   of a program both defaults read alike, opened under Caveat 2's, answers
   Caveat 1's: a 1.x release restores its saves, and reads the program the
   same way.

## Not in this profile

- **`if`** ([candidate 2](../docs/2.0-CANDIDATES.md) named it beside `min`
  and `max`). An `if` is as it is today under either defaults: what its
  condition reads is grounds ([question 7](#questions-settled)).
- **The kit's reused view** (candidate 4). It is what `dispatchView` returns
  to its host, not how a session reads its program, so it is the kit's
  default and no save names it.
- **A record of events that names its defaults.** The event log formats
  (`events.jsonl`, the starter store's log) are unchanged and name none. The
  host [asks](#asking-for-the-defaults) when it sends one again.
- **A way to open a session under Caveat 2's defaults in 1.x.** A request
  for them is refused. A program that wants one of the changes today writes
  its opt-in line. The runtime's native Rust API, which is
  [not a promise](../docs/COMPATIBILITY.md#what-is-not-stable), has the hooks
  the tests use: `from_source_under` and `restore_json_under`.
- **Moving a session from one defaults to the other.**

## Implementation

- `runtime/src/reactive.rs`: `Defaults`, with `Defaults::FRESH`, Caveat 2's
  from 2.0.0-rc.1, the one setting 2.0 changed; the session keeps its defaults, whether its saves name
  them, and whether a rule routed elsewhere costs no work; a program that
  does not declare the statement compiles its routes as Routed Work 0.1 reads
  them under Caveat 2's defaults; the commit check reads the lineage of
  every irreversible series under them; the program cache keeps a program
  loaded under each apart; `load_for_restore` takes the defaults from the
  save's marker and refuses later ones than the runtime continues.
  `OpenOptions` and `from_source_cached_with_options` open a session under
  the defaults a host asks for, and refuse later ones than the runtime's.
- `runtime/src/reactive_save.rs`: `named_defaults`, a session's answer.
- `runtime/src/reactive.rs`: `Affected`, which of the three the load found.
  `runtime/src/reactive_check.rs`: `read_otherwise_by_caveat_2` loads the
  program under Caveat 2's defaults and reports each of them where the
  program writes it (C014, C015 and C016 of
  [Check 0.1](caveat-check-0.1.md)): the routes from the loaded rules, the
  series from their declarations, and the calls by expanding each statement
  as the loader does (`expand_directive`). `kit/bin/caveat.mjs`:
  `check --caveat-2`; `kit/lib/session.mjs`: `check`'s `caveat2`;
  `python/caveat_lang/`: `check`'s `caveat_2`. Tests:
  `runtime/tests/check.rs`, which also holds the three and a session's
  answer to each other for every program of the repository;
  `kit/test/check.test.mjs`; `python/tests/test_session.py`.
- `runtime/src/web.rs`: `open_options`, `fresh_defaults` and `defaults`, what
  the kit and the Python package reach.
- `kit/lib/session.mjs`: `open`'s options, `runtime.defaults`,
  `session.defaults` and `withDefaults`. `kit/lib/serve.mjs` and
  `kit/lib/starter.mjs`: the `defaults` of a server and of a host.
  `kit/lib/run.mjs`: the runner's `explain` sends its log again under its
  session's defaults. `kit/bin/caveat.mjs`: `--defaults`, and the log check
  of `caveat serve --state --log` under the restored session's defaults.
- `python/src/lib.rs`, `python/caveat_lang/`: `open`'s `defaults`,
  `DEFAULTS`, `Session.defaults`, `Host.defaults`, the keyword on
  `open_host` and `open_runner`, `--defaults` on `python -m caveat_lang run`,
  and the runner's `explain` under its session's defaults.
- `kit/lib/authoring.mjs`: the MCP tools' `defaults` (`asked`, which hands
  each operation the runtime as `withDefaults` gives it) and `caveat_check`'s
  `caveat2`; `kit/lib/mcp.mjs`: both in the tools' schemas. Tests:
  `kit/test/defaults.test.mjs`, which also writes down how every session a
  tool opens was asked for; `kit/test/authoring.test.mjs`;
  `kit/test/mcp.test.mjs`.
- `runtime/src/reactive_expr.rs`: under Caveat 2's defaults the loader marks
  the standard `min` and `max` (`read_min_and_max_as_choices`), and the
  expansion marks each call of one outside a function body
  (`Node::ChosenCall`). A marked call is the call in everything but its
  grounds: it is built, sized, checked and charged as the call, and says of
  the releases that read it what the call says. An evaluation keeps, as
  grounds, only what the argument it returns read.
- `runtime/src/reactive_save.rs`, `runtime/src/reactive_replay_save.rs`: the
  `defaults` field of the three formats, written by `saved_defaults`.
- `runtime/src/reactive_releases.rs`: a bundle's readings load under the
  session's defaults, which choose none of them.
- `runtime/tests/defaults.rs`: each row of the table under both defaults and
  with its opt-in; what is marked and what keeps its bytes; a restored
  session keeps its defaults, through each format; a replay save is sent
  again under its own; a 1.x release's refusal, after the identity check;
  malformed markers; a marker dropped where the defaults agree; the program
  cache; bundles; the three markers together and apart; the replay bound;
  `min` and `max` in a rule, a procedure, a binding, a define, a state, a
  nested call, a function body, a fold and a module, through a withdrawal
  and a restore; a request for defaults in this release and in a 1.x
  release; a resolve value that calls `min` (D139); a session's answer, before a save and after its
  restore; a record of events sent again as the release that accepted it
  read the program.
- `kit/test/defaults.test.mjs`: the request through the kit, its functions
  that open their own sessions and each command that takes `--defaults`;
  `kit/test/run.test.mjs`: the runner's `explain`. `python/tests/`: the same
  through the Python package.
- The tests of what Caveat 1's defaults give (`runtime/tests/routed_work.rs`,
  `routed_skips_counted_at_once.rs`, `strict_irreversible.rs` and others) ask
  for those defaults, so they say the same in every release.
- The departure gate (`experiments/departure-gate/sweep.mjs`) opens every
  program of the current checkout under Caveat 1's defaults
  (`runtime/examples/save_sweep_caveat_1.rs`, `outcome_sweep_caveat_1.rs`),
  so what it compares with rc.15 stays a session that reads as rc.15 did.
- `runtime/src/reactive_expr.rs` and `runtime/src/reactive_releases.rs`
  (unit tests): a marked call has the call's size, depth, type, reads and
  release bounds, expands to the expansion limit at the same size, counts the
  same nodes and comes to the same value; a bundle that only releases before
  1.2.0 could load links the same way under either defaults.
- `runtime/examples/defaults_sweep.rs`, the defaults sweep: every tracked
  program, driven with seeded events in a session under each defaults. A
  program that is not affected must give the same outcomes and saves to the
  byte. An affected one may differ only as
  [this profile lists](#what-differs-for-an-affected-program), its saves
  restore to the sessions that wrote them, and a runtime whose newest
  defaults are Caveat 1's refuses the marked ones. A program that calls `min`
  or `max` outside a function body is also run, under Caveat 2's defaults,
  as its text with `lowest` and `highest` written for those calls, and must
  give the same outcomes but for the source's identity. The compatibility
  job of `.github/workflows/runtime.yml` runs it on every pull request, 4
  runs of 120 events for each program.
- `the_projects_own_ledger_replays_alike_under_both_defaults`
  (`runtime/tests/defaults.rs`): the project's [ledger](../ledger/README.md),
  an affected program, replays its whole record to the same views, the same
  snapshot and, but for the marker, the same saves. The optimized-builds job
  runs it on every push, so each new event is replayed under both.

## Changes

- 2026-12-19: drafted, with the mechanism, for the first two rows: routed
  work and strict irreversible commits.
- 2026-12-20: the third row, `min` and `max`. `if` stays as it is, by the
  owner's decision. The defaults sweep and the ledger's replay under both
  defaults, in CI. The owner's decision on event logs, under "Not in this
  profile".
- 2026-12-20: asking for the defaults when a session is opened fresh, in the
  runtime, the npm kit, the command line and the Python package; a
  session's answer; `caveat serve --state --log` and the task runner's
  `explain` send their records again under their session's defaults. The
  tests of Caveat 1's readings and the departure gate ask for Caveat 1's.
- 2026-12-20: `caveat check --caveat-2` reports where a program is affected
  (C014, C015 and C016 of [Check 0.1](caveat-check-0.1.md)), from 1.10.0.
- 2026-12-20: the MCP tools that send events take `defaults`, and
  `caveat_check` takes `caveat2`, from 1.10.0. "A choice of defaults for the
  MCP tools" leaves "Not in this profile": an agent that replays a 1.x
  record through MCP had no way to keep it on its reading, and the hosted
  server follows the latest release.
- 2026-12-21: in effect from 2.0.0-rc.1, the first release candidate for
  Caveat 2.0: a session opened fresh has Caveat 2's defaults.
- 2026-12-22: stable from 2.0.0, under the compatibility commitment.
