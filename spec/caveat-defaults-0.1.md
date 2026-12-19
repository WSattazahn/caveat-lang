# CAVEAT Defaults 0.1 (draft) — what a program means where it does not say

**Status:** not part of the [compatibility commitment](../docs/COMPATIBILITY.md#what-is-not-stable); it may change in any release. Draft for Caveat 2.0. No 1.x release opens a session under Caveat 2's defaults, writes the marker below or restores a save that has it, so every 1.x program, save and output is unchanged. The runtime carries the mechanism so that 2.0 changes one setting; it is tested in `runtime/tests/defaults.rs`.

The [2.0 candidates](../docs/2.0-CANDIDATES.md) are changes to what a program
means where it does not say: how an event's work is counted, what an
irreversible commit reads. Each shipped in 1.x as a line a program opts into.
2.0 makes them the default, all at once.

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

Under Caveat 2's defaults both opt-ins still load, and say what is already
so: a program with `work skips other routes;` or `irreversible strict` gives
the same outcomes under either defaults.

Under Caveat 2's defaults a program that does not declare
`work skips other routes;` is counted exactly as the same program with the
declaration is counted by a fresh session from 1.5.1 on: by its routes as
Routed Work 0.1 reads them, ending at a `true`. No session counted such a
program by its routes before, so there is no earlier reading of them to
continue. A program that does declare the statement is counted alike under
either defaults, and keeps its [route reading](caveat-save-0.1.md#route-reading)
under both.

A session's defaults decide nothing else. Its outcomes, views, explanations,
interface and snapshot do not name them.

## Which defaults a session has

- A session opened fresh has the defaults of the runtime that opens it:
  Caveat 1's in every 1.x release, Caveat 2's from 2.0.0 on.
- A restored session has the defaults its save names, and Caveat 1's when the
  save names none. No restore option chooses: the marker, or its absence,
  decides.

So a save that a 1.x release wrote goes on, under any later runtime, as that
release read its program: its later events are counted as 1.x counted them,
and its irreversible commits read what they read in 1.x. A replay save's
events are sent again under the same defaults they were first accepted
under, so one is never refused for work 1.x did not count against it or for a
caveat 1.x did not ask about.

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

A program is **affected** when either holds:

1. it does not declare `work skips other routes;`, and some top-level rule
   has a route of at least one term
   ([Routed Work 0.1](caveat-routed-work-0.1.md#routes));
2. it declares an irreversible series without `strict`.

Both are read from the program when it loads. They mark more programs than
ever differ: a program with a route differs only once an event reaches the
work limit, and one with a plain irreversible series only once a commit of it
passes a gate that rests on a caveat of consequence `material` or worse. A
program that is not affected has the same outcomes, views and saves, to the
byte, under either defaults.

Once 2.0.0 is released, a later release may show that fewer programs are
affected, and stop marking those; it never marks more. A program that was
marked and no longer is restores either way.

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

## Not in this profile

- **`min`, `max` and `if`** ([candidate 2](../docs/2.0-CANDIDATES.md)). What
  they rest on in 2.0 is not decided yet. It will be a row of the table above.
- **The kit's reused view** (candidate 4). It is what `dispatchView` returns
  to its host, not how a session reads its program, so it is the kit's
  default and no save names it.
- **Event logs.** A host that keeps events instead of saves, and sends them
  again to a fresh session, gets that session's defaults. How such a log
  says which defaults it was recorded under is to be settled before 2.0.
- **A way to open a session under Caveat 2's defaults in 1.x.** A program
  that wants one of the changes today writes its opt-in line. The runtime's
  native Rust API, which is
  [not a promise](../docs/COMPATIBILITY.md#what-is-not-stable), has the hooks
  the tests use: `from_source_under` and `restore_json_under`.
- **Moving a session from one defaults to the other.**

## Implementation

- `runtime/src/reactive.rs`: `Defaults`, with `Defaults::FRESH` the one
  setting 2.0 changes; the session keeps its defaults, whether its saves name
  them, and whether a rule routed elsewhere costs no work; a program that
  does not declare the statement compiles its routes as Routed Work 0.1 reads
  them under Caveat 2's defaults; the commit check reads the lineage of
  every irreversible series under them; the program cache keeps a program
  loaded under each apart; `load_for_restore` takes the defaults from the
  save's marker and refuses later ones than the runtime continues.
- `runtime/src/reactive_save.rs`, `runtime/src/reactive_replay_save.rs`: the
  `defaults` field of the three formats, written by `saved_defaults`.
- `runtime/src/reactive_releases.rs`: a bundle's readings load under the
  session's defaults, which choose none of them.
- `runtime/tests/defaults.rs`: each row of the table under both defaults and
  with its opt-in; what is marked and what keeps its bytes; a restored
  session keeps its defaults, through each format; a replay save is sent
  again under its own; this release's refusal, after the identity check;
  malformed markers; a marker dropped where the defaults agree; the program
  cache; bundles; the three markers together and apart; the replay bound.

## Changes

- 2026-12-19: drafted, with the mechanism, for the first two rows: routed
  work and strict irreversible commits.
