// Automated verification for the three Step 2 task runner worked examples:
//   1. examples/tasks/refund-agent
//   2. examples/tasks/selective-pipeline
//   3. examples/tasks/claim-checker
//
// Verifies strict `caveat check`, `caveat test`, live JavaScript demos, and
// `caveat run` CLI stdio execution for the JS task modules.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runDemo as runRefundDemo } from '../examples/tasks/refund-agent/run_demo.mjs';
import { runDemo as runPipelineDemo } from '../examples/tasks/selective-pipeline/run_demo.mjs';
import { createMockPayments, createRefundTasks } from '../examples/tasks/refund-agent/tasks.mjs';
import { loadRuntimeFromDirectory } from '../kit/lib/node.mjs';
import { openRunner } from '../kit/lib/run.mjs';
import { fileStore } from '../kit/lib/starter-node.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'kit', 'bin', 'caveat.mjs');

const EXAMPLES = [
  {
    name: 'refund-agent',
    program: 'examples/tasks/refund-agent/refund.cav',
    scenarios: 'examples/tasks/refund-agent/refund.scenarios.json',
  },
  {
    name: 'selective-pipeline',
    program: 'examples/tasks/selective-pipeline/pipeline.cav',
    scenarios: 'examples/tasks/selective-pipeline/pipeline.scenarios.json',
  },
  {
    name: 'claim-checker',
    program: 'examples/tasks/claim-checker/claim_checker.cav',
    scenarios: 'examples/tasks/claim-checker/claim_checker.scenarios.json',
  },
];

for (const ex of EXAMPLES) {
  test(`${ex.name}: caveat check --strict passes with no warnings and all scenarios pass`, () => {
    const checkOut = execFileSync(
      process.execPath,
      [CLI, 'check', '--strict', '--unused', '--withdrawals', '--names', path.join(ROOT, ex.program)],
      { encoding: 'utf8' },
    );
    assert.match(checkOut, /no warnings\./, `${ex.program}: unexpected check output: ${checkOut}`);

    const testOut = execFileSync(
      process.execPath,
      [CLI, 'test', path.join(ROOT, ex.scenarios)],
      { encoding: 'utf8' },
    );
    assert.match(testOut, /, 0 failed/, `${ex.scenarios}: unexpected test output: ${testOut}`);
  });
}

test('refund-agent: live JavaScript runner demo passes all three runner scenarios', async () => {
  await runRefundDemo({ quiet: true });
});

