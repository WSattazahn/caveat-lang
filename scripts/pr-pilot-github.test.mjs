import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect, parseRepository } from '../web/pr-pilot-github.mjs';

const repo = 'Example/repo';
const root = 'https://api.github.com/repos/' + repo;
const head = 'a'.repeat(40);
const earlier = '2026-01-01T09:00:00Z';
const merged = '2026-01-01T10:00:00Z';
const later = '2026-01-01T11:00:00Z';
const pull = (number, changes) => ({
  number, title: 'Fix ' + number, merged_at: merged, base: { ref: 'main' },
  head: { sha: head }, merge_commit_sha: 'b'.repeat(40), ...changes,
});
const run = (id, changes) => ({
  id, name: 'build', app: { id: 7, name: 'CI' }, head_sha: head,
  status: 'completed', completed_at: earlier, conclusion: 'success', ...changes,
});
const page = (runs, total = runs.length) => ({ check_runs: runs, total_count: total });
const hundred = (offset = 0) => Array.from({ length: 100 }, (_, i) => run(offset + i + 1));

function fixture(...replies) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(options);
    return next instanceof Response ? next : Response.json(next);
  };
  return { fetch, calls };
}

async function checkRow(...pages) {
  const { fetch } = fixture([pull(1)], ...pages);
  const { rows } = await collect(repo, { fetch });
  return rows[0];
}

test('accepts GitHub repository names and HTTPS links only', () => {
  assert.equal(parseRepository(' Example/repo '), repo);
  assert.equal(parseRepository('https://GitHub.com/Example/repo.git/'), repo);
  assert.equal(parseRepository('a-b/.github'), 'a-b/.github');
  for (const input of [null, {}, 'repo', 'a/..', 'a/.', 'a/.git', 'a/b/../c', 'a/b/pulls',
    'a/b?x=0', 'a/b#x', 'a/b%2fsub', 'a/b\\c', 'a@b/c', '-a/b', 'a-/b', 'a/'.padEnd(103, 'x'),
    'http://github.com/a/b', 'https://example.org/a/b', 'https://github.com.attacker.test/a/b',
    'https://user:pass@github.com/a/b', 'https://github.com@elsewhere.invalid/a/b']) {
    assert.throws(() => parseRepository(input), /owner\/repo/);
  }
});

test('only public GETs, with no redirects, credentials, referrer or server-provided URLs', async () => {
  const { fetch, calls } = fixture([
    pull(1, { merged_at: earlier }), pull(2, { merged_at: null }),
    pull(3, { url: 'https://elsewhere.invalid' }), pull(4),
  ], page([run(1)]), page([]));
  const steps = [];
  const result = await collect('https://github.com/' + repo, {
    fetch, limit: 2, progress: (...args) => steps.push(args),
  });
  assert.deepEqual(calls.map(c => c.url), [
    root + '/pulls?state=closed&sort=updated&direction=desc&per_page=100',
    ...Array(2).fill(root + '/commits/' + head + '/check-runs?filter=all&per_page=100&page=1'),
  ]);
  for (const { options } of calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(options.headers, { Accept: 'application/vnd.github+json' });
    assert.equal(options.body, undefined);
  }
  assert.deepEqual(steps, [[1, 2], [2, 2]]);
  assert.deepEqual(result, {
    repo, scanned: 4, requests: 3, rows: [
      { pr: 4, title: 'Fix 4', merged_at: merged, base: 'main', head, error: null,
        checks: [{ key: '[7,"build"]', name: 'build', app: 'CI', appId: 7, conclusion: 'success', completed_at: earlier, id: 1 }] },
      { pr: 3, title: 'Fix 3', merged_at: merged, base: 'main', head, error: null, checks: [] },
    ],
  });
});

test('only a matching numeric Actions job supplies the run ID for the link', async () => {
  const job = 'https://github.com/Example/repo/actions/runs/123/job/1';
  for (const html_url of [job, job + '2', job + '?x', job.replace('github.com', 'example.org')]) {
    const row = await checkRow(page([run(1, { html_url })]));
    assert.equal(row.checks[0].action, html_url === job ? '123' : undefined);
  }
});

