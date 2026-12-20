# CAVEAT Check 0.1

**Status:** stable from 1.0.0 under the [compatibility commitment](../docs/COMPATIBILITY.md); until then a prerelease may still change it.

`caveat check PROGRAM` loads a program and reports patterns worth a second
look. A warning describes what the text of the program shows. It is not a
proven fault, and it never changes what the program means or does. The check
does not rewrite a program, reopen a decision or change a policy.

Use `caveat validate` to learn whether a program loads, `caveat test` to learn
whether it does what its scenarios say, and `caveat explain` to see why a
session is in the state it is in. A clean check proves none of those.

## Running it

```sh
npx --no-install caveat check [--json] [--strict] [--unused] [--names] [--records [--save SAVE]] [--withdrawals] [--caveat-2] PROGRAM
```

`--unused` adds C007 `unused-declaration`, `--names` adds C012
`near-miss-commitment`, and `--records` adds C008
`record-reads-late-caveat`; each is reported only when asked for. With
`--records`, `--save SAVE` adds C009 `save-lacks-late-caveat` for that save.
`--withdrawals` adds C010 `commit-on-withdrawable` and C011
`withdrawal-not-reopened`. `--caveat-2` (from 1.10.0) adds C014
`caveat-2-routed-work`, C015 `caveat-2-irreversible-lineage` and C016
`caveat-2-min-max`. Every other check always runs.

| Exit status | When |
| --- | --- |
| 0 | The program loads. This holds whether or not there are warnings. |
| 1 | `--strict` was given and there is at least one warning. |
| 2 | The program does not load, cannot be read, or is a bundle; or the save given with `--save` cannot be read or does not restore. |

A program that does not load gets the loader's diagnostic, as from
`caveat validate`. Check reads a single-file program. It does not read a
[module bundle](caveat-0.5-draft.md).

## Warnings

Every warning has a stable code and name, a severity (always `warning` in
0.1), a location, a message and a suggestion. The location is the one-based
line and Unicode column where the statement it is about starts. For a
statement written inside a `for` block
([repetition](caveat-repetition-0.1.md)), that is where the statement is
written in the block. Each member it expands to gets its own warning at that
place.

### C001 `repeated-rules`

It reports the rules on one event when they repeat the rules on an earlier
event, which may make them candidates for one
[procedure](caveat-procedure-symbols-0.1.md).

For each event, its top-level `on` rules are taken in source order, as
written. Two events' rule lists match when all of these hold:

- they have the same number of rules, at least two;
- each rule has the same words in the same order, apart from names and
  numbers;
- each differing name is renamed consistently: one name always stands for the
  same name in the other list, and in both directions;
- every name that differs is one a procedure can take as a parameter. That
  means two reading streams, two decision series, two pieces of evidence, two
  claims, two caveats, or a parameter of each event.

Numbers may differ anywhere. Quoted text, operators and every other word must
be identical. The warning is at the first rule of the later event. It lists
the names that differ, and it points back to the earliest event whose rules
match.

It does not compare:

- rules in a `proc`;
- rules in a `for` block, which are already written once;
- part of an event's rules against part of another's;
- rules on the same event.

A state name that differs means no warning, because a procedure cannot take a
state. The check compares text, not meaning. Whether one procedure keeps what
both events mean is for the author to judge.

### C002 `no-reopening-path`

It reports a decision series that is decided on readings when nothing in the
program reopens it.

A series is *decided on readings* when a `commit` of it reads a reading
stream. That covers the commit's own `when` guard and its `using` expression
reading the stream with `latest`, `history_count`, `history_at`, a fold,
`has_sample` or `withdrawn(latest(...))`.

A *reopening path* is any `reopen` of the series, in a rule or in a
procedure, or a declared [reopening trigger](caveat-reopening-triggers-0.1.md)
on it. Both commits and reopenings are found after procedure calls and `for`
blocks are expanded. A reopening inside a procedure that takes the series as a
`decisions` parameter therefore counts.

A series may not be committed again until its current revision is reopened
([reactive 0.5](caveat-reactive-0.5.md)). So with no reopening path, a series
holds at most its first revision, and later readings never reconsider it. The
program may intend exactly that. The warning is at the series' `decisions`
declaration. It asks the author to confirm the intent, and suggests a trigger
or a reopening rule if later readings should reconsider it.

Only the commit's own guard and `using` expression count. These are not
followed:

- a stream read in the condition of the rule that calls the procedure;
- a state whose value came from a reading;
- a permission grant, which is not grounds
  ([permission](caveat-permission-0.1.md)).

Every `reopen` counts, whether or not its guard can ever be true.

### C003 `unrouted-member-rule`

It reports a rule written for each member of a `for` block, on an event that
names a member, when its guard does not select which member that is.

A `for` block is a text expansion ([repetition](caveat-repetition-0.1.md)).
Each member gets its own copy of every rule in the block, and every copy runs
on every event its guard allows. A copy stays with its own member only if its
guard selects the member the event names, conventionally with
`target == $index`. Without it, an event about one member acts for all of
them, for example recording one pull request's go-ahead in every pull
request's stream.

A rule is checked when all of these hold:

- it is an `on EVENT` rule written in a block `for KIND as $NAME { ... }`;
- EVENT declares at least one parameter `P kind KIND`;
- the rule mentions `$NAME` or `$index` anywhere, quoted text included.

A *selection* is `P == E` or `E == P`, where P is such a parameter and E is
one of these:

- `$index`;
- a member constant `Q.MEMBER`, where `Q` is a parameter declared
  `kind KIND` and `MEMBER` is a member of KIND;
