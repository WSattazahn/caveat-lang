// MCP protocol and supervisor checks. Worker fault fixtures below are injected;
// they do not claim naturally occurring WASM traps or operating-system sandboxing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MCP_PROTOCOL_VERSION, MCP_STATELESS_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS, MCP_TOOLS, serveMcp } from '../lib/mcp.mjs';
import { validateAuthoringArguments } from '../lib/authoring.mjs';
import { loadRuntimeFromDirectory } from '../lib/node.mjs';

// The package gate creates/removes kit/runtime while packing. Repository tests
// must hold the durable build path, not capture that transient staging folder.
// Installed-package tests separately verify the bundled-runtime default.
const RUNTIME = fileURLToPath(new URL('../../dist/pkg-reactive/', import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const SOURCE = 'evidence memory from "lookup"; event consult; on consult reveal memory;';
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const notification = (method, params) => ({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
const call = (id, name = 'caveat_validate', args = { source: SOURCE }) => request(id, 'tools/call', { name, arguments: args });
// 2026-07-28 requests carry their version and client capabilities in _meta.
const meta = (version = MCP_STATELESS_PROTOCOL_VERSION, extra = {}) => ({ _meta: {
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' }, ...extra } });
const statelessCall = (id, name = 'caveat_validate', args = { source: SOURCE }) => request(id, 'tools/call', { name, arguments: args, ...meta() });
const assertStateless = result => {
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(Object.keys(result._meta), ['io.modelcontextprotocol/serverInfo']);
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'caveat-lang');
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].version, PACKAGE_VERSION);
};
function connection(options = {}) {
  const { outputHighWaterMark, ...serverOptions } = options;
  const input = new PassThrough();
  const output = new PassThrough(outputHighWaterMark === undefined ? {} : { highWaterMark: outputHighWaterMark });
  const messages = [], waiters = [];
  let pending = '';
  output.on('data', data => {
    pending += data.toString('utf8');
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const value = JSON.parse(pending.slice(0, newline)); pending = pending.slice(newline + 1);
      messages.push(value);
      for (const waiter of [...waiters]) {
        if (waiter.test(value)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(value); }
      }
    }
  });
  const done = serveMcp({ runtimeDirectory: RUNTIME, input, output, ...serverOptions });
  const wait = id => {
    const found = messages.find(message => Object.is(message.id, id));
    if (found) return Promise.resolve(found);
    let waiter;
    const received = new Promise(resolve => { waiter = { test: value => Object.is(value.id, id), resolve }; waiters.push(waiter); });
    let timer;
    const timed = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`No MCP response for ${id}`)), 12000); });
    return Promise.race([received, timed])
      .finally(() => { clearTimeout(timer); const at = waiters.indexOf(waiter); if (at >= 0) waiters.splice(at, 1); });
  };
  const send = value => input.write(`${JSON.stringify(value)}\n`);
  const initialize = async (version = MCP_PROTOCOL_VERSION) => {
    send(request('init', 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }));
    const response = await wait('init');
    send(notification('notifications/initialized'));
    return response;
  };
  return { input, output, messages, send, wait, initialize, done,
    close: async () => { input.end(); const code = await done; output.destroy(); return code; } };
}

function injected(code) {
  const children = [];
  let spawned = 0;
  const spawnWorker = (command, args, options) => {
    assert.equal(args.at(-1), RUNTIME, 'real workers retain the durable repository runtime path');
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.env, {}, 'the bridge does not explicitly inherit application environment');
    const child = spawned++ === 0 ? spawn(process.execPath, ['-e', code], options) : spawn(command, args, options);
    children.push(child);
    return child;
  };
  return { children, spawnWorker };
}
const noLongerRunning = child => {
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the child exited before the slot/connection was released');
  assert.throws(() => process.kill(child.pid, 0), error => error.code === 'ESRCH');
};

