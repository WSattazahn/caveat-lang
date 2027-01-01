// Run from any directory. Only use a trusted local kit tarball. This leaves
// the hosted dependency lock, local node_modules and deployment untouched.
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [tarball, ...rest] = process.argv.slice(2);
if (!tarball || rest.length) throw new Error('Usage: node scripts/check-ripple-candidate.mjs PATH_TO_KIT.tgz');
const root = await mkdtemp(join(tmpdir(), 'caveat-hosted-check-'));
try {
  await copyFile(tarball, join(root, 'candidate.tgz'));
  const digest = createHash('sha256').update(await readFile(join(root, 'candidate.tgz'))).digest('hex');
  await writeFile(join(root, 'package.json'), '{"private":true,"type":"module"}');
  // On Windows npm is a command script. Keep every argument constant and
  // pass the supplied path only to copyFile, never to the command shell.
  execSync('npm install ./candidate.tgz --ignore-scripts --offline --no-audit --no-fund --no-save --no-package-lock --cache ./cache',
    { cwd: root, windowsHide: true, stdio: 'inherit', timeout: 120000 });
  const manifest = JSON.parse(await readFile(join(root, 'node_modules/caveat-lang/package.json'), 'utf8'));
  assert.equal(manifest.name, 'caveat-lang');
  assert.equal(manifest.version, '2.2.0');
  await cp(new URL('../src/', import.meta.url), join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'test'));
  for (const file of ['ripple-probe.mjs', 'handler.test.mjs']) {
    await copyFile(new URL('../test/' + file, import.meta.url), join(root, 'test', file));
  }
  execFileSync(process.execPath, ['--test', 'test/handler.test.mjs'], {
    cwd: root, windowsHide: true, stdio: 'inherit', timeout: 180000,
  });
  console.log(`Local hosted handler passed for caveat-lang@${manifest.version}, tarball SHA-256 ${digest}`);
} finally {
  await rm(root, { recursive: true, force: true });
}