- any expression that mentions `$NAME` or `$index`, such as `$p_base`.

A checked rule is *routed* when a top-level conjunct of its `when` guard is a
selection, or is a chain of `or` every disjunct of which is a selection. The
disjuncts may compare different parameters. After
`event hold suspect kind suspect, first kind exhibit, second kind exhibit;`,
a rule on `hold` in a block over exhibit, guarded by
`(first == $index or second == $index) and $e_points == 0`, is routed: each
copy runs only when the event names its member, by either parameter.

The top-level conjuncts are the operands of the guard's chain of `and`, and
the disjuncts of a conjunct are the operands of its chain of `or`.
Parentheses do not change them: `(A and B) and C` has three conjuncts, and
`(A or B) or C` has three disjuncts. A conjunct that is the name of a
[define](caveat-define-0.1.md) is replaced by the conjuncts of its expression
as written, so `define $m_here = target == $index;` followed by
`on absorb when $m_here and ...` is routed. A disjunct that is the name of a
define is replaced by the disjuncts of its expression in the same way. The
defines read this way are every define outside a block, and every define
written in a block over the same KIND, whatever its binding. A define written
out by hand for one member, such as `define north_here = target == 1;`, is
read as written, with its number, and so does not count.

A chain of `or` with any disjunct that is not a selection does not count, as
in `target == $index or celsius > 50`, `target == $index or target != $index`,
or `first == $index or suspect == $index`, where `suspect` is of another kind.
Neither does one with a disjunct that is itself a chain of `and`, as in
`(first == $index and $e_points > 0) or second == $index`. A comparison
under `not`, or inside a function call or an `if`, is not a top-level
conjunct or a disjunct of one, and does not count. Neither does a comparison
with `!=`, or with a number such as `target == 1`.

The warning is at the rule where it is written in the block, once for each
member whose copy is not routed. The suggestion is to add
the selection if the rule is about the member the event names, or to allow
the rule on purpose if it should run for every member.

It does not check:

- a rule on an event with no parameter of the block's kind, such as `tick`,
  which reaches every member by design;
- a rule on an event written with `$NAME` or `$index`, such as
  `on absorb_$m`. Each member's copy runs on that member's own event, so the
  event already selects the member;
- a rule that mentions neither `$NAME` nor `$index`, whose copies are all the
  same;
- a rule that loads only once `$index` is a number, such as
  `examine X cost $index`, because it cannot be read as written;
- rules outside `for` blocks, procedure steps and bindings;
- a rule in a [routed](caveat-routed-repetition-0.1.md) block;
- whether the selection is the right one. `target == target.north` in the
  copy for `south` is routed, and so is one parameter compared where another
  was meant, alone or in a chain of `or`.

A selection made another way is not recognized, and the rule is reported. For
example, after `on read set current = target;`, the guard
`current == $index` does select the member, but not in a form above. Allow
such a rule on purpose.

A rule that should run for every member, such as one that resets every
member's count on each event, is allowed on purpose with
`# caveat check: allow unrouted-member-rule` on the line above it in the
block.

### C004 `shifted-member-index`

It reports a rule written for each member of a `for` block that selects its
member with `$index`, when the event numbers that member otherwise.

`$index` is a member's position among the part's top-level `entity`
statements of the kind ([repetition](caveat-repetition-0.1.md)). A parameter
`P kind KIND` numbers every entity of KIND in the loaded program, in the order
declared, and that includes an entity a `for` block declares, where the block
is expanded. When such an entity comes before a top-level member, P numbers
that member, and each member after it, higher than its `$index`. The member's
copy of `P == $index` then holds when the event names another entity. In

```caveat
entity east kind plot at field;
entity z kind zone at field;
for zone as $z {
    entity north kind plot at field;
};
entity south kind plot at field;
event read target kind plot;
for plot as $p {
    state $p_n = 0;
    on read when target == $index set $p_n = $p_n + 1;
};
```

`target` numbers east 1, north 2 and south 3, and south's `$index` is 2. So
`read north` counts for south, and `read south` for no plot.

A rule is checked when all of these hold:

- it is an `on EVENT` rule written in a block `for KIND as $NAME { ... }`
  that is not [routed](caveat-routed-repetition-0.1.md);
- EVENT declares at least one parameter `P kind KIND`;
- a top-level conjunct of its `when` guard is `P == E` or `E == P`, where P
  is such a parameter and E reads `$index`, itself or through a define, such
  as `$index`, `$index + 1`, `round($index)`, or `$p_slot` after
  `define $p_slot = $index;`. Or the conjunct is a chain of `or` every
  disjunct of which is a selection, as C003 defines it, and one of its
  disjuncts is such a comparison, as in `from == $index or to == $index`.

The conjuncts and their disjuncts are read as C003 reads them, defines
included, so `define $p_here = target == $index;` followed by
`on read when $p_here` is checked. A define E reads through is one outside a
block, or one written in a block over the same KIND, whatever its binding, as
for C003. A rule on an event written with `$NAME` or `$index`, such as
`on $p_read`, is checked too: its copy still compares P with `$index`. So is
a rule whose guard has another conjunct that selects the member, as in
`to == to.$p and (from == $index or to == $index)`. C003 does not need the
chain of `or` there, and C004 still checks each of its comparisons.

