// Mutate the actual trial observations to prove that lost coverage fails the gate.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from './summarize.mjs';

const files = process.argv.slice(2);
assert.equal(files.length, 3, 'supply the .cavtask, Python and TypeScript result files in that order');
const arms = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
assert.doesNotThrow(() => summarize(arms), 'the actual observations must pass before testing mutations');

let mutations = 0;
function rejected(label, change) {
  const changed = structuredClone(arms);
  change(changed);
  assert.throws(() => summarize(changed), { name: 'AssertionError' }, label);
  mutations += 1;
}

for (const [index, arm] of arms.entries()) {
  const mutate = (id, label, change) => rejected(arm.arm + ': ' + label, changed => {
    change(changed[index].results.find(row => row.id === id));
  });
  for (const id of ['stale-amount', 'stale-receipt']) {
    mutate(id, id + ' unexpectedly rejected by the checker', row => {
      for (const key of Object.keys(row)) delete row[key];
      Object.assign(row, { id, static: 'rejected', runtime: 'not-run', recorded: [],
        diagnostic: 'a checker regression prevented the valid source from compiling' });
    });
  }
  mutate('stale-amount', 'missing correction', row => { delete row.recovery; });
  mutate('stale-amount', 'correction uses a new ledger', row => { row.recovery.sameLedger = false; });
  mutate('stale-amount', 'wrong approved amount', row => { row.approvedAmounts[1] = 500; });
  mutate('stale-amount', 'wrong refused amount', row => { row.rejectedReport.amount = 450; });
  mutate('stale-amount', 'wrong corrected amount', row => { row.recovery.report.amount = 500; });
  mutate('stale-amount', 'different refusal origin', row => { row.refusal.origin = 'evaluation'; });
  mutate('stale-amount', 'refusal changed the ledger', row => { row.unchangedOnRefusal.snapshot = false; });
  mutate('correct', 'wrong accepted amount', row => { row.reportedAmounts[1] = 500; });
  mutate('stale-receipt', 'receipt mistake was silently corrected', row => {
    row.recorded[1].receipt = 'synthetic-450';
    row.matchesExpected = true;
  });
  mutate('stale-receipt', 'receipt mistake never reached comparison', row => { row.runtime = 'rejected'; });
  for (const id of ['missing-field', 'wrong-agent']) {
    mutate(id, id + ' unexpectedly reaches execution', row => {
      row.static = 'accepted';
      row.runtime = 'rejected';
      if (arm.arm === 'cavtask') row.engines = ['Jco', 'Wasmtime'];
    });
  }
}
rejected('one compiled-task engine was omitted', changed => {
  changed[0].results.find(row => row.id === 'stale-amount').engines = ['Jco'];
});
rejected('a language result was used twice', changed => { changed[2] = structuredClone(changed[1]); });

console.log(`Refund result gate: actual observations passed; all ${mutations} coverage mutations were rejected.`);
