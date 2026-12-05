import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { snapshotBundle } from './snapshots.mjs';
import { checkTask, encodeTask } from './check.mjs';

// Keep a single-field fixture as the real refund example gains an amount field.
const program = 'identifiers limit 32;\nagent payments sends refunded;\nagent support;\nevent refunded revision min 1 max 16, receipt id;';
const task = `program "refund.cav";
agent payments;
abilities none;
perform {
  require whole request.value between 0 and 10000;
  require waiting;
  report refunded { receipt: "synthetic-" + text(request.value) };
}
lookup {
  fail "no lookup";
}
`;
const rt = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
const iface = rt.interface(program);
const check = (source = task, name = 'refund.cav', schema = iface) => checkTask(source, name, schema);

test('preserves single-field task operations checked against the runtime interface', () => {
  const parsed = check();
  assert.equal(parsed.agent, 'payments');
  assert.equal(encodeTask(parsed), 'whole\t0\t10000\nwaiting\nreceipt-number\trefunded\treceipt\tsynthetic-\n\nfail\tno lookup');
  assert.match(encodeTask(check(task.replace('synthetic-', 'other-'))), /\tother-/);
  assert.match(encodeTask(check(task.replace(' + text(request.value)', ''))), /receipt-literal/);
});

test('the current refund task checks against the current refund program', async () => {
  const source = await readFile(new URL('../../examples/tasks/refund-agent/refund.cav', import.meta.url), 'utf8');
  const taskSource = await readFile(new URL('./refund.cavtask', import.meta.url), 'utf8');
  assert.equal(checkTask(taskSource, 'refund.cav', rt.interface(source)).agent, 'payments');
});
for (const [name, source, expected] of [
  ['denied agent', task.replace('agent payments;', 'agent support;'), /cannot report/],
  ['unknown event', task.replace('report refunded', 'report refunded_typo'), /cannot report/],
  ['wrong payload field', task.replace('receipt:', 'result:'), /do not match/],
  ['forged revision field', task.replace('receipt:', 'revision:'), /do not match/],
  ['no waiting check', task.replace('require waiting;', ''), /waiting check/],
  ['no whole-number guard', task.replace('require whole request.value between 0 and 10000;', ''), /whole-number guard/],
  ['invalid bounds', task.replace('between 0 and 10000', 'between 10001 and 10000'), /invalid whole-number range/],
  ['unavailable ability', task.replace('abilities none;', 'abilities http;'), /abilities none/],
  ['trailing instructions', task + 'fail "later";', /trailing source/],
  ['statements after report', task.replace('text(request.value) };\n}', 'text(request.value) };\n  fail "later";\n}'), /terminal statement/],
  ['too much source', task + '#'.repeat(8192), /exceeds/],
]) test('rejects ' + name, () => assert.throws(() => check(source), expected));

test('rejects program mismatch, a newer required field, and an altered field type', () => {
  assert.throws(() => check(task, 'other.cav'), /program name/);
  const extra = rt.interface(program.replace('receipt id;', 'receipt id, extra id;'));
  const number = rt.interface(program.replace('receipt id;', 'receipt min 0 max 1;').replace('noting receipt;', ';'));
  assert.throws(() => check(task, 'refund.cav', extra), /do not match/);
  assert.throws(() => check(task, 'refund.cav', number), /do not match/);
});

const amountProgram = program.replace('receipt id;', 'amount min 0 max 10000, receipt id;');
const amountTask = task.replace('receipt: ', 'amount: request.value, receipt: ');
const checkAmount = (source = amountTask, schema = rt.interface(amountProgram)) => checkTask(source, 'refund.cav', schema);

