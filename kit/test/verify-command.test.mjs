// caveat-lang verify: single-load check (--unused --names) + scenario run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

    // Relative scenario path starting with `..` preserves a relative program path.
    const sub = path.join(dir, 'sub');
    await mkdir(sub);
    const parentRel = caveat(['verify', '--json', path.join('..', 'pass.scenarios.json')], { cwd: sub });
    assert.equal(parentRel.status, 0, parentRel.stdout + parentRel.stderr);
    const parentRelParsed = JSON.parse(parentRel.stdout);
    assert.equal(path.isAbsolute(parentRelParsed.programs[0].program), false);
    assert.equal(parentRelParsed.programs[0].program, path.join('..', 'warn.cav'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verify checks --names by default, forwards --withdrawals and --caveat-2, and handles bundles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-verify-extra-'));
  try {
    // C012 near-miss-commitment is active by default in verify.
    const typoSeries = path.join(dir, 'typo.cav');
    await writeFile(typoSeries, [
      'claim ok;',
      'evidence e from "e";',
      'decisions approve limit 4;',
      'event go;',
      'on go reveal e supports ok;',
      'on go commit approv because enough citing qualified(1, e);',
    ].join('\n'));
    const namesStrict = caveat(['verify', '--strict', '--json', typoSeries]);
    assert.equal(namesStrict.status, 1, namesStrict.stdout + namesStrict.stderr);
    assert.ok(JSON.parse(namesStrict.stdout).programs[0].diagnostics.some(d => d.code === 'C012'));

    // --withdrawals and --caveat-2 forward to check.
    const optFlags = path.join(dir, 'flags.cav');
    await writeFile(optFlags, [
      'claim ok;',
      'evidence study from "study";',
      'evidence retract from "retract";',
      'state s = 0;',
      'decisions ship limit 1 irreversible;',
      'event pub;',
      'event decide;',
      'event pull;',
      'on pub reveal study supports ok;',
      'on pub set s = qualified(1, study);',
      'on decide commit ship because enough using s;',
      'on pull reveal retract;',
      'on pull withdraw study because retract;',
    ].join('\n'));
    const wStrict = caveat(['verify', '--withdrawals', '--strict', '--json', optFlags]);
    assert.equal(wStrict.status, 1, wStrict.stdout + wStrict.stderr);
    assert.ok(JSON.parse(wStrict.stdout).programs[0].diagnostics.some(d => d.code === 'C010'));
    const c2Strict = caveat(['verify', '--caveat-2', '--strict', '--json', optFlags]);
    assert.equal(c2Strict.status, 1, c2Strict.stdout + c2Strict.stderr);
    assert.ok(JSON.parse(c2Strict.stdout).programs[0].diagnostics.some(d => d.code === 'C015'));

    // Valid #caveat-bundle 1 loads and runs its scenarios; broken bundle exits 2.
    const body = 'claim ok;\nevidence e from "e";\nevent go;\non go reveal e supports ok;\n';
    const goodBundle = path.join(dir, 'bundle.cav');
    await writeFile(goodBundle, `#caveat-bundle 1\n#module main ${Buffer.byteLength(body)}\n${body}`);
    const bundleScen = path.join(dir, 'bundle.scenarios.json');
    await writeFile(bundleScen, JSON.stringify({
      schema: 'caveat-scenarios/0.1',
      source: 'bundle.cav',
      scenarios: [{ id: 'B1', title: 'bundle runs', steps: [{ send: 'go' }, { expect: { '/sequence': 1 } }] }],
    }));
    const bundleOk = caveat(['verify', '--json', goodBundle]);
    assert.equal(bundleOk.status, 0, bundleOk.stdout + bundleOk.stderr);
    const bundleParsed = JSON.parse(bundleOk.stdout);
    assert.equal(bundleParsed.ok, true);
    assert.equal(bundleParsed.programs[0].bundle, true);
    assert.equal(bundleParsed.programs[0].loads, true);
    assert.equal(bundleParsed.scenarios.passed, 1);

    const badBody = 'state broken = ;\n';
    const badBundle = path.join(dir, 'bad-bundle.cav');
    await writeFile(badBundle, `#caveat-bundle 1\n#module main ${Buffer.byteLength(badBody)}\n${badBody}`);
    const bundleErr = caveat(['verify', '--json', badBundle]);
    assert.equal(bundleErr.status, 2, bundleErr.stdout + bundleErr.stderr);
    const bundleErrParsed = JSON.parse(bundleErr.stdout);
    assert.equal(bundleErrParsed.ok, false);
    assert.equal(bundleErrParsed.programs[0].bundle, true);
    assert.equal(bundleErrParsed.programs[0].loads, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verify flags missing scenario coverage when scenarios test another copy or none exist under --strict', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-verify-coverage-'));
  try {
    const init = caveat(['init', dir]);
    assert.equal(init.status, 0, init.stderr);

    // Copy working umbrella.cav to umbrella_old.cav, point umbrella.scenarios.json at the old copy,
    // and break umbrella.cav so it would fail if actually tested.
    const original = await readFile(path.join(dir, 'umbrella.cav'), 'utf8');
    await copyFile(path.join(dir, 'umbrella.cav'), path.join(dir, 'umbrella_old.cav'));
    await writeFile(path.join(dir, 'umbrella.cav'), original.replace('>= 50', '>= 99'));
    const scenPath = path.join(dir, 'umbrella.scenarios.json');
    const scen = JSON.parse(await readFile(scenPath, 'utf8'));
    scen.source = 'umbrella_old.cav';
    await writeFile(scenPath, JSON.stringify(scen, null, 2));

    // Both plain verify and verify --strict must flag umbrella.cav as uncovered and exit 1.
    for (const extra of [[], ['--strict']]) {
      const text = caveat(['verify', ...extra, 'umbrella.cav'], { cwd: dir });
      assert.equal(text.status, 1, `${extra.join(' ')}: ${text.stdout}${text.stderr}`);
      assert.match(text.stderr, /missing scenario coverage: umbrella\.cav had 0 scenarios run against it/);

      const json = caveat(['verify', ...extra, '--json', 'umbrella.cav'], { cwd: dir });
      assert.equal(json.status, 1, `${extra.join(' ')} --json: ${json.stdout}${json.stderr}`);
      const parsed = JSON.parse(json.stdout);
      assert.equal(parsed.ok, false);
      assert.deepEqual(parsed.uncovered, ['umbrella.cav']);
      assert.equal(parsed.programs.find(p => p.program === 'umbrella.cav')?.scenarios, 0);
      assert.equal(parsed.programs.find(p => p.program === 'umbrella_old.cav')?.scenarios, 2);
    }

    // Standalone clean .cav with no sibling scenarios: plain verify passes, --strict fails on missing coverage.
    const clean = path.join(dir, 'standalone.cav');
    await writeFile(clean, 'claim ok;\nevidence e from "e";\nevent go;\non go reveal e supports ok;\n');
    const standaloneSoft = caveat(['verify', clean]);
    assert.equal(standaloneSoft.status, 0, standaloneSoft.stdout + standaloneSoft.stderr);
    const standaloneStrict = caveat(['verify', '--strict', '--json', clean]);
    assert.equal(standaloneStrict.status, 1, standaloneStrict.stdout + standaloneStrict.stderr);
    const standaloneParsed = JSON.parse(standaloneStrict.stdout);
    assert.equal(standaloneParsed.ok, false);
    assert.deepEqual(standaloneParsed.uncovered, [clean]);

    // Case-insensitive filesystem path casing (Windows/macOS) must not trigger false missing coverage.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const caseDir = await mkdtemp(path.join(tmpdir(), 'caveat-verify-case-'));
      try {
        assert.equal(caveat(['init', caseDir]).status, 0);
        const mixed = caveat(['verify', '--strict', '--json', 'Umbrella.cav'], { cwd: caseDir });
        assert.equal(mixed.status, 0, mixed.stdout + mixed.stderr);
        const mixedParsed = JSON.parse(mixed.stdout);
        assert.equal(mixedParsed.ok, true);
        assert.deepEqual(mixedParsed.uncovered, []);
        assert.equal(mixedParsed.programs.length, 1);
        assert.equal(mixedParsed.programs[0].scenarios, 2);
      } finally {
        await rm(caseDir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