In each member's copy, E comes to a number: the check works it out from the
member's `$index`, numbers, defines, and calls to functions, the prelude's
and the program's. The copy runs when P names the entity that P gives that
number. Each such comparison in the guard is checked on its own: each
top-level conjunct that is one, and each disjunct that is one in a chain of
`or` of selections. A chain holds when any of its disjuncts does, so each
disjunct is a way the copy runs. In
`(from == $index or to == $index) and via == $index`, and with its conjuncts
in the other order, the comparisons of `from`, `to` and `via` are each
checked. A copy is reported for a comparison when all of these hold:

- P numbers some top-level member of KIND otherwise than its `$index`;
- the entity the copy runs for is not the member itself;
- it is not the member whose `$index` that number is.

So the copy for `south`, with `$index` 2, of `target == $index` above is
reported: it runs for north, which P numbers 2. So is the copy for `east` of
`target == $index + 1` there: it compares `target` with 2, the `$index` of
south, and runs for north. A copy that the numbering does not change is not
reported, such as one that compares with the number of a member before every
entity a block declares. Neither is one whose E comes to the member's own
number in P, as `$index + 1` does for each member when one entity that a
block declares comes before them all.

The warning is at the rule where it is written in the block, once for each
comparison reported in each member's copy. With
`from == $index or to == $index`, or with `from == $index and to == $index`,
a member's copy can be reported for `from` and again for `to`. In one
copy, two comparisons of the same P with the same number, as in
`to == $index or to == $index`, are reported once. The message names the
entity the copy runs for, and the member whose `$index` the number is: the
member itself, where E comes to the member's `$index`, and otherwise another
member, with the number. It names the entities of KIND that P counts before
that member and `$index` does not, and lists each, as related, where its
block declares it. When every entity of KIND that a `for` block declares
comes after every top-level member, the two numberings agree, and nothing is
reported.

The suggestion is to select the member by name, as in
`target == target.$p`, if the rule is about the member the event names: a
name selects the block's own member however the entities are counted. A rule
that means to compare with `$index` is allowed on purpose with
`# caveat check: allow shifted-member-index` on the line above it in the
block.

It does not check:

- a rule in a routed block. A routed block refuses an entity of its kind in
  a `for` block ([routed repetition](caveat-routed-repetition-0.1.md)
  section 7), so its `$index` and P agree;
- a selection by name or by a member constant, such as `target == target.$p`
  or `target == target.east`;
- `$index` reached some other way: through a state, as in
  `target == $p_slot` after `state $p_slot = $index;`, or in a comparison
  that is neither a top-level conjunct nor a disjunct of a chain of `or` of
  selections. C003 reports such a rule, as it does
  `target == $index or $p_n > 5`, unless another conjunct selects the member
  or the rule is on the member's own event. Then nothing reports it: in
  `to == to.$p and (from == $index or $p_n > 5)`, `from == $index` is not
  checked, even where `from` numbers the members otherwise than `$index`;
- an E that reads a state, another parameter or the graph, such as
  `$index + $p_offset` after `state $p_offset = 0;`. Which entity its copy
  runs for can change as the program runs, so the check works out no number
  for it;
- a number that is no member's `$index`, or that P gives no entity;
- a rule that loads only once `$index` is a number, as for C003.

An entity of KIND that a `for` block declares gets no copy of a block over
KIND, so no copy selects it by name: a copy that selects its member by name,
as with `target == target.$p`, does not run on an event that names it. A
copy that selects its member by `$index`, or selects none, can still run on
such an event: in the example above, `read north` runs south's copy. That
the entity gets no copy is not reported. A block that declares an entity
usually handles it there, by name, as in
`for zone as $z { entity north kind plot at field; on read when target == target.north set north_n = north_n + 1; };`,
and a warning would fall on those programs too.

### C006 `citation-unreachable`

It reports a `bind` whose `because` names something that its value and its
`when` condition never read. Such a binding is refused at dispatch as
`evaluation/ungrounded_citation` whenever it supplies the shown value
([Explanations 0.1](caveat-explanations-0.1.md)), which can be long after the
program loads.

```caveat
bind journal.text = journal_text(journal_kind, journal_who) because journal_cite;
```

The check compares names after `define`s and pure function calls are
expanded. For the citation, it collects the states, evidence, caveats,
reading streams, decision series and `elapsed()` it names. For the binding,
it collects the same from the value and the condition, taken or not. Entity
coordinates are left out. A citation that names at least one of these and
shares none with its binding is reported. The warning is at the `bind`. A
binding in a `for` block gets one warning per member, all at the template.

The comparison is by name, so it can be wrong both ways:

- A citation that shares a name with its binding can still be refused, for
  example when the shared read is on a branch the value does not take.
- A citation that shares no name can still be grounded, when a state the
  binding reads carries the evidence or caveats the citation brings. An allow
  comment silences that case.

In round 7 of the [glowcap experiment](../experiments/glowcap/RESULTS.md),
two of four authors wrote this shape at CR16. Each first run was refused as
`ungrounded_citation`. C006 reports both first runs at the binding that was
refused, and neither of the versions that passed. No other program in the
repository reports it.

### C007 `unused-declaration`

Reported only with `--unused`, or `runtime.check(source, { unused: true })`
from a script. Without it, a program that checked clean under 1.0 still
checks clean, and `caveat test` prints what it did
([compatibility](../docs/COMPATIBILITY.md)).

It reports a `claim`, `evidence`, `caveat` or `state` that no statement names
except its own declaration. Such a name is often left over from an earlier
version of the program, and a reader can take it for part of the policy.

```caveat
claim a;
claim b;
evidence e from "x";
event go;
on go reveal e supports a;
```

