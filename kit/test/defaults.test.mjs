// Asking for the defaults a session reads its program under
// (spec/caveat-defaults-0.1.md, "Asking for the defaults"): runtime.open's
// option, runtime.defaults, session.defaults, withDefaults and the command
// line's --defaults.
//
// Each test says what holds in every release, or says it by the defaults the
// runtime opens a session under (`real.defaults`: 1 in every 1.x release, 2
// from 2.0.0), so nothing here is edited when those change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CaveatError, createRuntime, withDefaults } from '../lib/session.mjs';
import { carrySave } from '../lib/saves.mjs';
import { runScenarioFile } from '../lib/scenarios.mjs';
import { createServer } from '../lib/serve.mjs';
import { memoryStore, openHost } from '../lib/starter.mjs';
import { real, scenarioFile, sourceReader, thermostat } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));

// A payout that cannot be taken back, behind a gate that counts the
// customer's own email. Caveat 1's defaults accept it: its grounds carry no
// caveat. Caveat 2's read its whole lineage, find the email's caveat behind
// the gate and refuse it (spec/caveat-strict-irreversible-0.1.md). So the two
// read this program differently, and a save under Caveat 2's names them.
const payout = series => `claim refund_warranted;
evidence customer_email from "the customer's own email";
caveat self_reported consequence material;
self_reported qualifies customer_email;
decisions payout limit 1 ${series};
state support = 0 min 0 max 10;
event read_email;
event pay;
on read_email reveal customer_email supports refund_warranted;
on read_email set support = support + qualified(3, customer_email);
on pay when support >= 3 commit payout because enough using 40;
`;
const PAYOUT = payout('irreversible');
// The same with the opt-in, which both defaults read alike.
const STRICT = payout('irreversible strict');
// The record of a session a 1.x release ran: both events accepted.
const RECORD = [{ event: 'read_email' }, { event: 'pay' }];
const RECORD_TEXT = `${RECORD.map(event => JSON.stringify(event)).join('\n')}\n`;
const REFUSED = { outcome: 'rejected', origin: 'evaluation', code: 'caveated_irreversible' };
const MARKER = '"defaults":"2"';

// What each event of the record came to: 'accepted', or where it was refused.
function sendRecord(session) {
  return RECORD.map(({ event }) => {
    const { outcome, origin, code } = session.dispatch(event, {});
    return outcome === 'accepted' ? outcome : { outcome, origin, code };
  });
}

// The state save and both replay saves.
const forms = session => [session.save(), session.save({ compact: true }), session.save({ compact: true, positional: true })];

// The decisions a snapshot holds: payout@1 once the payout is committed.
const committed = snapshot => snapshot.commitments.map(commitment => commitment.action);

// What a session under the runtime's own defaults makes of the record.
const OWN = real.defaults === 1 ? ['accepted', 'accepted'] : ['accepted', REFUSED];

// A stand-in bridge isolates the option's contract from the compiler.
function recordingRuntime({ older = false, fail = null, fresh = 1, named = 1 } = {}) {
  const calls = [];
  class Bridge {
    constructor(source) { calls.push(['new', source]); }
    static open_options(...args) {
      calls.push(['open_options', ...args]);
      if (fail) throw fail;
      return Object.create(Bridge.prototype);
    }
    static fresh_defaults() { return fresh; }
    static restore(...args) { calls.push(['restore', ...args]); return Object.create(Bridge.prototype); }
    defaults() { calls.push(['defaults']); return named; }
    free() { calls.push(['free']); }
  }
  if (older) {
    delete Bridge.open_options;
    delete Bridge.fresh_defaults;
    delete Bridge.prototype.defaults;
  }
  return { runtime: createRuntime(Bridge), calls };
}

test('open forwards the defaults a host asks for', () => {
  for (const defaults of [1, 2]) {
    const { runtime, calls } = recordingRuntime({ fresh: 2 });
    const session = runtime.open('exact source\r\n', { defaults });
    assert.deepEqual(calls, [['open_options', 'exact source\r\n', JSON.stringify({ defaults })]]);
    assert.equal(runtime.openSessions, 1);
    session.close();
    assert.equal(runtime.openSessions, 0);
    assert.deepEqual(calls.at(-1), ['free']);
  }
});

