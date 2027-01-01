import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./check.mjs', import.meta.url));
function run(code, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8', timeout: 45000 });
  assert.equal(result.status, code, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'completion test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, 'umbrella.cav');
  const suite = path.join(dir, 'umbrella.scenarios.json');
  const artifact = path.join(dir, 'output.bin');
  const file = path.join(dir, 'receipt.json');
  copyFileSync(new URL('../../kit/templates/umbrella.cav', import.meta.url), program);
  copyFileSync(new URL('../../kit/templates/umbrella.scenarios.json', import.meta.url), suite);
  writeFileSync(artifact, Buffer.from([0, 1, 255]));
  const receipt = run(0, 'propose', program, artifact, 'U01', 'U02');
  writeFileSync(file, JSON.stringify(receipt));
  const check = () => run(1, 'check', file, '--approved', receipt.scope);
  return { dir, program, suite, artifact, file, receipt, check };
}

test('only an exact grant permits the checked delivery and it stays separate from grounds', t => {
  const { file, receipt } = fixture(t);
  const ready = run(0, 'check', file, '--approved', receipt.scope);
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.problems, []);
  assert.equal(ready.commitment_permissions['ready@1'].grant, 'grants@1');
  assert.deepEqual(ready.commitment_grounds['ready@1'].evidence, ['delivery', 'receipt', 'verification']);
  for (const args of [[], ['--approved', '0'.repeat(64)]]) {
    const result = run(1, 'check', file, ...args);
    assert.equal(result.status, 'held');
    assert.match(result.problems[0], /approval/);
    assert.equal(result.decision_journal.length, 1);
  }
});

test('a green suite can cover the wrong copy for one required case', () => {
  const { before, uncovered, after } = run(0, 'demo');
  assert.equal(uncovered.strict, false);
  assert.equal(uncovered.passed, 2);
  assert.equal(uncovered.status, 'reopened');
  assert.equal(after.strict, true);
  assert.equal(after.passed, 2);
  assert.equal(after.status, 'reopened');
  assert.match(after.problems.join(' '), /U01 tested old.cav/);
  assert.deepEqual(after.decision_journal[0], before.decision_journal[0]);
  assert.deepEqual(after.commitment_grounds['checked@1'], before.commitment_grounds['checked@1']);
  assert.deepEqual(after.decision_journal[1].because, ['verification']);
  assert.equal(after.withdrawals[0].evidence, 'receipt');
});

test('even a byte-identical wrong copy cannot earn a fresh receipt', t => {
  const { dir, program, suite, artifact } = fixture(t);
  copyFileSync(program, path.join(dir, 'other.cav'));
  const doc = JSON.parse(readFileSync(suite, 'utf8'));
  doc.scenarios[0].source = 'other.cav';
  writeFileSync(suite, JSON.stringify(doc));
  assert.match(run(2, 'propose', program, artifact, 'U01').message, /U01 tested other.cav/);
  assert.match(run(2, 'propose', program, artifact, 'absent').message, /absent is missing/);
});

test('readback catches a changed or missing artifact while tests still pass', t => {
  const { artifact, check } = fixture(t);
  writeFileSync(artifact, Buffer.from([0, 1, 254]));
  const changed = check();
  assert.equal(changed.strict, true);
  assert.equal(changed.status, 'reopened');
  assert.deepEqual(changed.decision_journal[1].because, ['delivery']);
  assert.notEqual(changed.observed.artifactSha256, changed.receipt.artifactSha256);
  rmSync(artifact);
  assert.match(check().problems.join(' '), /Cannot read delivered file/);
});

test('changed source, a genuine failing test and missing suite all reopen the original claim', t => {
  const { program, suite, check } = fixture(t);
  const original = readFileSync(program, 'utf8');
  writeFileSync(program, original + '\n');
  const changed = check();
  assert.equal(changed.strict, true);
  assert.equal(changed.status, 'reopened');
  assert.match(changed.problems.join(' '), /sourceSha256/);
  writeFileSync(program, original.replace('>= 50', '>= 90'));
  const failed = check();
  assert.equal(failed.strict, false);
  assert.match(failed.problems.join(' '), /U01 is missing or failed/);
  rmSync(suite);
  assert.equal(check().status, 'reopened');
});

test('edited receipts and missing evidence cannot masquerade as success', t => {
  const { file, receipt } = fixture(t);
  for (const patch of [{ required: [] }, { required: ['U02'] }, { artifactSha256: null }, { ok: true }]) {
    writeFileSync(file, JSON.stringify({ ...receipt, ...patch }));
    assert.equal(run(2, 'check', file, '--approved', receipt.scope).status, 'error');
  }
  rmSync(file);
  assert.equal(run(2, 'check', file, '--approved', receipt.scope).status, 'error');
});

const bin = fileURLToPath(new URL('../../kit/bin/caveat.mjs', import.meta.url));
const entries = [
  { kind: 'fact', id: 'tested', text: 'Verified' },
  { kind: 'fact', id: 'copy', text: 'Reviewed' },
  { kind: 'decision', id: 'accept', text: 'Accept build', because: ['tested'] },
  { kind: 'decision', id: 'notice', text: 'Announce', because: ['accept'] },
  { kind: 'decision', id: 'print', text: 'Print manual', because: ['copy'] },
];

test('watch catches same-size replacement, links downstream work, recovers and refuses a switched receipt', { timeout: 45000 }, async t => {
  const { dir, receipt, artifact, file } = fixture(t);
  const plan = path.join(dir, 'ledger.json');
  const original = JSON.stringify({ ledger: entries });
  writeFileSync(plan, original);
  const child = spawn(process.execPath, [bin, 'completion', 'watch', file, '--approved', receipt.scope,
    '--ledger', plan, '--fact', 'tested', '--json'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const initial = await read();
  assert.equal(initial.status, 'ready');
  assert.equal(initial.reconsideration, undefined);
  writeFileSync(artifact, Buffer.from([0, 1, 254]));
  const failed = await read();
  assert.equal(failed.status, 'reopened');
  assert.deepEqual(failed.reconsideration.affected, ['accept', 'notice']);
  assert.deepEqual(failed.reconsideration.standing, ['print']);
  assert.equal(failed.reconsideration.ledger.at(-1).fact, 'tested');
  assert.equal(readFileSync(plan, 'utf8'), original);
  writeFileSync(artifact, Buffer.from([0, 1, 255]));
  assert.equal((await read()).status, 'ready');
  writeFileSync(file, JSON.stringify({ ...receipt, required: ['U02'] }));
  assert.equal((await read()).status, 'error');
  assert.equal((await done)[0], 2);
});

test('approval and a plan are separate, invalid plans fail and a held receipt withdraws no fact', t => {
  const { dir, file } = fixture(t);
  const plan = path.join(dir, 'ledger.json');
  writeFileSync(plan, JSON.stringify(entries));
  const held = run(1, 'check', file, '--ledger', plan, '--fact', 'tested');
  assert.equal(held.status, 'held');
  assert.equal(held.reconsideration, undefined);
  assert.equal(run(2, 'check', file, '--ledger', plan).status, 'error');
  assert.equal(run(2, 'check', file, '--ledger', plan, '--fact', 'missing').status, 'error');
  assert.equal(run(2, 'check', file, '--approved', '0'.repeat(64), '--approved', '1'.repeat(64)).status, 'error');
});
