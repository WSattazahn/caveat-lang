import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadRuntimeFromDirectory } from '../lib/node.mjs';
import { runRipple, validateRipple } from '../lib/ripple.mjs';

const runtime = await loadRuntimeFromDirectory();
const fact = id => ({ kind: 'fact', id, text: id });
const decision = (id, ...because) => ({ kind: 'decision', id, text: id, because });
const record = (entries, ledger) => runRipple(runtime, 'caveat_record', { ledger, entries });
const preview = (ledger, fact) => runRipple(runtime, 'caveat_what_if', { ledger, fact });
const reconsider = (ledger, fact) => runRipple(runtime, 'caveat_reconsider', { ledger, fact, reason: 'Recheck' });
const entries = [
  fact('a'), fact('b'), fact('unrelated'), fact('unused'),
  decision('left', 'a'), decision('right', 'a', 'b'), decision('both', 'left', 'right'),
  decision('other', 'unrelated'),
];

test('Ripple previews and applies a correction with diamond-shaped grounds and independent decisions', () => {
  const { ledger, decisions } = record(entries);
  assert.deepEqual(ledger, entries);
  assert.notEqual(ledger[0], entries[0]);
  assert.deepEqual(decisions[2].grounds.sort(), ['a', 'b']);
  assert.deepEqual(preview(ledger, 'unused').affected, []);
  const hypothetical = preview(ledger, 'b');
  assert.equal(hypothetical.fact, 'b');
  assert.deepEqual(hypothetical.ledger, entries);
  assert.deepEqual(hypothetical.affected, ['right', 'both']);
  const changed = reconsider(ledger, 'b');
  assert.deepEqual(changed.decisions, hypothetical.decisions);
  assert.deepEqual(changed.ledger, [...entries, { kind: 'withdraw', fact: 'b', reason: 'Recheck' }]);
  assert.deepEqual(ledger, entries);
  const again = reconsider(changed.ledger, 'a');
  assert.deepEqual(again.affected, ['left']);
  assert.deepEqual(again.reopened, ['left', 'right', 'both']);
  assert.deepEqual(again.standing, ['other']);
  const extended = record([fact('updated'), decision('replacement', 'updated')], again.ledger);
  assert.deepEqual(extended.standing, ['other', 'replacement']);
  assert.deepEqual(extended.reopened, again.reopened);
  assert.deepEqual(extended.affected, []);
  assert.deepEqual(preview(extended.ledger, 'updated').affected, ['replacement']);
});

test('a fresh inspector can replay a corrected handoff and apply a second correction', () => {
  const plan = record([fact('test'), fact('copy'), fact('db'),
    decision('accept', 'test'), decision('deploy', 'accept', 'db'), decision('notice', 'deploy', 'copy'),
    decision('manual', 'copy'), decision('backup', 'db')]);
  const hypothetical = preview(plan.ledger, 'test');
  assert.deepEqual(hypothetical.ledger, plan.ledger);
  assert.deepEqual(hypothetical.affected, ['accept', 'deploy', 'notice']);
  const corrected = reconsider(plan.ledger, 'test');
  const handoff = JSON.parse(JSON.stringify({ ledger: corrected.ledger }));
  const replay = runRipple(runtime, 'caveat_record', handoff);
  assert.deepEqual(replay.decisions, corrected.decisions);
  assert.deepEqual(replay.standing, ['manual', 'backup']);
  assert.deepEqual(replay.decisions[2].grounds.sort(), ['copy', 'db', 'test']);
  const second = reconsider(replay.ledger, 'db');
  assert.deepEqual(second.affected, ['backup']);
  assert.deepEqual(second.standing, ['manual']);
  assert.deepEqual(second.ledger.slice(-2).map(row => row.fact), ['test', 'db']);
});

test('brief replies keep replayable history with no duplicate details', () => {
  const args = { ledger: entries, fact: 'a', reason: 'bad' };
  for (const [operation, input] of [['caveat_record', { entries }], ['caveat_what_if', { ledger: entries, fact: 'a' }], ['caveat_reconsider', args]]) {
    const { decisions, ...expected } = runRipple(runtime, operation, input);
    const brief = runRipple(runtime, operation, { ...input, brief: true });
    assert.deepEqual(brief, expected);
    assert.ok(decisions.length);
    assert.throws(() => validateRipple(operation, { ...input, brief: 'yes' }), /brief/);
  }
});

