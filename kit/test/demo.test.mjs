import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DEMO_SCHEMA, formatAgentDemo, formatRippleDemo, runAgentDemo, runRippleDemo } from '../lib/demo.mjs';
import { explain } from '../lib/explain.mjs';
import { faulty, real } from './helpers.mjs';

test('the agent demo records supplied readings, reopens after correction, and preserves original grounds', async () => {
  const report = await runAgentDemo(real);
  assert.equal(report.schema, DEMO_SCHEMA);
  assert.equal(report.inputs, 'illustrative');
  assert.deepEqual(report.steps.map(step => step.event), ['observe', 'assess', 'retract', 'observe', 'assess']);
  assert.deepEqual(report.steps.map(step => step.snapshot.sequence), [1, 2, 3, 4, 5]);
  const [observed, decided, corrected, replacement, revised] = report.steps;
  assert.equal(observed.snapshot.decision_series.assessment.current, null);
  assert.deepEqual(decided.snapshot.commitment_grounds['assessment@1'], { evidence: ['observations@1'], caveats: [] });
  assert.equal(decided.snapshot.commitment_bases['assessment@1'].value, 85);
  assert.equal(corrected.explanation.decisions[0].revisions[0].status, 'reopened');
  assert.deepEqual(corrected.snapshot.withdrawals.map(item => [item.evidence, item.because]), [['observations@1', 'recheck']]);
  assert.equal(replacement.snapshot.decision_series.assessment.current, 'assessment@1');
  assert.deepEqual(revised.snapshot.reading_streams.observations.occurrences.map(item => item.id), ['observations@1', 'observations@2']);
  assert.equal(revised.snapshot.decision_series.assessment.current, 'assessment@2');
  assert.deepEqual(revised.snapshot.commitment_grounds['assessment@2'], { evidence: ['observations@2'], caveats: [] });
  assert.equal(revised.snapshot.commitment_bases['assessment@2'].value, 92);
  assert.deepEqual(revised.explanation.decisions[0].revisions.map(item => item.status), ['superseded', 'in force']);
  assert.deepEqual(revised.snapshot.commitment_grounds['assessment@1'], decided.snapshot.commitment_grounds['assessment@1']);
  assert.deepEqual(revised.snapshot.commitment_bases['assessment@1'], decided.snapshot.commitment_bases['assessment@1']);
  assert.equal(report.preservation.unchanged, true);
  assert.equal(report.preservation.commitment, 'assessment@1');
  for (const step of report.steps) {
    assert.deepEqual(step.explanation, explain(step.snapshot, step.explanation.events));
  }
  const source = await readFile(new URL('../examples/agent-evidence/assessment.cav', import.meta.url), 'utf8');
  assert.equal(report.source.sha256, createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(report, await runAgentDemo(real), 'same runtime and supplied inputs produce the same complete report');
});

test('agent demo text uses the runtime outcomes and names the synthetic inputs', async () => {
  const report = await runAgentDemo(real);
  const text = formatAgentDemo(report);
  assert.match(text, /Illustrative inputs supplied by this demo/);
  assert.match(text, /observations@1 = 85; supports answer_supported/);
  assert.match(text, /assessment@1 = 85; in force/);
  assert.match(text, /observations@1 withdrawn because recheck; its archive remains/);
  assert.match(text, /assessment@1 = 85; reopened/);
  assert.match(text, /assessment@2 = 92; in force/);
  assert.match(text, /assessment@1 is superseded; original grounds preserved: observations@1/);
  const altered = structuredClone(report);
  altered.steps[0].explanation.evidence[0].value = 83;
  assert.match(formatAgentDemo(altered), /observations@1 = 83;/, 'text reads the explanation instead of a stored transcript');
});

test('the agent demo closes its session on success, a refusal, or a fatal dispatch', async () => {
  const success = faulty();
  await runAgentDemo(success.runtime);
  assert.ok(success.sessions[0].calls.includes('free'));
  const refused = faulty({ dispatch(session, event, payload) {
    return event === 'retract'
      ? JSON.stringify({ schema: 'caveat-dispatch/0.1', outcome: 'rejected', origin: 'policy', code: 'reject', message: 'fixture refusal' })
      : session.inner.dispatch_outcome(event, payload);
  } });
  await assert.rejects(runAgentDemo(refused.runtime), /retract was refused \(policy\/reject\): fixture refusal/);
  assert.ok(refused.sessions[0].calls.includes('free'));
  const failed = faulty({ dispatch() { throw new Error('fixture fatal'); } });
  await assert.rejects(runAgentDemo(failed.runtime), /fixture fatal/);
  assert.ok(!failed.sessions[0].calls.includes('free'), 'fatal sessions are abandoned by the public session lifecycle');
});


test('the agent demo refuses success when a runtime snapshot loses a promised invariant', async t => {
  const cases = [
    ['changed first grounds', 2, snapshot => { snapshot.commitment_grounds['assessment@1'].evidence = ['recheck']; }, /first decision grounds/],
    ['changed original grounds at final decision', 5, snapshot => { snapshot.commitment_grounds['assessment@1'].evidence = ['recheck']; }, /original decision grounds/],
    ['changed original basis', 5, snapshot => { snapshot.commitment_bases['assessment@1'].value = 1; }, /original decision basis/],
    ['erased withdrawal', 5, snapshot => { snapshot.withdrawals = []; }, /remain withdrawn/],
    ['erased archived reading', 5, snapshot => { snapshot.reading_streams.observations.occurrences.shift(); }, /reading archive/],
    ['missing reopening status', 3, snapshot => { snapshot.commitments.find(item => item.action === 'assessment@1').open = false; }, /must reopen/],
    ['missing reopening journal', 3, snapshot => { snapshot.decision_journal = snapshot.decision_journal.filter(entry => entry.change !== 'reopened'); }, /reopening must record the correction reason/],
    ['missing final revision', 5, snapshot => { snapshot.decision_series.assessment.current = 'assessment@1'; }, /commit assessment@2/],
    ['wrong final grounds', 5, snapshot => { snapshot.commitment_grounds['assessment@2'].evidence = ['observations@1']; }, /revised decision grounds/],
    ['wrong final basis', 5, snapshot => { snapshot.commitment_bases['assessment@2'].value = 1; }, /revised basis/],
  ];
  for (const [name, sequence, alter, message] of cases) {
    await t.test(name, async () => {
      const injected = faulty({ dispatch(session, event, payload) {
        const result = JSON.parse(session.inner.dispatch_outcome(event, payload));
        if (result.snapshot?.sequence === sequence) alter(result.snapshot);
        return JSON.stringify(result);
      } });
      await assert.rejects(runAgentDemo(injected.runtime), error => {
        assert.match(error.message, /^Agent demo invariant failed:/);
        assert.match(error.message, message);
        return true;
      });
      assert.ok(injected.sessions[0].calls.includes('free'));
    });
  }
});

test('the ripple demo reopens what rests on the wrong fact, however far, and leaves the rest standing', async () => {
  const report = await runRippleDemo(real);
  assert.equal(report.schema, DEMO_SCHEMA);
  assert.equal(report.demo, 'ripple');
  assert.equal(report.inputs, 'illustrative');
  assert.deepEqual(report.events.map(item => [item.event, item.outcome.outcome]), [['plan', 'accepted'], ['docs_wrong', 'accepted']]);
  assert.deepEqual(report.wrong, {
    evidence: 'docs_say@1', says: 'Library docs: version 3 still has connect()',
    because: 'docs_recheck', correction: 'Recheck: that docs page was for the version 4 beta; version 3 removed connect()',
  });
  assert.deepEqual(report.redo.map(item => [item.decision, item.steps, item.status]), [
    ['upgrade_to_v3', 1, 'reopened'], ['keep_connect_calls', 2, 'reopened'], ['write_changelog', 2, 'reopened'], ['merge_pr', 3, 'reopened'],
  ]);
  assert.deepEqual(report.stands.map(item => [item.decision, item.status, item.grounds]), [
    ['drop_node18', 'in force', ['user_said@1']], ['use_builtin_fetch', 'in force', ['user_said@1']],
  ]);
  const merge = report.redo.find(item => item.decision === 'merge_pr');
  assert.deepEqual(merge.built_on, ['keep_connect_calls', 'use_builtin_fetch', 'ci_result'], 'merge_pr never reads docs_say itself');
  assert.deepEqual(merge.grounds, ['ci_result@1', 'docs_say@1', 'user_said@1']);
  assert.deepEqual(merge.because, ['docs_recheck']);
  assert.deepEqual(report.dependents.decisions.map(item => item.id).sort(), report.redo.map(item => item.revision).sort(),
    'the dependents report reaches exactly the reopened decisions');
  const source = await readFile(new URL('../examples/ripple/plan.cav', import.meta.url), 'utf8');
  assert.equal(report.source.sha256, createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(report, await runRippleDemo(real));
});

test('ripple demo text reads the report and gives commands that work on the shipped files', async () => {
  const report = await runRippleDemo(real);
  const text = formatRippleDemo(report);
  assert.match(text, /^CAVEAT Language: ripple demo/);
  assert.match(text, /Wrong fact: docs_say@1 "Library docs: version 3 still has connect\(\)"/);
  assert.match(text, /Redo \(4\)/);
  assert.match(text, /merge_pr {12}3 steps away; grounds ci_result@1, docs_say@1, user_said@1/);
  assert.match(text, /Still stands \(2\)/);
  assert.match(text, /merge_pr never read docs_say; it is 3 steps away/);
  assert.match(text, /caveat-lang dependents .*plan\.cav docs_say .*plan\.events\.jsonl/);
  assert.match(text, /it does not establish that either is true/);
  const altered = structuredClone(report);
  altered.stands = [];
  assert.match(formatRippleDemo(altered), /Still stands \(0\)/, 'text reads the report instead of a stored transcript');
});

test('the ripple demo closes its session and refuses to claim a ripple the runtime did not make', async () => {
  const success = faulty();
  await runRippleDemo(success.runtime);
  assert.ok(success.sessions[0].calls.includes('free'));
  const refused = faulty({ dispatch(session, event, payload) {
    return event === 'docs_wrong'
      ? JSON.stringify({ schema: 'caveat-dispatch/0.1', outcome: 'rejected', origin: 'policy', code: 'reject', message: 'fixture refusal' })
      : session.inner.dispatch_outcome(event, payload);
  } });
  await assert.rejects(runRippleDemo(refused.runtime), /docs_wrong was refused \(policy\/reject\)/);
  assert.ok(refused.sessions[0].calls.includes('free'));
  // A decision the dependents report reaches but the runtime left in force is not a ripple to show.
  const unreopened = faulty({ dispatch(session, event, payload) {
    const result = JSON.parse(session.inner.dispatch_outcome(event, payload));
    if (event === 'docs_wrong') {
      result.snapshot.commitments.find(item => item.action === 'merge_pr@1').open = false;
      result.snapshot.decision_journal = result.snapshot.decision_journal.filter(entry => !(entry.change === 'reopened' && entry.commitment === 'merge_pr@1'));
    }
    return JSON.stringify(result);
  } });
  await assert.rejects(runRippleDemo(unreopened.runtime), /merge_pr@1 must stand and rest on nothing withdrawn/);
});
