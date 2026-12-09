// This demonstration owns only a temporary copy of the fictional fixture.
// It does not run tests on, modify, or publish a real project.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { openHost } from 'caveat-lang/starter';
import { fileStore } from 'caveat-lang/starter/node';

const here = dirname(fileURLToPath(import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'caveat-stale-tests-'));
cpSync(join(here, 'fixture'), work, { recursive: true });
const source = readFileSync(join(here, 'readiness.cav'), 'utf8');
const runtime = await loadRuntimeFromDirectory();
const host = await openHost({ runtime, source, store: await fileStore(join(work, 'ledger')) });
const json = process.argv.includes('--json');
const say = (...args) => { if (!json) console.log(...args); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

const checks = [
  { name: 'dimensions', inputs: ['dimensions.mjs', 'dimensions.test.mjs'],
    test: 'preview width is capped', report: 'dimensions_reported',
    approve: 'sign_dimensions', invalidate: 'invalidate_dimensions' },
  { name: 'labels', inputs: ['label.mjs', 'label.test.mjs'],
    test: 'preview label is normalized', report: 'label_reported',
    approve: 'sign_labels', invalidate: 'invalidate_label' },
];
const receipts = new Map(checks.map(check => [check.name, []]));
const steps = [];
let testRuns = 0;

// This demonstration has explicit, small dependency sets. A real adapter
// must include transitive inputs, config, dependencies and the runner as
// appropriate. Caveat does not select or hash these files.
function inputs(check) {
  return { node: process.version, platform: process.platform,
    argv: ['--test', '--test-reporter=tap', check.inputs[1]],
    files: check.inputs.map(name => [name, hash(readFileSync(join(work, name)))]) };
}
function fingerprint(input) {
  return hash(JSON.stringify(input));
}
function namedPass(result, name) {
  const lines = result.stdout?.split(/\r?\n/) ?? [];
  return result.status === 0 && result.signal === null && !result.error &&
    [`ok 1 - ${name}`, '# tests 1', '# pass 1', '# fail 0',
      '# cancelled 0', '# skipped 0', '# todo 0'].every(line => lines.includes(line));
}
function invoke(check, extra = []) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...extra, check.inputs[1]],
    { cwd: work, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });
}
async function accept(event, payload) {
  const sent = await host.send(event, payload);
  assert.equal(sent.handled, true, event);
  assert.equal(sent.accepted, true, `${event}: ${sent.rejection?.message ?? ''}`);
  assert.equal(sent.durable, true, event);
}
async function refuse(event) {
  const before = host.sequence;
  const sent = await host.send(event);
  assert.equal(sent.handled, true);
  assert.equal(sent.accepted, false);
  assert.equal(host.sequence, before);
}
function latestReceipt(check) {
  return receipts.get(check.name).at(-1);
}

async function recheck() {
  // Check-only: no test processes are invoked.
  for (const check of checks) {
    const receipt = latestReceipt(check);
    if (receipt && !receipt.withdrawn && receipt.fingerprint !== fingerprint(inputs(check))) {
      await accept(check.invalidate, { item: receipt.item });
      receipt.withdrawn = true;
    }
  }
}
async function refresh() {
  await recheck();
  const ran = [];
  for (const check of checks) {
    const before = inputs(check);
    const receipt = latestReceipt(check);
    if (receipt?.passed && !receipt.withdrawn &&
      receipt.fingerprint === fingerprint(before) && host.permits(check.name)) continue;

    const result = invoke(check);
    testRuns++;
    ran.push(check.name);
    const after = inputs(check);
    const passed = namedPass(result, check.test) && fingerprint(before) === fingerprint(after);
    const history = receipts.get(check.name);
    const next = { item: history.length + 1, inputs: before, fingerprint: fingerprint(before),
      test: check.test, exit: result.status, passed, withdrawn: false,
      stdout: result.stdout, stderr: result.stderr };
    await accept(check.report, { passed: passed ? 1 : 0 });
    history.push(next);
    if (passed) await accept(check.approve);
  }
  return ran;
}
function record(stage, ran = []) {
  const state = Object.fromEntries(['dimensions', 'labels', 'preview_ready'].map(name =>
    [name, host.assessment(name).status]));
  steps.push({ stage, ran, state, testRuns });
  say(`${stage}: tests run=${ran.join(',') || 'none'}; dimensions=${state.dimensions}; labels=${state.labels}; preview=${state.preview_ready}`);
}
function expectStates(dimensions, labels, preview) {
  assert.deepEqual(['dimensions', 'labels', 'preview_ready'].map(name => host.assessment(name).status),
    [dimensions, labels, preview]);
}

