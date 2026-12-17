# Reinstatement 0.1 — policy-stance prototype

Runnable comparison accompanying the draft
[Reinstatement 0.1](../../spec/caveat-reinstatement-0.1.md) specification. It
makes **no** changes to `runtime/`; instead it approximates
`reinstate p14 because corvane_audit` on today's runtime so the two authored
decision stances can be compared side by side before choosing runtime
semantics.

## Three stances compared

1. **Auto-re-commit a new revision (`auto_signal`).** When `audit` clears `p14`,
   `auto_signal@1` stays reopened with its frozen basis `{p14, concern}` and
   `auto_signal@2` is committed immediately on `{p14@2, corvane_audit}` with
   caveat `concern`.
2. **Require a fresh gate (`gated_signal`).** When `audit` clears `p14`,
   `gated_signal@1` stays reopened (`reopened: cleared, awaiting approval`)
   until a separate `approve` event commits `gated_signal@2` on
   `{p14@2, corvane_audit}` with caveat `concern`.
3. **Never auto-resurrect the old revision (not implemented — forbidden).**
   Flipping `@1` back to `in force` in place would hide its new dependence on
   `corvane_audit`. In step `retract_audit` below, withdrawing `corvane_audit`
   catches **both** `auto_signal@2` and `gated_signal@2` via
   `rests_on_withdrawn` and `undoList` precisely because `@2` recorded
   `corvane_audit` in its grounds.

## S01 timeline summary

| After event | `auto_signal` | `gated_signal` | `undoList` revisions |
| --- | --- | --- | --- |
| `decide` | `@1` in force (`p14`, `concern`) | `@1` in force (`p14`, `concern`) | none |
| `finding` | `@1` reopened (`p14` withdrawn) | `@1` reopened (`p14` withdrawn) | `auto_signal@1`, `gated_signal@1` |
| `audit` | `@2` in force (`p14@2`, `corvane_audit`, `concern`); `@1` superseded | `@1` reopened (`cleared, awaiting approval`) | `auto_signal@1`, `gated_signal@1` |
| `approve` | `@2` in force | `@2` in force (`p14@2`, `corvane_audit`, `concern`); `@1` superseded | `auto_signal@1`, `gated_signal@1` |
| `retract_audit` | `@2` reopened (`corvane_audit` withdrawn) | `@2` reopened (`corvane_audit` withdrawn) | `auto_signal@1`, `auto_signal@2`, `gated_signal@1`, `gated_signal@2` |

`decide` is **initial-only**: once either series has been committed (or once
`corvane_finding` has been observed), calling `decide` again is rejected so
neither series can bypass an audit or `approve` gate after reopening (covered
by `S04`, where `decide` after `retract_audit` leaves both `@2` revisions
reopened, and only a fresh `audit` renewing `corvane_audit@2` lets
`auto_signal@3` commit and `approve` commit `gated_signal@3`).

## Run

```sh
node kit/bin/caveat.mjs validate experiments/reinstatement-prototype/reinstatement_comparison.cav
node kit/bin/caveat.mjs check --strict experiments/reinstatement-prototype/reinstatement_comparison.cav
node kit/bin/caveat.mjs test experiments/reinstatement-prototype/reinstatement_comparison.scenarios.json
node experiments/reinstatement-prototype/run.mjs --check
```

## Where the workaround falls short of `reinstate`

1. **Upfront declaration.** `p14` must be declared `renewable p14 limit 16`
   before the first save; an existing session cannot add it because saves bind
   exact source.
2. **Manual caveat carryover and reason grounding.** `renew` drops caveats added
   by `qualify` (such as `concern`), so the prototype maintains `state had_concern`
   and re-runs `qualify p14 with concern`, and manually wraps `corvane_audit`
   into every `using qualified(qualified(1, p14), corvane_audit)` expression.
3. **No reinstatement record or predicate.** Snapshots, saves, and `explain`
   contain no `reinstatements` entry linking `p14` to `p14@2`, and the program
   cannot write `reinstated(p14)`.

Note on lineage caveats (D026): because the commit guards on `audit` and
`approve` read `committed(…)` / `reopened(…)` against the reopened `@1`
revision, `@2`'s **lineage** retains `withdrawn` from the earlier reopening
even though `@2`'s frozen **grounds** hold only `{p14@2, corvane_audit}` with
caveat `concern` (so `rests_on_withdrawn` is false on `@2` until
`retract_audit` withdraws `corvane_audit`).
