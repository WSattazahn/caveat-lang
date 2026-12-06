// caveat types and runtime.interface (spec/caveat-interface-0.1.md), run as a
// user runs them, and the declarations kit/type-tests compiles.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CaveatError } from '../lib/session.mjs';
import { INTERFACE_SCHEMA, declarations, pythonDeclarations, typed } from '../lib/types.mjs';
import { real, thermostat } from './helpers.mjs';
import { findPython } from './python.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(kit, 'bin', 'caveat.mjs');
const caveat = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', ...options });
const gauge = path.join(kit, 'type-tests', 'gauge.cav');

test('runtime.interface returns the program interface, and a load error as open does', () => {
  const programInterface = real.interface(thermostat);
  assert.equal(programInterface.schema, INTERFACE_SCHEMA);
  assert.ok(programInterface.events.some(event => event.name === 'read'));
  const broken = 'event poke;\nbind gauge.value = missing;\n';
  let opened;
  try { real.open(broken); } catch (error) { opened = error; }
  assert.throws(() => real.interface(broken), error => error instanceof CaveatError && error.kind === 'load' && error.message === opened.message);
  assert.throws(() => real.interface(7), TypeError);
});

test('caveat types prints the declarations kit/type-tests compiles', async () => {
  const result = caveat(['types', '--from', '../lib/types.mjs', gauge]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, await readFile(path.join(kit, 'type-tests', 'gauge.d.ts'), 'utf8'),
    'regenerate: node kit/bin/caveat.mjs types --from ../lib/types.mjs kit/type-tests/gauge.cav > kit/type-tests/gauge.d.ts');
  const plain = caveat(['types', gauge]);
  assert.match(plain.stdout, /^import type \{ TypedSession, TypedView \} from "caveat-lang\/types";$/m);
  assert.equal(plain.stdout.replace('"caveat-lang/types"', '"../lib/types.mjs"'), result.stdout);
});

test('the sender-aware TypeScript fixture comes from the CLI', async () => {
  const fixture = path.join(kit, 'type-tests', 'senders.cav');
  const result = caveat(['types', '--from', '../lib/types.mjs', fixture]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, await readFile(path.join(kit, 'type-tests', 'senders.d.ts'), 'utf8'),
    'regenerate: node kit/bin/caveat.mjs types --from ../lib/types.mjs kit/type-tests/senders.cav > kit/type-tests/senders.d.ts');
});

test('caveat types --json prints the interface itself', async () => {
  const result = caveat(['types', '--json', gauge]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), real.interface(await readFile(gauge, 'utf8')));
});

test('a program that does not load gets exit status 2 and no declarations', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-types-'));
  try {
    const program = path.join(directory, 'broken.cav');
    await writeFile(program, 'state level = 0;\n');
    const result = caveat(['types', program]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /broken\.cav does not load: reactive program must declare an event/);
  } finally { await rm(directory, { recursive: true, force: true }); }
  assert.equal(caveat(['types']).status, 2);
  assert.equal(caveat(['types', '--from']).status, 2);
});

test('declarations quote names that are not identifiers and refuse another schema', () => {
  const text = declarations({
    schema: INTERFACE_SCHEMA,
    events: [{ name: 'poke', parameters: [] }],
    states: [], cues: [], decisions: [], readings: [], evidence: [], caveats: [], claims: [],
    bindings: [{ target: 'cave', property: 'why.absorb', type: 'text', always: false }],
  }, { program: 'cave.cav' });
  assert.match(text, /^\/\/ Declarations for cave\.cav,/);
  assert.match(text, /^ {4}poke: Record<string, never>;$/m);
  assert.match(text, /^  senders: \{ \[K in keyof Program\['events'\]\]: \{ agent\?: undefined \} \};$/m);
  assert.match(text, /^ {4}cave: \{ "why\.absorb"\?: string \};$/m);
  assert.match(text, /^export type CueName = never;$/m);

  const withAgents = declarations({
    schema: INTERFACE_SCHEMA,
    events: [{ name: 'go', parameters: [] }, { name: 'note', parameters: [] }],
    agents: [{ name: 'ops', sends: ['go'] }, { name: 'payments', sends: ['go'] }, { name: 'reviewer', sends: [] }],
    states: [], cues: [], decisions: [], readings: [], evidence: [], caveats: [], claims: [], bindings: [],
  }, { program: 'agents.cav' });
  assert.match(withAgents, /^ {4}go: \{ agent: "ops" \| "payments" \};$/m);
  assert.match(withAgents, /^ {4}note: \{ agent\?: "ops" \| "payments" \| "reviewer" \| undefined \};$/m);
  assert.throws(() => declarations({ schema: 'caveat-check/0.1' }), /expected a caveat-interface\/0\.1 interface/);
});

test('typed returns the session itself', () => {
  const session = real.open(thermostat);
  assert.equal(typed(session), session);
  session.close();
});

