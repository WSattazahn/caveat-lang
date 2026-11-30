// caveat serve: one session behind a JSON-lines protocol. Requests that are
// malformed are answered and change nothing; a fatal outcome ends the server;
// save and restore round-trip; the process speaks the same protocol; with
// --state it keeps the session in a file across runs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultRuntimeDirectory } from '../lib/node.mjs';
import { createServer, SERVE_SCHEMA } from '../lib/serve.mjs';
import { HTTP_DEFAULT_DISABLED_OPS, startHttpServer } from '../lib/serve-http.mjs';
import { FATAL_EVENT, FATAL_MESSAGE, faultingRuntimeDirectory } from './fatal-fixture.mjs';
import { faulty, real, thermostat } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));

const bindingModule = 'module m;\nstate hold = 7;\nstate v = 0;\nfn add(a,b) = a+b;\nevent go;\non go set v = add( hold , because );\n';
const bindingRoot = 'use m;\nstate because = 3;\nstate hold = 11;\n';
const bindingSource = `#caveat-bundle 1\n#module m ${bindingModule.length}\n${bindingModule}#module main ${bindingRoot.length}\n${bindingRoot}`;
// Genuine identical initial save from v1.0.0 and v1.4.1: the next event
// computes 10 and 14 respectively, so the caller must identify its history.
const unmarkedBindingSave = '{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:8cb496ca5fa15ec4:195","source_sha256":"b8f3d86d72c1db1d3ca8ed50967eac9934a1fec07d855c87af7c02cd1890b138","sequence":0,"elapsed":0.0,"states":{},"graph":{}}';

function serve(runtime = real) {
  const server = createServer({ runtime, source: thermostat, program: 'thermostat.cav' });
  const send = request => server.handle(typeof request === 'string' ? request : JSON.stringify(request));
  return { server, send };
}

test('the server announces itself and answers dispatches with their outcomes', () => {
  const { server, send } = serve();
  assert.deepEqual({ ...server.ready, runtime: undefined }, { schema: SERVE_SCHEMA, ready: true, program: 'thermostat.cav', runtime: undefined });
  assert.equal(server.ready.runtime.reactiveWasmSha256, real.identity.reactiveWasmSha256);

  assert.deepEqual(send({ id: 'a', op: 'dispatch', event: 'read', payload: { value: 17 } }),
    { response: { id: 'a', ok: true, outcome: 'accepted', sequence: 1 }, exit: null, changed: true });
  const refused = send({ id: 2, op: 'dispatch', event: 'read', payload: { value: 9999 } }).response;
  assert.deepEqual([refused.ok, refused.outcome, refused.origin, refused.code, refused.sequence], [true, 'rejected', 'input', 'bound_exceeded', 1]);
  const withSnapshot = send({ id: 3, op: 'dispatch', event: 'read', payload: { value: 25 }, snapshot: true }).response;
  assert.equal(withSnapshot.snapshot.sequence, 2);
  assert.deepEqual(send({ id: 4, op: 'snapshot' }).response.snapshot, withSnapshot.snapshot);

  const explained = send({ id: 5, op: 'explain' }).response.report;
  assert.deepEqual(explained.events.map(entry => entry.outcome.outcome), ['accepted', 'rejected', 'accepted']);
  const report = send({ id: 6, op: 'dependents', of: 'temperature@1' }).response.report;
  assert.deepEqual(report.decisions.map(item => [item.id, item.basis]), [['heating@1', 'grounds'], ['heating@2', 'lineage']]);
  assert.deepEqual(send({ id: 7, op: 'close' }), { response: { id: 7, ok: true }, exit: 0, changed: false });
});

// Version Lab F309-F312, F338-F339: id_text of a number that is no handle
// refuses the event wherever it is read, and the server goes on. An id
// parameter sent as a number stays an input refusal (F339).
test('id_text of a non-handle is a refusal the server survives', () => {
  for (const [place, rule] of [
    ['guard', 'on run when id_text(value + 6) == "x" set value = 3;'],
    ['rule body', 'on run set shown = if(id_text(value + 6) == "x", 1, 2);'],
    ['binding', 'bind hud.label = id_text(value + 6) when value == 1;'],
  ]) {
    const source = `identifiers limit 4; state value = 0; state shown = 0; state head = 0;
      event run; event count; event pushed commit id;
      on run set value = 1; on count set value = value + 5; on pushed set head = commit;
      ${rule}`;
    const server = createServer({ runtime: real, source, program: 'f309.cav' });
    const send = request => server.handle(JSON.stringify(request));
    const before = send({ op: 'save' }).response.save;
    const { response, exit } = send({ id: 1, op: 'dispatch', event: 'run' });
    assert.equal(exit, null, place);
    assert.deepEqual([response.ok, response.outcome, response.origin, response.code, response.sequence],
      [true, 'rejected', 'evaluation', 'expression', 0], place);
    assert.match(response.message, /id_text: 7 is not the handle of an identifier$/, place);
    assert.equal(send({ op: 'save' }).response.save, before, place);
    const wrong = send({ id: 2, op: 'dispatch', event: 'pushed', payload: { commit: 1 } }).response;
    assert.deepEqual([wrong.ok, wrong.outcome, wrong.origin, wrong.code], [true, 'rejected', 'input', 'payload_invalid'], place);
    assert.deepEqual(send({ id: 3, op: 'dispatch', event: 'count' }).response,
      { id: 3, ok: true, outcome: 'accepted', sequence: 1 }, place);
  }
});