test('open without a choice keeps the ordinary path', () => {
  for (const options of [undefined, {}, { defaults: undefined }, Object.create(null)]) {
    const { runtime, calls } = recordingRuntime();
    runtime.open('source', options).close();
    assert.deepEqual(calls, [['new', 'source'], ['free']]);
  }
});

test('invalid open options fail before entering the runtime', () => {
  const bad = [null, true, 1, '1', [], new Date(), () => {},
    { defaults: null }, { defaults: false }, { defaults: '1' }, { defaults: 0 }, { defaults: 3 },
    { defaults: 1.5 }, { defaults: -1 }, { defaults: [1] },
    { unknown: true }, { defaults: 1, typo: true }, { moduleBindings: 'scoped' },
    { [Symbol('choice')]: 1 }, Object.create({ defaults: 1 })];
  for (const options of bad) {
    const { runtime, calls } = recordingRuntime();
    assert.throws(() => runtime.open('source', options), TypeError);
    assert.deepEqual(calls, []);
    assert.equal(runtime.openSessions, 0);
  }
});

test('a runtime that predates the choice has Caveat 1\'s defaults and no others', () => {
  const { runtime, calls } = recordingRuntime({ older: true });
  assert.equal(runtime.defaults, 1);
  // Asked for the only defaults it has, it opens as it always did.
  const session = runtime.open('source', { defaults: 1 });
  assert.deepEqual(calls, [['new', 'source']]);
  assert.equal(session.defaults, 1);
  session.close();
  assert.throws(() => session.defaults, error => error instanceof CaveatError && error.kind === 'closed');
  // It cannot silently ignore a request for later ones.
  calls.length = 0;
  assert.throws(() => runtime.open('source', { defaults: 2 }),
    error => error instanceof CaveatError && error.kind === 'load' && /open_options/.test(error.message));
  assert.deepEqual(calls, []);
  assert.equal(runtime.openSessions, 0);
});

