# The project's own decision ledger

caveat-lang's decisions about caveat-lang, kept in Caveat. `project.cav` is
the program, `events.jsonl` the record of what happened in the order it
happened, `project.scenarios.json` the tests of what the ledger must say,
and `replay-check.mjs` the check that the record still replays.
The 2.2.0 runtime replayed all 848 events through the hosted MCP update (#646).
The [live verification record](../docs/releases/v2.2.0-mcp-hosted.json) covers
all ten tools on the deployed Worker.
Run `npm run test:ledger` to check the current record on your build.

This exists because the language's claim is that a decision should carry
what it rested on, with its caveats, and should be found when that evidence
is later withdrawn or doubted. From 2026-10-17 to 19 the project made a run of
such decisions (merging #259, shipping 1.0.1, reopening it, shipping 1.0.2,
reopening that, shipping 1.0.3)
and kept them in prose. This is the same run, kept in the language, in the
order the [release records](../docs/releases/) and the
[decision log](../experiments/agent-decisions/README.md) show. If the ledger
can't carry the project's own decisions, that is a finding about the
language; where it pinches is listed at the end.

## Ask it

```
caveat explain ledger/project.cav ledger/events.jsonl
caveat dependents ledger/project.cav release_tree ledger/events.jsonl
npm run test:ledger
```

`explain` after the recorded events, the part about the release:

```
  release: 3 of at most 8
    release@1 = 101  superseded
      based on release_tree (caveats: changes_saves)
      release_tree: observed at #11 cherry_pick {"suite_green":1}
      permitted by approvals@3 for 101
      could also have been influenced by approvals@3
      #13 ship: committed because release_tree (caveats: changes_saves)
      #17 review: reopened because release_tree (caveats: changes_saves, uncovered_windows)
    release@2 = 102  superseded
      based on release_tree@2 (caveats: changes_saves)
      release_tree@2: observed at #18 cherry_pick {"suite_green":1}
      also carrying, through its lineage: uncovered_windows
      permitted by approvals@5 for 102
      could also have been influenced by approvals@3, approvals@5, release_tree
      #24 ship: committed because release_tree@2 (caveats: changes_saves)
      #33 review: reopened because release_tree@2 (caveats: changes_saves, fix_regressed)
    release@3 = 103  in force
      based on release_tree@3 (caveats: changes_saves)
      release_tree@3: observed at #35 cherry_pick {"suite_green":1}
      also carrying, through its lineage: fix_regressed, uncovered_windows
      permitted by approvals@9 for 103
      could also have been influenced by approvals@3, approvals@5, approvals@9, release_tree, release_tree@2
      #36 ship: committed because release_tree@3 (caveats: changes_saves)
```

That is the 1.0.1 story as the language tells it: the release rested on a
green suite over the cherry-picked tree, with the caveat that its fixes change
the saves of some programs (D014). D016 and D018, both found after 1.0.1 was
published, showed that tree had never been exercised on a path with a window,
which put a doubt on that evidence after the fact; the decision's own grounds
stayed as recorded, the doubt reached the basis it was computed from, and
`review` reopened the release naming the evidence that carried it. 1.0.2
rests on a fresh tree and carries the old doubt only through its lineage.
D020 then showed that 1.0.1's own D014 fix had broken a take-back on that
tree, so `review` reopened 1.0.2 on the `fix_regressed` doubt, and 1.0.3
rests on the tree with the D020 fix.

The withdrawn inference reads the same way:

```
  attribution_all_nine supports divergences_were_runtime  caveats: inferred_not_traced, withdrawn  withdrawn at #3 because rerun_on_fix
```

## What is in it

| Kind | Names | Meaning |
| --- | --- | --- |
| claims | `divergences_were_runtime`, `fix_complete`, `patch_safe`, `minor_safe`, `runtime_correct`, `approved_by_owner`, `plugin_listable` | what evidence bears on |
| caveats | `inferred_not_traced`, `changes_saves`, `uncovered_windows`, `latent_since_1_0_0`, `fix_regressed`, `notes_name_old_runtime`, `chosen_by_team` | what a reader must see next to a piece of evidence |
| evidence | the all-nine inference, the D012 repro, the 1.0.0 bisect, fuzz reruns (a stream of divergence counts), CI runs (renewable), release trees (renewable), main runs at a minor release (renewable), findings (a stream of D-numbers), named findings decisions rest on, the randomized checks, the reports decisions rest on, OpenAI's plugin review, owner approvals (a stream of item codes) | sources, each declared with where it comes from |
| decisions | `merge_259`, `release` (value: the version), `scope_1_0_2`, `record_fix`, `gaps_1_1`, `latest_gap_1_1`, `next_1_2`, `openai_listing`, `minor_release` (value: the 1.x release that stands, 110 for 1.1.0, 11000 for 1.10.0), `release_2x` (value: the 2.x release that stands, 20000 for 2.0.0, 20100 for 2.1.0, 20200 for 2.2.0), `restore_size` (value: the option chosen for restore's 16 MiB limit) | series: each may be reopened and revised, never overwritten |
| events | one per thing that happens: `rerun`, `ci_run`, `approve`, `merge`, `cherry_pick`, `ship`, `main_run`, `ship_minor`, `find`, `release_build_shows`, `review`, the `report_*` reports and `decide_*` cards, `plugin_review`, `publish_plugin` | what gets appended to the record |

A decision is refused until its grounds exist and the owner has approved
that item: `merge` needs a rerun with 0 divergences, a green CI run and
`approvals` carrying 259; `ship` needs a release tree and an approval for the
version; a second `ship` while the current release stands is refused until
`review` has reopened it. `ship_minor` needs main's last Runtime run
to have passed and an approval for the version; it leaves the 1.0.x line
alone. The next minor reopens the one standing, citing that approval, and a
minor that has already shipped is refused. 1.x and 2.x each have the release
that stands, so 2.0.0 leaves 1.10.0 standing. An approval is a reading in `approvals` whose
value is the item code: a PR number, a version (101, 102, 103, 110, 120, and from 1.10.0 five digits, 11000, 20000), or a card option
(1021/1022 for 1.0.2's scope, 41–42 for the record fix's order, 1101–1103 for
the two forms' place in 1.1, 1111–1113 for `carries(latest(STREAM), C)` in 1.1, 1201–1204 for what follows 1.1,
1301–1303 for what to explore after 1.2 (study first, 1303), 1311–1313 for its follow-up (the authoring card, 1311),
1501–1503 for the general layer's task languages (Python and JavaScript 1501, a Caveat task language 1502,
WebAssembly from any language 1503; the owner chose all three, approved in the order 1501, 1503, 1502),
1511–1514 for restore's 16 MiB save size limit (D070: remove it 1511, keep it and refuse the events
that would pass it 1512, raise it 1513, keep a default that hosts can raise 1514; the owner left the choice
to the team, which removed it, 1511, and the decision's grounds carry the caveat `chosen_by_team`),
7000 plus the version for publishing the OpenAI plugin, so 7111 for 1.1.1).

## Keep it going

Every thread that makes or informs a decision appends to the record:

1. **A finding filed** (a D-entry): `{"event": "find", "payload": {"number": N}}`.
   If decisions will rest on it, declare it as named evidence with its
   caveats and add its `reveal` to the `find` rule, as `d016`, `d018`,
   `d019` and `d020` are.
2. **A rerun, a CI run, a release tree**: `rerun` with the divergence count,
   `ci_run` with `green` 0 or 1, `cherry_pick` with `suite_green` 0 or 1, `main_run` with `green` 0 or 1
   for the Runtime run on main that a minor release ships from.
3. **The owner's answer to a card**: `approve` with the item code, then the
   decision's event with the option chosen. A new kind of decision is a new
   `decisions` series, a basis state, a `decide_*` event and a rule, in the
   shape of the ones here.
4. **A retraction**: a rule that `withdraw`s the evidence because of the
   evidence that retracted it, as `rerun_on_fix` withdraws the all-nine
   inference. Nothing is deleted from the record.
5. **A doubt learned later**: `qualify` the evidence with the caveat, then
   `review`. The decisions whose basis carries it are reopened by name.

Then `npm run test:ledger`. The complete record must replay with every event
accepted, and the scenarios must pass. L04 preserves the historical prefix
through 1.3.0; `replay-check.mjs` checks every event in the growing record.
Add a scenario when new behavior needs an expectation. Keep `explain` honest:
if a decision's `based on` line does not say what it actually rested on, the
rule is wrong, not the record.

Only add lines at the end of `events.jsonl`. A push that does nothing else,
such as a pull request's "green CI and approval" commit, replays the record
in core semantics and runs carmack in full, and the runtime jobs that never
read this file carry round 1's result instead of running again
([round-1 carry](../scripts/ci-reuse/README.md)). A push that edits or
removes a line runs everything.

## Where it pinches

Kept here because the pinches are findings about the language, and the point
of the ledger is to find them on the project's own decisions.

- **A caveat on a reading.** A finding is naturally a reading in a stream
  (`findings`, value the D-number), but in 1.0 `qualify latest(findings) with …`
  did not load: a caveat could go on named evidence only. So every finding a
  decision rests on is declared twice, as a reading for the count and as
  named evidence for its caveats. (`qualify latest(STREAM)` landed in 1.1.0;
  `project.cav` keeps the 1.0 form so earlier 1.x runtimes can still replay it.)
- **A past decision resting on doubted evidence.** A late `qualify` leaves a
  decision's recorded grounds alone, by design, so finding the decisions that
  rest on newly doubted evidence goes through a state: each decision commits
  `using` a basis state computed from `qualified(…)` reads, the late caveat
  reaches the state, and `reopen D because caveated(STATE, CAVEAT)` names the
  evidence. One state per decision series. (Past-revision queries
  `in_basis` and `rests_on_withdrawn(revision(…))` landed in 1.1.0; the ledger
  preserves the 1.0 shape.)
- **Approvals are numbers.** The owner's go is a reading whose value is an
  item code, checked by `permitted by latest(approvals) for CODE`. It works,
  and `explain` shows `permitted by approvals@3 for 101`, but a code table is
  a convention the program cannot check.
- **Approval history.** `approvals` keeps a [window](../spec/caveat-windows-0.1.md)
  of 256 live readings. Approval 257 retires the oldest reading and takes a
  new number. Only the latest item code can authorize a decision. Each
  committed decision keeps its original grant and scope, including when that
  grant has retired. The event log remains append-only. Replay it with
  `project.cav` to reconstruct the history. A host keeping a long-lived
  session should also [retain its archive](../kit/docs/HISTORY.md).
  If upgrading from the old fixed limit, replay the log from the start.
  Saves are tied to the exact program source.
- **Other limits.** After #621, `ci` holds 301 of 1,024 runs and `findings`
  holds 100 of 256 readings. These still use fixed limits. An event past a
  limit is refused with `limit/renewal_limit` or `limit/history_limit`.
  Neither limit counts approvals. The replay check validates one snapshot at
  a time so the full CLI output need not fit in a single buffer.
- **A patch from main is a `ship_minor`, and one from a release branch a
  `ship_patch`.** 1.4.1 was cut from `main`, so it is recorded as
  `ship_minor` 141 on main's Runtime run, which supersedes 1.4.0 in
  `minor_release`. 1.5.1 was cut from `release/1.5.x`, because `main`
  already held 1.6 work, so it is recorded as `ship_patch` 151 on that
  branch's Runtime run (`branch_run`, evidence `branch_tree`), which
  supersedes 1.5.0 in `minor_release` the same way. `release` and `ship`
  stay the 1.0.x line's, whose binding reads every version as 1.0.N. The
  series name says minor because no patch had shipped from main when it was
  written. `minor_release`, `main_tree` and `branch_tree` were raised from 8
  to 64 after 1.6.0 filled `minor_release` at 8 of 8 (still in 1.0 syntax,
  with total declared history capacity 632 of 1,024); after 1.10.0 they hold
  12, 11 and 1 of 64.
- **From 1.10.0 a version code has five digits.** One digit each for the
  minor and the patch ended at 199, and 200 would read as 2.0.0. 1.10.0 is
  11000, 1.10.1 is 11001 and 1.11.0 is 11100; 1.9.0 stays 190. `ship_minor`
  and `ship_patch` refuse a code between the two forms.
- **2.x has its own standing release.** 2.0.0 is 20000 and 2.0.1 is 20001,
  sent with the same `ship_minor` and `ship_patch`. A version from 20000 on
  is recorded in `release_2x`, not `minor_release`. In one series, the
  1.10.x security patches that [SECURITY.md](../SECURITY.md) promises until
  June 30, 2027 would be refused after 2.0.0 as versions already shipped.
- **A 1.0 sample needs a stance.** `sample approvals = item` must say what
  claim it bears on; `approved_by_owner` exists for that alone.

Each of these is a line a reader can judge; none stopped the ledger from
carrying the run.
