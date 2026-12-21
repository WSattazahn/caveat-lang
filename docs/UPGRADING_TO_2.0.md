# Upgrading to Caveat 2.0

**Status:** 2.0.0-rc.1, the first release candidate for Caveat 2.0, makes
these changes, as [Defaults 0.1](../spec/caveat-defaults-0.1.md) states them.
2.0.0 is not out, and no date is set. Everything under "Before you upgrade"
works in 1.10.0 as it does in 2.0, so it can be done first. If anything
changes before 2.0.0, a release candidate's notes and this page say so.

Caveat 2.0 changes four defaults: what a program or a host gets where it does
not say otherwise. Each has been in 1.x since 1.4.0 to 1.6.0 as something to
opt into. 2.0 makes them what you get without asking, all four at once, and
changes nothing else that [1.x promises](COMPATIBILITY.md).

## In short

1. **Programs.** Run `caveat check --caveat-2 PROGRAM` on each one. A program
   that gets no warning from it means the same in 2.0, and needs nothing.
2. **Saved sessions.** They need nothing. A save that 1.x wrote goes on under
   2.0 exactly as 1.x read its program.
3. **Lists of events you send again.** If you keep the events a session
   accepted and replay them (`caveat explain`, `caveat replay`, your own
   code), add `--defaults 1` or `defaults: 1` before you upgrade. It changes
   nothing in 1.10.0, and under 2.0 it keeps those lists read the way they
   were accepted.
4. **JavaScript hosts.** If your code writes into the view that
   `dispatchView` returns, pass `{ reuse: false }`.

## What changes

| | Where you do not say otherwise | 1.x | 2.0 | What says it in 1.x |
| --- | --- | --- | --- | --- |
| 1 | An event's work limit, when the payload sends the event to one rule and past the others | Each rule passed over still counts toward the limit | A rule passed over counts nothing | `work skips other routes;` in the program (from 1.5.0) |
| 2 | A commit of a decision that cannot be taken back (`irreversible`) | Refused when its **grounds** carry a caveat of consequence `material` or worse that it does not retain | Refused when **anything it read** does: its `when` guard and a `permitted by` grant too | `irreversible strict` on the series (from 1.4.0) |
| 3 | What the result of `min(A, B)` or `max(A, B)` rests on | Both arguments | The argument it returns, the second on a tie. The other one stays in its lineage | `lowest(A, B)` and `highest(A, B)` (from 1.6.0) |
| 4 | The view `dispatchView` returns, in the JavaScript kit | A new object each time, which the host may write to | The reused view: read-only, with every part the event left alone the same object as before | `dispatchView(event, payload, { reuse: true })` (from 1.5.0) |

The specifications are [Routed Work 0.1](../spec/caveat-routed-work-0.1.md),
[Strict Irreversible 0.1](../spec/caveat-strict-irreversible-0.1.md),
[Choices 0.1](../spec/caveat-choices-0.1.md) and
[View Patch 0.1](../spec/caveat-view-patch-0.1.md). The first three are how a
session reads its program, in every language. The fourth is the JavaScript
kit's alone: the Python package has no such option and does not change.

### What does not change

- **A 1.x save restores, and keeps the 1.x reading.** A session keeps the
  reading it was opened with, through every save and restore, under any
  later release. Nothing converts it.
- **Every opt-in still loads.** A program with `work skips other routes;`,
  `irreversible strict`, `lowest` or `highest` means under 2.0 what it meant
  in 1.x.
- **No value changes.** A `min` or a `max` returns the same number. `if`,
  `clamp`, a function of your own around `min` or `max`, and a fold with
  `min` or `max` as its reducer rest on what they rested on in 1.x.
