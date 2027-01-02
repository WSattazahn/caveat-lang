import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('a replaced build reopens only the affected package, bundle and publication', () => {
  const demo = fileURLToPath(new URL('./demo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [demo, '--json'], { encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { handoff, changes, reopened, standing } = JSON.parse(result.stdout);
  assert.deepEqual(reopened, ['Windows.zip', 'Bundle', 'Publish']);
  assert.deepEqual(standing, ['Linux.zip', 'Trailer']);
  assert.deepEqual(changes, [{ fact: 'Windows QA', affected: reopened }]);
  assert.equal(handoff.withdrawals[0].reason, 'Artifact contents changed.');
  assert.match(handoff.facts['Windows QA'], /"sha256":"[a-f0-9]{64}"/);
  assert.match(handoff.facts['Linux QA'], /"outcome":"passed"/);
});
