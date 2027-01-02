import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assess, capture } from './capture.mjs';

const cli = fileURLToPath(new URL('./capture.mjs', import.meta.url));
const bytes = Buffer.alloc(120_000, 7);

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'caveat-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const artifact = 'windows pack.bin';
  writeFileSync(join(cwd, artifact), bytes);
  const args = ['-e', "if (require('node:fs').readFileSync(process.argv[1]).length !== 120000) process.exit(1)", artifact];
  return { artifact, cwd, revision: 'build-123', command: process.execPath, args };
}

test('receipt travels as JSON with no machine paths, arguments, or test logs', t => {
  const options = fixture(t);
  const receipt = JSON.parse(JSON.stringify(capture(options)));
  assert.deepEqual(receipt, {
    schema: 'caveat-test-receipt/0.1', revision: options.revision, command: basename(process.execPath),
    artifact: { name: options.artifact, sha256: createHash('sha256').update(bytes).digest('hex') },
    outcome: 'passed', exitCode: 0,
  });
  assert.equal(assess(receipt, options).valid, true);
  const renamed = 'linux pack.bin';
  writeFileSync(join(options.cwd, renamed), bytes);
  assert.equal(assess(receipt, { ...options, artifact: renamed }).valid, false);
  assert.equal(assess(receipt, { ...options, revision: 'build-124' }).valid, false);
  writeFileSync(join(options.cwd, options.artifact), Buffer.alloc(bytes.length, 8));
  assert.equal(assess(receipt, options).valid, false);
  rmSync(join(options.cwd, options.artifact));
  assert.equal(assess(receipt, options).valid, false);
});

test('nonzero exits survive capture but cannot support approval', t => {
  const options = fixture(t);
  const receipt = capture({ ...options, args: ['-e', 'process.exit(7)'] });
  assert.equal(receipt.exitCode, 7);
  assert.equal(receipt.outcome, 'failed');
  assert.equal(assess(receipt, options).valid, false);
  assert.equal(assess({ ...receipt, outcome: 'passed' }, options).valid, false);
});

test('reject invalid command, missing artifacts and changed bytes during a check', t => {
  const options = fixture(t);
  assert.throws(() => capture({ ...options, command: join(options.cwd, 'absent') }), /did not start/);
  assert.throws(() => capture({ ...options, args: [null] }), /argument/);
  assert.throws(() => capture({ ...options, revision: '' }), /revision/);
  assert.throws(() => capture({ ...options, artifact: 'absent' }), /ENOENT/);
  assert.throws(() => capture({ ...options, artifact: '.' }), /regular/);
  const change = "require('node:fs').writeFileSync(process.argv[1], 'different')";
  assert.throws(() => capture({ ...options, args: ['-e', change, options.artifact] }), /changed during/);
});

test('malformed receipts and attempts to supply a new command line fail closed', t => {
  const options = fixture(t);
  const receipt = capture(options);
  for (const invalid of [
    null, {}, [], { ...receipt, schema: 'future' }, { ...receipt, artifact: undefined },
    { ...receipt, artifact: { ...receipt.artifact, sha256: 'bad' } },
    { ...receipt, revision: ['build-123'] }, { ...receipt, exitCode: '0' },
    { ...receipt, command: '../node' }, { ...receipt, args: ['-e', 'process.exit(0)'] },
  ]) assert.equal(assess(invalid, options).valid, false);
});

test('CLI prints only receipt JSON, passes arguments literally and signals failure', t => {
  const options = fixture(t);
  const run = args => spawnSync(process.execPath, [
    cli, options.artifact, '--revision', options.revision, '--', process.execPath, ...args,
  ], { cwd: options.cwd, encoding: 'utf8' });
  const pass = run(['-e', "console.log('private'); if (process.argv[1] !== 'a & b') process.exit(1)", 'a & b']);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(assess(JSON.parse(pass.stdout), options).valid, true);
  const fail = run(['-e', "console.error('private'); process.exit(42)"]);
  assert.equal(fail.status, 1);
  assert.equal(fail.stderr, '');
  assert.equal(JSON.parse(fail.stdout).exitCode, 42);
});
