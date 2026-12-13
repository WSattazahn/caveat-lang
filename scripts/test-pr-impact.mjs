// node --test scripts/test-pr-impact.mjs
// To compare with the pinned ledger, set CAVEAT_PR_LEDGER_KIT to the released
// package directory and run node scripts/test-pr-impact.mjs --verify PATH_TO_PR_LEDGER.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseArgs } from 'node:util';
import { affected, appendWrong, loadKit, loadRecord, readingIndex, replay, TEMPLATE } from '../actions/pr-ledger/pr-ledger.mjs';
import '../web/pr-impact-data.js';
import '../web/pr-impact-model.js';

const { values: { verify } } = parseArgs({ options: { verify: { type: 'string' } } });
const { PR_IMPACT_DATA: data, PRImpact: { preview } } = globalThis;
const byNumber = new Map(data.rows.map(row => [row.pr, row]));
const mac = data.sources.find(s => s.role === 'check' && s.name === 'replay / macos-latest');

function freeze(value) {
  if (typeof value !== 'object' || value === null) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
}
freeze(data);

test('the pinned snapshot assigns a unique identity to each source and decision', () => {
  assert.equal(data.repo, 'WSattazahn/caveat-lang');
  assert.equal(data.commit, 'f0de57f8ac71fdc6cbc1281a76ec6cb79f83a759');
  assert.equal(data.version, '1.8.0');
  assert.equal(data.rows.length, 311);
  assert.equal(byNumber.size, data.rows.length);
  const ids = new Set(data.sources.map(s => s.id));
  assert.equal(ids.size, 40);
  assert.equal(data.sources.length, ids.size);
  assert.equal(new Set(data.sources.map(s => JSON.stringify([s.role, s.name]))).size, ids.size);
  assert.equal(data.rows.reduce((n, r) => n + r.grounds.length, 0), 9136);
  const revisions = new Map();
  for (const row of data.rows) {
    assert.equal(row.revision, (revisions.get(row.chapter) ?? 0) + 1);
    revisions.set(row.chapter, row.revision);
  }
  assert.equal(revisions.size, 12);
});

test('the five-merge example distinguishes absent and opposing evidence from grounds', () => {
  assert.deepEqual(preview(data, mac.id, 557, 561).map(({ row, status, index }) =>
    [row.pr, row.chapter, row.revision, status, index]), [
    [557, 11, 3, 'absent', null],
    [558, 11, 7, 'affected', 5],
    [559, 11, 5, 'affected', 3],
    [560, 11, 8, 'against', 6],
    [561, 11, 4, 'affected', 2],
  ]);
  assert.deepEqual(preview(data, mac.id, 554, 556).map(({ index }) => index), [24, null, 1]);
  assert.equal(preview(data, mac.id, 560, 560)[0].status, 'against');
  assert.deepEqual(preview(data, mac.id, 582, 582), []);
  const security = data.sources.find(s => s.role === 'check' && s.name === 'packed kit dependency security');
  assert.deepEqual(preview(data, security.id, 308, 310).map(({ status, index }) => [status, index]),
    [['affected', 1], ['against', 2], ['affected', 3]]);
});

test('two roles with the same name and reading number remain distinct', () => {
  const sources = ['author', 'check'].map((role, id) => ({ role, id, name: 'build' }));
  const rows = [{ pr: 42, chapter: 1, revision: 1, grounds: [[0, 1]], against: [[1, 1]] }];
  assert.equal(preview({ sources, rows }, 0, 42, 42)[0].status, 'affected');
  assert.equal(preview({ sources, rows }, 1, 42, 42)[0].status, 'against');
});

test('invalid ranges, unknown sources and contradictory readings cannot look like a clean result', () => {
  for (const [from, to] of [[0, 1], [559, 558], [557.5, 561], [557, NaN]]) {
    assert.throws(() => preview(data, mac.id, from, to), RangeError);
  }
  assert.throws(() => preview(data, -1, 557, 561), RangeError);
  const rows = [{ pr: 42, grounds: [[mac.id, 1]], against: [[mac.id, 1]] }];
  assert.throws(() => preview({ sources: [mac], rows }, mac.id, 42, 42), /both/);
});

test('all sources return all 311 PRs in numerical order without modifying the snapshot', () => {
  const ordered = [...data.rows].sort((a, b) => a.pr - b.pr);
  for (const source of data.sources) {
    const results = preview(data, source.id, ordered[0].pr, ordered.at(-1).pr);
    assert.equal(results.length, ordered.length);
    for (const [i, { row, status, index }] of results.entries()) {
      assert.equal(row, ordered[i]);
      const match = ([id]) => id === source.id;
      const yes = row.grounds.find(match);
      const no = row.against.find(match);
      assert.equal(status, yes ? 'affected' : no ? 'against' : 'absent');
      assert.equal(index, (yes ?? no)?.[1] ?? null);
    }
  }
});

if (verify !== undefined) test('match saved PRs and Caveat replay, then verify a hypothetical withdrawal in memory', async () => {
  const chapters = await loadRecord(verify);
  assert.equal(chapters.length, 12);
  const kit = await loadKit();
  const template = await readFile(TEMPLATE, 'utf8');
  const visited = new Set();
  for (const chapter of chapters) {
    const { snapshot } = replay(kit, template, chapter);
    const localIds = new Map(chapter.sources.map(s => {
      const source = data.sources.find(candidate => candidate.role === s.role && candidate.name === s.name);
      assert.ok(source, 'missing source ' + s.name);
      return [source.id, s.id];
    }));
    const occurrence = ([id, index]) => localIds.get(id) + '@' + index;
    for (const [i, entry] of chapter.entries.entries()) {
      assert.equal(entry.type, 'merge');
      const row = byNumber.get(entry.pr);
      assert.ok(row);
      visited.add(entry.pr);
      for (const key of ['title', 'merged_at', 'head', 'merge_commit']) assert.equal(row[key], entry[key]);
      assert.equal(row.chapter, chapter.chapter);
      assert.equal(row.revision, i + 1);
      const evidence = snapshot.commitment_grounds['main@' + row.revision].evidence;
      assert.deepEqual(row.grounds.map(occurrence).sort(), [...evidence].sort(), 'grounds on #' + row.pr);
      const against = entry.facts.filter(f => !f.ok).map(f => f.source + '@' + readingIndex(chapter, f.source, entry.pr));
      assert.deepEqual(row.against.map(occurrence).sort(), against.sort(), 'opposing readings on #' + row.pr);
    }
  }
  assert.equal(visited.size, byNumber.size);
  const from = 554;
  const to = 561;
  const sample = chapters.filter(c => c.entries.some(e => e.pr >= from && e.pr <= to));
  const expected = preview(data, mac.id, from, to).filter(r => r.status === 'affected');
  assert.equal(appendWrong(sample, { role: mac.role, name: mac.name, from, to }), expected.length);
  const findings = affected(kit, template, sample);
  assert.deepEqual(findings.map(f => [f.pr, f.chapter, f.revision, f.occurrence]),
    expected.map(({ row, index }) => [row.pr, row.chapter, 'main@' + row.revision, 'check_replay_macos_latest@' + index]));
});