`b` is reported. A name counts as named wherever it is written outside quoted
text and comments: in a rule, a procedure, a binding, a `define`, a function,
another declaration such as `stale qualifies e` or `readings r from e`, or a
state's initial value. Statements in `for` blocks are read once expanded, so
a declaration in a block gets one warning per member, at the template, as for
C006. Text in quotes, such as a `reject` message or an evidence source, does
not count.

The comparison is by name, so it can miss a leftover, but it never reports a
name that is written somewhere else. A state read only by a `define` that
nothing reads, or evidence named only by a procedure that nothing calls,
counts as named. A name used for two things, such as a claim and an event
parameter, counts as named.

The warning is at the declaration. The suggestion is to remove the
declaration if it is left over. A state that no rule sets keeps its initial
value; a host that reads it from the view on purpose, or a declaration kept
for a later version, is allowed with
`# caveat check: allow unused-declaration` on the line above.

Of the 161 tracked `.cav` files that load, it reports 3 declarations, in 3
files, each a name nothing reads: an unused claim in two agent-adoption
submissions, and an unused caveat in an adversarial test fixture.

### C008 `record-reads-late-caveat` and C009 `save-lacks-late-caveat`

**Status:** stable from 1.1.0, as [Caveat Sources 0.1](caveat-caveat-sources-0.1.md)
is, under the [compatibility commitment](../docs/COMPATIBILITY.md).

Reported only with `--records`, or `runtime.check(source, { records: true })`
from a script; C009 only with `--save` as well. Without them, a program checks,
tests and exits exactly as it did under 1.0.

From 1.1 a record's own caveats are kept, and the evidence it lists is read
live (Caveat Sources 0.1, D015). A value set under `committed(D)` holds the
evidence of D's frozen basis in its lineage, so a later `qualify` of that
evidence adds its caveat to the value, whenever the value was set. A 1.0.x
runtime added it only to a value set before the `qualify`. These two checks
find where that difference can show: in a program, and in a save.

C008 reports a `rule`, `proc` or `bind` that reads a decision's record, in a
program with at least one `qualify` effect, in a rule or a procedure. A
`qualify … after` counts; an `unqualify` does not. A record is read by
`committed(D)` or `reopened(D)`, or by `latest`, `grounds_of`
(from 1.5.0), `history_count`, `history_at` or a fold of a decision
series, in the rule's guard or any
expression of its effect, in any step of a procedure, or in a binding's
value, `when` condition or `because`. In a procedure, a `decisions`
parameter counts as a decision series. Defines are read through, as C006
reads them, and every branch counts, taken or not.

```caveat
caveat flaky consequence material;
evidence e from "tool";
event report;
event flag;
event decide;
event late;
on report reveal e;
state v = 0;
on report set v = qualified(1, e);
on flag qualify e with flaky;
on decide commit trust because enough using v;
state after = 0;
on late when committed(trust) set after = 1;
```

The rule on `late` is reported. After `report`, `decide`, `flag`, `late`,
`after` carries `flaky` on 1.1 and did not on 1.0.x. The warning is at the
statement; one in a `for` block gets one warning per member, at the template,
as for C006. Its related entries are the `qualify` statements: each rule, or
the procedure that holds one. The suggestion is to change nothing if the
value should carry what its evidence is qualified with later, and to check
each save the program has.

The comparison is by name and by statement, so it reports a read whether or
not a `qualify` can ever reach the evidence that record lists. It does not
report a read of a reading stream's records, which 1.1 reads live too: a
reading lists the occurrence it sampled and what its guard read. Under 1.0.x a
`qualify` named observed evidence, never a reading, so a stream's records
gained a caveat only through evidence a guard read. `qualify latest(STREAM)`
([Latest 0.1](caveat-latest-0.1.md)) names a reading, but it is new in 1.1, so
no 1.0.x runtime saved a value it reaches. C009 finds a value that lacks a
late caveat in a save all the same.

C009 restores the save given with `--save` (or `{ records: true, save }` from
a script) and reports each state and each shown binding that the restored
session holds without a caveat C while its lineage, or a state's grounds,
lists evidence E with a live `C qualifies E` relation, where C is a caveat a
`qualify` effect names. A relation is live unless an `unqualify` has taken it
back. The warning is at the state's declaration, or at the first `bind` of
the binding's target and property. Its message names each caveat, the
evidence it qualifies and where the value lacks it; its related entries are
the `qualify` statements that name those caveats. One state can be reported
both as a state and through a binding that shows it.

Restore keeps a saved value as it was saved: Caveat Sources 0.1 does no
repair on load. So a value that a 1.0.x runtime set under a committed
decision after a `qualify`, and saved, is restored without the caveat, and
C009 reports it. The suggestion is to replay the session's events on this
runtime, or let an event set the value again; either gives it the caveat.
A session that 1.1 played holds no such value, so C009 reports nothing for
a save 1.1 wrote: the randomized checks in `runtime/tests/take_back.rs` and
`runtime/tests/late_caveat_gaps.rs` assert it after every event and every
save and restore. The runtime's `ReactiveSession::late_caveat_gaps` returns
the same list for any session.

A save that does not restore exits 2, with the restore's error. With
`--json` that is `{"schema": "caveat-check/0.1", "program": …, "loads": true,
"save": …, "error": …}`. From a script, `runtime.check` throws a
`CaveatError` of kind `restore`, as `runtime.restore` does. A bundle is
refused before its save is read, from a script as by the command, with the
bundle's `load` error.

