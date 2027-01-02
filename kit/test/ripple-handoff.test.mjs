import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runHandoff } from '../bin/ripple-handoff.mjs';
import { loadRuntimeFromDirectory } from '../lib/node.mjs';

const runtime = await loadRuntimeFromDirectory();
const original = {
  facts: { L: 'Linux passed', W: 'Windows passed', F: 'Format review', N: 'Notes approved', R: 'Reserve' },
  because: {
    publish: ['bundle', 'N'], bundle: ['linux_pkg', 'win_pkg'], linux_pkg: ['L', 'F'],
    win_pkg: ['W', 'F'], trailer: ['N'],
  },
  withdrawals: [{ fact: 'W', reason: 'A stale build passed' }],
};

test('out-of-order labels, overlap and a correction with no impact', () => {
  const input = structuredClone(original);
  const one = runHandoff(runtime, { ...input, preview: 'F' });
  assert.deepEqual(one.handoff, original);
  assert.deepEqual(one.preview, { fact: 'F', affected: ['linux_pkg'] });
  assert.deepEqual(one.changes, [{ fact: 'W', affected: ['win_pkg', 'bundle', 'publish'] }]);
  assert.deepEqual(one.standing, ['linux_pkg', 'trailer']);
  const two = runHandoff(runtime, {
    ...one.handoff, withdrawals: [...one.handoff.withdrawals,
      { fact: 'R', reason: 'Unused' }, { fact: 'F', reason: 'Outdated spec' }],
  });
  assert.deepEqual(two.changes, [...one.changes, { fact: 'R', affected: [] }, one.preview]);
  assert.deepEqual(two.standing, ['trailer']);
  assert.deepEqual(input, original);
});

test('case, punctuation, special object keys and source-like text stay data', () => {
  const source = '"; on record reject "oops";';
  const facts = { W: source, w: 'lowercase', ['__proto__']: 'literal' };
  const because = { 'Win-01.zip': ['W'], '🌐 Map': ['w'], constructor: ['__proto__'], [source]: ['constructor'] };
  const spy = { open(program) {
    assert.doesNotMatch(program, /oops|__proto__|constructor|Win-01/);
    return runtime.open(program);
  } };
  const result = runHandoff(spy, { facts, because, withdrawals: [{ fact: 'W', reason: source }] });
  assert.deepEqual(result.reopened, ['Win-01.zip']);
  assert.deepEqual(result.standing, ['🌐 Map', 'constructor', source]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.handoff.facts)), facts);
});

test('invalid history fails before any runtime work', () => {
  const never = { open() { assert.fail('invalid handoff reached runtime'); } };
  const invalid = [
    [{ facts: [] }, /facts/], [{ because: { W: ['F'] } }, /duplicate/],
    [{ because: { a: ['b'], b: ['a'] } }, /cycle/], [{ because: { A: ['B'] } }, /unknown/],
    [{ because: { A: ['L', 'L'] } }, /unique/], [{ because: { A: [] } }, /unique/],
    [{ because: { ' ': ['L'] } }, /nonblank/], [{ preview: 'W' }, /already withdrawn/],
    [{ preview: 'publish' }, /name a fact/], [{ preview: false }, /name a fact/],
    [{ withdrawals: [{ fact: 'W', reason: '' }] }, /nonblank/],
    [{ withdrawals: [...original.withdrawals, ...original.withdrawals] }, /already withdrawn/],
    [{ withdrawals: [{ fact: 'W', reason: 'bad', other: true }] }, /accepts only/],
    [{ withdrawals: [{ fact: 'missing', reason: 'bad' }] }, /name a fact/],
    [{ rule: 'execute me' }, /accepts only/], [{ withdrawals: Array(87).fill({}) }, /96/],
  ];
  for (const [delta, expected] of invalid) {
    assert.throws(() => runHandoff(never, { ...original, ...delta }), expected);
  }
});

function invoke(mode, input, status = 0) {
  const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'ripple', mode, '--json'], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

test('compact inputs reject duplicate JSON keys before an edge can disappear', () => {
  const repeated = String.raw`{"facts":{"W":"Win","L":"Linux"},"because":{"Ship":["W"],"Sh\u0069p":["L"]}}`;
  assert.match(invoke('handoff', repeated, 1).error, /duplicate JSON key/);
  const report = '{"schema":"caveat-ripple-handoff/0.1","handoff":' + repeated + '}';
  assert.match(invoke('replay', report, 1).error, /duplicate JSON key/);
  const facts = { W: 'A "key": x', L: 'C:\\folder\\' };
  assert.deepEqual(invoke('handoff', { facts, because: {} }).handoff.facts, facts);
});

test('a fresh CLI replays only confirmed history and ignores edited summaries', () => {
  const result = invoke('handoff', { ...original, preview: 'L' });
  const expected = runHandoff(runtime, original);
  assert.deepEqual(invoke('replay', { ...result, standing: [], reopened: [], changes: [] }), expected);
  assert.deepEqual(invoke('replay', result.handoff), expected);
  assert.match(invoke('handoff', { ...original, preview: 'W' }, 1).error, /already withdrawn/);
});