test('caveat types --python prints the declarations kit/type-tests checks, and Python imports them cleanly', async () => {
  const result = caveat(['types', '--python', gauge]);
  assert.equal(result.status, 0, result.stderr);
  const expectedPath = path.join(kit, 'type-tests', 'gauge_types.py');
  assert.equal(result.stdout, await readFile(expectedPath, 'utf8'),
    'regenerate: node kit/bin/caveat.mjs types --python kit/type-tests/gauge.cav > kit/type-tests/gauge_types.py');

  // The generated module imports on CPython 3.9+ with standard library only.
  const [python, ...pyArgs] = findPython();
  const imported = spawnSync(python, [
    ...pyArgs, '-B', '-c',
    `import importlib.util
spec = importlib.util.spec_from_file_location("gauge_types", ${JSON.stringify(expectedPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
sentinel = object()
assert mod.typed(sentinel) is sentinel
assert set(mod.GaugeBindings.__required_keys__) == {"covered", "value"}
assert set(mod.GaugeBindings.__optional_keys__) == {"label"}
assert set(mod.PickPayload.__required_keys__) == {"bed", "size", "who"}
assert set(mod.DecidePayload.__required_keys__) == set()`,
  ], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
});

test('pythonDeclarations handles single events, agents, keywords, collisions and long lists', async () => {
  const [python, ...pyArgs] = findPython();
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-types-py-'));
  try {
    // Single-event program omits @overload so mypy accepts it.
    const single = pythonDeclarations(real.interface('event poke;'), { program: 'poke.cav' });
    assert.doesNotMatch(single, /@overload/);
    assert.doesNotMatch(single, /\boverload\b/);
    assert.match(single, /def dispatch\(\n {8}self,\n {8}event: Literal\["poke"\],/);

    // Agents narrow each event's agent parameter and omit NoReturn when all lists are populated.
    const withAgents = pythonDeclarations(real.interface(`
      claim ok;
      evidence e from "e";
      caveat c consequence low;
      readings r from e limit 2;
      decisions d limit 2;
      cue ping sound 440 0.1 0.5;
      state x = 0 min 0 max 10;
      agent reader sends read;
      agent controller sends decide;
      event read v min 0 max 10;
      event decide;
      event host_only;
      on read sample r = v supports ok;
      on read set x = v;
      on decide commit d because enough using latest(r);
      bind hud.x = x;
    `), { program: 'agents.cav' });
    assert.doesNotMatch(withAgents, /\bNoReturn\b/);
    assert.match(withAgents, /^AgentName = Literal\["controller", "reader"\]$/m);
    assert.match(withAgents, /event: Literal\["read"\],[\s\S]*?agent: Optional\[Literal\["reader"\]\] = None,/);
    assert.match(withAgents, /event: Literal\["host_only"\],[\s\S]*?agent: None = None,/);

    // Python keywords, non-identifiers, colliding PascalCase names and long lists stay valid Python.
    const weird = pythonDeclarations({
      schema: INTERFACE_SCHEMA,
      events: [
        { name: 'from', parameters: [{ name: 'class', type: 'id' }, { name: 'in', type: 'member', members: ['a', 'b'] }] },
        { name: 'a_b', parameters: [{ name: 'x', type: 'number', min: 0, max: 10 }] },
        { name: 'a__b', parameters: [{ name: 'y', type: 'number', min: 0, max: 10 }] },
      ],
      states: [], cues: [], decisions: [], readings: [], evidence: [], caveats: [], claims: [],
      bindings: [
        { target: 'cave', property: 'why.absorb', type: 'text', always: false },
        { target: 'from', property: 'ok', type: 'boolean', always: true },
        { target: 'from', property: 'def', type: 'number', always: false },
      ],
    }, { program: 'weird.cav' });
    assert.match(weird, /FromPayload = TypedDict\(/);
    assert.match(weird, /class ABPayload\(TypedDict\):/);
    assert.match(weird, /class ABPayload_2\(TypedDict\):/);
    assert.match(weird, /CaveBindings = TypedDict\(/);
    assert.match(weird, /"why\.absorb": str,/);
    assert.match(weird, /Bindings = TypedDict\(/);

    for (const [name, source] of [['single.py', single], ['agents.py', withAgents], ['weird.py', weird]]) {
      const file = path.join(directory, name);
      await writeFile(file, source);
      const checked = spawnSync(python, [
        ...pyArgs, '-B', '-c',
        `import importlib.util; s = importlib.util.spec_from_file_location("m", ${JSON.stringify(file)}); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); assert m.typed(1) == 1`,
      ], { encoding: 'utf8' });
      assert.equal(checked.status, 0, `${name}: ${checked.stderr}`);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }

  assert.throws(() => pythonDeclarations({ schema: 'caveat-check/0.1' }), /expected a caveat-interface\/0\.1 interface/);
});

test('caveat types --python rejects conflicting flags and unknown options', () => {
  for (const [args, expected] of [
    [['types', '--python', '--json', gauge], /--python and --json cannot be used together/],
    [['types', '--python', '--from', 'other', gauge], /--from is for TypeScript declarations, not --python/],
    [['validate', '--python', gauge], /unknown option --python for validate/],
  ]) {
    const result = caveat(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, expected, args.join(' '));
  }
});
