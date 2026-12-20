// caveat check (spec/caveat-check-0.1.md), run as a user runs it, and
// runtime.check from the library.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CaveatError, createRuntime } from '../lib/session.mjs';
import { Real, real } from './helpers.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(kit, 'bin', 'caveat.mjs');
const caveat = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

// Line 8 declares the decision; lines 12-13 repeat lines 10-11.
const FROST = `claim frost_risk;
evidence probe from "a soil probe";
evidence drone from "a survey drone";
readings soil from probe limit 12;
readings aerial from drone limit 12;
event probe_read celsius min -40 max 60;
event drone_read celsius min -40 max 60;
decisions uncover limit 4;
event decide;
on probe_read when celsius <= 2 sample soil = celsius supports frost_risk;
on probe_read when celsius > 2 sample soil = celsius opposes frost_risk;
on drone_read when celsius <= 2 sample aerial = celsius supports frost_risk;
on drone_read when celsius > 2 sample aerial = celsius opposes frost_risk;
on decide when not committed(uncover) commit uncover because enough using latest(soil);
`;

async function withProgram(source, body) {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-check-'));
  const program = path.join(directory, 'frost.cav');
  await writeFile(program, source);
  try { return await body(program); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('check prints each warning with its place, what it found and what to consider', async () => {
  await withProgram(FROST, async program => {
    const result = caveat(['check', program]);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.match(lines[0], /^frost\.cav:8:1: warning C002 no-reopening-path: `uncover` is decided on readings from `soil`, and no reopening path was detected/);
    assert.match(lines[1], /^ {2}Confirm that keeping `uncover` fixed is intended\./);
    assert.equal(lines[2], 'frost.cav:12:1: warning C001 repeated-rules: the 2 rules on `drone_read` repeat the rules on `probe_read` (line 10), with `aerial` for `soil`');
    assert.match(lines[3], /^ {2}If both events should keep following the same rules/);
    assert.equal(lines[4], '  see line 10: the rules on `probe_read`');
    assert.equal(lines.at(-1), '2 warnings. A warning points at a pattern worth a second look; it is not an error.');
  });
});

test('--strict fails on a warning; --json gives the report', async () => {
  await withProgram(FROST, async program => {
    assert.equal(caveat(['check', '--strict', program]).status, 1);
    const result = caveat(['check', '--json', '--strict', program]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.schema, report.program, report.loads, report.strict],
      ['caveat-check/0.1', program, true, true]);
    assert.deepEqual(report.diagnostics.map(warning => [warning.code, warning.name, warning.severity, warning.line, warning.column]),
      [['C002', 'no-reopening-path', 'warning', 8, 1], ['C001', 'repeated-rules', 'warning', 12, 1]]);
    assert.deepEqual(report.diagnostics[1].related, [{ line: 10, column: 1, note: 'the rules on `probe_read`' }]);
    assert.deepEqual(report.suppressed, []);
  });
});

test('an allow comment silences a warning, which is still listed', async () => {
  const source = FROST
    .replace('decisions uncover', '# caveat check: allow no-reopening-path\ndecisions uncover')
    .replace('on drone_read when celsius <= 2', '// caveat check: allow C001\non drone_read when celsius <= 2');
  await withProgram(source, async program => {
    const result = caveat(['check', '--strict', program]);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'frost.cav:9:1: allowed C002 no-reopening-path (an allow comment silences it)',
      'frost.cav:14:1: allowed C001 repeated-rules (an allow comment silences it)',
      'frost.cav: no warnings.',
    ]);
    assert.deepEqual(JSON.parse(caveat(['check', '--json', program]).stdout).suppressed.map(warning => warning.code), ['C002', 'C001']);
  });
});

// Line 8 is written once and copied for both plots; its guard selects neither.
const PLOTS = `place field kind field;
entity north kind plot at field;
entity south kind plot at field;
event read target kind plot, celsius min -40 max 60;
for plot as $p {
    state $p_last = 0 min -40 max 60;
    on read when target == $index and celsius > 60 reject "$p is flooded";
    on read set $p_last = celsius;
};
`;

