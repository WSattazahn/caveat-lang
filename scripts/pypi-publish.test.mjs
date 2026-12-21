// The PyPI publish checks (scripts/pypi-publish.mjs), and the repository held
// to them: python/ carries the npm version, and docs/COMPATIBILITY.md's Python
// API row names the public names, the Python versions and the wheels that the
// python workflow builds and publish-pypi.yml uploads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
  ENVIRONMENT, PYTHON_FILE_IMPORTS, PYTHON_IMPORTS, REQUIRES_PYTHON, SDIST_ARTIFACT, WHEELS, WORKFLOW, checkEnvironment, checkMetadata,
  checkProvenance, checkRelease, checkSdist, checkVersionRule, checkWheel, compareShipped, expandTags, parsePypiInputs,
  pypiVersion, readVersions, repositoryVersions, requireUnpublished, runRustAudit, scanPython, sdistName, selectPythonRun, verifyDistributions,
  verifyPublication, wheelName, withoutVersion, zipEntries, zipRead,
} from './pypi-publish.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const repository = 'WSattazahn/caveat-lang';
const revision = 'a'.repeat(40);
const VERSION = '1.5.1';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => readFile(path.join(root, file), 'utf8');

const texts = (version = VERSION, kit = VERSION) => ({
  pyproject: `[build-system]\nrequires = ["maturin>=1.9,<2"]\n\n[project]\nname = "caveat-lang"\nversion = "${version}"\n`,
  crate: `[package]\nname = "caveat-lang-python"\nversion = "${version}"\nedition = "2021"\n\n[dependencies]\npyo3 = { version = "0.30" }\n`,
  lock: `[[package]]\nname = "caveat-runtime"\nversion = "0.1.0"\n\n[[package]]\nname = "caveat-lang-python"\nversion = "${version}"\n`,
  module: `"""doc"""\n__version__ = "${version}"\n`,
  kit: JSON.stringify({ name: 'caveat-lang', version: kit }),
});

