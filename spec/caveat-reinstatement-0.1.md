# CAVEAT Reinstatement 0.1 — standing behind withdrawn evidence again

**Status:** stable from 1.9.0 under the [compatibility commitment](../docs/COMPATIBILITY.md); drafted for 1.5. It adds to
[Withdrawal 0.1](caveat-withdrawal-0.1.md),
[Renewal 0.1](caveat-renewal-0.1.md) and
[In Basis 0.1](caveat-in-basis-0.1.md); it changes no program that loads without `reinstate`.

A withdrawal can itself turn out to be wrong. A data source is found
unreliable, and every study built on it is withdrawn. A later audit clears
part of the source, and two of those studies are sound after all. A test
result is withdrawn as run against the wrong configuration, and the
configuration turns out to have been right.
[Withdrawal 0.1](caveat-withdrawal-0.1.md) lists "undoing a withdrawal" under
"Not in this profile", and nothing else in the language does it. A withdrawal
record is permanent, and `withdrawn` is the one caveat that
[`unqualify`](caveat-take-back-0.1.md) may not take back.

Authors work around it today in three ways, and each one costs something:

1. **A second piece of evidence for the same observation.** The author
   declares `p14_verified` next to `p14` and changes every formula to
   `if(withdrawn(p14), if(observed(p14_verified), qualified(1, p14_verified), 0), qualified(1, p14))`.
   The observation now has two names. Its claim relation (`supports harm`)
   and any caveats added to the first name have to be copied by hand.
   Every rule that reads the evidence must know about both names.
2. **Renewal.** The author declares `renewable p14 limit 2` and sends
   `renew p14` followed by `reveal p14 supports harm`. The new occurrence is
   clean, but renewal means a *new* source, so caveats added by `qualify`
   (an expression of concern, for example) are dropped. Nothing records why
   the evidence came back. The program has to be edited to declare
   `renewable` before the first withdrawal, and a save binds its exact
   source, so a session already running cannot gain it.
3. **A new decision that ignores the withdrawal.** The author changes the
   formula so it reads the evidence whether or not it is withdrawn. The
   answer is right, but every value read from the evidence keeps
   `withdrawn`, and `explain` lists a withdrawn report as a reason for an
   answer that is meant to rest on it soundly.

All three need hand-written rules to reopen the decisions that were made
while the evidence was out. None of them records the reason in a place that
`explain`, a save or `rests_on_withdrawn` can see. This profile adds one effect:

```caveat
claim harm;
caveat concern consequence material;
evidence p14 from "P14 cohort: liver injury HR 1.9";
evidence corvane_finding from "the journal: Corvane data not to be relied on";
evidence corvane_audit from "audit: the 2019-2021 Corvane extract is sound";
decisions liver_signal limit 8;
event read;
event finding;
event worry;
event audit;
event decide;
on read reveal p14 supports harm;
on finding reveal corvane_finding;
on finding withdraw p14 because corvane_finding;
on worry qualify p14 with concern;
on audit reveal corvane_audit;
on audit reinstate p14 because corvane_audit;
on audit when committed(liver_signal) and not reopened(liver_signal)
    and in_basis(liver_signal, occurrence(p14, 1))
    reopen liver_signal because corvane_audit;
on decide commit liver_signal because enough
    using if(withdrawn(p14), qualified(0, p14), qualified(1, p14));
```

After `read, worry, finding, decide, audit, decide`, `liver_signal@1` is 0
and rests on the withdrawn `p14` (the first occurrence of declared evidence is
the evidence itself, not `p14@1`, as in [Renewal 0.1](caveat-renewal-0.1.md);
`occurrence(p14, 1)` names it). `liver_signal@2` is 1 and rests on
`p14@2` and `corvane_audit`. It carries `concern`, because the expression
of concern was about the study, and the study is what came back. Because line
63 checks `occurrence(p14, 1)`, that rule matches only the first round trip;
a program expecting repeated withdraw-and-reinstate cycles matches the relevant
occurrence, a round-trip counter, or `reinstated(p14)` on its reopen rule.
`explain` prints:

```text
  p14 supports harm  caveats: concern, withdrawn  withdrawn at #3 because corvane_finding
  p14@2 supports harm  caveats: concern  reinstated at #5 because corvane_audit
```

## Syntax

```text
reinstate EVIDENCE because EVIDENCE;        -- an effect, in a rule or procedure step
reinstated(EVIDENCE)                         -- a predicate
```

The target is declared evidence, renewable or not. It may not be a reading
stream's template, and `reinstate latest(STREAM)` does not load (see "Not in
this profile"). The reason is declared evidence.