test('check reports a member rule its guard does not route, once per member', async () => {
  await withProgram(PLOTS, async program => {
    const result = caveat(['check', program]);
    assert.equal(result.status, 0, result.stderr);
    const suggestion = '  If the rule is about the plot the event names, add the selection to its guard, such as `target == $index`. If it should run for every plot on each `read`, put `# caveat check: allow unrouted-member-rule` on the line above it.';
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'frost.cav:8:5: warning C003 unrouted-member-rule: the rule on `read` for `north` runs whichever plot `target` names: its guard does not select one',
      suggestion,
      'frost.cav:8:5: warning C003 unrouted-member-rule: the rule on `read` for `south` runs whichever plot `target` names: its guard does not select one',
      suggestion,
      '2 warnings. A warning points at a pattern worth a second look; it is not an error.',
    ]);
    const json = caveat(['check', '--json', '--strict', program]);
    assert.equal(json.status, 1);
    const report = JSON.parse(json.stdout);
    assert.deepEqual(report.diagnostics.map(warning => [warning.code, warning.name, warning.severity, warning.line, warning.column, warning.related]),
      [['C003', 'unrouted-member-rule', 'warning', 8, 5, []], ['C003', 'unrouted-member-rule', 'warning', 8, 5, []]]);
    assert.match(report.diagnostics[1].message, /^the rule on `read` for `south` runs/);
    assert.equal(report.diagnostics[0].suggestion, suggestion.trim());
  });
  const allowed = PLOTS.replace('    on read set', '    # caveat check: allow unrouted-member-rule\n    on read set');
  await withProgram(allowed, async program => {
    const result = caveat(['check', '--strict', program]);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'frost.cav:9:5: allowed C003 unrouted-member-rule (an allow comment silences it)',
      'frost.cav:9:5: allowed C003 unrouted-member-rule (an allow comment silences it)',
      'frost.cav: no warnings.',
    ]);
  });
});

// North, which the zone block declares on line 5, comes before south, so
// `target` numbers south 3, and south's copy of line 11 compares it with
// `$index` 2.
const SHIFTED = `place field kind field;
entity east kind plot at field;
entity z kind zone at field;
for zone as $z {
    entity north kind plot at field;
};
entity south kind plot at field;
event read target kind plot;
for plot as $p {
    state $p_n = 0;
    on read when target == $index set $p_n = $p_n + 1;
};
`;

test('check reports a member rule whose $index the event numbers otherwise', async () => {
  const message = 'the rule on `read` for `south` runs when `target` names `north`, not `south`: `$index` is 2 in its copy, and `target` numbers `south` 3, because it also counts `north`, declared in a for block';
  const suggestion = 'If the rule is about the plot the event names, select it by name, such as `target == target.$p`, which names its own plot however the entities are counted. If comparing with `$index` is intended, put `# caveat check: allow shifted-member-index` on the line above it.';
  await withProgram(SHIFTED, async program => {
    const result = caveat(['check', program]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      `frost.cav:11:5: warning C004 shifted-member-index: ${message}`,
      `  ${suggestion}`,
      '  see line 5: where a for block declares `north`',
      '1 warning. A warning points at a pattern worth a second look; it is not an error.',
    ]);
    const json = caveat(['check', '--json', '--strict', program]);
    assert.equal(json.status, 1);
    const report = JSON.parse(json.stdout);
    assert.deepEqual(report.diagnostics, [{
      code: 'C004', name: 'shifted-member-index', severity: 'warning', line: 11, column: 5, message, suggestion,
      related: [{ line: 5, column: 5, note: 'where a for block declares `north`' }],
    }]);
    assert.deepEqual(report.suppressed, []);
  });
  const allowed = SHIFTED.replace('    on read', '    # caveat check: allow shifted-member-index\n    on read');
  await withProgram(allowed, async program => {
    const result = caveat(['check', '--strict', program]);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'frost.cav:12:5: allowed C004 shifted-member-index (an allow comment silences it)',
      'frost.cav: no warnings.',
    ]);
  });
  // Selected by name, the rule counts for south whatever number `target` gives it.
  await withProgram(SHIFTED.replace('target == $index', 'target == target.$p'), async program => {
    const result = caveat(['check', '--strict', program]);
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.stdout.trim(), 'frost.cav: no warnings.');
  });
  assert.deepEqual(real.check(SHIFTED).diagnostics.map(warning => [warning.code, warning.line]), [['C004', 11]]);
});

