// Programs whose saves a reviewed fix changed on purpose. Each must still
// give the same refusals and fatal outcomes as rc.15; only its save and
// restore digest may differ. D014 (experiments/agent-decisions/README.md):
// a late `qualify` reaches a guard's stored record, so values read through it
// carry the caveat; it adds caveats and changes no outcome. D015 (Caveat
// Sources 0.1): a value read through a record reads the evidence the record
// lists live, so it gains a later `qualify` of that evidence; it too only adds
// caveats (experiments/caveat-sources-sweep/). Windowed programs either
// changes are absent: their sweep compares outcomes only, which match. D020
// changes no gated program's save. D026 (Withdrawal 0.1, step 2): a value read
// through `committed`, `reopened` or `in_basis` reads the evidence the basis
// lists as it stands now, so it gains a later withdrawal of it; it only adds
// the `withdrawn` caveat and changes no refusal or fatal outcome
// (experiments/d026-sweep/).
export const reviewedSaveChanges = new Set([
  'caveatism/canon/archive.cav',
  'docs/tutorials/agent-undo-list/hello.cav',
  // D026: Mr. Caveat's Is It Dark Out? withdraws each look and reopens
  // go_out through `rests_on_withdrawn`, so its lineage gains `withdrawn`.
  // The first sweep (PR #631) gave rc.15 and current the same 1,200 saves,
  // 148 refusals and no fatal outcome; only the digest differed.
  'examples/mr-caveat/is_it_dark_out.cav',
  'experiments/agent-adoption/v1/evaluator/gold-tracker.cav',
  'experiments/agent-adoption/v1/results/2026-10-02/A01/submission/first.cav',
  'experiments/agent-adoption/v1/results/2026-10-02/A01/submission/tracker.cav',
  'experiments/agent-adoption/v1/results/2026-10-02/A02/submission/first.cav',
  'experiments/agent-adoption/v1/results/2026-10-02/A02/submission/tracker.cav',
  'experiments/agent-adoption/v1/results/2026-10-02/A03/submission/tracker.cav',
  'experiments/agent-authoring/rc7/trial01/final/task.cav',
  'experiments/agent-authoring/rc7/trial01/first/task.cav',
  'experiments/agent-authoring/v1/runs/B1/candidate.cav',
  'experiments/agent-authoring/v1/runs/B1/final.cav',
  'experiments/agent-authoring/v1/runs/B1/versions/02.cav',
  'experiments/agent-authoring/v1/runs/B2/candidate.cav',
  'experiments/agent-authoring/v1/runs/B2/final.cav',
  'experiments/agent-authoring/v1/runs/B2/versions/02.cav',
  'experiments/agent-authoring/v2/runs/B1/candidate.cav',
  'experiments/agent-authoring/v2/runs/B1/final.cav',
  'experiments/agent-authoring/v2/runs/B1/versions/01.cav',
  'experiments/agent-authoring/v2/runs/B2/candidate.cav',
  'experiments/agent-authoring/v2/runs/B2/final.cav',
  'experiments/agent-authoring/v2/runs/B2/versions/02.cav',
  'experiments/agent-decisions/001-departure-reason-mechanism/decision.cav',
  'experiments/agent-decisions/001-departure-reason-mechanism/ledger-item4.cav',
  'experiments/agent-decisions/retest-rc19/d001-undeclared.cav',
  'experiments/agent-ledger/ledger-identifiers.cav',
  // D026: reopening on corrected rights/grants/format adds the withdrawn
  // caveat to predicate/decision lineage, not to frozen authorizing grounds.
  // The fixture-local compare-published.mjs checks rc.15 vs 1.7.0 over
  // 1,255 structured outcome/save/restore pairs, only this reviewed drift.
  'experiments/opaque-action-gate/gate.cav',
  // D014/D015/D026: reading `committed`, `reopened` and `rests_on_withdrawn`
  // adds `concern` and `withdrawn` to reopening/lineage/retained caveats
  // without changing outcomes or frozen `commitment_grounds` (checked across
  // 1,830 rc.15 vs current events: 0 outcome/grounds/structural diffs,
  // 0 removed caveats, only `concern` and `withdrawn` added).
  'experiments/reinstatement-prototype/reinstatement_comparison.cav',
  'kit/examples/agent-evidence/assessment.cav',
  'kit/examples/agent-evidence/grounded_assessment.cav',
  'kit/examples/agent-evidence/qualification.cav',
  'kit/examples/reviewer-decision/rely.cav',
  // D026: the ripple demo's plan (#637) withdraws a fact and reopens each
  // decision through `rests_on_withdrawn`, and its `status` binds read
  // `reopened`, so their lineage gains `withdrawn`. The first sweep gave rc.15
  // and current the same 1,200 saves, 1,168 refusals and no fatal outcome;
  // only the digest differed.
  'kit/examples/ripple/plan.cav',
  'kit/test/fixtures/saves/programs/frost.cav',
  'python/tests/fixtures/assessment.cav',
  'runtime/tests/fixtures/f268-rc11-wide-grounds.cav',
  'web/break-apartment.cav',
  'web/break-guard.cav',
]);

// A reviewed change keeps everything but the digest.
const withoutDigest = row => row.replace(/^(\S+) [0-9a-f]{16} /, '$1 ');
export const comparableSave = rows =>
  rows.map(row => reviewedSaveChanges.has(row.split(' ')[0]) ? withoutDigest(row) : row);
