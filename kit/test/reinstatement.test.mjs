// End-to-end kit tests for Reinstatement 0.1 (spec/caveat-reinstatement-0.1.md):
// WASM dispatch, binary view patch (effect tag 11), View 0.2 delta, save/restore,
// explain/brief/dependents, archive reconstruction, refusal codes and zero drift.
import test from 'node:test';
import assert from 'node:assert/strict';
import { real, sourceReader } from './helpers.mjs';
import { explain, formatExplanation, briefExplanation, dependents, formatDependents } from '../lib/explain.mjs';
import { parseScenarioFile, runScenarioFile } from '../lib/scenarios.mjs';

const SPEC_PROGRAM = `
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
`;

test('restore a named reviewer’s reinstatement after a guarded stance adds lineage', () => {
  const source = `
claim ready;
evidence receipt from "receipt";
evidence audit from "audit";
evidence report from "report";
evidence finding from "finding";
state seen = 0;
event review;
agent reviewer sends review;
on review reveal receipt;
on review reveal audit;
on review reveal report;
on review reveal finding;
on review withdraw report because finding;
on review reinstate report because audit;
on review when qualified(1, receipt) > 0 reveal report supports ready;
on review set seen = if(reinstated(report), 1, 0);
`;
  const session = real.open(source);
  assert.equal(session.dispatch('review', {}, { agent: 'reviewer' }).outcome, 'accepted');
  const snap = session.snapshot();
  assert.equal(snap.reinstatements[0].agent, 'reviewer');
  for (const saved of [session.save(), session.save({ compact: true })]) {
    const restored = real.restore(source, saved);
    assert.deepEqual(restored.snapshot(), snap);
    restored.close();
  }
  session.close();
});

test('spec example: reinstate, binary view patch, view v2 delta, explain, brief, dependents and save/restore', () => {
  const session = real.open(SPEC_PROGRAM);
  const patchSession = real.open(SPEC_PROGRAM);
  const deltaSession = real.open(SPEC_PROGRAM);
  const traced = [];
  for (const event of ['read', 'worry', 'finding', 'decide', 'audit', 'decide']) {
    const out = session.dispatch(event);
    assert.equal(out.outcome, 'accepted', event);
    traced.push({ event, payload: {}, outcome: { outcome: 'accepted' }, sequence: out.snapshot.sequence, effects: out.snapshot.effects });

    const patched = patchSession.dispatchView(event, {}, { reuse: true });
    assert.equal(patched.outcome, 'accepted', `reuse ${event}`);
    if (event === 'audit') {
      assert.deepEqual(
        patched.view.effects.filter(e => e.kind === 'reinstate'),
        [{ kind: 'reinstate', evidence: 'p14', occurrence: 'p14@2', because: 'corvane_audit' }],
      );
    }

    const delta = deltaSession.dispatchViewDelta(event);
    assert.equal(delta.outcome, 'accepted', `delta ${event}`);
    if (event === 'audit') {
      assert.equal(delta.delta.reinstatements.appended.length, 1);
      assert.equal(delta.delta.reinstatements.appended[0].occurrence, 'p14@2');
      assert.equal(delta.delta.reinstatements.appended[0].because, 'corvane_audit');
    }
  }

  const snap = session.snapshot();
  assert.deepEqual(snap.reinstatements, [{
    evidence: 'p14', occurrence: 'p14@2', because: 'corvane_audit', sequence: 5, event: 'audit',
  }]);
  const view2 = session.view({ schema: '0.2' });
  assert.deepEqual(view2.reinstatements, snap.reinstatements);

  // Save/restore roundtrip.
  const restored = real.restore(SPEC_PROGRAM, session.save());
  assert.deepEqual(restored.snapshot(), snap);
  assert.deepEqual(restored.view({ schema: '0.2' }), view2);
  restored.close();

  // Explain + exact text lines from spec/caveat-reinstatement-0.1.md.
  const report = explain(snap, traced);
  const p14 = report.evidence.find(item => item.id === 'p14');
  const p14r = report.evidence.find(item => item.id === 'p14@2');
  assert.equal(p14.reinstated_as, 'p14@2');
  assert.equal(p14.reinstated, undefined);
  assert.deepEqual(p14r.reinstated, { because: 'corvane_audit', sequence: 5, event: 'audit' });
  assert.equal(p14r.reinstated_as, undefined);

  // `observed_by` sees the `reinstate` effect as observing `p14@2` at #5 audit.
  const rev2 = report.decisions[0].revisions[1];
  assert.equal(rev2.id, 'liver_signal@2');
  assert.equal(rev2.value, 1);
  assert.deepEqual(
    rev2.observed_by.find(row => row.evidence === 'p14@2'),
    { evidence: 'p14@2', sequence: 5, event: 'audit', payload: {} },
  );

  const text = formatExplanation(report, 'p14');
  assert.ok(text.includes('  p14 supports harm  caveats: concern, withdrawn  withdrawn at #3 because corvane_finding'), text);
  assert.ok(text.includes('  p14@2 supports harm  caveats: concern  reinstated at #5 because corvane_audit'), text);

  // Brief explanation keeps `reinstated` and `reinstated_as`, and `currentOnly` keeps transitive reasons.
  const brief = explain(snap, traced, { brief: true });
  const bp14 = brief.evidence.find(item => item.id === 'p14');
  const bp14r = brief.evidence.find(item => item.id === 'p14@2');
  assert.equal(bp14.reinstated_as, 'p14@2');
  assert.deepEqual(bp14r.reinstated, { because: 'corvane_audit', sequence: 5, event: 'audit' });
  assert.equal(bp14r.sequence, 5);
  assert.equal(bp14r.event, 'audit');

  const briefCurrent = briefExplanation(report, { currentOnly: true, sinceSequence: 5 });
  assert.ok(briefCurrent.evidence.some(e => e.id === 'p14@2'));
  assert.ok(briefCurrent.evidence.some(e => e.id === 'corvane_audit'));

  // Dependents on p14 and on corvane_audit.
  const depP14 = dependents(snap, 'p14');
  assert.deepEqual(depP14.reinstatements, snap.reinstatements);
  assert.equal(depP14.reasonForReinstatements, undefined);
  assert.ok(formatDependents(depP14, 'p14', 6).includes('p14@2 reinstated at #5 during audit because corvane_audit'));

  const depAudit = dependents(snap, 'corvane_audit');
  assert.equal(depAudit.reinstatements, undefined);
  assert.deepEqual(depAudit.reasonForReinstatements, snap.reinstatements);
  assert.ok(formatDependents(depAudit, 'p14', 6).includes('Reinstatements resting on this reason'));

  session.close();
  patchSession.close();
  deltaSession.close();
});