for (const method of ['perform', 'lookup']) {
  test(`refund-agent: ${method} reports the provider amount; refusal is atomic and a corrected lookup settles the same request`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'caveat-refund-amount-'));
    const payments = createMockPayments();
    let stale = true;
    const provider = {
      async refund(input) {
        const paid = await payments.refund(input);
        return method === 'perform' && stale && paid.amount === 450 ? { ...paid, amount: 500 } : paid;
      },
      async findByKey(key) {
        const paid = await payments.findByKey(key);
        return method === 'lookup' && stale && paid?.amount === 450 ? { ...paid, amount: 500 } : paid;
      },
    };
    const [task] = createRefundTasks(provider, { attempts: 1 });
    const observed = [];
    const runner = await openRunner({
      runtime: await loadRuntimeFromDirectory(),
      source: await readFile(path.join(ROOT, 'examples/tasks/refund-agent/refund.cav'), 'utf8'),
      store: await fileStore(dir), agent: 'runner', generateKey: request => 'amount-' + request.id,
      tasks: [{
        ...task,
        async perform(request, report) {
          if (request.revision === 1) return task.perform(request, report);
          if (method === 'lookup') {
            await payments.refund({ order: 'corrected', amount: request.value, idempotencyKey: request.key, signal: request.signal });
          }
          const before = runner.snapshot();
          const beforeLog = await readFile(path.join(dir, 'events.jsonl'));
          let reply;
          await task[method](request, async (event, payload) => {
            reply = await report(event, payload);
            return reply;
          });
          const after = runner.snapshot();
          observed.push({ before, after, reply, sameLog: beforeLog.equals(await readFile(path.join(dir, 'events.jsonl'))) });
          stale = false;
          await task.lookup(request, report);
        },
      }],
    });
    try {
      for (const [order, amount] of [['original', 500], ['corrected', 450]]) {
        assert.equal((await runner.send('request_refund', { order, amount }, { agent: 'support' })).accepted, true);
        assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
        await runner.idle();
      }
      assert.equal(observed.length, 1);
      const { before, after, reply, sameLog } = observed[0];
      assert.equal(reply.accepted, false);
      assert.deepEqual(reply.rejection, {
        origin: 'policy', code: 'reject', message: "The reported amount does not match this refund's approval.",
      });
      assert.deepEqual(after, before, 'a refused provider amount must leave the complete snapshot unchanged');
      assert.equal(sameLog, true, 'a refused provider amount must leave events.jsonl unchanged');
      assert.equal(after.decision_series.refund.revisions[1].outcome, undefined);
      assert.equal(after.reading_streams.receipts.occurrences.length, 1);
      const explanation = await runner.explain();
      assert.deepEqual(explanation.events.filter(event => event.event === 'refunded').map(event => ({
        revision: event.payload.revision, amount: event.payload.amount,
      })), [{ revision: 1, amount: 500 }, { revision: 2, amount: 450 }]);
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      assert.equal(payments.calls, 2);
    } finally {
      await runner.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('selective-pipeline: live JavaScript runner demo proves selective rerun counts and provenance', async () => {
  await runPipelineDemo({ quiet: true });
});

test('caveat run CLI runs refund-agent and selective-pipeline JS task modules over stdio', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'caveat-task-examples-cli-'));
  try {
    // 1. refund-agent via `caveat run`
    const refundStore = path.join(tmp, 'refund-store');
    const refundInput = [
      JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', agent: 'support', payload: { order: 'CLI-1', amount: 75 } }),
      JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', agent: 'manager', payload: { order: 'CLI-1' } }),
      JSON.stringify({ id: 3, op: 'idle' }),
      JSON.stringify({ id: 4, op: 'view' }),
      JSON.stringify({ id: 5, op: 'close' }),
    ].join('\n') + '\n';

    const refundRes = spawnSync(
      process.execPath,
      [CLI, 'run', '--tasks', path.join(ROOT, 'examples/tasks/refund-agent/tasks.mjs'), '--store', refundStore, path.join(ROOT, 'examples/tasks/refund-agent/refund.cav')],
      { input: refundInput, encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(refundRes.status, 0, refundRes.stderr);
    const refundLines = refundRes.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(refundLines[0].ready, true);
    assert.equal(refundLines[3].sequence, 4);
    assert.equal(refundLines[4].view.bindings.refund.status, 'paid or failed');

    // 2. selective-pipeline via `caveat run`
    const pipeStore = path.join(tmp, 'pipe-store');
    const pipeInput = [
      JSON.stringify({ id: 1, op: 'dispatch', event: 'ingest_prices', agent: 'feeds', payload: { batch: 'P-1', raw_cents: 100 } }),
      JSON.stringify({ id: 2, op: 'dispatch', event: 'ingest_rates', agent: 'feeds', payload: { batch: 'R-1', raw_bps: 200 } }),
      JSON.stringify({ id: 3, op: 'idle' }),
      JSON.stringify({ id: 4, op: 'dispatch', event: 'retract_prices', agent: 'qa' }),
      JSON.stringify({ id: 5, op: 'dispatch', event: 'ingest_prices', agent: 'feeds', payload: { batch: 'P-2', raw_cents: 120 } }),
      JSON.stringify({ id: 6, op: 'idle' }),
      JSON.stringify({ id: 7, op: 'view' }),
      JSON.stringify({ id: 8, op: 'close' }),
    ].join('\n') + '\n';

    const pipeRes = spawnSync(
      process.execPath,
      [CLI, 'run', '--tasks', path.join(ROOT, 'examples/tasks/selective-pipeline/tasks.mjs'), '--store', pipeStore, path.join(ROOT, 'examples/tasks/selective-pipeline/pipeline.cav')],
      { input: pipeInput, encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(pipeRes.status, 0, pipeRes.stderr);
    const pipeLines = pipeRes.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(pipeLines[0].ready, true);
    assert.equal(pipeLines[7].view.bindings.pipeline.report, 'done');
    assert.equal(pipeLines[7].view.bindings.pipeline.last_total, 240);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
