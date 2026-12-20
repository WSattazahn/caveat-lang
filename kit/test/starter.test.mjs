// The integration starter over the real runtime: the separate answers a send
// gives, checkpoints and the archive through store failures, restarts and a
// killed process, and source identity across a replaced program.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { real } from './helpers.mjs';
import { dependents, explain, parseEvents } from '../lib/explain.mjs';
import { CHECKPOINT_SCHEMA, LOG_CHECKPOINT_SCHEMA, StarterError, memoryStore, openHost, sourceDigest } from '../lib/starter.mjs';
import { fileStore } from '../lib/starter-node.mjs';

const fixture = fileURLToPath(new URL('./fixtures/starter/assessment.cav', import.meta.url));
const source = await readFile(fixture, 'utf8');

// Observations alternate sides, so the window of 2 departs records on most events.
const observations = count => Array.from({ length: count }, (_, index) => ['observe', { confidence: index % 3 === 2 ? 40 : 75 + index }]);

// What a host that never failed would hold: every item drained after every
// accepted event, in order.
function reference(events) {
  const session = real.open(source);
  const archive = [];
  try {
    for (const [event, payload] of events) {
      if (session.dispatch(event, payload).outcome === 'accepted') archive.push(...session.drainArchive());
    }
    return { archive, view: session.view(), save: session.save() };
  } finally { session.close(); }
}

// How many of the events a host had sent by the time it had accepted
// `reached` of them. A refused event leaves the sequence where it was, so
// once one is refused the sequence is no longer a place in the list:
// observations(n) are out of the event's range from the 27th on, two in
// three.
function sentBy(events, reached) {
  const session = real.open(source);
  try {
    let sent = 0;
    for (let accepted = 0; accepted < reached && sent < events.length; sent += 1) {
      const [event, payload] = events[sent];
      if (session.dispatch(event, payload).outcome === 'accepted') accepted += 1;
    }
    return sent;
  } finally { session.close(); }
}

async function directory(t) {
  const made = await mkdtemp(path.join(tmpdir(), 'caveat-starter-'));
  t.after(() => rm(made, { recursive: true, force: true }));
  return made;
}

// A store whose next calls of one method fail, after doing what `partial` does.
function failing(store) {
  const plan = { writeCheckpoint: [], appendChunks: [], appendLog: [] };
  const wrapped = { ...store };
  for (const method of Object.keys(plan)) {
    if (typeof store[method] !== 'function') continue;
    wrapped[method] = async (...args) => {
      const step = plan[method].shift();
      if (step === 'after') { await store[method](...args); throw new Error(`${method} reported failure after writing`); }
      if (step === 'before') throw new Error(`${method} failed`);
      return store[method](...args);
    };
  }
  return { store: wrapped, plan };
}

test('a send keeps handled, accepted, durable and the current assessment apart', async () => {
  const host = await openHost({ runtime: real, source, store: memoryStore() });
  try {
    assert.equal(host.assessment('assessment').status, 'none');
    assert.equal(host.permits('assessment'), false);

    const unhandled = await host.send('observe', { confidence: Number.NaN });
    assert.deepEqual([unhandled.handled, unhandled.accepted, unhandled.error.kind], [false, false, 'payload']);
    assert.equal(host.sequence, 0);

    const refused = await host.send('assess');
    assert.deepEqual([refused.handled, refused.accepted], [true, false]);
    assert.deepEqual(refused.rejection, { origin: 'policy', code: 'reject', message: 'No observation to assess.' });

    const observed = await host.send('observe', { confidence: 80 });
    assert.deepEqual([observed.handled, observed.accepted, observed.durable, observed.archived], [true, true, true, true]);
    const approved = await host.send('assess');
    assert.equal(approved.accepted, true);
    assert.equal(approved.view.bindings.assessment.verdict, 'approved');
    assert.equal(host.permits('assessment'), true);

    // An approval in force does not make a refused operation look successful.
    const again = await host.send('assess');
    assert.deepEqual([again.handled, again.accepted, again.rejection.message], [true, false, 'Already assessed.']);
    assert.equal(host.permits('assessment'), true, 'the refusal changed nothing');

    const withdrawn = await host.send('retract');
    assert.equal(withdrawn.accepted, true);
    const assessment = host.assessment('assessment');
    assert.equal(assessment.status, 'reopened');
    assert.equal(assessment.revision, 'assessment@1');
    assert.deepEqual(assessment.change, { change: 'reopened', sequence: 3, event: 'retract', because: ['recheck'], caveats: [], value: 80 });
    assert.equal(assessment.source_sha256, sourceDigest(source));
    assert.equal(host.permits('assessment'), false);

    assert.throws(() => host.assessment('nothing'), error => error instanceof StarterError && error.kind === 'unknown');
    assert.deepEqual(host.resync(host.sequence), { resync: false, sequence: 3 });
    assert.deepEqual(host.resync(1), { resync: true, sequence: 3, view: host.view() });
  } finally { await host.close(); }
  await assert.rejects(host.send('observe', { confidence: 80 }), error => error.kind === 'closed');
});

