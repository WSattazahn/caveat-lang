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
        // The provider's response and authoritative record agree on 500.
        // Caveat must still reject it against the frozen approval of 450.
        return stale && paid?.amount === 450 ? { ...paid, amount: 500 } : paid;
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

test('refund-agent: mock responses and inspection views cannot rewrite the provider record', async () => {
  const payments = createMockPayments();
  const input = { order: 'same-amount-A', amount: 450, idempotencyKey: 'provider-A', signal: new AbortController().signal };
  const response = await payments.refund(input);
  const original = { ...response };
  response.id = 'borrowed-receipt';
  response.order = 'same-amount-B';
  response.amount = 500;
  const repeated = await payments.refund(input);
  assert.deepEqual(repeated, original);
  repeated.paid = false;
  const lookup = await payments.findByKey(input.idempotencyKey);
  lookup.id = 'changed-lookup';
  const inspected = payments.ledger;
  inspected.get(input.idempotencyKey).amount = 0;
  inspected.delete(input.idempotencyKey);
  assert.deepEqual(await payments.findByKey(input.idempotencyKey), original);
  assert.deepEqual(payments.ledger.get(input.idempotencyKey), original);
});

for (const fault of ['borrowed-receipt', 'wrong-order-record', 'unsupported-decline']) {
  test(`refund-agent: ${fault} is refused before dispatch and a verified lookup settles the same ledger`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'caveat-refund-provider-'));
    const payments = createMockPayments();
    const lookups = [];
    let faulty = true;
    let original;
    const provider = {
      async refund(input) {
        const paid = await payments.refund(input);
        if (input.order === 'same-amount-A') original = paid;
        if (faulty && input.order === 'same-amount-B') {
          if (fault === 'borrowed-receipt') return { ...paid, id: original.id };
          if (fault === 'unsupported-decline') return { ...paid, paid: false, declined: true, id: null };
        }
        return paid;
      },
      async findByKey(key) {
        lookups.push(key);
        const paid = await payments.findByKey(key);
        return faulty && paid?.order === 'same-amount-B' && fault === 'wrong-order-record' ? original : paid;
      },
    };
    const [task] = createRefundTasks(provider, { attempts: 1 });
    const observations = [];
    const runner = await openRunner({
      runtime: await loadRuntimeFromDirectory(),
      source: await readFile(path.join(ROOT, 'examples/tasks/refund-agent/refund.cav'), 'utf8'),
      store: await fileStore(directory), agent: 'runner', generateKey: request => 'provider-' + request.id,
      tasks: [{
        ...task,
        async perform(request, report) {
          if (request.revision === 1) return task.perform(request, report);
          const before = runner.snapshot();
          const logBefore = await readFile(path.join(directory, 'events.jsonl'));
          let failure;
          let reports = 0;
          try {
            await task.perform(request, async (event, payload) => {
              reports += 1;
              return report(event, payload);
            });
          } catch (error) { failure = error.message; }
          observations.push({ before, after: runner.snapshot(), failure, reports,
            sameLog: logBefore.equals(await readFile(path.join(directory, 'events.jsonl'))) });
          faulty = false;
          await task.lookup(request, report);
        },
      }],
    });
    try {
      for (const order of ['same-amount-A', 'same-amount-B']) {
        assert.equal((await runner.send('request_refund', { order, amount: 450 }, { agent: 'support' })).accepted, true);
        assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
        await runner.idle();
      }
      assert.equal(observations.length, 1);
      const observation = observations[0];
      assert.equal(observation.failure, 'Payment provider record does not match this refund report.');
      assert.equal(observation.reports, 0, 'unverified evidence must never reach report');
      assert.deepEqual(observation.after, observation.before);
      assert.equal(observation.sameLog, true);
      assert.equal(observation.after.decision_series.refund.revisions[1].outcome, undefined);
      assert.equal(observation.after.reading_streams.receipts.occurrences.length, 1);
      const explanation = await runner.explain();
      assert.deepEqual(explanation.events.filter(event => event.event === 'refunded').map(event => event.payload), [
        { revision: 1, receipt: 're_provider-refund@1', amount: 450 },
        { revision: 2, receipt: 're_provider-refund@2', amount: 450 },
      ]);
      assert.equal(explanation.events.some(event => event.event === 'refund_failed'), false);
      assert.deepEqual(lookups, ['provider-refund@1', 'provider-refund@2', 'provider-refund@2']);
      assert.equal(payments.calls, 2, 'recovery reads the existing payment instead of paying again');
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    } finally {
      await runner.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

const invalidProviderRecords = [
  { name: 'missing', record: () => null },
  { name: 'unpaid', record: paid => ({ ...paid, paid: false, declined: false, id: null }) },
  { name: 'ambiguous status', record: paid => ({ ...paid, declined: true }) },
  { name: 'empty receipt', record: paid => ({ ...paid, id: '  ' }) },
  { name: 'nonfinite amount', record: paid => ({ ...paid, amount: Number.NaN }) },
  { name: 'wrong order', record: paid => ({ ...paid, order: 'another-order-with-the-same-amount' }) },
  { name: 'wrong-amount decline', candidate: true,
    record: paid => ({ ...paid, paid: false, declined: true, id: null, amount: paid.amount + 1 }) },
];

for (const invalid of invalidProviderRecords) {
  test(`refund-agent: ${invalid.name} provider evidence leaves the refund unresolved`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'caveat-refund-unverified-'));
    const payments = createMockPayments();
    const provider = {
      async refund(input) {
        const record = await payments.refund(input);
        return invalid.candidate ? invalid.record(record) : record;
      },
      async findByKey(key) { return invalid.record(await payments.findByKey(key)); },
    };
    const [task] = createRefundTasks(provider, { attempts: 1 });
    const observations = [];
    let reports = 0;
    const observe = method => async (request, report) => {
      const before = runner.snapshot();
      const logBefore = await readFile(path.join(directory, 'events.jsonl'));
      let failure;
      try {
        return await task[method](request, async (event, payload) => {
          reports += 1;
          return report(event, payload);
        });
      } catch (error) {
        failure = error.message;
        throw error;
      } finally {
        observations.push({ method, failure, before, after: runner.snapshot(),
          sameLog: logBefore.equals(await readFile(path.join(directory, 'events.jsonl'))) });
      }
    };
    const runner = await openRunner({
      runtime: await loadRuntimeFromDirectory(),
      source: await readFile(path.join(ROOT, 'examples/tasks/refund-agent/refund.cav'), 'utf8'),
      store: await fileStore(directory), agent: 'runner', generateKey: () => 'unverified-refund',
      tasks: [{ ...task, perform: observe('perform'), lookup: observe('lookup') }],
    });
    try {
      await runner.send('request_refund', { order: 'approved-order', amount: 450 }, { agent: 'support' });
      await runner.send('approve', { order: 'approved-order' }, { agent: 'manager' });
      await runner.idle();
      assert.equal(reports, 0);
      assert.deepEqual(observations.map(item => item.method), ['perform', 'lookup']);
      for (const observation of observations) {
        assert.deepEqual(observation.after, observation.before);
        assert.equal(observation.sameLog, true);
        assert.equal(observation.failure, invalid.name === 'missing' && observation.method === 'lookup'
          ? undefined : 'Payment provider record does not match this refund report.');
      }
      const snapshot = runner.snapshot();
      assert.equal(snapshot.decision_series.refund.revisions[0].outcome, undefined);
      assert.equal(snapshot.reading_streams.receipts.occurrences.length, 0);
      assert.equal(snapshot.reading_streams.failures.occurrences.length, 0);
      assert.equal(runner.view().bindings.refund.status, 'needs a person');
      const explanation = await runner.explain();
      assert.deepEqual(explanation.events.map(event => event.event), [
        'request_refund', 'approve', 'refund_started', 'refund_stopped',
      ]);
    } finally {
      await runner.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const mode of ['paid-timeout', 'definite-decline', 'lost-decline-response']) {
  test(`refund-agent: ${mode} settles only with the matching provider record`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'caveat-refund-evidence-'));
    const declined = mode !== 'paid-timeout';
    const payments = createMockPayments({
      shouldTimeout: () => !declined, recordOnTimeout: true, shouldDecline: () => declined,
    });
    const provider = {
      async refund(input) {
        const result = await payments.refund(input);
        if (mode === 'lost-decline-response') throw new Error('the response was lost after the provider recorded the decline');
        return result;
      },
      findByKey: key => payments.findByKey(key),
    };
    const runner = await openRunner({
      runtime: await loadRuntimeFromDirectory(),
      source: await readFile(path.join(ROOT, 'examples/tasks/refund-agent/refund.cav'), 'utf8'),
      store: await fileStore(directory), agent: 'runner', generateKey: () => 'settled-refund',
      tasks: createRefundTasks(provider, { attempts: 1, timeout: 50 }),
    });
    try {
      await runner.send('request_refund', { order: 'verified-order', amount: 450 }, { agent: 'support' });
      await runner.send('approve', { order: 'verified-order' }, { agent: 'manager' });
      await runner.idle();
      const explanation = await runner.explain();
      assert.deepEqual(explanation.events.map(event => event.event), [
        'request_refund', 'approve', 'refund_started', declined ? 'refund_failed' : 'refunded',
      ]);
      assert.equal(runner.snapshot().decision_series.refund.revisions[0].outcome.value, declined ? 0 : 1);
      assert.equal(payments.calls, 1, 'lookup must not submit another refund');
      assert.equal(runner.needsAttention().length, 0);
    } finally {
      await runner.close();
      await rm(directory, { recursive: true, force: true });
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
