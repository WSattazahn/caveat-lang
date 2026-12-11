// Fast load-eligibility check using the exact released rc.15 WebAssembly and
// the current built/packed kit. This does not replace the native save/outcome
// comparisons; it catches a missing modern-program registration before them.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { newerThanBaseline } from './baseline-programs.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [tarballArg, kitArg = join(root, 'kit'), ...extra] = process.argv.slice(2);
assert.ok(tarballArg && extra.length === 0,
  'Usage: node experiments/departure-gate/preflight.mjs VERIFIED_RC15_TARBALL [CURRENT_KIT_DIRECTORY]');
const tarballBytes = readFileSync(resolve(tarballArg));
const provenance = JSON.parse(readFileSync(join(root, 'experiments/departure-gate/fixtures/rc15-c3-provenance.json'), 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha256(tarballBytes), provenance.npm_tarball_sha256, 'rc.15 tarball bytes differ from pinned release');
const scratch = mkdtempSync(join(tmpdir(), 'caveat-eligibility-'));
try {
  // Unpack the verified bytes directly, without reopening the source path.
  execFileSync('tar', ['-xzf', '-', '-C', scratch], { input: tarballBytes });
  const baselineKit = join(scratch, 'package');
  assert.equal(JSON.parse(readFileSync(join(baselineKit, 'package.json'), 'utf8')).version, provenance.version);
  async function load(dir) {
    const { loadRuntimeFromDirectory } = await import(pathToFileURL(join(dir, 'lib/node.mjs')).href);
    return loadRuntimeFromDirectory();
  }
  const [old, current] = await Promise.all([load(baselineKit), load(resolve(kitArg))]);
  assert.equal(old.identity.revision, provenance.revision);
  assert.equal(old.identity.reactiveWasmSha256, provenance.reactive_wasm_sha256);
  function admits(runtime, source) {
    try {
      const session = runtime.open(source);
      try { return session.snapshot().events.length > 0; }
      finally { session.close(); }
    } catch (error) {
      // Expected source rejection (including sequential-only programs), not
      // a host failure, WASM trap or arbitrary programming exception.
      if (error.name !== 'CaveatError') throw error;
      return false;
    }
  }
  const programs = execFileSync('git', ['ls-files', '-z', '--', '*.cav'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(programs.length > 0, 'stage intended new .cav examples before preflight');
  const missing = Object.keys(newerThanBaseline).filter(path => !programs.includes(path));
  assert.deepEqual(missing, [], 'registered modern examples are missing');
  const failures = [], counts = { comparable: 0, neither: 0, modern: 0 };
  for (const path of programs) {
    const source = readFileSync(join(root, path), 'utf8');
    const before = admits(old, source), after = admits(current, source);
    if (Object.hasOwn(newerThanBaseline, path)) {
      if (!newerThanBaseline[path].test(source) || before || !after) {
        failures.push(`${path}: registered modern source must use its named construct, be refused by rc.15, and load on current`);
      } else counts.modern++;
    } else if (before !== after) {
      failures.push(`${path}: reactive load differs (rc.15=${before}, current=${after}); review version eligibility or fix the regression`);
    } else counts[before ? 'comparable' : 'neither']++;
  }
  console.log(JSON.stringify({ passed: failures.length === 0, programs: programs.length, ...counts,
    baseline: old.identity, current: current.identity, failures }, null, 2));
  assert.deepEqual(failures, [], 'compatibility eligibility preflight failed; do not skip or auto-register programs');
} finally {
  // This is a fresh, task-created temporary directory, not a checkout.
  rmSync(scratch, { recursive: true, force: true });
}
