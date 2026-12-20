// Task runner (caveat-lang/run) and CLI (caveat run) tests covering
// spec/caveat-runner-0.1.md and Wall Rules 1, 2, 3, 5, 6 and 7.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { real } from './helpers.mjs';
import { undoList } from '../lib/explain.mjs';
import { MCP_STATELESS_PROTOCOL_VERSION, serveMcp } from '../lib/mcp.mjs';
import {
  RUN_SCHEMA,
  RUNNER_STATE_SCHEMA,
  RunnerError,
  createRunServer,
  openRunner,
} from '../lib/run.mjs';
import { withDefaults } from '../lib/session.mjs';
import { memoryStore, openHost, StarterError, sourceDigest } from '../lib/starter.mjs';
import { fileStore } from '../lib/starter-node.mjs';

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
const libDir = new URL('../lib/', import.meta.url).href;

// Worked refund program from docs/design/general-layer.md.
const REFUND_PROGRAM = `
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
evidence provider_error from "the payment provider's error";
evidence fraud_check from "the fraud team";
readings tickets from ticket limit 16;
readings approvals from manager limit 16;
readings starts from runner_log limit 16;
readings stops from runner_log limit 16;
readings receipts from provider limit 16;
readings failures from provider_error limit 16;
decisions refund limit 16;
identifiers limit 256;
state pending = 0;
state asked = 0;
state started = 0;
state stopped = 0;

agent support sends request_refund;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded, refund_failed;
agent ops sends refunded, refund_failed;
agent fraud sends flag_fraud;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event refund_started revision min 1 max 16, key id;
event refund_stopped revision min 1 max 16;
event refunded revision min 1 max 16, receipt id;
event refund_failed revision min 1 max 16;
event flag_fraud order id;

on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve when withdrawn(latest(tickets)) reject "This ticket was withdrawn.";
on approve sample approvals = order;
on approve when committed(refund) and not reopened(refund)
    reopen refund because latest(approvals);
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != history_count(refund) reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;
on refund_stopped when revision == history_count(refund) set stopped = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
on refund_failed sample failures = 1;
on refund_failed resolve revision(refund, revision) = 0 because latest(failures);

on flag_fraud when order != pending reject "This order is not the latest ticket.";
on flag_fraud reveal fraud_check opposes refund_due;
on flag_fraud withdraw latest(tickets) because fraud_check;
on flag_fraud when committed(refund) and not reopened(refund) and rests_on_withdrawn(refund)
    reopen refund because fraud_check;

bind refund.status = if(not committed(refund), "none",
    if(reopened(refund), "reopened", if(resolved(refund), "paid or failed",
        if(stopped == history_count(refund), "needs a person", "asked"))));
`;

// Windowed variant (Decision Series Windows 0.1) running past its window size.
const WINDOWED_REFUND_PROGRAM = `
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
readings tickets from ticket window 2;
readings approvals from manager window 2;
readings starts from runner_log window 2;
readings stops from runner_log window 2;
readings receipts from provider window 2;
decisions refund window 2;
journal window 8;
identifiers limit 256;
state pending = 0;
state asked = 0;
state current_rev = 0;
state started = 0;

agent support sends request_refund;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event refund_started revision min 1 max 1000000, key id;
event refund_stopped revision min 1 max 1000000;
event refunded revision min 1 max 1000000, receipt id;

on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve sample approvals = order;
on approve when committed(refund) and not reopened(refund)
    reopen refund because latest(approvals);
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set current_rev = current_rev + 1;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != current_rev reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
`;

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function failingStore(store) {
  const plan = {
    writeCheckpoint: [],
    appendChunks: [],
    appendLog: [],
    writeRunnerState: [],
  };
  const wrapped = { ...store };
  for (const method of Object.keys(plan)) {
    if (typeof store[method] !== 'function') continue;
    wrapped[method] = async (...args) => {
      const step = plan[method].shift();
      if (step === 'after') {
        await store[method](...args);
        throw new Error(`${method} reported failure after writing`);
      }
      if (step === 'before') throw new Error(`${method} failed`);
      if (typeof step === 'function') return step(() => store[method](...args), ...args);
      return store[method](...args);
    };
  }
  return { store: wrapped, plan };
}

function baseTask(overrides = {}) {
  return {
    agent: 'payments',
    answers: 'refund',
    start: 'refund_started',
    stop: 'refund_stopped',
    attempts: 2,
    timeout: 5_000,
    async perform() {},
    ...overrides,
  };
}

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...headers,
      },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text: data, json: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ------------------------------------------------------------------ startup & interface validation