test('the version rule holds every version field in python/ to the npm package\'s', () => {
  assert.equal(checkVersionRule(readVersions(texts())), VERSION);
  assert.throws(() => checkVersionRule(readVersions(texts('0.1.0'))), /python\/pyproject\.toml says 0\.1\.0, but the Python package carries the npm package's version, 1\.5\.1/);
  for (const key of ['crate', 'lock', 'module']) {
    const changed = { ...texts(), [key]: texts('1.5.0')[key] };
    assert.throws(() => checkVersionRule(readVersions(changed)), /says 1\.5\.0, but the Python package carries/, key);
  }
  assert.throws(() => checkVersionRule(readVersions(texts('1.5.1.post1'))), /says 1\.5\.1\.post1/);
  assert.throws(() => checkVersionRule(readVersions(texts('1.6.0-rc.1', '1.6.0-rc.1'))),
    /python\/pyproject\.toml says 1\.6\.0-rc\.1, but the Python package carries the npm package's version, 1\.6\.0-rc\.1 \(kit\/package\.json\), which it spells 1\.6\.0rc1/);
  for (const kit of ['2.0.0-beta.1', '2.0.0rc1', '2.0.0-rc.1.post1', '2.0']) {
    assert.throws(() => checkVersionRule(readVersions(texts(kit, kit))), /is neither a release version nor a release candidate/, kit);
  }
});

test('a release candidate\'s version is spelled X.Y.ZrcN for PyPI and as npm spells it for Cargo', () => {
  const candidate = { ...texts('2.0.0rc1', '2.0.0-rc.1'), crate: texts('2.0.0-rc.1').crate, lock: texts('2.0.0-rc.1').lock };
  assert.equal(checkVersionRule(readVersions(candidate)), '2.0.0-rc.1');
  assert.equal(pypiVersion('2.0.0-rc.1'), '2.0.0rc1');
  assert.equal(pypiVersion('2.0.0-rc.12'), '2.0.0rc12');
  assert.equal(pypiVersion(VERSION), VERSION);
  for (const key of ['pyproject', 'module']) {
    assert.throws(() => checkVersionRule(readVersions({ ...candidate, [key]: texts('2.0.0-rc.1')[key] })), /says 2\.0\.0-rc\.1, .*which it spells 2\.0\.0rc1/, key);
  }
  for (const key of ['crate', 'lock']) {
    assert.throws(() => checkVersionRule(readVersions({ ...candidate, [key]: texts('2.0.0rc1')[key] })), /says 2\.0\.0rc1, but the Python package carries the npm package's version, 2\.0\.0-rc\.1 \(kit\/package\.json\)\.(?:\n|$)/, key);
  }
  assert.equal(wheelName('2.0.0rc1', WHEELS[0]), 'caveat_lang-2.0.0rc1-cp39-abi3-manylinux_2_28_x86_64.whl');
  assert.equal(sdistName('2.0.0rc1'), 'caveat_lang-2.0.0rc1.tar.gz');
  assert.throws(() => readVersions({ ...texts(), lock: '[[package]]\nname = "other"\nversion = "1.5.1"\n' }), /python\/Cargo\.lock names no version/);
});

test('python/ carries the npm package\'s version', async () => {
  checkVersionRule(await repositoryVersions(root));
});

test('a publish runs from its release tag, or from vVERSION-pypi with the release tag\'s code', () => {
  const base = { dryRun: false, revision, version: VERSION };
  assert.deepEqual(parsePypiInputs({ ...base, tag: 'v1.5.1', ref: 'refs/tags/v1.5.1' }),
    { tag: 'v1.5.1', version: VERSION, releaseTag: 'v1.5.1', sameCode: false, dryRun: false, revision });
  assert.deepEqual(parsePypiInputs({ ...base, tag: 'v1.5.1-pypi', ref: 'refs/tags/v1.5.1-pypi' }),
    { tag: 'v1.5.1-pypi', version: VERSION, releaseTag: 'v1.5.1', sameCode: true, dryRun: false, revision });
  assert.equal(parsePypiInputs({ ...base, tag: 'v1.5.1', ref: 'refs/tags/v1.5.1', dryRun: true }).dryRun, true);
  assert.deepEqual(parsePypiInputs({ ...base, tag: null, dryRun: true, ref: 'refs/heads/release/1.5.x' }),
    { tag: null, version: VERSION, releaseTag: 'v1.5.1', sameCode: false, dryRun: true, revision });
  assert.equal(parsePypiInputs({ ...base, tag: '', dryRun: true, ref: 'refs/heads/main' }).tag, null);
  const candidate = { dryRun: false, revision, version: '2.0.0rc1', release: '2.0.0-rc.1' };
  assert.deepEqual(parsePypiInputs({ ...candidate, tag: 'v2.0.0-rc.1', ref: 'refs/tags/v2.0.0-rc.1' }),
    { tag: 'v2.0.0-rc.1', version: '2.0.0rc1', releaseTag: 'v2.0.0-rc.1', sameCode: false, dryRun: false, revision });
  assert.equal(parsePypiInputs({ ...candidate, tag: 'v2.0.0-rc.1-pypi', ref: 'refs/tags/v2.0.0-rc.1-pypi' }).sameCode, true);
  assert.throws(() => parsePypiInputs({ ...candidate, tag: 'v2.0.0rc1', ref: 'refs/tags/v2.0.0rc1' }), /must be v2\.0\.0-rc\.1, or v2\.0\.0-rc\.1-pypi/);
  const refusals = [
    [{ tag: 'v1.5.0', ref: 'refs/tags/v1.5.0' }, /must be v1\.5\.1, or v1\.5\.1-pypi/],
    [{ tag: '1.5.1', ref: 'refs/tags/1.5.1' }, /must be v1\.5\.1/],
    [{ tag: 'v1.5.1-python', ref: 'refs/tags/v1.5.1-python' }, /must be v1\.5\.1/],
    [{ tag: 'v1.5.1', ref: 'refs/heads/main' }, /from the tag v1\.5\.1 itself/],
    [{ tag: 'v1.5.1-pypi', ref: 'refs/tags/v1.5.1' }, /from the tag v1\.5\.1-pypi itself/],
    [{ tag: null, ref: 'refs/heads/main' }, /runs from its release tag/],
    [{ tag: null, dryRun: true, ref: 'refs/heads/feature' }, /from main or a release branch, not refs\/heads\/feature/],
    [{ tag: null, dryRun: true, ref: 'refs/tags/v1.5.1' }, /from main or a release branch/],
    [{ tag: 'v1.5.1', ref: 'refs/tags/v1.5.1', revision: 'abc' }, /complete Git SHA/],
  ];
  for (const [change, expected] of refusals) assert.throws(() => parsePypiInputs({ ...base, ...change }), expected, JSON.stringify(change));
});

test('the shipped code may differ from the release tag\'s only in its version fields', () => {
  const versions = { 'python/pyproject.toml': 'pyproject', 'python/Cargo.toml': 'crate', 'python/Cargo.lock': 'lock', 'python/caveat_lang/__init__.py': 'module' };
  const side = version => new Map([...Object.entries(versions).map(([file, key]) => [file, texts(version)[key]]),
    ['runtime/src/lib.rs', 'fn main() {}\n'], ['python/src/lib.rs', 'pyo3\n']]);
  const tree = files => new Map([...files].map(([file, text]) => [file, { mode: '100644', oid: sha256(text) }]));
  const compare = (base, head) => compareShipped({ base: tree(base), head: tree(head), read: (which, file) => (which === 'base' ? base : head).get(file) });
  assert.deepEqual(compare(side('0.1.0'), side(VERSION)), []);
  assert.equal(withoutVersion('python/Cargo.toml', texts('0.1.0').crate), withoutVersion('python/Cargo.toml', texts(VERSION).crate));
  assert.equal(withoutVersion('runtime/src/lib.rs', 'x'), 'x');
  const changed = side(VERSION);
  changed.set('runtime/src/lib.rs', 'fn main() { panic!() }\n');
  changed.set('python/Cargo.toml', texts(VERSION).crate.replace('edition = "2021"', 'edition = "2024"'));
  changed.set('python/caveat_lang/extra.py', 'import os\n');
  changed.delete('python/src/lib.rs');
  assert.deepEqual(compare(side('0.1.0'), changed), ['python/Cargo.toml differs', 'python/caveat_lang/extra.py is new in this revision',
    'python/src/lib.rs is missing from this revision', 'runtime/src/lib.rs differs']);
  const moved = tree(side(VERSION));
  moved.set('runtime/src/lib.rs', { ...moved.get('runtime/src/lib.rs'), mode: '100755' });
  assert.deepEqual(compareShipped({ base: tree(side(VERSION)), head: moved, read: () => '' }), ['runtime/src/lib.rs changed mode']);
});

function environmentApi({ environment, policies }) {
  return async url => {
    if (url === `/repos/${repository}/environments/${ENVIRONMENT}`) return environment;
    if (url.startsWith(`/repos/${repository}/environments/${ENVIRONMENT}/deployment-branch-policies?`)) return { branch_policies: policies };
    throw new Error(`unexpected ${url}`);
  };
}
const protectedEnvironment = (change = {}) => ({ name: ENVIRONMENT,
  protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'WSattazahn' } }] }, { type: 'branch_policy' }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true }, ...change });

