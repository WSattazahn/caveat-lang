import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createMcpHandler } from '../src/handler.mjs';
import { usageWriter } from '../src/telemetry.mjs';
import { runAuthoringOperation } from '../node_modules/caveat-lang/lib/authoring.mjs';

const SOURCE = await readFile(new URL('../node_modules/caveat-lang/templates/umbrella.cav', import.meta.url), 'utf8');
const scenarios = { ...JSON.parse(await readFile(new URL('../node_modules/caveat-lang/templates/umbrella.scenarios.json', import.meta.url), 'utf8')), source: 'inline.cav' };
const serverInfo = { name: 'caveat-lang', version: '1.7.0', title: 'CAVEAT Language' };
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const privateMarker = 'private-program-secret-MUST-NOT-LEAK';
const call = (name, args, id = privateMarker) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
function request(body, headers = {}, path = '/mcp') {
  return new Request('https://caveat.example' + path, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7',
      'x-openai-session': privateMarker, 'x-openai-subject': privateMarker,
      'mcp-method': 'tools/call', 'mcp-name': privateMarker, ...headers },
  });
}
function setup(options = {}) {
  const rows = [];
  const metrics = usageWriter({ writeDataPoint: row => rows.push(row) });
  const fetch = createMcpHandler({ run: (name, args) => runAuthoringOperation(name, args), serverInfo, metrics, ...options });
  return { fetch, rows };
}
const labels = rows => rows.map(row => [...row.blobs, row.doubles[0]]);
const record = (method, outcome, status, tool = 'none', client = 'unclassified') =>
  ['request', method, tool, outcome, client, status];
const attempt = tool => ['tool_attempt', 'tools/call', tool, 'attempted', 'unclassified', 0];

test('counts parsed discovery and connections, not request headers or assumed tool executions', async () => {
  const { fetch, rows } = setup();
  await fetch(request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: privateMarker, version: privateMarker } } }, { 'user-agent': 'mcpregistry-bot/0.1' }));
  await fetch(request({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await fetch(request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  await fetch(request({ jsonrpc: '2.0', id: 3, method: 'server/discover', params: { _meta: meta } }));
  await fetch(request({ jsonrpc: '2.0', id: 4, method: 'ping' }));
  await fetch(request({ jsonrpc: '2.0', id: 5, method: privateMarker }));
  await fetch(request({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'caveat_check', arguments: {} } }));
  assert.deepEqual(labels(rows), [
    record('initialize','accepted',200,'none','registry_hint'),
    record('notifications/initialized','accepted',202),
    record('tools/list','accepted',200), record('server/discover','accepted',200),
    record('ping','accepted',200), record('method_other','protocol_error',200),
    record('notification_other','accepted',202),
  ]);
  assert.ok(!JSON.stringify(rows).includes(privateMarker));
});

test('counts actual attempts and classifies program results separately from HTTP success', async () => {
  const { fetch, rows } = setup({ testSteps: 16 });
  const tests = [
    ['caveat_validate', { source: SOURCE + '\n# ' + privateMarker }, 'operation_ok'],
    ['caveat_validate', { source: 'event a {}\n# ' + privateMarker }, 'program_failure'],
    ['caveat_test', { source: SOURCE, scenarios }, 'operation_ok'],
    ['caveat_test', { source: SOURCE, scenarios: { ...scenarios, scenarios: [{ ...scenarios.scenarios[0], steps: [{ expect: { '/bindings/nope': 200 } }] }] } }, 'program_failure'],
    ['caveat_validate', { source: 7 }, 'input_error'],
    ['caveat_test', { source: SOURCE, scenarios }, 'operation_ok'],
  ];
  for (const [name, args, outcome] of tests) {
    rows.length = 0;
    const reply = await fetch(request(call(name, args)));
    assert.equal(reply.status, 200);
    assert.deepEqual(labels(rows), [attempt(name), record('tools/call', outcome, 200, name)]);
    assert.equal((await reply.json()).id, privateMarker);
    assert.ok(!JSON.stringify(rows).includes(privateMarker));
    assert.ok(!JSON.stringify(rows).includes('sourceSha256'));
  }
  rows.length = 0;
  const over = structuredClone(scenarios);
  over.scenarios[0].steps.unshift(...Array.from({ length: 17 }, () => ({ send: 'leave' })));
  await fetch(request(call('caveat_test', { source: SOURCE, scenarios: over })));
  assert.deepEqual(labels(rows), [attempt('caveat_test'), record('tools/call','limit',200,'caveat_test')]);
});

test('malformed and unknown requests are not admitted as real calls', async () => {
  const { fetch, rows } = setup();
  await fetch(request(call(privateMarker, { source: privateMarker })));
  await fetch(request(call('caveat_validate', privateMarker)));
  await fetch(request('{"x":'));
  await fetch(request({ jsonrpc: '2.0', id: 1, result: { text: privateMarker } }));
  await fetch(request(call('caveat_validate', { source: SOURCE }), { 'content-type': 'text/plain' }));
  await fetch(new Request('https://caveat.example/mcp', { method: 'GET' }));
  await fetch(new Request('https://caveat.example/', { method: 'GET' }));
  assert.deepEqual(labels(rows), [
    record('tools/call','protocol_error',200,'unknown'),
    record('tools/call','protocol_error',200,'caveat_validate'),
    record('unparsed','http_rejected',400), record('client_response','accepted',202),
    record('unparsed','http_rejected',415), record('http_other','http_rejected',405),
  ]);
  assert.ok(!JSON.stringify(rows).includes(privateMarker));
});

test('runtime errors, rate limits, and telemetry failures never leak values or alter tool answers', async () => {
  const broken = setup({ run: async () => { throw new Error(privateMarker); } });
  const reply = await broken.fetch(request(call('caveat_validate', { source: SOURCE })));
  assert.equal((await reply.json()).result.isError, true);
  assert.deepEqual(labels(broken.rows), [attempt('caveat_validate'), record('tools/call','runtime_error',200,'caveat_validate')]);
  const limited = setup({ limiter: { limit: async () => ({ success: false }) } });
  assert.equal((await limited.fetch(request(call('caveat_validate', { source: SOURCE })))).status, 429);
  assert.deepEqual(labels(limited.rows), [record('unparsed','http_rejected',429)]);
  const noMetrics = setup({ metrics: null });
  const failedMetrics = setup({ metrics: () => { throw new Error(privateMarker); } });
  const a = await noMetrics.fetch(request(call('caveat_validate', { source: SOURCE })));
  const b = await failedMetrics.fetch(request(call('caveat_validate', { source: SOURCE })));
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(usageWriter(null), null);
});

test('writer allowlists every dimension even when called with unexpected values', () => {
  const rows = [];
  const write = usageWriter({ writeDataPoint: row => rows.push(row) });
  write({ phase: privateMarker, method: privateMarker, tool: privateMarker, client: privateMarker, outcome: privateMarker, status: privateMarker, body: privateMarker });
  assert.deepEqual(rows, [{ blobs: ['request','method_other','unknown','tool_error','unclassified'], doubles: [0], indexes: ['request:method_other'] }]);
  assert.doesNotThrow(() => usageWriter({ writeDataPoint() { throw new Error(privateMarker); } })({}));
});