// Caveat 2.0 gives a session.dispatchView call that names no reuse the reused,
// read-only view (docs/2.0-CANDIDATES.md, item 4). A send is not that call:
// no release has offered its view any other way, so it stays this one.
test('a send gives a view of the caller\'s own: a new object each time, which may be written to', async () => {
  const host = await openHost({ runtime: real, source, store: memoryStore() });
  const parts = view => {
    const found = [];
    const walk = value => {
      if (value === null || typeof value !== 'object') return;
      found.push(value);
      for (const member of Object.values(value)) walk(member);
    };
    walk(view);
    return found;
  };
  try {
    let held = [];
    const sends = [host, host.scope(['observe'])];
    for (const [index, sender] of [...sends, ...sends].entries()) {
      const sent = await sender.send('observe', { confidence: 80 + index });
      assert.equal(sent.accepted, true);
      assert.equal(JSON.stringify(sent.view), JSON.stringify(host.view()));
      const now = parts(sent.view);
      assert.ok(now.every(part => !Object.isFrozen(part)), 'no part is read-only');
      assert.ok(now.every(part => !held.includes(part)), 'no part of an earlier view');
      held = held.concat(now);
      sent.view.sequence = -1;
      sent.view.bindings.extra = { made: 'by the caller' };
    }
    assert.equal(host.sequence, 4);
    assert.equal(Object.hasOwn(host.view().bindings, 'extra'), false);
    assert.equal(host.view().sequence, 4);
  } finally { await host.close(); }
});

