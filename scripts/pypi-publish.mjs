// Checks for .github/workflows/publish-pypi.yml, which publishes to PyPI only
// the wheels and source distribution that a successful python run pushed to
// main, or to a release/MAJOR.MINOR.x branch for a patch release, built and
// tested for a revision the release gate allows. As in release-publish.mjs,
// selection, verification and refusal stay here so they are testable without
// GitHub or PyPI; the workflow supplies transport and the upload.
//
//   node scripts/pypi-publish.mjs inputs          the dispatch, the tag and the version rule
//   node scripts/pypi-publish.mjs same-code       the shipped code is the release tag's
//   node scripts/pypi-publish.mjs environment     pypi-publish waits for the owner, on v* tags only
//   node scripts/pypi-publish.mjs select DIR      the release gate's Runtime run, then the python run
//   node scripts/pypi-publish.mjs verify DIR      names, metadata, contents, capabilities; PyPI lacks it
//   node scripts/pypi-publish.mjs audit DIR --audit-bin FILE --advisory-db DIRECTORY
//                                                 RustSec on python/Cargo.lock at the revision
//   node scripts/pypi-publish.mjs published DIR   PyPI serves the same bytes, attested by this workflow
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { evaluateRustAudit } from './audit-kit-security.mjs';
import { selectRuntimeCandidate } from './release-publish.mjs';
import { loadKit, recordFiles } from './release-gate/gate.mjs';

export const PROJECT = 'caveat-lang';
export const DISTRIBUTION = 'caveat_lang';
export const PYPI = 'https://pypi.org';
export const WORKFLOW = 'publish-pypi.yml';
export const ENVIRONMENT = 'pypi-publish';
export const OWNER = 'WSattazahn';
export const REQUIRES_PYTHON = '>=3.9';
const PYTHON_WORKFLOW = '.github/workflows/python.yml';
const RUSTSEC = 'https://github.com/RustSec/advisory-db.git';
const AUDIT_VERSION = '0.22.2';
const SHA = /^[0-9a-f]{40}$/;
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A release is cut from main, or a patch release from its line's maintenance
// branch, release/MAJOR.MINOR.x, as for npm.
const RELEASE_BRANCH = /^(?:main|release\/\d+\.\d+\.x)$/;

// The python workflow's wheel artifacts, one per platform, and each wheel's
// exact tags (maturin 1.15.0, as python.yml pins). docs/COMPATIBILITY.md's
// Python API row names these platforms; the tests hold the three together.
export const WHEELS = [
  { artifact: 'wheel-linux-x86_64', platform: 'Linux x86_64', tag: 'cp39-abi3-manylinux_2_28_x86_64', native: 'caveat_lang/_runtime.abi3.so' },
  { artifact: 'wheel-linux-aarch64', platform: 'Linux aarch64', tag: 'cp39-abi3-manylinux_2_28_aarch64', native: 'caveat_lang/_runtime.abi3.so' },
  { artifact: 'wheel-macOS', platform: 'macOS',
    tag: 'cp39-abi3-macosx_10_12_x86_64.macosx_11_0_arm64.macosx_10_12_universal2', native: 'caveat_lang/_runtime.abi3.so' },
  { artifact: 'wheel-Windows', platform: 'Windows x86_64', tag: 'cp39-abi3-win_amd64', native: 'caveat_lang/_runtime.pyd' },
];
export const SDIST_ARTIFACT = 'sdist';
export const wheelName = (version, wheel) => `${DISTRIBUTION}-${version}-${wheel.tag}.whl`;
export const sdistName = version => `${DISTRIBUTION}-${version}.tar.gz`;
export const normalizeName = name => String(name).toLowerCase().replace(/[-_.]+/g, '-');

// --- The version rule -------------------------------------------------------
// The Python package carries the npm package's version, because both carry the
// same runtime and are held to the same bytes (docs/design/general-layer.md,
// "What step 1 adds"). Every version field in python/ equals kit/package.json,
// spelled as PyPI and Cargo each spell it: a release candidate X.Y.Z-rc.N is
// X.Y.ZrcN in pyproject.toml and __init__.py (PEP 440), and X.Y.Z-rc.N in
// Cargo.toml and Cargo.lock (SemVer), as in kit/package.json.
export const VERSION_FILES = {
  pyproject: 'python/pyproject.toml',
  crate: 'python/Cargo.toml',
  lock: 'python/Cargo.lock',
  module: 'python/caveat_lang/__init__.py',
};
const VERSION_PATTERNS = {
  pyproject: /^\[project\]\n(?:(?!\[)[^\n]*\n)*?version = "([^"\n]*)"$/m,
  crate: /^\[package\]\n(?:(?!\[)[^\n]*\n)*?version = "([^"\n]*)"$/m,
  lock: /^\[\[package\]\]\nname = "caveat-lang-python"\nversion = "([^"\n]*)"$/m,
  module: /^__version__ = "([^"\n]*)"$/m,
};
const versionFile = file => Object.keys(VERSION_FILES).find(key => VERSION_FILES[key] === file);

