// Evidence Triggers 0.1 (spec/caveat-evidence-triggers-0.1.md):
// scenario cases (supporting/opposing/on, repeated reveal, renewed occurrence,
// neutral reveal, procedure reveal, restore of a triggered reopening), plus
// explain, dependents and check C002 over the WebAssembly runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { real } from './helpers.mjs';
import { runScenarioFile } from '../lib/scenarios.mjs';
import { dependents, explain } from '../lib/explain.mjs';

const PROGRAM = `
claim risk;
claim other;
caveat rough consequence material;
evidence base from "base observation";
evidence gate_ev from "gate sensor";
rough qualifies gate_ev;
evidence sup from "supporting paper";
evidence opp from "opposing paper";
evidence neu from "neutral note";
evidence oth from "unrelated paper";
evidence ren from "renewable report";
renewable ren limit 4;
state allow = 0 min 0 max 1;
decisions watch_sup limit 4 reopened by any evidence supporting risk;
decisions watch_opp limit 4 reopened by any evidence opposing risk;
decisions watch_on limit 4 reopened by any evidence on risk;
proc announce(e evidence, target claim) {
  reveal e supports target;
};
event setup;
event arm;
event decide;
event rev_sup;
event rev_opp;
event rev_neu;
event rev_neu_sup;
event rev_oth;
event rev_ren;
event renew_ren;
event rev_via_proc;
on setup reveal base;
on arm reveal gate_ev;
on arm set allow = qualified(1, gate_ev);
on decide when not committed(watch_sup) or reopened(watch_sup) commit watch_sup because enough using qualified(1, base);
on decide when not committed(watch_opp) or reopened(watch_opp) commit watch_opp because enough using qualified(1, base);
on decide when not committed(watch_on) or reopened(watch_on) commit watch_on because enough using qualified(1, base);
on rev_sup reveal sup supports risk;
on rev_opp reveal opp opposes risk;
on rev_neu reveal neu;
on rev_neu_sup reveal neu supports risk;
on rev_oth reveal oth supports other;
on rev_ren reveal ren supports risk;
on renew_ren renew ren;
on renew_ren reveal ren supports risk;
on rev_via_proc when allow == 1 call announce(sup, risk);
bind status.watch_sup = if(not committed(watch_sup), "none", if(reopened(watch_sup), "reopened", "in_force"));
bind status.watch_opp = if(not committed(watch_opp), "none", if(reopened(watch_opp), "reopened", "in_force"));
bind status.watch_on = if(not committed(watch_on), "none", if(reopened(watch_on), "reopened", "in_force"));
`;