test('checks a numeric amount and opaque receipt in one bounded report', () => {
  assert.deepEqual(checkAmount().perform[2],
    ['report', 'refunded', 2, 'number-request', 'amount', 'receipt-number', 'receipt', 'synthetic-']);
  assert.deepEqual(checkAmount(amountTask.replace('amount: request.value', 'amount: 500')).perform[2],
    ['report', 'refunded', 2, 'number-literal', 'amount', 500, 'receipt-number', 'receipt', 'synthetic-']);
  const reversed = amountTask.replace('amount: request.value, receipt: "synthetic-" + text(request.value)',
    'receipt: "opaque-receipt", amount: request.value');
  assert.deepEqual(checkAmount(reversed).perform[2],
    ['report', 'refunded', 2, 'receipt-literal', 'receipt', 'opaque-receipt', 'number-request', 'amount']);
});

test('commas within numeric if expressions do not split report fields', () => {
  const conditional = amountTask.replace('amount: request.value', 'amount: if(request.value == 500, 500, 450)');
  assert.deepEqual(checkAmount(conditional).perform[2],
    ['report', 'refunded', 2, 'number-if', 'amount', 500, 500, 450, 'receipt-number', 'receipt', 'synthetic-']);
  assert.throws(() => checkAmount(conditional.replace(', 500, 450', ', 500, 10001')), /event field bounds/);
});

for (const [name, source, error] of [
  ['missing field', task, /fields do not match/],
  ['duplicate field', amountTask.replace('receipt: "synthetic-" + text(request.value)', 'amount: 500'), /fields do not match/],
  ['unexpected field', amountTask.replace('amount:', 'paid:'), /fields do not match/],
  ['runner-owned revision', amountTask.replace('amount:', 'revision:'), /fields do not match/],
  ['string amount', amountTask.replace('amount: request.value', 'amount: "500"'), /value types/],
  ['numeric ID', amountTask.replace('"synthetic-" + text(request.value)', '500'), /value types/],
  ['unguarded numeric request', amountTask.replace('require whole request.value between 0 and 10000;', ''), /whole-number guard/],
  ['out-of-range literal', amountTask.replace('amount: request.value', 'amount: 10001'), /event field bounds/],
  ['fractional literal', amountTask.replace('amount: request.value', 'amount: 0.5'), /value types/],
  ['trailing comma', amountTask.replace('text(request.value) };', 'text(request.value), };'), /value types/],
]) test('rejects a multi-field report with ' + name, () => assert.throws(() => checkAmount(source), error));

test('numeric request bounds cover every value permitted by the guards', () => {
  const schema = rt.interface(amountProgram.replace('amount min 0 max 10000', 'amount min 100 max 500'));
  assert.throws(() => checkAmount(amountTask, schema), /guard is outside/);
  const narrowed = amountTask.replace('require waiting;', 'require whole request.value between 100 and 500;\n  require waiting;');
  assert.equal(checkAmount(narrowed, schema).perform.at(-1)[0], 'report');
  for (const amount of [100, 500]) {
    const literal = amountTask.replace('amount: request.value', 'amount: ' + amount)
      .replace('"synthetic-" + text(request.value)', '"opaque-receipt"')
      .replace('require whole request.value between 0 and 10000;', '');
    assert.equal(checkAmount(literal, schema).perform.at(-1)[0], 'report');
  }
  for (const amount of [99, 501]) {
    assert.throws(() => checkAmount(amountTask.replace('amount: request.value', 'amount: ' + amount), schema), /event field bounds/);
  }
});

test('a report permits at most eight fields in addition to the runner-owned revision', () => {
  for (const count of [8, 9]) {
    const names = Array.from({length: count}, (_, i) => 'field' + i);
    const schema = rt.interface(program.replace('receipt id', names.map(name => name + ' min 0 max 10').join(', ')));
    const report = 'report refunded { ' + names.map((name, i) => name + ': ' + i).join(', ') + ' };';
    const source = task.replace(/report refunded .+;/, report);
    if (count === 8) assert.equal(checkTask(source, 'refund.cav', schema).perform[2][2], 8);
    else assert.throws(() => checkTask(source, 'refund.cav', schema), /exceeds 8 fields/);
  }
});

const claimProgram = await readFile(new URL('../../examples/tasks/claim-checker/claim_checker.cav', import.meta.url), 'utf8');
const claimTask = await readFile(new URL('./claim_checker.cavtask', import.meta.url), 'utf8');
const claimInterface = rt.interface(claimProgram);
const checkClaim = (source, schema = claimInterface) => checkTask(source, 'claim_checker.cav', schema);