test('Ripple treats user wording as data even when it resembles source', () => {
  const text = '"; on record reject "oops";\n💧  ';
  let source;
  const spy = { open(program) { source = program; return runtime.open(program); } };
  const { ledger } = runRipple(spy, 'caveat_record', { entries: [
    { ...fact('constructor'), text }, decision('event', 'constructor'),
  ] });
  assert.equal(source.includes('constructor'), false);
  assert.equal(source.includes('oops'), false);
  assert.equal(ledger[0].text, text);
  assert.deepEqual(reconsider(ledger, 'constructor').affected, ['event']);
  assert.deepEqual(reconsider([fact('x')], 'x').affected, []);
});

test('Ripple checks every reference and refuses malformed or stale history before opening the runtime', () => {
  const changed = reconsider(entries, 'a').ledger;
  for (const input of [
    [], [null], [fact('a'), fact('a')], [fact('a-b')], [fact('a\n')], [fact('x'.repeat(49))],
    [{ ...fact('a'), text: '\n' }], [{ ...fact('a'), text: 'a'.repeat(1025) }], [{ ...fact('a'), because: [] }],
    [decision('a')], [decision('a', 'a')], [decision('b', 'a'), fact('a')],
    [fact('a'), decision('b', 'a', 'a')], [{ kind: 'withdraw', fact: 'a', reason: 'old' }],
  ]) assert.throws(() => validateRipple('caveat_record', { entries: input }));
  assert.throws(() => record([decision('new', 'a')], changed), /withdrawn/);
  assert.throws(() => record([decision('new', 'both')], changed), /reopened/);
  assert.throws(() => reconsider(changed, 'a'), /already withdrawn/);
  assert.throws(() => preview(entries, 'left'), /earlier fact/);
  assert.throws(() => preview(entries, 'missing'), /earlier fact/);
  assert.throws(() => preview([...changed, changed.at(-1)], 'b'), /already withdrawn/);
  assert.throws(() => validateRipple('caveat_reconsider', { ledger: entries, fact: 'a', reason: '' }), /reason/);
  assert.throws(() => validateRipple('caveat_record', { entries, source: 'other' }), /unexpected/);
  assert.throws(() => validateRipple('toString', {}), /unknown/);
});

test('Ripple handles the last available slot including a long dependency chain', () => {
  const chain = [fact('n0')];
  for (let i = 1; i < 95; i++) chain.push(decision('n' + i, 'n' + (i - 1)));
  const result = reconsider(chain, 'n0');
  assert.equal(result.affected.length, 94);
  assert.deepEqual(record([], result.ledger).decisions, result.decisions);
  assert.deepEqual(record(undefined, result.ledger).decisions, result.decisions);
  assert.deepEqual(result.decisions.at(-1).grounds, ['n0']);
  assert.throws(() => record([fact('overflow')], result.ledger), /96/);
});

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
function invoke(args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  return result;
}

test('correction demo and CLI replay the wrong-copy example', () => {
  const demo = invoke(['demo', 'correction', '--json']);
  assert.equal(demo.status, 0, demo.stderr);
  const { result, preview, unchanged } = JSON.parse(demo.stdout);
  assert.deepEqual(result.affected, ['verified', 'announce']);
  assert.deepEqual(result.standing, ['keep_guide']);
  assert.deepEqual(preview, result.affected);
  assert.equal(unchanged, true);
  const called = invoke(['ripple', 'record', '-', '--json'], JSON.stringify({ entries }, null, 2));
  assert.equal(called.status, 0, called.stderr);
  assert.deepEqual(JSON.parse(called.stdout), record(entries));
});

test('CLI replay ignores hypothetical or edited statuses and recomputes from the ledger', () => {
  const hypothetical = preview(entries, 'a');
  hypothetical.standing = ['invented'];
  const result = invoke(['ripple', 'replay', '--json'], JSON.stringify(hypothetical));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), record(entries));
});

test('Ripple stream bounds input, recovers on the next line and never shares ledgers', () => {
  const line = (operation, args) => JSON.stringify({ operation, arguments: args });
  const result = invoke(['ripple', 'stream'], [
    line('caveat_record', { entries }), '{', 'a'.repeat(1048577),
    line('caveat_what_if', { fact: 'a' }), line('caveat_what_if', { ledger: entries, fact: 'a' }),
    line('caveat_record', { entries: [fact('a')] }),
  ].join('\r\n'));
  assert.equal(result.status, 1);
  const rows = result.stdout.trim().split('\n').map(row => JSON.parse(row));
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[0].ledger, entries);
  assert.ok(rows[1].error);
  assert.match(rows[2].error, /1 MiB/);
  assert.match(rows[3].error, /ledger/);
  assert.deepEqual(rows[4].affected, ['left', 'right', 'both']);
  assert.deepEqual(rows[5].ledger, [fact('a')]);
});