test('bad requests are answered as request errors and change nothing', () => {
  const { send } = serve();
  send({ op: 'dispatch', event: 'read', payload: { value: 17 } });
  const before = send({ op: 'save' }).response.save;
  const cases = [
    ['not json', null, /not JSON/],
    ['[1]', null, /must be a JSON object/],
    [{ id: 1, op: 'frobnicate' }, 1, /"op" must be one of/],
    [{ id: 2, op: 'dispatch', event: 'read', payload: { value: 17 }, extra: true }, 2, /dispatch has no field extra/],
    [{ id: 3, op: 'dispatch' }, 3, /needs an "event"/],
    [{ id: 4, op: 'dispatch', event: 'read', payload: [17] }, 4, /"payload" must be an object/],
    // JSON.parse turns 1e999 into Infinity, which the session library refuses.
    ['{"id":5,"op":"dispatch","event":"read","payload":{"value":1e999}}', 5, /not a finite number/],
    [{ id: 6, op: 'dependents', of: 'nowhere' }, 6, /not evidence, a reading stream or a caveat/],
    [{ id: 7, op: 'restore', save: 'garbage' }, 7, /./],
    [{ id: 8, op: 'dispatch', event: 'read', snapshot: 'yes' }, 8, /"snapshot" must be true or false/],
  ];
  for (const [request, id, message] of cases) {
    const { response, exit } = send(request);
    assert.equal(exit, null, JSON.stringify(request));
    assert.equal(response.id, id);
    assert.equal(response.ok, false);
    assert.equal(response.error.kind, 'request');
    assert.match(response.error.message, message);
  }
  assert.equal(send({ op: 'save' }).response.save, before);
});

test('restore replaces the session with the saved one and forgets the events since', () => {
  const { send } = serve();
  send({ op: 'dispatch', event: 'read', payload: { value: 17 } });
  const saved = send({ op: 'save' }).response.save;
  send({ op: 'dispatch', event: 'read', payload: { value: 25 } });
  assert.deepEqual(send({ id: 1, op: 'restore', save: saved }).response, { id: 1, ok: true, sequence: 1 });
  assert.equal(send({ op: 'save' }).response.save, saved);
  assert.deepEqual(send({ op: 'explain' }).response.report.events, []);
  assert.equal(send({ op: 'dispatch', event: 'read', payload: { value: 25 } }).response.sequence, 2);
});

test('restore selects historical module bindings without replacing a live session on refusal', () => {
  const server = createServer({ runtime: real, source: bindingSource });
  const send = request => server.handle(JSON.stringify(request));
  try {
    send({ op: 'dispatch', event: 'm__go' });
    const before = send({ op: 'save' }).response.save;
    assert.equal(send({ op: 'snapshot' }).response.snapshot.values.m__v, 10);
    for (const moduleBindings of [null, false, 'legacy', {}, []]) {
      const refused = send({ op: 'restore', save: unmarkedBindingSave, moduleBindings });
      assert.deepEqual([refused.response.ok, refused.response.error.kind, refused.exit, refused.changed], [false, 'request', null, false]);
      assert.match(refused.response.error.message, /moduleBindings/);
      assert.equal(send({ op: 'save' }).response.save, before);
    }
    const ambiguous = send({ op: 'restore', save: unmarkedBindingSave });
    assert.deepEqual([ambiguous.response.ok, ambiguous.response.error.kind, ambiguous.exit, ambiguous.changed], [false, 'request', null, false]);
    assert.equal(send({ op: 'save' }).response.save, before);

    for (const [moduleBindings, expected] of [['scoped', 10], ['legacy-hold-capture', 14]]) {
      const restored = send({ op: 'restore', save: unmarkedBindingSave, moduleBindings });
      assert.deepEqual(restored, { response: { id: null, ok: true, sequence: 0 }, exit: null, changed: true });
      assert.deepEqual(send({ op: 'explain' }).response.report.events, []);
      assert.equal(JSON.parse(send({ op: 'save' }).response.save).module_bindings, moduleBindings);
      send({ op: 'dispatch', event: 'm__go' });
      assert.equal(send({ op: 'snapshot' }).response.snapshot.values.m__v, expected);
    }
    const marked = send({ op: 'save' }).response.save;
    const mismatch = send({ op: 'restore', save: marked, moduleBindings: 'scoped' });
    assert.deepEqual([mismatch.response.ok, mismatch.response.error.kind, mismatch.exit, mismatch.changed], [false, 'request', null, false]);
    assert.equal(send({ op: 'save' }).response.save, marked);
    // The previous explicit choice is not silently reused for another
    // unmarked request. Marked saves carry their own selection instead.
    assert.equal(send({ op: 'restore', save: unmarkedBindingSave }).response.ok, false);
    assert.equal(send({ op: 'restore', save: marked }).response.ok, true);
    send({ op: 'dispatch', event: 'm__go' });
    assert.equal(send({ op: 'snapshot' }).response.snapshot.values.m__v, 14);
  } finally { server.close(); }
});

test('startup restore options select only the supplied save', () => {
  assert.throws(() => createServer({ runtime: real, source: bindingSource, restoreOptions: { moduleBindings: 'scoped' } }), /requires a save/);
  for (const [moduleBindings, expected] of [['scoped', 10], ['legacy-hold-capture', 14]]) {
    const server = createServer({ runtime: real, source: bindingSource, restore: unmarkedBindingSave, restoreOptions: { moduleBindings } });
    try {
      assert.equal(JSON.parse(server.save().text).module_bindings, moduleBindings);
      const response = server.handle(JSON.stringify({ op: 'dispatch', event: 'm__go', snapshot: true })).response;
      assert.equal(response.snapshot.values.m__v, expected);
    } finally { server.close(); }
  }
});

test('a fatal outcome is reported and ends the server with status 1', () => {
  const { runtime } = faulty({
    dispatch() { throw JSON.stringify({ schema: 'caveat-dispatch/0.1', outcome: 'fatal', code: 'unclassified', message: 'boom' }); },
  });
  const { send } = serve(runtime);
  const { response, exit } = send({ id: 9, op: 'dispatch', event: 'read', payload: { value: 17 } });
  assert.equal(exit, 1);
  assert.deepEqual(response, { id: 9, ok: false, error: { kind: 'fatal', message: 'unclassified: boom' } });
});