test('a program that does not load, or a bundle, is exit 2', async () => {
  await withProgram(`${FROST}on decide sample nowhere = 1 supports frost_risk;\n`, async program => {
    const text = caveat(['check', program]);
    assert.equal(text.status, 2);
    assert.match(text.stderr, /frost\.cav does not load: .*nowhere must name a declared reading stream/);
    const json = caveat(['check', '--json', program]);
    assert.equal(json.status, 2);
    const report = JSON.parse(json.stdout);
    assert.deepEqual([report.schema, report.loads], ['caveat-check/0.1', false]);
    assert.match(report.error, /nowhere must name a declared reading stream/);
  });
  await withProgram(`#caveat-bundle 1\n${FROST}`, async program => {
    const result = caveat(['check', program]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /is a bundle; check reads a single-file program/);
  });
  assert.equal(caveat(['check']).status, 2);
  assert.match(caveat(['validate', '--strict', path.join(kit, 'templates', 'umbrella.cav')]).stderr, /unknown option --strict for validate/);
});

test('the getting-started program checks clean', () => {
  const result = caveat(['check', path.join(kit, 'templates', 'umbrella.cav')]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'umbrella.cav: no warnings.');
});

test('runtime.check returns the report and throws a load error as open does', () => {
  assert.equal(real.check(FROST).diagnostics.length, 2);
  assert.throws(() => real.check('event;'), error => error instanceof CaveatError && error.kind === 'load');
  // A runtime built before check says so rather than failing obscurely.
  class Older { constructor(source) { this.inner = new Real(source); } }
  assert.throws(() => createRuntime(Older).check(FROST), /this runtime build has no check/);
});

// Check reads no bundle, so runtime.check refuses one first, as the command
// and the runtime do, without restoring its save: a save a release wrote of
// a bundle whose module's hold the releases read two ways would otherwise
// ask for a module binding reading check does not take (D097).
test('runtime.check refuses a bundle before restoring its save', async () => {
  const fixture = name => readFile(new URL(`../../runtime/tests/fixtures/module-bindings/${name}`, import.meta.url), 'utf8');
  const notBundle = error => error instanceof CaveatError && error.kind === 'load' && /single-file program, not a bundle/.test(error.message);
  const collision = await fixture('collision.bundle');
  const initial = await fixture('collision-v1.4.1-initial.json');
  assert.throws(() => real.restore(collision, initial), /supply moduleBindings/);
  for (const [bundle, saved] of [
    ['collision.bundle', 'collision-v1.4.1-initial.json'],
    // Only 1.2.0 to 1.4.1 loaded this one; a fresh session does not.
    ['legacy-only.bundle', 'legacy-only-v1.4.1-state.json'],
  ]) {
    const source = await fixture(bundle);
    const save = await fixture(saved);
    assert.throws(() => real.check(source, { records: true, save }), notBundle, bundle);
    assert.throws(() => real.check(source, { records: true, save: '{}' }), notBundle, bundle);
    assert.throws(() => real.check(source), notBundle, bundle);
  }
});

// Issue #219: a rewrite left `b` behind. C007 is reported only when asked
// for, so a program that checked clean on 1.0 still does.
const LEFTOVER = `claim a;
claim b;
evidence e from "x";
event go;
on go reveal e supports a;
`;

