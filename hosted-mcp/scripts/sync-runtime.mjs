// Use the same immutable URL and integrity as the verified npm release.
// Do not resolve a mutable tag or substitute a locally packed candidate.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const file = path => new URL(path, import.meta.url);
const read = async path => JSON.parse(await readFile(file(path), 'utf8'));
const json = value => JSON.stringify(value, null, 2) + '\n';

export function alignRuntime(manifest, lock, kit, receipt) {
  const { version } = kit;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(kit.name, 'caveat-lang');
  assert.equal(receipt.schema, 'caveat-npm-publication-record/0.1');
  assert.equal(receipt.status, 'verified');
  assert.equal(receipt.name, kit.name);
  assert.equal(receipt.version, version);
  assert.equal(receipt.tag, 'v' + version);
  const { url, integrity, sha512 } = receipt.tarball;
  assert.equal(url, `https://registry.npmjs.org/caveat-lang/-/caveat-lang-${version}.tgz`);
  assert.match(sha512, /^[0-9a-f]{128}$/);
  assert.equal(integrity, 'sha512-' + Buffer.from(sha512, 'hex').toString('base64'));
  const pkg = structuredClone(manifest);
  const next = structuredClone(lock);
  const root = next.packages[''];
  const pin = next.packages['node_modules/caveat-lang'];
  assert.equal(root.dependencies[kit.name], pkg.dependencies[kit.name]);
  assert.equal(pin.version, pkg.dependencies[kit.name]);
  // A new dependency graph requires a normal lockfile review.
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bin', 'engines', 'license']) {
    assert.deepEqual(pin[field], kit[field], 'Review changed package metadata: ' + field);
  }
  root.dependencies[kit.name] = pkg.dependencies[kit.name] = version;
  Object.assign(pin, { version, resolved: url, integrity });
  return { manifest: pkg, lock: next };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kit = await read('../../kit/package.json');
  assert.match(kit.version, /^\d+\.\d+\.\d+$/);
  const record = '../../docs/releases/v' + kit.version + '-npm-publication.json';
  const receipt = await read(record).catch(error => {
    if (error.code === 'ENOENT') throw new Error('No verified npm publication record for ' + kit.version + '. Worker pin unchanged.');
    throw error;
  });
  const manifest = await read('../package.json');
  const lock = await read('../package-lock.json');
  const next = alignRuntime(manifest, lock, kit, receipt);
  if (json(next.lock) !== json(lock) || json(next.manifest) !== json(manifest)) {
    await writeFile(file('../package-lock.json'), json(next.lock));
    try { await writeFile(file('../package.json'), json(next.manifest)); }
    catch (error) {
      await writeFile(file('../package-lock.json'), json(lock));
      throw error;
    }
  }
  console.log('Worker pin matches the npm receipt for ' + kit.version + '. Run npm ci, npm test and npm run check before deployment.');
}