test('the serve command speaks the protocol on standard input and output', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-'));
  try {
    const program = path.join(directory, 'thermostat.cav');
    await writeFile(program, thermostat);
    const input = [
      { id: 1, op: 'dispatch', event: 'read', payload: { value: 17 } },
      'not json',
      '',
      { id: 2, op: 'close' },
      { id: 3, op: 'snapshot' },
    ].map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\r\n');
    const result = spawnSync(process.execPath, [cli, 'serve', program], { input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines[0].ready, true);
    assert.deepEqual(lines.slice(1).map(line => [line.id, line.ok]), [[1, true], [null, false], [2, true]]);

    // Without close, the end of input ends the server normally.
    const ended = spawnSync(process.execPath, [cli, 'serve', program], { input: '{"op":"snapshot"}\n', encoding: 'utf8' });
    assert.equal(ended.status, 0, ended.stderr);
    assert.equal(ended.stdout.trim().split('\n').length, 2);

    await writeFile(program, 'this is not caveat;');
    const broken = spawnSync(process.execPath, [cli, 'serve', program], { input: '', encoding: 'utf8' });
    assert.equal(broken.status, 2);
    const announced = JSON.parse(broken.stdout);
    assert.deepEqual([announced.schema, announced.ready, announced.error.kind], [SERVE_SCHEMA, false, 'load']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a compact save restores like any save, and a non-boolean compact is a request error', () => {
  const { send } = serve();
  send({ op: 'dispatch', event: 'read', payload: { value: 17 } });
  const state = send({ op: 'save' }).response.save;
  const compact = send({ op: 'save', compact: true }).response.save;
  assert.equal(JSON.parse(compact).schema, 'caveat-replay-save/0.1');
  assert.ok(compact.length < state.length);
  assert.equal(send({ op: 'save', compact: false }).response.save, state);
  assert.equal(send({ id: 3, op: 'save', compact: 'yes' }).response.ok, false);
  assert.deepEqual(send({ id: 4, op: 'restore', save: compact }).response, { id: 4, ok: true, sequence: 1 });
  assert.equal(send({ op: 'save' }).response.save, state);
});

test('view answers the View 0.1, alone or with a dispatch, and a non-boolean view is a request error', () => {
  const { send } = serve();
  const empty = send({ id: 1, op: 'view' }).response;
  assert.deepEqual([empty.ok, empty.view.schema, empty.view.sequence], [true, 'caveat-reactive-view/0.1', 0]);
  const dispatched = send({ id: 2, op: 'dispatch', event: 'read', payload: { value: 17 }, view: true }).response;
  assert.deepEqual([dispatched.ok, dispatched.outcome, dispatched.sequence, dispatched.view.sequence, dispatched.view.last_event],
    [true, 'accepted', 1, 1, 'read']);
  assert.equal(dispatched.snapshot, undefined);
  assert.deepEqual(send({ id: 3, op: 'view' }).response.view, dispatched.view);
  // A refused event's view is the unchanged session's.
  const refused = send({ id: 4, op: 'dispatch', event: 'read', payload: { value: 9999 }, view: true }).response;
  assert.deepEqual([refused.outcome, refused.view.sequence], ['rejected', 1]);
  const plain = send({ id: 5, op: 'dispatch', event: 'read', payload: { value: 18 } }).response;
  assert.equal(plain.view, undefined);
  const bad = send({ id: 6, op: 'dispatch', event: 'read', view: 'yes' }).response;
  assert.deepEqual([bad.ok, bad.error.kind], [false, 'request']);
  assert.match(bad.error.message, /"view" must be true or false/);
});

test('a server started from a save continues it, and handle says when the session changed', () => {
  const { server, send } = serve();
  assert.equal(send({ op: 'dispatch', event: 'read', payload: { value: 17 } }).changed, true);
  assert.equal(send({ op: 'dispatch', event: 'read', payload: { value: 9999 } }).changed, false);
  for (const request of [{ op: 'snapshot' }, { op: 'view' }, { op: 'save' }, { op: 'explain' }, 'not json', { op: 'dispatch' }]) {
    assert.equal(send(request).changed, false, JSON.stringify(request));
  }
  const saved = send({ op: 'save' }).response.save;
  assert.equal(send({ op: 'restore', save: saved }).changed, true);
  assert.equal(send({ op: 'close' }).changed, false);
  server.close();

  const resumed = createServer({ runtime: real, source: thermostat, program: 'thermostat.cav', restore: saved });
  const ask = request => resumed.handle(JSON.stringify(request));
  assert.deepEqual({ ...resumed.ready, runtime: undefined }, { schema: SERVE_SCHEMA, ready: true, program: 'thermostat.cav', runtime: undefined });
  assert.equal(ask({ op: 'snapshot' }).response.snapshot.sequence, 1);
  assert.equal(ask({ op: 'save' }).response.save, saved);
  // explain lists only this server's events, as after a restore request.
  assert.deepEqual(ask({ op: 'explain' }).response.report.events, []);
  assert.equal(ask({ op: 'dispatch', event: 'read', payload: { value: 25 } }).response.sequence, 2);
  resumed.close();

  assert.throws(() => createServer({ runtime: real, source: thermostat, restore: 'garbage' }), error => error.kind === 'restore');
});

test('save gives the state file text, compact where the runtime has it, and it restores', () => {
  const { server, send } = serve();
  send({ op: 'dispatch', event: 'read', payload: { value: 17 } });
  const { text, compact } = server.save();
  assert.equal(typeof compact, 'boolean');
  assert.equal(JSON.parse(text).schema, compact ? 'caveat-replay-save/0.1' : JSON.parse(send({ op: 'save' }).response.save).schema);
  // The same answer every time, and a session the runtime restores to the same sequence.
  assert.deepEqual(server.save(), { text, compact });
  const resumed = real.restore(thermostat, text);
  try { assert.equal(resumed.snapshot().sequence, 1); } finally { resumed.close(); }
  server.close();
});

test('the serve command keeps a state file across runs when asked', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-state-'));
  try {
    const program = path.join(directory, 'thermostat.cav');
    await writeFile(program, thermostat);
    const state = path.join(directory, 'thermostat.save');
    const run = (lines, file = state) => {
      const input = lines.map(line => JSON.stringify(line)).join('\n');
      const result = spawnSync(process.execPath, [cli, 'serve', '--state', file, program], { input, encoding: 'utf8' });
      return { status: result.status, stderr: result.stderr, lines: result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
    };

    // A fresh session writes the file on start, before any event.
    const fresh = run([{ id: 1, op: 'snapshot' }]);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.deepEqual(fresh.lines[0].state, { path: state, restored: false });
    assert.ok(existsSync(state));
    const sequence0 = await readFile(state, 'utf8');

    // An accepted event rewrites it; a refused one does not.
    const first = run([
      { id: 1, op: 'dispatch', event: 'read', payload: { value: 17 } },
      { id: 2, op: 'dispatch', event: 'read', payload: { value: 9999 } },
      { id: 3, op: 'close' },
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(first.lines.slice(1).map(line => [line.id, line.ok, line.outcome]), [[1, true, 'accepted'], [2, true, 'rejected'], [3, true, undefined]]);
    const sequence1 = await readFile(state, 'utf8');
    assert.notEqual(sequence1, sequence0);

    // The next run starts where the last one stopped and rewrites on its own change.
    const second = run([{ id: 1, op: 'snapshot' }, { id: 2, op: 'dispatch', event: 'read', payload: { value: 25 } }]);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(second.lines[0].state, { path: state, restored: true });
    assert.equal(second.lines[1].snapshot.sequence, 1);
    assert.equal(second.lines[2].sequence, 2);
    assert.notEqual(await readFile(state, 'utf8'), sequence1);
    assert.equal(run([{ id: 1, op: 'snapshot' }]).lines[1].snapshot.sequence, 2);
    assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.partial')), []);

    // A file that is not a save of the program is reported and nothing runs.
    const other = path.join(directory, 'other.save');
    await writeFile(other, 'garbage');
    const broken = run([{ id: 1, op: 'snapshot' }], other);
    assert.equal(broken.status, 2);
    assert.deepEqual([broken.lines.length, broken.lines[0].ready, broken.lines[0].error.kind], [1, false, 'state']);
    assert.match(broken.lines[0].error.message, /other\.save is not a save of thermostat\.cav/);
    assert.equal(await readFile(other, 'utf8'), 'garbage');

    // A program that does not load is a load error, whatever the state file holds.
    const unloadable = path.join(directory, 'unloadable.cav');
    await writeFile(unloadable, 'garbage here\n');
    const failed = spawnSync(process.execPath, [cli, 'serve', '--state', state, unloadable], { input: '', encoding: 'utf8' });
    const failedLines = failed.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(failed.status, 2);
    assert.deepEqual([failedLines.length, failedLines[0].ready, failedLines[0].error.kind], [1, false, 'load']);
    assert.doesNotMatch(failedLines[0].error.message, /is not a save/);

    // --state needs a file, and belongs to serve only.
    const missing = spawnSync(process.execPath, [cli, 'serve', '--state'], { input: '', encoding: 'utf8' });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--state needs a file/);
    const elsewhere = spawnSync(process.execPath, [cli, 'validate', '--state', state, program], { input: '', encoding: 'utf8' });
    assert.equal(elsewhere.status, 2);
    assert.match(elsewhere.stderr, /unknown option --state for validate/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the serve command checkpoints an explicit binding selection before any new event', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-bindings-'));
  try {
    const program = path.join(directory, 'bindings.cav');
    const state = path.join(directory, 'bindings.save');
    await writeFile(program, bindingSource);
    const run = (extra = [], input = '') => {
      const result = spawnSync(process.execPath, [cli, 'serve', '--state', state, ...extra, program], { input, encoding: 'utf8' });
      return { ...result, lines: result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
    };
    await writeFile(state, unmarkedBindingSave);
    const ambiguous = run();
    assert.equal(ambiguous.status, 2, ambiguous.stderr);
    assert.equal(ambiguous.lines[0].ready, false);
    // It is a save of the program, which needs its history chosen.
    assert.equal(ambiguous.lines[0].error.kind, 'state');
    assert.match(ambiguous.lines[0].error.message, /bindings\.save needs --restore-module-bindings scoped or legacy-hold-capture: /);
    assert.doesNotMatch(ambiguous.lines[0].error.message, /is not a save of/);
    assert.equal(await readFile(state, 'utf8'), unmarkedBindingSave);
    for (const [moduleBindings, expected] of [['scoped', 10], ['legacy-hold-capture', 14]]) {
      await writeFile(state, unmarkedBindingSave);
      const selected = run(['--restore-module-bindings', moduleBindings]);
      assert.equal(selected.status, 0, selected.stderr);
      assert.equal(selected.lines.length, 1, 'no requests were sent');
      assert.deepEqual(selected.lines[0].state, { path: state, restored: true });
      const saved = JSON.parse(await readFile(state, 'utf8'));
      assert.equal(saved.module_bindings, moduleBindings);
      assert.ok(saved.sequence === undefined || saved.sequence === 0);
      assert.equal(saved.source_id, JSON.parse(unmarkedBindingSave).source_id);

      const resumed = run([], '{"op":"dispatch","event":"m__go","snapshot":true}\n');
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(resumed.lines[1].snapshot.values.m__v, expected);
      const after = await readFile(state, 'utf8');
      const other = moduleBindings === 'scoped' ? 'legacy-hold-capture' : 'scoped';
      const mismatch = run(['--restore-module-bindings', other], '{"op":"dispatch","event":"m__go"}\n');
      assert.equal(mismatch.status, 2);
      assert.equal(mismatch.lines.length, 1);
      assert.deepEqual([mismatch.lines[0].ready, mismatch.lines[0].error.kind], [false, 'state']);
      assert.equal(await readFile(state, 'utf8'), after);
      assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.partial')), []);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the restore-module-bindings flag requires serve, a valid selection, and an existing state file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-binding-options-'));
  try {
    const program = path.join(directory, 'bindings.cav');
    const state = path.join(directory, 'missing.save');
    await writeFile(program, bindingSource);
    for (const [args, expected] of [
      [['serve', '--restore-module-bindings', 'legacy-hold-capture', program], /requires --state/],
      [['serve', '--state', state, program, '--restore-module-bindings'], /needs scoped or legacy-hold-capture/],
      [['serve', '--state', state, '--restore-module-bindings', 'legacy', program], /needs scoped or legacy-hold-capture/],
      [['validate', '--restore-module-bindings', 'scoped', program], /unknown option --restore-module-bindings for validate/],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { input: '', encoding: 'utf8' });
      assert.equal(result.status, 2);
      assert.match(result.stderr, expected);
      assert.equal(existsSync(state), false);
    }
    const missing = spawnSync(process.execPath, [cli, 'serve', '--state', state, '--restore-module-bindings', 'scoped', program], { input: '', encoding: 'utf8' });
    assert.equal(missing.status, 2);
    const response = JSON.parse(missing.stdout);
    assert.deepEqual([response.ready, response.error.kind], [false, 'state']);
    assert.match(response.error.message, /requires an existing --state save/);
    assert.equal(existsSync(state), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a malformed marked legacy state reports its restore error when fresh scoped loading fails', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-marked-state-'));
  try {
    const source = await readFile(new URL('../../runtime/tests/fixtures/module-bindings/legacy-only.bundle', import.meta.url), 'utf8');
    const historical = await readFile(new URL('../../runtime/tests/fixtures/module-bindings/legacy-only-v1.4.1-state.json', import.meta.url), 'utf8');
    assert.throws(() => real.open(source), error => error.kind === 'load');
    const session = real.restore(source, historical, { moduleBindings: 'legacy-hold-capture' });
    let marked;
    try { marked = JSON.parse(session.save()); } finally { session.close(); }
    marked.states.m__v.value = 'not a number';
    const saved = JSON.stringify(marked);
    let restoreMessage;
    assert.throws(() => real.restore(source, saved), error => {
      restoreMessage = error.message;
      return error.kind === 'restore';
    });
    const program = path.join(directory, 'legacy.cav');
    const state = path.join(directory, 'legacy.save');
    await writeFile(program, source);
    await writeFile(state, saved);
    const result = spawnSync(process.execPath, [cli, 'serve', '--state', state, program], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      schema: SERVE_SCHEMA, ready: false,
      error: { kind: 'state', message: `cannot restore ${state}: ${restoreMessage}` },
    });
    assert.equal(await readFile(state, 'utf8'), saved);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// Only releases from 1.2.0 to 1.4.1 loaded this bundle, so an unmarked file
// of it is read as they read it; a fresh load refuses it otherwise than the
// file's restore fails, and says nothing about that reading (D096).
test('an unmarked legacy state that does not restore reports its restore error when fresh scoped loading fails', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-unmarked-state-'));
  try {
    const source = await readFile(new URL('../../runtime/tests/fixtures/module-bindings/legacy-only.bundle', import.meta.url), 'utf8');
    const broken = JSON.parse(await readFile(new URL('../../runtime/tests/fixtures/module-bindings/legacy-only-v1.4.1-state.json', import.meta.url), 'utf8'));
    assert.equal(Object.hasOwn(broken, 'module_bindings'), false);
    broken.states.m__v.value = 'not a number';
    const saved = JSON.stringify(broken);
    assert.throws(() => real.open(source), error => error.kind === 'load');
    let restoreMessage;
    assert.throws(() => real.restore(source, saved), error => {
      restoreMessage = error.message;
      return error.kind === 'restore';
    });
    const program = path.join(directory, 'legacy.cav');
    const state = path.join(directory, 'legacy.save');
    await writeFile(program, source);
    await writeFile(state, saved);
    const result = spawnSync(process.execPath, [cli, 'serve', '--state', state, program], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      schema: SERVE_SCHEMA, ready: false,
      error: { kind: 'state', message: `cannot restore ${state}: ${restoreMessage}` },
    });
    assert.equal(await readFile(state, 'utf8'), saved);
    // A bundle that loads under no reading is still a program that does not load.
    const body = 'state v = ;\n';
    await writeFile(program, `#caveat-bundle 1\n#module main ${Buffer.byteLength(body)}\n${body}`);
    await writeFile(state, JSON.stringify({ schema: 'caveat-reactive-save/0.1', source_id: 'unused', sequence: 0, states: {}, graph: {} }));
    const unloadable = spawnSync(process.execPath, [cli, 'serve', '--state', state, program], { input: '', encoding: 'utf8' });
    assert.equal(unloadable.status, 2, unloadable.stderr);
    const line = JSON.parse(unloadable.stdout);
    assert.deepEqual([line.ready, line.error.kind], [false, 'load']);
    assert.match(line.error.message, /expected expression/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// A runtime directory for --runtime: the real runtime, except that restoring
// a save runs out of memory, as a save too large for the runtime's memory
// does: restore traps, and out_of_memory() then says so.
async function exhaustingRuntimeDirectory(directory) {
  const real = defaultRuntimeDirectory();
  await copyFile(path.join(real, 'caveat_runtime_bg.wasm'), path.join(directory, 'caveat_runtime_bg.wasm'));
  const realModule = pathToFileURL(path.join(real, 'caveat_runtime.js')).href;
  await writeFile(path.join(directory, 'caveat_runtime.js'), `// Written by kit/test/serve.test.mjs: the real runtime, whose restore runs out of memory.
const real = await import(${JSON.stringify(realModule)} + '?exhausting=' + encodeURIComponent(import.meta.url));
let exhausted = false;
export class WebReactiveSession extends real.WebReactiveSession {
  static restore() { exhausted = true; throw new WebAssembly.RuntimeError('unreachable'); }
  static out_of_memory() { return exhausted; }
}
export default function init(args) { return real.default(args); }
`);
  return directory;
}

// D070 review: restore takes a state save of any size, so restoring the
// state file at start can run the runtime out of memory. The server then
// opened the program on the trapped runtime and reported that refusal, "this
// runtime instance trapped; load a fresh one", as a program that does not
// load.
test('d070_serve_state_out_of_memory: a state file whose restore runs out of memory is reported as fatal', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-oom-'));
  try {
    const program = path.join(directory, 'thermostat.cav');
    await writeFile(program, thermostat);
    const session = real.open(thermostat);
    session.dispatch('read', { value: 17 });
    const saved = session.save();
    session.close();
    const state = path.join(directory, 'thermostat.save');
    await writeFile(state, saved);
    const runtime = await exhaustingRuntimeDirectory(await mkdtemp(path.join(directory, 'runtime-')));
    const result = spawnSync(process.execPath, [cli, 'serve', '--runtime', runtime, '--state', state, program], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line)), [{
      schema: 'caveat-serve/0.1',
      ready: false,
      error: {
        kind: 'fatal',
        message: `the runtime ran out of WebAssembly memory while restoring a save of ${saved.length} characters, `
          + 'with 0 other session(s) open (trap: unreachable). Restoring a save needs memory that grows with its length. '
          + 'This runtime instance is now unusable; load it again.',
      },
    }]);
    assert.equal(await readFile(state, 'utf8'), saved, 'the state file is left as it was');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ local HTTP

function httpCall(port, { method = 'POST', requestPath = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers: {
        ...(payload.length > 0 || method === 'POST' ? { 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload.length > 0) req.write(payload);
    req.end();
  });
}

async function spawnHttpServe(args) {
  const child = spawn(process.execPath, [cli, 'serve', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const ready = await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    const onData = chunk => {
      stdout += chunk;
      const newline = stdout.indexOf('\n');
      if (newline >= 0) {
        child.stdout.removeListener('data', onData);
        resolve(JSON.parse(stdout.slice(0, newline)));
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.once('exit', code => {
      if (!stdout.includes('\n')) reject(new Error(`serve exited (${code}) before ready line: ${stderr}`));
    });
  });
  return {
    child,
    ready,
    stdout: () => stdout,
    stderr: () => stderr,
    exit: () => exitPromise,
    post: (request, extraHeaders = {}) => httpCall(ready.http.port, {
      headers: {
        Authorization: `Bearer ${ready.http.token}`,
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: typeof request === 'string' ? request : JSON.stringify(request),
    }),
  };
}

test('serve --http speaks Serve 0.1 over loopback POST, keeps --state, and honors agents', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-http-'));
  try {
    const source = `
      claim warm;
      evidence sensor from "sensor";
      readings temps from sensor limit 4;
      decisions heat limit 4;
      agent reader sends read;
      agent controller sends decide;
      event read value min 0 max 100;
      event decide;
      on read sample temps = value supports warm;
      on decide commit heat because enough using latest(temps);
    `;
    const program = path.join(directory, 'agent.cav');
    const state = path.join(directory, 'agent.save');
    await writeFile(program, source);

    const first = await spawnHttpServe(['--http', '0', '--allow-close', '--state', state, program]);
    try {
      assert.equal(first.ready.schema, SERVE_SCHEMA);
      assert.equal(first.ready.ready, true);
      assert.equal(first.ready.program, 'agent.cav');
      assert.deepEqual(first.ready.state, { path: state, restored: false });
      assert.equal(first.ready.http.host, '127.0.0.1');
      assert.equal(typeof first.ready.http.port, 'number');
      assert.ok(first.ready.http.port > 0);
      assert.equal(first.ready.http.url, `http://127.0.0.1:${first.ready.http.port}`);
      assert.match(first.ready.http.token, /^[0-9a-f]{64}$/);
      assert.deepEqual(first.ready.http.disabled, ['restore', 'drainArchive']);

      // Wrong agent is a policy/agent refusal (ok: true, HTTP 200).
      const refused = await first.post({ id: 1, op: 'dispatch', event: 'read', payload: { value: 21 }, agent: 'controller' });
      assert.equal(refused.status, 200);
      assert.equal(refused.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(refused.headers['cache-control'], 'no-store');
      assert.equal(refused.headers['x-content-type-options'], 'nosniff');
      assert.equal(refused.headers['access-control-allow-origin'], undefined);
      assert.deepEqual([refused.json.id, refused.json.ok, refused.json.outcome, refused.json.sequence], [1, true, 'rejected', 0]);

      // Permitted agent dispatches cleanly and checkpoints --state.
      const accepted = await first.post({ id: 2, op: 'dispatch', event: 'read', payload: { value: 21 }, agent: 'reader', view: true });
      assert.equal(accepted.status, 200);
      assert.deepEqual([accepted.json.id, accepted.json.ok, accepted.json.outcome, accepted.json.sequence], [2, true, 'accepted', 1]);
      assert.equal(accepted.json.view.sequence, 1);

      const decided = await first.post({ id: 3, op: 'dispatch', event: 'decide', agent: 'controller', snapshot: true });
      assert.equal(decided.status, 200);
      assert.equal(decided.json.sequence, 2);
      assert.equal(decided.json.snapshot.sequence, 2);

      const explained = await first.post({ id: 4, op: 'explain' });
      assert.equal(explained.status, 200);
      assert.equal(explained.json.report.events.length, 3);
      assert.equal(explained.json.report.events[1].agent, 'reader');

      const dep = await first.post({ id: 5, op: 'dependents', of: 'temps@1' });
      assert.equal(dep.status, 200);
      assert.equal(dep.json.report.decisions[0].id, 'heat@1');

      const undrained = await first.post({ id: 6, op: 'undrained' });
      assert.equal(undrained.status, 200);
      assert.equal(undrained.json.undrained, 0);

      // close sends the HTTP response first, then exits 0.
      const closed = await first.post({ id: 7, op: 'close' });
      assert.equal(closed.status, 200);
      assert.deepEqual(closed.json, { id: 7, ok: true });
      const { code } = await first.exit();
      assert.equal(code, 0, first.stderr());
      assert.equal(first.stdout().trim().split('\n').length, 1, 'stdout holds only the ready line');
    } finally {
      if (first.child.exitCode === null) first.child.kill();
    }

    // Restarting from --state restores the session at sequence 2.
    const second = await spawnHttpServe(['--http', '0', '--allow-close', '--state', state, program]);
    try {
      assert.deepEqual(second.ready.state, { path: state, restored: true });
      const snap = await second.post({ id: 1, op: 'snapshot' });
      assert.equal(snap.status, 200);
      assert.equal(snap.json.snapshot.sequence, 2);
      assert.notEqual(second.ready.http.token, first.ready.http.token, 'each start generates a fresh token');
      const closed = await second.post({ id: 2, op: 'close' });
      assert.equal(closed.status, 200);
      assert.equal((await second.exit()).code, 0);
    } finally {
      if (second.child.exitCode === null) second.child.kill();
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('serve --http enforces token, Host, Origin, method, path, JSON and default disabled ops', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-http-sec-'));
  try {
    const program = path.join(directory, 'thermostat.cav');
    await writeFile(program, thermostat);

    // Default start: restore, drainArchive and close are all disabled.
    const proc = await spawnHttpServe(['--http', '0', program]);
    try {
      const { port, token, disabled } = proc.ready.http;
      assert.deepEqual(disabled, [...HTTP_DEFAULT_DISABLED_OPS]);
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const snapBody = JSON.stringify({ id: 'ok', op: 'snapshot' });

      // Missing and wrong bearer tokens -> 401.
      const noAuth = await httpCall(port, { headers: { 'Content-Type': 'application/json' }, body: snapBody });
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers['www-authenticate'], 'Bearer');
      assert.deepEqual([noAuth.json.ok, noAuth.json.error.kind], [false, 'request']);

      const badToken = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
      const wrongAuth = await httpCall(port, { headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' }, body: snapBody });
      assert.equal(wrongAuth.status, 401);

      // Non-loopback Host headers refused with 403 even with a valid token.
      for (const badHost of [`evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `127.0.0.1:${port === 65535 ? 65534 : port + 1}`, 'evil.example']) {
        const res = await httpCall(port, { headers: { ...auth, Host: badHost }, body: snapBody });
        assert.equal(res.status, 403, badHost);
        assert.match(res.json.error.message, /Host header/);
      }

      // Loopback Host variants accepted.
      for (const goodHost of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
        const res = await httpCall(port, { headers: { ...auth, Host: goodHost }, body: snapBody });
        assert.equal(res.status, 200, goodHost);
        assert.equal(res.json.ok, true, goodHost);
      }

      // Any Origin header refused with 403, even with valid token; no CORS headers.
      for (const origin of ['https://evil.example', 'null', `http://127.0.0.1:${port}`, '']) {
        const res = await httpCall(port, { headers: { ...auth, Origin: origin }, body: snapBody });
        assert.equal(res.status, 403, `Origin: ${origin}`);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.match(res.json.error.message, /Origin/);
      }
      const preflight = await httpCall(port, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
      assert.equal(preflight.status, 403);
      assert.equal(preflight.headers['access-control-allow-origin'], undefined);

      // Method and path checks.
      const getRes = await httpCall(port, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.allow, 'POST');

      const pathRes = await httpCall(port, { requestPath: '/dispatch', headers: auth, body: snapBody });
      assert.equal(pathRes.status, 404);

      // Content-Type checks.
      for (const ct of [undefined, 'text/plain', 'application/x-www-form-urlencoded']) {
        const headers = ct === undefined ? { Authorization: `Bearer ${token}` } : { Authorization: `Bearer ${token}`, 'Content-Type': ct };
        const res = await httpCall(port, { headers, body: snapBody });
        assert.equal(res.status, 415, String(ct));
      }
      const ctCharset = await httpCall(port, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'Application/JSON; charset=utf-8' }, body: snapBody });
      assert.equal(ctCharset.status, 200);

      // Malformed / non-JSON / non-object / invalid UTF-8 bodies -> 400 request error.
      for (const [label, body] of [
        ['empty', ''],
        ['not json', 'not json'],
        ['array', '[1]'],
        ['invalid utf8', Buffer.from([0xff, 0xfe])],
        ['unknown op', JSON.stringify({ id: 9, op: 'unknown' })],
        ['extra field', JSON.stringify({ id: 10, op: 'snapshot', extra: 1 })],
      ]) {
        const res = await httpCall(port, { headers: auth, body });
        assert.equal(res.status, 400, label);
        assert.deepEqual([res.json.ok, res.json.error.kind], [false, 'request'], label);
      }

      // Disabled ops refused with 403 and Serve 0.1 request error, leaving session unchanged.
      const dispatched = await proc.post({ id: 11, op: 'dispatch', event: 'read', payload: { value: 17 } });
      assert.equal(dispatched.status, 200);
      const saved = (await proc.post({ id: 12, op: 'save' })).json.save;

      for (const [op, request, flag] of [
        ['restore', { id: 21, op: 'restore', save: saved }, '--allow-restore'],
        ['drainArchive', { id: 22, op: 'drainArchive' }, '--allow-drain-archive'],
        ['close', { id: 23, op: 'close' }, '--allow-close'],
      ]) {
        const res = await proc.post(request);
        assert.equal(res.status, 403, op);
        assert.equal(res.json.id, request.id);
        assert.equal(res.json.ok, false);
        assert.equal(res.json.error.kind, 'request');
        assert.ok(res.json.error.message.includes(flag), res.json.error.message);
      }
      // Server is still alive and unchanged after refused close/restore/drainArchive.
      const stillAlive = await proc.post({ id: 24, op: 'snapshot' });
      assert.equal(stillAlive.status, 200);
      assert.equal(stillAlive.json.snapshot.sequence, 1);
    } finally {
      proc.child.kill();
      await proc.exit();
    }

    // Enabling all three ops allows drainArchive, restore and close.
    const allAllowed = await spawnHttpServe(['--http', '0', '--allow-restore', '--allow-drain-archive', '--allow-close', program]);
    try {
      assert.deepEqual(allAllowed.ready.http.disabled, []);
      await allAllowed.post({ id: 1, op: 'dispatch', event: 'read', payload: { value: 17 } });
      const saved = (await allAllowed.post({ id: 2, op: 'save' })).json.save;
      await allAllowed.post({ id: 3, op: 'dispatch', event: 'read', payload: { value: 25 } });
      const drained = await allAllowed.post({ id: 4, op: 'drainArchive' });
      assert.equal(drained.status, 200);
      assert.ok(Array.isArray(drained.json.archive));
      const restored = await allAllowed.post({ id: 5, op: 'restore', save: saved });
      assert.equal(restored.status, 200);
      assert.deepEqual(restored.json, { id: 5, ok: true, sequence: 1 });
      const closed = await allAllowed.post({ id: 6, op: 'close' });
      assert.equal(closed.status, 200);
      assert.equal((await allAllowed.exit()).code, 0);
    } finally {
      if (allAllowed.child.exitCode === null) allAllowed.child.kill();
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('serve --http answers concurrent requests sequentially and stops with status 1 on fatal or state error', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-http-life-'));
  try {
    const source = `${thermostat}\nevent ${FATAL_EVENT};\n`;
    const program = path.join(directory, 'thermostat.cav');
    await writeFile(program, source);
    const runtimeDir = await faultingRuntimeDirectory(FATAL_EVENT);

    const proc = await spawnHttpServe(['--runtime', runtimeDir, '--http', '0', program]);
    try {
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        proc.post({ id: index + 1, op: 'dispatch', event: 'read', payload: { value: 15 + index } })));
      assert.deepEqual(results.map(item => item.status), Array(8).fill(200));
      assert.deepEqual(results.map(item => item.json.sequence).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);

      // A fatal dispatch returns HTTP 500 with the error first, then exits 1.
      const fatal = await proc.post({ id: 99, op: 'dispatch', event: FATAL_EVENT });
      assert.equal(fatal.status, 500);
      assert.deepEqual(fatal.json, { id: 99, ok: false, error: { kind: 'fatal', message: `unclassified: ${FATAL_MESSAGE}` } });
      assert.equal((await proc.exit()).code, 1);
    } finally {
      if (proc.child.exitCode === null) proc.child.kill();
    }

    // State checkpoint failure returns HTTP 500 kind: "state" first, then exits 1.
    const server = createServer({ runtime: real, source: thermostat, program: 'thermostat.cav' });
    const handle = await startHttpServer({
      server,
      port: 0,
      statePath: 'broken.save',
      checkpoint: async () => { throw new Error('disk full'); },
      signals: false,
    });
    const failed = await httpCall(handle.info.port, {
      headers: { Authorization: `Bearer ${handle.info.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 7, op: 'dispatch', event: 'read', payload: { value: 17 } }),
    });
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.json, { id: 7, ok: false, error: { kind: 'state', message: 'cannot write broken.save: disk full' } });
    assert.equal(await handle.wait(), 1);

    // Expect: 100-continue works when authorized and is refused when unauthorized;
    // programmatic shutdown (as on SIGINT/SIGTERM) closes cleanly with status 0.
    const server2 = createServer({ runtime: real, source: thermostat, program: 'thermostat.cav' });
    const handle2 = await startHttpServer({ server: server2, port: 0, signals: false });
    const unauth100 = await httpCall(handle2.info.port, {
      headers: { 'Content-Type': 'application/json', Expect: '100-continue' },
      body: JSON.stringify({ id: 1, op: 'snapshot' }),
    });
    assert.equal(unauth100.status, 401);
    const auth100 = await httpCall(handle2.info.port, {
      headers: { Authorization: `Bearer ${handle2.info.token}`, 'Content-Type': 'application/json', Expect: '100-continue' },
      body: JSON.stringify({ id: 2, op: 'snapshot' }),
    });
    assert.equal(auth100.status, 200);
    assert.equal(auth100.json.snapshot.sequence, 0);
    assert.equal(await handle2.close(true), 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('serve --http reports bind failure, validates CLI flags, and leaves stdio serve unchanged byte for byte', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-serve-http-cli-'));
  try {
    const program = path.join(directory, 'thermostat.cav');
    const state = path.join(directory, 'thermostat.save');
    await writeFile(program, thermostat);

    // A busy port reports ready: false, kind: "http", exits 2, and writes no fresh state file.
    const blocker = http.createServer();
    await new Promise(resolve => blocker.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve));
    const busyPort = blocker.address().port;
    try {
      const busy = spawnSync(process.execPath, [cli, 'serve', '--http', String(busyPort), '--state', state, program], { input: '', encoding: 'utf8' });
      assert.equal(busy.status, 2);
      const line = JSON.parse(busy.stdout);
      assert.deepEqual([line.schema, line.ready, line.error.kind], [SERVE_SCHEMA, false, 'http']);
      assert.match(line.error.message, new RegExp(`cannot listen on 127\\.0\\.0\\.1:${busyPort}:`));
      assert.equal(existsSync(state), false);
    } finally {
      await new Promise(resolve => blocker.close(resolve));
    }

    // Invalid --http / --allow-* CLI combinations exit 2.
    for (const [args, expected] of [
      [['serve', '--http', program], /--http needs a port between 0 and 65535/],
      [['serve', '--http', '-1', program], /--http needs a port between 0 and 65535/],
      [['serve', '--http', '65536', program], /--http needs a port between 0 and 65535/],
      [['serve', '--http', '80.5', program], /--http needs a port between 0 and 65535/],
      [['serve', '--allow-restore', program], /--allow-restore requires --http/],
      [['serve', '--allow-drain-archive', program], /--allow-drain-archive requires --http/],
      [['serve', '--allow-close', program], /--allow-close requires --http/],
      [['validate', '--http', '0', program], /unknown option --http for validate/],
      [['validate', '--allow-close', program], /unknown option --allow-close for validate/],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { input: '', encoding: 'utf8' });
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, expected, args.join(' '));
    }

    // Without --http, stdio serve answers byte for byte as before (no http field).
    const stdio = spawnSync(process.execPath, [cli, 'serve', program], {
      input: '{"id":1,"op":"dispatch","event":"read","payload":{"value":17}}\n{"id":2,"op":"close"}\n',
      encoding: 'utf8',
    });
    assert.equal(stdio.status, 0, stdio.stderr);
    const expectedLines = [
      JSON.stringify({ schema: SERVE_SCHEMA, ready: true, program: 'thermostat.cav', runtime: real.identity }),
      JSON.stringify({ id: 1, ok: true, outcome: 'accepted', sequence: 1 }),
      JSON.stringify({ id: 2, ok: true }),
    ].join('\n') + '\n';
    assert.equal(stdio.stdout, expectedLines);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