test('the pypi-publish environment must wait for the owner and deploy only v* tags', async () => {
  await checkEnvironment({ api: environmentApi({ environment: protectedEnvironment(), policies: [{ name: 'v*', type: 'tag' }] }), repository });
  const cases = [
    [protectedEnvironment({ protection_rules: [] }), [{ name: 'v*', type: 'tag' }], /required reviewer/],
    [protectedEnvironment({ protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] }] }),
      [{ name: 'v*', type: 'tag' }], /required reviewer/],
    [protectedEnvironment({ deployment_branch_policy: null }), [{ name: 'v*', type: 'tag' }], /selected tags/],
    [protectedEnvironment({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }), [], /selected tags/],
    [protectedEnvironment(), [{ name: 'v*', type: 'branch' }], /tags matching v\* and nothing else/],
    [protectedEnvironment(), [{ name: 'v*', type: 'tag' }, { name: 'main', type: 'branch' }], /nothing else/],
    [protectedEnvironment(), [{ name: '*', type: 'tag' }], /nothing else/],
  ];
  for (const [environment, policies, expected] of cases) {
    await assert.rejects(checkEnvironment({ api: environmentApi({ environment, policies }), repository }), expected);
  }
});

const ARTIFACTS = [...WHEELS.map(wheel => wheel.artifact), SDIST_ARTIFACT];
function github({ runs, artifacts, workflowId = 9 }) {
  return async url => {
    if (url.endsWith('/actions/workflows/python.yml')) return { id: workflowId };
    if (url.includes('/actions/workflows/python.yml/runs?')) {
      assert.match(url, new RegExp(`event=push&head_sha=${revision}`));
      return { workflow_runs: runs };
    }
    if (url.includes('/artifacts')) return { artifacts };
    throw new Error(`unexpected ${url}`);
  };
}
const runFor = (id, change = {}) => ({ id, workflow_id: 9, path: '.github/workflows/python.yml', repository: { full_name: repository },
  head_repository: { full_name: repository }, event: 'push', head_branch: 'main', head_sha: revision, status: 'completed', conclusion: 'success', ...change });
const artifactsFor = (runId, change = {}) => ARTIFACTS.map((name, index) => ({ id: 100 + index, name, expired: false,
  workflow_run: { id: runId, head_sha: revision }, ...(change[name] ?? {}) }));

test('the newest successful python push run for the revision supplies the wheels and the sdist', async () => {
  const api = github({ runs: [runFor(10), runFor(12)], artifacts: [...artifactsFor(12), { name: 'other', id: 5 }] });
  assert.deepEqual(await selectPythonRun({ api, repository, revision }), { python_run_id: 12, artifact_ids: '100,101,102,103,104' });
  const branch = github({ runs: [runFor(12, { head_branch: 'release/1.5.x' })], artifacts: artifactsFor(12) });
  assert.equal((await selectPythonRun({ api: branch, repository, revision })).python_run_id, 12);
});

