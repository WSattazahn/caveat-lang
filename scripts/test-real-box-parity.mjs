// Run the WAT baseline or compare independent Rust and C components on both real boxes.
// Optional engines belong to the test environment, not the published packages.
import assert from 'node:assert/strict';
import { checkedComponent, readUtf8 } from '../experiments/task-language/checked-task.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox } from '../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../kit/lib/node.mjs';
import { openRunner } from '../kit/lib/run.mjs';
import { fileStore } from '../kit/lib/starter-node.mjs';

const [python, jcoRoot, ...guests] = process.argv.slice(2);
assert(python && jcoRoot && [0, 2, 3].includes(guests.length),
  'usage: node scripts/test-real-box-parity.mjs <python> <jco-install-directory> [<rust.wasm> <c.wasm> [<task.wasm>]]');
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
  const sourceText = label === 'Task-language' ? await readUtf8(source) : await readFile(source, 'utf8');
  const guest = label === 'Task-language' ? await checkedComponent(component, sourceText, 'payments') : component;
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: sourceText,
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component: guest, grant: {},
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
  const pythonResult = JSON.parse(runPython(label === 'Task-language' ? 'checked-run' : 'run', source, component));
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
    expectedReceipts.map((receipt, index) => ({ revision: index + 1, receipt, amount: [500, 450][index] })),
  );
  console.log(label + ': Jco and Wasmtime agree; component SHA-256 ' + sha256);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, label + '_sha256=' + sha256 + '\n');
  }
  return { result, sha256 };
}

const dir = await mkdtemp(join(tmpdir(), 'caveat-real-box-parity-'));
try {
  if (guests.length === 0) {
    const component = join(dir, 'receipt.wasm');
    runPython('compile', join(fixtures, 'receipt.wat'), component);
    await testGuest(dir, component, 'WAT', ['real-engine-fixture', 'real-engine-fixture']);
  } else {
    const receipts = ['synthetic-500', 'synthetic-450'];
    const rust = await testGuest(dir, resolve(guests[0]), 'Rust', receipts);
    const c = await testGuest(dir, resolve(guests[1]), 'C', receipts);
    assert.notEqual(rust.sha256, c.sha256, 'the two languages must supply different component bytes');
    assert.deepEqual(rust.result, c.result, 'all four runs must agree');
    if (guests[2]) {
      const task = await testGuest(dir, resolve(guests[2]), 'Task-language', receipts);
      assert(![rust.sha256, c.sha256].includes(task.sha256), 'task interpreter must be a separate component');
      assert.deepEqual(task.result, rust.result, 'all six runs must agree');
      console.log('Caveat task, Rust and C x Jco and Wasmtime: 6/6 agree on records and explanations.');
    }
    console.log('Rust and C × Jco and Wasmtime: 4/4 agree on events.jsonl, runner.json, view and explain.');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
