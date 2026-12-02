// End-to-end JavaScript runner demonstration for examples/tasks/selective-pipeline.
//
// Proves that retracting a bad prices batch reopens and reruns ONLY price_cleaner
// and report_publisher — rate_cleaner runs once and is NEVER rerun.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRuntimeFromDirectory } from '../../../kit/lib/node.mjs';
import { openRunner } from '../../../kit/lib/run.mjs';
import { fileStore } from '../../../kit/lib/starter-node.mjs';
import { createPipelineTasks } from './tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM_PATH = path.join(HERE, 'pipeline.cav');

export async function runDemo({ quiet = false } = {}) {
  const log = (...args) => { if (!quiet) console.log(...args); };
  const runtime = await loadRuntimeFromDirectory();
  const source = await readFile(PROGRAM_PATH, 'utf8');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'caveat-pipeline-demo-'));
  try {
    const counts = { prices: 0, rates: 0, publish: 0 };
    const runner = await openRunner({
      runtime,
      source,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: createPipelineTasks(counts),
    });
    try {
      // Initial run: ingest prices (100) and rates (200 -> 2.00x) -> publish total 200.
      await runner.send('ingest_prices', { batch: 'P-1', raw_cents: 100 }, { agent: 'feeds' });
      await runner.send('ingest_rates', { batch: 'R-1', raw_bps: 200 }, { agent: 'feeds' });
      await runner.idle();

      assert.deepEqual(counts, { prices: 1, rates: 1, publish: 1 });
      assert.equal(runner.view().bindings.pipeline.report, 'done');
      assert.equal(runner.view().bindings.pipeline.last_total, 200);

      // Dependents of raw_prices include clean_prices@1 and publish_report@1, NOT clean_rates@1.
      const deps = runner.dependents('raw_prices');
      const depIds = deps.decisions.map(d => d.id).sort();
      assert.deepEqual(depIds, ['clean_prices@1', 'publish_report@1']);

      // QA retracts bad prices batch P-1: clean_prices and publish_report reopen; clean_rates stays done.
      await runner.send('retract_prices', {}, { agent: 'qa' });
      await runner.idle();
      assert.equal(runner.view().bindings.pipeline.prices, 'reopened');
      assert.equal(runner.view().bindings.pipeline.rates, 'done');
      assert.equal(runner.view().bindings.pipeline.report, 'reopened');

      // Corrected prices batch P-2 (120) arrives: ONLY price_cleaner and report_publisher rerun!
      await runner.send('ingest_prices', { batch: 'P-2', raw_cents: 120 }, { agent: 'feeds' });
      await runner.idle();

      assert.deepEqual(counts, { prices: 2, rates: 1, publish: 2 });
      assert.equal(runner.view().bindings.pipeline.prices, 'done');
      assert.equal(runner.view().bindings.pipeline.rates, 'done');
      assert.equal(runner.view().bindings.pipeline.report, 'done');
      assert.equal(runner.view().bindings.pipeline.last_total, 240);

      // Verify publish_report@2 rests on cleaned_prices@2 + reused cleaned_rates@1.
      const snap = runner.snapshot();
      const pub2Grounds = [...snap.commitment_grounds['publish_report@2'].evidence].sort();
      assert.deepEqual(pub2Grounds, ['cleaned_prices@2', 'cleaned_rates@1', 'raw_prices@2', 'raw_rates@1']);

      log(`Selective pipeline OK: counts=${JSON.stringify(counts)}, last_total=${runner.view().bindings.pipeline.last_total} (rate_cleaner skipped on prices fix).`);
    } finally {
      await runner.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDemo();
}