test('a refused choice is a load error and opens no session', () => {
  const { runtime } = recordingRuntime({ fail: "cannot open a session under Caveat 2's defaults" });
  assert.throws(() => runtime.open('source', { defaults: 2 }),
    error => error instanceof CaveatError && error.kind === 'load' && /Caveat 2's defaults/.test(error.message));
  assert.equal(runtime.trapped, false);
  assert.equal(runtime.openSessions, 0);
});

test('a trap in the options bridge invalidates its runtime just like an ordinary open', () => {
  const { runtime } = recordingRuntime({ fail: new WebAssembly.RuntimeError('unreachable') });
  assert.throws(() => runtime.open('source', { defaults: 1 }), error => error instanceof CaveatError && error.kind === 'fatal');
  assert.equal(runtime.trapped, true);
  assert.throws(() => runtime.open('source'), error => error.kind === 'fatal');
  assert.equal(runtime.openSessions, 0);
});

test('the runtime and each session say their defaults as the bridge has them', () => {
  for (const [fresh, named] of [[1, 1], [2, 1], [2, 2]]) {
    const { runtime, calls } = recordingRuntime({ fresh, named });
    assert.equal(runtime.defaults, fresh);
    const session = runtime.open('source');
    assert.equal(session.defaults, named);
    assert.deepEqual(calls, [['new', 'source'], ['defaults']]);
    const restored = runtime.restore('source', 'save');
    assert.equal(restored.defaults, named);
    session.close();
    restored.close();
    assert.throws(() => session.defaults, error => error instanceof CaveatError && error.kind === 'closed');
  }
});

test('withDefaults asks for its defaults wherever the caller names none', () => {
  const { runtime, calls } = recordingRuntime({ fresh: 2 });
  const first = withDefaults(runtime, 1);
  assert.equal(first.defaults, 1);
  assert.equal(runtime.defaults, 2);
  for (const options of [undefined, {}, { defaults: undefined }]) {
    calls.length = 0;
    first.open('source', options).close();
    assert.deepEqual(calls, [['open_options', 'source', '{"defaults":1}'], ['free']]);
  }
  // A caller that names its own is given them.
  calls.length = 0;
  first.open('source', { defaults: 2 }).close();
  assert.deepEqual(calls, [['open_options', 'source', '{"defaults":2}'], ['free']]);
  // What is not a choice of defaults fails as it does on the runtime.
  for (const options of [null, 1, 'x', [], { typo: true }, { defaults: 3 }]) {
    calls.length = 0;
    assert.throws(() => first.open('source', options), TypeError);
    assert.deepEqual(calls, []);
  }
  // A restore reads under the defaults its save names: nothing is asked.
  calls.length = 0;
  first.restore('source', 'save').close();
  assert.deepEqual(calls, [['restore', 'source', 'save'], ['free']]);
  // A wrapper around a wrapper asks for its own.
  calls.length = 0;
  withDefaults(first, 2).open('source').close();
  assert.deepEqual(calls, [['open_options', 'source', '{"defaults":2}'], ['free']]);
});

test('withDefaults shares the runtime it wraps', () => {
  const { runtime } = recordingRuntime({ fail: new WebAssembly.RuntimeError('unreachable') });
  const wrapped = withDefaults(runtime, 1);
  assert.equal(wrapped.identity, runtime.identity);
  const restored = wrapped.restore('source', 'save');
  assert.equal(runtime.openSessions, 1);
  assert.equal(wrapped.openSessions, 1);
  assert.throws(() => wrapped.open('source'), error => error instanceof CaveatError && error.kind === 'fatal');
  assert.equal(runtime.trapped, true);
  assert.equal(wrapped.trapped, true);
  assert.equal(restored.state, 'open');
  assert.throws(() => restored.snapshot(), error => error.kind === 'fatal');
});

test('withDefaults refuses what is not a runtime or not a choice of defaults', () => {
  const { runtime } = recordingRuntime();
  for (const bad of [undefined, null, {}, { open: 'no' }]) assert.throws(() => withDefaults(bad, 1), TypeError);
  for (const bad of [undefined, null, 0, 3, '1', 1.5, true]) assert.throws(() => withDefaults(runtime, bad), TypeError);
});

test('the runtime opens a session under its own defaults and under no later ones', () => {
  assert.ok(real.defaults === 1 || real.defaults === 2);
  for (const source of [PAYOUT, STRICT, thermostat]) {
    for (const defaults of [1, 2]) {
      if (defaults <= real.defaults) {
        real.open(source, { defaults }).close();
        continue;
      }
      const before = real.openSessions;
      assert.throws(() => real.open(source, { defaults }), error => error instanceof CaveatError && error.kind === 'load'
        && error.message === `cannot open a session under Caveat ${defaults}'s defaults, which this release does not read a program under; open it with Caveat ${defaults}`);
      assert.equal(real.openSessions, before);
      assert.equal(real.trapped, false);
    }
  }
  // A program that does not load fails as it does unasked.
  let unasked;
  try { real.open('not a program'); } catch (error) { unasked = error; }
  assert.throws(() => real.open('not a program', { defaults: 1 }),
    error => error instanceof CaveatError && error.kind === 'load' && error.message === unasked.message);
});

test('asked for the runtime\'s own defaults, a session is the one open gives unasked', () => {
  for (const source of [PAYOUT, STRICT]) {
    const unasked = real.open(source);
    const asked = real.open(source, { defaults: real.defaults });
    try {
      assert.equal(asked.snapshotText(), unasked.snapshotText());
      assert.deepEqual(forms(asked), forms(unasked));
      assert.deepEqual(sendRecord(asked), sendRecord(unasked));
      assert.equal(asked.snapshotText(), unasked.snapshotText());
      assert.deepEqual(forms(asked), forms(unasked));
      assert.equal(asked.defaults, unasked.defaults);
    } finally { unasked.close(); asked.close(); }
  }
});

test('asked for Caveat 1\'s defaults, a session reads the program as a 1.x release does', () => {
  const session = real.open(PAYOUT, { defaults: 1 });
  try {
    assert.equal(session.defaults, 1);
    assert.deepEqual(sendRecord(session), ['accepted', 'accepted']);
    assert.deepEqual(committed(session.snapshot()), ['payout@1']);
    // Its saves name no defaults, so any release that restores them goes on
    // as 1.x read the program.
    for (const saved of forms(session)) {
      assert.equal(saved.includes('"defaults"'), false, saved);
      const restored = real.restore(PAYOUT, saved);
      try {
        assert.equal(restored.defaults, 1);
        assert.equal(restored.snapshotText(), session.snapshotText());
        assert.equal(restored.save(), session.save());
      } finally { restored.close(); }
    }
  } finally { session.close(); }
});

test('unasked, a session reads the program under the runtime\'s defaults', () => {
  const session = real.open(PAYOUT);
  try {
    assert.equal(session.defaults, real.defaults);
    assert.deepEqual(sendRecord(session), OWN);
    assert.deepEqual(committed(session.snapshot()), real.defaults === 1 ? ['payout@1'] : []);
    for (const saved of forms(session)) {
      // Only Caveat 2's defaults are named, and only for a program the two
      // read differently.
      assert.equal(saved.includes(MARKER), real.defaults === 2, saved);
      const restored = real.restore(PAYOUT, saved);
      try {
        assert.equal(restored.defaults, real.defaults);
        assert.equal(restored.save(), session.save());
      } finally { restored.close(); }
    }
  } finally { session.close(); }
});

test('a session of a program both defaults read alike names Caveat 1\'s', () => {
  for (const options of [undefined, { defaults: 1 }, { defaults: real.defaults }]) {
    const session = real.open(STRICT, options);
    try {
      assert.equal(session.defaults, 1);
      // The opt-in asks about the gate's caveat under either defaults.
      assert.deepEqual(sendRecord(session), ['accepted', REFUSED]);
      for (const saved of forms(session)) {
        assert.equal(saved.includes('"defaults"'), false, saved);
        const restored = real.restore(STRICT, saved);
        try { assert.equal(restored.defaults, 1); } finally { restored.close(); }
      }
    } finally { session.close(); }
  }
});

test('a session\'s defaults open a session that reads the program as it does', () => {
  for (const source of [PAYOUT, STRICT]) {
    for (const defaults of [1, 2].filter(number => number <= real.defaults)) {
      const session = real.open(source, { defaults });
      const again = real.open(source, { defaults: session.defaults });
      try {
        assert.equal(again.defaults, session.defaults);
        assert.deepEqual(sendRecord(again), sendRecord(session));
        assert.equal(again.snapshotText(), session.snapshotText());
        assert.deepEqual(forms(again), forms(session));
        // The answer is the same after a save and its restore.
        const restored = real.restore(source, session.save());
        try { assert.equal(restored.defaults, session.defaults); } finally { restored.close(); }
      } finally { session.close(); again.close(); }
    }
  }
});

test('withDefaults gives what opens its own sessions the defaults a host asks for', async () => {
  const first = withDefaults(real, 1);
  assert.equal(first.defaults, 1);
  assert.equal(first.identity, real.identity);

  // A scenario file: every step of the record is accepted.
  const doc = scenarioFile('payout.cav', RECORD.map(({ event }) => ({ send: event })));
  const readSource = sourceReader({ 'payout.cav': PAYOUT });
  const asked = await runScenarioFile(doc, { runtime: first, readSource });
  assert.equal(asked.failed, 0, JSON.stringify(asked.scenarios));
  const unasked = await runScenarioFile(doc, { runtime: real, readSource });
  assert.equal(unasked.failed, real.defaults === 1 ? 0 : 1, JSON.stringify(unasked.scenarios));

  // A save carried onto a changed program: its events are sent to a session
  // of the new source, which is opened as the host asks.
  const session = first.open(PAYOUT);
  assert.deepEqual(sendRecord(session), ['accepted', 'accepted']);
  const saved = session.save({ compact: true });
  session.close();
  const changed = `${PAYOUT}state visits = 0;\n`;
  const carried = carrySave(first, PAYOUT, saved, changed);
  try {
    assert.deepEqual(carried.conflicts, []);
    assert.equal(carried.session.defaults, 1);
    assert.deepEqual(committed(carried.session.snapshot()), ['payout@1']);
  } finally { carried.session.close(); }
  // Unasked, the new session has the runtime's own defaults, and reports
  // what it no longer accepts.
  const fresh = carrySave(real, PAYOUT, saved, changed);
  try {
    assert.equal(fresh.session.defaults, real.defaults);
    assert.deepEqual(fresh.conflicts.map(conflict => conflict.event), real.defaults === 1 ? [] : ['pay']);
  } finally { fresh.session.close(); }

  // A server and a host say their session's defaults, and a session that
  // goes on from a save keeps them whatever runtime restores it.
  const server = createServer({ runtime: first, source: PAYOUT });
  assert.equal(server.defaults, 1);
  for (const { event } of RECORD) assert.equal(server.handle(JSON.stringify({ op: 'dispatch', event })).response.outcome, 'accepted');
  const state = server.save().text;
  server.close();
  const resumed = createServer({ runtime: real, source: PAYOUT, restore: state });
  assert.equal(resumed.defaults, 1);
  resumed.close();
  const own = createServer({ runtime: real, source: PAYOUT });
  assert.equal(own.defaults, real.defaults);
  own.close();

  const store = memoryStore();
  const host = await openHost({ runtime: first, source: PAYOUT, store });
  assert.equal(host.defaults, 1);
  for (const { event } of RECORD) assert.equal((await host.send(event)).accepted, true);
  await host.close();
  assert.throws(() => host.defaults, error => error.kind === 'closed');
  const reopened = await openHost({ runtime: real, source: PAYOUT, store });
  assert.equal(reopened.defaults, 1);
  assert.deepEqual(committed(reopened.snapshot()), ['payout@1']);
  await reopened.close();
  const ownHost = await openHost({ runtime: real, source: PAYOUT, store: memoryStore() });
  assert.equal(ownHost.defaults, real.defaults);
  await ownHost.close();
});

// The record of a 1.x session, as files: payout.cav beside
// payout.events.jsonl, and a scenario file that expects every event accepted.
async function recordDirectory(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-defaults-'));
  try {
    const files = {
      directory,
      program: path.join(directory, 'payout.cav'),
      events: path.join(directory, 'payout.events.jsonl'),
      scenarios: path.join(directory, 'payout.scenarios.json'),
    };
    await writeFile(files.program, PAYOUT);
    await writeFile(files.events, RECORD_TEXT);
    await writeFile(files.scenarios, JSON.stringify(scenarioFile('payout.cav', RECORD.map(({ event }) => ({ send: event })))));
    return await run(files);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

const caveat = (args, input = '') => spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });

test('--defaults 1 reads a record as the 1.x release that accepted it did', async () => {
  await recordDirectory(async ({ directory, program, events, scenarios }) => {
    const accepted = report => report.events.map(event => event.outcome.outcome);
    const explained = caveat(['explain', '--defaults', '1', '--json', program, events]);
    assert.equal(explained.status, 0, explained.stderr);
    const explanation = JSON.parse(explained.stdout);
    assert.deepEqual(accepted(explanation), ['accepted', 'accepted']);
    assert.equal(explanation.decisions[0].current, 'payout@1');
    assert.deepEqual(explanation.decisions[0].revisions[0].retained, ['self_reported']);

    const dependents = caveat(['dependents', '--defaults', '1', '--json', program, 'customer_email', events]);
    assert.equal(dependents.status, 0, dependents.stderr);
    assert.deepEqual(accepted(JSON.parse(dependents.stdout)), ['accepted', 'accepted']);

    const undo = caveat(['undo-list', '--defaults', '1', '--json', program, events]);
    assert.equal(undo.status, 0, undo.stderr);
    assert.deepEqual(accepted(JSON.parse(undo.stdout)), ['accepted', 'accepted']);

    const review = caveat(['review', '--defaults', '1', '--json', program, 'payout@1', events]);
    assert.equal(review.status, 0, review.stderr);
    assert.deepEqual(JSON.parse(review.stdout).control, ['customer_email']);

    const found = caveat(['find', '--defaults', '1', '--json', directory, 'payout']);
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout).found.map(revision => revision.revision), ['payout@1']);

    const replayed = caveat(['replay', '--defaults', '1', program, events]);
    assert.equal(replayed.status, 0, replayed.stderr);
    const records = replayed.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(records.map(record => record.outcome ?? record.record), ['initial', 'accepted', 'accepted']);

    const tested = caveat(['test', '--defaults', '1', '--json', scenarios]);
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    assert.equal(JSON.parse(tested.stdout).failed, 0);

    // The flag may come anywhere among the arguments.
    const last = caveat(['explain', '--json', program, events, '--defaults', '1']);
    assert.equal(last.stdout, explained.stdout);
  });
});

