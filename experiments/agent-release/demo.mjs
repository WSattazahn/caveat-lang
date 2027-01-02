// Local release drill. The platform labels and revisions are illustrative.
// Each passing result, file comparison and handoff replay runs here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, assess } from './capture.mjs';

const cli = fileURLToPath(new URL('../../kit/bin/caveat.mjs', import.meta.url));
function ripple(mode, input) {
  const run = spawnSync(process.execPath, [cli, 'ripple', mode, '--json'], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

const args = process.argv.slice(2);
const json = args[0] === '--json';
if (json) args.shift();
if (args.length && (args.length !== 2 || args[0] !== '--blood')) {
  throw new Error('Use demo.mjs [--json] [--blood <trusted native atlas executable>]');
}
const native = args.length ? resolve(args[1]) : undefined;
const cwd = mkdtempSync(join(tmpdir(), 'caveat-release-'));
try {
  const revision = 'example-220';
  const facts = { Notes: 'The public notes were approved.' };
  const because = {
    'Linux.zip': ['Linux QA'], 'Windows.zip': ['Windows QA'],
    Bundle: ['Linux.zip', 'Windows.zip'], Publish: ['Bundle', 'Notes'], Trailer: ['Notes'],
  };
  if (native) {
    const check = { artifact: native, command: native, cwd, revision };
    const pass = capture({ ...check, args: ['7', '8'] });
    const fail = capture({ ...check, args: ['8', '8'] });
    assert.equal(fail.exitCode, 1, 'Expected the checker to reject frame 8 of 8');
    assert.equal(pass.artifact.sha256, fail.artifact.sha256);
    assert.ok(assess(pass, check).valid, 'Expected the checker to accept frame 7 of 8');
    facts.Atlas = 'Frame 7 of 8 accepted and frame 8 rejected by ' + JSON.stringify(pass);
    because['Linux.zip'].push('Atlas');
    because['Windows.zip'].push('Atlas');
  }

  const checks = [];
  for (const platform of ['Linux', 'Windows']) {
    const artifact = platform + '.json';
    const manifest = { platform, frame: 7, count: 8 };
    writeFileSync(join(cwd, artifact), JSON.stringify(manifest));
    const options = { cwd, revision, artifact };
    const receipt = capture({
      ...options, command: process.execPath,
      args: ['-e', `const data = JSON.parse(require('node:fs').readFileSync(process.argv[1]));
        if (data.platform !== process.argv[2] || !Number.isInteger(data.frame) ||
            data.frame < 0 || data.frame >= data.count) process.exit(1)`, artifact, platform],
    });
    assert.ok(assess(receipt, options).valid);
    const fact = platform + ' QA';
    facts[fact] = 'Manifest check passed. ' + JSON.stringify(receipt);
    checks.push({ fact, receipt, options });
  }

  const initial = ripple('handoff', { facts, because });
  assert.equal(initial.standing.length, 5);
  // The release folder received another file under the same name after QA.
  writeFileSync(join(cwd, 'Windows.json'), JSON.stringify({ platform: 'Windows', frame: 8, count: 8 }));
  const withdrawals = [];
  for (const { fact, receipt, options } of checks) {
    const result = assess(receipt, options);
    if (!result.valid) withdrawals.push({ fact, reason: result.reason });
  }
  assert.deepEqual(withdrawals.map(row => row.fact), ['Windows QA']);
  const preview = ripple('handoff', { ...initial.handoff, preview: withdrawals[0].fact });
  assert.deepEqual(preview.handoff, initial.handoff);
  const corrected = ripple('handoff', { ...initial.handoff, withdrawals });
  assert.deepEqual(preview.preview.affected, corrected.reopened);
  const next = ripple('replay', corrected.handoff);
  assert.deepEqual(next, corrected);
  assert.deepEqual(next.reopened, ['Windows.zip', 'Bundle', 'Publish']);
  assert.deepEqual(next.standing, ['Linux.zip', 'Trailer']);
  if (json) console.log(JSON.stringify(next));
  else console.log([
    'Two local manifest checks passed. All five release decisions stood.',
    ...(native ? ['The supplied atlas executable passed the positive and negative controls.'] : []),
    'Windows.json was replaced after testing. The stored digest no longer matches.',
    'Recheck   ' + next.reopened.join(' → '),
    'Standing  ' + next.standing.join(', '),
    'A fresh process replayed the same result. Nothing was published.',
  ].join('\n'));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