try {
  const first = await refresh();
  assert.deepEqual(first, ['dimensions', 'labels']);
  // An illustrative independent review is supplied by the host. No person
  // reviewed a screenshot during this demo.
  await accept('review_reported', { accepted: 1 });
  await accept('assess_preview');
  expectStates('in_force', 'in_force', 'in_force');
  const original = host.history('preview_ready')[0].committed.because;
  const labelApproval = host.history('labels');
  record('Initial assessment', first);

  const warm = await refresh();
  assert.deepEqual(warm, []);
  record('Unchanged files', warm);

  // Deliberately broken fixture edit, only in our new temporary directory.
  writeFileSync(join(work, 'dimensions.mjs'), 'export function previewWidth(width) { return width; }\n');
  await recheck();
  expectStates('reopened', 'in_force', 'reopened');
  assert.deepEqual(host.history('labels'), labelApproval);
  assert.deepEqual(host.history('preview_ready')[0].committed.because, original);
  await refuse('assess_preview');
  record('Changed input, before rerun');

  const failing = await refresh();
  assert.deepEqual(failing, ['dimensions']);
  assert.equal(latestReceipt(checks[0]).passed, false);
  assert.equal(latestReceipt(checks[0]).exit, 1);
  await refuse('assess_preview');
  expectStates('reopened', 'in_force', 'reopened');
  record('Failing refresh', failing);

  // A different implementation passes the same test; don't just restore a
  // cached hash. The receipt must be from a new observed run.
  writeFileSync(join(work, 'dimensions.mjs'),
    'export function previewWidth(width) { return width > 320 ? 320 : width; }\n');
  const fixed = await refresh();
  assert.deepEqual(fixed, ['dimensions']);
  assert.equal(latestReceipt(checks[0]).passed, true);
  await accept('assess_preview');
  expectStates('in_force', 'in_force', 'in_force');
  assert.equal(host.assessment('preview_ready').revision, 'preview_ready@2');
  assert.deepEqual(host.history('labels'), labelApproval);
  assert.deepEqual(host.history('preview_ready')[0].committed.because, original);
  record('Corrected source', fixed);

  // A correction to a separate, illustrative review; no test input changed.
  await accept('correct_review', { item: 1 });
  expectStates('in_force', 'in_force', 'reopened');
  const noReruns = await refresh();
  assert.deepEqual(noReruns, []);
  await refuse('assess_preview');
  record('Review withdrawn', noReruns);
  await accept('review_reported', { accepted: 1 });
  await accept('assess_preview');
  expectStates('in_force', 'in_force', 'in_force');
  assert.equal(host.assessment('preview_ready').revision, 'preview_ready@3');
  assert.deepEqual(host.history('labels'), labelApproval);
  assert.deepEqual(host.history('preview_ready')[0].committed.because, original);
  assert.equal(testRuns, 4);
  record('Replacement review');

  // Separate control: even if a runner exits zero without running the named
  // test, don't count it as passing. Never add it to the ledger.
  const unmatched = invoke(checks[0], ['--test-name-pattern=NO_SUCH_TEST']);
  assert.equal(namedPass(unmatched, checks[0].test), false);
  say(`No-match control: exit=${unmatched.status}; named test accepted=false`);

  const report = { runtime: runtime.identity, testRuns, steps,
    noMatchControl: { exit: unmatched.status, accepted: false },
    receipts: Object.fromEntries(receipts), decisions: Object.fromEntries(
      ['dimensions', 'labels', 'preview_ready'].map(name => [name, host.history(name)])) };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    say(`Actual verification test executions: ${testRuns} (2 initial + 1 failed + 1 corrected); one separate no-match control.`);
    say(`Original preview_ready@1 grounds: ${original.join(', ')}`);
    say(`Ledger and edited fixture: ${work}`);
  }
} finally {
  await host.close();
}