- **Refusal codes.** None is new, renamed or removed.
- **Formats.** Views, snapshots, explanations and reports keep their
  schemas. A save gains one optional field, described under
  ["Going back"](#going-back).

## Before you upgrade: find what 2.0 reads differently

```sh
npx --no-install caveat check --caveat-2 program.cav
```

From 1.10.0 this adds three warnings to what `caveat check` reports, one for
each of the first three rows above:

| Warning | It marks | Where |
| --- | --- | --- |
| C014 `caveat-2-routed-work` | Rules that start with a route, in a program that does not declare `work skips other routes;` | Once, at the first event that has such a rule, with the other such events listed beside it |
| C015 `caveat-2-irreversible-lineage` | An `irreversible` series declared without `strict` | At each such series |
| C016 `caveat-2-min-max` | A call of `min` or `max` outside a function body | At each statement that writes one |

Each warning says what 2.0 does there, when an outcome can differ, and what
to write. [Check 0.1](../spec/caveat-check-0.1.md#c014-caveat-2-routed-work-c015-caveat-2-irreversible-lineage-and-c016-caveat-2-min-max)
has the rules and an example.

The warnings are the runtime's own answer: the check loads the program the
way 2.0 does, and reports what that load found. So **a program that gets none
of the three gives the same outcomes, views and saves under 2.0, byte for
byte.**

A warning is not a fault, and most programs that get one never reach the case
where it shows. Of this repository's 202 single-file programs, 77 get at
least one. The repository's programs were driven with 97,440 seeded events
under both readings: none gave a different value or a different
accept-or-refuse answer, and in eight a `min` or a `max` came to rest on
less.

From a script, the same report comes from
`runtime.check(source, { caveat2: true })` in `caveat-lang/session` and from
`caveat_lang.check(source, caveat_2=True)` in Python. `--json` prints it, and
`--strict` exits 1 while a warning is neither answered nor allowed, which
makes it a gate for a build. Through MCP, pass `caveat2: true` to
`caveat_check`. The check reads a single-file program, not a module bundle:
read a bundle's modules against the three rows by hand.

## Before you upgrade: answer each warning

For each warning there are three answers in the source, and one in the host.
Take the first that fits.

**"2.0 is right."** Say so in the source, and the program means the same in
1.x and 2.0 from then on:

- C014: declare `work skips other routes;` once.
- C015: write `irreversible strict`.
- C016: write `lowest(A, B)` for `min(A, B)` and `highest(A, B)` for
  `max(A, B)`.

**"I want what 1.x does here."**

- C016: write `if(A < B, A, B)` for `min(A, B)` and `if(A > B, A, B)` for
  `max(A, B)`, or call `min` or `max` through a function of your own
  (`fn least(a, b) = min(a, b);`). Either rests on both arguments under 1.x
  and 2.0.
- C015: a commit that should go out although what opened its gate carries a
  caveat names that caveat, `commit … retaining CAVEAT;`, and the record
  then shows the decision was made with it attached. No line in the source
  asks for the 1.x reading of the series.
- C014: there is nothing to keep. Counting less can only let through an event
  that 1.x refuses as `limit/work_limit`.

**"I have read it, and the program stays as written."** Put
`# caveat check: allow caveat-2-min-max` (or the warning's own name or code)
on the line above. New sessions then get the 2.0 reading under 2.0, knowingly.

**"Not yet."** The host can decide instead of the source: a session opened
with `defaults: 1` (see the table below) reads its program the 1.x way under
2.0 too, for as long as the host asks.

**Editing a program changes its identity.** A save restores only onto the
exact source it was made under, so a session saved before an edit does not
restore after it. If a program has sessions that must go on, either leave it
as it is, since those sessions keep the 1.x reading anyway, or move them to
the edited program with `carrySave`.

## Before you upgrade: sessions you already have

**Saves, state files and stores need nothing.** `runtime.restore`,
`caveat serve --state`, `caveat run`, `openHost` and Python's `restore`,
`open_host` and `open_runner` continue a session from what it saved, and the
session keeps its reading.

**A list of events is different.** It does not say which release accepted
it, and replaying it opens a new session, which gets the reading of the
release that opens it. Under 2.0, for a program with one of the warnings, an
event the list shows accepted could then be refused, or a decision come to
rest on other grounds. So say which reading the list belongs to. `1` is the
1.x reading:

| Where | What to write |
| --- | --- |
| The command line | `--defaults 1` on `test`, `explain`, `dependents`, `review`, `find`, `undo-list`, `replay`, `serve` and `run` |
| The JavaScript kit | `runtime.open(source, { defaults: 1 })`, or `withDefaults(runtime, 1)` wherever a runtime is passed: `runScenarioFile`, `carrySave`, `createServer`, `openHost`, the task runner |
| Python | `open(source, defaults=1)`, and the same keyword on `open_host` and `open_runner` |
| The MCP tools | `defaults: 1` among the arguments of `caveat_test`, `caveat_explain`, `caveat_dependents` and `caveat_find`, and of the `caveat_dispatch` call that starts a ledger (the one with no `save`) |

In 1.10.0 this asks for what is already so, and asking for `2` is refused, so
you can write it before you upgrade and leave it there. In 2.0 `1` opens the
session 1.10.0 opens, and `2` asks for what is already so.
`session.defaults` is the number to keep beside a list of events: it is `1`
for every session in 1.x.

Three cases are easy to miss:

- **`caveat serve --log FILE` without `--state`** replays its log when it
  starts, in a new session. Add `--defaults 1`.
- **Scenario files** run each scenario in a new session, so under 2.0
  `caveat test` reads the program the 2.0 way. That is what you want for a
  program you keep developing. Use `--defaults 1` only for scenarios that
  describe what a 1.x session did.
- **The MCP tools** keep no session between calls. `caveat_explain`,
  `caveat_test`, `caveat_dependents` and `caveat_find` open a new session on
  every call, under the reading of the release that serves them, and the
  hosted server follows the latest release. So an agent that replays an old
  list of events says `defaults: 1` on each such call. A ledger kept through
  `caveat_dispatch` needs nothing: it goes on from the save each call
  returns, under the reading it began with.

## Before you upgrade: the view in a JavaScript host

Under 2.0 `session.dispatchView(event, payload)` returns the reused view.
Its JSON text is the same, byte for byte. What differs is the object: it is
frozen, and its unchanged parts are shared with the view before it. A scope
(`scopeSession`) sends through its session, so its `dispatchView` changes
with it.

- A host that only reads the view needs nothing, and gets faster.
- A host that writes into the view, or relies on each view being a separate
  copy, passes `{ reuse: false }`. Every release from 1.5.0 on accepts that
  and returns a new object each time, as `dispatchView` did in 1.x. In
  TypeScript the option compiles from 1.10.0, whose declarations are the
  first to name it.
- A call that names `fields` is unchanged.
- In TypeScript the default return type is read-only from 2.0, so code that
  assigns into the view stops compiling until it passes `{ reuse: false }`.

`dispatch`, `view`, `snapshot`, `whatIf` and `dispatchViewDelta` are
unchanged. So is the view a starter host returns from `send` (`openHost`):
it stays a new object each time, which the caller may write to.

## When you upgrade

- A new session reads its program the 2.0 way. A restored one reads it as it
  always has.
- `runtime.defaults` (Python: `DEFAULTS`) is `2`. `session.defaults` is `2`
  for a session that reads the 2.0 way a program that gets one of the three
  warnings, and `1` for every other session. Keep it beside any list of
  events you record.
- Upgrade every reader of a shared store before any writer. A Node host and
  a Python host that share a store should move to 2.0 together.

### Going back

A session opened under 2.0, of a program that gets one of the three
warnings, writes `"defaults":"2"` into its saves. Every 1.x release refuses
such a save, and from 1.10.0 says why:

```text
cannot restore save: its session reads the program under Caveat 2's defaults, which this release does not read; restore it with Caveat 2
```

Do not edit the field out. The session would go on under the 1.x reading,
deciding otherwise than it has so far. Every other save is written without
the field, as 1.x writes it: the saves of a program that gets none of the
warnings, and the saves of a session that began in 1.x or was opened with
`defaults: 1`.

## Where this comes from

- [2.0 candidates](2.0-CANDIDATES.md): why each default changes, and the
  evidence.
- [Defaults 0.1](../spec/caveat-defaults-0.1.md): the rules, and the
  questions settled on the way.
- [Compatibility](COMPATIBILITY.md#versioning-policy): what a 1.x release
  may change, and what waits for 2.0.
