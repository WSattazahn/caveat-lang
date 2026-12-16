import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { alignRuntime } from '../scripts/sync-runtime.mjs';

const read = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const manifest = await read('../package.json');
const lock = await read('../package-lock.json');
const receipt = await read('../../docs/releases/v1.7.0-npm-publication.json');
const kit = { ...await read('../../kit/package.json'), version: receipt.version };

test('a published release supplies both pins and its exact npm integrity', () => {
  const old = structuredClone(manifest), previous = structuredClone(lock);
  old.dependencies['caveat-lang'] = previous.packages[''].dependencies['caveat-lang'] = '1.6.0';
  previous.packages['node_modules/caveat-lang'].version = '1.6.0';
  previous.packages['node_modules/caveat-lang'].integrity = 'old';
  const next = alignRuntime(old, previous, kit, receipt);
  const pin = next.lock.packages['node_modules/caveat-lang'];
  assert.equal(next.manifest.dependencies['caveat-lang'], receipt.version);
  assert.equal(next.lock.packages[''].dependencies['caveat-lang'], receipt.version);
  assert.equal(pin.version, receipt.version);
  assert.equal(pin.integrity, receipt.tarball.integrity);
  assert.equal(pin.resolved, receipt.tarball.url);
  assert.deepEqual(alignRuntime(next.manifest, next.lock, kit, receipt), next);
  assert.deepEqual(next.lock.packages['node_modules/wrangler'], lock.packages['node_modules/wrangler']);
});

test('reject an unverified, mismatched or altered publication and a changed dependency graph', () => {
  for (const change of [{ status: 'pending' }, { version: '1.6.0' }, { name: 'other' },
    { tarball: { ...receipt.tarball, integrity: 'wrong' } }, { tarball: { ...receipt.tarball, url: 'other' } }]) {
    assert.throws(() => alignRuntime(manifest, lock, kit, { ...receipt, ...change }));
  }
  assert.throws(() => alignRuntime(manifest, lock, { ...kit, dependencies: { new: '1.0.0' } }, receipt));
});