test('MCP negotiates its explicit profile, initializes before tools, and lists only inline authoring tools', async () => {
  const client = connection();
  try {
    client.send(request(1, 'tools/list'));
    assert.equal((await client.wait(1)).error.code, -32600);
    client.send(request(2, 'ping'));
    assert.deepEqual((await client.wait(2)).result, {});
    const initialized = await client.initialize('2026-07-28');
    assert.equal(initialized.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.deepEqual(initialized.result.capabilities, { tools: {} });
    client.send(request(3, 'tools/list'));
    assert.deepEqual((await client.wait(3)).result.tools, MCP_TOOLS);
    assert.deepEqual(MCP_TOOLS.map(item => item.name), ['caveat_validate', 'caveat_check', 'caveat_test', 'caveat_explain', 'caveat_dependents', 'caveat_dispatch', 'caveat_find', 'caveat_record', 'caveat_what_if', 'caveat_reconsider']);
    for (const tool of MCP_TOOLS) {
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
      assert.equal(Object.hasOwn(tool.inputSchema.properties, 'path'), false);
    }
    client.send(request(4, 'initialize', {}));
    assert.equal((await client.wait(4)).error.code, -32600);
  } finally { assert.equal(await client.close(), 0); }
});

test('MCP 2026-07-28: server/discover first, then tools without initialize, with resultType and serverInfo on every result', async () => {
  const client = connection();
  try {
    client.send(request('discover', 'server/discover', meta()));
    const discovered = (await client.wait('discover')).result;
    assertStateless(discovered);
    assert.deepEqual(discovered.supportedVersions, ['2026-07-28', '2025-11-25']);
    assert.deepEqual(MCP_SUPPORTED_VERSIONS, discovered.supportedVersions);
    assert.deepEqual(discovered.capabilities, { tools: {} });
    assert.equal(typeof discovered.instructions, 'string');
    assert.equal(discovered.ttlMs, 3600000);
    assert.equal(discovered.cacheScope, 'public');
    client.send(request(1, 'tools/list', meta()));
    const listed = (await client.wait(1)).result;
    assertStateless(listed);
    assert.deepEqual(listed.tools, MCP_TOOLS, 'the same tools in the same fixed order as 2025-11-25');
    assert.equal(listed.ttlMs, 3600000);
    assert.equal(listed.cacheScope, 'public');
    client.send(request(2, 'tools/list', meta()));
    assert.deepEqual((await client.wait(2)).result, listed, 'tools/list is deterministic');
    client.send(statelessCall(3));
    const called = (await client.wait(3)).result;
    assertStateless(called);
    assert.equal(called.isError, false, JSON.stringify(called));
    assert.equal(called.structuredContent.schema, 'caveat-authoring/0.1');
    assert.equal(called.structuredContent.exitCode, 0);
    assert.deepEqual(JSON.parse(called.content[0].text), called.structuredContent);
    client.send(request(4, 'tools/call', { name: 'caveat_validate', arguments: { source: SOURCE, path: 'x.cav' }, ...meta() }));
    const refused = (await client.wait(4)).result;
    assertStateless(refused);
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.error.kind, 'input');
    // A legacy client on the same server still initializes and sees 2025-11-25 results unchanged.
    const initialized = await client.initialize();
    assert.equal(initialized.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(Object.hasOwn(initialized.result, 'resultType'), false);
    client.send(request(5, 'tools/list'));
    assert.deepEqual((await client.wait(5)).result, { tools: MCP_TOOLS });
    client.send(call(6));
    const legacy = (await client.wait(6)).result;
    assert.deepEqual(Object.keys(legacy), ['content', 'structuredContent', 'isError']);
  } finally { assert.equal(await client.close(), 0); }
});

test('MCP 2026-07-28 request metadata: unsupported versions, missing fields and removed methods are errors without spawning', async () => {
  let spawns = 0;
  const client = connection({ spawnWorker() { spawns++; throw new Error('must not spawn'); } });
  try {
    const cases = [
      [1, request(1, 'server/discover', meta('2099-01-01')), -32022],
      [2, request(2, 'tools/call', { name: 'caveat_validate', arguments: { source: SOURCE }, ...meta('1900-01-01') }), -32022],
      [3, request(3, 'server/discover'), -32602],
      [4, request(4, 'server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }), -32602],
      [5, request(5, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': 20260728, 'io.modelcontextprotocol/clientCapabilities': {} } }), -32602],
      [6, request(6, 'tools/list', meta(undefined, { 'io.modelcontextprotocol/clientInfo': { name: 'no version' } })), -32602],
      [7, request(7, 'server/discover', { ...meta(), cursor: 'x' }), -32602],
      [8, request(8, 'tools/list', { ...meta(), cursor: 'not-supported' }), -32602],
      [9, request(9, 'ping', meta()), -32601],
      [10, request(10, 'resources/list', meta()), -32601],
      [11, request(11, 'tools/list', meta('2025-11-25')), -32602],
      [12, request(12, 'tools/call', { name: 'unknown', arguments: {}, ...meta() }), -32602],
    ];
    for (const [id, value, code] of cases) {
      client.send(value);
      const response = await client.wait(id);
      assert.equal(response.error?.code, code, JSON.stringify(response));
    }
    const unsupported = client.messages.find(message => message.id === 1).error;
    assert.equal(unsupported.message, 'Unsupported protocol version');
    assert.deepEqual(unsupported.data, { supported: ['2026-07-28', '2025-11-25'], requested: '2099-01-01' });
    client.send(request(13, 'server/discover', meta('2025-11-25')));
    assert.deepEqual((await client.wait(13)).result.supportedVersions, ['2026-07-28', '2025-11-25'],
      'a discover probe naming the older version is answered; that version then begins with initialize');
    client.send(statelessCall(14, 'caveat_explain', { source: SOURCE, events: Array.from({ length: 1001 }, () => ({ event: 'consult' })) }));
    const limited = (await client.wait(14)).result;
    assertStateless(limited);
    assert.equal(limited.structuredContent.error.kind, 'limit');
    assert.equal(spawns, 0);
    client.send(request(15, 'tools/list'));
    assert.equal((await client.wait(15)).error.code, -32600, 'a request without _meta still needs initialize');
  } finally { assert.equal(await client.close(), 0); }
});

test('MCP 2026-07-28 calls keep single-flight, cancellation, launch failure and output bounds', async () => {
  const fixture = injected('process.stdin.resume(); setInterval(() => {}, 1000);');
  const client = connection({ spawnWorker: fixture.spawnWorker });
  try {
    client.send(statelessCall(1));
    client.send(statelessCall(2));
    const busy = (await client.wait(2)).result;
    assertStateless(busy);
    assert.equal(busy.structuredContent.error.kind, 'busy');
    client.send(notification('notifications/cancelled', { requestId: 1, reason: 'test cancellation' }));
    await once(fixture.children[0], 'close');
    noLongerRunning(fixture.children[0]);
    client.send(statelessCall(3));
    assertStateless((await client.wait(3)).result);
    assert.equal(client.messages.some(message => message.id === 1), false);
  } finally { assert.equal(await client.close(), 0); }
  let launches = 0;
  const failing = connection({ spawnWorker() { launches++; throw new Error('injected spawn failure'); } });
  try {
    failing.send(statelessCall(1));
    const failed = (await failing.wait(1)).result;
    assertStateless(failed);
    assert.equal(failed.structuredContent.error.kind, 'worker_failure');
    assert.equal(launches, 1);
  } finally { assert.equal(await failing.close(), 0); }
  const large = injected(`let input=''; process.stdin.on('data',chunk=>input+=chunk); process.stdin.on('end',()=>{
    const value=JSON.parse(input); process.stdout.write(JSON.stringify({schema:'caveat-authoring/0.1',operation:'validate',
    sourceSha256:require('node:crypto').createHash('sha256').update(value.arguments.source).digest('hex'),runtime:{},exitCode:0,report:{text:'x'.repeat(2300000)}})); });`);
  const bounded = connection({ spawnWorker: large.spawnWorker });
  try {
    bounded.send(statelessCall(1));
    const response = await bounded.wait(1);
    assertStateless(response.result);
    assert.equal(response.result.structuredContent.error.kind, 'output_limit');
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 4 * 1024 * 1024);
  } finally { assert.equal(await bounded.close(), 0); }
});

test('program tools execute fresh real workers and retain completed CLI-style outcomes', async () => {
  const client = connection();
  try {
    await client.initialize();
    const cases = [
      ['caveat_validate', { source: SOURCE }],
      ['caveat_check', { source: SOURCE, strict: true }],
      ['caveat_test', { source: SOURCE, scenarios: { schema: 'caveat-scenarios/0.1', source: 'inline.cav', scenarios: [{ id: 'S1', title: 'neutral', steps: [{ send: 'consult' }] }] } }],
      ['caveat_explain', { source: SOURCE, events: [{ event: 'consult' }] }],
      ['caveat_dependents', { source: SOURCE, subject: 'memory', events: [{ event: 'consult' }] }],
      ['caveat_dispatch', { source: SOURCE, events: [{ event: 'consult' }] }],
      ['caveat_find', { source: SOURCE, records: [{ name: 'first', events: [{ event: 'consult' }] }], query: 'memory' }],
    ];
    for (const [index, [name, args]] of cases.entries()) {
      client.send(call(index, name, args));
      const response = await client.wait(index);
      assert.equal(response.error, undefined, JSON.stringify(response));
      assert.equal(response.result.isError, false, JSON.stringify(response));
      const value = response.result.structuredContent;
      assert.equal(value.schema, 'caveat-authoring/0.1');
      assert.equal(value.operation, name.slice(7));
      assert.equal(value.exitCode, 0, JSON.stringify(value));
      assert.deepEqual(JSON.parse(response.result.content[0].text), value);
      assert.match(value.runtime.reactiveWasmSha256, /^[a-f0-9]{64}$/);
    }
    client.send(call(9, 'caveat_validate', { source: 'not valid Caveat;' }));
    const invalid = (await client.wait(9)).result;
    assert.equal(invalid.isError, false);
    assert.equal(invalid.structuredContent.exitCode, 2);
    client.send(call(10, 'caveat_explain', { source: 'event refuse; on refuse reject "no";', events: [{ event: 'refuse' }] }));
    assert.equal((await client.wait(10)).result.structuredContent.report.events[0].outcome.outcome, 'rejected');
  } finally { assert.equal(await client.close(), 0); }
});

test('Ripple tools use only the ledger passed to each fresh worker under both protocols', async () => {
  const entries = [
    { kind: 'fact', id: 'room', text: 'The hall is available.' },
    { kind: 'decision', id: 'book', text: 'Book the hall.', because: ['room'] },
    { kind: 'decision', id: 'invite', text: 'Send hall directions.', because: ['book'] },
    { kind: 'fact', id: 'speaker', text: 'The speaker confirmed.' },
    { kind: 'decision', id: 'agenda', text: 'Keep the talk.', because: ['speaker'] },
  ];
  for (const makeCall of [call, statelessCall]) {
    const client = connection();
    const ask = async (id, name, args) => {
      client.send(makeCall(id, name, args));
      const { result } = await client.wait(id);
      if (makeCall === statelessCall) assertStateless(result);
      assert.equal(result.isError, false, JSON.stringify(result));
      const value = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), value);
      assert.equal(value.schema, 'caveat-authoring/0.1');
      assert.equal(value.operation, name.slice(7));
      assert.equal(value.exitCode, 0);
      assert.match(value.runtime.reactiveWasmSha256, /^[a-f0-9]{64}$/);
      assert.equal(value.inputSha256, createHash('sha256').update(JSON.stringify(args)).digest('hex'));
      assert.equal(Object.hasOwn(value, 'sourceSha256'), false);
      assert.equal(value.report.schema, 'caveat-ripple/0.1');
      assert.equal(value.report.operation, name);
      return value.report;
    };
    try {
      if (makeCall === call) await client.initialize();
      const first = await ask(1, 'caveat_record', { entries });
      assert.deepEqual(first.ledger, entries);
      assert.deepEqual(first.standing, ['book', 'invite', 'agenda']);
      const preview = await ask(2, 'caveat_what_if', { ledger: first.ledger, fact: 'room' });
      assert.deepEqual(preview.ledger, entries);
      assert.deepEqual(preview.affected, ['book', 'invite']);
      assert.deepEqual(preview.reopened, ['book', 'invite']);
      assert.deepEqual(preview.standing, ['agenda']);
      assert.deepEqual(preview.decisions.find(d => d.id === 'invite').grounds, ['room']);
      const change = { fact: 'room', reason: 'Double booking.' };
      const updated = await ask(3, 'caveat_reconsider', { ledger: preview.ledger, ...change });
      assert.deepEqual(updated.ledger, [...entries, { kind: 'withdraw', ...change }]);
      assert.deepEqual(updated.decisions, preview.decisions);
      const extra = [{ kind: 'fact', id: 'remote', text: 'Video is available.' }];
      const replayed = await ask(6, 'caveat_record', { ledger: updated.ledger });
      assert.deepEqual(replayed.decisions, updated.decisions);
      assert.deepEqual(replayed.affected, []);
      const compact = await ask(7, 'caveat_record', { ledger: updated.ledger, brief: true });
      assert.equal('decisions' in compact, false);
      assert.deepEqual(compact.ledger, updated.ledger);
      assert.deepEqual(compact.reopened, updated.reopened);
      const resumed = await ask(4, 'caveat_record', { ledger: updated.ledger, entries: extra });
      assert.deepEqual(resumed.reopened, updated.reopened);
      assert.deepEqual(resumed.ledger, [...updated.ledger, ...extra]);
      const fresh = await ask(5, 'caveat_record', { entries: extra });
      assert.deepEqual(fresh.ledger, extra);
      assert.deepEqual(fresh.decisions, []);
    } finally { assert.equal(await client.close(), 0); }
  }
});

test('a Ripple response must match the digest of the supplied arguments', async () => {
  const fixture = injected(`process.stdin.resume(); process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({schema:'caveat-authoring/0.1',operation:'record',
      inputSha256:'0'.repeat(64),runtime:{},exitCode:0,report:{}}));
  });`);
  const client = connection({ spawnWorker: fixture.spawnWorker });
  try {
    await client.initialize();
    client.send(call(1, 'caveat_record', { entries: [{ kind: 'fact', id: 'room', text: 'Free.' }] }));
    const { result } = await client.wait(1);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.kind, 'worker_output');
  } finally { assert.equal(await client.close(), 0); }
});

test('Ripple arguments are rejected before spawning a worker, even for nested extra fields', async () => {
  let spawns = 0;
  const client = connection({ spawnWorker() { spawns++; throw new Error('must not spawn'); } });
  const ledger = [{ kind: 'fact', id: 'room', text: 'Free.' }];
  try {
    await client.initialize();
    for (const [id, name, args] of [
      [1, 'caveat_record', { entries: ledger, source: SOURCE }],
      [2, 'caveat_record', { entries: [{ ...ledger[0], path: 'x.cav' }] }],
      [3, 'caveat_record', { ledger, entries: [{ kind: 'withdraw', fact: 'room', reason: 'Busy.' }] }],
      [4, 'caveat_what_if', { fact: 'room' }],
      [5, 'caveat_what_if', { ledger, fact: 'unknown' }],
      [6, 'caveat_reconsider', { ledger, fact: 'room', reason: ' ' }],
      [7, 'caveat_reconsider', { ledger, fact: 'room', reason: 'Busy.', save: '{}' }],
    ]) {
      client.send(call(id, name, args));
      const { result } = await client.wait(id);
      assert.equal(result.isError, true, name);
      assert.equal(result.structuredContent.error.kind, 'input', name);
    }
    assert.equal(spawns, 0);
  } finally { assert.equal(await client.close(), 0); }
});

// Every advertised argument is one the bridge takes, and the bridge refuses
// one no tool advertises; caveat_dispatch advertises the module binding
// reading a release's save can need, which clients that check arguments
// against the schema would otherwise refuse (D094).
test('each tool advertises the arguments the bridge takes, caveat_dispatch its module binding reading', () => {
  for (const tool of MCP_TOOLS) {
    const base = tool.inputSchema.required.includes('source') ? { source: SOURCE } : {};
    for (const key of Object.keys(tool.inputSchema.properties)) {
      try { validateAuthoringArguments(tool.name, { ...base, [key]: null }); } catch (error) {
        assert.doesNotMatch(error.message, /has no field/, `${tool.name} ${key}`);
      }
    }
    assert.throws(() => validateAuthoringArguments(tool.name, { ...base, moduleBinding: 'scoped' }), /has no field moduleBinding/);
  }
  const [record, whatIf, reconsider] = MCP_TOOLS.slice(-3).map(t => t.inputSchema);
  assert.deepEqual(record.required, []);
  assert.equal(record.properties.ledger.maxItems, 96);
  assert.deepEqual(whatIf.required, ['ledger', 'fact']);
  assert.deepEqual(reconsider.required, ['ledger', 'fact', 'reason']);
  for (const schema of [record, whatIf, reconsider]) {
    assert.equal(Object.hasOwn(schema.properties, 'source'), false);
    assert.deepEqual(schema.properties.ledger.items.oneOf.map(s => s.properties.kind.const), ['fact', 'decision', 'withdraw']);
  }
  assert.deepEqual(record.properties.entries.items.oneOf.map(s => s.properties.kind.const), ['fact', 'decision']);
  const dispatch = MCP_TOOLS.find(tool => tool.name === 'caveat_dispatch').inputSchema;
  assert.deepEqual(Object.keys(dispatch.properties), ['source', 'save', 'moduleBindings', 'events', 'brief', 'currentOnly', 'undoList', 'defaults']);
  const explainTool = MCP_TOOLS.find(tool => tool.name === 'caveat_explain').inputSchema;
  assert.deepEqual(Object.keys(explainTool.properties), ['source', 'events', 'brief', 'currentOnly', 'undoList', 'defaults']);
  for (const tool of MCP_TOOLS) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'undoList'), ['caveat_explain', 'caveat_dispatch'].includes(tool.name), tool.name);
    // The tools that open a session for events take the defaults it reads
    // the program under; caveat_check alone takes the check of Caveat 2's.
    const opens = ['caveat_test', 'caveat_explain', 'caveat_dependents', 'caveat_dispatch', 'caveat_find'].includes(tool.name);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'defaults'), opens, tool.name);
    if (opens) {
      const { description, ...schema } = tool.inputSchema.properties.defaults;
      assert.deepEqual(schema, { type: 'integer', enum: [1, 2] }, tool.name);
      assert.match(description, /^Optional \(from 1\.10\.0\)/, tool.name);
      assert.equal(tool.inputSchema.required.includes('defaults'), false, tool.name);
    }
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'caveat2'), tool.name === 'caveat_check', tool.name);
  }
  assert.match(dispatch.properties.defaults.description, /only without save/);
  assert.equal(MCP_TOOLS.find(tool => tool.name === 'caveat_check').inputSchema.properties.caveat2.type, 'boolean');
  assert.deepEqual(dispatch.properties.moduleBindings.enum, ['scoped', 'legacy-hold-capture']);
  assert.deepEqual(dispatch.required, ['source']);
  for (const name of ['caveat_explain', 'caveat_dependents', 'caveat_dispatch']) {
    const props = MCP_TOOLS.find(tool => tool.name === name).inputSchema.properties.events.items.properties;
    assert.equal(props.agent.type, 'string', `${name} event schema advertises agent`);
    assert.equal(props.agent.minLength, 1);
  }
  const findEventProps = MCP_TOOLS.find(tool => tool.name === 'caveat_find').inputSchema.properties.records.items.properties.events.items.properties;
  assert.equal(findEventProps.agent.type, 'string', 'caveat_find record event schema advertises agent');
});