test('startup checks runner/task declarations, revision bounds, store capabilities and runner.json', async t => {
  const where = await tempDir(t);

  // Bad options -> TypeError
  await assert.rejects(
    openRunner({ runtime: null, source: REFUND_PROGRAM, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    TypeError,
  );
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: null, agent: 'runner', tasks: [baseTask()] }),
    TypeError,
  );
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: memoryStore(), agent: 'runner', tasks: [baseTask()], generateKey: 'bad' }),
    TypeError,
  );
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: memoryStore(), agent: 'runner', tasks: [baseTask()], flushRetryDelay: -1 }),
    TypeError,
  );

  // Store missing runner methods -> RunnerError('store')
  const minimalStore = { ...memoryStore(), readRunnerState: undefined };
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: minimalStore, agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'store',
  );

  // Config checks against caveat-interface/0.1
  const badConfigs = [
    [{ agent: 'unknown_runner', tasks: [baseTask()] }, /runner agent unknown_runner/],
    [{ agent: 'runner', tasks: 'not-array' }, /tasks must be an array/],
    [{ agent: 'runner', tasks: [baseTask({ agent: 'runner' })] }, /cannot be the runner's own agent/],
    [{ agent: 'runner', tasks: [baseTask({ agent: 'ghost' })] }, /task agent ghost is not declared/],
    [{ agent: 'runner', tasks: [baseTask(), baseTask()] }, /more than one task uses agent payments/],
    [{ agent: 'runner', tasks: [baseTask({ answers: 'no_series' })] }, /not a decision series/],
    [{ agent: 'runner', tasks: [baseTask(), baseTask({ agent: 'ops' })] }, /more than one task answers series refund/],
    [{ agent: 'runner', tasks: [baseTask({ start: 'refund_stopped', stop: 'refund_stopped' })] }, /both start and stop/],
    [{ agent: 'runner', tasks: [baseTask({ start: 'approve' })] }, /must be in runner agent runner's sends list/],
    [{ agent: 'runner', tasks: [baseTask({ stop: 'refunded' })] }, /must be in runner agent runner's sends list/],
    [{ agent: 'runner', tasks: [baseTask({ attempts: 0 })] }, /attempts must be a positive integer/],
    [{ agent: 'runner', tasks: [baseTask({ timeout: 0 })] }, /timeout must be a positive finite number/],
    [{ agent: 'runner', tasks: [baseTask({ perform: null })] }, /perform must be a function/],
    [{ agent: 'runner', tasks: [baseTask({ lookup: 42 })] }, /lookup must be a function/],
  ];
  for (const [override, pattern] of badConfigs) {
    await assert.rejects(
      openRunner({ runtime: real, source: REFUND_PROGRAM, store: memoryStore(), ...override }),
      err => err instanceof RunnerError && err.kind === 'config' && pattern.test(err.message),
      String(pattern),
    );
  }

  // Narrow revision bounds refused on task event, start event and stop event.
  const narrowTaskRev = REFUND_PROGRAM.replace('event refunded revision min 1 max 16, receipt id;', 'event refunded revision min 1 max 8, receipt id;');
  await assert.rejects(
    openRunner({ runtime: real, source: narrowTaskRev, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config'
      && err.message === "task payments event refunded's revision parameter (1..8) must allow 1..16 for series refund",
  );
  const narrowStartRev = REFUND_PROGRAM.replace('event refund_started revision min 1 max 16, key id;', 'event refund_started revision min 2 max 16, key id;');
  await assert.rejects(
    openRunner({ runtime: real, source: narrowStartRev, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config' && /allow 1\.\.16/.test(err.message),
  );

  // Start missing key id, start with extra param, stop with extra param, shared start sender.
  const startNoKey = REFUND_PROGRAM
    .replace('event refund_started revision min 1 max 16, key id;', 'event refund_started revision min 1 max 16;')
    .replace('on refund_started sample starts = revision noting key;', 'on refund_started sample starts = revision;');
  await assert.rejects(
    openRunner({ runtime: real, source: startNoKey, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config' && /key parameter of type id/.test(err.message),
  );
  const startExtra = REFUND_PROGRAM.replace('event refund_started revision min 1 max 16, key id;', 'event refund_started revision min 1 max 16, key id, extra min 0 max 1;');
  await assert.rejects(
    openRunner({ runtime: real, source: startExtra, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config' && /unsupported parameter extra/.test(err.message),
  );
  const stopExtra = REFUND_PROGRAM.replace('event refund_stopped revision min 1 max 16;', 'event refund_stopped revision min 1 max 16, why id;');
  await assert.rejects(
    openRunner({ runtime: real, source: stopExtra, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config' && /unsupported parameter why/.test(err.message),
  );
  const sharedStart = REFUND_PROGRAM.replace('agent ops sends refunded, refund_failed;', 'agent ops sends refunded, refund_failed, refund_started;');
  await assert.rejects(
    openRunner({ runtime: real, source: sharedStart, store: memoryStore(), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'config' && /runner agent runner alone/.test(err.message),
  );

  // Non-log starter store is refused.
  const nonLogDir = path.join(where, 'non-log');
  const plainHost = await openHost({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(nonLogDir) });
  await plainHost.send('request_refund', { order: 'A-1', amount: 10 }, { agent: 'support' });
  await plainHost.close();
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(nonLogDir), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'store',
  );

  // Corrupt runner.json & wrong source_sha256 in runner.json are refused and release lock cleanly.
  const badStateDir = path.join(where, 'bad-state');
  const fsStore = await fileStore(badStateDir);
  await fsStore.writeRunnerState('{not json');
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(badStateDir), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'store' && /not JSON/.test(err.message),
  );
  await (await fileStore(badStateDir)).writeRunnerState(JSON.stringify({
    schema: RUNNER_STATE_SCHEMA,
    source_sha256: '0'.repeat(64),
    requests: {},
  }));
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(badStateDir), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'source',
  );
  // Lock was released on startup failure, so fixing runner.json lets openRunner succeed.
  await (await fileStore(badStateDir)).writeRunnerState(JSON.stringify({
    schema: RUNNER_STATE_SCHEMA,
    source_sha256: sourceDigest(REFUND_PROGRAM),
    requests: {},
  }));
  const okRunner = await openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(badStateDir), agent: 'runner', tasks: [baseTask()] });
  await okRunner.close();
});

// ------------------------------------------------------------------ Wall Rules 1, 2 & 5 + happy path

test('Wall Rules 1, 2 and 5: request boundary, report scoping, reserved agents, and log replay parity', async t => {
  const where = await tempDir(t);
  const programPath = path.join(where, 'refund.cav');
  const storeDir = path.join(where, 'store');
  await writeFile(programPath, REFUND_PROGRAM, 'utf8');

  let seenRequest = null;
  const wallChecks = {};
  let saveBeforeBlocked = null;
  let saveAfterBlocked = null;

  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: await fileStore(storeDir),
    agent: 'runner',
    generateKey: ({ revision }) => `rk_fixed_${revision}`,
    tasks: [baseTask({
      async perform(request, report) {
        seenRequest = request;
        wallChecks.keys = Object.keys(request).sort();
        wallChecks.requestFrozen = Object.isFrozen(request);
        wallChecks.viewFrozen = Object.isFrozen(request.view) && Object.isFrozen(request.view.bindings);
        wallChecks.groundsFrozen = Object.isFrozen(request.grounds) && Object.isFrozen(request.grounds[0]);
        wallChecks.viewMutateThrows = (() => {
          try { request.view.sequence = 999; return false; } catch { return true; }
        })();

        // Snapshot disk checkpoint before Rule 1 & Rule 2 blocked calls.
        saveBeforeBlocked = await readFile(path.join(storeDir, 'checkpoint.json'), 'utf8');

        // Wall Rule 1: events outside payments' sends list are refused without touching session/store.
        wallChecks.otherAgentEvent = await report('flag_fraud', { order: 'B-2' });
        wallChecks.runnerEvent = await report('refund_started', { revision: 1, key: 'forged' });
        wallChecks.unknownEvent = await report('no_such_event', {});

        // Wall Rule 2: report naming a different revision is refused without sending.
        wallChecks.wrongRevision = await report('refunded', { revision: 2, receipt: 're_wrong' });

        saveAfterBlocked = await readFile(path.join(storeDir, 'checkpoint.json'), 'utf8');

        // Valid answer: runner supplies revision: 1 automatically.
        wallChecks.valid = await report('refunded', { receipt: 're_10' });
      },
    })],
  });

  try {
    // Wall Rule 2: runner.send refuses runner's agent and every task's agent.
    const asRunner = await runner.send('refund_started', { revision: 1, key: 'bad' }, { agent: 'runner' });
    assert.deepEqual([asRunner.handled, asRunner.accepted, asRunner.rejection.origin, asRunner.rejection.code],
      [true, false, 'input', 'wrong_agent']);
    const asTask = await runner.send('refunded', { revision: 1, receipt: 'bad' }, { agent: 'payments' });
    assert.deepEqual([asTask.handled, asTask.accepted, asTask.rejection.origin, asTask.rejection.code],
      [true, false, 'input', 'wrong_agent']);
    assert.equal(runner.sequence, 0);

    // Application events drive the workflow.
    const req = await runner.send('request_refund', { order: 'B-2', amount: 900 }, { agent: 'support' });
    assert.equal(req.accepted, true);
    const app = await runner.send('approve', { order: 'B-2' }, { agent: 'manager' });
    assert.equal(app.accepted, true);
    await runner.idle();

    // Verify request shape & Wall Rule 1 isolation.
    assert.ok(seenRequest, 'task perform ran');
    assert.deepEqual(wallChecks.keys, ['grounds', 'id', 'key', 'revision', 'series', 'signal', 'value', 'view', 'waiting']);
    assert.equal(wallChecks.requestFrozen, true);
    assert.equal(wallChecks.viewFrozen, true);
    assert.equal(wallChecks.groundsFrozen, true);
    assert.equal(wallChecks.viewMutateThrows, true);
    assert.equal(seenRequest.id, 'refund@1');
    assert.equal(seenRequest.series, 'refund');
    assert.equal(seenRequest.revision, 1);
    assert.equal(seenRequest.key, 'rk_fixed_1');
    assert.equal(seenRequest.value, 900);
    assert.deepEqual(seenRequest.grounds, [{ name: 'tickets@1', value: 900, note: 'B-2' }]);
    assert.equal(seenRequest.waiting(), false, 'no longer waiting once resolved');

    // Rule 1 & Rule 2 refusals never touched the session or checkpoint.
    assert.deepEqual([wallChecks.otherAgentEvent.accepted, wallChecks.otherAgentEvent.rejection.code], [false, 'unknown_event']);
    assert.deepEqual([wallChecks.runnerEvent.accepted, wallChecks.runnerEvent.rejection.code], [false, 'unknown_event']);
    assert.deepEqual([wallChecks.unknownEvent.accepted, wallChecks.unknownEvent.rejection.code], [false, 'unknown_event']);
    assert.deepEqual([wallChecks.wrongRevision.accepted, wallChecks.wrongRevision.rejection.code], [false, 'payload_invalid']);
    assert.equal(saveBeforeBlocked, saveAfterBlocked, 'blocked reports left checkpoint bytes identical');

    assert.equal(wallChecks.valid.accepted, true);
    assert.equal(wallChecks.valid.durable, true);
    assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    assert.deepEqual(runner.needsAttention(), []);
    assert.equal(runner.sequence, 4);

    // Wall Rule 5: runner.explain() matches `caveat explain` replaying events.jsonl with no tasks loaded.
    const fromRunner = await runner.explain();
    const explained = spawnSync(process.execPath, [cli, 'explain', '--json', programPath, path.join(storeDir, 'events.jsonl')], { encoding: 'utf8' });
    assert.equal(explained.status, 0, explained.stderr);
    const { program: _cliProgram, ...fromCli } = JSON.parse(explained.stdout);
    assert.deepEqual(fromRunner, fromCli);
    assert.deepEqual(fromCli.events.map(e => [e.event, e.agent, e.outcome.outcome]), [
      ['request_refund', 'support', 'accepted'],
      ['approve', 'manager', 'accepted'],
      ['refund_started', 'runner', 'accepted'],
      ['refunded', 'payments', 'accepted'],
    ]);
  } finally {
    await runner.close();
  }
});

// ------------------------------------------------------------------ Wall Rule 3 (nothing else runs tasks)

test('Wall Rule 3: caveat test, caveat explain and MCP run the program without invoking tasks', async t => {
  const where = await tempDir(t);
  const programPath = path.join(where, 'refund.cav');
  const scenarioPath = path.join(where, 'refund.scenario.json');
  const eventsPath = path.join(where, 'events.jsonl');
  await writeFile(programPath, REFUND_PROGRAM, 'utf8');
  await writeFile(scenarioPath, JSON.stringify({
    schema: 'caveat-scenarios/0.1',
    source: 'refund.cav',
    scenarios: [{
      id: 'ask-without-running-task',
      title: 'approving a ticket leaves refund asked and runs no tasks',
      steps: [
        { send: 'request_refund', agent: 'support', payload: { order: 'C-1', amount: 50 } },
        { send: 'approve', agent: 'manager', payload: { order: 'C-1' } },
        { expect: { '/bindings/refund/status': 'asked', '/sequence': 2 } },
      ],
    }],
  }), 'utf8');
  await writeFile(eventsPath, [
    JSON.stringify({ event: 'request_refund', agent: 'support', payload: { order: 'C-1', amount: 50 } }),
    JSON.stringify({ event: 'approve', agent: 'manager', payload: { order: 'C-1' } }),
  ].join('\n') + '\n', 'utf8');

  const tested = spawnSync(process.execPath, [cli, 'test', '--json', scenarioPath], { encoding: 'utf8' });
  assert.equal(tested.status, 0, tested.stderr);
  const testReport = JSON.parse(tested.stdout);
  assert.equal(testReport.passed, 1);
  assert.equal(testReport.failed, 0);

  const explained = spawnSync(process.execPath, [cli, 'explain', '--json', programPath, eventsPath], { encoding: 'utf8' });
  assert.equal(explained.status, 0, explained.stderr);
  const report = JSON.parse(explained.stdout);
  assert.equal(report.sequence, 2, 'explain ran only the 2 listed events, no task or start');

  const input = new PassThrough();
  const output = new PassThrough();
  const runtimeDirectory = fileURLToPath(new URL('../../dist/pkg-reactive/', import.meta.url));
  const done = serveMcp({ runtimeDirectory, input, output });
  const rpc = await new Promise((resolve, reject) => {
    let buf = '';
    output.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(JSON.parse(buf.slice(0, nl)));
    });
    output.on('error', reject);
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'caveat_dispatch',
        arguments: {
          source: REFUND_PROGRAM,
          events: [
            { event: 'request_refund', agent: 'support', payload: { order: 'C-1', amount: 50 } },
            { event: 'approve', agent: 'manager', payload: { order: 'C-1' } },
          ],
        },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_STATELESS_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        },
      },
    })}\n`);
  });
  input.end();
  assert.equal(await done, 0);
  const body = JSON.parse(rpc.result.content[0].text);
  assert.equal(body.exitCode, 0);
  assert.equal(body.report.sequence, 2, 'MCP dispatch ran no tasks or runner events');
  assert.equal(body.report.events.length, 2);
  assert.equal(body.report.displayed.find(d => d.name === 'refund.status').value, 'asked');
});

// ------------------------------------------------------------------ Decision Series Windows 0.1 support

test('windowed decision series runs requests past its window size with monotonic revisions', async () => {
  const keys = [];
  const runner = await openRunner({
    runtime: real,
    source: WINDOWED_REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 1,
      timeout: 5_000,
      async perform(request, report) {
        keys.push([request.id, request.revision, request.value]);
        await report('refunded', { receipt: `re_${request.revision}` });
      },
    }],
  });
  try {
    for (let i = 1; i <= 5; i++) {
      assert.equal((await runner.send('request_refund', { order: `W-${i}`, amount: i * 100 }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order: `W-${i}` }, { agent: 'manager' })).accepted, true);
      await runner.idle();
    }
    assert.deepEqual(keys, [
      ['refund@1', 1, 100],
      ['refund@2', 2, 200],
      ['refund@3', 3, 300],
      ['refund@4', 4, 400],
      ['refund@5', 5, 500],
    ]);
    assert.equal(runner.waitingRequest('refund'), null);
    assert.deepEqual(runner.needsAttention(), []);
    const archived = await runner.archive();
    assert.ok(archived.some(item => item.history === 'refund' && item.record === 'refund@1'), 'retired refund@1 departed to archive');
  } finally {
    await runner.close();
  }
});

test('D120: a window series needs a revision maximum past its window, and its maximum is the most requests it answers', async () => {
  const answered = [];
  const windowTask = () => ({
    agent: 'payments',
    answers: 'refund',
    start: 'refund_started',
    stop: 'refund_stopped',
    attempts: 1,
    timeout: 5_000,
    async perform(request, report) {
      answered.push(request.revision);
      await report('refunded', { receipt: `re_${request.revision}` });
    },
  });
  const START = 'event refund_started revision min 1 max 1000000, key id;';
  const STOP = 'event refund_stopped revision min 1 max 1000000;';
  const ANSWER = 'event refunded revision min 1 max 1000000, receipt id;';

  // `window 2` with a maximum of 2 would stop at the third request: refused at
  // startup on the start, stop or answer event, as is a minimum above 1, before
  // the store is touched.
  for (const [from, to, who] of [
    [START, 'event refund_started revision min 1 max 2, key id;', 'start event refund_started\'s revision parameter (1..2)'],
    [STOP, 'event refund_stopped revision min 1 max 2;', 'stop event refund_stopped\'s revision parameter (1..2)'],
    [ANSWER, 'event refunded revision min 1 max 2, receipt id;', 'task payments event refunded\'s revision parameter (1..2)'],
    [START, 'event refund_started revision min 2 max 1000000, key id;', 'start event refund_started\'s revision parameter (2..1000000)'],
  ]) {
    const store = memoryStore();
    await assert.rejects(
      openRunner({ runtime: real, source: WINDOWED_REFUND_PROGRAM.replace(from, to), store, agent: 'runner', tasks: [windowTask()] }),
      err => err instanceof RunnerError && err.kind === 'config'
        && err.message === `${who} must allow 1..3 or more for window series refund: a window series numbers its requests without end, so this maximum is the most requests it can ever answer (declare a high one, such as 1000000000000)`,
      to,
    );
    assert.deepEqual(await store.readLog(), []);
    assert.equal(await store.readCheckpoint(), null);
    assert.equal(await store.readRunnerState(), null);
  }

  // A maximum of 3 opens and answers three requests; the fourth is refused at
  // its start (input/bound_exceeded) and waits for a person.
  const narrow = WINDOWED_REFUND_PROGRAM
    .replace(START, 'event refund_started revision min 1 max 3, key id;')
    .replace(STOP, 'event refund_stopped revision min 1 max 3;')
    .replace(ANSWER, 'event refunded revision min 1 max 3, receipt id;');
  const runner = await openRunner({ runtime: real, source: narrow, store: memoryStore(), agent: 'runner', tasks: [windowTask()] });
  try {
    for (let i = 1; i <= 4; i++) {
      assert.equal((await runner.send('request_refund', { order: `D120-${i}`, amount: i }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order: `D120-${i}` }, { agent: 'manager' })).accepted, true);
      await runner.idle();
    }
    assert.deepEqual(answered, [1, 2, 3]);
    const attention = runner.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].id, 'refund@4');
    assert.equal(attention[0].reason, 'start_refused');
    assert.equal(attention[0].refusedStart.origin, 'input');
    assert.equal(attention[0].refusedStart.code, 'bound_exceeded');
  } finally {
    await runner.close();
  }
});

test('D122: a generateKey that throws skips only its own request, says so through onError, and a later pass starts it', async () => {
  const pipeline = await readFile(new URL('../../examples/tasks/selective-pipeline/pipeline.cav', import.meta.url), 'utf8');
  let failing = true;
  const started = [];
  const reports = [];
  const cleaner = (agent, series, answer) => ({
    agent,
    answers: series,
    start: `${series}_started`,
    stop: `${series}_stopped`,
    attempts: 1,
    timeout: 5_000,
    async perform(request, report) {
      started.push(`${request.id} ${request.key}`);
      await report(answer, { normalized: 7, tag: 'clean' });
    },
  });
  const runner = await openRunner({
    runtime: real,
    source: pipeline,
    store: memoryStore(),
    agent: 'runner',
    generateKey: ({ series, revision }) => {
      if (failing && series === 'clean_prices') throw new Error('key service down');
      return `rk_${series}_${revision}`;
    },
    onError: report => {
      reports.push(report);
      throw new Error('an onError that throws changes nothing');
    },
    tasks: [
      cleaner('price_cleaner', 'clean_prices', 'prices_cleaned'),
      cleaner('rate_cleaner', 'clean_rates', 'rates_cleaned'),
    ],
  });
  try {
    assert.equal((await runner.send('ingest_prices', { batch: 'P1', raw_cents: 100 }, { agent: 'feeds' })).accepted, true);
    assert.equal((await runner.send('ingest_rates', { batch: 'R1', raw_bps: 200 }, { agent: 'feeds' })).accepted, true);
    await runner.idle();
    // The price task comes first in every pass and its key always failed; the
    // rate request still started. A failed key used to end the whole pass.
    assert.deepEqual(started, ['clean_rates@1 rk_clean_rates_1']);
    assert.equal(runner.waitingRequest('clean_prices'), 'clean_prices@1');
    assert.equal(runner.waitingRequest('clean_rates'), null);
    assert.ok(reports.length >= 2, 'each pass that reached the price request said why it did not start it');
    for (const report of reports) {
      assert.ok(Object.isFrozen(report));
      assert.equal(report.error.message, 'key service down');
      assert.deepEqual({ ...report, error: null }, { step: 'key', id: 'clean_prices@1', series: 'clean_prices', revision: 1, error: null });
    }
    assert.deepEqual(runner.needsAttention(), [], 'a request that never started has no failed try to list');

    failing = false;
    await runner.flush();
    await runner.idle();
    assert.deepEqual(started, ['clean_rates@1 rk_clean_rates_1', 'clean_prices@1 rk_clean_prices_1']);
    assert.equal(runner.waitingRequest('clean_prices'), null);
  } finally {
    await runner.close();
  }
  await assert.rejects(
    openRunner({ runtime: real, source: pipeline, store: memoryStore(), agent: 'runner', tasks: [], onError: 'log' }),
    { name: 'TypeError', message: 'onError must be a function' },
  );
});

test('D122: each failed try and lookup says why in runner.json, needsAttention and onError, and a restart keeps it', async t => {
  const storeDir = await tempDir(t);
  const reports = [];
  let tries = 0;
  let lookups = 0;
  const open = async () => openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: await fileStore(storeDir),
    agent: 'runner',
    onError: report => { reports.push(report); },
    tasks: [baseTask({
      attempts: 3,
      timeout: 250,
      async perform(request) {
        tries += 1;
        if (tries === 1) throw new Error('provider said 502');
        if (tries === 2) await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        // The third try returns without reporting an answer.
      },
      async lookup() { lookups += 1; },
    })],
  });
  const failures = [
    { step: 'perform', attempt: 1, reason: 'error' },
    { step: 'perform', attempt: 2, reason: 'timed_out' },
    { step: 'perform', attempt: 3, reason: 'no_answer' },
    { step: 'lookup', reason: 'no_answer' },
  ];

  const runner1 = await open();
  try {
    await runner1.send('request_refund', { order: 'F-1', amount: 120 }, { agent: 'support' });
    await runner1.send('approve', { order: 'F-1' }, { agent: 'manager' });
    await runner1.idle();
    assert.deepEqual([tries, lookups], [3, 1]);
    const attention = runner1.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].reason, 'stopped');
    assert.deepEqual(attention[0].failures, failures);
    assert.ok(Object.isFrozen(attention[0].failures) && attention[0].failures.every(Object.isFrozen));
    assert.deepEqual(reports.map(({ error, ...rest }) => rest),
      failures.map(failure => ({ ...failure, id: 'refund@1', series: 'refund', revision: 1 })));
    assert.equal(reports[0].error.message, 'provider said 502');
    assert.deepEqual(reports.slice(1).map(report => report.error), [undefined, undefined, undefined]);
    const stored = JSON.parse(await readFile(path.join(storeDir, 'runner.json'), 'utf8'));
    assert.deepEqual(stored.requests['refund@1'].failures, failures, 'runner.json keeps only the step, try and reason');
  } finally {
    await runner1.close();
  }

  const runner2 = await open();
  try {
    await runner2.idle();
    assert.deepEqual([tries, lookups], [3, 1], 'a restart runs no try or lookup again');
    assert.deepEqual(runner2.needsAttention()[0].failures, failures);
    assert.equal(reports.length, 4);
  } finally {
    await runner2.close();
  }
});

test('D122: caveat run writes one line to stderr for each failed try and lookup', async t => {
  const dir = await tempDir(t);
  const programPath = path.join(dir, 'refund.cav');
  const tasksPath = path.join(dir, 'tasks.mjs');
  await writeFile(programPath, REFUND_PROGRAM, 'utf8');
  await writeFile(tasksPath, `
    let tries = 0;
    export const agent = 'runner';
    export const tasks = [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 2,
      timeout: 5000,
      async perform() {
        tries += 1;
        if (tries === 1) throw new Error('provider said 502');
      },
      async lookup() {},
    }];
  `, 'utf8');
  const input = [
    JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', agent: 'support', payload: { order: 'E-1', amount: 70 } }),
    JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', agent: 'manager', payload: { order: 'E-1' } }),
    JSON.stringify({ id: 3, op: 'idle' }),
    JSON.stringify({ id: 4, op: 'needsAttention' }),
    JSON.stringify({ id: 5, op: 'close' }),
  ].join('\n') + '\n';
  const res = spawnSync(process.execPath, [cli, 'run', '--tasks', tasksPath, '--store', path.join(dir, 'store'), programPath], {
    input,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, [
    'caveat run: refund@1 perform try 1 error: provider said 502',
    'caveat run: refund@1 perform try 2 no_answer',
    'caveat run: refund@1 lookup no_answer',
  ].join('\n') + '\n');
  const lines = res.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.find(line => line.id === 4).requests[0].failures, [
    { step: 'perform', attempt: 1, reason: 'error' },
    { step: 'perform', attempt: 2, reason: 'no_answer' },
    { step: 'lookup', reason: 'no_answer' },
  ]);
});

// ------------------------------------------------------------------ Wall Rule 6: retries, idempotency, timeout, lookup, stop, ops

test('Wall Rule 6: retries reuse the same key, timeout closes try report, and external service executes once', async () => {
  // Fake idempotent payment service: executes at most once per idempotencyKey.
  const ledger = new Map();
  let chargeCount = 0;
  function pay(key, amount) {
    if (!ledger.has(key)) {
      chargeCount += 1;
      ledger.set(key, { id: `re_${chargeCount}`, amount });
    }
    return ledger.get(key);
  }

  const seenKeys = [];
  let lateReportResult = null;
  const lateReportDone = deferred();
  let tryNum = 0;

  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      attempts: 3,
      timeout: 40,
      async perform(request, report) {
        tryNum += 1;
        seenKeys.push(request.key);
        if (tryNum === 1) {
          // Execute external side effect, then throw before reporting.
          pay(request.key, request.value);
          throw new Error('network dropped after charge');
        }
        if (tryNum === 2) {
          // Hang past timeout; verify signal aborts and report becomes closed.
          await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
          lateReportResult = await report('refunded', { receipt: 're_after_timeout' });
          lateReportDone.resolve();
          return;
        }
        const paid = pay(request.key, request.value);
        await report('refunded', { receipt: paid.id });
      },
    })],
  });

  try {
    await runner.send('request_refund', { order: 'R-1', amount: 250 }, { agent: 'support' });
    await runner.send('approve', { order: 'R-1' }, { agent: 'manager' });
    await runner.idle();
    await lateReportDone.promise;

    assert.equal(tryNum, 3);
    assert.equal(seenKeys.length, 3);
    assert.equal(new Set(seenKeys).size, 1, 'every retry received the exact same idempotency key');
    assert.equal(chargeCount, 1, 'external charge executed only once across retries');
    assert.deepEqual(lateReportResult, {
      handled: false,
      accepted: false,
      durable: true,
      error: { kind: 'closed', message: 'this try is closed' },
    });
    assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    assert.deepEqual(runner.needsAttention(), []);
  } finally {
    await runner.close();
  }
});

test('Wall Rule 6: lookup rescues exhausted tries without sending stop', async () => {
  const paidByKey = new Map();
  let performCalls = 0;
  let lookupCalls = 0;

  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      attempts: 2,
      async perform(request) {
        performCalls += 1;
        if (!paidByKey.has(request.key)) paidByKey.set(request.key, 're_recovered');
        throw new Error('response lost');
      },
      async lookup(request, report) {
        lookupCalls += 1;
        const found = paidByKey.get(request.key);
        if (found) await report('refunded', { receipt: found });
      },
    })],
  });

  try {
    await runner.send('request_refund', { order: 'L-1', amount: 400 }, { agent: 'support' });
    await runner.send('approve', { order: 'L-1' }, { agent: 'manager' });
    await runner.idle();

    assert.equal(performCalls, 2);
    assert.equal(lookupCalls, 1);
    assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    assert.deepEqual(runner.needsAttention(), []);
    const explained = await runner.explain();
    assert.equal(explained.events.some(e => e.event === 'refund_stopped'), false, 'no stop sent when lookup answered');
  } finally {
    await runner.close();
  }
});

test('Wall Rule 6: stop hands off to needsAttention, restart never repeats lookup, and ops settles', async t => {
  const storeDir = await tempDir(t);
  let performCalls = 0;
  let lookupCalls = 0;
  const makeTask = () => baseTask({
    attempts: 2,
    async perform() {
      performCalls += 1;
      throw new Error('provider down');
    },
    async lookup() {
      lookupCalls += 1;
      // Provider reports nothing found.
    },
  });

  const runner1 = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  let startedKey;
  try {
    await runner1.send('request_refund', { order: 'S-1', amount: 120 }, { agent: 'support' });
    await runner1.send('approve', { order: 'S-1' }, { agent: 'manager' });
    await runner1.idle();

    assert.equal(performCalls, 2);
    assert.equal(lookupCalls, 1);
    assert.equal(runner1.view().bindings.refund.status, 'needs a person');
    const attention = runner1.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].id, 'refund@1');
    assert.equal(attention[0].reason, 'stopped');
    assert.equal(attention[0].waiting, true);
    assert.deepEqual(attention[0].refusedReports, []);
    startedKey = attention[0].key;
    assert.ok(startedKey);
  } finally {
    await runner1.close();
  }

  // Reopen: neither perform nor lookup runs again; ops settles the stopped request.
  const runner2 = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  try {
    await runner2.idle();
    assert.equal(performCalls, 2, 'restart did not retry perform');
    assert.equal(lookupCalls, 1, 'restart did not repeat lookup');
    assert.equal(runner2.needsAttention().length, 1);
    assert.equal(runner2.needsAttention()[0].key, startedKey);

    const settled = await runner2.send('refunded', { revision: 1, receipt: 're_ops_1' }, { agent: 'ops' });
    assert.equal(settled.accepted, true);
    await runner2.idle();
    assert.deepEqual(runner2.needsAttention(), []);
    assert.equal(runner2.view().bindings.refund.status, 'paid or failed');
  } finally {
    await runner2.close();
  }
});

test('Wall Rule 6: policy-refused task report halts retries, records refused_reports in runner.json and surfaces in needsAttention', async t => {
  const storeDir = await tempDir(t);
  const strictProgram = REFUND_PROGRAM.replace(
    'on refund_failed sample failures = 1;',
    'on refund_failed reject "Provider failure requires manual sign-off.";\non refund_failed sample failures = 1;',
  );
  let performCalls = 0;
  let lookupCalls = 0;
  const makeTask = () => baseTask({
    attempts: 3,
    async perform(_request, report) {
      performCalls += 1;
      await report('refund_failed', {});
    },
    async lookup() {
      lookupCalls += 1;
    },
  });

  const runner1 = await openRunner({
    runtime: real,
    source: strictProgram,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  try {
    await runner1.send('request_refund', { order: 'P-1', amount: 300 }, { agent: 'support' });
    await runner1.send('approve', { order: 'P-1' }, { agent: 'manager' });
    await runner1.idle();

    assert.equal(performCalls, 1, 'stopped retrying after program refused report');
    assert.equal(lookupCalls, 1);
    const attention = runner1.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].reason, 'stopped');
    // D122: refusedReports already says why the try failed, so only the lookup is listed.
    assert.deepEqual(attention[0].failures, [{ step: 'lookup', reason: 'no_answer' }]);
    assert.deepEqual(attention[0].refusedReports, [{
      event: 'refund_failed',
      payload: { revision: 1 },
      rejection: {
        origin: 'policy',
        code: 'reject',
        message: 'Provider failure requires manual sign-off.',
      },
    }]);
  } finally {
    await runner1.close();
  }

  // Persisted across restart in runner.json.
  const runner2 = await openRunner({
    runtime: real,
    source: strictProgram,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  try {
    await runner2.idle();
    assert.equal(performCalls, 1);
    assert.equal(lookupCalls, 1);
    assert.equal(runner2.needsAttention()[0].refusedReports[0].rejection.message, 'Provider failure requires manual sign-off.');
  } finally {
    await runner2.close();
  }
});

test('Wall Rule 6: already_resolved during an active try aborts signal and ends request without stop', async () => {
  const started = deferred();
  const proceed = deferred();
  let signalAborted = false;
  let waitingAfterOps = true;
  let lateReport = null;
  let lookupCalls = 0;

  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      attempts: 3,
      async perform(request, report) {
        started.resolve();
        await proceed.promise;
        signalAborted = request.signal.aborted;
        waitingAfterOps = request.waiting();
        lateReport = await report('refunded', { receipt: 're_second' });
      },
      async lookup() { lookupCalls += 1; },
    })],
  });

  try {
    await runner.send('request_refund', { order: 'A-9', amount: 75 }, { agent: 'support' });
    await runner.send('approve', { order: 'A-9' }, { agent: 'manager' });
    await started.promise;

    const opsRes = await runner.send('refunded', { revision: 1, receipt: 're_ops_first' }, { agent: 'ops' });
    assert.equal(opsRes.accepted, true);
    proceed.resolve();
    await runner.idle();

    assert.equal(signalAborted, true);
    assert.equal(waitingAfterOps, false);
    assert.deepEqual([lateReport.handled, lateReport.accepted, lateReport.rejection.origin, lateReport.rejection.code],
      [true, false, 'evaluation', 'already_resolved']);
    assert.equal(lookupCalls, 0);
    assert.deepEqual(runner.needsAttention(), []);
    assert.equal((await runner.explain()).events.some(e => e.event === 'refund_stopped'), false);
  } finally {
    await runner.close();
  }
});

// ------------------------------------------------------------------ Wall Rule 7: durable start, reopen, refused start

test('Wall Rule 7: failed appendLog on start retries via flush and runs perform only once durable', async t => {
  const storeDir = await tempDir(t);
  const { store, plan } = failingStore(await fileStore(storeDir));
  let logLinesWhenPerformRan = 0;

  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store,
    agent: 'runner',
    flushRetryDelay: 1,
    tasks: [baseTask({
      async perform(request, report) {
        const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n');
        logLinesWhenPerformRan = lines.length;
        assert.equal(JSON.parse(lines[2]).event, 'refund_started');
        assert.equal(JSON.parse(lines[2]).payload.key, request.key);
        await report('refunded', { receipt: 're_durable' });
      },
    })],
  });

  try {
    await runner.send('request_refund', { order: 'D-1', amount: 80 }, { agent: 'support' });
    // Fail the 3rd appendLog (which is refund_started) twice: once before writing, once after writing!
    plan.appendLog.push(undefined, 'before', 'after');
    await runner.send('approve', { order: 'D-1' }, { agent: 'manager' });
    await runner.idle();

    assert.equal(logLinesWhenPerformRan, 3, 'refund_started was durable in events.jsonl before perform ran');
    const finalLines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(finalLines.length, 4, 'no duplicate event lines after before/after append failures');
  } finally {
    await runner.close();
  }
});

test('Wall Rule 7: flag_fraud reopening mid-flight aborts signal; late answer or lookup/stop both work cleanly', async () => {
  // Case A: task already paid before fraud flag and records late answer on refund@1.
  const startedA = deferred();
  const resumeA = deferred();
  let signalA = false;
  let waitingA = true;
  const runnerA = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      async perform(request, report) {
        startedA.resolve();
        await resumeA.promise;
        signalA = request.signal.aborted;
        waitingA = request.waiting();
        const res = await report('refunded', { receipt: 're_late_1' });
        assert.equal(res.accepted, true);
      },
    })],
  });
  try {
    await runnerA.send('request_refund', { order: 'F-1', amount: 900 }, { agent: 'support' });
    await runnerA.send('approve', { order: 'F-1' }, { agent: 'manager' });
    await startedA.promise;
    const flagged = await runnerA.send('flag_fraud', { order: 'F-1' }, { agent: 'fraud' });
    assert.equal(flagged.accepted, true);
    resumeA.resolve();
    await runnerA.idle();

    assert.equal(signalA, true);
    assert.equal(waitingA, false);
    assert.deepEqual(runnerA.needsAttention(), []);
    const explained = await runnerA.explain();
    assert.deepEqual(explained.events.map(e => e.event), ['request_refund', 'approve', 'refund_started', 'flag_fraud', 'refunded']);
  } finally {
    await runnerA.close();
  }

  // Case B: task respects request.signal and returns without paying -> no retry, lookup once, stop sent.
  const startedB = deferred();
  let performB = 0;
  let lookupB = 0;
  const runnerB = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      attempts: 3,
      async perform(request) {
        performB += 1;
        startedB.resolve();
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
      },
      async lookup() { lookupB += 1; },
    })],
  });
  try {
    await runnerB.send('request_refund', { order: 'F-2', amount: 500 }, { agent: 'support' });
    await runnerB.send('approve', { order: 'F-2' }, { agent: 'manager' });
    await startedB.promise;
    await runnerB.send('flag_fraud', { order: 'F-2' }, { agent: 'fraud' });
    await runnerB.idle();

    assert.equal(performB, 1, 'reopened request is not retried');
    assert.equal(lookupB, 1);
    const attention = runnerB.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].id, 'refund@1');
    assert.equal(attention[0].reason, 'stopped');
    assert.equal(attention[0].waiting, false);
  } finally {
    await runnerB.close();
  }
});

test('Wall Rule 7: refused start is persisted in runner.json, listed in needsAttention, and not retried on restart', async t => {
  const storeDir = await tempDir(t);
  const blockedStartProgram = REFUND_PROGRAM.replace(
    'on refund_started when started == revision reject "This refund has already started.";',
    'on refund_started reject "Starts paused by maintenance window.";',
  );
  let performCalls = 0;
  const makeTask = () => baseTask({
    async perform() { performCalls += 1; },
  });

  const runner1 = await openRunner({
    runtime: real,
    source: blockedStartProgram,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  try {
    await runner1.send('request_refund', { order: 'M-1', amount: 60 }, { agent: 'support' });
    await runner1.send('approve', { order: 'M-1' }, { agent: 'manager' });
    await runner1.idle();

    assert.equal(performCalls, 0);
    assert.equal(runner1.sequence, 2);
    const attention = runner1.needsAttention();
    assert.equal(attention.length, 1);
    assert.equal(attention[0].id, 'refund@1');
    assert.equal(attention[0].reason, 'start_refused');
    assert.equal(attention[0].waiting, true);
    assert.equal(attention[0].refusedStart.message, 'Starts paused by maintenance window.');
  } finally {
    await runner1.close();
  }

  // Reopen: still not started again, perform still never called.
  const runner2 = await openRunner({
    runtime: real,
    source: blockedStartProgram,
    store: await fileStore(storeDir),
    agent: 'runner',
    tasks: [makeTask()],
  });
  try {
    await runner2.idle();
    assert.equal(performCalls, 0);
    assert.equal(runner2.sequence, 2);
    assert.equal(runner2.needsAttention()[0].reason, 'start_refused');
  } finally {
    await runner2.close();
  }
});

// ------------------------------------------------------------------ Crash-and-restart matrix

test('crash-and-restart matrix recovers cleanly at every boundary without duplicate external work', async t => {
  // 1. Crash after durable refund_started, before perform runs (writeRunnerState fails on first open).
  {
    const dir = await tempDir(t);
    const { store, plan } = failingStore(await fileStore(dir));
    plan.writeRunnerState.push('before');
    let firstPerform = 0;
    const r1 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store,
      agent: 'runner',
      generateKey: () => 'rk_crash_1',
      tasks: [baseTask({
        async perform() { firstPerform += 1; },
      })],
    });
    await r1.send('request_refund', { order: 'K-1', amount: 110 }, { agent: 'support' });
    await r1.send('approve', { order: 'K-1' }, { agent: 'manager' });
    await r1.idle();
    await r1.close();
    assert.equal(firstPerform, 0, 'perform never ran when runner.json write failed');

    let resumedKey = null;
    const r2 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      generateKey: () => 'rk_should_not_be_used',
      tasks: [baseTask({
        async perform(request, report) {
          resumedKey = request.key;
          await report('refunded', { receipt: 're_k1' });
        },
      })],
    });
    try {
      await r2.idle();
      assert.equal(resumedKey, 'rk_crash_1', 'resumed with recorded key from events.jsonl');
      assert.equal(r2.sequence, 4);
    } finally {
      await r2.close();
    }
  }

  // 2. Crash after external work succeeded (attempts: 1 persisted, process died before reporting) -> restart uses lookup once (attempts: 1).
  {
    const dir = await tempDir(t);
    const provider = new Map();
    const crashed = deferred();
    const r1 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      generateKey: () => 'rk_crash_2',
      tasks: [baseTask({
        attempts: 1,
        async perform(request) {
          provider.set(request.key, 're_k2');
          crashed.resolve();
          // Simulate abrupt close while perform is in-flight.
          await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        },
      })],
    });
    await r1.send('request_refund', { order: 'K-2', amount: 220 }, { agent: 'support' });
    await r1.send('approve', { order: 'K-2' }, { agent: 'manager' });
    await crashed.promise;
    await r1.close();

    // Restart: attempts is already 1 (== max 1), so perform does NOT re-run; lookup finds re_k2 and reports it!
    let perform2 = 0;
    let lookup2 = 0;
    const r2 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [baseTask({
        attempts: 1,
        async perform() { perform2 += 1; },
        async lookup(request, report) {
          lookup2 += 1;
          const id = provider.get(request.key);
          if (id) await report('refunded', { receipt: id });
        },
      })],
    });
    try {
      await r2.idle();
      assert.equal(perform2, 0);
      assert.equal(lookup2, 1);
      assert.equal(r2.view().bindings.refund.status, 'paid or failed');
    } finally {
      await r2.close();
    }
  }

  // 3. Crash mid-lookup (lookup_called: true persisted before crash) -> restart skips lookup and sends stop.
  {
    const dir = await tempDir(t);
    const inLookup = deferred();
    const r1 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [baseTask({
        attempts: 1,
        async perform() { throw new Error('boom'); },
        async lookup(request) {
          inLookup.resolve();
          await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        },
      })],
    });
    await r1.send('request_refund', { order: 'K-3', amount: 330 }, { agent: 'support' });
    await r1.send('approve', { order: 'K-3' }, { agent: 'manager' });
    await inLookup.promise;
    await r1.close();

    let perform2 = 0;
    let lookup2 = 0;
    const r2 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [baseTask({
        attempts: 1,
        async perform() { perform2 += 1; },
        async lookup() { lookup2 += 1; },
      })],
    });
    try {
      await r2.idle();
      assert.equal(perform2, 0);
      assert.equal(lookup2, 0, 'lookup is never called twice across restarts');
      assert.equal(r2.needsAttention()[0].reason, 'stopped');
    } finally {
      await r2.close();
    }
  }

  // 4. Crash after refund_started, then reopened while offline -> restart does not run perform, runs lookup/stop.
  {
    const dir = await tempDir(t);
    const host = await openHost({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(dir), log: true });
    await host.send('request_refund', { order: 'K-4', amount: 440 }, { agent: 'support' });
    await host.send('approve', { order: 'K-4' }, { agent: 'manager' });
    await host.send('refund_started', { revision: 1, key: 'rk_k4' }, { agent: 'runner' });
    await host.send('flag_fraud', { order: 'K-4' }, { agent: 'fraud' });
    await host.close();

    let performCalls = 0;
    let lookupKey = null;
    const r = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(dir),
      agent: 'runner',
      tasks: [baseTask({
        attempts: 3,
        async perform() { performCalls += 1; },
        async lookup(request) { lookupKey = request.key; },
      })],
    });
    try {
      await r.idle();
      assert.equal(performCalls, 0, 'reopened request is not passed to perform after restart');
      assert.equal(lookupKey, 'rk_k4');
      assert.equal(r.needsAttention()[0].reason, 'stopped');
      assert.equal(r.needsAttention()[0].waiting, false);
    } finally {
      await r.close();
    }
  }
});

// ------------------------------------------------------------------ Single-writer lock & SIGKILL recovery

test('single-writer lock blocks second runner and log-backed host, and recovers after SIGKILL', async t => {
  const dir = await tempDir(t);
  const programPath = path.join(dir, 'refund.cav');
  const storeDir = path.join(dir, 'store');
  await writeFile(programPath, REFUND_PROGRAM, 'utf8');

  // Same-process lock conflict.
  const first = await openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(storeDir), agent: 'runner', tasks: [baseTask()] });
  await assert.rejects(
    openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(storeDir), agent: 'runner', tasks: [baseTask()] }),
    err => err instanceof RunnerError && err.kind === 'store' && /held by another open host/.test(err.message),
  );
  await assert.rejects(
    openHost({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(storeDir), log: true }),
    err => err instanceof StarterError && err.kind === 'store' && /held by another open host/.test(err.message),
  );
  await first.close();

  // Cross-process lock: child opens runner and holds store.lock -> parent refused -> SIGKILL -> parent reclaims lock.
  const holderScript = `
    import { readFile } from 'node:fs/promises';
    import { openRunner } from '${libDir}run.mjs';
    import { fileStore } from '${libDir}starter-node.mjs';
    import { loadRuntimeFromDirectory } from '${libDir}node.mjs';
    const runtime = await loadRuntimeFromDirectory();
    const source = await readFile(process.argv[1], 'utf8');
    const runner = await openRunner({
      runtime, source, store: await fileStore(process.argv[2]), agent: 'runner',
      tasks: [{
        agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
        async perform() { await new Promise(() => {}); },
      }],
    });
    await runner.send('request_refund', { order: 'LOCK-1', amount: 100 }, { agent: 'support' });
    await runner.send('approve', { order: 'LOCK-1' }, { agent: 'manager' });
    // Wait until refund_started is durable in the log before signalling locked.
    while (runner.sequence < 3) await new Promise(r => setTimeout(r, 10));
    process.stdout.write('locked\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', holderScript, programPath, storeDir], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (String(chunk).includes('locked')) resolve(); });
      child.on('exit', code => reject(new Error(`holder exited early with ${code}`)));
      child.on('error', reject);
    });

    await assert.rejects(
      openRunner({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(storeDir), agent: 'runner', tasks: [baseTask()] }),
      err => err instanceof RunnerError && err.kind === 'store' && /held by another open host/.test(err.message),
    );
    await assert.rejects(
      openHost({ runtime: real, source: REFUND_PROGRAM, store: await fileStore(storeDir), log: true }),
      err => err instanceof StarterError && err.kind === 'store' && /held by another open host/.test(err.message),
    );

    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;

    // Immediately reclaim lock and finish the started request cleanly.
    let answered = false;
    const recovered = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      tasks: [baseTask({
        attempts: 2,
        async perform(request, report) {
          answered = true;
          await report('refunded', { receipt: 're_reclaimed' });
        },
      })],
    });
    try {
      await recovered.idle();
      assert.equal(answered, true);
      assert.equal(recovered.view().bindings.refund.status, 'paid or failed');
      assert.equal(recovered.sequence, 4);
    } finally {
      await recovered.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

// ------------------------------------------------------------------ createRunServer & `caveat run` CLI

test('createRunServer handles all ops and permanently refuses restore, drainArchive, and reserved agents', async () => {
  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: memoryStore(),
    agent: 'runner',
    tasks: [baseTask({
      async perform(request, report) {
        await report('refunded', { receipt: `re_${request.revision}` });
      },
    })],
  });
  const server = createRunServer({ runner, program: 'refund.cav', storePath: 'mem', runtime: real.identity });
  assert.equal(server.ready.schema, RUN_SCHEMA);
  assert.equal(server.ready.ready, true);

  const send = async obj => (await server.handle(JSON.stringify(obj))).response;

  const r1 = await send({ id: 1, op: 'dispatch', event: 'request_refund', agent: 'support', payload: { order: 'S-1', amount: 50 } });
  assert.equal(r1.ok, true);
  assert.equal(r1.outcome, 'accepted');
  const r2 = await send({ id: 2, op: 'dispatch', event: 'approve', agent: 'manager', payload: { order: 'S-1' } });
  assert.equal(r2.ok, true);
  const idle = await send({ id: 3, op: 'idle' });
  assert.equal(idle.ok, true);
  assert.equal(idle.sequence, 4);

  const view = await send({ id: 4, op: 'view' });
  assert.equal(view.view.bindings.refund.status, 'paid or failed');
  const snap = await send({ id: 5, op: 'snapshot' });
  assert.equal(snap.snapshot.sequence, 4);
  const exp = await send({ id: 6, op: 'explain' });
  assert.equal(exp.report.events.length, 4);
  const deps = await send({ id: 7, op: 'dependents', of: 'tickets' });
  assert.equal(deps.ok, true);
  const att = await send({ id: 8, op: 'needsAttention' });
  assert.deepEqual(att.requests, []);

  // Reserved agents rejected as input/wrong_agent.
  const asRunner = await send({ id: 9, op: 'dispatch', event: 'refund_started', agent: 'runner', payload: { revision: 1, key: 'x' } });
  assert.equal(asRunner.ok, true);
  assert.equal(asRunner.outcome, 'rejected');
  assert.equal(asRunner.code, 'wrong_agent');
  const asTask = await send({ id: 10, op: 'dispatch', event: 'refunded', agent: 'payments', payload: { revision: 1, receipt: 'x' } });
  assert.equal(asTask.outcome, 'rejected');
  assert.equal(asTask.code, 'wrong_agent');

  // restore and drainArchive permanently refused.
  const restore = await send({ id: 11, op: 'restore', save: '{}' });
  assert.deepEqual([restore.ok, restore.error.kind], [false, 'request']);
  const drain = await send({ id: 12, op: 'drainArchive' });
  assert.deepEqual([drain.ok, drain.error.kind], [false, 'request']);

  // The undo list of the runner's session (Untrusted Sources 0.1, section 3); it takes no field.
  const undo = await send({ id: 14, op: 'undoList' });
  assert.deepEqual(undo, { id: 14, ok: true, report: undoList(runner.snapshot()) });
  assert.deepEqual([undo.report.schema, undo.report.sequence], ['caveat-undo/0.1', runner.sequence]);
  const undoExtra = await send({ id: 15, op: 'undoList', of: 'tickets' });
  assert.deepEqual([undoExtra.ok, undoExtra.error.kind], [false, 'request']);

  const closed = await server.handle(JSON.stringify({ id: 13, op: 'close' }));
  assert.equal(closed.response.ok, true);
  assert.equal(closed.exit, 0);
});