`reinstate` is read only at the start of an effect. Today a rule whose effect
starts with it does not load ("rule requires set, reveal, examine, commit,
reopen, emit, sample, call, or reject effect"), so no program that loads
changes. An event, state or evidence named `reinstate` keeps loading, and so
does `on reinstate reinstate p14 because audit;`. The predicate
`reinstated(…)` is an unknown source function today, and a program that
defines `fn reinstated` keeps its function, as with `grounds_of`
([Grounds Of 0.1](caveat-grounds-of-0.1.md)).

## What `reinstate` does

When the effect runs, it resolves the target to its current occurrence and
the reason to its current occurrence. The reason must be observed, or the
event is refused as `evaluation/unobserved_evidence`, as `withdraw` is.

- **Not withdrawn: nothing happens.** If the target's current occurrence is
  not withdrawn, the effect does nothing and reports nothing, as
  withdrawing evidence that is already withdrawn does nothing. So
  reinstating twice is harmless, and an author needs no guard against it.
- **A withdrawn reason is refused.** If the reason is itself withdrawn, the
  event is refused as `evaluation/withdrawn_reason`, a new code. A
  reinstatement resting on a reason no longer stood behind would bring the
  evidence back already in doubt, and no later state would show why.

Otherwise, as part of the event's transaction:

1. **A new occurrence.** The target gains a new occurrence `E@k+1`, numbered
   after its latest one (the first occurrence is `E` itself, so the first
   reinstatement makes `E@2`, then `E@3`). It is the current occurrence from
   then on, as after a `renew`, and every rule and binding that names the
   evidence means it.
2. **The same observation, observed now.** The new occurrence is observed at
   once, at this event. It takes each distinct claim relation of the withdrawn
   occurrence (`supports` or `opposes` and its claim) once, in the original
   order. It also takes every live caveat on that occurrence except
   `withdrawn`: declared caveats and those a `qualify` added. This is where
   reinstatement differs from renewal. A renewal is a new source and
   inherits only declared caveats. A reinstatement is the same observation
   stood behind again, so what was learned about it still holds.
3. **Grounded on its reason.** A value read from the new occurrence carries
   the reason in its grounds. `qualified(1, p14)` after the reinstatement
   rests on `p14@2` and `corvane_audit`. If the reason is later withdrawn,
   every value read from `p14@2` carries `withdrawn`, and
   `rests_on_withdrawn(D)` is true for a decision made on it. The evidence
   is not withdrawn by that: `withdrawn(p14)` stays false until a program
   withdraws `p14` again. A program that wants both writes
   `withdraw p14 because …` in the same rule.
4. **A record.** The session's `reinstatements` gains
   `{evidence, occurrence, because, sequence, event}` (plus `agent` when the
   event names one, per [Agents 0.1](caveat-agents-0.1.md)).
5. **Nothing recorded changes.** The withdrawn occurrence keeps its
   withdrawal, its relations and its caveats. Every decision made on it, or
   made while it was out, keeps its frozen basis, grounds and caveats. The
   journal is unchanged.

It is reported in `effects` as
`{"kind": "reinstate", "evidence", "occurrence", "because"}`.

### A spent confirmation stays spent

For [one-use retention reasons](caveat-untrusted-sources-0.1.md), all
reinstatements since the last `renew` refer to the same confirmation. If a
commitment spent `user_ok`, then withdrawing and reinstating it as
`user_ok@2` still leaves a second `because once user_ok` refused with
`evaluation/reason_spent`. If the confirmation was unspent, it keeps its
one use. Only a fresh confirmation recorded with `renew` and `reveal`
starts another use. The original commitment keeps its exact reason.

### Nothing reopens by itself

As with withdrawal, a program states what a reinstatement means for its
decisions. The decisions made while the evidence was out are usually the
ones to reopen. They read the withdrawn occurrence, and
`in_basis(D, occurrence(E, N))` ([In Basis 0.1](caveat-in-basis-0.1.md))
finds them by that occurrence. The example above uses it.

### Decisions after reinstatement: three stances

When evidence behind an already-reopened decision is withdrawn and then
reinstated, a policy has three distinct options — two authored, one forbidden
by Caveat's invariants:

1. **Auto-re-commit a new revision (authored).** On the clearing event, the
   program runs `reinstate` and immediately commits `D@k+1` (appropriate when
   policy trusts the audit alone). `D@k` stays reopened with its frozen basis;
   `D@k+1` carries both `E@m` and `reason` in its grounds (plus any inherited
   caveats), so withdrawing `reason` later still trips `rests_on_withdrawn(D)`.
2. **Require a fresh gate (authored).** On the clearing event, the program runs
   `reinstate` and leaves `D@k` reopened (or reopens a decision made while `E`
   was out) until a separate approval or decision event commits `D@k+1`.
3. **Never auto-resurrect the old revision (forbidden).** The runtime never
   flips `D@k` back to `in force` in place. Doing so would break `D@k`'s frozen
   basis and hide its new dependence on `reason`, leaving `D@k` silently in
   force if `reason` were later withdrawn.

A runnable comparison of stances 1 and 2 on today's runtime (using `renewable`
and explicit re-qualification to approximate `reinstate` before any runtime
change) lives in
[`experiments/reinstatement-prototype/`](../experiments/reinstatement-prototype/README.md).

