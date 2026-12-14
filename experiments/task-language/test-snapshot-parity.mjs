import assert from 'node:assert/strict';
import { checkedComponent, readUtf8 } from './checked-task.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox } from '../../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { openRunner } from '../../kit/lib/run.mjs';
import { fileStore } from '../../kit/lib/starter-node.mjs';
import { snapshotBundle, snapshotRequest } from './snapshots.mjs';

const [python, jcoRoot, wasm, alternateBundle] = process.argv.slice(2);
assert(python && jcoRoot && wasm, 'usage: test-snapshot-parity.mjs PYTHON JCO_ROOT TASK_WASM [ALTERNATE_BUNDLE]');
const component = resolve(wasm);
const rel = name => fileURLToPath(new URL(name, import.meta.url));
const require = createRequire(join(resolve(jcoRoot), 'package.json'));
const jco = await import(pathToFileURL(require.resolve('@bytecodealliance/jco')).href);
const source = rel('snapshot_claim.cav');
const fixture = await readFile(alternateBundle ?? rel('snapshot-fixture.json'));
const bundle = snapshotBundle(fixture);
const [v1, v2] = bundle;
const missing = 'sha256-' + '0'.repeat(64);
const request = (version, doc, status, verdict, confidence) => ({
  event: 'request_check', payload: snapshotRequest(bundle, version, doc), status, verdict, confidence,
});
const change = confidence => ({
  event: 'document_changed', payload: {}, status: 'reopened', verdict: 'reopened', confidence,
});
const steps = alternateBundle ? [request(1, v1.id, 'judged', 'none', 10)] : [
  request(1, v1.id, 'judged', 'approved', 90),
  change(90),
  request(2, v2.id, 'judged', 'reopened', 10),
  request(3, bundle[2].id, 'needs a person', 'reopened', 10), // withdrawn claim in a quote
  change(10),
  request(4, v1.id, 'needs a person', 'reopened', 10), // present version, wrong hash
  change(10),
  request(5, missing, 'needs a person', 'reopened', 10), // absent version
];

const dir = await mkdtemp(join(tmpdir(), 'caveat-snapshot-trial-'));
try {
  const scenario = join(dir, 'scenario.json');
  const store = join(dir, 'store');
  await writeFile(scenario, JSON.stringify(steps), 'utf8');
  const runtime = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
  const sourceText = await readUtf8(source);
  const guest = await checkedComponent(component, sourceText, 'judge');
  for (const {text} of JSON.parse(fixture.toString('utf8'))) {
    assert(!guest.includes(Buffer.from(text)), 'document text must not be in Wasm');
  }
  const runner = await openRunner({
    runtime, source: sourceText, store: await fileStore(store),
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
    const judgments = result.explain.events.filter(row => row.event === 'claim_judged').map(row => row.payload);
    if (alternateBundle) {
      assert.deepEqual(judgments, [{ revision: 1, confidence: 10, snapshot: v1.id }]);
    } else {
      const approval = result.explain.decisions.find(row => row.name === 'approval').revisions[0];
      assert.equal(approval.status, 'reopened');
      assert.deepEqual(new Set(approval.grounds.evidence), new Set(['docs@1', 'judgments@1']));
      assert.deepEqual(approval.history.find(step => step.change === 'reopened').because, ['file_change']);
      assert.deepEqual(judgments,
        [90, 10].map((confidence, i) => ({ revision: i + 1, confidence, snapshot: [v1, v2][i].id })));
      assert.deepEqual(result.explain.events.filter(row => row.event === 'check_stopped').map(row => row.payload.revision), [3, 4, 5]);
    }
  } finally {
    await runner.close();
  }
  for (const name of ['events.jsonl', 'runner.json']) {
    result[name] = (await readFile(join(store, name))).toString('hex');
  }
  for (const {text} of JSON.parse(fixture.toString('utf8'))) {
    assert(!Buffer.from(result['events.jsonl'], 'hex').includes(Buffer.from(text)), 'document text must not be in the event log');
  }
  const py = spawnSync(python, [rel('run_claim.py'), 'boxed', source, scenario, component], {
    encoding: 'utf8', timeout: 120000, windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (py.error) throw py.error;
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(JSON.parse(py.stdout), result, 'real hosts must share snapshot judgments and records');

  if (alternateBundle) {
    console.log('Counterfactual: changed bytes at the same version change confidence from 90 to 10 in both engines.');
  } else {
    // The ledger refuses even an authorized reviewer who supplies the wrong snapshot ID.
    const review = await openRunner({ runtime, source: sourceText,
      store: await fileStore(store), agent: 'runner', tasks: [] });
    try {
      const outcome = await review.send('claim_judged', { revision: 5, confidence: 90, snapshot: v1.id }, { agent: 'reviewer' });
      assert.equal(outcome.accepted, false);
      assert.match(JSON.stringify(outcome), /did not name the requested snapshot/);
      assert.equal(review.view().bindings.approval.verdict, 'reopened');
    } finally {
      await review.close();
    }

    console.log('Snapshot trial: recognized facts cite content hashes; quotes and wrong or missing snapshots stop; both hosts agree.');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