test('default sample is bounded to ten merges within 100 recent closed PRs', async () => {
  const pulls = Array.from({ length: 100 }, (_, i) => pull(i + 1, { merged_at: i % 2 ? null : merged }));
  const { fetch } = fixture(pulls, ...Array(10).fill(page([])));
  const { scanned, requests, rows } = await collect(repo, { fetch });
  assert.deepEqual(rows.map(r => r.pr), [99, 97, 95, 93, 91, 89, 87, 85, 83, 81]);
  assert.equal(scanned, 100);
  assert.equal(requests, 11);
});

test('invalid input is rejected before any fetch', async () => {
  const { fetch, calls } = fixture();
  for (const numbers of [null, 1, '1', [], [0], [-1], [1, 1], ['2'], [3.1], [1000000000],
    [NaN], new Array(1), Array.from({ length: 11 }, (_, i) => i + 1)]) {
    await assert.rejects(collect(repo, { fetch, numbers }), /PR numbers/);
  }
  for (const limit of [null, 0, 11, '1', 2.5]) await assert.rejects(collect(repo, { fetch, limit }), /sample size/);
  await assert.rejects(collect('a/b?inject', { fetch }), /owner\/repo/);
  assert.equal(calls.length, 0);
});

test('explicit replay reads only the requested merges, in input order, at each head', async () => {
  const other = 'f'.repeat(40);
  const { fetch, calls } = fixture(pull(1, { merged_at: earlier }), pull(999999999, { head: { sha: other } }),
    page([]), page([run(2, { head_sha: other })]));
  const { scanned, requests, rows } = await collect(repo, { fetch, numbers: [1, 999999999] });
  assert.deepEqual(rows.map(r => r.pr), [1, 999999999]);
  assert.equal(rows[1].checks[0].id, 2);
  assert.equal(scanned, 2);
  assert.equal(requests, 4);
  assert.deepEqual(calls.map(c => c.url), [
    root + '/pulls/1', root + '/pulls/999999999',
    ...[head, other].map(sha => root + '/commits/' + sha + '/check-runs?filter=all&per_page=100&page=1'),
  ]);
});

test('missing, unmerged or malformed PRs stop collection without a partial replay', async () => {
  for (const bad of [pull(2), pull(1, { merged_at: null }), pull(1, { merged_at: 'today' }),
    pull(1, { head: { sha: '../other' } }), pull(1, { base: {} }), new Response('', { status: 404 })]) {
    const { fetch, calls } = fixture(pull(3), bad);
    await assert.rejects(collect(repo, { fetch, numbers: [3, 1] }), /GitHub|merged/);
    assert.equal(calls.length, 2);
  }
  for (const list of [[], [pull(1, { merged_at: null })], [pull(1), pull(1)], {}, [null]]) {
    await assert.rejects(collect(repo, fixture(list)), /merged PRs|GitHub/);
  }
});

test('latest pre-merge completions retain non-successes and distinguish exact app and label', async () => {
  const { checks, error } = await checkRow(page([
    run(1, { completed_at: later }), run(2, { completed_at: merged, conclusion: 'cancelled' }), run(3),
    run(4, { app: { id: 8, name: 'CI' }, conclusion: 'skipped' }),
    run(5, { name: 'Build', conclusion: 'neutral' }), run(6, { name: 'build ', conclusion: 'failure' }),
    run(7, { name: 'post', started_at: later, completed_at: later }),
    run(8, { name: 'busy', started_at: earlier, completed_at: later }),
    run(9, { name: 'open', status: 'in_progress', started_at: earlier, completed_at: null, conclusion: null }),
  ]));
  assert.equal(error, null);
  assert.deepEqual(checks.slice(0, 2).map(c => c.appId), [7, 8]);
  assert.deepEqual(checks.map(c => [c.key, c.conclusion]), [
    ['[7,"build"]', 'cancelled'], ['[8,"build"]', 'skipped'], ['[7,"Build"]', 'neutral'],
    ['[7,"build "]', 'failure'], ['[7,"busy"]', 'pending'], ['[7,"open"]', 'pending'],
  ]);
  assert.equal(checks.at(-2).completed_at, null);
});