test('a missing, failed, foreign or expired python run or artifact is refused', async () => {
  const cases = [
    [{ runs: [], artifacts: [] }, /No python run/],
    [{ runs: [runFor(12, { head_branch: 'feature' })], artifacts: artifactsFor(12) }, /No python run from a push to main or a release branch/],
    [{ runs: [runFor(10), runFor(12, { conclusion: 'failure' })], artifacts: artifactsFor(12) }, /\(12\) has not succeeded/],
    [{ runs: [runFor(12, { status: 'in_progress', conclusion: null })], artifacts: artifactsFor(12) }, /has not succeeded/],
    [{ runs: [runFor(12, { head_repository: { full_name: 'fork/caveat-lang' } })], artifacts: artifactsFor(12) }, /belong to this repository/],
    [{ runs: [runFor(12, { workflow_id: 8 })], artifacts: artifactsFor(12) }, /not the python workflow/],
    [{ runs: [runFor(12, { path: '.github/workflows/runtime.yml' })], artifacts: artifactsFor(12) }, /not the python workflow/],
    [{ runs: [runFor(12, { head_sha: 'b'.repeat(40) })], artifacts: artifactsFor(12) }, /at the release revision/],
    [{ runs: [runFor(12)], artifacts: artifactsFor(12).filter(artifact => artifact.name !== 'wheel-Windows') }, /exactly one wheel-Windows artifact/],
    [{ runs: [runFor(12)], artifacts: [...artifactsFor(12), { ...artifactsFor(12)[4], id: 7 }] }, /exactly one sdist artifact/],
    [{ runs: [runFor(12)], artifacts: artifactsFor(12, { 'wheel-macOS': { expired: true } }) }, /wheel-macOS artifact of python run 12 has expired/],
    [{ runs: [runFor(12)], artifacts: artifactsFor(12, { 'wheel-linux-aarch64': { workflow_run: { id: 11, head_sha: revision } } }) },
      /wheel-linux-aarch64 artifact does not belong/],
  ];
  for (const [shape, expected] of cases) await assert.rejects(selectPythonRun({ api: github(shape), repository, revision }), expected);
});

// A small zip writer for the tests; the reader is also checked against real
// wheels in CI's dry run and publish.
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content, method = 8] of entries) {
    const data = Buffer.from(content);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const metadata = ({ name = 'caveat-lang', version = VERSION, requires = REQUIRES_PYTHON, extra = [] } = {}) =>
  ['Metadata-Version: 2.4', `Name: ${name}`, `Version: ${version}`, 'Summary: CAVEAT Language for Python', ...extra,
    `Requires-Python: ${requires}`, 'Description-Content-Type: text/markdown', '', '# caveat-lang', '', 'Name: not a header'].join('\n');

function wheelEntries(wheel, { version = VERSION, meta = metadata(), tags = expandTags(wheel.tag), purelib = 'false', init, extra = [], drop = [] } = {}) {
  const info = `caveat_lang-${version}.dist-info`;
  return [
    ['caveat_lang/__init__.py', init ?? '"""\n    import caveat_lang as caveat\n"""\nfrom __future__ import annotations\nimport json, math\n'
      + 'from collections.abc import Mapping\nfrom ._runtime import NativeSession\n\ndef open(source):\n    return source\n\nopen("x")\n'],
    ['caveat_lang/_display.py', 'from html import escape\nfrom typing import Any\n'],
    ['caveat_lang/_runtime.pyi', 'class NativeSession: ...\n'],
    ['caveat_lang/py.typed', '', 0],
    [wheel.native, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])],
    [`${info}/METADATA`, meta],
    [`${info}/WHEEL`, ['Wheel-Version: 1.0', 'Generator: maturin (1.15.0)', `Root-Is-Purelib: ${purelib}`, ...tags.map(tag => `Tag: ${tag}`), ''].join('\n')],
    [`${info}/licenses/LICENSE`, 'MIT'],
    [`${info}/RECORD`, 'caveat_lang/__init__.py,,\n'],
    ...extra,
  ].filter(([name]) => !drop.includes(name));
}

