// End-to-end JavaScript runner demonstration for examples/tasks/refund-agent.
//
// Exercises:
//   1. Happy path + replay via explain() without invoking tasks
//   2. Time-out followed by a late receipt (stale try report refused; lookup/ops settlement)
//   3. Restart while a started request is no longer waiting (reopened via flag_fraud)
//   4. Task payload that names another request (Wall Rule 2 refusal, record unchanged)

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRuntimeFromDirectory } from '../../../kit/lib/node.mjs';
import { openRunner } from '../../../kit/lib/run.mjs';
import { openHost } from '../../../kit/lib/starter.mjs';
import { fileStore } from '../../../kit/lib/starter-node.mjs';
import { createMockPayments, createRefundTasks } from './tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM_PATH = path.join(HERE, 'refund.cav');

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'caveat-refund-demo-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runDemo({ quiet = false } = {}) {
  const log = (...args) => { if (!quiet) console.log(...args); };
  const runtime = await loadRuntimeFromDirectory();
  const source = await readFile(PROGRAM_PATH, 'utf8');

  // 1. Time-out followed by a late receipt:
  //    - Try 1 times out; its stale `report` handle is closed and refused.
  //    - After tries exhaust without a lookup hit, the runner sends `refund_stopped`
  //      and lists `refund@1` in needsAttention() (`refund.status == "needs a person"`).
  //    - A late receipt then arrives and is recorded by `ops`, settling `refund@1`.
  await withTempDir(async (dir) => {
    let staleReportResult = null;
    let try1Finished;
    const try1Done = new Promise((resolve) => { try1Finished = resolve; });

    const runner = await openRunner({
      runtime,
      source,
      store: await fileStore(dir),
      agent: 'runner',
      generateKey: () => 'rk_timeout_demo',
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 40,
        async perform(request, report) {
          // Wait until the 40ms timeout aborts the try, then attempt a late report on the closed try handle.
          if (!request.signal.aborted) {
            await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          }
          staleReportResult = await report('refunded', { receipt: 're_stale_try', amount: request.value });
          try1Finished();
        },
        async lookup() {
          // Provider has not posted the receipt yet at lookup time.
        },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'T-1', amount: 500 }, { agent: 'support' });
      await runner.send('approve', { order: 'T-1' }, { agent: 'manager' });
      await runner.idle();
      await try1Done;

      assert.equal(staleReportResult.accepted, false, 'stale timed-out report must be refused');
      assert.equal(runner.view().bindings.refund.status, 'needs a person');
      assert.equal(runner.needsAttention().length, 1);
      assert.equal(runner.needsAttention()[0].reason, 'stopped');

      // Late receipt arrives after stop and is reconciled by ops.
      const settled = await runner.send('refunded', { revision: 1, receipt: 're_late_ops', amount: 500 }, { agent: 'ops' });
      assert.equal(settled.accepted, true);
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      assert.equal(runner.needsAttention().length, 0);
      log('[1/3] Time-out followed by late receipt: stale try report refused; ops settled refund@1 after stop.');
    } finally {
      await runner.close();
    }
  });

  // 2. Restart while a started request is no longer waiting:
  //    - Runner durably starts `refund@1` with key `rk_restart_demo` and stops.
  //    - While offline, `flag_fraud` reopens `refund@1`.
  //    - Runner restarts on the same store: `perform` is NEVER called again;
  //      `lookup` runs once (with the recorded key), finds no payout, and sends `refund_stopped`.
  await withTempDir(async (dir) => {
    const host = await openHost({ runtime, source, store: await fileStore(dir), log: true });
    try {
      await host.send('request_refund', { order: 'K-4', amount: 440 }, { agent: 'support' });
      await host.send('approve', { order: 'K-4' }, { agent: 'manager' });
      await host.send('refund_started', { revision: 1, key: 'rk_restart_demo' }, { agent: 'runner' });
      await host.send('flag_fraud', { order: 'K-4' }, { agent: 'fraud' });
    } finally {
      await host.close();
    }

    let performCalls = 0;
    const lookupKeys = [];
    const runner = await openRunner({
      runtime,
      source,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 3,
        timeout: 5000,
        async perform() { performCalls += 1; },
        async lookup(request) { lookupKeys.push(request.key); },
      }],
    });
    try {
      await runner.idle();
      assert.equal(performCalls, 0, 'perform must not run for a reopened request on restart');
      assert.deepEqual(lookupKeys, ['rk_restart_demo']);
      assert.equal(runner.needsAttention().length, 1);
      assert.equal(runner.needsAttention()[0].reason, 'stopped');
      assert.equal(runner.needsAttention()[0].waiting, false);
      log('[2/3] Restart on reopened request: perform skipped (0 calls), lookup ran once with recorded key, stopped cleanly.');
    } finally {
      await runner.close();
    }
  });

  // 3. Payload naming another request (Wall Rule 2) + happy path with mock payments:
  //    - Task tries `report('refunded', { revision: 2, receipt: 're_wrong', amount: 15 })` while answering `refund@1`.
  //    - Runner refuses it before touching the session or store (sequence and log bytes unchanged).
  //    - Task then reports cleanly without overriding revision; runner stamps `revision: 1`.
  await withTempDir(async (dir) => {
    let wrongRevReply = null;
    let sequenceBefore = null;
    let sequenceAfterRefusal = null;
    const payments = createMockPayments();
    const [baseTask] = createRefundTasks(payments);

    const runner = await openRunner({
      runtime,
      source,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [{
        ...baseTask,
        async perform(request, report) {
          sequenceBefore = request.view.sequence;
          const logBytesBefore = await readFile(path.join(dir, 'events.jsonl'));
          wrongRevReply = await report('refunded', { revision: request.revision + 1, receipt: 're_wrong', amount: request.value });
          assert.equal(wrongRevReply.accepted, false);
          assert.equal(wrongRevReply.rejection.origin, 'input');
          assert.equal(wrongRevReply.rejection.code, 'payload_invalid');
          sequenceAfterRefusal = (await readFile(path.join(dir, 'events.jsonl'))).equals(logBytesBefore);
          await baseTask.perform(request, report);
        },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'A-18', amount: 15 }, { agent: 'support' });
      await runner.send('approve', { order: 'A-18' }, { agent: 'manager' });
      await runner.idle();

      assert.equal(sequenceBefore, 3);
      assert.equal(sequenceAfterRefusal, true);
      assert.equal(payments.calls, 1);
      const [paidEntry] = payments.ledger.values();
      assert.equal(paidEntry.order, 'A-18');
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      const report = await runner.explain();
      assert.equal(report.events.length, 4);
      log('[3/3] Payload naming another request: refused as input/payload_invalid without changing events.jsonl; valid report settled refund@1.');
    } finally {
      await runner.close();
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDemo();
}