test('--unused reports a declaration nothing else names; plain check does not', async () => {
  await withProgram(LEFTOVER, async program => {
    const plain = caveat(['check', '--strict', program]);
    assert.equal(plain.status, 0, plain.stdout);
    assert.equal(plain.stdout.trim(), 'frost.cav: no warnings.');
    const unused = caveat(['check', '--unused', program]);
    assert.equal(unused.status, 0, unused.stderr);
    const lines = unused.stdout.trim().split('\n');
    assert.match(lines[0], /^frost\.cav:2:1: warning C007 unused-declaration: the claim `b` is declared, and nothing else in the program names it/);
    assert.equal(lines.at(-1), '1 warning. A warning points at a pattern worth a second look; it is not an error.');
    const json = caveat(['check', '--json', '--strict', '--unused', program]);
    assert.equal(json.status, 1);
    assert.deepEqual(JSON.parse(json.stdout).diagnostics.map(warning => [warning.code, warning.name, warning.line]),
      [['C007', 'unused-declaration', 2]]);
  });
  assert.deepEqual(real.check(LEFTOVER).diagnostics, []);
  assert.deepEqual(real.check(LEFTOVER, { unused: true }).diagnostics.map(warning => warning.code), ['C007']);
  class Older { constructor(source) { this.inner = new Real(source); } static check(source) { return Real.check(source); } }
  assert.deepEqual(createRuntime(Older).check(LEFTOVER).diagnostics, []);
  assert.throws(() => createRuntime(Older).check(LEFTOVER, { unused: true }), /predates caveat check --unused/);
});

// D015 (spec/caveat-caveat-sources-0.1.md): `after` is set under
// committed(trust), whose basis lists `e`, and `flag` qualifies `e`.
const RECORDS = `caveat flaky consequence material;
evidence e from "tool";
event report;
event flag;
event decide;
event late;
on report reveal e;
state v = 0;
on report set v = qualified(1, e);
on flag qualify e with flaky;
on decide commit trust because enough using v;
state after = 0;
on late when committed(trust) set after = 1;
bind view.after = after;
`;

// A 1.1 save after `late`, with flaky taken out of after's lineage: what a
// 1.0.x runtime saved for it.
function savedByOnePointZero() {
  const session = real.open(RECORDS);
  for (const event of ['report', 'decide', 'flag', 'late']) assert.equal(session.dispatch(event).outcome, 'accepted');
  assert.deepEqual(session.snapshot().qualified_values.after.provenance.caveats, ['flaky']);
  const save = JSON.parse(session.save());
  session.close();
  for (const part of ['lineage', 'grounds']) {
    const provenance = save.states.after[part];
    if (!provenance?.caveats) continue;
    provenance.caveats = provenance.caveats.filter(caveat => caveat !== 'flaky');
    if (provenance.caveats.length === 0) delete provenance.caveats;
  }
  return JSON.stringify(save);
}