Of the 195 tracked `.cav` files, the 165 that load report exactly what they
did before without `--records`. With it, C008 reports 610 statements in 62
files, 290 of them in one version of Glowcap. They include each of the 16
programs in which the corpus sweep of Caveat Sources 0.1 found a value that
gained a caveat.

### C010 `commit-on-withdrawable` and C011 `withdrawal-not-reopened`

**Status:** stable from 1.5.0.

Reported only with `--withdrawals`, or `runtime.check(source, { withdrawals:
true })` from a script. Without it, a program checks, tests and exits exactly
as it did before ([compatibility](../docs/COMPATIBILITY.md)).

A withdrawal marks a source wrong ([withdrawal](caveat-withdrawal-0.1.md)) and
changes nothing else by itself. Two things the author must then write by hand
are easy to leave out, and nothing reported either before:

- a source that has been withdrawn still has a value, so a later commit that
  reads it records a decision whose grounds carry the `withdrawn` caveat;
- a decision made on the source before the withdrawal stays in force unless a
  rule reopens it.

Both are compared by name, after `for` blocks and `define`s are expanded, as
C006 and C008 are. These terms are used:

- A name is **withdrawable** when some `withdraw` names it: evidence,
  `occurrence(E, N)` of it, or a reading stream through `latest(S)` or
  `reading(S, N)`. A `withdraw caveated(STATE, C)` makes the state
  withdrawable.
- A state or stream **carries** the names its `set` and `sample` values read,
  and what those carry in turn.
- A commit **reads** what its `using`, `citing` and `retaining … because`
  expressions name, and what those carry.
- A guard **asks whether a name is withdrawn** when it reads `withdrawn(E)`,
  `withdrawn(latest(S))`, `withdrawn(occurrence(E, N))`,
  `withdrawn(reading(S, N))`, `carries(…, withdrawn)` or
  `has_caveat(STATE, withdrawn)` of that name or of something that carries it.

**C010** reports a commit that reads a withdrawable name when neither the
commit's own guard and grounds, nor the guard of a `reject` on the same event,
asks whether that name is withdrawn. The warning is at the commit's rule, or at
its procedure. It names the withdrawable names and points to each `withdraw`
of them.

```caveat
evidence study from "a registry study";
evidence retraction from "the study's retraction";
state study_ok = 0;
decisions conclude limit 2;
event published;
event decide;
event retracted;
on published reveal study;
on published set study_ok = qualified(1, study);
on decide commit conclude because enough using study_ok;
on retracted reveal retraction;
on retracted withdraw study because retraction;
```

The commit of `conclude` is reported: `study_ok` carries `study`, which
`retracted` withdraws. `on decide when withdrawn(study) reject "…";` before it,
or `when not withdrawn(study)` on it, keeps it quiet.

**C011** reports a decision series that some commit reads a withdrawable name
for, when no `reopen` of the series asks about its basis, with
`rests_on_withdrawn(SERIES)`, `rests_on_withdrawn(revision(SERIES, K))` or
`in_basis(SERIES, …)`, and none runs on an event that withdraws one of those
names. A `hold` reopens nothing and does not count. The warning is at the
series' `decisions` declaration. In the program above, `conclude` is reported;

```caveat
on retracted when committed(conclude) and not reopened(conclude) and rests_on_withdrawn(conclude)
    reopen conclude because retraction;
```

keeps it quiet. An irreversible series is reported too: reopening it records
doubt without undoing it ([foreclosure](caveat-foreclosure-0.1.md)).

What these do not follow, so a warning can be wrong both ways:

- A guard through another decision, such as `when not reopened(confirm)` where
  `confirm` was reopened by the withdrawal, does not count as asking.
- A `reject` on a different event does not guard the commit, even when that
  event must come first.
- A commit's control, what its guard and grant read outside its grounds, is
  not read. Whether an irreversible commit may rest on a caveated input through
  its guard is a separate question, for the spec on control caveats.
- A procedure step's event is unknown, so only its own guard counts for C010,
  and only a basis test counts for C011 when the reopening is in a procedure.

Of the repository's 201 tracked `.cav` files, 171 load. With `--withdrawals`
they report 20 C010 in 11 files and 1 C011. Among those reviewed: in
`kit/examples/reviewer-decision/rely.cav` and the worked example's `frost.cav`,
a decision reopened by a withdrawal can be committed again on the same
withdrawn source; `kit/examples/handoff/handoff.cav` reports three such
commits; and Before the Rain's `ruling`, `limit 1`, is reported by C011 on
purpose, since the game reads `rests_on_withdrawn(ruling)` to judge the ruling
afterwards. The retracted studies example
([kit/examples/retractions](../kit/examples/retractions/README.md)) checks
clean; without its `withdrawn` guard or one of its reopen rules, it does not.

### C012 `near-miss-commitment`

**Status:** stable from 1.5.0.

Reported only with `--names`, or `runtime.check(source, { names: true })`
from a script, so every program checks, tests and exits as it did before.

It reports a `commit NAME` whose `NAME` is no declared decision series but is
one edit from one (two for a name of six or more characters, counting an
insertion, a deletion, a substitution or a swap of two neighbours as one). A
`commit` of an undeclared name is a plain commitment, so the program loads
and runs; nothing records the commit in the series, and `committed(SERIES)`
stays false. A misspelled `reopen`, `committed(…)` or binding already fails
to load, because those name a commitment that must exist; a misspelled
`commit` is the one that does not.

```caveat
decisions umbrella limit 4;
on read_forecast when latest(rain_chance) >= 50 and not committed(umbrella)
  commit umbrela because enough using latest(rain_chance);
```

