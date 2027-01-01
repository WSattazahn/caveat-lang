// The bundled Worker in local workerd answers as the published stdio server.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { unstable_dev } from 'wrangler';
import { checkRipple } from './ripple-probe.mjs';
import { runAuthoringOperation } from '../node_modules/caveat-lang/lib/authoring.mjs';

const pkg = new URL('../node_modules/caveat-lang/', import.meta.url);
const source = await readFile(new URL('templates/umbrella.cav', pkg), 'utf8');
const scenarios = { ...JSON.parse(await readFile(new URL('templates/umbrella.scenarios.json', pkg), 'utf8')), source: 'inline.cav' };
const events = (await readFile(new URL('templates/events.jsonl', pkg), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
let worker;

before(async () => {
  worker = await unstable_dev('src/worker.mjs', { config: 'wrangler.toml', logLevel: 'error', experimental: { disableExperimentalWarning: true } });
});
after(async () => { await worker?.stop(); });

test('every tool returns the Node result from the bundled runtime', async () => {
  for (const [name, args] of [
    ['caveat_validate', { source }], ['caveat_check', { source, strict: true }], ['caveat_test', { source, scenarios }],
    ['caveat_explain', { source, events }], ['caveat_dependents', { source, subject: 'forecast', events }],
    ['caveat_dispatch', { source, events }],
    ['caveat_find', { source, records: [{ name: 'umbrella-run', events }], query: 'forecast' }],
  ]) {
    const response = await worker.fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, 200, name);
    const { result } = await response.json();
    assert.equal(result.isError, false, name);
    assert.deepEqual(result.structuredContent, await runAuthoringOperation(name, args), name);
  }
});

test('the server identifies the published package', async () => {
  const response = await worker.fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) });
  const { result } = await response.json();
  const { version } = JSON.parse(await readFile(new URL('package.json', pkg), 'utf8'));
  assert.deepEqual(result.serverInfo, { name: 'caveat-lang', version, title: 'CAVEAT Language' });
  assert.equal(result.protocolVersion, '2025-06-18');
});

let id = 10;
async function rpc(method, params) {
  const response = await worker.fetch('/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(!body.error, JSON.stringify(body.error));
  return body.result;
}

test('the bundled HTTP server advertises and runs only the installed Ripple operations', () => checkRipple(rpc));

const run = async (name, args) => {
  const result = await rpc('tools/call', { name, arguments: args });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(result.structuredContent.exitCode, 0, JSON.stringify(result));
  return result.structuredContent.report;
};

// Test the exact example displayed to a new client, not a separately written
// equivalent fixture. Exercise legacy discovery, stateless discovery, and
// tools/list-only clients against the bundled Worker.
test('an unfamiliar client can copy the advertised example and inspect a selective correction', async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fresh-client', version: '1' },
  });
  const discover = await rpc('server/discover', { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  } });
  const list = await rpc('tools/list', {});
  const explain = list.tools.find(t => t.name === 'caveat_explain');
  function extract(text) {
    const marker = 'Example arguments: ';
    const offset = text.indexOf(marker);
    assert.ok(offset >= 0, 'missing copyable call');
    return JSON.parse(text.slice(offset + marker.length));
  }
  const args = extract(init.instructions);
  assert.deepEqual(extract(discover.instructions), args);
  assert.deepEqual(extract(explain.description), args);
  assert.equal((await run('caveat_validate', { source: args.source })).loads, true);
  assert.deepEqual((await run('caveat_check', { source: args.source, strict: true })).diagnostics, []);
  const before = await run('caveat_explain', { ...args, events: [args.events[0]] });
  assert.ok(before.decisions.every(d => d.revisions[0].status === 'in force'));
  const after = await run('caveat_explain', args);
  assert.equal(after.sequence, 2);
  assert.ok(after.events.every(e => e.outcome.outcome === 'accepted'));
  const loan = after.decisions.find(d => d.name === 'loan').revisions[0];
  const cleaning = after.decisions.find(d => d.name === 'cleaning').revisions[0];
  assert.equal(loan.status, 'reopened');
  assert.deepEqual(loan.grounds.evidence, ['catalog']);
  assert.deepEqual(loan.history.map(h => h.change), ['committed', 'reopened']);
  assert.equal(loan.withdrawn[0].because, 'review');
  assert.deepEqual(cleaning, before.decisions.find(d => d.name === 'cleaning').revisions[0]);
  const affected = await run('caveat_dependents', { ...args, subject: 'catalog' });
  assert.deepEqual(affected.decisions.map(d => d.id), ['loan@1']);
  const first = await run('caveat_dispatch', { source: args.source, events: [args.events[0]] });
  assert.equal(typeof first.save, 'string');
  const resumed = await run('caveat_dispatch', { source: args.source, save: first.save, events: [args.events[1]] });
  assert.equal(resumed.restored, true);
  // Dispatch reports only the current call's events. Earlier observations
  // retain their evidence identity but their event/sequence/payload are null,
  // as specified in kit/docs/MCP.md ("Keeping one ledger across calls").
  const withoutObservedBy = decisions => decisions.map(d => ({
    ...d, revisions: d.revisions.map(({ observed_by, ...revision }) => revision),
  }));
  assert.deepEqual(withoutObservedBy(resumed.decisions), withoutObservedBy(after.decisions));
  for (const d of resumed.decisions) {
    const revision = d.revisions[0];
    assert.deepEqual(revision.observed_by, revision.grounds.evidence.map(evidence => ({
      evidence, event: null, sequence: null, payload: null,
    })));
  }
  assert.deepEqual(resumed.evidence, after.evidence);
});

