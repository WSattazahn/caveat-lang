import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { project, serialize } from './export-pr-impact.mjs';

test('export checks the frozen evidence, including readings against the merge', () => {
  const chapters = [{
    chapter: 1,
    sources: [{ id: 'ci', role: 'check', name: 'ci' }],
    entries: [0, 1].map((ok, i) => ({ type: 'merge', pr: i + 1, facts: [{ source: 'ci', ok }] })),
  }];
  const snapshot = {
    commitment_bases: { 'main@1': { value: 1 }, 'main@2': { value: 2 } },
    commitment_grounds: { 'main@1': { evidence: [] }, 'main@2': { evidence: ['ci@2'] } },
    reading_streams: { ci: { occurrences: [{ id: 'ci@1', value: 0 }, { id: 'ci@2', value: 1 }] } },
  };
  const run = () => project(chapters, () => ({ snapshot }));
  const { rows } = run();
  assert.deepEqual(rows[0].against, [[0, 1]]);
  assert.deepEqual(rows[1].grounds, [[0, 2]]);
  snapshot.commitment_grounds['main@2'].evidence = ['ci@1'];
  assert.throws(run, /Unexpected grounds/);
  snapshot.commitment_grounds['main@1'].evidence = ['ci@1'];
  assert.throws(run, /Unexpected grounds for #1/);
});

test('source names and titles cannot close an inline script', () => {
  const untrusted = '</ScRiPt><p>';
  const script = serialize({ sources: [{ name: untrusted }], rows: [{ title: untrusted }] });
  assert.ok(!script.includes('<'));
  assert.ok(script.includes('\\u003c/ScRiPt'));
});

test('the archived export contains all readings in chapter order, including both exclusions', async () => {
  const script = await readFile(new URL('../web/pr-impact-data.js', import.meta.url), 'utf8');
  const data = JSON.parse(script.slice(script.indexOf(' = ') + 3, script.lastIndexOf(';')));
  assert.equal(serialize(data), script);
  const { rows, sources } = data;
  assert.equal(rows.length, 311);
  assert.equal(new Set(rows.map(row => row.pr)).size, rows.length);
  assert.equal(new Set(rows.map(row => row.chapter)).size, 12);
  assert.deepEqual(rows.filter(row => row.against.length).map(row => row.pr), [309, 560]);
  const counts = new Map();
  let total = 0;
  for (const { chapter, grounds, against } of rows) {
    const seen = new Set();
    for (const [id, ordinal] of [...grounds, ...against]) {
      assert.equal(sources[id].id, id);
      assert.ok(!seen.has(id));
      seen.add(id);
      const key = chapter + '/' + id;
      assert.equal(ordinal, (counts.get(key) ?? 0) + 1);
      counts.set(key, ordinal);
      total++;
    }
  }
  assert.equal(total, 9138);
});