test('--records reports reads of a decision record; --save the values a save holds without the caveat', async () => {
  await withProgram(RECORDS, async program => {
    const plain = caveat(['check', '--strict', program]);
    assert.equal(plain.status, 0, plain.stdout);
    assert.equal(plain.stdout.trim(), 'frost.cav: no warnings.');

    const records = caveat(['check', '--records', program]);
    assert.equal(records.status, 0, records.stderr);
    assert.match(records.stdout, /^frost\.cav:13:1: warning C008 record-reads-late-caveat: this rule reads the record of `trust` through `committed\(trust\)`/);

    const directory = path.dirname(program);
    const old = path.join(directory, 'old.save.json');
    await writeFile(old, savedByOnePointZero());
    const json = caveat(['check', '--json', '--strict', '--records', '--save', old, program]);
    assert.equal(json.status, 1, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.schema, 'caveat-check/0.1');
    assert.deepEqual(report.diagnostics.map(warning => [warning.code, warning.name, warning.line]),
      [['C009', 'save-lacks-late-caveat', 12], ['C008', 'record-reads-late-caveat', 13], ['C009', 'save-lacks-late-caveat', 14]]);
    assert.match(report.diagnostics[0].message, /the state `after` without `flaky`, which qualifies `e`/);
    assert.deepEqual(report.diagnostics[0].related, [{ line: 10, column: 1, note: '`qualify e with flaky`' }]);

    // A save this runtime wrote holds no such value.
    const session = real.open(RECORDS);
    for (const event of ['report', 'decide', 'flag', 'late']) session.dispatch(event);
    const current = path.join(directory, 'current.save.json');
    await writeFile(current, session.save());
    session.close();
    const clean = caveat(['check', '--json', '--records', '--save', current, program]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).diagnostics.map(warning => warning.code), ['C008']);

    // --save is read with --records, and a save must restore.
    const alone = caveat(['check', '--save', old, program]);
    assert.equal(alone.status, 2);
    assert.match(alone.stderr, /--save is read with --records/);
    const broken = path.join(directory, 'broken.save.json');
    await writeFile(broken, '{}');
    const refused = caveat(['check', '--records', '--save', broken, program]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /broken\.save\.json does not restore with .*frost\.cav: cannot restore save/);
    const refusedJson = JSON.parse(caveat(['check', '--json', '--records', '--save', broken, program]).stdout);
    assert.equal(refusedJson.loads, true);
    assert.match(refusedJson.error, /cannot restore save/);
  });

  // From a script.
  assert.deepEqual(real.check(RECORDS).diagnostics, []);
  assert.deepEqual(real.check(RECORDS, { records: true }).diagnostics.map(warning => warning.code), ['C008']);
  assert.deepEqual(real.check(RECORDS, { records: true, save: savedByOnePointZero() }).diagnostics.map(warning => warning.code),
    ['C009', 'C008', 'C009']);
  assert.throws(() => real.check(RECORDS, { save: savedByOnePointZero() }), /a save is checked with records: true/);
  assert.throws(() => real.check(RECORDS, { records: true, save: '{}' }),
    error => error instanceof CaveatError && error.kind === 'restore');
  assert.throws(() => real.check('state', { records: true, save: '{}' }),
    error => error instanceof CaveatError && error.kind === 'load');
  class Older { constructor(source) { this.inner = new Real(source); } static check(source) { return Real.check(source); } }
  assert.throws(() => createRuntime(Older).check(RECORDS, { records: true }), /predates caveat check --records/);
});

// A commit on a study the program can retract, with no guard and no
// reopening (spec/caveat-check-0.1.md, C010 and C011).
const WITHDRAWALS = `claim harms;
evidence study from "a registry study";
evidence retraction from "the study's retraction";
state study_ok = 0;
decisions conclude limit 2;
event published;
event decide;
event retracted;
on published reveal study supports harms;
on published set study_ok = qualified(1, study);
on decide commit conclude because enough using study_ok;
on retracted reveal retraction;
on retracted withdraw study because retraction;
`;