test('MCP tools accept optional agent on events and refuse invalid agent without spawning', async () => {
  const agentSource = `claim ready;
evidence probe from "sensor";
readings values from probe limit 4;
decisions go limit 2;
agent sub sends read;
agent main sends decide;
event read v min 0 max 100;
event decide;
on read sample values = v supports ready;
on decide commit go because enough using latest(values);`;
  const client = connection();
  try {
    await client.initialize();
    const evs = [{ event: 'read', payload: { v: 75 }, agent: 'sub' }, { event: 'decide', agent: 'sub' }, { event: 'decide', agent: 'main' }];
    client.send(call(1, 'caveat_explain', { source: agentSource, events: evs }));
    const explained = (await client.wait(1)).result.structuredContent;
    assert.equal(explained.exitCode, 0);
    assert.deepEqual(explained.report.events.map(item => [item.agent, item.outcome.outcome]), [['sub', 'accepted'], ['sub', 'rejected'], ['main', 'accepted']]);
    assert.equal(explained.report.events[1].outcome.code, 'wrong_agent');

    client.send(call(2, 'caveat_dependents', { source: agentSource, subject: 'values', events: evs }));
    const deps = (await client.wait(2)).result.structuredContent;
    assert.equal(deps.exitCode, 0);
    assert.equal(deps.report.changes[0].agent, 'main');

    client.send(call(3, 'caveat_dispatch', { source: agentSource, events: evs.slice(0, 1) }));
    const step1 = (await client.wait(3)).result.structuredContent;
    assert.equal(step1.exitCode, 0);
    client.send(call(4, 'caveat_dispatch', { source: agentSource, save: step1.report.save, events: evs.slice(2) }));
    const step2 = (await client.wait(4)).result.structuredContent;
    assert.equal(step2.exitCode, 0);
    assert.equal(step2.report.decisions[0].revisions[0].history[0].agent, 'main');

    client.send(call(5, 'caveat_find', { source: agentSource, records: [{ name: 'r1', events: evs }], query: 'go sensor' }));
    const found = (await client.wait(5)).result.structuredContent;
    assert.equal(found.exitCode, 0);
    assert.equal(found.report.found[0].history[0].agent, 'main');
  } finally { assert.equal(await client.close(), 0); }

  let spawns = 0;
  const guarded = connection({ spawnWorker() { spawns++; throw new Error('must not spawn'); } });
  try {
    await guarded.initialize();
    guarded.send(call(1, 'caveat_explain', { source: agentSource, events: [{ event: 'read', agent: '' }] }));
    const bad = (await guarded.wait(1)).result;
    assert.equal(bad.isError, true);
    assert.equal(bad.structuredContent.error.kind, 'input');
    for (const [reqId, toolName, badArgs] of [
      [2, 'caveat_explain', { source: agentSource, brief: 'yes' }],
      [3, 'caveat_explain', { source: agentSource, currentOnly: true }],
      [4, 'caveat_dispatch', { source: agentSource, brief: false, currentOnly: true }],
      [5, 'caveat_dispatch', { source: agentSource, brief: true, currentOnly: 'yes' }],
      [6, 'caveat_explain', { source: agentSource, undoList: 'yes' }],
      [7, 'caveat_dispatch', { source: agentSource, undoList: 1 }],
      [8, 'caveat_dependents', { source: agentSource, subject: 'ready', undoList: true }],
    ]) {
      guarded.send(call(reqId, toolName, badArgs));
      const res = (await guarded.wait(reqId)).result;
      assert.equal(res.isError, true);
      assert.equal(res.structuredContent.error.kind, 'input');
    }
    assert.equal(spawns, 0);
  } finally { assert.equal(await guarded.close(), 0); }
});