test('checks a numeric report against the claim-checking program', () => {
  assert.match(encodeTask(checkClaim(claimTask)), /number-if\tclaim_judged\tconfidence\t1\t90\t10/);
});
for (const [name, source, error] of [
  ['out-of-range selected score', claimTask.replace(', 90, 10', ', 101, 10'), /event field bounds/],
  ['out-of-range fallback score', claimTask.replace(', 90, 10', ', 90, 101'), /event field bounds/],
  ['unreachable conditional', claimTask.replace('value == 1', 'value == 3'), /reachable/],
  ['contradictory guards', claimTask.replace('  require waiting;', '  require whole request.value between 3 and 4;\n  require waiting;'), /cannot both pass/],
  ['unguarded conditional input', claimTask.replace('require whole request.value between 1 and 2;', ''), /whole-number guard/],
  ['a string in the numeric field', claimTask.replace('if(request.value == 1, 90, 10)', '"high"'), /value types/],
]) test('rejects ' + name, () => assert.throws(() => checkClaim(source), error));

test('detects narrower numeric bounds in a revised Caveat program', () => {
  const narrower = rt.interface(claimProgram.replace('confidence min 0 max 100;', 'confidence min 0 max 80;'));
  assert.throws(() => checkClaim(claimTask, narrower), /event field bounds/);
});

const snapshotProgram = await readFile(new URL('./snapshot_claim.cav', import.meta.url), 'utf8');
const snapshotTask = await readFile(new URL('./snapshot_claim.cavtask', import.meta.url), 'utf8');
const checkSnapshot = (source, schema = rt.interface(snapshotProgram)) => checkTask(source, 'snapshot_claim.cav', schema);
const bundle = value => snapshotBundle(Buffer.from(JSON.stringify(value)));

test('a snapshot report binds a typed number and its actual input ID', () => {
  assert.equal(encodeTask(checkSnapshot(snapshotTask)).split('\n')[1],
    'snapshot-score\tclaim_judged\tconfidence\tsnapshot\t90\t10');
});
test('snapshot report cannot omit or misspell the program ID field', () => {
  assert.throws(() => checkSnapshot(snapshotTask.replace('snapshot: snapshot.id', 'source: snapshot.id')), /number and ID/);
  assert.throws(() => checkSnapshot(snapshotTask.replace(', snapshot: snapshot.id', '')), /report fields/);
});
test('snapshot scoring is refused if any possible score is outside the ledger field bounds', () => {
  for (const limits of ['confidence min 11 max 100', 'confidence min 0 max 89']) {
    const narrower = rt.interface(snapshotProgram.replace('confidence min 0 max 100', limits));
    assert.throws(() => checkSnapshot(snapshotTask, narrower), /scores do not fit/);
  }
  const exact = rt.interface(snapshotProgram.replace('confidence min 0 max 100', 'confidence min 10 max 90'));
  assert.deepEqual(checkSnapshot(snapshotTask, exact).perform[1].slice(-2), [90, 10]);
});
test('snapshot digests reflect text bytes, not the version number or caller label', () => {
  const [a] = bundle([{version: 1, text: 'abc'}]);
  assert.equal(a.id, 'sha256-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(bundle([{version: 2, text: 'abc'}])[0].id, a.id);
  assert.notEqual(bundle([{version: 1, text: 'abcd'}])[0].id, a.id);
  assert.throws(() => bundle([{version: 1, text: 'abcd', id: a.id}]), /unique version/);
});
test('duplicate versions, control characters, empty and oversized text fail closed', () => {
  for (const value of [
    [{version: 1, text: 'a'}, {version: 1, text: 'b'}],
    [{version: 1, text: 'a\n'}],
    [{version: 1, text: ''}],
    [{version: 1, text: 'a'.repeat(2049)}],
    [{version: 0, text: 'a'}],
  ]) assert.throws(() => bundle(value), /unique version/);
  assert.throws(() => snapshotBundle(Buffer.alloc(16385)), /exceeds/);
});

import { createHash } from 'node:crypto';
import { classifySnapshot, snapshotRequest } from './snapshots.mjs';
import { verifyTaskBinding } from './checked-task.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');