test('the file store keeps every archive item across a restart, and explain reads it', async t => {
  const where = await directory(t);
  const events = observations(9);
  const expected = reference(events);
  assert.ok(expected.archive.length > 0, 'the fixture departs records');

  let host = await openHost({ runtime: real, source, store: await fileStore(where) });
  for (const [event, payload] of events.slice(0, 5)) assert.equal((await host.send(event, payload)).archived, true);
  await host.close();
  host = await openHost({ runtime: real, source, store: await fileStore(where) });
  assert.equal(host.sequence, 5);
  for (const [event, payload] of events.slice(5)) await host.send(event, payload);
  try {
    assert.deepEqual(host.view(), expected.view);
    const archive = await host.archive();
    assert.deepEqual(archive, expected.archive);
    const checkpoint = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
    assert.equal(checkpoint.schema, CHECKPOINT_SCHEMA);
    // The checkpoint is written before its chunks are appended, so it may
    // still list chunks the archive already holds.
    const stored = (await readFile(path.join(where, 'archive.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    for (const chunk of checkpoint.pending) assert.ok(stored.some(item => item.number === chunk.number && item.sha256 === chunk.sha256));
    assert.equal(checkpoint.source_sha256, sourceDigest(source));
    assert.equal(checkpoint.runtime.reactiveWasmSha256, real.identity.reactiveWasmSha256);
    const report = explain(host.snapshot(), [], { archive });
    assert.notEqual(report.displayed.length, 0);
  } finally { await host.close(); }
});

test('a failed checkpoint is reported, keeps its archive items and is retried', async t => {
  const where = await directory(t);
  const events = observations(8);
  const { store, plan } = failing(await fileStore(where));
  const host = await openHost({ runtime: real, source, store });
  try {
    for (const [event, payload] of events.slice(0, 4)) await host.send(event, payload);
    plan.writeCheckpoint.push('before');
    const failed = await host.send(...events[4]);
    assert.deepEqual([failed.accepted, failed.durable, failed.archived], [true, false, false]);
    assert.match(failed.storeError, /writeCheckpoint failed/);
    assert.equal(host.durable, false);
    assert.ok(host.pendingChunks > 0, 'drained items wait in memory');
    // A restart now would resume at the last durable checkpoint.
    const stale = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
    assert.equal(stale.sequence, 4);
    const retried = await host.flush();
    assert.deepEqual(retried, { durable: true, archived: true });
    for (const [event, payload] of events.slice(5)) await host.send(event, payload);
    assert.deepEqual(await host.archive(), reference(events).archive);
  } finally { await host.close(); }
});

test('an append that fails before or after writing loses and repeats nothing across a crash', async t => {
  for (const step of ['before', 'after']) {
    const where = await directory(t);
    const events = observations(8);
    const { store, plan } = failing(await fileStore(where));
    const host = await openHost({ runtime: real, source, store });
    for (const [event, payload] of events.slice(0, 4)) await host.send(event, payload);
    plan.appendChunks.push(step);
    const failed = await host.send(...events[4]);
    assert.deepEqual([failed.accepted, failed.durable, failed.archived], [true, true, false], step);
    // The process stops here without closing; the checkpoint holds the pending chunk.
    const checkpoint = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
    assert.equal(checkpoint.pending.length, 1, step);
    const resumed = await openHost({ runtime: real, source, store: await fileStore(where) });
    try {
      for (const [event, payload] of events.slice(5)) await resumed.send(event, payload);
      assert.deepEqual(await resumed.archive(), reference(events).archive, step);
      const numbers = (await readFile(path.join(where, 'archive.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).number);
      assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b), `${step}: each chunk written once, in order`);
    } finally { await resumed.close(); }
  }
});

test('an append retried in the same process after a reported failure is read once', async t => {
  const where = await directory(t);
  const events = observations(8);
  const { store, plan } = failing(await fileStore(where));
  const host = await openHost({ runtime: real, source, store });
  try {
    for (const [event, payload] of events.slice(0, 4)) await host.send(event, payload);
    plan.appendChunks.push('after');
    assert.equal((await host.send(...events[4])).archived, false);
    assert.deepEqual(await host.flush(), { durable: true, archived: true });
    for (const [event, payload] of events.slice(5)) await host.send(event, payload);
    const numbers = (await readFile(path.join(where, 'archive.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).number);
    assert.ok(numbers.length > new Set(numbers).size, 'the chunk is in the file twice');
    assert.deepEqual(await host.archive(), reference(events).archive, 'and in the archive once');
  } finally { await host.close(); }
});

test('a torn last archive line is cut off on open and its chunk appended again', async t => {
  const where = await directory(t);
  const events = observations(7);
  const { store, plan } = failing(await fileStore(where));
  const host = await openHost({ runtime: real, source, store });
  for (const [event, payload] of events.slice(0, 5)) await host.send(event, payload);
  plan.appendChunks.push('before');
  await host.send(...events[5]);
  const checkpoint = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
  assert.equal(checkpoint.pending.length, 1);
  await appendFile(path.join(where, 'archive.jsonl'), JSON.stringify(checkpoint.pending[0]).slice(0, 40));
  const resumed = await openHost({ runtime: real, source, store: await fileStore(where) });
  try {
    await resumed.send(...events[6]);
    assert.deepEqual(await resumed.archive(), reference(events).archive);
  } finally { await resumed.close(); }
});

test('a store whose archive runs ahead of its checkpoint is refused', async t => {
  const where = await directory(t);
  const host = await openHost({ runtime: real, source, store: await fileStore(where) });
  for (const [event, payload] of observations(3)) await host.send(event, payload);
  const early = await readFile(path.join(where, 'checkpoint.json'), 'utf8');
  for (const [event, payload] of observations(6).slice(3)) await host.send(event, payload);
  await host.close();
  await writeFile(path.join(where, 'checkpoint.json'), early);
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(where) }),
    error => error instanceof StarterError && error.kind === 'store' && /mixes two histories/.test(error.message));
});

test('a checkpoint made under other source text is refused, and the approval names its source', async t => {
  const where = await directory(t);
  const host = await openHost({ runtime: real, source, store: await fileStore(where) });
  await host.send('observe', { confidence: 80 });
  await host.send('assess');
  assert.equal(host.assessment('assessment').source_sha256, sourceDigest(source));
  await host.close();

  const edited = `${source}\n# Edited policy text.\n`;
  await assert.rejects(openHost({ runtime: real, source: edited, store: await fileStore(where) }),
    error => error instanceof StarterError && error.kind === 'source' && error.message.includes(sourceDigest(source)));
  // The runtime refuses the same save under the edited text on its own.
  const checkpoint = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
  assert.equal(checkpoint.source_sha256, sourceDigest(source));
  assert.throws(() => real.restore(edited, checkpoint.save), error => error.kind === 'restore');
});

// Starters from 1.1.0 on checkpoint the compact save: after one event, this
// named replay save, which 1.1.0 and 1.4.1 both write. The event computed 10
// under 1.1.0's reading of the module's hold and 14 under 1.4.1's.
test('a checkpoint a release wrote is read as the host names, and then names its reading (D094)', async () => {
  const bindings = name => readFile(new URL(`../../runtime/tests/fixtures/module-bindings/${name}`, import.meta.url), 'utf8');
  const collision = await bindings('collision.bundle');
  const replay = await bindings('collision-v1.4.1-replay-1.json');
  const released = JSON.stringify({ schema: CHECKPOINT_SCHEMA, source_sha256: sourceDigest(collision), sequence: 1, save: replay, next_chunk: 0, pending: [] });
  const store = memoryStore();
  await store.writeCheckpoint(released);
  await assert.rejects(openHost({ runtime: real, source: collision, store }),
    error => error.kind === 'restore' && /supply moduleBindings/.test(error.message));
  await assert.rejects(openHost({ runtime: real, source: collision, store, moduleBindings: 'root' }), TypeError);
  assert.equal(await store.readCheckpoint(), released);
  for (const [moduleBindings, expected] of [['scoped', 10], ['legacy-hold-capture', 14]]) {
    const store = memoryStore();
    await store.writeCheckpoint(released);
    const host = await openHost({ runtime: real, source: collision, store, moduleBindings });
    try {
      assert.equal(host.durable, true);
      assert.equal(host.snapshot().values.m__v, expected);
    } finally { await host.close(); }
    // Opening wrote the checkpoint again, naming the reading, with nothing sent.
    const checkpoint = JSON.parse(await store.readCheckpoint());
    assert.equal(checkpoint.sequence, 1);
    assert.equal(JSON.parse(checkpoint.save).module_bindings, moduleBindings);
    const reopened = await openHost({ runtime: real, source: collision, store });
    try {
      assert.equal((await reopened.send('m__go')).accepted, true);
      assert.equal(reopened.snapshot().values.m__v, expected);
    } finally { await reopened.close(); }
    // Naming the reading the checkpoint already names writes nothing, so a
    // store that cannot write opens it as it is.
    const { store: unwritable, plan } = failing(store);
    plan.writeCheckpoint.push('before');
    const again = await openHost({ runtime: real, source: collision, store: unwritable, moduleBindings });
    try { assert.equal(again.durable, true); } finally { await again.close(); }
    assert.deepEqual(plan.writeCheckpoint, ['before']);
  }
  // Where the checkpoint naming the reading cannot be written, openHost
  // refuses, closes the session it restored, and the store keeps its own.
  const kept = memoryStore();
  await kept.writeCheckpoint(released);
  const { store: unwritable, plan } = failing(kept);
  plan.writeCheckpoint.push('before');
  const open = real.openSessions;
  await assert.rejects(openHost({ runtime: real, source: collision, store: unwritable, moduleBindings: 'legacy-hold-capture' }),
    error => error instanceof StarterError && error.kind === 'store' && /naming module bindings legacy-hold-capture was not written: writeCheckpoint failed/.test(error.message));
  assert.equal(real.openSessions, open);
  assert.equal(await kept.readCheckpoint(), released);
  // An empty store holds no save to read that way: the choice is checked,
  // then refused, and nothing is written.
  const empty = memoryStore();
  await assert.rejects(openHost({ runtime: real, source: collision, store: empty, moduleBindings: 'root' }), TypeError);
  await assert.rejects(openHost({ runtime: real, source: collision, store: empty, moduleBindings: 'legacy-hold-capture' }),
    error => error instanceof StarterError && error.kind === 'store' && /the store holds none/.test(error.message));
  assert.equal(await empty.readCheckpoint(), null);
  assert.equal(real.openSessions, open);
});

// A child process sends events as fast as it can and is killed at a random
// moment. Whatever moment it died at, the store resumes at a checkpoint whose
// archive is exactly what a host that never stopped would hold by then.
test('a process killed mid-run resumes at a consistent checkpoint', async t => {
  const events = observations(60);
  const library = new URL('../lib/', import.meta.url).href;
  const runner = `
    import { readFile } from 'node:fs/promises';
    import { openHost } from '${library}starter.mjs';
    import { fileStore } from '${library}starter-node.mjs';
    import { loadRuntimeFromDirectory } from '${library}node.mjs';
    const runtime = await loadRuntimeFromDirectory();
    const source = await readFile(process.argv[1], 'utf8');
    const host = await openHost({ runtime, source, store: await fileStore(process.argv[2]) });
    const events = JSON.parse(process.argv[3]);
    process.stdout.write('ready\\n');
    for (const [event, payload] of events.slice(host.sequence)) await host.send(event, payload);
    process.stdout.write('done\\n');
  `;
  for (const delay of [5, 20, 60]) {
    const where = await directory(t);
    const child = spawn(process.execPath, ['--input-type=module', '-e', runner, fixture, where, JSON.stringify(events)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) setTimeout(() => child.kill('SIGKILL'), delay); });
      child.on('exit', resolve);
      child.on('error', reject);
    });
    const host = await openHost({ runtime: real, source, store: await fileStore(where) });
    try {
      const reached = host.sequence;
      const sent = sentBy(events, reached);
      const expected = reference(events.slice(0, sent));
      assert.deepEqual(host.view(), expected.view, `killed after ${delay} ms at sequence ${reached}`);
      assert.deepEqual(await host.archive(), expected.archive, `killed after ${delay} ms at sequence ${reached}`);
      for (const [event, payload] of events.slice(sent)) await host.send(event, payload);
      assert.deepEqual(await host.archive(), reference(events).archive);
    } finally { await host.close(); }
  }
});

const AGENT_OUTCOME_SOURCE = `claim ready;
claim paid;
evidence ticket from "support";
evidence receipt from "payment provider";
evidence fraud from "fraud team";
readings tickets from ticket limit 8;
readings receipts from receipt limit 8;
decisions refund limit 4;
agent support sends ask;
agent manager sends approve, cancel;
agent payments sends confirm;
event ask amount min 0 max 1000;
event approve;
event cancel;
event confirm;
on ask sample tickets = amount supports ready;
on approve commit refund because enough using latest(tickets);
on cancel when not observed(fraud) reveal fraud opposes ready;
on cancel reopen refund because fraud;
on confirm sample receipts = 1 supports paid;
on confirm resolve refund = 1 because latest(receipts);
`;

test('send({ agent }), scope(sends, { agent }), waitingRequest and dependents', async t => {
  const where = await directory(t);
  const host = await openHost({ runtime: real, source: AGENT_OUTCOME_SOURCE, store: await fileStore(where), log: true });
  try {
    assert.equal(host.waitingRequest('refund'), null);
    assert.throws(() => host.waitingRequest('missing'), error => error instanceof StarterError && error.kind === 'unknown');
    assert.throws(() => host.dependents('missing'), error => error instanceof StarterError && error.kind === 'unknown');
    assert.throws(() => host.send('ask', { amount: 50 }, { agent: '' }), TypeError);
    assert.throws(() => host.send('ask', { amount: 50 }, { unknown: true }), TypeError);

    const support = host.scope(['ask'], { agent: 'support' });
    const payments = host.scope(['confirm'], { agent: 'payments' });
    assert.deepEqual(support.events, ['ask']);
    assert.equal(support.agent, 'support');
    assert.throws(() => support.send('ask', { amount: 50 }, { agent: 'manager' }), TypeError);

    // Event outside scope is refused before touching the session or store.
    const outOfScope = await support.send('approve');
    assert.deepEqual([outOfScope.handled, outOfScope.accepted, outOfScope.rejection.origin, outOfScope.rejection.code],
      [true, false, 'input', 'unknown_event']);
    assert.equal(host.sequence, 0);
    assert.equal((await readFile(path.join(where, 'events.jsonl'), 'utf8').catch(() => '')), '');

    // Bad payload in scope returns unhandled payload error.
    const badPayload = await support.send('ask', { amount: Number.NaN });
    assert.deepEqual([badPayload.handled, badPayload.accepted, badPayload.error.kind], [false, false, 'payload']);

    // Wrong agent on host.send is refused by the runtime as input/wrong_agent.
    const wrongAgent = await host.send('ask', { amount: 50 }, { agent: 'manager' });
    assert.deepEqual([wrongAgent.handled, wrongAgent.accepted, wrongAgent.rejection.code], [true, false, 'wrong_agent']);

    // Accepted send through scope persists through host queue, log and checkpoint.
    const asked = await support.send('ask', { amount: 50 });
    assert.deepEqual([asked.handled, asked.accepted, asked.durable], [true, true, true]);
    assert.equal(host.sequence, 1);

    // Commit -> waitingRequest returns refund@1, permits is true.
    assert.equal((await host.send('approve', {}, { agent: 'manager' })).accepted, true);
    assert.equal(host.waitingRequest('refund'), 'refund@1');
    assert.equal(host.permits('refund'), true);
    assert.equal(support.waitingRequest('refund'), 'refund@1');
    assert.deepEqual(host.dependents('tickets'), dependents(host.snapshot(), 'tickets'));
    assert.equal(host.dependents('tickets').decisions[0].id, 'refund@1');

    // Reopen -> waitingRequest is null, permits is false.
    assert.equal((await host.send('cancel', {}, { agent: 'manager' })).accepted, true);
    assert.equal(host.waitingRequest('refund'), null);
    assert.equal(host.permits('refund'), false);

    // Recommit -> waitingRequest returns refund@2; resolve -> waitingRequest clears while permits stays true.
    assert.equal((await host.send('approve', {}, { agent: 'manager' })).accepted, true);
    assert.equal(host.waitingRequest('refund'), 'refund@2');
    assert.equal((await payments.send('confirm')).accepted, true);
    assert.equal(host.waitingRequest('refund'), null);
    assert.equal(host.permits('refund'), true);

    // events.jsonl carries only event, payload and optional agent, readable by parseEvents.
    const logText = await readFile(path.join(where, 'events.jsonl'), 'utf8');
    assert.deepEqual(parseEvents(logText), [
      { event: 'ask', payload: { amount: 50 }, agent: 'support' },
      { event: 'approve', payload: {}, agent: 'manager' },
      { event: 'cancel', payload: {}, agent: 'manager' },
      { event: 'approve', payload: {}, agent: 'manager' },
      { event: 'confirm', payload: {}, agent: 'payments' },
    ]);
    const checkpoint = JSON.parse(await readFile(path.join(where, 'checkpoint.json'), 'utf8'));
    assert.equal(checkpoint.schema, LOG_CHECKPOINT_SCHEMA);
    assert.match(checkpoint.log_sha256, /^[a-f0-9]{64}$/);
  } finally { await host.close(); }
});

test('log-backed store refusals: missing log members, no-log host vs log store, digest mismatch and short log', async t => {
  // Store without log/lock members is refused when log: true.
  const minimal = memoryStore();
  delete minimal.readLog;
  await assert.rejects(openHost({ runtime: real, source, store: minimal, log: true }),
    error => error instanceof StarterError && error.kind === 'store' && /does not support the event log/.test(error.message));

  // A store written WITH log: true is refused by a host opened WITHOUT log: true (by schema name).
  const logDir = await directory(t);
  const logged = await openHost({ runtime: real, source, store: await fileStore(logDir), log: true });
  await logged.send('observe', { confidence: 80 });
  await logged.close();
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(logDir) }),
    error => error instanceof StarterError && error.kind === 'store' && new RegExp(CHECKPOINT_SCHEMA).test(error.message));

  // A store written WITHOUT log: true is refused by a host opened WITH log: true.
  const plainDir = await directory(t);
  const plain = await openHost({ runtime: real, source, store: await fileStore(plainDir) });
  await plain.send('observe', { confidence: 80 });
  await plain.close();
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(plainDir), log: true }),
    error => error instanceof StarterError && error.kind === 'store' && new RegExp(LOG_CHECKPOINT_SCHEMA).test(error.message));

  // Log shorter than checkpoint sequence is refused.
  const shortDir = await directory(t);
  const h1 = await openHost({ runtime: real, source, store: await fileStore(shortDir), log: true });
  await h1.send('observe', { confidence: 80 });
  await h1.send('assess');
  await h1.close();
  const lines = (await readFile(path.join(shortDir, 'events.jsonl'), 'utf8')).trim().split('\n');
  await writeFile(path.join(shortDir, 'events.jsonl'), `${lines[0]}\n`);
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(shortDir), log: true }),
    error => error instanceof StarterError && error.kind === 'store' && /fewer than checkpoint sequence/.test(error.message));

  // Log digest mismatch is refused.
  const tamperedDir = await directory(t);
  const h2 = await openHost({ runtime: real, source, store: await fileStore(tamperedDir), log: true });
  await h2.send('observe', { confidence: 80 });
  await h2.close();
  await writeFile(path.join(tamperedDir, 'events.jsonl'), '{"event":"observe","payload":{"confidence":81}}\n');
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(tamperedDir), log: true }),
    error => error instanceof StarterError && error.kind === 'store' && /digest does not match/.test(error.message));

  // Log without checkpoint is refused.
  const orphanDir = await directory(t);
  await writeFile(path.join(orphanDir, 'events.jsonl'), '{"event":"observe","payload":{"confidence":80}}\n');
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(orphanDir), log: true }),
    error => error instanceof StarterError && error.kind === 'store' && /without a checkpoint/.test(error.message));
});