test('caveat run CLI: stdio JSON lines, --http auth/security, and usage exit status 2', async t => {
  const dir = await tempDir(t);
  const programPath = path.join(dir, 'refund.cav');
  const tasksPath = path.join(dir, 'tasks.mjs');
  await writeFile(programPath, REFUND_PROGRAM, 'utf8');
  await writeFile(tasksPath, `
    export const agent = 'runner';
    export const tasks = [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 2,
      timeout: 5000,
      async perform(request, report) {
        await report('refunded', { receipt: 're_cli_' + request.revision });
      },
    }];
  `, 'utf8');

  // 1. Exit status 2 on bad invocations (missing --tasks, missing --store, forbidden flags).
  for (const badArgs of [
    ['run', programPath],
    ['run', '--tasks', tasksPath, programPath],
    ['run', '--tasks', tasksPath, '--store', path.join(dir, 's0'), '--allow-restore', programPath],
    ['run', '--tasks', tasksPath, '--store', path.join(dir, 's0'), '--allow-drain-archive', programPath],
    ['run', '--tasks', path.join(dir, 'missing.mjs'), '--store', path.join(dir, 's0'), programPath],
  ]) {
    const res = spawnSync(process.execPath, [cli, ...badArgs], { encoding: 'utf8' });
    assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${res.status}: ${res.stderr}`);
  }

  // 2. Stdio JSON lines mode.
  {
    const storeDir = path.join(dir, 'stdio-store');
    const input = [
      JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', agent: 'support', payload: { order: 'CLI-1', amount: 70 } }),
      JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', agent: 'manager', payload: { order: 'CLI-1' } }),
      JSON.stringify({ id: 3, op: 'idle' }),
      JSON.stringify({ id: 4, op: 'view' }),
      JSON.stringify({ id: 5, op: 'dispatch', event: 'refunded', agent: 'payments', payload: { revision: 1, receipt: 'forged' } }),
      JSON.stringify({ id: 6, op: 'restore', save: '{}' }),
      JSON.stringify({ id: 7, op: 'drainArchive' }),
      JSON.stringify({ id: 8, op: 'needsAttention' }),
      JSON.stringify({ id: 9, op: 'close' }),
    ].join('\n') + '\n';
    const res = spawnSync(process.execPath, [cli, 'run', '--tasks', tasksPath, '--store', storeDir, programPath], {
      input,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines[0].schema, RUN_SCHEMA);
    assert.equal(lines[0].ready, true);
    assert.equal(lines[0].agent, 'runner');
    assert.equal(lines[1].outcome, 'accepted');
    assert.equal(lines[2].outcome, 'accepted');
    assert.equal(lines[3].sequence, 4);
    assert.equal(lines[4].view.bindings.refund.status, 'paid or failed');
    assert.equal(lines[5].outcome, 'rejected');
    assert.equal(lines[5].code, 'wrong_agent');
    assert.equal(lines[6].ok, false);
    assert.equal(lines[6].error.kind, 'request');
    assert.equal(lines[7].ok, false);
    assert.equal(lines[7].error.kind, 'request');
    assert.deepEqual(lines[8].requests, []);
    assert.equal(lines[9].ok, true);
  }

  // 3. --http 0 mode (without and with --allow-close).
  for (const allowClose of [false, true]) {
    const storeDir = path.join(dir, allowClose ? 'http-allow-close' : 'http-no-close');
    const args = [cli, 'run', '--http', '0', '--tasks', tasksPath, '--store', storeDir, ...(allowClose ? ['--allow-close'] : []), programPath];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    try {
      const readyLine = await new Promise((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', chunk => {
          buf += String(chunk);
          const nl = buf.indexOf('\n');
          if (nl >= 0) resolve(JSON.parse(buf.slice(0, nl)));
        });
        child.on('exit', code => reject(new Error(`run --http exited early (${code}): ${stderr}`)));
        child.on('error', reject);
      });
      assert.equal(readyLine.schema, RUN_SCHEMA);
      assert.equal(readyLine.ready, true);
      assert.ok(readyLine.http);
      assert.match(readyLine.http.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(typeof readyLine.http.token === 'string' && readyLine.http.token.length >= 32);
      assert.deepEqual(readyLine.http.disabled, allowClose ? [] : ['close']);

      const url = `${readyLine.http.url}/`;
      const auth = { Authorization: `Bearer ${readyLine.http.token}` };
      // Security checks: missing token -> 401, Origin -> 403, wrong Host -> 403.
      assert.equal((await httpPost(url, JSON.stringify({ op: 'view' }))).status, 401);
      assert.equal((await httpPost(url, JSON.stringify({ op: 'view' }), { ...auth, Origin: 'https://evil.example' })).status, 403);
      assert.equal((await httpPost(url, JSON.stringify({ op: 'view' }), { ...auth, Host: 'evil.example' })).status, 403);

      // Functional checks.
      const d1 = await httpPost(url, JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', agent: 'support', payload: { order: 'HTTP-1', amount: 90 } }), auth);
      assert.equal(d1.status, 200);
      assert.equal(d1.json.outcome, 'accepted');
      const d2 = await httpPost(url, JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', agent: 'manager', payload: { order: 'HTTP-1' } }), auth);
      assert.equal(d2.status, 200);
      const idled = await httpPost(url, JSON.stringify({ id: 3, op: 'idle' }), auth);
      assert.equal(idled.status, 200);
      assert.equal(idled.json.sequence, 4);

      // Reserved agent and forbidden ops.
      const badAgent = await httpPost(url, JSON.stringify({ id: 4, op: 'dispatch', event: 'refund_started', agent: 'runner', payload: { revision: 1, key: 'k' } }), auth);
      assert.equal(badAgent.status, 200);
      assert.equal(badAgent.json.code, 'wrong_agent');
      const badRestore = await httpPost(url, JSON.stringify({ id: 5, op: 'restore', save: '{}' }), auth);
      assert.equal(badRestore.status, 400);
      const badDrain = await httpPost(url, JSON.stringify({ id: 6, op: 'drainArchive' }), auth);
      assert.equal(badDrain.status, 400);

      // close op respects --allow-close.
      const closeRes = await httpPost(url, JSON.stringify({ id: 7, op: 'close' }), auth);
      if (allowClose) {
        assert.equal(closeRes.status, 200);
        assert.equal(closeRes.json.ok, true);
        const code = await new Promise(resolve => child.once('exit', resolve));
        assert.equal(code, 0);
      } else {
        assert.equal(closeRes.status, 403);
        assert.equal(closeRes.json.error.kind, 'request');
        assert.match(closeRes.json.error.message, /close is disabled over HTTP/);
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
});

// ------------------------------------------------------------------ Cancellation race regression (reopen/resolve during runner.json write)

test('Wall Rule 7 regression: reopening or resolving while runner.json attempt write is pending never invokes perform', async t => {
  // Case A: flag_fraud reopens refund@1 while writeRunnerState is in flight.
  {
    const dir = await tempDir(t);
    const { store, plan } = failingStore(await fileStore(dir));
    const writeStarted = deferred();
    const allowWriteFinish = deferred();
    plan.writeRunnerState.push(async proceed => {
      writeStarted.resolve();
      await allowWriteFinish.promise;
      return proceed();
    });
    let performCalls = 0;
    let lookupCalls = 0;
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store,
      agent: 'runner',
      tasks: [baseTask({
        attempts: 3,
        async perform() { performCalls += 1; },
        async lookup() { lookupCalls += 1; },
      })],
    });
    try {
      await runner.send('request_refund', { order: 'RACE-1', amount: 120 }, { agent: 'support' });
      await runner.send('approve', { order: 'RACE-1' }, { agent: 'manager' });
      await writeStarted.promise;
      // Reopen refund@1 while attempt write is pending.
      const flagged = await runner.send('flag_fraud', { order: 'RACE-1' }, { agent: 'fraud' });
      assert.equal(flagged.accepted, true);
      allowWriteFinish.resolve();
      await runner.idle();

      assert.equal(performCalls, 0, 'perform must not start after request was reopened during runner.json write');
      assert.equal(lookupCalls, 1, 'started request still proceeds to lookup once');
      const attention = runner.needsAttention();
      assert.equal(attention.length, 1);
      assert.equal(attention[0].reason, 'stopped');
      assert.equal(attention[0].waiting, false);
    } finally {
      await runner.close();
    }
  }

  // Case B: ops resolves refund@1 while writeRunnerState is in flight.
  {
    const dir = await tempDir(t);
    const { store, plan } = failingStore(await fileStore(dir));
    const writeStarted = deferred();
    const allowWriteFinish = deferred();
    plan.writeRunnerState.push(async proceed => {
      writeStarted.resolve();
      await allowWriteFinish.promise;
      return proceed();
    });
    let performCalls = 0;
    let lookupCalls = 0;
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store,
      agent: 'runner',
      tasks: [baseTask({
        attempts: 3,
        async perform() { performCalls += 1; },
        async lookup() { lookupCalls += 1; },
      })],
    });
    try {
      await runner.send('request_refund', { order: 'RACE-2', amount: 180 }, { agent: 'support' });
      await runner.send('approve', { order: 'RACE-2' }, { agent: 'manager' });
      await writeStarted.promise;
      const settled = await runner.send('refunded', { revision: 1, receipt: 're_ops_race' }, { agent: 'ops' });
      assert.equal(settled.accepted, true);
      allowWriteFinish.resolve();
      await runner.idle();

      assert.equal(performCalls, 0, 'perform must not start after request was resolved during runner.json write');
      assert.equal(lookupCalls, 0, 'resolved request needs no lookup');
      assert.deepEqual(runner.needsAttention(), []);
      assert.equal((await runner.explain()).events.some(e => e.event === 'refund_stopped'), false);
    } finally {
      await runner.close();
    }
  }
});

// ------------------------------------------------------------------ Shared cross-language parity fixture

test('shared JS/Python runner parity fixture runs cleanly in JavaScript', async t => {
  const fixturePath = fileURLToPath(new URL('../../tests/fixtures/runner-parity/refund.fixture.json', import.meta.url));
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  for (const item of fixture.cases) {
    const dir = await tempDir(t);
    const source = fixture.programs[item.program];
    const tryIndex = new Map();
    const open = async () => openRunner({
      runtime: real,
      source,
      store: await fileStore(dir),
      agent: 'runner',
      generateKey: ({ id }) => item.keys[id],
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: item.attempts,
        timeout: 5_000,
        async perform(request, report) {
          const i = tryIndex.get(request.id) ?? 0;
          tryIndex.set(request.id, i + 1);
          const action = item.script[request.id].perform[i];
          if (action.action === 'throw') throw new Error(action.message);
          if (action.action === 'report') await report(action.event, action.payload);
        },
        async lookup(request, report) {
          const action = item.script[request.id].lookup;
          if (action.action === 'report') await report(action.event, action.payload);
        },
      }],
    });
    let runner = await open();
    try {
      for (const step of item.steps) {
        if (step.op === 'send') {
          const res = await runner.send(step.event, step.payload, { agent: step.agent });
          assert.equal(res.accepted, true, `${item.id}: ${step.event} refused`);
        } else if (step.op === 'idle') {
          await runner.idle();
        } else if (step.op === 'reopen') {
          await runner.close();
          runner = await open();
        }
      }
      const eventsLog = (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n');
      assert.equal(eventsLog.length, runner.sequence, `${item.id}: log length matches sequence`);
      const explained = await runner.explain();
      assert.equal(explained.sequence, runner.sequence, `${item.id}: explain matches sequence`);
    } finally {
      await runner.close();
    }
  }
});

// ------------------------------------------------------------------ defaults

test('runner.explain() sends its log again under the defaults its session has', async () => {
  // A program the two defaults read differently: it calls min in a rule
  // (spec/caveat-defaults-0.1.md, "Affected programs"). A fresh session of
  // it has the runtime's own defaults, and says so.
  const source = `${REFUND_PROGRAM}state least = 0;\non approve set least = min(asked, started);\n`;
  const own = real.open(source);
  assert.equal(own.defaults, real.defaults);
  own.close();
  // Every session the runner or its host opens, with what it asked for.
  const asked = [];
  const watched = Object.create(real, {
    open: { value: (text, options) => { asked.push(options?.defaults); return real.open(text, options); } },
  });
  const open = (runtime, store) => openRunner({ runtime, source, store, agent: 'runner', tasks: [baseTask()] });
  const explained = async runner => {
    asked.length = 0;
    const report = await runner.explain();
    assert.deepEqual(report.events.map(event => event.outcome.outcome), ['accepted']);
    return [...asked];
  };

  // A store whose session a host opened under Caveat 1's defaults.
  const store = memoryStore();
  let runner = await open(withDefaults(watched, 1), store);
  assert.deepEqual(asked, [1]);
  try {
    assert.equal((await runner.send('request_refund', { order: 'A-1', amount: 20 }, { agent: 'support' })).accepted, true);
    assert.deepEqual(await explained(runner), [1]);
  } finally { await runner.close(); }
  // Opened again by a runtime that is asked for nothing, the session keeps
  // the defaults its checkpoint names, and its log is read as it reads.
  runner = await open(watched, store);
  try { assert.deepEqual(await explained(runner), [1]); } finally { await runner.close(); }

  // A store the runtime opens unasked is read under the runtime's own.
  asked.length = 0;
  runner = await open(watched, memoryStore());
  assert.deepEqual(asked, [undefined]);
  try {
    assert.equal((await runner.send('request_refund', { order: 'A-1', amount: 20 }, { agent: 'support' })).accepted, true);
    assert.deepEqual(await explained(runner), [real.defaults]);
  } finally { await runner.close(); }
});