test('the zip reader returns each entry\'s bytes, stored or deflated, and refuses what wheels never need', () => {
  const bytes = zip([['a.txt', 'stored', 0], ['b/c.txt', 'deflated '.repeat(50)]]);
  const entries = zipEntries(bytes);
  assert.deepEqual([...entries.keys()], ['a.txt', 'b/c.txt']);
  assert.equal(zipRead(bytes, entries.get('a.txt')).toString(), 'stored');
  assert.equal(zipRead(bytes, entries.get('b/c.txt')).toString(), 'deflated '.repeat(50));
  assert.throws(() => zipEntries(Buffer.from('not a zip archive at all, only text')), /no end of central directory/);
  assert.throws(() => zipEntries(zip([['a', 'x'], ['a', 'y']])), /holds a twice/);
  const encrypted = zip([['a', 'x', 0]]);
  encrypted.writeUInt16LE(1, encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8);
  assert.throws(() => zipEntries(encrypted), /a is encrypted/);
  const bzip = zip([['a', 'x', 0]]);
  bzip.writeUInt16LE(12, bzip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
  assert.throws(() => zipEntries(bzip), /compression method 12/);
});

test('each platform\'s wheel holds only the package, one native module and metadata for this version', () => {
  for (const wheel of WHEELS) {
    const file = wheelName(VERSION, wheel);
    assert.deepEqual(checkWheel({ file, bytes: zip(wheelEntries(wheel)), version: VERSION, wheel }),
      { python: ['caveat_lang/__init__.py', 'caveat_lang/_display.py'], native: wheel.native });
  }
  const [linux, , macos, windows] = WHEELS;
  const check = (wheel, options) => () => checkWheel({ file: 'w.whl', bytes: zip(wheelEntries(wheel, options)), version: VERSION, wheel });
  const cases = [
    [linux, { extra: [['evil.pth', 'import os']] }, /holds evil\.pth, outside the package/],
    [linux, { extra: [['caveat_lang/../x.py', '']] }, /unsafe path/],
    [linux, { extra: [['/etc/x', '']] }, /unsafe path/],
    [linux, { extra: [['caveat_lang/_other.abi3.so', '']] }, /exactly one native module/],
    [windows, { drop: [windows.native], extra: [[linux.native, '']] }, /exactly one native module, caveat_lang\/_runtime\.pyd/],
    [linux, { meta: metadata({ version: '1.5.0' }) }, /is version 1\.5\.0, not 1\.5\.1/],
    [linux, { meta: metadata({ name: 'caveat-language' }) }, /names caveat-language, not caveat-lang/],
    [linux, { meta: metadata({ requires: '>=3.8' }) }, /requires Python >=3\.8/],
    [linux, { meta: metadata({ extra: ['Requires-Dist: requests'] }) }, /declares dependencies/],
    [linux, { purelib: 'true' }, /pure-Python wheel/],
    [macos, { tags: ['cp39-abi3-macosx_11_0_arm64'] }, /WHEEL tags differ from its name/],
    [linux, { drop: ['caveat_lang-1.5.1.dist-info/RECORD'] }, /no caveat_lang-1\.5\.1\.dist-info\/RECORD/],
    [linux, { init: 'import os\n' }, /__init__\.py imports os/],
    [linux, { extra: [['caveat_lang/net.py', 'from urllib.request import urlopen\n']] }, /net\.py imports urllib\.request/],
    [linux, { init: 'x = eval("1")\n' }, /calls eval\(\)/],
  ];
  for (const [wheel, options, expected] of cases) assert.throws(check(wheel, options), expected, JSON.stringify(options).slice(0, 80));
});

test('the Python files may import only the declared standard modules and call no built-in that reaches outside', async () => {
  const own = new Map();
  const packageFiles = (await readdir(path.join(root, 'python', 'caveat_lang'))).filter(name => name.endsWith('.py')).sort();
  assert.ok(packageFiles.includes('__init__.py'));
  for (const name of packageFiles) own.set(`caveat_lang/${name}`, await read(`python/caveat_lang/${name}`));
  assert.deepEqual(scanPython(own), { passed: true, failures: [] });
  const scan = text => scanPython(new Map([['m.py', text]])).failures;
  assert.deepEqual(scan(PYTHON_IMPORTS.map(module => `import ${module}`).join('\n')), []);
  assert.deepEqual(scan('from . import _display\nfrom ._runtime import Trap\nimport caveat_lang.x as y\n'), []);
  assert.deepEqual(scan('import os, sys\nimport subprocess as sp  # run\n    from pathlib import Path\nimport socket\n'),
    ['m.py imports pathlib', 'm.py imports os', 'm.py imports sys', 'm.py imports subprocess', 'm.py imports socket']);
  assert.deepEqual(scan('data = open("f").read()\n'), ['m.py calls open()']);
  assert.deepEqual(scan('def open(source):\n    pass\nopen("program")\nx.open(1)\n'), []);
  assert.deepEqual(scan('exec("x")\ncompile("1", "f", "eval")\n__import__("os")\nbreakpoint()\ninput()\n'),
    ['m.py calls exec()', 'm.py calls compile()', 'm.py calls __import__()', 'm.py calls breakpoint()', 'm.py calls input()']);
  assert.deepEqual(scan('getattr(__builtins__, "open")\nimport importlib\n'), ['m.py imports importlib', 'm.py uses __builtins__', 'm.py uses importlib']);
  // Per-file capabilities apply only to the declared file (e.g. caveat_lang/_store.py), never to other modules.
  for (const [file, modules] of Object.entries(PYTHON_FILE_IMPORTS)) {
    const source = own.get(file);
    assert.ok(source, `${file} is declared in PYTHON_FILE_IMPORTS and must exist`);
    for (const module of modules) {
      assert.match(source, new RegExp(`^\\s*(?:import|from)\\s+${module.replace(/\./g, '\\.')}\\b`, 'm'), `${file} still uses ${module}`);
      const other = scanPython(new Map([['caveat_lang/_other.py', `import ${module}\n`]]));
      assert.equal(other.passed, false, `caveat_lang/_other.py must not import ${module}`);
      assert.ok(other.failures.includes(`caveat_lang/_other.py imports ${module}`), `missing import refusal for ${module}`);
    }
  }
});

test('the source distribution holds only its own directory and metadata for this version', () => {
  const top = `caveat_lang-${VERSION}/`;
  const entries = [top, `${top}PKG-INFO`, `${top}pyproject.toml`, `${top}runtime/src/lib.rs`];
  checkSdist({ file: 's', entries, pkgInfo: metadata(), version: VERSION });
  assert.throws(() => checkSdist({ file: 's', entries: [...entries, 'other/x'], pkgInfo: metadata(), version: VERSION }), /holds other\/x, outside/);
  assert.throws(() => checkSdist({ file: 's', entries: [...entries, `${top}../x`], pkgInfo: metadata(), version: VERSION }), /outside/);
  assert.throws(() => checkSdist({ file: 's', entries: entries.slice(2), pkgInfo: metadata(), version: VERSION }), /no caveat_lang-1\.5\.1\/PKG-INFO/);
  assert.throws(() => checkSdist({ file: 's', entries, pkgInfo: metadata({ version: '1.5.0' }), version: VERSION }), /is version 1\.5\.0/);
  assert.throws(() => checkMetadata('Name: caveat-lang\nName: caveat-lang\n', VERSION, 'x'), /exactly one name/);
});

test('the downloaded artifacts must be exactly one wheel per platform and the source distribution', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pypi-candidate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const wheel of WHEELS) await writeFile(path.join(directory, wheelName(VERSION, wheel)), zip(wheelEntries(wheel)));
  const source = await mkdtemp(path.join(tmpdir(), 'pypi-sdist-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  await mkdir(path.join(source, `caveat_lang-${VERSION}`));
  await writeFile(path.join(source, `caveat_lang-${VERSION}`, 'PKG-INFO'), metadata());
  const made = spawnSync('tar', ['-czf', path.join(directory, sdistName(VERSION)), '-C', source, `caveat_lang-${VERSION}`]);
  assert.equal(made.status, 0, String(made.stderr));
  const files = await verifyDistributions({ directory, version: VERSION });
  assert.deepEqual(files.map(entry => entry.file), [...WHEELS.map(wheel => wheelName(VERSION, wheel)), sdistName(VERSION)]);
  for (const entry of files) assert.equal(entry.sha256, sha256(await readFile(path.join(directory, entry.file))));
  await writeFile(path.join(directory, 'SHA256SUMS'), 'x');
  await assert.rejects(verifyDistributions({ directory, version: VERSION }), /must be exactly/);
  await rm(path.join(directory, 'SHA256SUMS'));
  await rm(path.join(directory, wheelName(VERSION, WHEELS[3])));
  await assert.rejects(verifyDistributions({ directory, version: VERSION }), /must be exactly/);
});

const reply = (status, body) => ({ status, ok: status === 200, json: async () => body, arrayBuffer: async () => Buffer.from(body ?? '') });

test('a version already on PyPI is refused before approval', async () => {
  await requireUnpublished({ version: VERSION, fetch: async url => (assert.equal(url, 'https://pypi.org/pypi/caveat-lang/1.5.1/json'), reply(404)) });
  await assert.rejects(requireUnpublished({ version: VERSION, fetch: async () => reply(200) }), /already on PyPI \(HTTP 200\)/);
});

test('cargo-audit finds the lockfile from a relative directory, and a run with no report says why', () => {
  // Like cargo-audit, read --file against the working directory the audit runs in.
  const inputs = path.join('candidate', 'python-security', 'inputs');
  const lockfile = path.resolve(inputs, 'Cargo.lock');
  const cargoAudit = (executable, args, { cwd }) => path.resolve(cwd, args[args.indexOf('--file') + 1]) === lockfile
    ? { status: 0, stdout: '{"database":{"advisory-count":1}}', stderr: '' }
    : { status: 2, stdout: '', stderr: `error: not found: Couldn't load ${args[args.indexOf('--file') + 1]}\n` };
  const audit = runRustAudit({ auditBin: 'cargo-audit', inputs, db: '/advisory-db', spawn: cargoAudit });
  assert.deepEqual([audit.status, audit.response], [0, { database: { 'advisory-count': 1 } }]);
  for (const [output, reason] of [
    [{ status: 1, stdout: '', stderr: 'error: error loading advisory database: parse error\n' }, /\(exit 1\): error: error loading advisory database: parse error$/],
    [{ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }, /\(exit SIGKILL\): $/],
  ]) assert.throws(() => runRustAudit({ auditBin: 'cargo-audit', inputs, db: '/advisory-db', spawn: () => output }), reason);
});

const published = [{ file: wheelName(VERSION, WHEELS[0]), bytes: Buffer.from('wheel bytes') }, { file: sdistName(VERSION), bytes: Buffer.from('sdist bytes') }]
  .map(entry => ({ ...entry, sha256: sha256(entry.bytes), size: entry.bytes.length }));
const releaseJson = (change = () => {}) => {
  const release = { info: { name: 'caveat-lang', version: VERSION }, urls: published.map(entry => ({ filename: entry.file,
    packagetype: entry.file.endsWith('.whl') ? 'bdist_wheel' : 'sdist', digests: { sha256: entry.sha256 }, size: entry.size, yanked: false,
    url: `https://files.pythonhosted.org/packages/ab/${entry.file}`, upload_time_iso_8601: '2026-11-30T00:00:00.000000Z' })) };
  change(release);
  return release;
};
const statement = (name, digest) => Buffer.from(JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', subject: [{ name, digest: { sha256: digest } }],
  predicateType: 'https://docs.pypi.org/attestations/publish/v1' })).toString('base64');