test('MCP caveat_explain and caveat_dispatch support opt-in brief and currentOnly without altering defaults', async () => {
  const prog = `claim ready;
evidence probe from "sensor";
readings vals from probe limit 8;
decisions plan limit 4 reopened by vals;
state tick = 0;
event read v min 0 max 100;
event decide;
event ping;
on read sample vals = v supports ready;
on decide commit plan because enough using latest(vals);
on ping set tick = tick + 1;
`;
  const client = connection();
  try {
    await client.initialize();
    const evs = [
      { event: 'read', payload: { v: 10 } },
      { event: 'decide' },
      { event: 'read', payload: { v: 20 } },
      { event: 'decide' },
    ];
    client.send(call(1, 'caveat_explain', { source: prog, events: evs }));
    const full = (await client.wait(1)).result.structuredContent;
    client.send(call(2, 'caveat_explain', { source: prog, events: evs, brief: false }));
    const fullExplicit = (await client.wait(2)).result.structuredContent;
    assert.equal(JSON.stringify(fullExplicit.report), JSON.stringify(full.report));

    client.send(call(3, 'caveat_explain', { source: prog, events: evs, brief: true }));
    const brief = (await client.wait(3)).result.structuredContent;
    assert.equal(brief.exitCode, 0);
    assert.equal(brief.report.schema, 'caveat-explain-brief/0.1');
    assert.equal(brief.report.decisions[0].revisions.length, 2);
    assert.ok(JSON.stringify(brief.report).length < JSON.stringify(full.report).length);

    // caveat_dispatch with currentOnly keeps a revision superseded in the same call,
    // then prunes it on a later unrelated call.
    client.send(call(4, 'caveat_dispatch', { source: prog, events: evs.slice(0, 2), brief: true, currentOnly: true }));
    const d1 = (await client.wait(4)).result.structuredContent;
    assert.equal(d1.report.schema, 'caveat-dispatch-step/0.1');
    assert.equal(d1.report.explainSchema, 'caveat-explain-brief/0.1');
    assert.equal(d1.report.current_only, true);
    assert.deepEqual(d1.report.decisions[0].revisions.map(r => r.id), ['plan@1']);

    client.send(call(5, 'caveat_dispatch', { source: prog, save: d1.report.save, events: evs.slice(2), brief: true, currentOnly: true }));
    const d2 = (await client.wait(5)).result.structuredContent;
    assert.deepEqual(d2.report.decisions[0].revisions.map(r => r.id), ['plan@1', 'plan@2']);
    assert.equal(Object.hasOwn(d2.report.decisions[0], 'total_revisions'), false);

    client.send(call(6, 'caveat_dispatch', { source: prog, save: d2.report.save, events: [{ event: 'ping' }], brief: true, currentOnly: true }));
    const d3 = (await client.wait(6)).result.structuredContent;
    assert.deepEqual(d3.report.decisions[0].revisions.map(r => r.id), ['plan@2']);
    assert.equal(d3.report.decisions[0].total_revisions, 2);
  } finally { assert.equal(await client.close(), 0); }
});