test('with log: true, durability follows the log, failed appends retry without duplicating, and torn lines truncate on replay', async t => {
  // 1. Checkpoint write failure after log append: event IS durable and comes back on restart.
  const where1 = await directory(t);
  const events = observations(7);
  const { store: store1, plan: plan1 } = failing(await fileStore(where1));
  const h1 = await openHost({ runtime: real, source, store: store1, log: true });
  for (const [event, payload] of events.slice(0, 4)) await h1.send(event, payload);
  plan1.writeCheckpoint.push('before');
  const cpFail = await h1.send(...events[4]);
  assert.deepEqual([cpFail.accepted, cpFail.durable, cpFail.archived], [true, true, false]);
  assert.match(cpFail.storeError, /writeCheckpoint failed/);
  assert.equal(h1.durable, true);
  // Checkpoint on disk is still at sequence 4, while events.jsonl has 5 lines.
  assert.equal(JSON.parse(await readFile(path.join(where1, 'checkpoint.json'), 'utf8')).sequence, 4);
  await h1.close();
  // Also append a torn trailing partial line to events.jsonl before reopening.
  await appendFile(path.join(where1, 'events.jsonl'), '{"event":"observe","payl');
  const reopened1 = await openHost({ runtime: real, source, store: await fileStore(where1), log: true });
  try {
    assert.equal(reopened1.sequence, 5);
    assert.deepEqual(reopened1.view(), reference(events.slice(0, 5)).view);
    assert.deepEqual(await reopened1.archive(), reference(events.slice(0, 5)).archive);
    for (const [event, payload] of events.slice(5)) await reopened1.send(event, payload);
    assert.deepEqual(reopened1.view(), reference(events).view);
    assert.deepEqual(await reopened1.archive(), reference(events).archive);
  } finally { await reopened1.close(); }

  // 2. Failed appendLog (before AND after writing): writes no checkpoint, re-reads log before retrying, never duplicates.
  for (const step of ['before', 'after']) {
    const where2 = await directory(t);
    const { store: store2, plan: plan2 } = failing(await fileStore(where2));
    const h2 = await openHost({ runtime: real, source, store: store2, log: true });
    try {
      await h2.send('observe', { confidence: 80 });
      plan2.appendLog.push(step);
      const failed = await h2.send('assess');
      assert.deepEqual([failed.accepted, failed.durable, failed.archived], [true, false, false], step);
      assert.equal(h2.durable, false, step);
      assert.equal(JSON.parse(await readFile(path.join(where2, 'checkpoint.json'), 'utf8')).sequence, 1, `${step}: no checkpoint written`);
      const retried = await h2.flush();
      assert.deepEqual(retried, { durable: true, archived: true }, step);
      assert.equal(h2.durable, true, step);
      const raw = (await readFile(path.join(where2, 'events.jsonl'), 'utf8')).trim().split('\n');
      assert.equal(raw.length, 2, `${step}: each event written exactly once`);
    } finally { await h2.close(); }
  }
});

