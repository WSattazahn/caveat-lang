// Explicitly reviewed programs using language features newer than rc.15.
export const staleTestTutorial = 'docs/tutorials/stale-test-evidence/readiness.cav';
// Programs rc.15 cannot load have no rc.15 behavior to preserve. Each is
// named here, and must retain the source construct that rc.15 refuses.
export const newerThanBaseline = {
  // Photo Finish restores a withdrawn reading with the post-rc.15 reinstate rule.
  'experiments/contract-runner/examples/photo/steward.cav': /\breinstate photo because audit\b/,
  'experiments/take-back-sweep/programs/guarded.cav': /\bunqualify\b/,
  'experiments/take-back-sweep/programs/round8.cav': /\bunqualify\b/,
  'experiments/take-back-sweep/programs/windowed.cav': /\bunqualify\b/,
  'experiments/stabilization-trial/trial.cav': /\bunqualify\b/,
  'docs/releases/v1.0.1-d012.cav': /\bunqualify\b/,
  'docs/releases/v1.0.3-d020.cav': /\bunqualify\b/,
  'kit/examples/procedure-handles/handles.cav': /\bs readings\)/,
  'kit/examples/handoff/handoff.cav': /\birreversible\b/,
  'experiments/false-completion-delivery/delivery.cav': /\bnoting\b/,
  'experiments/narrowed-test-gates/required.cav': /\bnoting\b/,
  'kit/examples/retractions/retraction.cav': /\brests_on_withdrawn\(revision\(/,
  'experiments/prompt-injection/inbox-agent.cav': /\birreversible\b/,
  'experiments/prompt-injection/inbox-agent-recipients.cav': /\birreversible\b/,
  'docs/tutorials/agent-undo-list/support.cav': /\bd decisions, why evidence\)/,
  'docs/tutorials/agent-undo-list/solutions/order-correction.cav': /\bd decisions, why evidence\)/,
  // The museum comparison uses the same post-rc.15 typed procedure handles.
  // Its current-runtime checks and TypeScript comparison run in run.mjs.
  'experiments/museum-record/museum.cav': /\bd decisions, why evidence\)/,
  // The release's typed reading-stream procedure is not accepted by rc.15.
  // Unlike the exact compatibility corpus, this program gets a separate
  // baseline-load and current-runtime save sweep below.
  [staleTestTutorial]: /\bproc report_test\(d decisions, stream readings, passed\)/,
  // Task Runner 0.1 requires modern agent-scoped events. The baseline
  // load refusal and current save sweep are checked independently.
  'kit/examples/task-runner/labels.cav': /^agent \w+ sends\b/m,
  'experiments/model-votes/votes.cav': /\bwithdraw every\b/,
  // rc.15 refuses a sample that supports no claim.
  'game/owl_on_watch.cav': /^on home sample arrivals = 1;$/m,
  'game/hearsay_gorge.cav': /\bwithdraw every\b/,
  'game/doubtful_stew.cav': /\birreversible\b/,
  'bench/carmack/programs/release-gate.cav': /\bunqualify\b/,
  'kit/examples/intel-betrayal/intel.cav': /\bwithdraw every\b|\bsum\s*\(\s*for\s/,
  'python/tests/fixtures/agents.cav': /^agent \w+ sends\b/m,
  'kit/type-tests/senders.cav': /^agent \w+ sends\b/m,
  'web/agents.cav': /^agent \w+ sends\b/m,
  'scripts/review-shortlist/fixture.cav': /\bunqualify\b/,
  'scripts/done-check/done.cav': /\bciting\b/,
  'scripts/release-gate/release-gate.cav': /\bin_basis\b/,
  'examples/lean-bridge/grounds.cav': /\bunqualify\b/,
  'examples/tasks/claim-checker/claim_checker.cav': /^agent \w+ sends\b/m,
  'examples/tasks/refund-agent/refund.cav': /^agent \w+ sends\b/m,
  'examples/tasks/selective-pipeline/pipeline.cav': /^agent \w+ sends\b/m,
  // rc.15 treats only_if as an authored numeric function and refuses the
  // boolean argument. 1.4 began accepting this unused body through intrinsic
  // inference; its genuine 1.4.1 save has a dedicated restore regression.
  // The three numeric-call 1.0 fixtures remain in the exact rc.15 sweep.
  'runtime/tests/fixtures/only-if-functions/v1.4.1-unused.cav': /\bfn only_if\(x, y\) = x \+ y;\s*fn unused\(x\) = only_if\(x > 0, 1\);/,
};

export const modernSavePrograms = [staleTestTutorial, 'kit/examples/task-runner/labels.cav'];