// The undo list over MCP (spec/caveat-untrusted-sources-0.1.md, section 3):
// opt-in, whole whatever the explanation prunes, and of the restored ledger.
test('MCP caveat_explain and caveat_dispatch return the undo list on request, unpruned', async () => {
  const prog = `claim fit;
caveat low_light consequence material;
evidence inspection from "condition report";
evidence mismatch from "possible case number mismatch";
evidence audit from "archive confirms the case number";
decisions display limit 2;
event inspect; event question; event confirm; event reapprove;
on inspect reveal inspection supports fit;
on inspect qualify inspection with low_light;
on inspect commit display because enough using qualified(1, inspection);
on question reveal mismatch;
on question withdraw inspection because mismatch;
on question reopen display because mismatch;
on confirm reveal audit;
on confirm reinstate inspection because audit;
on reapprove when reinstated(inspection)
    commit display because enough using qualified(1, inspection);
`;
  const evs = ['inspect', 'question', 'confirm', 'reapprove'].map(event => ({ event }));
  const withdrawal = { evidence: 'inspection', because: 'mismatch', sequence: 2, event: 'question' };
  const cleared = { ...withdrawal, reinstated: { occurrence: 'inspection@2', because: 'audit', sequence: 3, event: 'confirm' } };
  const client = connection();
  try {
    await client.initialize();
    client.send(call(1, 'caveat_explain', { source: prog, events: evs }));
    const plain = (await client.wait(1)).result.structuredContent;
    assert.equal(Object.hasOwn(plain.report, 'undo_list'), false, 'absent unless asked for');
    client.send(call(2, 'caveat_explain', { source: prog, events: evs, undoList: false }));
    assert.equal(JSON.stringify((await client.wait(2)).result.structuredContent.report), JSON.stringify(plain.report));

    client.send(call(3, 'caveat_explain', { source: prog, events: evs, undoList: true }));
    const listed = (await client.wait(3)).result.structuredContent;
    assert.equal(listed.exitCode, 0);
    const { undo_list: undo, ...rest } = listed.report;
    assert.equal(JSON.stringify(rest), JSON.stringify(plain.report), 'the explanation itself is unchanged');
    assert.deepEqual(undo, { schema: 'caveat-undo/0.1', sequence: 4, withdrawals: [cleared],
      decisions: [{ series: 'display', id: 'display@1', value: 1, status: 'superseded', withdrawn: [cleared] }] });

    // A pruned explanation drops the superseded revision; the list keeps it.
    client.send(call(4, 'caveat_explain', { source: prog, events: evs, brief: true, currentOnly: true, undoList: true }));
    const pruned = (await client.wait(4)).result.structuredContent.report;
    assert.deepEqual(pruned.decisions[0].revisions.map(r => r.id), ['display@2']);
    assert.deepEqual(pruned.undo_list, undo);

    // One ledger across calls: the list is of the restored state, not of this call's events.
    client.send(call(5, 'caveat_dispatch', { source: prog, events: evs.slice(0, 2), undoList: true }));
    const d1 = (await client.wait(5)).result.structuredContent.report;
    assert.deepEqual(d1.undo_list.decisions, [{ series: 'display', id: 'display@1', value: 1, status: 'reopened', withdrawn: [withdrawal] }]);
    client.send(call(6, 'caveat_dispatch', { source: prog, save: d1.save, events: [], brief: true, currentOnly: true, undoList: true }));
    const d2 = (await client.wait(6)).result.structuredContent.report;
    assert.equal(d2.restored, true);
    assert.deepEqual(d2.undo_list, d1.undo_list);
    client.send(call(7, 'caveat_dispatch', { source: prog, save: d1.save, events: evs.slice(2), undoList: true }));
    assert.deepEqual((await client.wait(7)).result.structuredContent.report.undo_list, undo);
    client.send(call(8, 'caveat_dispatch', { source: prog, save: d1.save, events: evs.slice(2) }));
    assert.equal(Object.hasOwn((await client.wait(8)).result.structuredContent.report, 'undo_list'), false);

    // A source that does not load has no state to list.
    client.send(call(9, 'caveat_explain', { source: 'nonsense', undoList: true }));
    const unloaded = (await client.wait(9)).result.structuredContent;
    assert.equal(unloaded.exitCode, 2);
    assert.equal(Object.hasOwn(unloaded.report, 'undo_list'), false);
  } finally { assert.equal(await client.close(), 0); }
});