const provenanceFor = (entry, publisher = {}) => ({ version: 1, attestation_bundles: [{ publisher: { kind: 'GitHub', repository,
  workflow: WORKFLOW, environment: ENVIRONMENT, claims: null, ...publisher }, attestations: [{ version: 1, envelope: { statement: statement(entry.file, entry.sha256), signature: 'c2ln' } }] }] });

function pypi({ release = releaseJson(), provenance = provenanceFor, served = entry => entry.bytes, missingTries = 0 } = {}) {
  let tries = 0;
  return async url => {
    if (url === `https://pypi.org/pypi/caveat-lang/${VERSION}/json`) return tries++ < missingTries ? reply(404) : reply(200, release);
    const file = published.find(entry => url.endsWith(`/${entry.file}`) || url.endsWith(`/${entry.file}/provenance`));
    assert.ok(file, `unexpected ${url}`);
    if (url.endsWith('/provenance')) return reply(200, provenance(file));
    return reply(200, served(file));
  };
}
const files = published.map(({ file, sha256: digest, size }) => ({ file, sha256: digest, size }));

test('after the upload PyPI must serve the approved bytes, each attested by this workflow and environment', async () => {
  const record = await verifyPublication({ fetch: pypi({ missingTries: 2 }), version: VERSION, files, repository, delayMs: 0 });
  assert.deepEqual(record.map(entry => [entry.file, entry.attestations]), files.map(entry => [entry.file, 1]));
  const cases = [
    [{ release: releaseJson(release => { release.urls[0].digests.sha256 = '0'.repeat(64); }) }, /another SHA256/],
    [{ release: releaseJson(release => { release.urls.pop(); }) }, /with its 2 files after 3 tries/],
    [{ release: releaseJson(release => { release.urls.push({ ...release.urls[0], filename: 'caveat_lang-1.5.1-extra.whl' }); }) }, /other files/],
    [{ release: releaseJson(release => { release.urls[1].yanked = true; }) }, /is yanked/],
    [{ release: releaseJson(release => { release.urls[1].url = 'https://example.com/x.tar.gz'; }) }, /from elsewhere/],
    [{ release: releaseJson(release => { release.info.version = '1.5.0'; }) }, /lists version 1\.5\.0/],
    [{ served: () => 'other bytes' }, /serves other bytes/],
    [{ provenance: entry => provenanceFor(entry, { workflow: 'release.yml' }) }, /names another publisher/],
    [{ provenance: entry => provenanceFor(entry, { environment: '' }) }, /names another publisher/],
    [{ provenance: entry => provenanceFor(entry, { repository: 'fork/caveat-lang' }) }, /names another publisher/],
    [{ provenance: entry => ({ ...provenanceFor(entry), attestation_bundles: [] }) }, /has no attestation/],
    [{ provenance: entry => provenanceFor({ ...entry, file: 'other.whl' }) }, /subject is another file/],
  ];
  for (const [shape, expected] of cases) {
    await assert.rejects(verifyPublication({ fetch: pypi(shape), version: VERSION, files, repository, attempts: 3, delayMs: 0 }), expected);
  }
  assert.throws(() => checkRelease({ info: { name: 'caveat_lang', version: VERSION }, urls: [] }, VERSION, files), /other files/);
  assert.equal(checkProvenance(provenanceFor(published[0]), published[0], repository), 1);
});

