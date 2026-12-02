// Decision Series Windows 0.1 (spec/caveat-decision-windows-0.1.md):
// interface, explain, dependents, archive reconstruction, adversarial archive
// checks, and caveat check C002 over the WebAssembly runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { real } from './helpers.mjs';
import { dependents, explain, formatDependents, formatExplanation } from '../lib/explain.mjs';

const REFUND_WINDOWED = `
claim ok;
caveat late consequence low;
evidence ticket from "ticket";
evidence manager from "manager";
evidence provider from "provider";
readings tickets from ticket window 2;
readings approvals from manager window 2;
readings receipts from provider window 2;
decisions refund window 2;
decisions fixed limit 4;
journal window 4;
event step n min 1 max 100;
on step sample tickets = n * 10 supports ok;
on step sample approvals = n supports ok;
on step when committed(refund) and not reopened(refund) reopen refund because latest(tickets);
on step commit refund because enough using latest(tickets) permitted by latest(approvals) for n retaining late;
on step sample receipts = n;
on step resolve refund = n because latest(receipts) materialized late;
`;

const NO_REOPEN_WINDOWED = `
claim ok;
evidence e from "e";
readings r from e window 2;
decisions once_only window 2;
event go;
on go sample r = 1 supports ok;
on go commit once_only because enough using latest(r);
`;

test('interface reports window: true only on windowed decision series and check flags C002', () => {
  const iface = real.interface(REFUND_WINDOWED);
  assert.deepEqual(iface.decisions, [
    { name: 'fixed', limit: 4 },
    { name: 'refund', limit: 2, window: true },
  ]);

  const checked = real.check(NO_REOPEN_WINDOWED);
  assert.ok(
    checked.diagnostics.some(item => item.code === 'C002' && item.message.includes('once_only')),
    `expected C002 on windowed series without reopening path: ${JSON.stringify(checked.diagnostics)}`,
  );
});

