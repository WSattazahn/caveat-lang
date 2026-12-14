import assert from 'node:assert/strict';
import test from 'node:test';
import { loadKit } from '../actions/pr-ledger/pr-ledger.mjs';
import '../web/pr-impact-data.js';
import { choices, demo, formatterReplay, parseNumbers, replay } from '../web/pr-pilot-model.mjs';

const { runtime } = await loadKit();
const sample = demo(globalThis.PR_IMPACT_DATA);
const mac = 'replay / macos-latest';
const check = (appId, name, conclusion = 'success') => ({
  key: JSON.stringify([appId, name]), app: 'CI', appId, name, conclusion,
});

test('the real formatter counts stay fixed as the viewer disputes and restores the earlier pass', () => {
  const original = formatterReplay(runtime, false);
  const after = formatterReplay(runtime, true);
  assert.deepEqual(original.map(r => [r.row.pr, r.row.files, r.check.conclusion, r.status]), [
    [15520, 0, 'success', 'retained'], [15566, 1325, 'success', 'retained'],
  ]);
  assert.deepEqual(after[0].journal.map(j => j.change), ['committed', 'reopened']);
  assert.deepEqual(after[0].grounds, original[0].grounds);
  assert.deepEqual(after[0].row, original[0].row);
  assert.deepEqual(after[1], original[1]);
  assert.deepEqual(formatterReplay(runtime, false), original);
});

test('the saved example uses the ledger evidence for exactly five merges', () => {
  assert.equal(sample.repo, 'WSattazahn/caveat-lang');
  assert.equal(sample.demo, true);
  assert.deepEqual(sample.rows.map(r => [r.pr, r.checks.map(c => c.conclusion)]), [
    [557, []], [558, ['success']], [559, ['success']], [560, ['cancelled']], [561, ['success']],
  ]);
  assert.deepEqual(choices(sample.rows).map(c => [c.key, c.passes]), [[mac, 3]]);
  const all = replay(runtime, sample.rows, mac, new Set(sample.rows.map(r => r.pr)));
  assert.deepEqual(all.map(r => r.status), ['gap', 'review', 'review', 'other', 'review']);
});

test('a scoped dispute reopens only selected passing PRs and keeps the original grounds', () => {
  const before = structuredClone(sample.rows);
  const baseline = replay(runtime, sample.rows, mac);
  const scoped = replay(runtime, sample.rows, mac, new Set([557, 559, 560, 999]));
  assert.deepEqual(baseline.map(r => r.status), ['gap', 'retained', 'retained', 'other', 'retained']);
  assert.deepEqual(scoped.map(r => r.status), ['gap', 'retained', 'review', 'other', 'retained']);
  for (const i of [0, 1, 3, 4]) assert.deepEqual(scoped[i], baseline[i]);
  assert.deepEqual(scoped[2].grounds, ['passed@1']);
  assert.deepEqual(scoped[2].journal.map(j => [j.value, j.change, j.because]), [
    [559, 'committed', ['passed@1']], [559, 'reopened', ['finding']],
  ]);
  assert.deepEqual(replay(runtime, sample.rows, mac), baseline);
  assert.deepEqual(sample.rows, before);
});

test('choices count passes by exact app ID and check name, ignoring rows with read errors', () => {
  const first = check(1, 'build');
  const second = check(2, 'build');
  const space = check(1, 'build ', 'failure');
  const rows = [
    { pr: 1, checks: [first, second, space] },
    { pr: 2, checks: [second] },
    { pr: 3, checks: [first, check(3, 'ignored')], error: 'Incomplete history' },
  ];
  assert.deepEqual(choices(rows).map(c => [c.appId, c.name, c.passes]), [
    [2, 'build', 2], [1, 'build', 1], [1, 'build ', 0],
  ]);
  const disputed = new Set([1, 2, 3]);
  assert.deepEqual(replay(runtime, rows, first.key, disputed).map(r => r.status), ['review', 'gap', 'gap']);
  assert.deepEqual(replay(runtime, rows, second.key, disputed).map(r => r.status), ['review', 'review', 'gap']);
});

test('neither gaps nor other conclusions create simulated approvals', () => {
  const rows = ['pending', 'ambiguous', 'cancelled', 'skipped', 'neutral', 'failure', 'timed_out']
    .map((conclusion, i) => ({ pr: i + 1, checks: [check(1, 'unit', conclusion)] }));
  rows.push({ pr: 8, checks: [] }, { pr: 9, error: 'GitHub unavailable', checks: [check(1, 'unit')] });
  const disputed = new Set(rows.map(r => r.pr));
  const results = replay({ open: () => assert.fail('no evidence of a pass') }, rows, check(1, 'unit').key, disputed);
  assert.deepEqual(results.map(r => r.status), ['gap', 'gap', 'other', 'other', 'other', 'other', 'other', 'gap', 'gap']);
  assert.ok(results.every(r => !r.grounds && !r.journal));
});

test('PR input distinguishes a blank sample from an explicit replay and rejects malformed IDs', () => {
  assert.equal(parseNumbers('   '), undefined);
  assert.deepEqual(parseNumbers('  #51, 3 , #999999999 '), [51, 3, 999999999]);
  for (const input of [',', '1,', '1,,2', '#0', '01', '-5', '2.5', '2e2', '1 2', '1000000000', '1/other']) {
    assert.throws(() => parseNumbers(input), /PR numbers/);
  }
});

test('a rejected event closes the Caveat session and never yields an approval', () => {
  let closed = 0;
  const rejecting = { open: () => ({
    dispatch: event => ({ outcome: event === 'green' ? 'accepted' : 'rejected' }),
    close: () => closed++,
  }) };
  assert.throws(() => replay(rejecting, sample.rows, mac, new Set([558])), /rejected/);
  assert.equal(closed, 1);
});