test('without --defaults a command reads under the runtime\'s defaults, and naming those changes nothing', async () => {
  await recordDirectory(async ({ directory, program, events, scenarios }) => {
    const own = String(real.defaults);
    for (const args of [
      ['explain', '--json', program, events],
      ['dependents', '--json', program, 'customer_email', events],
      ['undo-list', '--json', program, events],
      ['find', '--json', directory, 'payout'],
      ['replay', program, events],
      ['test', '--json', scenarios],
    ]) {
      const unasked = caveat(args);
      const asked = caveat([args[0], '--defaults', own, ...args.slice(1)]);
      assert.equal(asked.status, unasked.status, args[0]);
      assert.equal(asked.stdout, unasked.stdout, args[0]);
      assert.equal(asked.stderr, unasked.stderr, args[0]);
    }
    const explanation = JSON.parse(caveat(['explain', '--json', program, events]).stdout);
    assert.deepEqual(explanation.events.map(event => event.outcome.outcome), OWN.map(outcome => outcome.outcome ?? outcome));
    assert.equal(caveat(['test', scenarios]).status, real.defaults === 1 ? 0 : 1);
    assert.equal(caveat(['review', '--json', program, 'payout@1', events]).status, real.defaults === 1 ? 0 : 2);
  });
});

test('--defaults needs 1 or 2 and belongs to the commands that open sessions', async () => {
  await recordDirectory(async ({ directory, program, events, scenarios }) => {
    for (const [args, expected] of [
      [['explain', program, events, '--defaults'], /--defaults needs 1 or 2/],
      [['explain', '--defaults', '3', program, events], /--defaults needs 1 or 2/],
      [['explain', '--defaults', '0', program, events], /--defaults needs 1 or 2/],
      [['explain', '--defaults', '01', program, events], /--defaults needs 1 or 2/],
      [['explain', '--defaults', 'one', program, events], /--defaults needs 1 or 2/],
      [['explain', '--defaults', '--json', program, events], /--defaults needs 1 or 2/],
      [['serve', '--defaults', 'latest', program], /--defaults needs 1 or 2/],
      [['run', '--defaults', '', '--store', directory, '--tasks', 'tasks.mjs', program], /--defaults needs 1 or 2/],
      [['validate', '--defaults', '1', program], /unknown option --defaults for validate/],
      [['check', '--defaults', '1', program], /unknown option --defaults for check/],
      [['types', '--defaults', '1', program], /unknown option --defaults for types/],
      [['doctor', '--defaults', '1'], /unknown option --defaults for doctor/],
      [['demo', '--defaults', '1', 'agent'], /unknown option --defaults for demo/],
      [['mcp', '--defaults', '1'], /unknown option --defaults for mcp/],
      [['init', '--defaults', '1', directory], /unknown option --defaults for init/],
      [['verify-try', '--defaults', '1', '--component', 'task.wasm', events], /unknown option --defaults for verify-try/],
      [['explain', '--default', '1', program, events], /unknown option --default for explain; did you mean --defaults\?/],
    ]) {
      const result = caveat(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, expected, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
    }
    assert.match(caveat(['help']).stdout, /--defaults <1\|2>/);
    assert.equal(caveat(['test', '--defaults', '1', scenarios]).status, 0);
  });
});

test('defaults later than the runtime opens under are refused before anything is read as them', { skip: real.defaults === 2 && 'this runtime opens a session under every defaults there are' }, async () => {
  await recordDirectory(async ({ directory, program, events, scenarios }) => {
    const later = String(real.defaults + 1);
    const message = `--defaults ${later}: this runtime reads a program under Caveat ${real.defaults}'s defaults and opens no session under Caveat ${later}'s\n`;
    for (const args of [
      ['explain', '--defaults', later, '--json', program, events],
      ['dependents', '--defaults', later, program, 'customer_email', events],
      ['undo-list', '--defaults', later, program, events],
      ['review', '--defaults', later, program, 'payout@1', events],
      ['review', '--defaults', later, '--all', directory],
      ['find', '--defaults', later, directory, 'payout'],
      ['replay', '--defaults', later, program, events],
      ['test', '--defaults', later, scenarios],
      ['serve', '--defaults', later, program],
    ]) {
      const result = caveat(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.equal(result.stderr, message, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
    }
    // run reports why it is not ready where its protocol does.
    const store = path.join(directory, 'store');
    const tasks = path.join(directory, 'tasks.mjs');
    await writeFile(tasks, 'export const agent = "runner";\nexport const tasks = [];\n');
    const run = caveat(['run', '--defaults', later, '--store', store, '--tasks', tasks, program]);
    assert.equal(run.status, 2, run.stderr);
    const ready = JSON.parse(run.stdout);
    assert.deepEqual([ready.ready, ready.error.kind], [false, 'runtime']);
    assert.equal(`${ready.error.message}\n`, message);
  });
});

test('caveat serve goes on from a state file and its log as the session that wrote them reads the program', async () => {
  await recordDirectory(async ({ directory, program }) => {
    const state = path.join(directory, 'payout.save');
    const log = path.join(directory, 'served.jsonl');
    const lines = (...requests) => `${requests.map(request => JSON.stringify(request)).join('\n')}\n`;
    // A session under Caveat 1's defaults accepts the payout and is saved.
    const first = caveat(['serve', '--defaults', '1', '--state', state, '--log', log, program], lines(
      { id: 1, op: 'dispatch', event: 'read_email' },
      { id: 2, op: 'dispatch', event: 'pay' },
      { id: 3, op: 'close' },
    ));
    assert.equal(first.status, 0, first.stderr);
    const [ready, ...responses] = first.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(ready.state, { path: state, restored: false });
    assert.deepEqual(responses.slice(0, 2).map(response => response.outcome), ['accepted', 'accepted']);
    assert.equal((await readFile(state, 'utf8')).includes('"defaults"'), false);
    assert.equal(await readFile(log, 'utf8'), RECORD.map(({ event }) => `${JSON.stringify({ event, payload: {} })}\n`).join(''));

    // Started again, with or without the flag, the server restores the
    // state and checks the log against it as that session read the program:
    // the state names no defaults, so it goes on under Caveat 1's.
    for (const flag of [[], ['--defaults', '1'], ['--defaults', String(real.defaults)]]) {
      const again = caveat(['serve', ...flag, '--state', state, '--log', log, program], lines(
        { id: 1, op: 'snapshot' },
        { id: 2, op: 'close' },
      ));
      assert.equal(again.status, 0, again.stdout + again.stderr);
      const [restored, snapshot] = again.stdout.trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(restored.state, { path: state, restored: true }, flag.join(' '));
      assert.deepEqual(restored.log, { path: log, events: 2 }, flag.join(' '));
      assert.equal(snapshot.snapshot.sequence, 2);
      assert.deepEqual(committed(snapshot.snapshot), ['payout@1']);
    }

    // The log alone is a record of events: sent again to a fresh session, it
    // is read under the defaults the command is asked for.
    const replayed = caveat(['serve', '--defaults', '1', '--log', log, program], lines({ id: 1, op: 'snapshot' }, { id: 2, op: 'close' }));
    assert.equal(replayed.status, 0, replayed.stdout + replayed.stderr);
    assert.deepEqual(committed(JSON.parse(replayed.stdout.trim().split('\n')[1]).snapshot), ['payout@1']);
    const unasked = caveat(['serve', '--log', log, program], lines({ id: 1, op: 'close' }));
    if (real.defaults === 1) assert.equal(unasked.status, 0, unasked.stdout + unasked.stderr);
    else {
      // A release that opens under Caveat 2's defaults refuses the payout,
      // and says which line of the log it does not accept.
      assert.equal(unasked.status, 2);
      const refused = JSON.parse(unasked.stdout);
      assert.deepEqual([refused.ready, refused.error.kind], [false, 'log']);
      assert.match(refused.error.message, /line 2 was not accepted on replay/);
    }
  });
});
