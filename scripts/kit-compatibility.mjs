// The package gate and its offline regression share the actual CLI parsing,
// reference selection and preflight. No test may skip the pinned comparison.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

export function kitPackageOptions(args, cwd = process.cwd()) {
  const { values } = parseArgs({
    args,
    options: { 'no-browser': { type: 'boolean' }, 'rc15-tarball': { type: 'string' } },
  });
  const tarball = values['rc15-tarball'];
  assert.notEqual(tarball, '', '--rc15-tarball requires a file path');
  return { noBrowser: values['no-browser'], localBaseline: tarball === undefined ? undefined : path.resolve(cwd, tarball) };
}

async function withReference(localBaseline, npm, verify) {
  if (localBaseline !== undefined) return verify(localBaseline, 'local-tarball');
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-package-baseline-'));
  const filename = 'caveat-lang-0.1.0-rc.15.tgz';
  try {
    const [packed] = JSON.parse(npm(['pack', 'caveat-lang@0.1.0-rc.15', '--ignore-scripts', '--json', '--pack-destination', dir]));
    assert.equal(packed.filename, filename);
    return await verify(path.join(dir, filename), 'npm');
  } finally {
    // Only remove the scratch created by this call, never a supplied tarball.
    await rm(dir, { recursive: true, force: true });
  }
}

function preflight({ root, consumer, installed, reference, offline = false }) {
  const result = spawnSync(process.execPath,
    [path.join(root, 'experiments/departure-gate/preflight.mjs'), reference, installed],
    { cwd: consumer, encoding: 'utf8', env: offline ? { ...process.env, npm_config_offline: 'true' } : process.env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  return report;
}

async function checkOfflineReference(reference, normal, preflightOffline) {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-check-offline-'));
  const good = 'local rc15 reference.tgz';
  const missing = 'missing rc15 reference.tgz';
  const wrong = 'wrong rc15 reference.tgz';
  const noNpm = () => assert.fail('the supplied reference must not invoke npm');
  async function run(file) {
    const { localBaseline } = kitPackageOptions(['--rc15-tarball', file], dir);
    return withReference(localBaseline, noNpm, (file, source) => {
      assert.equal(source, 'local-tarball');
      return preflightOffline(file);
    });
  }
  try {
    await copyFile(reference, path.join(dir, good));
    const original = await readFile(path.join(dir, good));
    assert.deepEqual(await run(good), normal, 'offline and normal compatibility checks disagree');
    assert.deepEqual(await readFile(path.join(dir, good)), original, 'offline check modified the input');
    await assert.rejects(() => run(missing), /ENOENT.*missing rc15 reference\.tgz/);
    await writeFile(path.join(dir, wrong), 'not the pinned rc.15 release\n');
    await assert.rejects(() => run(wrong), /rc\.15 tarball bytes differ from pinned release/);
    return { passed: true, programs: normal.programs, matchesNormal: true, missingRejected: true, wrongHashRejected: true };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function checkKitCompatibility({ root, consumer, installed, localBaseline, npm }) {
  return withReference(localBaseline, args => npm(args, consumer), async (reference, baselineSource) => {
    const normal = preflight({ root, consumer, installed, reference });
    const offline = await checkOfflineReference(reference, normal, supplied =>
      preflight({ root, consumer, installed, reference: supplied, offline: true }));
    return { compatibilityEligibility: { ...normal, baselineSource }, offlineCompatibility: offline };
  });
}