test('--withdrawals reports a commit on a withdrawable source and a decision no withdrawal reopens', async () => {
  await withProgram(WITHDRAWALS, async program => {
    const plain = caveat(['check', '--strict', program]);
    assert.equal(plain.status, 0, plain.stdout);
    assert.equal(plain.stdout.trim(), 'frost.cav: no warnings.');

    const json = caveat(['check', '--json', '--strict', '--withdrawals', program]);
    assert.equal(json.status, 1, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.deepEqual(report.diagnostics.map(warning => [warning.code, warning.name, warning.line]),
      [['C011', 'withdrawal-not-reopened', 5], ['C010', 'commit-on-withdrawable', 11]]);
    assert.deepEqual(report.diagnostics[1].related, [{ line: 13, column: 1, note: '`study` is withdrawn here' }]);
    const text = caveat(['check', '--withdrawals', program]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /frost\.cav:11:1: warning C010 commit-on-withdrawable: this commit of `conclude` on `decide` reads `study`/);
  });
  assert.deepEqual(real.check(WITHDRAWALS).diagnostics, []);
  assert.deepEqual(real.check(WITHDRAWALS, { withdrawals: true }).diagnostics.map(warning => warning.code), ['C011', 'C010']);
  const fixed = WITHDRAWALS
    .replace('on decide commit', 'on decide when withdrawn(study) reject "Retracted.";\non decide commit')
    + 'on retracted when committed(conclude) and not reopened(conclude) and rests_on_withdrawn(conclude) reopen conclude because retraction;\n';
  assert.deepEqual(real.check(fixed, { withdrawals: true }).diagnostics, []);
  class Older { constructor(source) { this.inner = new Real(source); } static check(source) { return Real.check(source); } }
  assert.throws(() => createRuntime(Older).check(WITHDRAWALS, { withdrawals: true }), /predates caveat check --withdrawals/);
});

// caveat test checks each program first (rc.15): round 7's C2 and C3 authors
// met this binding only when it won at dispatch, as ungrounded_citation.
test('caveat test prints check warnings with the run and still runs', async () => {
  const source = `state seen = 0;
state other = 0;
event read celsius min -40 max 60;
on read set seen = seen + 1;
bind ui.text = "seen often" when seen > 5 because other;
`;
  const scenarios = { schema: 'caveat-scenarios/0.1', source: 'glow.cav',
    scenarios: [{ id: 'S1', title: 'one reading', steps: [{ send: 'read', payload: { celsius: 3 } }] }] };
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-test-check-'));
  try {
    await writeFile(path.join(directory, 'glow.cav'), source);
    const file = path.join(directory, 'glow.scenarios.json');
    await writeFile(file, JSON.stringify(scenarios));
    const text = caveat(['test', file]);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    const lines = text.stdout.split('\n');
    assert.match(lines[0], /^glow\.cav:5:1: warning C006 citation-unreachable: `ui\.text` cites `other`, which its value and condition never read/);
    assert.ok(lines.findIndex(line => line.startsWith('PASS S1')) > 0, 'the warning prints before the scenarios run');
    const json = caveat(['test', '--json', file]);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.passed, 1);
    assert.deepEqual(report.files[0].check['glow.cav'].diagnostics.map(warning => [warning.code, warning.line]), [['C006', 5]]);
    assert.deepEqual(report.files[0].check['glow.cav'].suppressed, []);

    await writeFile(path.join(directory, 'glow.cav'), source.replace('bind ui.text', '# caveat check: allow C006\nbind ui.text'));
    const allowed = caveat(['test', file]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /^glow\.cav:6:1: allowed C006 citation-unreachable/m);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Found by the Primeagen test: a misspelled commit target ran as a plain
// commitment and every check stayed quiet.
test('--names reports a commit that misspells a decision series, and only when asked', async () => {
  const source = `claim rain_likely;
evidence forecast from "the morning forecast";
readings rain_chance from forecast limit 4;
decisions umbrella limit 4;
event read_forecast chance min 0 max 100;
on read_forecast sample rain_chance = chance supports rain_likely;
on read_forecast when latest(rain_chance) >= 50 and not committed(umbrella)
  commit umbrela because enough using latest(rain_chance);
`;
  const runtime = real;
  assert.deepEqual(runtime.check(source).diagnostics, []);
  assert.deepEqual(runtime.check(source, { names: true }).diagnostics.map(item => [item.code, item.line]), [['C012', 7]]);
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-check-names-'));
  try {
    const file = path.join(directory, 'umbrella.cav');
    await writeFile(file, source);
    const plain = caveat(['check', '--strict', file]);
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    const named = caveat(['check', '--strict', '--names', file]);
    assert.equal(named.status, 1, named.stderr);
    assert.match(named.stdout, /C012 near-miss-commitment: `commit umbrela`/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Caveat 2.0 preparation: what a program leaves unsaid that Caveat 2's
// defaults decide otherwise (spec/caveat-defaults-0.1.md). Asked for, so
// check, test and --strict keep their output and exit statuses in 1.x.
const UNSAID = `claim refund_warranted;
evidence order_record from "the order system";
evidence desk_note from "a note from the desk";
readings quoted from order_record limit 4;
readings noted from desk_note limit 4;
decisions payout limit 1 irreversible;
state owed = 0 min 0 max 500;
event quote amount min 0 max 500, desk min 0 max 3;
event recount amount min 0 max 500, desk min 0 max 3;
event pay;
on quote when desk == 1 sample quoted = amount supports refund_warranted;
on quote when desk == 2 sample noted = amount supports refund_warranted;
on quote when has_sample(quoted) and has_sample(noted)
  set owed = min(latest(quoted), latest(noted));
on recount when desk == 1 sample quoted = amount supports refund_warranted;
on pay when owed > 0 commit payout because enough using owed;
`;

test('--caveat-2 reports what the program leaves unsaid that Caveat 2 decides otherwise, and only when asked', async () => {
  assert.deepEqual(real.check(UNSAID).diagnostics, []);
  const asked = real.check(UNSAID, { caveat2: true });
  assert.deepEqual(asked.diagnostics.map(warning => [warning.code, warning.name, warning.line, warning.column]), [
    ['C015', 'caveat-2-irreversible-lineage', 6, 1],
    ['C014', 'caveat-2-routed-work', 8, 1],
    ['C016', 'caveat-2-min-max', 13, 1],
  ]);
  assert.deepEqual(asked.diagnostics[1].related, [{ line: 9, column: 1, note: "the rule on `recount` starts with a route on the event's `desk`" }]);
  assert.deepEqual(asked.suppressed, []);
  await withProgram(UNSAID, async program => {
    const plain = caveat(['check', '--strict', program]);
    assert.equal(plain.status, 0, plain.stdout);
    assert.equal(plain.stdout.trim(), 'frost.cav: no warnings.');

    const json = caveat(['check', '--json', '--strict', '--caveat-2', program]);
    assert.equal(json.status, 1, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).diagnostics, asked.diagnostics);
    const text = caveat(['check', '--caveat-2', program]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^frost\.cav:6:1: warning C015 caveat-2-irreversible-lineage: the irreversible series `payout` is declared without `strict`: under Caveat 2's defaults a commit of it reads its whole lineage/m);
    assert.match(text.stdout, /^frost\.cav:8:1: warning C014 caveat-2-routed-work: 2 of the 3 rules on `quote` start with a route, a guard that first compares the event's `desk` with a fixed value, as do rules on 1 other event, and the program does not declare `work skips other routes;`/m);
    assert.match(text.stdout, /^ {2}see line 9: the rule on `recount` starts with a route on the event's `desk`$/m);
    assert.match(text.stdout, /^frost\.cav:13:1: warning C016 caveat-2-min-max: this statement calls `min` outside a function body: under Caveat 2's defaults the call rests on the argument it returns/m);
    assert.match(text.stdout, /^3 warnings\. /m);
    // The other commands do not take the flag.
    const elsewhere = caveat(['validate', '--caveat-2', program]);
    assert.equal(elsewhere.status, 2);
    assert.match(elsewhere.stderr, /unknown option --caveat-2 for validate/);
  });

  // Each opt-in line says in the source what Caveat 2 decides, and takes its
  // warning away: such a program reads the same under either defaults.
  const strict = UNSAID.replace('limit 1 irreversible;', 'limit 1 irreversible strict;');
  const chosen = UNSAID.replace('min(latest(quoted), latest(noted))', 'lowest(latest(quoted), latest(noted))');
  const codes = source => real.check(source, { caveat2: true }).diagnostics.map(warning => warning.code);
  assert.deepEqual(codes(`work skips other routes;\n${UNSAID}`), ['C015', 'C016']);
  assert.deepEqual(codes(strict), ['C014', 'C016']);
  assert.deepEqual(codes(chosen), ['C015', 'C014']);
  assert.deepEqual(codes(UNSAID.replace('min(latest(quoted), latest(noted))', 'if(latest(quoted) < latest(noted), latest(quoted), latest(noted))')), ['C015', 'C014']);
  const said = `work skips other routes;\n${strict.replace('min(latest(quoted), latest(noted))', 'lowest(latest(quoted), latest(noted))')}`;
  assert.deepEqual(real.check(said, { caveat2: true }), real.check(said));
  assert.deepEqual(codes(said), []);

  // One that was weighed is allowed where it stands, by code or by name.
  const allowed = UNSAID.replace('decisions payout', '# caveat check: allow C015\ndecisions payout')
    .replace('event quote', '# caveat check: allow caveat-2-routed-work\nevent quote');
  const report = real.check(allowed, { caveat2: true });
  assert.deepEqual(report.diagnostics.map(warning => warning.code), ['C016']);
  assert.deepEqual(report.suppressed.map(warning => warning.code), ['C015', 'C014']);
  assert.deepEqual(real.check(allowed).suppressed, []);

  // With the other checks asked for, each adds its own.
  assert.deepEqual(real.check(UNSAID, { caveat2: true, unused: true, names: true, withdrawals: true, records: true }).diagnostics
    .filter(warning => ['C014', 'C015', 'C016'].includes(warning.code)).map(warning => warning.code), ['C015', 'C014', 'C016']);

  class Older { constructor(source) { this.inner = new Real(source); } static check(source) { return Real.check(source); } }
  assert.throws(() => createRuntime(Older).check(UNSAID, { caveat2: true }), /predates caveat check --caveat-2/);
});

// The three warnings say what the runtime decides when it loads the program:
// a session's answer about its defaults (`session.defaults`) names Caveat 2's
// only for a program that gets one of them, under a runtime that opens one
// under Caveat 2's defaults. In 1.x every session answers 1.
test('a program --caveat-2 says nothing about is one both defaults read alike', () => {
  const said = `work skips other routes;\n${UNSAID.replace('limit 1 irreversible;', 'limit 1 irreversible strict;').replace('min(latest(quoted), latest(noted))', 'lowest(latest(quoted), latest(noted))')}`;
  for (const [source, noted] of [[UNSAID, true], [said, false]]) {
    assert.equal(real.check(source, { caveat2: true }).diagnostics.length > 0, noted);
    const session = real.open(source);
    try {
      assert.equal(session.defaults, real.defaults === 2 && noted ? 2 : 1);
    } finally { session.close(); }
  }
});

// Check 0.1 shows a program and what `--caveat-2` prints for it. The example
// is read from the specification and checked here, so what the text shows is
// what the runtime says.
test('the specification\'s --caveat-2 example reports what it shows', async () => {
  const spec = await readFile(new URL('../../spec/caveat-check-0.1.md', import.meta.url), 'utf8');
  const section = spec.slice(spec.indexOf('### C014 `caveat-2-routed-work`'), spec.indexOf('## Allowing a pattern on purpose'));
  const source = /```caveat\n([\s\S]*?)```/.exec(section)[1];
  const shown = /```text\n([\s\S]*?)```/.exec(section)[1].trim().split('\n');
  assert.deepEqual(real.check(source).diagnostics, []);
  const report = real.check(source, { caveat2: true });
  assert.deepEqual(report.diagnostics.map(warning =>
    `refund.cav:${warning.line}:${warning.column}: warning ${warning.code} ${warning.name}: ${warning.message}`), shown);
  // The table's third column names what removes each warning.
  const said = `work skips other routes;\n${source.replace('limit 1 irreversible;', 'limit 1 irreversible strict;').replace('min(latest(quoted), latest(noted))', 'lowest(latest(quoted), latest(noted))')}`;
  assert.deepEqual(real.check(said, { caveat2: true }).diagnostics, []);
  // The allow comment the section shows silences the warning it names.
  const allowed = source.replace('decisions payout', '# caveat check: allow caveat-2-irreversible-lineage\ndecisions payout');
  const weighed = real.check(allowed, { caveat2: true });
  assert.deepEqual(weighed.diagnostics.map(warning => warning.code), ['C014', 'C016']);
  assert.deepEqual(weighed.suppressed.map(warning => warning.code), ['C015']);
});
