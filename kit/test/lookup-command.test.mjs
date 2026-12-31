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

  // Every check warning code in the runtime (all 15: C001-C004, C006-C016)
  // is indexed with a real per-code summary and opt-in flag when applicable.
  const allWarnings = JSON.parse(caveat(['lookup', 'warnings', '--json']).stdout);
  const warningCodes = allWarnings.matches.map(m => m.form.split(' ')[0]);
  assert.deepEqual(warningCodes, [
    'C001', 'C002', 'C003', 'C004', 'C006', 'C007', 'C008',
    'C009', 'C010', 'C011', 'C012', 'C013', 'C014', 'C015', 'C016',
  ]);
  for (const w of allWarnings.matches) {
    assert.ok(w.summary.length > 20, `${w.form}: summary too short`);
    assert.doesNotMatch(w.summary, /^\*\*Status:\*\*/, `${w.form}: status line leaked into summary`);
    assert.doesNotMatch(w.summary, /^Reported only with/, `${w.form}: opt-in boilerplate replaced summary`);
  }
  const c007 = JSON.parse(caveat(['lookup', 'C007', '--json']).stdout).matches[0];
  assert.match(c007.summary, /^\(with --unused\) .*claim/);
  const c009 = JSON.parse(caveat(['lookup', 'C009', '--json']).stdout).matches[0];
  assert.match(c009.summary, /^\(with --records --save\) C009 restores/);
  const c012 = JSON.parse(caveat(['lookup', 'C012', '--json']).stdout).matches[0];
  assert.match(c012.summary, /^\(with --names\) .*commit NAME/);
  const c013 = JSON.parse(caveat(['lookup', 'C013', '--json']).stdout).matches[0];
  assert.equal(c013.form, 'C013 unset-read-unguarded');
  assert.match(c013.summary, /unset/);
  const c014 = JSON.parse(caveat(['lookup', 'C014', '--json']).stdout).matches[0];
  assert.equal(c014.form, 'C014 caveat-2-routed-work');
  assert.match(c014.summary, /^\(with --caveat-2\) .*work skips other routes/);
  const c016 = JSON.parse(caveat(['lookup', 'C016', '--json']).stdout).matches[0];
  assert.equal(c016.form, 'C016 caveat-2-min-max');
  assert.match(c016.summary, /^\(with --caveat-2\) .*min.*max/);

  // `lookup all` returns the `for`-aggregation docs, never `call` via substring match.
  const allLookup = JSON.parse(caveat(['lookup', 'all', '--json']).stdout);
  assert.ok(allLookup.matches.some(m => m.summary.includes('all(')));
  assert.ok(!allLookup.matches.some(m => m.form.startsWith('call ')));

  // `lookup effects` covers every valid effect verb, including `unset`, `examine`, and `emit`.
  const effects = JSON.parse(caveat(['lookup', 'effects', '--json']).stdout);
  const effectText = effects.matches.map(m => m.form).join('\n');
  for (const verb of ['set', 'unset', 'sample', 'reveal', 'commit', 'reopen', 'hold', 'release', 'resolve', 'withdraw', 'reinstate', 'qualify', 'unqualify', 'renew', 'reject', 'examine', 'emit', 'call']) {
    assert.match(effectText, new RegExp(`\\b${verb}\\b`), `missing effect ${verb}`);
  }
  const examined = JSON.parse(caveat(['lookup', 'examined', '--json']).stdout);
  assert.ok(examined.matches.some(m => m.form.startsWith('examine ')));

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

  // Non-existent check warning codes must not suggest unrelated Cxxx codes.
  for (const missingCode of ['C005', 'C017']) {
    const missText = caveat(['lookup', missingCode]);
    assert.equal(missText.status, 2);
    assert.match(missText.stderr, /lookup warnings/);
    assert.doesNotMatch(missText.stderr, /did you mean c0/i);
    const missJson = JSON.parse(caveat(['lookup', missingCode, '--json']).stdout);
    assert.deepEqual(missJson.matches, []);
    assert.deepEqual(missJson.suggestions, []);
  }

  for (const args of [['lookup', '--runtime', kit], ['lookup', '--strict']]) {
    const refused = caveat(args);
    assert.equal(refused.status, 2, args.join(' '));
  }
});
