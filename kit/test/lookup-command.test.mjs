// caveat-lang lookup: offline search of the package's language reference,
// without loading the WebAssembly runtime.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(kit, 'bin', 'caveat.mjs');
const caveat = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', ...options });

test('help lists lookup and guide points to it', () => {
  const help = caveat(['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /caveat-lang lookup \[--json\] \[<topic-or-term>\.\.\.\]/);

  const guide = caveat(['guide']);
  assert.equal(guide.status, 0, guide.stderr);
  assert.match(guide.stdout, /caveat-lang lookup <term>/);
});

test('lookup with no query lists categories offline from any directory and writes nothing', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-lookup-'));
  try {
    const plain = caveat(['lookup'], { cwd: directory });
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stderr, '');
    for (const cat of ['commands', 'declarations', 'effects', 'expressions', 'codes', 'warnings', 'mistakes']) {
      assert.match(plain.stdout, new RegExp(`^ {2}${cat}\\b`, 'm'));
    }
    const json = caveat(['lookup', '--json'], { cwd: directory });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.schema, 'caveat-lookup/0.1');
    assert.equal(parsed.categories.length, 7);
    assert.ok(parsed.categories.every(c => c.count > 0));
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('lookup finds categories, symbols, aliases and rejection codes concisely', () => {
  const commit = caveat(['lookup', 'commit', '--json']);
  assert.equal(commit.status, 0, commit.stderr);
  const commitData = JSON.parse(commit.stdout);
  assert.equal(commitData.schema, 'caveat-lookup/0.1');
  assert.ok(commitData.matches.some(m => m.section === 'effects' && m.form.startsWith('commit SERIES')));

  const alias = caveat(['lookup', 'count', '--json']);
  assert.equal(alias.status, 0, alias.stderr);
  const aliasData = JSON.parse(alias.stdout);
  assert.equal(aliasData.alias_for, 'history_count');
  assert.ok(aliasData.matches.some(m => m.section === 'expressions' && m.summary.includes('history_count')));

  const code = caveat(['lookup', 'decision_in_force', '--json']);
  assert.equal(code.status, 0, code.stderr);
  const codeData = JSON.parse(code.stdout);
  assert.equal(codeData.matches.length, 1);
  assert.equal(codeData.matches[0].form, 'evaluation/decision_in_force');
  assert.match(codeData.matches[0].summary, /reopened/);

  const functions = caveat(['lookup', 'functions', '--json']);
  assert.equal(functions.status, 0, functions.stderr);
  const fnData = JSON.parse(functions.stdout);
  assert.ok(fnData.matches.length >= 6);
  assert.ok(fnData.matches.every(m => m.section === 'expressions'));

  // Singular category alias `expression` still surfaces `evaluation/expression`.
  const expr = JSON.parse(caveat(['lookup', 'expression', '--json']).stdout);
  assert.ok(expr.matches.some(m => m.section === 'codes' && m.form === 'evaluation/expression'));
  assert.ok(expr.matches.some(m => m.section === 'expressions'));

  // Check warning codes, agent declaration, and 1.3 outcome codes are indexed.
  const warn = JSON.parse(caveat(['lookup', 'C002', '--json']).stdout);
  assert.equal(warn.matches.length, 1);
  assert.equal(warn.matches[0].section, 'warnings');
  assert.equal(warn.matches[0].form, 'C002 no-reopening-path');

  const agent = JSON.parse(caveat(['lookup', 'agent', '--json']).stdout);
  assert.ok(agent.matches.some(m => m.section === 'declarations' && m.form.startsWith('agent NAME')));

  for (const codeName of ['already_resolved', 'not_retained']) {
    const res = JSON.parse(caveat(['lookup', codeName, '--json']).stdout);
    assert.ok(res.matches.some(m => m.section === 'codes' && m.form === `evaluation/${codeName}`), codeName);
  }
});

test('lookup suggests nearby entries on a miss and rejects runtime/unknown options with exit 2', () => {
  const typo = caveat(['lookup', 'comit']);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /did you mean commit\?/);

  const typoJson = caveat(['lookup', 'comit', '--json']);
  assert.equal(typoJson.status, 2);
  const parsed = JSON.parse(typoJson.stdout);
  assert.deepEqual(parsed.matches, []);
  assert.deepEqual(parsed.suggestions, ['commit']);

  for (const args of [['lookup', '--runtime', kit], ['lookup', '--strict']]) {
    const refused = caveat(args);
    assert.equal(refused.status, 2, args.join(' '));
  }
});
