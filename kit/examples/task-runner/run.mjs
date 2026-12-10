// Drive the real CLI twice, using a fresh store and only Node built-ins.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [storeArg, countArg = '11', ...extra] = process.argv.slice(2);
const count = Number(countArg);
assert.ok(storeArg && extra.length === 0 && Number.isInteger(count) && count >= 1 && count <= 1000,
  'usage: node run.mjs NEW-STORE [LABEL-COUNT (1..1000)]');
const store = path.resolve(storeArg);
const here = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
const cli = path.resolve(path.dirname(require.resolve('caveat-lang/node')), '../bin/caveat.mjs');
const program = path.join(here, 'labels.cav');
const tasks = path.join(here, 'tasks.mjs');
const sheets = Math.ceil(count / 4);
// Reserve a new empty directory. Never reset or overwrite an existing ledger.
mkdirSync(store);

function command(args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', timeout: 20_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr.trim(), '', result.stderr);
  return result.stdout;
}

function run(requests) {
  const output = command(['run', '--store', store, '--tasks', tasks, program],
    requests.map(request => JSON.stringify(request)).join('\n') + '\n')
    .trim().split('\n').map(line => JSON.parse(line));
  const ready = output.shift();
  assert.equal(ready.schema, 'caveat-run/0.1');
  assert.equal(ready.ready, true);
  assert.equal(ready.agent, 'runner');
  assert.deepEqual(ready.tasks, [{ agent: 'layout_calculator', answers: 'layout', start: 'layout_started', stop: 'layout_stopped' }]);
  assert.deepEqual(output.map(reply => [reply.id, reply.ok]), requests.map(request => [request.id, true]));
  return { ready, replies: Object.fromEntries(output.map(reply => [reply.id, reply])) };
}

const first = run([
  { id: 1, op: 'view' },
  { id: 2, op: 'dispatch', agent: 'curator_ui', event: 'request_layout', payload: { count } },
  { id: 3, op: 'idle' },
  { id: 4, op: 'view' },
  { id: 5, op: 'needsAttention' },
  { id: 6, op: 'explain' },
  { id: 7, op: 'close' },
]);
const replies = first.replies;
assert.deepEqual(replies[1].view.bindings.layout, { sheets: 0, status: 'none' });
assert.equal(replies[2].outcome, 'accepted');
assert.equal(replies[2].durable, true);
assert.equal(replies[3].sequence, 3);
assert.deepEqual(replies[4].view.bindings.layout, { sheets, status: 'counted' });
assert.deepEqual(replies[5].requests, []);

const eventsPath = path.join(store, 'events.jsonl');
const log = readFileSync(eventsPath, 'utf8');
const events = log.trim().split('\n').map(line => JSON.parse(line));
assert.equal(events.length, 3);
assert.deepEqual(events[0], { event: 'request_layout', payload: { count }, agent: 'curator_ui' });
assert.equal(events[1].event, 'layout_started');
assert.equal(events[1].agent, 'runner');
assert.equal(events[1].payload.revision, 1);
assert.match(events[1].payload.key, /^rk_[0-9a-f]{32}$/);
assert.deepEqual(events[2], { event: 'layout_counted', payload: { revision: 1, sheets }, agent: 'layout_calculator' });

const report = replies[6].report;
assert.deepEqual(report.events.map(event => event.outcome.outcome), ['accepted', 'accepted', 'accepted']);
const layout = report.decisions.find(decision => decision.name === 'layout').revisions[0];
assert.equal(layout.id, 'layout@1');
assert.equal(layout.value, count);
assert.deepEqual(layout.grounds.evidence, ['label_counts@1']);
assert.equal(layout.outcome.value, sheets);
assert.deepEqual(layout.outcome.because, ['sheet_counts@1']);
assert.deepEqual(layout.history.map(entry => [entry.change, entry.agent]), [
  ['committed', 'curator_ui'], ['resolved', 'layout_calculator'],
]);

const runnerPath = path.join(store, 'runner.json');
const runnerState = JSON.parse(readFileSync(runnerPath, 'utf8'));
const requestState = runnerState.requests['layout@1'];
assert.equal(requestState.attempts, 1);
assert.equal(requestState.lookup_called, false);
assert.deepEqual(requestState.failures ?? [], []);

const resumed = run([
  { id: 1, op: 'idle' }, { id: 2, op: 'view' }, { id: 3, op: 'needsAttention' }, { id: 4, op: 'close' },
]);
assert.equal(resumed.replies[1].sequence, 3);
assert.deepEqual(resumed.replies[2].view.bindings.layout, replies[4].view.bindings.layout);
assert.deepEqual(resumed.replies[3].requests, []);
assert.equal(readFileSync(eventsPath, 'utf8'), log, 'restart must not append another event');
assert.deepEqual(JSON.parse(readFileSync(runnerPath, 'utf8')), runnerState, 'restart must not retry completed work');

// Replay the accepted log without loading the task module.
const { program: _program, ...replay } = JSON.parse(command(['explain', '--json', program, eventsPath]));
assert.deepEqual(replay, report);
console.log(JSON.stringify({
  labels: count, sheets, events: events.length, attempts: requestState.attempts,
  decisionGround: 'label_counts@1', outcomeGround: 'sheet_counts@1',
  restartUnchanged: true, replayMatches: true, runtime: first.ready.runtime,
}));
