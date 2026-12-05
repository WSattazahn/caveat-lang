import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const report = fileURLToPath(new URL('./report.mjs', import.meta.url));
const checkout = 'a'.repeat(40);
const wat = '1'.repeat(64);
const rust = '2'.repeat(64);
const c = '3'.repeat(64);
const wasi = '4'.repeat(64);
const run = 'https://github.com/example/project/actions/runs/73';
const success = {
  WAT_SHA256: wat, RUST_SHA256: rust, C_SHA256: c, WASI_SHA256: wasi,
  WAT_OUTCOME: 'success', GUESTS_OUTCOME: 'success', WASI_OUTCOME: 'success', TESTED_SHA: checkout,
  SOURCE_JOB_ID: '98', GITHUB_REPOSITORY: 'example/project',
  GITHUB_RUN_ID: '73', GITHUB_RUN_ATTEMPT: '2',
};

async function runReport(t, changes = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'caveat-parity-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary.md');
  const run = spawnSync(process.execPath, [report], {
    env: { ...process.env, ...success, GITHUB_SERVER_URL: 'https://github.com', ...changes, GITHUB_STEP_SUMMARY: summary },
    encoding: 'utf8', windowsHide: true,
  });
  if (run.error) throw run.error;
  assert.equal(await readFile(summary, 'utf8'), run.stdout);
  return run;
}

test('verified result names the tested commit, exact job and all four component receipts', async t => {
  const result = await runReport(t);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Technical result: Verified/);
  assert.ok(result.stdout.includes(checkout));
  assert.ok(result.stdout.includes('[Source job](' + run + '/job/98)'));
  for (const [name, hash] of [['WAT', wat], ['Rust', rust], ['C', c], ['Rust WASI', wasi]]) {
    assert.ok(result.stdout.includes('| ' + name + ' | Ran | Ran | Confirmed | `' + hash + '` |'));
  }
  assert.match(result.stdout, /cross-guest comparison.*Confirmed/);
});

test('partial failure preserves verified guests and leaves the cross-guest result unconfirmed', async t => {
  const result = await runReport(t, { GUESTS_OUTCOME: 'failure', C_SHA256: '', SOURCE_JOB_ID: '' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Technical result: Unconfirmed/);
  assert.match(result.stdout, /\| Rust \| Ran \| Ran \| Confirmed/);
  assert.match(result.stdout, /\| C \| Unconfirmed \| Unconfirmed \| Unconfirmed/);
  assert.match(result.stdout, /cross-guest comparison.*Unconfirmed/);
  assert.ok(result.stdout.includes('[Source workflow attempt](' + run + '/attempts/2)'));
  assert.match(result.stderr, /::error.*missing for C/);
});

test('skipped steps list skipped guests without implying an execution', async t => {
  const result = await runReport(t, {
    WAT_OUTCOME: 'skipped', GUESTS_OUTCOME: 'skipped', WASI_OUTCOME: 'skipped',
    WAT_SHA256: '', RUST_SHA256: '', C_SHA256: '', WASI_SHA256: '',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/\| Skipped \| Skipped \| Skipped \|/g).length, 4);
  assert.match(result.stdout, /cross-guest comparison.*Skipped/);
});

test('malformed identity and receipts cannot verify or inject raw content into the report', async t => {
  const result = await runReport(t, {
    TESTED_SHA: checkout + '\n', WAT_SHA256: '::notice::unexpected', SOURCE_JOB_ID: 'https://example.invalid/bad',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Tested checkout: Unconfirmed/);
  assert.match(result.stdout, /missing for WAT/);
  assert.doesNotMatch(result.stdout + result.stderr, /::notice::unexpected|example\.invalid/);
  assert.ok(result.stdout.includes('/attempts/2)'));
});

test('receipts from identical Rust and C bytes cannot establish independent guest parity', async t => {
  const result = await runReport(t, { C_SHA256: rust });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /cross-guest comparison.*Unconfirmed/);
  assert.match(result.stderr, /identical component digests/);
});

test('late failure with every guest receipt cannot verify the combined Rust/C comparison', async t => {
  const result = await runReport(t, { GUESTS_OUTCOME: 'failure' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/\| Ran \| Ran \| Confirmed \|/g).length, 4);
  assert.match(result.stdout, /cross-guest comparison.*Unconfirmed/);
});

test('a WASI step that fails or leaves no receipt cannot verify the result', async t => {
  const failed = await runReport(t, { WASI_OUTCOME: 'failure', WASI_SHA256: '' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /Technical result: Unconfirmed/);
  assert.match(failed.stdout, /\| Rust WASI \| Unconfirmed \| Unconfirmed \| Unconfirmed/);
  assert.match(failed.stderr, /WASI step did not finish successfully/);
  const late = await runReport(t, { WASI_OUTCOME: 'failure' });
  assert.equal(late.status, 1);
  assert.match(late.stdout, /\| Rust WASI \| Ran \| Ran \| Confirmed/);
});
