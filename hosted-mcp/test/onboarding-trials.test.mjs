import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runAuthoringOperation } from '../node_modules/caveat-lang/lib/authoring.mjs';
import { createMcpHandler } from '../src/handler.mjs';

const trials = JSON.parse(await readFile(new URL('./fixtures/onboarding-trials.json', import.meta.url), 'utf8'));
const handler = createMcpHandler({
  run: runAuthoringOperation, serverInfo: { name: 'caveat-lang', version: '1.7.0' },
});

test('captured model calls reproduce the onboarding comparison without repairing their source', async () => {
  const success = { baseline: 0, initial: 0, revised: 0 };
  for (const t of trials) {
    if (t.name === 'none') {
      assert.equal(t.variant, 'baseline');
      continue;
    }
    const label = `${t.model} ${t.variant}`;
    const response = await handler(new Request('https://caveat.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: t.name, arguments: t.arguments } }),
    }));
    assert.equal(response.status, 200, label);
    const { result } = await response.json();
    assert.equal(result.isError, false, label);
    const { exitCode, report } = result.structuredContent;
    if (!t.expect) {
      assert.equal(exitCode, 2, label);
      assert.ok(report.error, label);
      continue;
    }
    assert.equal(exitCode, 0, label);
    assert.ok(report.events.every(e => e.outcome.outcome === 'accepted'), label);
    assert.equal(report.sequence, t.arguments.events.length, label);
    assert.equal(report.decisions.length, 2, label);
    const reserve = report.decisions.find(d => d.name === t.expect.reserve).revisions[0];
    const notice = report.decisions.find(d => d.name === t.expect.notice).revisions[0];
    assert.equal(reserve.status, 'reopened', label);
    assert.deepEqual(reserve.grounds.evidence, [t.expect.booking], label);
    assert.deepEqual(reserve.history.map(h => h.change), ['committed', 'reopened'], label);
    assert.equal(reserve.withdrawn[0].because, t.expect.correction, label);
    assert.equal(notice.status, 'in force', label);
    assert.deepEqual(notice.grounds.evidence, [t.expect.contact], label);
    assert.deepEqual(notice.history.map(h => h.change), ['committed'], label);
    assert.deepEqual(notice.withdrawn, [], label);
    success[t.variant]++;
  }
  assert.deepEqual(success, { baseline: 0, initial: 1, revised: 2 });
});