test('the bundled kit handles evidence triggers according to its advertised version', async () => {
  const { version } = JSON.parse(await readFile(new URL('package.json', pkg), 'utf8'));
  const [major, minor] = version.split('.').map(Number);
  const source = [
    'claim fit;', 'evidence original from "first review";', 'evidence new_finding from "second review";',
    'decisions display limit 2 reopened by any evidence opposing fit;',
    'decisions catalog limit 2;', 'event record;', 'event inspect;',
    'on record reveal original supports fit;',
    'on record commit display because enough citing qualified(1, original);',
    'on record commit catalog because enough citing qualified(1, original);',
    'on inspect reveal new_finding opposes fit;',
  ].join('\n');
  const args = { source, events: [{ event: 'record' }, { event: 'inspect' }, { event: 'inspect' }] };
  const response = await worker.fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'caveat_explain', arguments: args } }) });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.deepEqual(result.structuredContent, await runAuthoringOperation('caveat_explain', args));
  if (major === 1 && minor < 8) {
    assert.notEqual(result.structuredContent.exitCode, 0);
    return;
  }
  assert.equal(result.isError, false);
  const report = result.structuredContent.report;
  assert.equal(report.sequence, 3);
  assert.ok(report.events.every(event => event.outcome.outcome === 'accepted'));
  const revision = name => report.decisions.find(d => d.name === name).revisions[0];
  assert.equal(revision('display').status, 'reopened');
  assert.deepEqual(revision('display').grounds.evidence, ['original']);
  assert.deepEqual(revision('display').history.map(h => h.change), ['committed', 'reopened']);
  assert.deepEqual(revision('display').history[1].because, ['new_finding']);
  assert.equal(revision('catalog').status, 'in force');
});

test('a brief save can reinstate evidence and still recover the full decision history', async () => {
  const source = [
    'claim fit;', 'caveat low_light consequence material;',
    'evidence inspection from "condition report";', 'evidence mismatch from "possible case number mismatch";',
    'evidence audit from "archive confirms the case number";', 'decisions display limit 2;',
    'event inspect;', 'event question;', 'event confirm;', 'event reapprove;',
    'on inspect reveal inspection supports fit;',
    'on inspect qualify inspection with low_light;',
    'on inspect commit display because enough using qualified(1, inspection);',
    'on question reveal mismatch;',
    'on question withdraw inspection because mismatch;',
    'on question reopen display because mismatch;',
    'on confirm reveal audit;',
    'on confirm reinstate inspection because audit;',
    'on reapprove when reinstated(inspection) commit display because enough using qualified(1, inspection);',
  ].join('\n');
  const events = ['inspect', 'question', 'confirm', 'reapprove'].map(event => ({ event }));
  const view = { brief: true, currentOnly: true };
  const current = await run('caveat_explain', { source, events, ...view });
  assert.equal(current.schema, 'caveat-explain-brief/0.1');
  const [display] = current.decisions;
  assert.equal(display.total_revisions, 2);
  assert.deepEqual(display.revisions.map(r => r.id), ['display@2']);
  assert.deepEqual(display.revisions[0].grounds, { evidence: ['audit', 'inspection@2'], caveats: ['low_light'] });

  const first = await run('caveat_dispatch', { source, events: events.slice(0, 2), brief: true });
  assert.equal(first.decisions[0].revisions[0].status, 'reopened');
  const resumed = await run('caveat_dispatch', { source, events: events.slice(2), save: first.save, ...view });
  assert.equal(resumed.restored, true);
  assert.equal(resumed.explainSchema, current.schema);
  assert.deepEqual(resumed.decisions, current.decisions);

  const full = await run('caveat_dispatch', { source, save: resumed.save, events: [] });
  assert.equal(full.restored, true);
  assert.equal(full.explainSchema, 'caveat-explain/0.1');
  const [past, active] = full.decisions[0].revisions;
  assert.equal(past.id, 'display@1');
  assert.deepEqual(past.grounds.evidence, ['inspection']);
  assert.deepEqual(past.history.map(h => h.change), ['committed', 'reopened']);
  assert.equal(full.evidence.find(e => e.id === 'inspection').withdrawn.because, 'mismatch');
  assert.equal(full.evidence.find(e => e.id === 'inspection@2').reinstated.because, 'audit');
  assert.equal(active.status, 'in force');
  assert.deepEqual(active.grounds, display.revisions[0].grounds);
});
