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
const amountRefusal = "The reported amount does not match this refund's approval.";

function replaceOnce(before, after) {
  assert.equal(control.split(before).length, 2, 'refund task no longer contains one ' + before);
  return control.replace(before, after);
}
const cases = [
  { id: 'correct', input: control },
  { id: 'missing-field', input: replaceOnce(', receipt: "synthetic-" + text(request.value)', ''), error: /report fields do not match/ },
  { id: 'wrong-agent', input: replaceOnce('agent payments;', 'agent manager;'), error: /manager cannot report refunded/ },
  { id: 'stale-amount', input: replaceOnce('amount: request.value', 'amount: 500') },
  { id: 'stale-receipt', input: replaceOnce('"synthetic-" + text(request.value)', '"synthetic-500"') },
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

function recordedReceipts(snapshot) {
  return snapshot.reading_streams.receipts.occurrences.map(reading => ({ revision: reading.value, receipt: reading.note }));
}

async function runJco(guest, directory) {
  const observations = {};
  const engine = createJcoBox({ jco });
  let runner;
  const box = {
    engine: engine.engine,
    async prepareTask(config) {
      const task = await engine.prepareTask(config);
      return {
        ...task,
        runPerform(request, hooks) {
          return task.runPerform(request, {
            ...hooks,
            async report(event, payload) {
              const before = runner.snapshot();
              const logFile = join(directory, 'events.jsonl');
              const beforeLog = await readFile(logFile);
              // Forward the exact report to the real runner. Its answer is
              // returned unchanged to the actual compiled guest.
              const reply = await hooks.report(event, payload);
              if (event === 'refunded' && reply.accepted === false) {
                const after = runner.snapshot();
                const revision = after.decision_series.refund.revisions.find(item => item.id === request.id);
                const unresolved = revision.outcome == null &&
                  !recordedReceipts(after).some(reading => reading.revision === request.revision);
                Object.assign(observations, {
                  refusal: reply.rejection,
                  rejectedReport: { ...payload, revision: request.revision },
                  unchangedOnRefusal: {
                    snapshot: isDeepStrictEqual(before, after),
                    journal: isDeepStrictEqual(before.decision_journal, after.decision_journal),
                    events: beforeLog.equals(await readFile(logFile)),
                    receipts: isDeepStrictEqual(before.reading_streams.receipts, after.reading_streams.receipts),
                  },
                  unresolvedRevision: unresolved ? request.revision : null,
                });
              }
              return reply;
            },
          });
        },
      };
    },
  };
  runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME), source,
    store: await fileStore(directory), agent: 'runner', generateKey: request => 'real-' + request.id,
    box, tasks: [{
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
      if (!observations.refusal) assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    }
    if (observations.refusal) {
      assert.ok(Object.values(observations.unchangedOnRefusal).every(Boolean), JSON.stringify(observations));
      assert.equal(observations.unresolvedRevision, 2);
      observations.recordedBeforeRecovery = recordedReceipts(runner.snapshot());
      observations.statusBeforeRecovery = runner.view().bindings.refund.status;
      const explanation = await runner.explain();
      observations.stopEvents = explanation.events.filter(event => event.event === 'refund_stopped').map(event => event.payload);
      const second = explanation.decisions.find(series => series.name === 'refund').revisions[1];
      assert.ok(second.outcome == null);
      assert.deepEqual(observations.recordedBeforeRecovery, expected.slice(0, 1));
      assert.equal(observations.statusBeforeRecovery, 'needs a person');
      assert.deepEqual(observations.stopEvents, [{ revision: 2 }]);
      const recovery = await runner.send('refunded', { revision: 2, amount: 450, receipt: 'synthetic-450' }, { agent: 'ops' });
      assert.equal(recovery.accepted, true, JSON.stringify(recovery));
      observations.recovery = {
        agent: 'ops', runtime: 'accepted', sameLedger: true, recorded: recordedReceipts(runner.snapshot()),
      };
      assert.deepEqual(observations.recovery.recorded, expected);
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    }
    state = { view: runner.view(), explain: await runner.explain(), observations };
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
      assert.equal(result.status, 1, id + ' must be rejected by the checker: ' + result.stderr);
      assert.match(result.stderr, /^task line \d+: /, 'an infrastructure failure is not a source diagnostic');
      assert.match(result.stderr, error);
      results.push({...row, static: 'rejected', diagnostic: result.stderr.trim(), runtime: 'not-run', recorded: []});
      continue;
    }
    assert.equal(result.status, 0, id + ' must reach the runtime: ' + result.stderr);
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
      join(repo, 'scripts/fixtures/real-box-parity/run.py'), 'checked-refund-trial', program, component,
    ]));
    assert.deepEqual(jcoResult, wasmtimeResult, 'the two real engine results disagree');
    assert.equal(sha(await readFile(component)), sha(guest), 'component changed between runs');
    const reports = jcoResult.explain.events.filter(x => x.event === 'refunded').map(x => x.payload);
    const finalReceipts = reports.map(({revision, receipt}) => ({revision, receipt}));
    const observations = jcoResult.observations;
    const receipts = observations.recordedBeforeRecovery || finalReceipts;
    const revisions = jcoResult.explain.decisions.find(x => x.name === 'refund').revisions;
    assert.deepEqual(revisions.map(r => r.value), [500, 450]);
    assert.deepEqual(revisions.map(r => r.outcome.value), [1, 1]);
    const matches = !observations.refusal && isDeepStrictEqual(receipts, expected);
    if (id === 'correct') {
      assert.equal(matches, true, 'the correct task did not match the receipt oracle');
      assert.deepEqual(reports.map(report => report.amount), [500, 450]);
    }
    if (id === 'stale-amount') {
      assert.equal(observations.refusal?.message, amountRefusal);
      assert.deepEqual(observations.rejectedReport, {revision: 2, amount: 500, receipt: 'synthetic-450'});
      assert.deepEqual(receipts, expected.slice(0, 1));
      assert.deepEqual(finalReceipts, expected);
      assert.deepEqual(reports.map(report => report.amount), [500, 450]);
    }
    if (id === 'stale-receipt') {
      assert.equal(observations.refusal, undefined, 'the stale receipt must reach the independent comparison');
      assert.deepEqual(receipts, [expected[0], {revision: 2, receipt: 'synthetic-500'}]);
      assert.deepEqual(reports.map(report => report.amount), [500, 450]);
    }
    const normalized = {...observations};
    delete normalized.recordedBeforeRecovery;
    if (observations.recovery) normalized.recovery = {
      ...observations.recovery, report: reports.at(-1), matchesExpected: isDeepStrictEqual(finalReceipts, expected),
    };
    results.push({...row, static: 'accepted', runtime: observations.refusal ? 'rejected' : 'accepted', ...normalized,
      recorded: receipts, matchesExpected: matches, approvedAmounts: revisions.map(r => r.value),
      reportedAmounts: reports.slice(0, receipts.length).map(report => report.amount),
      engines: ['Jco', 'Wasmtime'], componentSha256: sha(guest)});
  }
  console.log(JSON.stringify({arm: 'cavtask', programSha256: sha(source), expected, results}, null, 2));
} finally { await rm(dir, {recursive: true, force: true}); }