test('same-time disagreement stays ambiguous until a later completion', async () => {
  const runs = [run(1, { conclusion: 'failure' }), run(2), run(3)];
  for (const order of [runs, [...runs].reverse()]) {
    const { checks } = await checkRow(page(order));
    assert.equal(checks.length, 1);
    assert.equal(checks[0].conclusion, 'ambiguous');
    assert.equal(checks[0].id, 3);
  }
  const { checks } = await checkRow(page([...runs, run(4, { completed_at: merged })]));
  assert.equal(checks[0].conclusion, 'success');
});

test('page three can supersede a result on page one', async () => {
  const { fetch, calls } = fixture([pull(1)], page(hundred(), 201), page(hundred(100), 201),
    page([run(201, { completed_at: merged, conclusion: 'failure' })], 201));
  const { rows, requests } = await collect(repo, { fetch });
  assert.equal(rows[0].checks[0].conclusion, 'failure');
  assert.equal(requests, 4);
  assert.deepEqual(calls.slice(1).map(call => new URL(call.url).searchParams.get('page')), ['1', '2', '3']);
});

test('reversed timestamps on skipped jobs do not erase unrelated checks or create passes', async () => {
  const skipped = { conclusion: 'skipped', started_at: '2026-01-01T09:00:01Z' };
  const row = await checkRow(page([
    run(1), run(2, { ...skipped, name: 'unused' }),
    run(3, { ...skipped, name: 'post', started_at: later, completed_at: merged }),
  ]));
  assert.equal(row.error, null);
  assert.deepEqual(row.checks.map(c => [c.name, c.conclusion]), [['build', 'success'], ['unused', 'skipped']]);
});

test('incomplete or inconsistent check history never leaves an apparent pass', async () => {
  for (const pages of [
    [null], [{}], [page([run(1)], 2)], [page(hundred(), 301)], [page(hundred(), 101), page([run(101)], 100)],
    [page(hundred(), 101), page([run(1)], 101)], [page(hundred(), 101), new Response('', { status: 502 })],
    ...[{ head_sha: 'c'.repeat(40) }, { app: null }, { id: 0 }, { name: '' }, { completed_at: null },
      { conclusion: null }, { started_at: later }, { status: 'queued' }].map(change => [page([run(1), run(2, change)])]),
  ]) {
    const row = await checkRow(...pages);
    assert.deepEqual(row.checks, []);
    assert.ok(row.error);
  }
});

test('API throttling stops subsequent requests and reports each affected row', async () => {
  for (const stop of [new Response('', { status: 429 }), new Response('', { status: 403 }),
    Response.json(page([]), { headers: { 'x-ratelimit-remaining': '0' } })]) {
    const { fetch, calls } = fixture([pull(1), pull(2), pull(3)], stop);
    const steps = [];
    const { rows, requests } = await collect(repo, { fetch, progress: i => steps.push(i) });
    assert.equal(requests, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(steps, [1, 2, 3]);
    assert.equal(rows[0].error === null, stop.ok);
    assert.match(rows[1].error, /rate limit/);
    assert.deepEqual(rows[2].checks, []);
  }
});

test('recoverable read errors are local to one PR and never echo server or transport details', async () => {
  const { fetch } = fixture([pull(1), pull(2), pull(3)], new Error('private'),
    new Response('private'), page([run(1)]));
  const { rows } = await collect(repo, { fetch });
  assert.equal(rows[0].error, 'Could not reach GitHub.');
  assert.equal(rows[1].error, 'Invalid GitHub response.');
  assert.equal(rows[2].error, null);
  assert.equal(rows[2].checks[0].id, 1);
});

test('abort before a request, during a body read or at progress discards the batch', async () => {
  const before = fixture();
  await assert.rejects(collect(repo, { ...before, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(before.calls.length, 0);
  const controller = new AbortController();
  const during = fixture([pull(1)], () => ({ ok: true, json() { controller.abort(); return page([]); } }));
  await assert.rejects(collect(repo, { ...during, signal: controller.signal }), { name: 'AbortError' });
  const end = new AbortController();
  const { fetch } = fixture([pull(1)], page([]));
  await assert.rejects(collect(repo, { fetch, signal: end.signal, progress: () => end.abort() }), { name: 'AbortError' });
});