test('compressed wheel tags expand to one tag per platform', () => {
  assert.deepEqual(expandTags(WHEELS[2].tag),
    ['cp39-abi3-macosx_10_12_universal2', 'cp39-abi3-macosx_10_12_x86_64', 'cp39-abi3-macosx_11_0_arm64']);
  assert.deepEqual(expandTags('cp39-abi3-win_amd64'), ['cp39-abi3-win_amd64']);
});

test('the wheels this script expects are the ones the python workflow builds, and the one held to the kit\'s bytes is Linux x86_64', async () => {
  const workflow = await read('.github/workflows/python.yml');
  for (const line of ["MATURIN_VERSION: '1.15.0'", 'arch: x86_64', 'arch: aarch64', 'container: quay.io/pypa/manylinux_2_28_${{ matrix.arch }}',
    '--compatibility manylinux_2_28', 'name: wheel-linux-${{ matrix.arch }}', 'target: universal2-apple-darwin', 'target: x86_64-pc-windows-msvc',
    'name: wheel-${{ runner.os }}', 'name: sdist', "- 'release/[0-9]+.[0-9]+.x'"]) {
    assert.ok(workflow.includes(line), `python.yml no longer has ${line}`);
  }
  const sameBytes = workflow.slice(workflow.indexOf('  same-bytes:'));
  assert.match(sameBytes, /name: wheel-linux-x86_64\n/);
  assert.equal(WHEELS[0].artifact, 'wheel-linux-x86_64');
  assert.match(await read('python/pyproject.toml'), new RegExp(`^requires-python = "${REQUIRES_PYTHON}"$`, 'm'));
});