test('MCP brief caveat_explain and caveat_dispatch keep reveal event/sequence without payload and omit prior observers after restore', async () => {
  const prog = `claim safe;
evidence early from "memo 1";
evidence late from "memo 2";
decisions d limit 4;
event pub_early code min 1 max 999;
event pub_late code min 1 max 999;
event decide;
on pub_early reveal early supports safe;
on pub_late reveal late supports safe;
on decide commit d because enough using qualified(1, early);
`;
  const client = connection();
  try {
    await client.initialize();
    const evs1 = [{ event: 'pub_early', payload: { code: 701 } }, { event: 'decide' }];
    client.send(call(1, 'caveat_explain', { source: prog, events: evs1, brief: true }));
    const ex = (await client.wait(1)).result.structuredContent.report;
    const exEarly = ex.evidence.find(e => e.id === 'early');
    assert.deepEqual(exEarly, { id: 'early', relation: 'supports', claim: 'safe', sequence: 1, event: 'pub_early' });

    client.send(call(2, 'caveat_dispatch', { source: prog, events: evs1, brief: true }));
    const d1 = (await client.wait(2)).result.structuredContent.report;
    assert.deepEqual(d1.evidence.find(e => e.id === 'early'), { id: 'early', relation: 'supports', claim: 'safe', sequence: 1, event: 'pub_early' });

    client.send(call(3, 'caveat_dispatch', { source: prog, save: d1.save, events: [{ event: 'pub_late', payload: { code: 702 } }], brief: true }));
    const d2 = (await client.wait(3)).result.structuredContent.report;
    const d2Early = d2.evidence.find(e => e.id === 'early');
    assert.equal(Object.hasOwn(d2Early, 'sequence'), false);
    assert.equal(Object.hasOwn(d2Early, 'event'), false);
    assert.equal(Object.hasOwn(d2Early, 'payload'), false);
    const d2Late = d2.evidence.find(e => e.id === 'late');
    assert.deepEqual(d2Late, { id: 'late', relation: 'supports', claim: 'safe', sequence: 3, event: 'pub_late' });
    assert.equal(JSON.stringify(d2Late).includes('702'), false);
  } finally { assert.equal(await client.close(), 0); }
});

test('MCP adding a stance after restore never transfers the first observation to another agent', async () => {
  const source = `agent alice sends publish, drop, clear;
agent bob sends stance;
claim good;
evidence doc from "report";
evidence finding from "finding";
evidence audit from "audit";
event publish;
event drop;
event clear;
event stance;
on publish reveal doc;
on drop reveal finding;
on drop withdraw doc because finding;
on clear reveal audit;
on clear reinstate doc because audit;
on stance reveal doc supports good;
`;
  const client = connection();
  try {
    await client.initialize();
    let id = 0;
    const step = async (events, args = {}) => {
      client.send(call(++id, 'caveat_dispatch', { source, events, brief: true, ...args }));
      const result = (await client.wait(id)).result.structuredContent;
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      return result.report;
    };
    const later = { event: 'stance', agent: 'bob' };
    for (const names of [['publish'], ['publish', 'drop', 'clear']]) {
      const events = names.map(event => ({ event, agent: 'alice' }));
      const whole = await step([...events, later]);
      const { save } = await step(events);
      const split = await step([later], { save, currentOnly: true });
      assert.equal(whole.save, split.save);
      const row = report => report.evidence.find(e => e.relation === 'supports');
      assert.equal(row(whole).agent, 'alice');
      if (names.length === 1) {
        assert.deepEqual(row(split), { id: 'doc', relation: 'supports', claim: 'good' });
      } else {
        assert.deepEqual(row(split), row(whole));
        assert.deepEqual(row(split), {
          id: 'doc@2', relation: 'supports', claim: 'good', sequence: 3, event: 'clear', agent: 'alice',
          reinstated: { because: 'audit', sequence: 3, event: 'clear', agent: 'alice' },
        });
        const resumed = await step([], { save: split.save });
        assert.deepEqual(row(resumed), row(whole));
      }
    }
  } finally { assert.equal(await client.close(), 0); }
});

test('caveat_dispatch takes a module binding reading over MCP and returns a save that names it (D094)', async () => {
  const fixture = name => readFileSync(new URL(`../../runtime/tests/fixtures/module-bindings/${name}`, import.meta.url), 'utf8');
  const collision = fixture('collision.bundle');
  // 1.0.0 and 1.4.1 both write this initial save; the next event computes 10
  // under 1.0.0's reading and 14 under 1.4.1's.
  const initial = fixture('collision-v1.4.1-initial.json');
  const client = connection();
  try {
    await client.initialize();
    client.send(call(1, 'caveat_dispatch', { source: collision, save: initial, events: [{ event: 'm__go' }] }));
    const unchosen = (await client.wait(1)).result;
    assert.equal(unchosen.isError, false);
    assert.equal(unchosen.structuredContent.exitCode, 2);
    assert.match(unchosen.structuredContent.report.error, /supply moduleBindings/);
    client.send(call(2, 'caveat_dispatch', { source: collision, save: initial, moduleBindings: 'legacy-hold-capture', events: [{ event: 'm__go' }] }));
    const chosen = (await client.wait(2)).result;
    assert.equal(chosen.isError, false, JSON.stringify(chosen));
    assert.equal(chosen.structuredContent.exitCode, 0);
    assert.deepEqual(chosen.structuredContent.report.events.map(item => item.outcome.outcome), ['accepted']);
    assert.equal(JSON.parse(chosen.structuredContent.report.save).module_bindings, 'legacy-hold-capture');
    const session = (await loadRuntimeFromDirectory(RUNTIME)).restore(collision, chosen.structuredContent.report.save);
    try { assert.equal(session.snapshot().values.m__v, 14); } finally { session.close(); }
  } finally { assert.equal(await client.close(), 0); }
});