test('Evidence Triggers 0.1 scenarios pass on the WebAssembly runtime', async () => {
  const document = {
    schema: 'caveat-scenarios/0.1',
    source: 'evidence_triggers.cav',
    scenarios: [
      {
        id: 'ET01-supporting-opposing-on',
        title: 'supporting, opposing and on match exact stances',
        steps: [
          { send: 'setup' },
          { send: 'decide' },
          { send: 'rev_oth' },
          {
            expect: {
              '/bindings/status/watch_sup': 'in_force',
              '/bindings/status/watch_opp': 'in_force',
              '/bindings/status/watch_on': 'in_force',
            },
          },
          { send: 'rev_sup' },
          {
            expect: {
              '/bindings/status/watch_sup': 'reopened',
              '/bindings/status/watch_opp': 'in_force',
              '/bindings/status/watch_on': 'reopened',
            },
          },
          { send: 'decide' },
          { send: 'rev_opp' },
          {
            expect: {
              '/decision_series/watch_sup/current': 'watch_sup@2',
              '/bindings/status/watch_sup': 'in_force',
              '/bindings/status/watch_opp': 'reopened',
              '/bindings/status/watch_on': 'reopened',
            },
          },
        ],
      },
      {
        id: 'ET02-repeated-reveal',
        title: 'a repeated reveal of already-observed evidence triggers nothing',
        steps: [
          { send: 'setup' },
          { send: 'rev_sup' },
          { send: 'decide' },
          { send: 'rev_sup' },
          {
            expect: {
              '/bindings/status/watch_sup': 'in_force',
              '/bindings/status/watch_on': 'in_force',
            },
          },
        ],
      },
      {
        id: 'ET03-renewed-occurrence',
        title: 'a renewed occurrence triggers when revealed',
        steps: [
          { send: 'setup' },
          { send: 'rev_ren' },
          { send: 'decide' },
          { send: 'renew_ren' },
          {
            expect: {
              '/bindings/status/watch_sup': 'reopened',
              '/bindings/status/watch_on': 'reopened',
              '/bindings/status/watch_opp': 'in_force',
              '/decision_journal/3/because': ['ren@2'],
            },
          },
        ],
      },
      {
        id: 'ET04-neutral-reveal',
        title: 'a neutral reveal triggers nothing and marks evidence observed',
        steps: [
          { send: 'setup' },
          { send: 'decide' },
          { send: 'rev_neu' },
          { send: 'rev_neu_sup' },
          {
            expect: {
              '/bindings/status/watch_sup': 'in_force',
              '/bindings/status/watch_opp': 'in_force',
              '/bindings/status/watch_on': 'in_force',
            },
          },
        ],
      },
      {
        id: 'ET05-procedure-trigger',
        title: 'a reveal inside a procedure triggers and inherits the call guard',
        steps: [
          { send: 'setup' },
          { send: 'decide' },
          { send: 'arm' },
          { send: 'rev_via_proc' },
          { send: 'decide' },
          {
            expect: {
              '/decision_series/watch_sup/current': 'watch_sup@2',
              '/bindings/status/watch_sup': 'in_force',
              '/commitment_bases/watch_sup@2/provenance/evidence': { $includes: ['gate_ev'] },
              '/commitment_bases/watch_sup@2/provenance/caveats': { $includes: ['rough'] },
            },
          },
        ],
      },
      {
        id: 'ET06-restore-triggered-reopening',
        title: 'save and restore of a triggered reopening continues identically',
        steps: [
          { send: 'setup' },
          { send: 'decide' },
          { send: 'rev_sup' },
          { resume: true },
          { send: 'decide' },
          { send: 'rev_opp' },
          { resume: true },
          {
            expect: {
              '/decision_series/watch_sup/current': 'watch_sup@2',
              '/bindings/status/watch_sup': 'in_force',
              '/bindings/status/watch_opp': 'reopened',
              '/bindings/status/watch_on': 'reopened',
            },
          },
        ],
      },
    ],
  };

  const result = await runScenarioFile(document, {
    runtime: real,
    readSource: () => PROGRAM,
  });
  assert.equal(result.failed, 0, JSON.stringify(result, null, 2));
  assert.equal(result.passed, 6);
});

test('explain, dependents and check C002 reflect evidence triggers over WebAssembly', () => {
  const session = real.open(PROGRAM);
  try {
    const events = [
      { event: 'setup' },
      { event: 'decide' },
      { event: 'rev_sup' },
    ];
    for (const item of events) {
      assert.equal(session.dispatch(item.event).outcome, 'accepted');
    }
    const snap = session.snapshot();
    const report = explain(snap, events);
    const watchSup = report.decisions.find(d => d.name === 'watch_sup');
    assert.equal(watchSup.revisions[0].status, 'reopened');
    assert.deepEqual(watchSup.revisions[0].history[1].because, ['sup']);

    const deps = dependents(snap, 'sup');
    assert.ok(
      deps.changes.some(item => item.commitment === 'watch_sup@1' && item.change === 'reopened'),
      `expected sup in dependents.changes: ${JSON.stringify(deps.changes)}`,
    );
  } finally {
    session.close();
  }

  const matched = `
claim c;
evidence s from "sensor";
evidence p from "paper";
readings r from s limit 4;
decisions d limit 4 reopened by any evidence supporting c;
event read; event decide; event pub;
on read sample r = 1 supports c;
on decide when not committed(d) or reopened(d) commit d because enough using latest(r);
on pub reveal p supports c;
`;
  const ok = real.check(matched);
  assert.equal(ok.diagnostics.some(d => d.code === 'C002'), false, JSON.stringify(ok));

  const unmatched = matched.replace('reveal p supports c;', 'reveal p opposes c;');
  const warned = real.check(unmatched);
  assert.equal(warned.diagnostics.some(d => d.code === 'C002'), true, JSON.stringify(warned));
});
