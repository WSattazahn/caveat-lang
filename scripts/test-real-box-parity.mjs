// Run the WAT baseline or compare independent Rust and C components on both real boxes.
// Optional engines belong to the test environment, not the published packages.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox } from '../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../kit/lib/node.mjs';
import { openRunner } from '../kit/lib/run.mjs';
import { fileStore } from '../kit/lib/starter-node.mjs';

const [python, jcoRoot, ...guests] = process.argv.slice(2);
assert(python && jcoRoot && [0, 2].includes(guests.length),
  'usage: node scripts/test-real-box-parity.mjs <python> <jco-install-directory> [<rust.wasm> <c.wasm>]');
const jcoRequire = createRequire(join(resolve(jcoRoot), 'package.json'));
const jco = await import(pathToFileURL(jcoRequire.resolve('@bytecodealliance/jco')).href);
const fixtures = fileURLToPath(new URL('./fixtures/real-box-parity/', import.meta.url));
const source = fileURLToPath(new URL('../examples/tasks/refund-agent/refund.cav', import.meta.url));
const runPython = (...args) => {
  const run = spawnSync(python, [join(fixtures, 'run.py'), ...args], {
    encoding: 'utf8', timeout: 90000, windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
};

async function testGuest(dir, component, label, expectedReceipts) {
  const storeDirectory = join(dir, label);
  const digest = () => readFile(component).then(bytes => createHash('sha256').update(bytes).digest('hex'));
  const sha256 = await digest();
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: await readFile(source, 'utf8'),
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component, grant: {},
    }],
  });
  let result;
  try {
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      assert.equal((await runner.send('request_refund', { order, amount }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed', 'Jco must produce a real receipt');
    }
    result = { view: runner.view(), explain: await runner.explain() };
  } finally {
    await runner.close();
  }
  for (const filename of ['events.jsonl', 'runner.json']) {
    result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
  }
  const pythonResult = JSON.parse(runPython('run', source, component));
  assert.equal(await digest(), sha256, 'both engines must read an unchanged component');
  assert.deepEqual(pythonResult, result, label + ': real engines must agree on records and explanations');
  const [first, second] = result.explain.decisions.find(series => series.name === 'refund').revisions;
  assert.equal(first.value, 500);
  assert.equal(first.status, 'superseded');
  assert.deepEqual(first.history.find(event => event.change === 'reopened')?.because, ['approvals@2']);
  assert.equal(second.value, 450);
  assert.deepEqual(second.grounds.evidence, ['tickets@2']);
  assert.deepEqual(second.outcome.because, ['receipts@2']);
  assert.equal(second.outcome.value, 1);
  assert.deepEqual(
    result.explain.events.filter(event => event.event === 'refunded').map(event => event.payload),
    expectedReceipts.map((receipt, index) => ({ revision: index + 1, receipt })),
  );
  console.log(label + ': Jco and Wasmtime agree; component SHA-256 ' + sha256);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, label + '_sha256=' + sha256 + '\n');
  }
  return { result, sha256 };
}

// D119: a try may create only one linear memory, so that grant.memoryMb holds
// for the whole try. The WAT baseline with its memory's module instantiated a
// second time must fail every try on both engines, with the same records.
async function testSecondMemoryRefused(dir) {
  const once = '  (core instance $store (instantiate $storage))\n';
  const wat = await readFile(join(fixtures, 'receipt.wat'), 'utf8');
  assert.equal(wat.split(once).length, 2, 'receipt.wat must instantiate its storage module once');
  const twiceWat = join(dir, 'memory-twice.wat');
  await writeFile(twiceWat, wat.replace(once, once + '  (core instance $spare (instantiate $storage))\n'));
  const component = join(dir, 'memory-twice.wasm');
  runPython('compile', twiceWat, component);
  const storeDirectory = join(dir, 'memory-twice');
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: await readFile(source, 'utf8'),
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component, grant: {},
    }],
  });
  let result;
  try {
    assert.equal((await runner.send('request_refund', { order: 'T-1', amount: 500 }, { agent: 'support' })).accepted, true);
    assert.equal((await runner.send('approve', { order: 'T-1' }, { agent: 'manager' })).accepted, true);
    await runner.idle();
    assert.equal(runner.view().bindings.refund.status, 'needs a person', 'Jco must refuse the second memory');
    result = { view: runner.view(), explain: await runner.explain() };
  } finally {
    await runner.close();
  }
  for (const filename of ['events.jsonl', 'runner.json']) {
    result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
  }
  assert.deepEqual(JSON.parse(runPython('stopped', source, component)), result,
    'D119: real engines must both refuse a second memory, with the same records');
  console.log('D119: Jco and Wasmtime both refuse a second linear memory in one try.');
}

const dir = await mkdtemp(join(tmpdir(), 'caveat-real-box-parity-'));
try {
  if (guests.length === 0) {
    const component = join(dir, 'receipt.wasm');
    runPython('compile', join(fixtures, 'receipt.wat'), component);
    await testGuest(dir, component, 'WAT', ['real-engine-fixture', 'real-engine-fixture']);
    await testSecondMemoryRefused(dir);
  } else {
    const receipts = ['synthetic-500', 'synthetic-450'];
    const rust = await testGuest(dir, resolve(guests[0]), 'Rust', receipts);
    const c = await testGuest(dir, resolve(guests[1]), 'C', receipts);
    assert.notEqual(rust.sha256, c.sha256, 'the two languages must supply different component bytes');
    assert.deepEqual(rust.result, c.result, 'all four runs must agree');
    console.log('Rust and C × Jco and Wasmtime: 4/4 agree on events.jsonl, runner.json, view and explain.');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