// What Caveat 2.0 changes, over MCP (spec/caveat-defaults-0.1.md): caveat_check
// says where a program leaves unsaid what its defaults decide otherwise, and
// the tools that send events take the defaults their session reads under.
test('MCP caveat_check takes caveat2, and the tools that send events take defaults', async () => {
  // Without strict, an irreversible commit reads only its grounds under
  // Caveat 1's defaults, and its whole lineage under Caveat 2's.
  const prog = `claim refund_warranted;
evidence customer_email from "the customer's own email";
caveat self_reported consequence material;
self_reported qualifies customer_email;
decisions payout limit 1 irreversible;
state support = 0 min 0 max 10;
event read_email;
event pay;
on read_email reveal customer_email supports refund_warranted;
on read_email set support = support + qualified(3, customer_email);
on pay when support >= 3 commit payout because enough using 40;
`;
  const evs = [{ event: 'read_email' }, { event: 'pay' }];
  const own = (await loadRuntimeFromDirectory(RUNTIME)).defaults;
  const client = connection();
  try {
    await client.initialize();
    client.send(call(1, 'caveat_check', { source: prog, strict: true }));
    const plain = (await client.wait(1)).result.structuredContent;
    assert.deepEqual([plain.exitCode, plain.report.diagnostics], [0, []]);
    client.send(call(2, 'caveat_check', { source: prog, strict: true, caveat2: true }));
    const checked = (await client.wait(2)).result.structuredContent;
    assert.equal(checked.exitCode, 1);
    assert.deepEqual(checked.report.diagnostics.map(warning => [warning.code, warning.name, warning.line]), [['C015', 'caveat-2-irreversible-lineage', 5]]);
    client.send(call(3, 'caveat_check', { source: prog.replace('irreversible;', 'irreversible strict;'), strict: true, caveat2: true }));
    assert.deepEqual((await client.wait(3)).result.structuredContent.report.diagnostics, []);

    // Asked for Caveat 1's defaults, a record a 1.x release accepted is read as it was.
    client.send(call(4, 'caveat_explain', { source: prog, events: evs, defaults: 1 }));
    const explained = (await client.wait(4)).result.structuredContent;
    assert.equal(explained.exitCode, 0);
    assert.deepEqual(explained.report.events.map(item => item.outcome.outcome), ['accepted', 'accepted']);
    client.send(call(5, 'caveat_dispatch', { source: prog, events: evs.slice(0, 1), defaults: 1 }));
    const first = (await client.wait(5)).result.structuredContent;
    assert.equal(first.exitCode, 0);
    client.send(call(6, 'caveat_dispatch', { source: prog, save: first.report.save, events: evs.slice(1) }));
    const second = (await client.wait(6)).result.structuredContent;
    assert.deepEqual([second.exitCode, second.report.restored], [0, true]);
    assert.deepEqual(second.report.events.map(item => item.outcome.outcome), ['accepted']);
    // Naming the server's own defaults changes nothing.
    client.send(call(7, 'caveat_explain', { source: prog, events: evs }));
    const unasked = (await client.wait(7)).result.structuredContent;
    client.send(call(8, 'caveat_explain', { source: prog, events: evs, defaults: own }));
    assert.equal(JSON.stringify((await client.wait(8)).result.structuredContent), JSON.stringify(unasked));

    // Defaults later than the server's own are the bridge's refusal: no
    // report claims the program does not load.
    if (own === 1) {
      client.send(call(9, 'caveat_explain', { source: prog, events: evs, defaults: 2 }));
      const later = (await client.wait(9)).result;
      assert.equal(later.isError, true);
      assert.deepEqual(later.structuredContent, { schema: 'caveat-authoring-error/0.1', error: { kind: 'runtime',
        message: "defaults 2: this runtime reads a program under Caveat 1's defaults and opens no session under Caveat 2's" } });
    }
    client.send(call(10, 'caveat_validate', { source: prog }));
    assert.equal((await client.wait(10)).result.structuredContent.exitCode, 0, 'the connection is usable after a refusal');
  } finally { assert.equal(await client.close(), 0); }

  let spawns = 0;
  const guarded = connection({ spawnWorker() { spawns++; throw new Error('must not spawn'); } });
  try {
    await guarded.initialize();
    for (const [id, name, args, expected] of [
      [1, 'caveat_explain', { source: prog, defaults: 3 }, /defaults must be 1 or 2/],
      [2, 'caveat_explain', { source: prog, defaults: '1' }, /defaults must be 1 or 2/],
      [3, 'caveat_find', { source: prog, records: [{ name: 'a', events: evs }], query: 'payout', defaults: 0 }, /defaults must be 1 or 2/],
      [4, 'caveat_dispatch', { source: prog, save: '{}', defaults: 1 }, /omit defaults with save/],
      [5, 'caveat_validate', { source: prog, defaults: 1 }, /has no field defaults/],
      [6, 'caveat_check', { source: prog, defaults: 1 }, /has no field defaults/],
      [7, 'caveat_check', { source: prog, caveat2: 'yes' }, /caveat2 must be a boolean/],
      [8, 'caveat_explain', { source: prog, caveat2: true }, /has no field caveat2/],
    ]) {
      guarded.send(call(id, name, args));
      const refused = (await guarded.wait(id)).result;
      assert.equal(refused.isError, true, name);
      assert.equal(refused.structuredContent.error.kind, 'input', name);
      assert.match(refused.structuredContent.error.message, expected, name);
    }
    assert.equal(spawns, 0);
  } finally { assert.equal(await guarded.close(), 0); }
});

