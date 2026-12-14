import assert from 'node:assert/strict';
import { checkedComponent, readUtf8 } from './checked-task.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox } from '../../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { openRunner } from '../../kit/lib/run.mjs';
import { fileStore } from '../../kit/lib/starter-node.mjs';

const [python, jcoRoot, wasm] = process.argv.slice(2);
assert(python && jcoRoot && wasm, 'usage: test-claim-parity.mjs PYTHON JCO_ROOT TASK_WASM');
const component = resolve(wasm);
const jcoRequire = createRequire(join(resolve(jcoRoot), 'package.json'));
const jco = await import(pathToFileURL(jcoRequire.resolve('@bytecodealliance/jco')).href);
const source = fileURLToPath(new URL('../../examples/tasks/claim-checker/claim_checker.cav', import.meta.url));
const input = fileURLToPath(new URL('./claim-inputs.json', import.meta.url));
const steps = JSON.parse(await readFile(input, 'utf8'));

function pythonRun(mode) {
  const run = spawnSync(python, [fileURLToPath(new URL('./run_claim.py', import.meta.url)),
    mode, source, input, component], {
    encoding: 'utf8', timeout: 120000, windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const directory = await mkdtemp(join(tmpdir(), 'caveat-claim-parity-'));
try {
  const bytes = await readFile(component);
  const sourceText = await readUtf8(source);
  const guest = await checkedComponent(component, sourceText, 'judge');
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: sourceText, store: await fileStore(directory),
    agent: 'runner', generateKey: req => 'claim-' + req.id, box: createJcoBox({ jco }),
    tasks: [{ agent: 'judge', answers: 'check', start: 'check_started', stop: 'check_stopped',
      attempts: 1, timeout: 15000, component: guest, grant: {} }],
  });
  const result = { views: [] };
  try {
    for (const step of steps) {
      assert.equal((await runner.send(step.event, step.payload, { agent: 'host' })).accepted, true);
      await runner.idle();
      const view = runner.view();
      assert.equal(view.bindings.check.status, step.status);
      assert.equal(view.bindings.approval.verdict, step.verdict);
      assert.equal(view.bindings.approval.last_confidence, step.confidence);
      result.views.push(view);
    }
    result.explain = await runner.explain();
  } finally {
    await runner.close();
  }
  for (const name of ['events.jsonl', 'runner.json']) {
    result[name] = (await readFile(join(directory, name))).toString('hex');
  }
  const approval = result.explain.decisions.find(row => row.name === 'approval').revisions[0];
  assert.equal(approval.status, 'reopened');
  assert.deepEqual(new Set(approval.grounds.evidence), new Set(['docs@1', 'judgments@1']));
  assert.deepEqual(approval.history.find(step => step.change === 'reopened').because, ['file_change']);
  assert.deepEqual(result.explain.events.filter(row => row.event === 'claim_judged').map(row => row.payload),
    [{ revision: 1, confidence: 90 }, { revision: 2, confidence: 10 }]);
  assert.deepEqual(pythonRun('boxed'), result, 'Wasmtime and Jco must produce the same records and views');
  const { 'runner.json': referenceBytes, ...reference } = pythonRun('reference');
  const { 'runner.json': boxedBytes, ...boxedLedger } = result;
  assert.deepEqual(reference, boxedLedger, 'The offline example must agree on events, views and explanations');
  const parseRunner = hex => JSON.parse(Buffer.from(hex, 'hex').toString('utf8'));
  const referenceState = parseRunner(referenceBytes);
  const boxedState = parseRunner(boxedBytes);
  // The box always offers a lookup export (failing with "no lookup", which
  // D122 records as a lookup error); the reference task has no lookup.
  assert.equal(boxedState.requests['check@3'].lookup_called, true);
  assert.equal(referenceState.requests['check@3'].lookup_called, false);
  assert.deepEqual(boxedState.requests['check@3'].failures, [
    { step: 'perform', attempt: 1, reason: 'error' },
    { step: 'lookup', reason: 'error' },
  ]);
  boxedState.requests['check@3'].lookup_called = false;
  boxedState.requests['check@3'].failures = boxedState.requests['check@3'].failures.filter(f => f.step !== 'lookup');
  assert.deepEqual(boxedState, referenceState, 'only the explicitly absent offline lookup may differ');
  assert.deepEqual(await readFile(component), bytes);
  console.log('Claim parity: all three runs agree on event bytes, views and explanations. Boxed runner state agrees exactly; the offline reference has no lookup.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
