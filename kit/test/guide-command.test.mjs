// caveat-lang guide: a first page and topics, each a document the package
// already carries, printed unchanged and without a runtime.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
const repo = path.resolve(kit, '..');
const cli = path.join(kit, 'bin', 'caveat.mjs');
const caveat = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', ...options });
const manifest = JSON.parse(await readFile(path.join(kit, 'package.json'), 'utf8'));
const packDocs = JSON.parse(await readFile(path.join(kit, 'pack-docs.json'), 'utf8'));

function topicsOf(page) {
  return [...page.matchAll(/^ {2}([a-z]+) {2}/gm)].map(match => match[1]);
}

test('help lists guide', () => {
  const help = caveat(['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /caveat-lang guide \[<topic>\]/);
});

test('guide prints a first page with the loop and the topics, from any directory, writing nothing', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-guide-'));
  try {
    const page = caveat(['guide'], { cwd: directory });
    assert.equal(page.status, 0, page.stderr);
    assert.equal(page.stderr, '');
    assert.ok(page.stdout.startsWith(`CAVEAT Language ${manifest.version}: the guide.`), page.stdout);
    for (const command of ['init', 'check', 'test', 'explain']) assert.match(page.stdout, new RegExp(`caveat-lang ${command}\\b`));
    assert.match(page.stdout, /caveat-lang guide card/);
    assert.deepEqual(topicsOf(page.stdout), ['start', 'card', 'language', 'example', 'authoring', 'host', 'tutorial',
      'starter', 'mcp', 'completion', 'history', 'games', 'upgrade', 'names', 'docs']);
    assert.match(page.stdout, new RegExp(`The documents are in ${path.join(kit, 'docs').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\.`));
    for (const line of page.stdout.split('\n')) assert.ok(line.length <= 80, `over 80 columns: ${line}`);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('each topic prints a document the package ships, unchanged', async () => {
  const page = caveat(['guide']);
  for (const topic of topicsOf(page.stdout)) {
    const shown = caveat(['guide', topic]);
    assert.equal(shown.status, 0, `${topic}: ${shown.stderr}`);
    const header = /^File: (.+) \(its links are relative to it\)\n\n/.exec(shown.stdout);
    assert.ok(header, `${topic} names its file first`);
    const file = path.resolve(header[1]);
    assert.equal(shown.stdout.slice(header[0].length), await readFile(file, 'utf8'), `${topic} prints ${file} unchanged`);
    // The kit's own documents ship under docs/; the rest are repository files
    // the package copies to docs/reference/.
    const inKit = path.relative(kit, file).split(path.sep).join('/');
    const inRepo = path.relative(repo, file).split(path.sep).join('/');
    assert.ok((inKit.startsWith('docs/') && manifest.files.includes('docs/')) || packDocs.reference.includes(inRepo),
      `${topic}: ${file} is not a document the package ships`);
  }
});

test('guide refuses an unknown topic, a second topic and options with exit status 2', () => {
  const mistyped = caveat(['guide', 'crad']);
  assert.equal(mistyped.status, 2);
  assert.equal(mistyped.stdout, '');
  assert.match(mistyped.stderr, /^no guide topic crad; did you mean card\?\n/);
  for (const args of [['guide', 'card', 'language'], ['guide', '--json'], ['guide', '--runtime', kit], ['guide', '--strict']]) {
    const refused = caveat(args);
    assert.equal(refused.status, 2, args.join(' '));
    assert.equal(refused.stdout, '', args.join(' '));
  }
});
