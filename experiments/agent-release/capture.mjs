// The caller chooses the executable and which artifact it checks. The receipt
// records an observation, without certifying what the test actually covered.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const schema = 'caveat-test-receipt/0.1';
const limits = { shell: false, timeout: 30_000, killSignal: 'SIGKILL', windowsHide: true };
const isName = s => typeof s === 'string' && s.trim() && s !== '.' && s !== '..' && !/[\\/:\x00-\x1f]/.test(s);
const isRevision = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(s);

function revisionOf(cwd, revision) {
  if (revision === undefined) {
    const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { ...limits, cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error('Cannot read git HEAD. Supply a revision explicitly.');
    revision = result.stdout.trim();
  }
  if (!isRevision(revision)) throw new Error('Expected a revision id or short label.');
  return revision;
}

function describe(cwd, artifact) {
  const file = resolve(cwd, artifact);
  if (!isName(basename(file)) || !statSync(file).isFile()) throw new Error('Expected a regular artifact file.');
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      digest.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
  return { name: basename(file), sha256: digest.digest('hex') };
}

export function capture({ artifact, command, args = [], cwd = process.cwd(), revision }) {
  if (typeof command !== 'string' || !isName(basename(command)) || !Array.isArray(args)
      || !Array.from(args).every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
    throw new Error('Expected an executable and a list of argument strings.');
  }
  const source = revisionOf(cwd, revision);
  const before = describe(cwd, artifact);
  const run = spawnSync(command, args, { ...limits, cwd, stdio: 'ignore' });
  if (run.error || run.status === null) throw new Error('Test did not start or finish normally.');
  if (describe(cwd, artifact).sha256 !== before.sha256) throw new Error('Artifact changed during test.');
  if (source !== revisionOf(cwd, revision)) throw new Error('Revision changed during test.');
  return {
    schema, revision: source, artifact: before, command: basename(command),
    outcome: run.status === 0 ? 'passed' : 'failed', exitCode: run.status,
  };
}

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// The receipt is only data. Always supply the comparison file independently.
export function assess(receipt, { artifact, revision, cwd = process.cwd() } = {}) {
  const reject = reason => ({ valid: false, reason });
  if (!exact(receipt, ['schema', 'revision', 'artifact', 'command', 'outcome', 'exitCode'])
      || receipt.schema !== schema || !isRevision(receipt.revision) || !isName(receipt.command)
      || !exact(receipt.artifact, ['name', 'sha256']) || !isName(receipt.artifact.name)
      || typeof receipt.artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.artifact.sha256)
      || !Number.isInteger(receipt.exitCode) || receipt.outcome !== (receipt.exitCode === 0 ? 'passed' : 'failed')) {
    return reject('Malformed test receipt.');
  }
  if (receipt.outcome !== 'passed') return reject('Test failed.');
  try {
    if (receipt.revision !== revisionOf(cwd, revision)) return reject('Source revision changed.');
    const current = describe(cwd, artifact);
    if (current.name !== receipt.artifact.name) return reject('Artifact name changed.');
    if (current.sha256 !== receipt.artifact.sha256) return reject('Artifact contents changed.');
    return { valid: true, reason: 'Passing test matches this revision and artifact.' };
  } catch {
    return reject('Could not verify the current revision or artifact.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [artifact, ...tail] = process.argv.slice(2);
    const revision = tail[0] === '--revision' ? tail.splice(0, 2)[1] : undefined;
    if (!artifact || tail.shift() !== '--' || !tail.length) {
      throw new Error('Usage: node capture.mjs <artifact> [--revision <id>] -- <executable> [args...]');
    }
    const receipt = capture({ artifact, revision, command: tail[0], args: tail.slice(1) });
    console.log(JSON.stringify(receipt));
    if (receipt.outcome === 'failed') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