test('refusal codes: evaluation/withdrawn_reason and limit/renewal_limit (16)', () => {
  const source = `
claim c;
evidence p from "p";
evidence w from "w";
evidence a from "a";
event reveal_all;
event drop_p;
event drop_a;
event bring_p;
on reveal_all reveal p supports c;
on reveal_all reveal w;
on reveal_all reveal a;
on drop_p withdraw p because w;
on drop_a withdraw a because w;
on bring_p reinstate p because a;
`;
  const s = real.open(source);
  assert.equal(s.dispatch('reveal_all').outcome, 'accepted');
  // Not withdrawn -> no-op.
  const noop = s.dispatch('bring_p');
  assert.equal(noop.outcome, 'accepted');
  assert.equal(noop.snapshot.reinstatements, undefined);

  // 16 round trips succeed; 17th refuses limit/renewal_limit.
  for (let i = 0; i < 16; i += 1) {
    assert.equal(s.dispatch('drop_p').outcome, 'accepted');
    assert.equal(s.dispatch('bring_p').outcome, 'accepted');
  }
  assert.equal(s.dispatch('drop_p').outcome, 'accepted');
  const over = s.dispatch('bring_p');
  assert.equal(over.outcome, 'rejected');
  assert.equal(over.origin, 'limit');
  assert.equal(over.code, 'renewal_limit');

  // Withdrawn reason refuses evaluation/withdrawn_reason on a fresh session.
  const s2 = real.open(source);
  assert.equal(s2.dispatch('reveal_all').outcome, 'accepted');
  assert.equal(s2.dispatch('drop_p').outcome, 'accepted');
  assert.equal(s2.dispatch('drop_a').outcome, 'accepted');
  const bad = s2.dispatch('bring_p');
  assert.equal(bad.outcome, 'rejected');
  assert.equal(bad.origin, 'evaluation');
  assert.equal(bad.code, 'withdrawn_reason');

  s.close();
  s2.close();
});