### Interaction with Evidence Triggers 0.1

Under [Evidence Triggers 0.1](caveat-evidence-triggers-0.1.md), a series may
declare `reopened by any evidence supporting|opposing|on CLAIM`, which fires on
a first-time `reveal` with a matching stance (including a `renew`ed occurrence
when revealed). A `reinstate` is **not** a `reveal` and does **not** fire
evidence triggers automatically, even though it observes `E@k+1` and carries
forward the withdrawn occurrence's stance. That keeps "Nothing reopens by
itself" consistent with withdrawal and lets the author choose which decisions
reopen on reinstatement (see Question 4 below).

### Limit

A target that is declared `renewable … limit N` shares that limit: a
reinstatement is an occurrence, and one past the limit refuses the event as
`limit/renewal_limit`, as `renew` does. A target declared `renewable … window N`
likewise shares its window with `reinstate`. As in
[Renewal 0.1](caveat-renewal-0.1.md), a `reinstate` that would create a name
already declared as evidence, a claim, a caveat or a commitment (such as
`foo@2` beside `foo`) is refused as `limit/renewal_limit`. Evidence that is not
renewable may be reinstated up to 16 times. Each reinstatement needs a
withdrawal before it, so the limit counts real round trips, not repeats.

## Predicates

- `reinstated(E)` is true when E's current occurrence was made by a
  reinstatement. It carries the reinstatement's reason as its evidence, as
  `withdrawn(E)` carries the withdrawal's reason. Its lineage also includes
  the occurrence's observation guards, including a later stance. Guards
  contribute to lineage alone. When a reinstated occurrence is itself a
  withdrawal reason, the same distinction applies through the reason chain.
- `withdrawn(E)` reads the current occurrence, so it is false after a
  reinstatement. `withdrawn(occurrence(E, 1))` is still true.
- `rests_on_withdrawn(D)` is unchanged. It is true for a decision made on the
  withdrawn occurrence and false for one made only on the reinstated one,
  unless the reinstatement's reason is later withdrawn (step 3).

## Check

`caveat check` gains no rule. C002 `no-reopening-path` still reports a
series nothing reopens. A program that reinstates evidence and has no rule
that reopens on its reason gets no warning, because whether a decision made
without the evidence must be decided again is the author's call.

## Snapshot, save and explain

The snapshot lists `reinstatements`, in the order the session made them. A save holds
the same list and leaves it out when it is empty, so a save made before this
profile restores with none, byte for byte. Restoring refuses a list that:

- names unknown evidence, or an occurrence the save does not hold;
- reinstates an occurrence whose predecessor has no withdrawal record;
- gives a reason that nothing observes, or one withdrawn before the
  reinstatement's sequence;
- is dated after the save's own sequence, or to an undeclared event;
- disagrees with the graph: every reinstated occurrence needs the relations
  and caveats step 2 gives it, and no others;
- appears in a program that has no `reinstate` effect.

Like every restore check, these ask what the program could have written, not
what a session did ([host trust boundary](caveat-save-0.1.md#host-trust-boundary)).
A reinstatement whose event reaches a matching `reinstate` restores whether
or not that rule's guard held, since a save carries no guard values.

`explain` reports and their brief projections record
`reinstated_as: E@k+1` on the withdrawn occurrence alongside the
reinstatement record on `E@k+1` (omitted when absent so reports of programs
without `reinstate` stay unchanged), letting reviewers distinguish "still
retracted" from "cleared, awaiting a fresh decision".

From 1.10.0 the undo list ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md),
section 3) does the same: a withdrawal record of a reinstated occurrence
carries `reinstated`, the reinstatement record of `E@k+1`, in `withdrawals`
and in each listed revision's `withdrawn`. The revision stays listed with
its status, as its basis is frozen on the withdrawn occurrence.

## Not in this profile