test('checked loader requires the exact program, agent and byte buffer', () => {
  const program = 'synthetic program';
  const component = Buffer.from('synthetic Wasm bytes');
  const record = { schema: 'caveat-experimental-task-binding/1', status: 'built',
    abilities: [], taskSha256: '0'.repeat(64), agent: 'judge',
    programSha256: hash(program), componentSha256: hash(component) };
  verifyTaskBinding(record, program, 'judge', component);
  assert.throws(() => verifyTaskBinding(record, program + '\n', 'judge', component), /program mismatch/);
  assert.throws(() => verifyTaskBinding(record, program, 'reviewer', component), /agent mismatch/);
  assert.throws(() => verifyTaskBinding(record, program, 'judge', Buffer.from('other bytes')), /component mismatch/);
  assert.throws(() => verifyTaskBinding(null, program, 'judge', component), /invalid checked task build record/);
  assert.throws(() => verifyTaskBinding({ ...record, abilities: ['extra'] }, program, 'judge', component), /invalid checked task build record/);
});

test('the snapshot adapter abstains on withdrawn or quoted claims and excludes text from the request', () => {
  assert.equal(classifySnapshot('Runtime dependencies: none.'), 1);
  assert.equal(classifySnapshot('Runtime dependencies: present.'), 2);
  for (const text of [
    'The old note claimed "no runtime dependencies", then withdrew it.',
    '"Runtime dependencies: none." is no longer the approved statement.',
    'Runtime dependencies: present. Runtime dependencies: none.',
  ]) assert.equal(classifySnapshot(text), 0);
  const text = 'Runtime dependencies: none.';
  const registry = bundle([{ version: 1, text }]);
  const doc = registry[0].id;
  assert.deepEqual(snapshotRequest(registry, 1, doc), { doc, version: 1, classification: 1 });
  assert.equal(snapshotRequest(registry, 1, 'sha256-' + '0'.repeat(64)).classification, 0);
  assert.equal(snapshotRequest(registry, 2, doc).classification, 0);
  assert(!JSON.stringify(registry).includes(text));
});

test('check and build reject malformed UTF-8 in either input with a filename', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { tmpdir } = await import('node:os');
  const { readUtf8 } = await import('./checked-task.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'caveat-task-encoding-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const taskFile = join(directory, 'refund.cavtask');
  const programFile = join(directory, 'refund.cav');
  const argv = fileURLToPath(new URL('./task.mjs', import.meta.url));
  const broken = Buffer.from([10, 35, 32, 0xe9, 10]);
  const rawProgram = Buffer.from(program + '\r\n# café\r\n');
  await writeFile(programFile, rawProgram);
  await writeFile(taskFile, task);
  assert.deepEqual(Buffer.from(await readUtf8(programFile)), rawProgram);
  const good = spawnSync(process.execPath, [argv, 'check', taskFile, programFile], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).programSha256, hash(rawProgram));
  for (const [file, valid, label] of [
    [taskFile, Buffer.from(task), 'refund.cavtask'],
    [programFile, rawProgram, 'refund.cav'],
  ]) {
    await writeFile(file, Buffer.concat([valid, broken]));
    for (const mode of ['check', 'build']) {
      // A bad source must stop before resolving or calling a toolchain.
      const tail = mode === 'build' ? [join(directory, 'output'), 'unused-wasm-tools'] : [];
      const run = spawnSync(process.execPath, [argv, mode, taskFile, programFile, ...tail], { encoding: 'utf8' });
      assert.equal(run.status, 1);
      assert.equal(run.stdout, '');
      assert.equal(run.stderr.trim(), 'Invalid UTF-8 in ' + label);
    }
    await writeFile(file, valid);
  }
});