test('real authoring worker receives no unrelated secret or Node preload configuration', async () => {
  const names = ['CAVEAT_MCP_TEST_SECRET', 'NODE_OPTIONS', 'NODE_PATH'];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  process.env.CAVEAT_MCP_TEST_SECRET = 'synthetic-test-value-not-a-credential';
  process.env.NODE_OPTIONS = '--trace-warnings'; // Harmless if inherited; no loader is executed.
  process.env.NODE_PATH = 'caveat-synthetic-unused-module-directory';
  let launches = 0;
  // Inspect the actual child environment before importing the real first-party
  // worker. The wrapper changes no tool input, report or runtime behavior.
  const inspectThenRun = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    for (const name of ${JSON.stringify(names)}) {
      assert.equal(Object.hasOwn(process.env, name), false, name + ' reached the worker');
    }
    await import(pathToFileURL(process.argv[1]).href);
  `;
  const client = connection({ spawnWorker(command, args, options) {
    launches++;
    assert.equal(command, process.execPath);
    assert.deepEqual(options.env, {});
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(args[0], '--max-old-space-size=128');
    assert.equal(args[1], fileURLToPath(new URL('../lib/authoring-worker.mjs', import.meta.url)));
    assert.equal(args[2], RUNTIME);
    return spawn(command, [args[0], '--input-type=module', '-e', inspectThenRun, ...args.slice(1)], options);
  } });
  try {
    await client.initialize();
    client.send(call(1));
    const result = (await client.wait(1)).result;
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.structuredContent.report.loads, true);
    assert.equal(result.structuredContent.exitCode, 0);
    assert.equal(launches, 1);
  } finally {
    try { assert.equal(await client.close(), 0); }
    finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
});

test('a worker launch failure is reported and a later real call still succeeds', async () => {
  let launches = 0;
  const client = connection({ spawnWorker(command, args, options) {
    assert.deepEqual(options.env, {});
    if (launches++ === 0) throw new Error('injected spawn failure');
    return spawn(command, args, options);
  } });
  try {
    await client.initialize(); client.send(call(1));
    const failed = (await client.wait(1)).result;
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.error.kind, 'worker_failure');
    client.send(call(2));
    assert.equal((await client.wait(2)).result.isError, false);
  } finally { assert.equal(await client.close(), 0); }
});
test('bad requests, unsupported methods, unknown fields and virtual file escapes return errors without spawning', async () => {
  let spawns = 0;
  const client = connection({ spawnWorker() { spawns++; throw new Error('must not spawn'); } });
  try {
    await client.initialize();
    for (const [index, value, code] of [
      [1, request(1, 'resources/list'), -32601],
      [2, request(2, 'tools/call', { name: 'unknown', arguments: {} }), -32602],
      [3, call(3, 'caveat_validate', { source: SOURCE, path: 'private.cav' }), 'input'],
      [4, call(4, 'caveat_check', { source: SOURCE, strict: 'yes' }), 'input'],
      [5, call(5, 'caveat_test', { source: SOURCE, scenarios: { source: '../outside.cav', scenarios: [] } }), 'input'],
      [6, request(6, 'tools/list', { cursor: 'not-supported' }), -32602],
    ]) {
      client.send(value); const response = await client.wait(index);
      if (typeof code === 'number') assert.equal(response.error.code, code);
      else { assert.equal(response.result.isError, true); assert.equal(response.result.structuredContent.error.kind, code); }
    }
    client.send(call(7, 'caveat_explain', { source: SOURCE, events: Array.from({ length: 1001 }, () => ({ event: 'consult' })) }));
    assert.equal((await client.wait(7)).result.structuredContent.error.kind, 'limit');
    assert.equal(spawns, 0);
    const count = client.messages.length;
    for (const value of [notification('unknown'), notification('tools/call', { name: 'caveat_validate', arguments: { source: SOURCE } }), notification('notifications/cancelled', { requestId: 'absent' })]) client.send(value);
    client.send(request(8, 'ping')); await client.wait(8);
    assert.equal(client.messages.length, count + 1, 'notifications get no responses and do not run tools');
    client.send(request(8, 'ping'));
    await delay(20);
    assert.equal(client.messages.at(-1).error.code, -32600);
  } finally { assert.equal(await client.close(), 0); }
});

test('byte framing handles split UTF-8 and rejects invalid JSON/UTF-8/depth while staying usable', async () => {
  const client = connection();
  try {
    const bytes = Buffer.from(`${JSON.stringify(request('caf\u00e9', 'ping'))}\n`);
    const accent = bytes.indexOf(Buffer.from('\u00e9'));
    client.input.write(bytes.subarray(0, accent + 1)); client.input.write(bytes.subarray(accent + 1));
    assert.deepEqual((await client.wait('caf\u00e9')).result, {});
    for (const [bytes, code] of [[Buffer.from('{}\n'), -32600], [Buffer.from('not json\n'), -32700], [Buffer.from([0xff, 10]), -32700], [Buffer.from(`${'['.repeat(65)}0${']'.repeat(65)}\n`), -32600]]) {
      const before = client.messages.length;
      client.input.write(bytes);
      for (let n = 0; n < 100 && client.messages.length === before; n++) await delay(1);
      assert.equal(client.messages.at(-1).error.code, code);
    }
    client.send(request('healthy', 'ping'));
    assert.deepEqual((await client.wait('healthy')).result, {});
  } finally { assert.equal(await client.close(), 0); }
});

test('oversized and unterminated input lines end the connection with bounded output', async () => {
  for (const input of [Buffer.alloc(4 * 1024 * 1024 + 1, 65), Buffer.from('{')]) {
    const client = connection();
    client.input.end(input);
    assert.equal(await client.done, 1);
    assert.equal(client.messages.length, 1);
    assert.ok(JSON.stringify(client.messages[0]).length < 500);
    client.output.destroy();
  }
});

test('the request ID budget is bounded and requires reconnection after 4096 IDs', async () => {
  const client = connection();
  for (let id = 0; id <= 4096; id++) client.send(request(id, 'ping'));
  assert.equal(await client.done, 1);
  assert.equal(client.messages.length, 4097);
  assert.match(client.messages.at(-1).error.message, /reconnect/);
  client.output.destroy();
});

test('one worker runs at a time; cancellation suppresses its response and reaps before recovery', async () => {
  const fixture = injected('process.stdin.resume(); setInterval(() => {}, 1000);');
  const client = connection({ spawnWorker: fixture.spawnWorker });
  try {
    await client.initialize();
    client.send(call(1));
    client.send(call(2));
    assert.equal((await client.wait(2)).result.structuredContent.error.kind, 'busy');
    client.send(notification('notifications/cancelled', { requestId: 1, reason: 'test cancellation' }));
    await once(fixture.children[0], 'close');
    noLongerRunning(fixture.children[0]);
    client.send(call(3));
    assert.equal((await client.wait(3)).result.isError, false);
    assert.equal(client.messages.some(message => message.id === 1), false);
  } finally { assert.equal(await client.close(), 0); }
});

test('EOF kills and reaps the active worker and sends no cancelled result', async () => {
  const fixture = injected('process.stdin.resume(); setInterval(() => {}, 1000);');
  const client = connection({ spawnWorker: fixture.spawnWorker });
  await client.initialize();
  client.send(call(1));
  client.send(request(2, 'ping')); await client.wait(2);
  assert.equal(await client.close(), 0);
  noLongerRunning(fixture.children[0]);
  assert.equal(client.messages.some(message => message.id === 1), false);
});

test('injected crash, timeout, malformed output, stdout overflow and stderr overflow allow a fresh real call', async () => {
  for (const [code, expected] of [
    ['process.stdin.resume(); process.stdin.on("end", () => process.exit(17));', 'worker_output'],
    ['process.stdin.resume(); setInterval(() => {}, 1000);', 'timeout'],
    ['process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("not JSON\\n"));', 'worker_output'],
    ['process.stdin.resume(); process.stdout.write("x".repeat(4*1024*1024+1)); setInterval(() => {},1000);', 'output_limit'],
    ['process.stdin.resume(); process.stderr.write("x".repeat(64*1024+1)); setInterval(() => {},1000);', 'stderr_limit'],
  ]) {
    const fixture = injected(code);
    const client = connection({ spawnWorker: fixture.spawnWorker, timeoutMs: 1500 });
    try {
      await client.initialize(); client.send(call(1));
      assert.equal((await client.wait(1)).result.structuredContent.error.kind, expected);
      noLongerRunning(fixture.children[0]);
      client.send(call(2));
      assert.equal((await client.wait(2)).result.isError, false);
    } finally { assert.equal(await client.close(), 0); }
  }
});

test('serialized MCP output is bounded even when duplication of a valid worker report would exceed 4 MiB', async () => {
  const fixture = injected(`let input=''; process.stdin.on('data',chunk=>input+=chunk); process.stdin.on('end',()=>{
    const value=JSON.parse(input); process.stdout.write(JSON.stringify({schema:'caveat-authoring/0.1',operation:'validate',
    sourceSha256:require('node:crypto').createHash('sha256').update(value.arguments.source).digest('hex'),runtime:{},exitCode:0,report:{text:'x'.repeat(2300000)}})); });`);
  const client = connection({ spawnWorker: fixture.spawnWorker });
  try {
    await client.initialize(); client.send(call(1));
    const response = await client.wait(1);
    assert.equal(response.result.structuredContent.error.kind, 'output_limit');
    assert.equal(response.result.isError, true);
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 4 * 1024 * 1024);
    client.send(call(2));
    const recovered = await client.wait(2);
    assert.equal(recovered.result.isError, false, JSON.stringify(recovered));
  } finally { assert.equal(await client.close(), 0); }
});


test('backpressured output cannot block cancellation or EOF cleanup', { timeout: 5000 }, async () => {
  for (const action of ['cancel', 'EOF']) {
    const fixture = injected('process.stdin.resume(); setInterval(() => {}, 1000);');
    const client = connection({ spawnWorker: fixture.spawnWorker, outputHighWaterMark: 1 });
    try {
      await client.initialize();
      client.output.pause();
      client.send(call(1)); client.send(request(2, 'ping'));
      for (let n = 0; n < 100 && !fixture.children.length; n++) await delay(1);
      assert.equal(fixture.children.length, 1);
      assert.equal(client.output.writableNeedDrain, true);
      const closed = once(fixture.children[0], 'close');
      if (action === 'cancel') client.send(notification('notifications/cancelled', { requestId: 1 }));
      else client.input.end();
      await closed;
      noLongerRunning(fixture.children[0]);
      if (action === 'cancel') {
        client.output.resume(); await client.wait(2);
        client.send(call(3)); assert.equal((await client.wait(3)).result.isError, false);
      } else {
        assert.equal(await client.done, 0, 'shutdown does not require the reader to resume');
      }
      assert.equal(client.messages.some(message => message.id === 1), false);
    } finally {
      client.output.resume(); assert.equal(await client.close(), 0);
    }
  }
});