test('windowed reinstatement departure archives reinstatement record and rejects tampering', () => {
  const source = `
claim ok;
evidence p from "p";
renewable p window 2;
evidence w from "w";
evidence a from "a";
state v = 0;
event init;
event cycle;
event clear;
on init reveal p supports ok;
on init reveal w;
on init reveal a;
on cycle withdraw p because w;
on cycle reinstate p because a;
on cycle set v = qualified(1, p);
on clear set v = 0;
`;
  const s = real.open(source);
  const archive = [];
  assert.equal(s.dispatch('init').outcome, 'accepted');
  for (let i = 0; i < 4; i += 1) {
    assert.equal(s.dispatch('cycle').outcome, 'accepted');
    archive.push(...s.drainArchive());
  }
  assert.equal(s.dispatch('clear').outcome, 'accepted');
  archive.push(...s.drainArchive());
  const snap = s.snapshot();

  const archived = archive.find(item => item.kind !== 'provenance' && item.record === 'p@2');
  assert.ok(archived, 'p@2 should have departed into archive');
  assert.equal(archived.reinstatement.occurrence, 'p@2');
  assert.equal(archived.reinstatement.because, 'a');

  const rep = explain(snap, [], { archive });
  const row = rep.archive.records.find(r => r.record === 'p@2');
  assert.equal(row.status, 'complete');
  assert.ok(formatExplanation(rep, 'win').includes('reinstated at #2 because a during cycle'));

  // Tamper the archived reinstatement record -> marked unavailable.
  const tampered = structuredClone(archive);
  tampered.find(item => item.kind !== 'provenance' && item.record === 'p@2').reinstatement.occurrence = 'p@99';
  const bad = explain(snap, [], { archive: tampered });
  const badRow = bad.archive.records.find(r => r.record === 'p@2');
  assert.equal(badRow.status, 'unavailable');
  assert.equal(badRow.entry, undefined);

  s.close();
});

test('programs without reinstate omit reinstatement fields everywhere', () => {
  const s = real.open('claim c; evidence e from "e"; event go; on go reveal e supports c;');
  const out = s.dispatch('go');
  assert.equal(out.outcome, 'accepted');
  assert.equal('reinstatements' in out.snapshot, false);
  assert.equal('reinstatements' in s.view({ schema: '0.2' }), false);
  const rep = explain(out.snapshot);
  assert.equal('reinstated' in rep.evidence[0], false);
  assert.equal('reinstated_as' in rep.evidence[0], false);
  const dep = dependents(out.snapshot, 'e');
  assert.equal('reinstatements' in dep, false);
  assert.equal('reasonForReinstatements' in dep, false);
  s.close();
});

test('named Reinstatement 0.1 scenario cases pass under caveat-scenarios/0.1', async () => {
  const source = `${SPEC_PROGRAM}
evidence audit_retraction from "audit retracted";
evidence second_finding from "second finding";
event retract_audit;
event second_drop;
on retract_audit reveal audit_retraction;
on retract_audit withdraw corvane_audit because audit_retraction;
on retract_audit when committed(liver_signal) and not reopened(liver_signal) and rests_on_withdrawn(liver_signal)
    reopen liver_signal because audit_retraction;
on second_drop reveal second_finding;
on second_drop withdraw p14 because second_finding;
`;
  const doc = parseScenarioFile(JSON.stringify({
    schema: 'caveat-scenarios/0.1',
    source: 'reinstatement.cav',
    scenarios: [
      {
        id: 'R1',
        title: 'reinstate and decide',
        steps: [
          { send: 'read' }, { send: 'worry' }, { send: 'finding' }, { send: 'decide' },
          { send: 'audit' }, { send: 'decide' },
          { expect: { '/commitment_bases/liver_signal@1/value': 0, '/commitment_bases/liver_signal@2/value': 1, '/reinstatements/0/occurrence': 'p14@2' } },
        ],
      },
      {
        id: 'R2',
        title: 'reinstate something not withdrawn',
        steps: [
          { send: 'read' }, { send: 'audit' },
          { expect: { '/sequence': 2, '/decision_series/liver_signal/current': null } },
        ],
      },
      {
        id: 'R3',
        title: 'a withdrawn reason',
        steps: [
          { send: 'read' }, { send: 'finding' }, { send: 'audit' }, { send: 'second_drop' }, { send: 'retract_audit' },
          { send: 'audit', rejected: { origin: 'evaluation', code: 'withdrawn_reason' } },
        ],
      },
      {
        id: 'R4',
        title: 'withdraw the reason after a reinstatement',
        steps: [
          { send: 'read' }, { send: 'finding' }, { send: 'audit' }, { send: 'decide' }, { send: 'retract_audit' },
          { expect: { '/commitments/0/open': true, '/reinstatements/0/occurrence': 'p14@2' } },
        ],
      },
      {
        id: 'R5',
        title: 'withdraw, reinstate and withdraw again',
        steps: [
          { send: 'read' }, { send: 'finding' }, { send: 'audit' }, { send: 'second_drop' },
          { expect: { '/withdrawals/0/evidence': 'p14', '/withdrawals/1/evidence': 'p14@2' } },
        ],
      },
      {
        id: 'R6',
        title: 'the limit',
        steps: [
          { send: 'read' },
          ...Array.from({ length: 16 }, () => [{ send: 'finding' }, { send: 'audit' }]).flat(),
          { send: 'finding' },
          { send: 'audit', rejected: { origin: 'limit', code: 'renewal_limit' } },
        ],
      },
    ],
  }));
  const result = await runScenarioFile(doc, { runtime: real, readSource: sourceReader({ 'reinstatement.cav': source }) });
  assert.equal(result.failed, 0, JSON.stringify(result.scenarios.filter(s => !s.passed), null, 2));
  assert.equal(result.passed, 6);
});