// texts: each VERSION_FILES key's text, and kit: kit/package.json's.
export function readVersions(texts) {
  const versions = {};
  for (const [key, pattern] of Object.entries(VERSION_PATTERNS)) {
    const match = pattern.exec(texts[key] ?? '');
    assert.ok(match, `${VERSION_FILES[key]} names no version where the version rule reads it.`);
    versions[key] = match[1];
  }
  versions.kit = JSON.parse(texts.kit).version;
  return versions;
}

const RELEASE_VERSION = /^(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/;
const PEP_440_FILES = new Set(['pyproject', 'module']);

// The version PyPI lists for an npm version: X.Y.Z as it is, X.Y.Z-rc.N as
// X.Y.ZrcN.
export function pypiVersion(version) {
  const match = RELEASE_VERSION.exec(version ?? '');
  assert.ok(match, `kit/package.json's version ${version} is neither a release version nor a release candidate (X.Y.Z-rc.N); the Python package's version rule has no spelling for it.`);
  return match[2] === undefined ? match[1] : `${match[1]}rc${match[2]}`;
}

// A post-release (1.5.1.post1) would change no code and be built from a branch
// off the release's tag; the release gate accepts no such branch yet, so the
// rule accepts no suffix but a release candidate's. Returns the npm version.
export function checkVersionRule(versions) {
  const { kit, ...python } = versions;
  const pypi = pypiVersion(kit);
  for (const [key, value] of Object.entries(python)) {
    const spelled = PEP_440_FILES.has(key) ? pypi : kit;
    assert.equal(value, spelled, `${VERSION_FILES[key]} says ${value}, but the Python package carries the npm package's version, ${kit} (kit/package.json)${spelled === kit ? '' : `, which it spells ${spelled}`}.`);
  }
  return kit;
}

export async function repositoryVersions(root = ROOT) {
  const texts = { kit: await readFile(path.join(root, 'kit/package.json'), 'utf8') };
  for (const [key, file] of Object.entries(VERSION_FILES)) texts[key] = await readFile(path.join(root, file), 'utf8');
  return readVersions(texts);
}

// --- Dispatch inputs --------------------------------------------------------
// The workflow runs from the release tag, so GITHUB_SHA is the revision PyPI's
// attestations name. vVERSION-pypi publishes a version npm already published
// from vVERSION, whose shipped code it must have. A dry run, which uploads
// nothing, may also run from the head of main or a release branch. version is
// the version PyPI lists; release, the npm version the release tag names, is
// spelled otherwise for a release candidate (pypiVersion).
export function parsePypiInputs({ tag, dryRun, ref, revision, version, release = version }) {
  assert.match(revision ?? '', SHA, 'The workflow revision must be a complete Git SHA.');
  const releaseTag = `v${release}`;
  if (!tag) {
    assert.ok(dryRun, `A publish runs from its release tag, such as ${releaseTag}; name it.`);
    const branch = /^refs\/heads\/(.+)$/.exec(ref ?? '')?.[1];
    assert.ok(branch && RELEASE_BRANCH.test(branch), `A dry run without a tag runs from main or a release branch, not ${ref}.`);
    return { tag: null, version, releaseTag, sameCode: false, dryRun: true, revision };
  }
  assert.ok(tag === releaseTag || tag === `${releaseTag}-pypi`,
    `The tag must be ${releaseTag}, or ${releaseTag}-pypi for a version npm already published from ${releaseTag}, not ${JSON.stringify(tag)}.`);
  assert.equal(ref, `refs/tags/${tag}`, `Run this workflow from the tag ${tag} itself (Use workflow from: ${tag}), not ${ref}.`);
  return { tag, version, releaseTag, sameCode: tag !== releaseTag, dryRun: Boolean(dryRun), revision };
}

// --- Same code as the release tag -------------------------------------------
// What the wheels and the source distribution are built from. Only the version
// fields may differ; a README, tests or workflows may.
export const SHIPPED = ['python/Cargo.lock', 'python/Cargo.toml', 'python/LICENSE', 'python/THIRD_PARTY_NOTICES.md',
  'python/caveat_lang', 'python/pyproject.toml', 'python/src', 'runtime', 'rust-toolchain.toml'];

export function withoutVersion(file, text) {
  const key = versionFile(file);
  if (!key) return text;
  const match = VERSION_PATTERNS[key].exec(text);
  assert.ok(match, `${file} names no version where the version rule reads it.`);
  return text.slice(0, match.index) + match[0].replace(/"[^"\n]*"$/, '"VERSION"') + text.slice(match.index + match[0].length);
}

// base, head: Map of path to { mode, oid }, as git ls-tree lists them;
// read(side, file) returns a version file's text at 'base' or 'head'.
export function compareShipped({ base, head, read }) {
  const differences = [];
  for (const file of [...new Set([...base.keys(), ...head.keys()])].sort()) {
    const was = base.get(file);
    const now = head.get(file);
    if (!was || !now) differences.push(`${file} is ${was ? 'missing from' : 'new in'} this revision`);
    else if (was.mode !== now.mode) differences.push(`${file} changed mode`);
    else if (was.oid !== now.oid && !(versionFile(file) && withoutVersion(file, read('base', file)) === withoutVersion(file, read('head', file)))) {
      differences.push(`${file} differs`);
    }
  }
  return differences;
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
  assert.equal(result.status, 0, `git ${args[0]} failed: ${result.stderr ?? result.error?.message}`);
  return result.stdout;
}

function shippedTree(revision) {
  const entries = new Map();
  for (const line of git(['ls-tree', '-r', '-z', '--full-tree', revision, '--', ...SHIPPED]).split('\0').filter(Boolean)) {
    const [meta, file] = line.split('\t');
    const [mode, , oid] = meta.split(' ');
    entries.set(file, { mode, oid });
  }
  return entries;
}

// --- The pypi-publish environment ------------------------------------------
// GitHub creates a missing environment without protection when a job names it,
// so the publish job would run unreviewed. Refuse before that can happen.
export async function checkEnvironment({ api, repository }) {
  const environment = await api(`/repos/${repository}/environments/${ENVIRONMENT}`);
  const reviewers = (environment.protection_rules ?? []).find(rule => rule.type === 'required_reviewers');
  assert.ok(reviewers?.reviewers?.some(entry => entry.type === 'User' && same(entry.reviewer?.login, OWNER)),
    `The ${ENVIRONMENT} environment must name ${OWNER} as a required reviewer.`);
  const policy = environment.deployment_branch_policy;
  assert.ok(policy?.protected_branches === false && policy?.custom_branch_policies === true,
    `The ${ENVIRONMENT} environment must limit deployments to selected tags.`);
  const policies = await pages(api, `/repos/${repository}/environments/${ENVIRONMENT}/deployment-branch-policies`, 'branch_policies');
  assert.deepEqual(policies.map(entry => `${entry.type ?? 'branch'} ${entry.name}`), ['tag v*'],
    `The ${ENVIRONMENT} environment must allow deployments from tags matching v* and nothing else.`);
}

// --- The tested python run --------------------------------------------------
async function pages(api, url, key) {
  const values = [];
  for (let page = 1; ; page++) {
    const response = await api(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    assert.ok(Array.isArray(response[key]), `GitHub did not return ${key}.`);
    values.push(...response[key]);
    if (response[key].length < 100) return values;
  }
}

// The newest python run pushed to main or a release branch for the revision
// must have succeeded, as the Runtime run must, so an older success cannot
// hide a newer failure; its wheel and sdist artifacts are what is published.
export async function selectPythonRun({ api, repository, revision }) {
  assert.match(revision, SHA, 'Invalid release revision.');
  const workflow = await api(`/repos/${repository}/actions/workflows/python.yml`);
  const runs = (await pages(api, `/repos/${repository}/actions/workflows/python.yml/runs?event=push&head_sha=${revision}`, 'workflow_runs'))
    .filter(run => RELEASE_BRANCH.test(run.head_branch ?? ''))
    .sort((a, b) => b.id - a.id);
  assert.ok(runs.length > 0, `No python run from a push to main or a release branch built ${revision}.`);
  const [run] = runs;
  assert.ok(run.workflow_id === workflow.id && run.path?.split('@')[0] === PYTHON_WORKFLOW, 'The selected run is not the python workflow.');
  assert.ok(same(run.repository?.full_name, repository) && same(run.head_repository?.full_name, repository), 'The python run must belong to this repository.');
  assert.ok(run.event === 'push' && RELEASE_BRANCH.test(run.head_branch ?? '') && run.head_sha === revision,
    'The python run must be a push to main or a release branch at the release revision.');
  assert.ok(run.status === 'completed' && run.conclusion === 'success', `The newest python run for ${revision} (${run.id}) has not succeeded.`);
  const artifacts = await pages(api, `/repos/${repository}/actions/runs/${run.id}/artifacts`, 'artifacts');
  const ids = [];
  for (const name of [...WHEELS.map(wheel => wheel.artifact), SDIST_ARTIFACT]) {
    const found = artifacts.filter(artifact => artifact.name === name);
    assert.equal(found.length, 1, `Python run ${run.id} must have exactly one ${name} artifact.`);
    const [artifact] = found;
    assert.equal(artifact.expired, false, `The ${name} artifact of python run ${run.id} has expired; it cannot be published.`);
    assert.ok(artifact.workflow_run?.id === run.id && artifact.workflow_run?.head_sha === revision,
      `The ${name} artifact does not belong to the selected run and revision.`);
    ids.push(artifact.id);
  }
  return { python_run_id: run.id, artifact_ids: ids.join(',') };
}

// --- Reading the distributions ----------------------------------------------
// A wheel is a zip archive. This reads its central directory, as pip's
// zipfile does, and refuses what a wheel never needs: ZIP64, encryption,
// duplicate names and compression other than stored or deflated.
export function zipEntries(bytes) {
  const floor = Math.max(0, bytes.length - 65557);
  let end = -1;
  for (let at = bytes.length - 22; at >= floor; at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  assert.ok(end >= 0, 'not a zip archive: no end of central directory');
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const offset = bytes.readUInt32LE(end + 16);
  assert.ok(count !== 0xffff && size !== 0xffffffff && offset !== 0xffffffff, 'ZIP64 archives are not expected');
  assert.ok(offset + size <= end, 'the central directory lies outside the archive');
  const entries = new Map();
  let at = offset;
  for (let index = 0; index < count; index++) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'a central directory entry is damaged');
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const uncompressed = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    assert.ok(!entries.has(name), `the archive holds ${name} twice`);
    assert.equal(flags & 1, 0, `${name} is encrypted`);
    assert.ok(method === 0 || method === 8, `${name} uses compression method ${method}`);
    entries.set(name, { method, compressed, uncompressed, local });
  }
  return entries;
}

export function zipRead(bytes, entry) {
  assert.equal(bytes.readUInt32LE(entry.local), 0x04034b50, 'a local file header is damaged');
  const start = entry.local + 30 + bytes.readUInt16LE(entry.local + 26) + bytes.readUInt16LE(entry.local + 28);
  const data = bytes.subarray(start, start + entry.compressed);
  const out = entry.method === 0 ? Buffer.from(data) : inflateRawSync(data);
  assert.equal(out.length, entry.uncompressed, 'an entry is not the size the archive records');
  return out;
}

// Core metadata (METADATA, PKG-INFO, WHEEL): the header fields before the body.
export function parseMetadata(text) {
  const fields = new Map();
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n\n')[0].split('\n')) {
    const match = /^([A-Za-z0-9-]+): ?(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    fields.set(key, [...(fields.get(key) ?? []), match[2]]);
  }
  return fields;
}

export function checkMetadata(text, version, what) {
  const fields = parseMetadata(text);
  const one = key => {
    const values = fields.get(key) ?? [];
    assert.equal(values.length, 1, `${what} must name exactly one ${key}.`);
    return values[0];
  };
  assert.equal(normalizeName(one('name')), PROJECT, `${what} names ${one('name')}, not ${PROJECT}.`);
  assert.equal(one('version'), version, `${what} is version ${one('version')}, not ${version}.`);
  assert.equal(one('requires-python'), REQUIRES_PYTHON, `${what} requires Python ${one('requires-python')}, not ${REQUIRES_PYTHON}.`);
  assert.equal((fields.get('requires-dist') ?? []).length, 0, `${what} declares dependencies; the package has none.`);
}

// cp39-abi3-macosx_10_12_x86_64.macosx_11_0_arm64 is a compressed tag set: one
// tag per combination of its dot-separated parts.
export function expandTags(compressed) {
  const [python, abi, platform] = compressed.split('-');
  const tags = [];
  for (const p of python.split('.')) for (const a of abi.split('.')) for (const q of platform.split('.')) tags.push(`${p}-${a}-${q}`);
  return tags.sort();
}

// --- Declared capabilities of the Python files ------------------------------
// Most Python files in the wheel declare no filesystem, subprocess, environment
// or network capability: they import only PYTHON_IMPORTS, the package's own
// modules, and the package itself (in a docstring's example), and call no
// built-in that reaches outside. Modules that legitimately need filesystem or
// loopback-socket access are declared per file in PYTHON_FILE_IMPORTS so no
// other file in the wheel gains those imports (docs/PACKAGE_SECURITY.md, "The
// Python package"). The match is textual, so docstrings and comments count.
export const PYTHON_IMPORTS = ['__future__', 'collections.abc', 'dataclasses', 'hashlib', 'html', 'json', 'math', 'operator', 're', 'threading', 'typing'];
export const PYTHON_FILE_IMPORTS = {
  // file_store persists checkpoint.json, archive.jsonl, events.jsonl and
  // runner.json in the caller's store directory, and holds the cross-process
  // 127.0.0.1 store.lock compatible with kit/lib/starter-node.mjs.
  'caveat_lang/_store.py': ['errno', 'os', 'pathlib', 'secrets', 'socket', 'sys'],
  // _http.py serves `python -m caveat_lang run --http PORT` on loopback
  // 127.0.0.1 only, with constant-time 256-bit bearer token auth.
  'caveat_lang/_http.py': ['hmac', 'http.server', 'secrets', 'signal'],
  // _cli.py implements `python -m caveat_lang run` and is the only module in
  // caveat_lang permitted to load caller-supplied --tasks Python modules.
  'caveat_lang/_cli.py': ['importlib', 'importlib.util', 'pathlib', 'signal', 'sys'],
  // _box.py implements Step 3 capability-boxed WebAssembly tasks in an
  // isolated child process (python -m caveat_lang._box) with parent-enforced
  // realpath directory confinement, allowlisted outbound HTTP/HTTPS and
  // on-demand loading of the caller-installed wasmtime engine.
  'caveat_lang/_box.py': [
    'base64',
    'errno',
    'http.client',
    'importlib',
    'os',
    'pathlib',
    'secrets',
    'socket',
    'ssl',
    'stat',
    'subprocess',
    'sys',
    'time',
    'urllib.parse',
  ],
  // __main__.py delegates `python -m caveat_lang` to _cli.main().
  'caveat_lang/__main__.py': ['sys'],
};
const allowedImport = (file, module) => module.startsWith('.') || PYTHON_IMPORTS.includes(module)
  || (PYTHON_FILE_IMPORTS[file] ?? []).includes(module)
  || module === DISTRIBUTION || module.startsWith(`${DISTRIBUTION}.`);

export function scanPython(files) {
  const failures = [];
  for (const [file, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    for (const [, module] of text.matchAll(/^[ \t]*from[ \t]+(\S+)[ \t]+import\b/gm)) {
      if (!allowedImport(file, module)) failures.push(`${file} imports ${module}`);
    }
    for (const [, list] of text.matchAll(/^[ \t]*import[ \t]+([^#\n]+)/gm)) {
      for (const part of list.split(',')) {
        const module = part.trim().split(/\s+/)[0];
        if (module && !allowedImport(file, module)) failures.push(`${file} imports ${module}`);
      }
    }
    // A module that defines its own open() calls that one; the package's
    // caveat_lang.open loads a program.
    const ownOpen = /^def open\(/m.test(text);
    for (const [, name] of text.matchAll(/(?<![\w.])(open|exec|eval|compile|__import__|breakpoint|input)\s*\(/g)) {
      if (!(name === 'open' && ownOpen)) failures.push(`${file} calls ${name}()`);
    }
    const allowsImportlib = (PYTHON_FILE_IMPORTS[file] ?? []).includes('importlib');
    const forbiddenNames = allowsImportlib ? /\b(?:__builtins__|builtins)\b/g : /\b(?:__builtins__|builtins|importlib)\b/g;
    for (const [name] of text.matchAll(forbiddenNames)) failures.push(`${file} uses ${name}`);
  }
  return { passed: failures.length === 0, failures: [...new Set(failures)] };
}

// --- The distributions ------------------------------------------------------
export function checkWheel({ file, bytes, version, wheel }) {
  const entries = zipEntries(bytes);
  const info = `${DISTRIBUTION}-${version}.dist-info/`;
  const natives = [];
  const python = new Map();
  for (const entry of entries.keys()) {
    assert.ok(!entry.startsWith('/') && !entry.includes('\\') && entry.split('/').every(part => part !== '..' && part !== '.'),
      `${file} holds the unsafe path ${entry}.`);
    assert.ok(entry.startsWith(`${DISTRIBUTION}/`) || entry.startsWith(info), `${file} holds ${entry}, outside the package and its metadata.`);
    if (/\.(?:so|pyd|dylib|dll)$/.test(entry)) natives.push(entry);
    if (entry.endsWith('.py')) python.set(entry, zipRead(bytes, entries.get(entry)).toString('utf8'));
  }
  assert.deepEqual(natives, [wheel.native], `${file} must hold exactly one native module, ${wheel.native}.`);
  const read = name => {
    assert.ok(entries.has(info + name), `${file} has no ${info}${name}.`);
    return zipRead(bytes, entries.get(info + name)).toString('utf8');
  };
  checkMetadata(read('METADATA'), version, file);
  const header = parseMetadata(read('WHEEL'));
  assert.deepEqual(header.get('root-is-purelib'), ['false'], `${file} must not install as a pure-Python wheel.`);
  assert.deepEqual([...(header.get('tag') ?? [])].sort(), expandTags(wheel.tag), `${file}'s WHEEL tags differ from its name.`);
  read('RECORD');
  const scan = scanPython(python);
  assert.ok(scan.passed, `${file}: ${scan.failures.join('; ')}`);
  return { python: [...python.keys()].sort(), native: wheel.native };
}

export function checkSdist({ file, entries, pkgInfo, version }) {
  const top = `${DISTRIBUTION}-${version}/`;
  for (const entry of entries) {
    assert.ok(entry.startsWith(top) && !entry.includes('\\') && entry.split('/').every(part => part !== '..'),
      `${file} holds ${entry}, outside ${top}.`);
  }
  assert.ok(entries.includes(`${top}PKG-INFO`), `${file} has no ${top}PKG-INFO.`);
  checkMetadata(pkgInfo, version, file);
}

function tar(args) {
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(result.status, 0, `tar ${args[0]} failed: ${result.stderr ?? result.error?.message}`);
  return result.stdout;
}

async function listFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isDirectory()) files.push(path.relative(directory, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join('/'));
  }
  return files.sort();
}

// directory holds the downloaded artifacts: one wheel per platform and the
// source distribution, nothing else.
export async function verifyDistributions({ directory, version }) {
  const expected = [...WHEELS.map(wheel => wheelName(version, wheel)), sdistName(version)].sort();
  assert.deepEqual(await listFiles(directory), expected, `The downloaded distributions must be exactly ${expected.join(', ')}.`);
  const files = [];
  for (const wheel of WHEELS) {
    const file = wheelName(version, wheel);
    const bytes = await readFile(path.join(directory, file));
    const contents = checkWheel({ file, bytes, version, wheel });
    files.push({ file, platform: wheel.platform, artifact: wheel.artifact, sha256: sha256(bytes), size: bytes.length, ...contents });
  }
  const file = sdistName(version);
  const archive = path.join(directory, file);
  const entries = tar(['-tzf', archive]).split(/\r?\n/).filter(Boolean);
  checkSdist({ file, entries, pkgInfo: tar(['-xzOf', archive, `${DISTRIBUTION}-${version}/PKG-INFO`]), version });
  const bytes = await readFile(archive);
  files.push({ file, platform: 'source', artifact: SDIST_ARTIFACT, sha256: sha256(bytes), size: bytes.length });
  return files;
}

// PyPI never takes a version twice; refuse before asking for approval.
export async function requireUnpublished({ fetch: get = fetch, version }) {
  const response = await get(`${PYPI}/pypi/${PROJECT}/${version}/json`);
  assert.equal(response.status, 404, `${PROJECT} ${version} is already on PyPI (HTTP ${response.status}); nothing to publish.`);
}

// --- RustSec on python/Cargo.lock -------------------------------------------
// cargo-audit reads --file against the directory it runs in, so the lockfile
// is named by its absolute path: the first dry run passed the relative
// "candidate", and cargo-audit looked for candidate/python-security/inputs
// inside that same directory. It writes its JSON report only when it audits;
// any other exit (1 when the database does not load, 2 when the lockfile does
// not) is refused with what it wrote to stderr.
export function runRustAudit({ auditBin, inputs, db, spawn = spawnSync }) {
  const cwd = path.resolve(inputs);
  const result = spawn(auditBin, ['audit', '--file', path.join(cwd, 'Cargo.lock'), '--db', db, '--no-fetch', '--no-yanked', '--json'],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 });
  assert.ok(!result.error, `cargo-audit did not run: ${result.error?.message}`);
  let response;
  try { response = JSON.parse(result.stdout); } catch {
    throw new Error(`cargo-audit gave no report (exit ${result.status ?? result.signal}): ${String(result.stderr ?? '').trim().slice(0, 800)}`);
  }
  return { response, status: result.status, stdout: result.stdout };
}

export async function auditPythonLockfile({ revision, auditBin, advisoryDb, directory }) {
  const out = path.join(directory, 'python-security');
  const inputs = path.join(out, 'inputs');
  await mkdir(path.join(inputs, '.cargo'), { recursive: true });
  const run = (executable, args, options = {}) => {
    const result = spawnSync(executable, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000, ...options });
    assert.ok(!result.error, `${path.basename(executable)} did not run: ${result.error?.message}`);
    return result;
  };
  const version = run(auditBin, ['--version']).stdout.trim();
  assert.equal(version, `cargo-audit ${AUDIT_VERSION}`, `install cargo-audit ${AUDIT_VERSION} with --locked`);
  const db = await realpath(advisoryDb);
  const dbGit = (...args) => git(['-C', db, ...args]).trim();
  assert.equal(await realpath(dbGit('rev-parse', '--show-toplevel')), db, 'the advisory database must be a Git repository root');
  assert.equal(dbGit('status', '--porcelain'), '', 'the advisory database has local changes');
  assert.equal(dbGit('remote', 'get-url', 'origin').toLowerCase().replace(/\.git$/, ''), RUSTSEC.toLowerCase().replace(/\.git$/, ''),
    'the advisory database origin is not RustSec');
  dbGit('fetch', '--depth=1', 'origin', 'HEAD');
  const commit = dbGit('rev-parse', 'HEAD');
  assert.equal(commit, dbGit('rev-parse', 'FETCH_HEAD'), 'the advisory database is behind its fetched HEAD; update it and rerun');
  const lock = git(['show', `${revision}:python/Cargo.lock`]);
  await writeFile(path.join(inputs, 'Cargo.lock'), lock);
  // Project-local configuration takes precedence over a user's audit.toml.
  await writeFile(path.join(inputs, '.cargo/audit.toml'), '[advisories]\nignore = []\n[output]\nquiet = false\n');
  const audit = runRustAudit({ auditBin, inputs, db });
  const result = evaluateRustAudit(audit.response, audit.status);
  assert.equal(await readFile(path.join(inputs, 'Cargo.lock'), 'utf8'), lock, 'python/Cargo.lock changed during the audit');
  assert.equal(dbGit('rev-parse', 'HEAD'), commit, 'the advisory database changed during the audit');
  const report = { schema: 'caveat-python-security/0.1', revision, lockfile: { file: 'python/Cargo.lock', sha256: sha256(lock) },
    advisoryDatabase: { url: RUSTSEC, commit, committedAt: dbGit('show', '-s', '--format=%cI', 'HEAD') },
    cargoAudit: { version, sha256: sha256(await readFile(auditBin)) }, responseSha256: sha256(audit.stdout), ...result,
    limits: ['Known advisories for the locked crates; not source-code auditing or proof of absence of vulnerabilities.',
      'Yanked-crate checks are off, as in the kit\'s gate; they are not vulnerability advisories.'] };
  await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  assert.ok(result.passed, `RustSec blocks python/Cargo.lock: ${result.vulnerabilityCount} vulnerabilities, ${result.warnings.length} warnings`);
  return report;
}

// --- After the upload -------------------------------------------------------
// Each file's attestation bundles must all name this repository's workflow and
// environment as the publisher, and each attestation's subject must be the
// file. PyPI verified the signatures when it took the upload.
export function checkProvenance(provenance, { file, sha256: digest }, repository) {
  assert.equal(provenance?.version, 1, `${file}: PyPI returned no provenance.`);
  const bundles = provenance.attestation_bundles ?? [];
  assert.ok(bundles.length > 0, `${file} has no attestation on PyPI.`);
  let attestations = 0;
  for (const bundle of bundles) {
    const publisher = bundle.publisher ?? {};
    assert.ok(publisher.kind === 'GitHub' && same(publisher.repository, repository) && publisher.workflow === WORKFLOW
      && publisher.environment === ENVIRONMENT, `${file}: an attestation names another publisher (${JSON.stringify(publisher)}).`);
    for (const attestation of bundle.attestations ?? []) {
      const statement = JSON.parse(Buffer.from(attestation.envelope?.statement ?? '', 'base64').toString('utf8'));
      assert.ok((statement.subject ?? []).some(subject => subject.name === file && subject.digest?.sha256 === digest),
        `${file}: an attestation's subject is another file.`);
      attestations++;
    }
  }
  assert.ok(attestations > 0, `${file} has no attestation on PyPI.`);
  return attestations;
}

export function checkRelease(release, version, files) {
  assert.equal(normalizeName(release.info?.name ?? ''), PROJECT, 'PyPI names another project.');
  assert.equal(release.info?.version, version, `PyPI lists version ${release.info?.version}, not ${version}.`);
  const listed = new Map((release.urls ?? []).map(entry => [entry.filename, entry]));
  assert.deepEqual([...listed.keys()].sort(), files.map(entry => entry.file).sort(), 'PyPI lists other files than the approved ones.');
  for (const { file, sha256: digest, size } of files) {
    const entry = listed.get(file);
    assert.equal(entry.digests?.sha256, digest, `PyPI's ${file} has another SHA256.`);
    assert.equal(entry.size, size, `PyPI's ${file} has another size.`);
    assert.equal(entry.yanked, false, `PyPI's ${file} is yanked.`);
    assert.equal(entry.packagetype, file.endsWith('.whl') ? 'bdist_wheel' : 'sdist', `PyPI lists ${file} as ${entry.packagetype}.`);
    assert.match(entry.url ?? '', /^https:\/\/files\.pythonhosted\.org\//, `PyPI serves ${file} from elsewhere.`);
  }
  return listed;
}

export async function verifyPublication({ fetch: get = fetch, version, files, repository, attempts = 30, delayMs = 20000 }) {
  let release = null;
  for (let attempt = 1; ; attempt++) {
    const response = await get(`${PYPI}/pypi/${PROJECT}/${version}/json`);
    if (response.status === 200) {
      release = await response.json();
      if ((release.urls ?? []).length >= files.length) break;
    }
    assert.ok(attempt < attempts, `PyPI does not list ${PROJECT} ${version} with its ${files.length} files after ${attempt} tries.`);
    await sleep(delayMs);
  }
  const listed = checkRelease(release, version, files);
  const record = [];
  for (const entry of files) {
    const served = await get(listed.get(entry.file).url);
    assert.equal(served.status, 200, `files.pythonhosted.org answered ${served.status} for ${entry.file}.`);
    assert.equal(sha256(Buffer.from(await served.arrayBuffer())), entry.sha256, `files.pythonhosted.org serves other bytes for ${entry.file}.`);
    let provenance = null;
    for (let attempt = 1; ; attempt++) {
      const response = await get(`${PYPI}/integrity/${PROJECT}/${version}/${entry.file}/provenance`,
        { headers: { accept: 'application/vnd.pypi.integrity.v1+json' } });
      if (response.status === 200) { provenance = await response.json(); break; }
      assert.ok(attempt < attempts, `PyPI has no provenance for ${entry.file} after ${attempt} tries (HTTP ${response.status}).`);
      await sleep(delayMs);
    }
    const attestations = checkProvenance(provenance, entry, repository);
    record.push({ ...entry, url: listed.get(entry.file).url, uploadTime: listed.get(entry.file).upload_time_iso_8601 ?? null, attestations });
  }
  return record;
}

// --- The workflow's commands ------------------------------------------------
function githubApi(token) {
  assert.ok(token, 'GITHUB_TOKEN is required.');
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  return async url => {
    const response = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    assert.ok(response.ok, `GitHub request failed (${response.status}) for ${url}.`);
    return response.json();
  };
}

async function output(values) {
  assert.ok(process.env.GITHUB_OUTPUT, 'GITHUB_OUTPUT is required.');
  await appendFile(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
}

function option(args, name) {
  const index = args.indexOf(name);
  assert.ok(index >= 0 && args[index + 1] && !args[index + 1].startsWith('--'), `${name} is required.`);
  return path.resolve(args[index + 1]);
}

async function main() {
  const [command, directory, ...rest] = process.argv.slice(2);
  const release = checkVersionRule(await repositoryVersions());
  const version = pypiVersion(release);
  const inputs = parsePypiInputs({ tag: process.env.PYPI_TAG || null, dryRun: process.env.PYPI_DRY_RUN === 'true',
    ref: process.env.GITHUB_REF, revision: process.env.GITHUB_SHA, version, release });
  const repository = process.env.GITHUB_REPOSITORY;
  if (command === 'inputs') {
    await output({ version, release_tag: inputs.releaseTag, same_code: inputs.sameCode, dry_run: inputs.dryRun });
    console.log(`${inputs.dryRun ? 'Dry run' : 'Release'} ${inputs.tag ?? process.env.GITHUB_REF}: ${PROJECT} ${version} at ${inputs.revision}.`);
  } else if (command === 'same-code') {
    const base = git(['rev-parse', `refs/tags/${inputs.releaseTag}^{commit}`]).trim();
    const differences = compareShipped({ base: shippedTree(base), head: shippedTree(inputs.revision),
      read: (side, file) => git(['show', `${side === 'base' ? base : inputs.revision}:${file}`]) });
    assert.deepEqual(differences, [], `This revision's shipped code differs from ${inputs.releaseTag}'s: ${differences.join('; ')}`);
    console.log(`The shipped code at ${inputs.revision} is ${inputs.releaseTag}'s (${base}), apart from the version fields.`);
  } else if (command === 'environment') {
    try {
      await checkEnvironment({ api: githubApi(process.env.GITHUB_TOKEN), repository });
      console.log(`The ${ENVIRONMENT} environment waits for ${OWNER} and deploys only tags matching v*.`);
    } catch (error) {
      if (!inputs.dryRun) throw error;
      console.log(`::warning::${error.message} A publish would stop here.`);
    }
  } else if (command === 'select' && directory) {
    // The release gate's record goes into DIRECTORY/release-gate, uploaded
    // with the candidate, whether or not the gate allowed.
    const api = githubApi(process.env.GITHUB_TOKEN);
    const kit = await loadKit();
    let files = null;
    try {
      const runtime = await selectRuntimeCandidate({ api, repository, revision: inputs.revision, kit,
        onRecord: record => { files = recordFiles(record, kit.explain); } });
      const python = await selectPythonRun({ api, repository, revision: inputs.revision });
      await output({ runtime_run_id: runtime.runtime_run_id, ...python });
      console.log(`Runtime run ${runtime.runtime_run_id} and python run ${python.python_run_id} tested ${inputs.revision}; artifacts ${python.artifact_ids}.`);
    } finally {
      if (files) {
        const record = path.join(directory, 'release-gate');
        await mkdir(record, { recursive: true });
        for (const [name, text] of Object.entries(files)) await writeFile(path.join(record, name), text);
        console.log(files['explain.txt']);
      }
    }
  } else if (command === 'verify' && directory) {
    const files = await verifyDistributions({ directory: path.join(directory, 'dist'), version });
    await requireUnpublished({ version });
    await writeFile(path.join(directory, 'SHA256SUMS'), files.map(entry => `${entry.sha256}  dist/${entry.file}\n`).join(''));
    await writeFile(path.join(directory, 'candidate.json'), `${JSON.stringify({ schema: 'caveat-pypi-candidate/0.1', project: PROJECT,
      ...inputs, runtimeRunId: Number(process.env.RUNTIME_RUN_ID) || null, pythonRunId: Number(process.env.PYTHON_RUN_ID) || null,
      files, verifiedAt: new Date().toISOString() }, null, 2)}\n`);
    for (const entry of files) console.log(`${entry.sha256}  ${entry.file} (${entry.platform}, ${entry.size} bytes)`);
    console.log(`Verified ${files.length} distributions; ${PROJECT} ${version} is not yet on PyPI.`);
  } else if (command === 'audit' && directory) {
    const report = await auditPythonLockfile({ revision: inputs.revision, auditBin: option(rest, '--audit-bin'),
      advisoryDb: option(rest, '--advisory-db'), directory });
    console.log(`RustSec (advisory database ${report.advisoryDatabase.commit}) finds nothing in python/Cargo.lock at ${inputs.revision}.`);
  } else if (command === 'published' && directory) {
    const candidate = JSON.parse(await readFile(path.join(directory, 'candidate.json'), 'utf8'));
    assert.equal(candidate.version, version, 'The candidate is another version.');
    assert.equal(candidate.revision, inputs.revision, 'The candidate was verified at another revision.');
    const files = await verifyPublication({ version, files: candidate.files.map(({ file, sha256: digest, size }) => ({ file, sha256: digest, size })),
      repository });
    const out = path.join(ROOT, 'test-results', 'pypi-publication');
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, 'verification.json'), `${JSON.stringify({ schema: 'caveat-pypi-publication/0.1', project: PROJECT, version,
      tag: inputs.tag, revision: inputs.revision, workflow: WORKFLOW, environment: ENVIRONMENT, files,
      verifiedAt: new Date().toISOString() }, null, 2)}\n`);
    console.log(`PyPI serves the ${files.length} approved files of ${PROJECT} ${version}, each attested by ${WORKFLOW} in ${ENVIRONMENT}.`);
  } else {
    throw new Error('Usage: node scripts/pypi-publish.mjs inputs|same-code|environment|select DIR|verify DIR|audit DIR --audit-bin FILE --advisory-db DIRECTORY|published DIR');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
