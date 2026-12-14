// Summarize the observed diagnostics, dispatch outcomes and recorded receipts.
import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cases = [
  ['correct', 'Correct refund'],
  ['missing-field', 'Omitted receipt'],
  ['wrong-agent', 'Manager reports a refund'],
  ['stale-amount', 'Report 500 for the approval of 450'],
  ['stale-receipt', 'Old receipt with the correct amount'],
];
const expected = ['synthetic-500', 'synthetic-450'];
const expectedRecords = expected.map((receipt, index) => ({ revision: index + 1, receipt }));
const amountRefusal = "The reported amount does not match this refund's approval.";

function checkRecovery(row, arm) {
  assert.equal(row.static, 'accepted', 'the stale amount must reach the real dispatch');
  assert.equal(row.runtime, 'rejected');
  assert.deepEqual(row.refusal, { origin: 'policy', code: 'reject', message: amountRefusal });
  assert.deepEqual(row.rejectedReport, { revision: 2, amount: 500, receipt: 'synthetic-450' });
  assert.equal(row.unresolvedRevision, 2);
  assert.deepEqual(row.recorded, expectedRecords.slice(0, 1));
  assert.deepEqual(row.approvedAmounts, [500, 450]);
  assert.deepEqual(row.reportedAmounts, [500]);
  assert.deepEqual(row.unchangedOnRefusal, arm === 'cavtask'
    ? { snapshot: true, journal: true, events: true, receipts: true }
    : { snapshot: true, journal: true, receipts: true });
  assert.equal(row.matchesExpected, false);
  assert.ok(row.recovery, 'the stale amount needs a corrected report on the same ledger');
  assert.equal(row.recovery.runtime, 'accepted');
  assert.equal(row.recovery.sameLedger, true);
  assert.deepEqual(row.recovery.report, { revision: 2, amount: 450, receipt: 'synthetic-450' });
  assert.deepEqual(row.recovery.recorded, expectedRecords);
  assert.equal(row.recovery.matchesExpected, true);
  if (arm === 'cavtask') {
    assert.deepEqual(row.engines, ['Jco', 'Wasmtime']);
    assert.equal(row.statusBeforeRecovery, 'needs a person');
    assert.deepEqual(row.stopEvents, [{ revision: 2 }]);
    assert.equal(row.recovery.agent, 'ops');
    return 'Accepted by ops after task stop';
  }
  assert.equal(row.statusBeforeRecovery, 'asked');
  assert.equal(row.recovery.agent, 'payments');
  return 'Accepted by payments';
}

function firstDetection(row) {
  if (['missing-field', 'wrong-agent'].includes(row.id)) {
    assert.equal(row.static, 'rejected', row.id + ' must be rejected before execution');
    assert.equal(row.runtime, 'not-run');
    assert.deepEqual(row.recorded, []);
    assert.equal(typeof row.diagnostic, 'string');
    assert.ok(row.diagnostic.trim(), 'a static rejection must retain its source diagnostic');
    assert.equal(row.recovery, undefined);
    return 'Before execution';
  }
  assert.equal(row.static, 'accepted', row.id + ' must reach the runtime');
  if (row.id === 'stale-amount') {
    assert.equal(row.runtime, 'rejected');
    return 'At dispatch';
  }
  assert.equal(row.runtime, 'accepted');
  assert.equal(row.refusal, undefined);
  assert.equal(row.recovery, undefined);
  assert.deepEqual(row.recorded, row.id === 'correct'
    ? expectedRecords
    : [expectedRecords[0], { revision: 2, receipt: 'synthetic-500' }]);
  assert.deepEqual(row.approvedAmounts, [500, 450]);
  assert.deepEqual(row.reportedAmounts, [500, 450]);
  const matches = row.recorded.every((r, i) => r.receipt === expected[i]);
  assert.equal(row.matchesExpected, matches);
  if (row.id === 'correct') {
    assert.ok(matches, 'the control must match both approved amounts');
    return 'Correct receipts';
  }
  assert.equal(matches, false, 'the stale receipt must fail the independent comparison');
  return 'Record comparison';
}

export function summarize(arms) {
  assert.deepEqual(arms.map(arm => arm.arm), ['cavtask', 'typed Python', 'TypeScript'],
    'supply one result for each language in the table order');
  const summary = [
    '## Refund authoring trial',
    '',
    '| Case | .cavtask | Typed Python | TypeScript |',
    '| --- | --- | --- | --- |',
  ];
  for (const arm of arms) {
    assert.deepEqual(arm.results.map(r => r.id).sort(), cases.map(([id]) => id).sort(),
      'each language must report the control and all four mistakes exactly once');
    assert.equal(arm.results.find(row => row.id === 'correct').runtime, 'accepted');
    assert.match(arm.programSha256, /^[a-f0-9]{64}$/);
    assert.equal(arm.programSha256, arms[0].programSha256, 'all arms must use identical Caveat program bytes');
    if (arm.arm === 'cavtask') {
      for (const row of arm.results.filter(row => row.static === 'accepted')) {
        assert.deepEqual(row.engines, ['Jco', 'Wasmtime'], 'the compiled task must run on both real engines');
      }
    }
  }
  for (const [id, label] of cases) {
    const stages = arms.map(arm => firstDetection(arm.results.find(row => row.id === id)));
    summary.push('| ' + [label, ...stages].join(' | ') + ' |');
  }
  summary.push('| ' + ['Retry corrected 450 on the same ledger',
    ...arms.map(arm => checkRecovery(arm.results.find(row => row.id === 'stale-amount'), arm.arm))].join(' | ') + ' |');
  summary.push('', 'The stale amount is checked against the frozen approval for the named revision before any receipt or resolution is recorded.',
    'Snapshot, decision journal and receipt stream stay unchanged at the refused dispatch; the boxed runner then records its separate stop event before ops reconciliation.',
    'The stale receipt case reports the correct amounts of 500 and 450. The independent receipt comparison detects the old identifier; the amount rule does not authenticate a receipt.');
  return summary.join('\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  assert.equal(files.length, 3, 'supply the .cavtask, Python and TypeScript result files in that order');
  const arms = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const markdown = summarize(arms);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
  console.log(markdown);
  // Retain compiler diagnostics and the record behind each cell in the Actions log.
  for (const arm of arms) console.log(JSON.stringify(arm));
}