The warning is at the rule, and names the series and where it is declared.
The suggestion is to write the series' name. A plain commitment whose name is
close to a series on purpose is allowed with
`# caveat check: allow near-miss-commitment` on the line above.

Of the 181 tracked `.cav` files that load, it reports none.

### C014 `caveat-2-routed-work`, C015 `caveat-2-irreversible-lineage` and C016 `caveat-2-min-max`

**Status:** from 1.10.0. The codes, the names and where each warning stands
are stable. What they report follows
[Defaults 0.1](caveat-defaults-0.1.md#affected-programs), a draft until
2.0.0; after 2.0.0 a release may report fewer programs and never more.

Reported only with `--caveat-2`, with `runtime.check(source, { caveat2: true })`
from a script, or with `caveat2: true` to the MCP tool `caveat_check`, so
every program checks, tests and exits as it did before.

Caveat 2.0 changes what a program means in three places where the program
does not say ([Defaults 0.1](caveat-defaults-0.1.md#the-two-defaults)). These
three checks report each place a program leaves unsaid, so that its author
can read it before the upgrade and write there what is meant. None is a
fault. A warning says that the two releases read the statement differently,
not that an outcome will differ: most programs that get one never reach the
case where it shows.

| Check | It reports | Where | What says it in the source |
| --- | --- | --- | --- |
| C014 | Some top-level rule starts with a route, a guard that first compares a parameter of its event with a fixed value ([Routed Work 0.1](caveat-routed-work-0.1.md#routes)), and the program does not declare `work skips other routes;`. Caveat 2 counts no work for a rule the payload routes elsewhere; Caveat 1 counts it. | Once for the program, where the first event with such a rule is declared. `related` lists every other such event, where it is declared. | `work skips other routes;` (from 1.5.0) |
| C015 | A decision series is declared `irreversible` without `strict`. Caveat 2 reads a commit's whole lineage, its guard and a `permitted by` grant included; Caveat 1 reads only its grounds ([Strict Irreversible 0.1](caveat-strict-irreversible-0.1.md#meaning)). | At each such declaration. | `irreversible strict` (from 1.4.0) |
| C016 | A statement calls `min` or `max` outside a function body: in a rule, a procedure, a binding, a define or a state's first value, a call inside another call's arguments included. Under Caveat 2 the call rests on the argument it returns, the second on a tie; under Caveat 1 on both ([Choices 0.1](caveat-choices-0.1.md#meaning)). | At each such statement, once, whichever of the two it calls and however often. | `lowest(A, B)` or `highest(A, B)` (from 1.6.0) to rest on the returned argument under both; `if(A < B, A, B)` or `if(A > B, A, B)`, or a function of the program's own around the call, to rest on both under both |

```caveat
claim refund_warranted;
evidence order_record from "the order system";
evidence desk_note from "a note from the desk";
readings quoted from order_record limit 4;
readings noted from desk_note limit 4;
decisions payout limit 1 irreversible;
state owed = 0 min 0 max 500;
event quote amount min 0 max 500, desk min 0 max 3;
event pay;
on quote when desk == 1 sample quoted = amount supports refund_warranted;
on quote when desk == 2 sample noted = amount supports refund_warranted;
on quote when has_sample(quoted) and has_sample(noted)
  set owed = min(latest(quoted), latest(noted));
on pay when owed > 0 commit payout because enough using owed;
```

`caveat check refund.cav` reports no warnings. `caveat check --caveat-2
refund.cav` reports three, each followed by its suggestion:

```text
refund.cav:6:1: warning C015 caveat-2-irreversible-lineage: the irreversible series `payout` is declared without `strict`: under Caveat 2's defaults a commit of it reads its whole lineage, its guard and a `permitted by` grant included, where under Caveat 1's it reads only its grounds
refund.cav:8:1: warning C014 caveat-2-routed-work: 2 of the 3 rules on `quote` start with a route, a guard that first compares the event's `desk` with a fixed value, and the program does not declare `work skips other routes;`: under Caveat 2's defaults an event counts no work for the rules its payload routes elsewhere, where under Caveat 1's it counts them toward its work limit
refund.cav:12:1: warning C016 caveat-2-min-max: this statement calls `min` outside a function body: under Caveat 2's defaults the call rests on the argument it returns, the second on a tie, where under Caveat 1's it rests on both
```

Each suggestion says when an outcome can differ, what to write to have
Caveat 2's reading in 1.x too, and that a session restored from a 1.x save
keeps the reading it was made under.

**The three are the loader's own answer.** The check loads the program once
more as Caveat 2's defaults read it, takes what that load found, and drops
it. No event reaches that session, nothing saves it and no host gets it, so
this is no way to open a session under Caveat 2's defaults in 1.x. It follows
that:

- a program that gets none of the three is one both defaults read alike. It
  gives the same outcomes, views and saves, to the byte, under either, and
  needs nothing for the upgrade;
- a program that gets one can differ only as Defaults 0.1 lists under
  ["What differs for an affected program"](caveat-defaults-0.1.md#what-differs-for-an-affected-program),
  and a session opened under Caveat 2's defaults names them in its saves
  ([the marker](caveat-defaults-0.1.md#the-marker)).

C014 reads the routes the loader compiles. So it counts each copy of a
routed block's rule, a rule in a plain block that selects its member by
hand, and a route that a define names, and it does not count a guard whose
first term is something else, a `true` included. It is one warning for the
program because one statement answers it for every event.

C016 reads each statement as the loader expands it. A define that calls
`min` is reported where it is written, and a rule that only reads the define
is not. A function body is not reported, nor is a call of the function: what
a function's arguments rest on is taken whole where it is called. Naming
`min` or `max` as a fold's reducer is no call. `lowest`, `highest`, `choose`,
`if` and `clamp` are read alike under both and are not reported.

For a statement written inside a `for` block, C015 follows the rule above:
each series the block declares gets its own warning where the block writes
the declaration. C016 reports a statement of a block once, whatever the
number of its copies. C014 reports an event a block declares where the block
writes its declaration.

Editing the source changes its identity, and a save restores only onto the
exact source it was made under
([Compatibility](../docs/COMPATIBILITY.md#saves-archives-and-source)). A
program with sessions that must go on can stay as it is: its saves keep the
1.x reading under every later release. One that has been read and is meant
as written is allowed where it stands, by code or by name:

```caveat
# caveat check: allow caveat-2-irreversible-lineage
decisions payout limit 1 irreversible;
```

`caveat check --strict --caveat-2` then exits 1 until every place is either
said in the source or allowed.

On 2026-12-20, of the repository's 233 tracked `.cav` files, 202 load as
single-file programs. With `--caveat-2`, 77 of them get at least one of the
three, the same 77 the [defaults sweep](caveat-defaults-0.1.md#implementation)
finds affected: C014 in 67 programs, C015 in 3 (11 series) and C016 in 32 (96
statements). `runtime/tests/check.rs` holds the check and the runtime to the
same answer for every one of them.

## Allowing a pattern on purpose

A comment on the line directly above the statement a warning is about
silences that warning:

```caveat
# caveat check: allow no-reopening-path
decisions season_plan limit 1;
```

After the comment marker come the words `caveat check: allow`, then the
checks by code or name, separated by commas or spaces. Each of those words
stands alone, separated by whitespace, so `allowance C002` and `allow,C002`
are not the directive. `//` comments work the same way. Only the line directly
above counts, and only a check the comment names is silenced. A silenced
warning is still reported, as allowed, so nothing is hidden. `--strict`
ignores it.

## The report

`--json` prints:

```json
{
  "schema": "caveat-check/0.1",
  "program": "instruments.cav",
  "loads": true,
  "strict": false,
  "diagnostics": [
    {
      "code": "C001",
      "name": "repeated-rules",
      "severity": "warning",
      "line": 12,
      "column": 1,
      "message": "the 2 rules on `drone_read` repeat the rules on `probe_read` (line 10), with `aerial` for `soil`",
      "suggestion": "If both events should keep following the same rules, …",
      "related": [{ "line": 10, "column": 1, "note": "the rules on `probe_read`" }]
    }
  ],
  "suppressed": []
}
```

`suppressed` holds silenced warnings, in the same form. A program that does not
load gives `{"schema": "caveat-check/0.1", "program": …, "loads": false,
"error": …}`. Messages and suggestions are text for people and may change;
codes, names, locations and the fields above are stable. From a script,
`runtime.check(source)` in `caveat-lang/session` returns the same report
without `program`, `loads` and `strict`, and
`runtime.check(source, { unused: true })` the report with C007. It throws a `CaveatError` of kind
`load` for a program that does not load. `{ records: true }` adds C008, and
`{ records: true, save }`, with a save's text, C009. `{ withdrawals: true }`
adds C010 and C011, `{ names: true }` C012, and `{ caveat2: true }` (from
1.10.0) C014, C015 and C016. The Python package's `check` takes the same as
keywords: `unused`, `records`, `save` and, from 1.10.0, `caveat_2`. The MCP
tool `caveat_check` gives the report as the command prints it, for the checks
that need no option and, from 1.10.0 with `caveat2: true`, for C014, C015 and
C016 as well.

## Changes

- 2026-12-20 (1.10, draft): C014 `caveat-2-routed-work`, C015
  `caveat-2-irreversible-lineage` and C016 `caveat-2-min-max` with
  `--caveat-2`, `{ caveat2: true }` or Python's `caveat_2=True`. Caveat 2.0
  changes three defaults, and nothing told an author which lines of a program
  they touch: the runtime knew only whether a program was affected at all.
  The three report each place, from the loader's own answer, so a program
  that gets none reads the same under both releases. All are asked for, so
  every program checks, tests and exits exactly as it did before. Tests:
  `runtime/tests/check.rs`, `kit/test/check.test.mjs`,
  `python/tests/test_session.py`. The MCP tool `caveat_check` takes
  `caveat2` for the same three (`kit/test/authoring.test.mjs`,
  `kit/test/mcp.test.mjs`).
- 2026-11-14 (D097): `runtime.check` and the Python package's `check` refuse
  a bundle before they restore a save given with it, as the command and the
  runtime's own check do. They restored the save first, so an unmarked save of
  a bundle whose history needs its module binding reading named
  ([Save 0.1](caveat-save-0.1.md#module-binding-interpretation)) asked for
  `moduleBindings`, which check does not take, and a bundle that only 1.2.0 to
  1.4.1 loaded got the fresh load's error. A bundle given with a save now gets
  the bundle refusal whatever the save holds. Tests:
  `kit/test/check.test.mjs`, `python/tests/test_session.py`.
- 2026-10-26 (1.5, draft): C012 `near-miss-commitment` with `--names` or
  `{ names: true }`. A newcomer's `commit umbrela`, beside `decisions umbrella`,
  loaded, ran, passed `check --unused --strict` and left the advice at "No
  decision yet", with nothing reporting why. It is asked for, so every program
  checks, tests and exits exactly as it did under 1.3.


- 2026-10-26 (1.5, draft): C010 `commit-on-withdrawable` and C011
  `withdrawal-not-reopened` with `--withdrawals` or `{ withdrawals: true }`.
  Writing the retracted studies example by hand, the first draft committed a
  new decision on a retracted study, and nothing reported it; a decision with
  no reopen rule would also have stayed in force silently. Both are asked for,
  so every program checks, tests and exits exactly as it did before.
- 2026-10-18 (1.1, draft): C008 `record-reads-late-caveat` with `--records`
  or `{ records: true }`, and C009 `save-lacks-late-caveat` with `--save` as
  well, the detector [Caveat Sources 0.1](caveat-caveat-sources-0.1.md)
  promises for D015. C008 reports where a program reads a decision's record
  that a later `qualify` can reach; C009 reports the values a save holds
  without such a caveat, as a 1.0.x runtime saved them. Both are asked for,
  so every program checks, tests and exits exactly as it did under 1.0.
- 2026-10-17 (1.1): C007 `unused-declaration`, reported only with `--unused`
  or `{ unused: true }` (issue #219). An agent's program kept a claim after a
  rewrite that nothing revealed, sampled or cited, and `check` printed "no
  warnings". Since C007 is asked for, every program checks, tests and exits
  exactly as it did under 1.0.
- 2026-10-05 (rc.15): C006 `citation-unreachable`, advisory. Round 7's C2 and
  C3 authors each wrote, at CR16, a journal binding that cites a state its
  text never reads, and each first run was refused at dispatch as
  `evaluation/ungrounded_citation`. C006 reports both at that binding. No
  repository program reports it. A program that checked clean before may now
  warn, and fail with `--strict`. `caveat test` now runs this check before
  the first scenario ([Scenarios 0.1](caveat-scenarios-0.1.md)).

- C003 `unrouted-member-rule`. In a study of the agent ledger, each of its 31
  member rules was written again without its selection, one at a time. Every
  such program loaded and checked clean. C003 reports all 31. In the
  repository's programs it reports only two rules in Trail Rescue, which reset
  every tunnel's tallies on each observation on purpose. They carry no allow
  comment, because the Trail Rescue dispatch audit pins that file byte for
  byte. A program that checked clean before may now warn, and fail with
  `--strict`.
- C004 `shifted-member-index`. A plain block that selects its member with
  `target == $index` acts for another member when an entity of its kind that
  a `for` block declares comes before a top-level member, as in the example
  above, and nothing reported it. In an evaluation of 23 programs, C004
  reports each of the 6 in which a member's copy acts for another member,
  and none of the 17 others: those in which every such entity comes after the
  top-level members, those that select by name, and those in which the
  declared entity only gets no copy. Of 14 more, from its review, it reports
  each of the 11 in which a copy that selects by `$index` acts for another
  member, one through `define $p_slot = $index;` and one allowed by its
  comment, and none of the 3 in which every copy acts for its own member, one
  through `$index + 1`. No program in the repository declares an entity in a
  `for` block, so none of them warns. A program that checked clean before may
  now warn, and fail with `--strict`.
- 2026-09-29: C003 counts a chain of `or` every disjunct of which is a
  selection as routing. Before, a comparison under `or` never counted. A rule
  that selects its member by either of two parameters of the kind, such as
  `(first == $index or second == $index)` on a hold that presents two
  exhibits, was reported for every member, and the allow comment the
  suggestion offered, for a rule that should run for every member, did not
  fit it. In Before the Rain, a game written in Caveat outside this
  repository, C003 reported each of the 5 rules on `hold` in its exhibit
  block for each of its 7 exhibits, 35 warnings, and nothing else. It now
  checks clean, with no C004. A chain of `or` with any disjunct that is not a
  selection is still reported. Dropping `routed by P` from a block with a
  rule guarded by `P == $index or Q == $index` is no longer reported
  ([routed repetition](caveat-routed-repetition-0.1.md) section 8). C004
  checks every comparison of P with an E that reads `$index`: each top-level
  conjunct that is one, and each disjunct that is one in a chain of `or` of
  selections, in whatever order they are written. It checks such a chain
  even where C003 does not need it, because another conjunct selects the
  member or the rule is on the member's own event. Before, it checked only
  the first top-level conjunct that was one, and no chain of `or`. Every C004
  reported before is reported now, and the same P compared with the same
  number twice in one copy is reported once. Of the repository's 106 `.cav`
  files, the 80 that load report exactly what they did before, 7 C001 and 4
  C003 warnings: none selects a member under `or`, and none declares an
  entity in a `for` block. A program that warned before may now check clean.
  A program that checked clean before may now warn, and fail with `--strict`,
  where a comparison that C004 did not read selects by a shifted `$index`.
  With north declared in a block before east and south, each of these rules
  got no C004 before, and now gets it for east and for south.
  `via == $index + 1 and from == $index` gets it on `from`; with its
  conjuncts swapped, it already did. `from == $index or to == $index` gets it
  on `from` and on `to`. It got C003 instead, or nothing where it was allowed
  on purpose. `to == to.$p and (from == $index or to == $index)` gets it on
  `from` and on `to`. It got nothing: C003 found its selection in
  `to == to.$p`. `from == $index or to == $index` on the member's own event,
  such as `on $p_move`, gets it on `from` and on `to`. It got nothing: C003
  does not check a rule on the member's own event. A rule that got C004
  before may get more: `from == $index and to == $index` got it on `from`,
  and now gets it on `to` as well.