test('publish-pypi.yml publishes with this script\'s workflow name and environment, with the token only in the publish job', async () => {
  const workflow = await read(`.github/workflows/${WORKFLOW}`);
  const jobs = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n') + 6).split(/\n(?=  [a-z-]+:\n)/).filter(text => text.trim())
    .map(text => [text.trim().split(':')[0], text]));
  assert.deepEqual(Object.keys(jobs), ['candidate', 'publish', 'verify-publication']);
  assert.match(jobs.publish, new RegExp(`\\n      name: ${ENVIRONMENT}\\n`));
  assert.match(jobs.publish, /\n      id-token: write\n/);
  assert.match(jobs.publish, /uses: pypa\/gh-action-pypi-publish@release\/v1\n/);
  assert.match(jobs.publish, /if: \$\{\{ !inputs\.dry_run \}\}/);
  for (const name of ['candidate', 'verify-publication']) assert.doesNotMatch(jobs[name], /id-token|environment:/, name);
  for (const step of ['inputs', 'same-code', 'environment', 'select candidate', 'verify candidate', 'audit candidate']) {
    assert.ok(jobs.candidate.includes(`node scripts/pypi-publish.mjs ${step}`), step);
  }
  assert.ok(jobs['verify-publication'].includes('node scripts/pypi-publish.mjs published candidate'));
});

test('the compatibility commitment\'s Python API row is the package\'s __all__, its Python versions and its wheels', async () => {
  const commitment = await read('docs/COMPATIBILITY.md');
  const row = commitment.split('\n').find(line => line.startsWith('| Python API |'));
  assert.ok(row, 'COMPATIBILITY.md has no Python API row');
  const [, promised, defined] = row.split(' | ');
  const names = [...promised.matchAll(/`([^`]+)`/g)].map(match => match[1]).filter(name => name !== 'caveat_lang' && name !== '__all__');
  const source = await read('python/caveat_lang/__init__.py');
  const all = [.../__all__ = \[([^\]]*)\]/.exec(source)[1].matchAll(/"([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual([...names].sort(), [...all].sort());
  assert.match(promised, /CPython 3\.9 and later/);
  for (const wheel of WHEELS) assert.ok(promised.includes(wheel.platform), `the row does not name the ${wheel.platform} wheel`);
  assert.match(promised, /Linux x86_64 wheel is held to the npm kit's bytes/);
  assert.match(defined, /python\/README\.md/);
  const checked = commitment.split('\n').find(line => line.startsWith('| Python API |') && line !== row);
  assert.ok(checked, 'the Python API promise names no check');
  assert.match(checked, /"Python package version rule, compatibility row and PyPI publish checks"/);
});