- **Withdrawn readings.** `reinstate latest(STREAM)` does not load. A
  reading is one sample, and the way to stand behind a value again is a new
  sample, which [Withdrawal 0.1](caveat-withdrawal-0.1.md) already keeps
  free of `withdrawn`.
- **Judging the reason.** Whether an audit is good enough, or whether a
  retracted paper may ever come back, is the program's policy, written as a
  guard: `on audit when observed(p14_retraction) reject "A retracted paper stays out.";`.
  A guard governs what a session does. Restore does not re-run it, so a
  host that accepts saves from others keeps them intact or signs them
  ([host trust boundary](caveat-save-0.1.md#host-trust-boundary)).
- **Withdrawn decisions.** A decision is not withdrawn or reinstated. A
  program reopens it, the undo list
  ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md), section 3) lists
  every revision made on withdrawn evidence, and what became of one is its
  outcome ([Outcomes 0.1](caveat-outcomes-0.1.md)). Reversible foreclosure
  ([Foreclosure 0.2](caveat-foreclosure-0.2.md)) is about a decision ruling
  options out, not about evidence. None of these covers this profile, and
  this profile covers none of them.
- **A whole source.** `withdraw every` ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md))
  withdraws everything a source said. Reinstating names one piece of evidence
  at a time, because a partial clearance is the usual case: an audit clears
  one extract of a source and not the rest.

## Invariants kept

- A withdrawal record is never removed or changed (Withdrawal 0.1, step 3).
- `withdrawn` is never taken off an occurrence. A reinstatement makes a new
  occurrence instead.
- A decision keeps the basis, grounds and caveats it was made on.
- Provenance stays true within a session: a value read from the reinstated
  evidence names the occurrence it read and the reason it came back. A
  restored save is held to what the program could have written, not to what
  happened ([host trust boundary](caveat-save-0.1.md#host-trust-boundary)).

## Implementation and checks

- The runtime, the snapshot and save, View 0.2 and the kit types, as for
  [Take-back 0.1](caveat-take-back-0.1.md).
- A Lean step beside the withdrawal and take-back steps, with the invariants
  above as theorems.
- A corpus sweep that confirms no tracked program changes, and a save sweep
  over all tracked programs that gives the same digest before and after.
- Scenario cases named after this profile: reinstate and decide; reinstate
  something not withdrawn; a withdrawn reason; withdraw the reason after a
  reinstatement; withdraw, reinstate and withdraw again; the limit.
- The kit reference, the authoring guide and the VS Code grammar name the
  effect and the predicate.

## Owner decisions

All four open questions were settled by the owner on 2026-12-18 as the
recommended defaults implemented above:

1. **Inherit added caveats (step 2):** yes (live caveats added by `qualify` are
   inherited alongside declared caveats, minus `withdrawn`, honoring live
   take-backs).
2. **Refusal code for a withdrawn reason:** `evaluation/withdrawn_reason`.
3. **Limit for evidence that is not renewable:** 16 (`E` plus `E@2`..`E@17`;
   the 17th refuses `limit/renewal_limit`). Renewable targets share their
   declared `limit N` / `window N`.
4. **Interaction with Evidence Triggers 0.1:** `reinstate` is not a `reveal`
   and fires no `reopened by any evidence …` trigger.

## Changes

- 2026-12-18: implemented in the runtime, Lean model (`proofs/lean/Caveat/Late.lean`),
  View 0.2, kit (`session`, `explain`, `dependents`, `archive`, brief report),
  Python mirror, docs and VS Code grammar. Corrected line 66 of the opening
  example from `if(withdrawn(p14), 0, …)` to `if(withdrawn(p14), qualified(0, p14), …)`:
  `withdrawn(p14)` carries the withdrawal reason (`corvane_finding`), not `p14`,
  so `qualified(0, p14)` is what puts `occurrence(p14, 1)` into `liver_signal@1`'s
  basis for `in_basis(liver_signal, occurrence(p14, 1))`.
- 2026-12-19: from 1.10.0 the undo list names a reinstatement on the
  withdrawal it clears (`reinstated`), in the kit and the Python mirror.
- 2026-12-19: wording only. Said that restore checks a reinstatement against
  what the program could have written, not against its guard, and that
  provenance stays true within a session. The runtime is unchanged; the test
  `a_possible_reinstatement_restores_without_proof_its_guard_held` pins it.
- 2026-12-19: "Not in this profile" named undoing a decision's revision as a
  pending item. It is not pending: the undo list (1.4.0) and outcomes
  (1.3.0) already cover it, and the bullet now points to them.