test('explain reports window: true, retired_at on retired held revisions, and archived departed revisions', () => {
  const session = real.open(REFUND_WINDOWED);
  const archive = [];
  try {
    // Steps 1..3: refund@1 retires at #3, still pinned by its live journal entries (journal window 4 has 7..8? wait:
    // step 1 = commit+resolve (2 entries); step 2 = reopen+commit+resolve (3 entries); step 3 = reopen+commit+resolve (3 entries) ->
    // 8 journal entries total, so refund@1's journal entries retire at #3 and refund@1 departs at #3!
    // Use a separate no-journal-window session to inspect retired-but-held revisions cleanly.
    const heldSession = real.open(REFUND_WINDOWED.replace('journal window 4;\n', ''));
    try {
      for (const n of [1, 2, 3]) {
        assert.equal(heldSession.dispatch('step', { n }).outcome, 'accepted');
      }
      const heldReport = explain(heldSession.snapshot());
      const series = heldReport.decisions.find(item => item.name === 'refund');
      assert.equal(series.window, true);
      assert.equal(series.limit, 2);
      assert.equal(series.revisions.length, 3);
      assert.equal(series.revisions[0].id, 'refund@1');
      assert.equal(series.revisions[0].retired_at, 3);
      assert.equal(series.revisions[1].retired_at, undefined);
      assert.equal(series.revisions[2].retired_at, undefined);

      const fixed = heldReport.decisions.find(item => item.name === 'fixed');
      assert.equal('window' in fixed, false);

      const heldText = formatExplanation(heldReport, 'refund');
      assert.match(heldText, /refund: 3 held \(window 2\)/);
      assert.match(heldText, /fixed: 0 of at most 4/);
      assert.match(heldText, /refund@1 = 10  superseded  retired at #3/);
      assert.doesNotMatch(heldText, /refund@2 = 20  superseded  retired at/);
    } finally {
      heldSession.close();
    }

    for (const n of [1, 2, 3, 4, 5]) {
      assert.equal(session.dispatch('step', { n }).outcome, 'accepted');
      archive.push(...session.drainArchive());
    }
    const snapshot = session.snapshot();
    assert.ok(archive.some(item => item.record === 'refund@1' && item.decision));

    const report = explain(snapshot, [], { archive });
    assert.equal(report.archive.authenticated, false);
    const row = report.archive.records.find(item => item.record === 'refund@1');
    assert.ok(row, 'refund@1 appears in archive report');
    assert.equal(row.status, 'complete');
    assert.deepEqual(row.unresolved, []);
    assert.equal(row.entry.decision.revision.id, 'refund@1');
    assert.equal(row.entry.decision.basis.value, 10);
    assert.equal(row.entry.decision.permission.grant, 'approvals@1');
    assert.equal(row.entry.decision.revision.outcome.value, 1);

    const text = formatExplanation(report, 'refund');
    assert.match(text, /refund: 2 held \(window 2\)/);
    assert.match(text, /refund@1: retired at #3, departed at #\d+; supplied referenced closure complete/);
    assert.match(text, /archived decision = 10 \(#1 step\); based on tickets@1/);
    assert.match(text, /permitted by approvals@1 for 1/);
    assert.match(text, /outcome = 1 because receipts@1 \(#1 step\); materialized: late/);

    // Dependents of a departed reading pulls in the departed decision revision via archived relies_on.
    const dep = dependents(snapshot, 'tickets@1', { archive });
    assert.equal(dep.departed, true);
    const depRow = dep.archive.records.find(item => item.record === 'refund@1');
    assert.ok(depRow, 'dependents includes departed refund@1 via archived relies_on relation');
    assert.equal(depRow.status, 'complete');
    assert.ok(dep.archive.relations.some(r => r.from === 'refund@1' && r.relation === 'relies_on' && r.to === 'tickets@1'));
    assert.match(formatDependents(dep, 'refund'), /archived decision = 10/);

    // Restored session produces identical explain and dependents reports.
    const restored = real.restore(REFUND_WINDOWED, session.save());
    try {
      assert.deepEqual(explain(restored.snapshot(), [], { archive }), report);
      assert.deepEqual(dependents(restored.snapshot(), 'tickets@1', { archive }), dep);
    } finally {
      restored.close();
    }
  } finally {
    session.close();
  }
});

test('tampered archived decision revisions are marked unavailable without affecting live decisions', () => {
  const session = real.open(REFUND_WINDOWED);
  const archive = [];
  try {
    for (const n of [1, 2, 3, 4, 5]) {
      assert.equal(session.dispatch('step', { n }).outcome, 'accepted');
      archive.push(...session.drainArchive());
    }
    const snapshot = session.snapshot();
    const copy = () => structuredClone(archive);
    const mutateRefund1 = fn => {
      const items = copy();
      const target = items.find(item => item.record === 'refund@1' && item.kind !== 'provenance');
      fn(target, items);
      return items;
    };

    const mutations = [
      ['forged holder on decision revision', mutateRefund1(item => { item.holders = [{ kind: 'state', name: 'x', in: 'x' }]; })],
      ['wrong revision previous', mutateRefund1(item => { item.decision.revision.previous = 'refund@0'; })],
      ['wrong revision ordinal', mutateRefund1(item => { item.decision.revision.ordinal = 99; })],
      ['revision sequence past retired_at', mutateRefund1(item => { item.decision.revision.sequence = item.retired_at + 1; })],
      ['unknown commit reason', mutateRefund1(item => { item.decision.reason = 'because_i_said_so'; })],
      ['non-boolean open flag', mutateRefund1(item => { item.decision.open = 'yes'; })],
      ['outcome sequence before revision sequence', mutateRefund1(item => { item.decision.revision.outcome.sequence = 0; })],
      ['unknown decision field', mutateRefund1(item => { item.decision.extra = 1; })],
      ['missing referenced reading tickets@1', copy().filter(item => item.record !== 'tickets@1')],
      ['missing referenced permission grant approvals@1', copy().filter(item => item.record !== 'approvals@1')],
      ['missing referenced outcome evidence receipts@1', copy().filter(item => item.record !== 'receipts@1')],
    ];

    const baseline = explain(snapshot);
    for (const [label, mutated] of mutations) {
      const report = explain(snapshot, [], { archive: mutated });
      assert.deepEqual(
        report.decisions.map(s => ({
          name: s.name,
          current: s.current,
          revisions: s.revisions.map(r => ({ id: r.id, value: r.value, status: r.status })),
        })),
        baseline.decisions.map(s => ({
          name: s.name,
          current: s.current,
          revisions: s.revisions.map(r => ({ id: r.id, value: r.value, status: r.status })),
        })),
        `${label}: live decisions untouched`,
      );
      const row = report.archive.records.find(item => item.record === 'refund@1');
      assert.ok(row, `${label}: refund@1 row present`);
      assert.equal(row.status, 'unavailable', `${label}: refund@1 must be unavailable`);
      assert.equal(row.entry, undefined, `${label}: unavailable row omits entry`);
    }

    // Conflicting archived journal entry for refund@1 is marked unavailable.
    const badJournal = copy().map(item => (item.journal_entry?.commitment === 'refund@1' && item.journal_entry.change === 'committed'
      ? { ...item, journal_entry: { ...item.journal_entry, event: 'forged_event' } } : item));
    const journalReport = explain(snapshot, [], { archive: badJournal });
    const badRow = journalReport.archive.records.find(item => item.record === 'journal@1');
    assert.equal(badRow.status, 'unavailable');
  } finally {
    session.close();
  }
});
