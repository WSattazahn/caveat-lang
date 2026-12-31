// caveat-lang verify: single-load check (--unused --names) + scenario run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(kit, 'bin', 'caveat.mjs');
const caveat = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', ...options });

test('help lists verify and rejects bad arguments with exit 2', () => {
  const help = caveat(['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /caveat-lang verify \[--runtime <dir>\]/);
  assert.equal(caveat(['verify']).status, 2);
  assert.equal(caveat(['verify', 'notes.txt']).status, 2);
});

test('verify checks a .cav file and auto-runs its sibling .scenarios.json in one load', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-verify-'));
  try {
    const init = caveat(['init', dir]);
    assert.equal(init.status, 0, init.stderr);

    const plain = caveat(['verify', path.join(dir, 'umbrella.cav')]);
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /umbrella\.cav: no warnings\./);
    assert.match(plain.stdout, /2 passed, 0 failed/);

    const json = caveat(['verify', '--json', path.join(dir, 'umbrella.cav')]);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.schema, 'caveat-verify/0.1');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.programs.length, 1);
    assert.equal(parsed.programs[0].loads, true);
    assert.equal(parsed.scenarios.passed, 2);
    assert.equal(parsed.scenarios.failed, 0);

    // Passing both .cav and .scenarios.json deduplicates both.
    const both = caveat(['verify', '--json', path.join(dir, 'umbrella.cav'), path.join(dir, 'umbrella.scenarios.json')]);
    assert.equal(both.status, 0, both.stderr);
    const bothParsed = JSON.parse(both.stdout);
    assert.equal(bothParsed.programs.length, 1);
    assert.equal(bothParsed.scenarios.files.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verify enforces --strict warnings, reports scenario failures with exit 1, and load errors with exit 2', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-verify-modes-'));
  try {
    // Program with an unused evidence warning (check --unused is always on in verify).
    const warnProgram = path.join(dir, 'warn.cav');
    await writeFile(warnProgram, [
      'claim ok;',
      'evidence used from "used";',
      'evidence spare from "spare";',
      'event go;',
      'on go reveal used supports ok;',
    ].join('\n'));
    const soft = caveat(['verify', warnProgram]);
    assert.equal(soft.status, 0, soft.stdout + soft.stderr);
    assert.match(soft.stdout, /warning .*spare/i);
    assert.match(soft.stdout, /no sibling scenarios file found/);

    const strict = caveat(['verify', '--strict', '--json', warnProgram]);
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    const strictParsed = JSON.parse(strict.stdout);
    assert.equal(strictParsed.ok, false);
    assert.ok(strictParsed.programs[0].diagnostics.length >= 1);

    const strictText = caveat(['verify', '--strict', warnProgram]);
    assert.equal(strictText.status, 1);
    assert.match(strictText.stderr, /strict check failed: \d+ warning/);

    // Invalid input under --json still prints structured caveat-verify/0.1 JSON.
    const badExtJson = caveat(['verify', '--json', path.join(dir, 'notes.txt')]);
    assert.equal(badExtJson.status, 2);
    const badExtParsed = JSON.parse(badExtJson.stdout);
    assert.equal(badExtParsed.schema, 'caveat-verify/0.1');
    assert.equal(badExtParsed.ok, false);
    assert.match(badExtParsed.error, /expects \.cav programs or \.scenarios\.json/);

    // Broken source returns exit 2 with the fix-suggesting load error.
    const badProgram = path.join(dir, 'bad.cav');
    await writeFile(badProgram, 'claim ok;\ndecisions d limit 4;\nevent go;\non go commit d using 1;\n');
    const broken = caveat(['verify', badProgram]);
    assert.equal(broken.status, 2);
    assert.match(broken.stderr, /invalid reactive effect: commit d using 1; its form is/);

    // Failing scenario returns exit 1; --defaults 1 also works with verify.
    const scenFile = path.join(dir, 'warn.scenarios.json');
    await writeFile(scenFile, JSON.stringify({
      schema: 'caveat-scenarios/0.1',
      source: 'warn.cav',
      scenarios: [{ id: 'S1', title: 'wrong seq', steps: [{ send: 'go' }, { expect: { '/sequence': 99 } }] }],
    }));
    const failScen = caveat(['verify', scenFile]);
    assert.equal(failScen.status, 1);
    assert.match(failScen.stdout, /FAIL S1/);

    const passScen = path.join(dir, 'pass.scenarios.json');
    await writeFile(passScen, JSON.stringify({
      schema: 'caveat-scenarios/0.1',
      source: 'warn.cav',
      scenarios: [{ id: 'S2', title: 'ok seq', steps: [{ send: 'go' }, { expect: { '/sequence': 1 } }] }],
    }));
    const def1 = caveat(['verify', '--defaults', '1', '--json', passScen], { cwd: dir });
    assert.equal(def1.status, 0, def1.stdout + def1.stderr);
    const def1Parsed = JSON.parse(def1.stdout);
    assert.equal(def1Parsed.programs[0].program, 'warn.cav');
    assert.equal(def1Parsed.scenarios.passed, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