test('two approvals rely on one inspection, reviewer blocks one, reinstatement keeps it blocked after save and restore', () => {
  const source = `
claim ready;
caveat concern consequence material;
evidence inspection from "site inspection report";
evidence finding from "inspection lab error";
evidence audit from "independent audit cleared inspection";
evidence reviewer_block from "reviewer blocked approval A";
decisions approval_a limit 4;
decisions approval_b limit 4;
decisions block_a limit 1 irreversible forecloses approval_a;
agent reviewer sends block_approval_a, reinstate_inspection;
event inspect;
event approve_both;
event block_approval_a;
event withdraw_inspection;
event reinstate_inspection;
event reapprove_a;
event reapprove_b;
on inspect reveal inspection supports ready;
on inspect qualify inspection with concern;
on approve_both commit approval_a because enough using qualified(1, inspection);
on approve_both commit approval_b because enough using qualified(1, inspection);
on block_approval_a reveal reviewer_block opposes ready;
on block_approval_a when committed(approval_a) and not reopened(approval_a)
    reopen approval_a because reviewer_block;
on block_approval_a commit block_a because enough using qualified(1, reviewer_block);
on withdraw_inspection reveal finding;
on withdraw_inspection withdraw inspection because finding;
on withdraw_inspection when committed(approval_b) and not reopened(approval_b) and rests_on_withdrawn(approval_b)
    reopen approval_b because finding;
on reinstate_inspection reveal audit;
on reinstate_inspection reinstate inspection because audit;
on reapprove_a when not withdrawn(inspection) commit approval_a because enough using qualified(1, inspection);
on reapprove_b when not withdrawn(inspection) commit approval_b because enough using qualified(1, inspection);
bind status.a = "in_force";
bind status.a = "blocked" when reopened(approval_a);
bind status.b = "in_force";
bind status.b = "reopened" when reopened(approval_b);
`;
  const session = real.open(source);
  assert.equal(session.dispatch('inspect').outcome, 'accepted');
  assert.equal(session.dispatch('approve_both').outcome, 'accepted');
  assert.equal(session.dispatch('block_approval_a', {}, { agent: 'reviewer' }).outcome, 'accepted');
  assert.equal(session.dispatch('withdraw_inspection').outcome, 'accepted');
  assert.equal(session.dispatch('reinstate_inspection', {}, { agent: 'reviewer' }).outcome, 'accepted');

  // Reinstatement unblocks approval_b, never the reviewer-blocked approval_a.
  const blockedBefore = session.dispatch('reapprove_a');
  assert.equal(blockedBefore.outcome, 'rejected');
  assert.equal(blockedBefore.origin, 'evaluation');
  assert.equal(blockedBefore.code, 'foreclosed');
  assert.equal(session.dispatch('reapprove_b').outcome, 'accepted');

  const snap = session.snapshot();
  assert.equal(snap.bindings.status.a, 'blocked');
  assert.equal(snap.bindings.status.b, 'in_force');
  assert.deepEqual(snap.reinstatements, [{
    evidence: 'inspection', occurrence: 'inspection@2', because: 'audit', sequence: 5, event: 'reinstate_inspection', agent: 'reviewer',
  }]);

  // Save and restore (both state save and compact save): approval_a must stay blocked.
  for (const saved of [session.save(), session.save({ compact: true })]) {
    const restored = real.restore(source, saved);
    assert.deepEqual(restored.snapshot(), snap);
    const blockedAfter = restored.dispatch('reapprove_a');
    assert.equal(blockedAfter.outcome, 'rejected');
    assert.equal(blockedAfter.origin, 'evaluation');
    assert.equal(blockedAfter.code, 'foreclosed');
    const rep = explain(restored.snapshot());
    const seriesA = rep.decisions.find(d => d.name === 'approval_a');
    const seriesB = rep.decisions.find(d => d.name === 'approval_b');
    assert.deepEqual(seriesA.foreclosed_by, ['block_a@1']);
    assert.equal(seriesA.revisions.at(-1).status, 'reopened');
    assert.equal(seriesB.revisions.at(-1).id, 'approval_b@2');
    assert.equal(seriesB.revisions.at(-1).status, 'in force');
    assert.equal(rep.evidence.find(e => e.id === 'inspection').reinstated_as, 'inspection@2');
    assert.equal(rep.evidence.find(e => e.id === 'inspection@2').reinstated.agent, 'reviewer');
    restored.close();
  }
  session.close();
});