test('log-backed store holds a single-writer lock across processes and recovers after SIGKILL', async t => {
  const where = await directory(t);
  // Same-process double open is refused while held, succeeds after close.
  const first = await openHost({ runtime: real, source, store: await fileStore(where), log: true });
  await assert.rejects(openHost({ runtime: real, source, store: await fileStore(where), log: true }),
    error => error instanceof StarterError && error.kind === 'store' && /held by another open host/.test(error.message));
  await first.close();
  const second = await openHost({ runtime: real, source, store: await fileStore(where), log: true });
  await second.close();

  // Cross-process lock: child holds lock -> parent is refused -> SIGKILL child -> parent reopens immediately.
  const library = new URL('../lib/', import.meta.url).href;
  const holder = `
    import { readFile } from 'node:fs/promises';
    import { openHost } from '${library}starter.mjs';
    import { fileStore } from '${library}starter-node.mjs';
    import { loadRuntimeFromDirectory } from '${library}node.mjs';
    const runtime = await loadRuntimeFromDirectory();
    const source = await readFile(process.argv[1], 'utf8');
    const host = await openHost({ runtime, source, store: await fileStore(process.argv[2]), log: true });
    await host.send('observe', { confidence: 82 });
    process.stdout.write('locked\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', holder, fixture, where], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (String(chunk).includes('locked')) resolve(); });
      child.on('exit', code => reject(new Error(`holder exited early with ${code}`)));
      child.on('error', reject);
    });
    await assert.rejects(openHost({ runtime: real, source, store: await fileStore(where), log: true }),
      error => error instanceof StarterError && error.kind === 'store' && /held by another open host/.test(error.message));
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    const recovered = await openHost({ runtime: real, source, store: await fileStore(where), log: true });
    try {
      assert.equal(recovered.sequence, 1);
      assert.equal((await recovered.send('assess')).accepted, true);
      assert.equal(recovered.permits('assessment'), true);
    } finally { await recovered.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('a process killed mid-run with log: true recovers from its lock and log, and caveat explain reads events.jsonl', async t => {
  const events = observations(40);
  const library = new URL('../lib/', import.meta.url).href;
  const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
  const runner = `
    import { readFile } from 'node:fs/promises';
    import { openHost } from '${library}starter.mjs';
    import { fileStore } from '${library}starter-node.mjs';
    import { loadRuntimeFromDirectory } from '${library}node.mjs';
    const runtime = await loadRuntimeFromDirectory();
    const source = await readFile(process.argv[1], 'utf8');
    const host = await openHost({ runtime, source, store: await fileStore(process.argv[2]), log: true });
    const events = JSON.parse(process.argv[3]);
    process.stdout.write('ready\\n');
    for (const [event, payload] of events.slice(host.sequence)) await host.send(event, payload);
    process.stdout.write('done\\n');
  `;
  for (const delay of [5, 25]) {
    const where = await directory(t);
    const child = spawn(process.execPath, ['--input-type=module', '-e', runner, fixture, where, JSON.stringify(events)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) setTimeout(() => child.kill('SIGKILL'), delay); });
      child.on('exit', resolve);
      child.on('error', reject);
    });
    const host = await openHost({ runtime: real, source, store: await fileStore(where), log: true });
    let finalSequence;
    try {
      const reached = host.sequence;
      const sent = sentBy(events, reached);
      const expected = reference(events.slice(0, sent));
      assert.deepEqual(host.view(), expected.view, `log killed after ${delay} ms at sequence ${reached}`);
      assert.deepEqual(await host.archive(), expected.archive, `log killed after ${delay} ms at sequence ${reached}`);
      for (const [event, payload] of events.slice(sent)) await host.send(event, payload);
      const expectedAll = reference(events);
      assert.deepEqual(await host.archive(), expectedAll.archive);
      finalSequence = expectedAll.view.sequence;
      assert.equal(host.sequence, finalSequence);
    } finally { await host.close(); }
    // caveat explain reads events.jsonl directly as an events file (accepted events only, line N = sequence N).
    const explained = spawnSync(process.execPath, [cli, 'explain', '--json', fixture, path.join(where, 'events.jsonl')], { encoding: 'utf8' });
    assert.equal(explained.status, 0, explained.stderr);
    const report = JSON.parse(explained.stdout);
    assert.equal(report.sequence, finalSequence);
    assert.equal(report.events.length, finalSequence);
  }
});

test('caveat review and review --all work on a starter log: true store (with declared agents) and match serve --log', async t => {
  const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
  const reviewProgram = `
claim refund_warranted;
evidence order_record from "the order system";
evidence customer_email from "the customer's email";
evidence delivery_scan from "the carrier's signed delivery scan";
caveat self_reported consequence material;
self_reported qualifies customer_email;
decisions refund limit 4;
state price = 0 min 0 max 500;
state missing = 0 min 0 max 5;
agent intake sends receive_email, receive_order;
agent reviewer sends approve_refund, record_fraud;
event receive_email amount min 1 max 500;
event receive_order;
event approve_refund;
event record_fraud;
on receive_order reveal order_record supports refund_warranted;
on receive_order set price = qualified(80, order_record);
on receive_email reveal customer_email supports refund_warranted;
on receive_email set missing = qualified(1, customer_email);
on approve_refund when missing >= 1
  commit refund because enough using price * missing retaining self_reported;
on record_fraud reveal delivery_scan opposes refund_warranted;
on record_fraud resolve refund = 0 because delivery_scan materialized self_reported;
`;
  const where = await directory(t);
  const programFile = path.join(where, 'refund.cav');
  await writeFile(programFile, reviewProgram);

  const host = await openHost({ runtime: real, source: reviewProgram, store: await fileStore(where), log: true });
  try {
    const intake = host.scope(['receive_email', 'receive_order'], { agent: 'intake' });
    const reviewer = host.scope(['approve_refund', 'record_fraud'], { agent: 'reviewer' });
    assert.equal((await intake.send('receive_email', { amount: 80 })).accepted, true);
    assert.equal((await host.send('receive_order', {}, { agent: 'reviewer' })).accepted, false);
    assert.equal((await intake.send('receive_order')).accepted, true);
    assert.equal((await reviewer.send('approve_refund')).accepted, true);
    assert.equal((await reviewer.send('record_fraud')).accepted, true);
  } finally { await host.close(); }

  const logFile = path.join(where, 'events.jsonl');
  const single = spawnSync(process.execPath, [cli, 'review', '--json', programFile, 'refund@1', logFile], { encoding: 'utf8' });
  assert.equal(single.status, 0, single.stderr);
  const starterReport = JSON.parse(single.stdout);
  assert.equal(starterReport.revision, 'refund@1');
  assert.equal(starterReport.value, 80);
  assert.equal(starterReport.decided_by.agent, 'reviewer');
  assert.deepEqual(starterReport.decisive.map(item => item.evidence), [['customer_email']]);
  assert.deepEqual(starterReport.value_only.map(item => item.evidence), [['order_record']]);
  assert.deepEqual(starterReport.came_true, [{ caveat: 'self_reported', carried_by: ['customer_email'], decisive: true }]);

  const all = spawnSync(process.execPath, [cli, 'review', '--all', '--json', where], { encoding: 'utf8' });
  assert.equal(all.status, 0, all.stderr);
  const entries = all.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].revision, 'refund@1');
  assert.equal(entries[0].decided_by.agent, 'reviewer');
  assert.deepEqual(entries[0].came_true, [{ caveat: 'self_reported', carried_by: ['customer_email'], decisive: true }]);

  // Same events driven through caveat serve --log produce byte-identical events.jsonl and matching review output.
  const serveDir = await directory(t);
  const serveLog = path.join(serveDir, 'events.jsonl');
  const served = spawnSync(process.execPath, [cli, 'serve', '--log', serveLog, programFile], {
    input: [
      { id: 1, op: 'dispatch', event: 'receive_email', payload: { amount: 80 }, agent: 'intake' },
      { id: 2, op: 'dispatch', event: 'receive_order', agent: 'reviewer' },
      { id: 3, op: 'dispatch', event: 'receive_order', agent: 'intake' },
      { id: 4, op: 'dispatch', event: 'approve_refund', agent: 'reviewer' },
      { id: 5, op: 'dispatch', event: 'record_fraud', agent: 'reviewer' },
      { id: 6, op: 'close' },
    ].map(req => JSON.stringify(req)).join('\n') + '\n',
    encoding: 'utf8',
  });
  assert.equal(served.status, 0, served.stderr);
  assert.equal(await readFile(serveLog, 'utf8'), await readFile(logFile, 'utf8'));
  const serveReviewed = spawnSync(process.execPath, [cli, 'review', '--json', programFile, 'refund@1', serveLog], { encoding: 'utf8' });
  assert.equal(serveReviewed.status, 0, serveReviewed.stderr);
  assert.deepEqual(JSON.parse(serveReviewed.stdout), starterReport);
});
