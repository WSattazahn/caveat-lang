// Summarize the observed diagnostics, dispatch outcomes and recorded receipts.
import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';

const files = process.argv.slice(2);
assert.equal(files.length, 3, 'supply the .cavtask, Python and TypeScript result files in that order');
const arms = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
const cases = [
  ['correct', 'Correct refund'],
  ['missing-field', 'Omitted receipt'],
  ['wrong-agent', 'Manager reports a refund'],
  ['stale-value', 'Old receipt after correction'],
];
const expected = ['synthetic-500', 'synthetic-450'];

function firstDetection(row) {
  if (row.static === 'rejected' && row.runtime === 'not-run') return 'Before execution';
  assert.equal(row.static, 'accepted');
  if (row.runtime === 'rejected') return 'At dispatch';
  assert.equal(row.runtime, 'accepted');
  assert.deepEqual(row.recorded.map(r => r.revision), [1, 2]);
  const matches = row.recorded.every((r, i) => r.receipt === expected[i]);
  assert.equal(row.matchesExpected, matches);
  if (row.id === 'correct') {
    assert.ok(matches, 'the control must match both approved amounts');
    return 'Correct receipts';
  }
  return matches ? 'Undetected' : 'Record comparison';
}

const summary = [
  '## Refund authoring trial',
  '',
  '| Case | .cavtask | Typed Python | TypeScript |',
  '| --- | --- | --- | --- |',
];
for (const arm of arms) {
  assert.deepEqual(arm.results.map(r => r.id).sort(), cases.map(([id]) => id).sort(),
    'each language must report the control and all three mistakes exactly once');
  assert.equal(arm.results.find(row => row.id === 'correct').runtime, 'accepted');
}
for (const [id, label] of cases) {
  const stages = arms.map(arm => firstDetection(arm.results.find(row => row.id === id)));
  summary.push('| ' + [label, ...stages].join(' | ') + ' |');
}
summary.push('', 'The record comparison checks the two persisted receipt IDs against the approved amounts of 500 and 450.');
const markdown = summary.join('\n') + '\n';
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
console.log(markdown);
// Retain compiler diagnostics and the record behind each cell in the Actions log.
for (const arm of arms) console.log(JSON.stringify(arm));
