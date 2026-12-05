// Exercise the draft checker and its compiled interpreter on the same refund revisions.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkedComponent } from '../../checked-task.mjs';
import { createJcoBox } from '../../../../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../../../../kit/lib/node.mjs';
import { openRunner } from '../../../../kit/lib/run.mjs';
import { fileStore } from '../../../../kit/lib/starter-node.mjs';

const { values } = parseArgs({ options: Object.fromEntries(
  ['repo', 'python', 'jco-root', 'wasm-tools', 'target-dir', 'control-component'].map(key => [key, { type: 'string' }]),
) });
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
if (values.repo) assert.equal(resolve(values.repo), resolve(repo), '--repo must name this checkout');
for (const option of ['python', 'jco-root', 'wasm-tools']) assert(values[option], 'missing --' + option);
const taskDirectory = join(repo, 'experiments/task-language');
const checker = join(taskDirectory, 'task.mjs');
const program = join(repo, 'examples/tasks/refund-agent/refund.cav');
const control = await readFile(join(taskDirectory, 'refund.cavtask'), 'utf8');
const source = await readFile(program, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const jcoRequire = createRequire(join(resolve(values['jco-root']), 'package.json'));
const jco = await import(pathToFileURL(jcoRequire.resolve('@bytecodealliance/jco')).href);
const expected = [
  { revision: 1, receipt: 'synthetic-500' },
  { revision: 2, receipt: 'synthetic-450' },
];

function replaceOnce(before, after) {
  assert.equal(control.split(before).length, 2, 'refund task no longer contains one ' + before);
  return control.replace(before, after);
}
const cases = [
  { id: 'correct', input: control },
  { id: 'missing-field', input: replaceOnce('receipt: "synthetic-" + text(request.value)', ''), error: /unknown statement/ },
  { id: 'wrong-agent', input: replaceOnce('agent payments;', 'agent manager;'), error: /manager cannot report refunded/ },
  { id: 'stale-value', input: replaceOnce('"synthetic-" + text(request.value)', '"synthetic-500"') },
];

function command(executable, args) {
  const result = spawnSync(executable, args, { cwd: repo, encoding: 'utf8', timeout: 600000, maxBuffer: 8 << 20 });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(executable + ' terminated by ' + result.signal);
  return result;
}
function checked(executable, args) {
  const r = command(executable, args);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout;
}

async function runJco(guest, directory) {
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME), source,
    store: await fileStore(directory), agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }), tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component: guest, grant: {},
    }],
  });
  let state;
  try {
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      assert.equal((await runner.send('request_refund', { order, amount }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    }
    state = { view: runner.view(), explain: await runner.explain() };
  } finally { await runner.close(); }
  for (const file of ['events.jsonl', 'runner.json']) state[file] = (await readFile(join(directory, file))).toString('hex');
  return state;
}

const dir = await mkdtemp(join(tmpdir(), 'caveat-refund-trial-'));
const results = [];
try {
  for (const {id, input, error} of cases) {
    const task = join(dir, id + '.cavtask');
    await writeFile(task, input, 'utf8');
    const result = command(process.execPath, [checker, 'check', task, program]);
    const row = {id, taskSha256: sha(input)};
    if (error) {
      assert.equal(result.status, 1, id + ' should fail the actual checker');
      assert.match(result.stderr, error);
      results.push({...row, static: 'rejected', diagnostic: result.stderr.trim(), runtime: 'not-run', oracle: 'not-run'});
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'checked');
    const build = join(dir, id);
    let component = id === 'correct' && values['control-component'];
    if (!component) {
      checked(process.execPath, [checker, 'build', task, program, build, values['wasm-tools'], values['target-dir'] || join(dir,'target')]);
      component = join(build, 'task.wasm');
    }
    const binding = JSON.parse(await readFile(join(dirname(component), 'task-binding.json'), 'utf8'));
    assert.equal(binding.taskSha256, row.taskSha256, 'sidecar must identify the tested source');
    const guest = await checkedComponent(component, source, 'payments');
    const jcoResult = await runJco(guest, join(dir, id + '-store'));
    const wasmtimeResult = JSON.parse(checked(values.python, [
      join(repo, 'scripts/fixtures/real-box-parity/run.py'), 'checked-run', program, component,
    ]));
    assert.deepEqual(jcoResult, wasmtimeResult, 'the two real engine results disagree');
    assert.equal(sha(await readFile(component)), sha(guest), 'component changed between runs');
    const receipts = jcoResult.explain.events.filter(x => x.event === 'refunded').map(x => x.payload);
    const revisions = jcoResult.explain.decisions.find(x => x.name === 'refund').revisions;
    assert.deepEqual(revisions.map(r => r.value), [500, 450]);
    assert.deepEqual(revisions.map(r => r.outcome.value), [1, 1]);
    const matches = isDeepStrictEqual(receipts, expected);
    assert.equal(matches, id === 'correct', 'receipt oracle self-check failed');
    if (id === 'stale-value') assert.deepEqual(receipts, [expected[0], {revision: 2, receipt: 'synthetic-500'}]);
    results.push({...row, static: 'accepted', runtime: 'accepted', oracle: matches ? 'match' : 'mismatch',
      recorded: receipts, matchesExpected: matches, approvedAmounts: revisions.map(r => r.value),
      engines: ['Jco', 'Wasmtime'], componentSha256: sha(guest)});
  }
  console.log(JSON.stringify({arm: 'cavtask', expected, results}, null, 2));
} finally { await rm(dir, {recursive: true, force: true}); }
