// The done check's host: the facts it gathers from GitHub and the verdict
// done.cav gives on them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkOutcome, decide, gatherFacts, loadKit, PROGRAM, report, verification, SWEEP_CHECK, touchesRuntime } from './done.mjs';
import { CARRY_JOB, CARRY_NOTICE } from '../ci-reuse/reuse.mjs';

const kit = await loadKit();
const repository = 'WSattazahn/caveat-lang';
const base = 'd'.repeat(40);
const head = 'e'.repeat(40);

function github({ revision = head, behind = 0, runs = [], files = ['README.md'], pulls = [], annotations = {} } = {}) {
  return async url => {
    const path = url.replace(/[?&]per_page=100&page=(\d+)$/, '');
    const first = (/[?&]page=(\d+)$/.exec(url)?.[1] ?? '1') === '1';
    if (path === `/repos/${repository}/pulls/9`) return { number: 9, title: 't', head: { sha: revision }, base: { ref: 'main', sha: base }, changed_files: files.length };
    if (path === `/repos/${repository}/compare/${base}...${revision}`) return { behind_by: behind };
    if (path === `/repos/${repository}/commits/${revision}/check-runs?filter=latest`) return { check_runs: first ? runs : [] };
    if (path === `/repos/${repository}/pulls/9/files`) return first ? files.map(file => typeof file === 'string' ? { filename: file } : file) : [];
    const notes = /^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)\/annotations$/.exec(path);
    if (notes && annotations[notes[1]]) return first ? annotations[notes[1]] : [];
    if (url === `/repos/${repository}/commits?sha=main&path=ledger/events.jsonl&per_page=1`) return [{ sha: 'f'.repeat(40), commit: { committer: { date: '2026-10-24T00:00:00Z' } } }];
    if (path === `/repos/${repository}/commits/${'f'.repeat(40)}/pulls`) return [{ number: 320, merged_at: '2026-10-25T00:39:00Z', base: { ref: 'main' } }];
    if (path === `/repos/${repository}/pulls?state=closed&base=main&sort=updated&direction=desc`) return first ? pulls : [];
    throw new Error(`unexpected ${url}`);
  };
}
const run = (name, status = 'completed', conclusion = 'success') => ({ name, status, conclusion, head_sha: head });
const merged = (number, at) => ({ number, merged_at: at, updated_at: at });

test('check outcomes and runtime paths', () => {
  assert.equal(checkOutcome(run('a')), 'passed');
  assert.equal(checkOutcome(run('a', 'completed', 'skipped')), 'skipped');
  assert.equal(checkOutcome(run('a', 'completed', 'cancelled')), 'failed');
  assert.equal(checkOutcome(run('a', 'completed', 'timed_out')), 'failed');
  assert.equal(checkOutcome(run('a', 'queued', null)), 'running');
  assert.ok(touchesRuntime('runtime/src/reactive.rs') && touchesRuntime('spec/caveat-holds-0.1.md'));
  assert.ok(!touchesRuntime('kit/lib/session.mjs') && !touchesRuntime('docs/runtime/x.md'));
});

test('a green PR with current main is ready, and the ledger debt is named without blocking', async () => {
  const pulls = [merged(320, '2026-10-25T00:39:00Z'), merged(321, '2026-10-25T01:19:00Z'), { number: 324, merged_at: null, updated_at: '2026-10-25T02:00:00Z' },
    merged(322, '2026-10-25T02:10:00Z'), merged(300, '2026-10-20T00:00:00Z')];
  const facts = await gatherFacts({ api: github({ runs: [run('core semantics'), run(SWEEP_CHECK)], pulls }), repository, number: 9 });
  assert.deepEqual(facts.ledger.owed, [321, 322]);
  const verdict = await decide({ facts, kit });
  assert.equal(verdict.ready, true);
  assert.equal(verdict.reasons.verdict, 'ready; the ledger owes events for PRs merged since it last changed');
  assert.match(report(facts, verdict), /ledger: 2 merged PRs owe ledger events \(#321, #322, merged since #320 changed it\)/);
  assert.match(verdict.explanation, /done@1 = null {2}in force/);
});

test('behind main, a failed check, or a runtime change without a green sweep is not ready', async () => {
  const cases = [
    [{ behind: 2, runs: [run('core semantics')] }, /main: the head does not contain current main: merge main in \(2 commits behind main\)/],
    [{ runs: [run('core semantics'), run('native runtime', 'completed', 'failure')] }, /checks: 1 failed, 0 still running, of 2: native runtime \(failed\)/],
    [{ runs: [run('core semantics'), run(SWEEP_CHECK, 'in_progress', null)], files: ['runtime/src/lib.rs'] }, /sweep: needed, and not green on this head/],
  ];
  for (const [state, expected] of cases) {
    const facts = await gatherFacts({ api: github(state), repository, number: 9 });
    const verdict = await decide({ facts, kit });
    assert.equal(verdict.ready, false);
    assert.match(report(facts, verdict), expected);
  }
});

test('a head that carried round 1 over is ready on the same checks, and the report says what was carried', async () => {
  const carry = { ...run(CARRY_JOB), html_url: 'https://github.com/o/r/actions/runs/2/job/9' };
  const noted = (id, name, notes) => ({ ...run(name), id, output: { annotations_count: notes } });
  const runs = [run('core semantics'), noted(11, 'native runtime', 1), noted(12, SWEEP_CHECK, 2), carry,
    // Re-run in full after the carry: its latest check run has no notice.
    noted(13, 'native runtime, reactive-only and diagnostic features', 0),
    // A notice, but not the carry step's.
    noted(14, 'Lean runtime comparison', 1),
    // The carry step's notice on a check that cannot carry.
    noted(15, 'Evidence games browser QA', 1)];
  const carried = { annotation_level: 'notice', title: CARRY_NOTICE, message: 'round 1 ran this job' };
  const annotations = { 11: [carried], 12: [{ annotation_level: 'warning', title: 'retried', message: 'x' }, carried],
    14: [{ annotation_level: 'notice', title: 'Lean report', message: 'x' }], 15: [carried] };
  const facts = await gatherFacts({ api: github({ runs, files: ['runtime/src/lib.rs'], annotations }), repository, number: 9 });
  assert.deepEqual(facts.carried, { from: carry.html_url, names: ['native runtime', SWEEP_CHECK] });
  const verdict = await decide({ facts, kit });
  assert.equal(verdict.ready, true);
  const text = report(facts, verdict);
  assert.match(text, /checks: all 7 check runs passed; 2 of them carried round 1's result over to this head without running \(round-1 carry: https:\/\/github\.com\/o\/r\/actions\/runs\/2\/job\/9\)/);
  assert.match(text, /sweep: needed, and green, carried over from round 1, whose tree differs only by the ledger lines this head adds/);
  // A skipped round-1 carry check means everything ran on this head.
  const full = await gatherFacts({ api: github({ runs: [run('core semantics'), run('native runtime'), run(SWEEP_CHECK), run(CARRY_JOB, 'completed', 'skipped')], files: ['runtime/src/lib.rs'] }), repository, number: 9 });
  assert.equal(full.carried, null);
  assert.doesNotMatch(report(full, await decide({ facts: full, kit })), /carried/);
});

test('only carried checks that succeeded are reported carried, and an unneeded sweep is not called carried', async () => {
  // Core failed on the new ledger lines, so the checks that need it were
  // skipped; no runtime file changed, so the sweep was not needed.
  const carry = { ...run(CARRY_JOB), html_url: 'https://github.com/o/r/actions/runs/2/job/9' };
  const noted = (id, name, conclusion = 'success') => ({ ...run(name, 'completed', conclusion), id, output: { annotations_count: 1 } });
  const runs = [run('core semantics', 'completed', 'failure'), noted(11, 'native runtime'), noted(12, 'Lean runtime comparison', 'skipped'),
    noted(13, SWEEP_CHECK), carry];
  const notice = [{ annotation_level: 'notice', title: CARRY_NOTICE, message: 'round 1 ran this job' }];
  const facts = await gatherFacts({ api: github({ runs, files: ['README.md'], annotations: { 11: notice, 12: notice, 13: notice } }), repository, number: 9 });
  assert.deepEqual(facts.carried.names, ['native runtime', SWEEP_CHECK]);
  assert.doesNotMatch(report(facts, await decide({ facts, kit })), /sweep: .*carried over/);
});

test('only current, successful checks support readiness; conditional jobs can be skipped', async () => {
  for (const conclusion of ['skipped', 'neutral']) {
    const skipped = name => run(name, 'completed', conclusion);
    const cases = [
      { files: ['spec/rules.md'], runs: [run('core semantics'), skipped(SWEEP_CHECK)], ready: false },
      { files: ['runtime/lib.rs'], runs: [run('core semantics')], ready: false },
      { files: ['README.md'], runs: [skipped('core semantics'), run('lint')], ready: false },
      { files: ['README.md'], runs: [skipped('lint')], ready: false },
      { files: ['README.md'], runs: [run('core semantics'), skipped('optional')], ready: true },
    ];
    for (const state of cases) {
      const facts = await gatherFacts({ api: github(state), repository, number: 9 });
      const verdict = await decide({ facts, kit });
      assert.equal(verdict.ready, state.ready, report(facts, verdict));
      if (state.ready) {
        assert.equal(verdict.reasons.checks, '1 check run passed');
        assert.ok(report(facts, verdict).includes('optional (' + conclusion + ')'));
      } else assert.ok(facts.runs.some(row => row.evidence === 'unavailable'));
    }
  }
});

test('an older check, a renamed runtime file and an ambiguous job cannot fake a sweep', async () => {
  const sweep = run(SWEEP_CHECK);
  for (const checks of [[{ ...sweep, head_sha: 'b'.repeat(40) }], [sweep, sweep]]) {
    const api = github({ files: [{ filename: 'archive/a', previous_filename: 'runtime/a' }], runs: [run('core semantics'), ...checks] });
    const facts = await gatherFacts({ api, repository, number: 9 });
    const verdict = await decide({ facts, kit });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reasons.sweep, 'needed, and not green on this head');
    assert.ok(facts.runs.some(row => ['missing', 'ambiguous'].includes(row.outcome)));
  }
});

test('refuse incomplete files and a pull that moves during observation', async () => {
  for (const field of ['head', 'base', 'files']) {
    const get = github({ runs: [run('core semantics')] });
    let seen = false;
    const api = async path => {
      const result = await get(path);
      if (path.endsWith('/pulls/9')) {
        if (field === 'files') result.changed_files++;
        else if (seen) result[field].sha = 'a'.repeat(40);
        seen = true;
      }
      return result;
    };
    await assert.rejects(gatherFacts({ api, repository, number: 9 }), /changed during|Incomplete changed/);
  }
});

test('previous evidence is for comparison only, including a rerun on the same SHA', async () => {
  const options = { repository, number: 9 };
  async function check(runs, previous) {
    const facts = await gatherFacts({ ...options, api: github({ runs }) });
    return verification(facts, await decide({ facts, kit }), previous);
  }
  const pass = { ...run('core semantics'), id: 123 };
  const good = await check([pass]);
  assert.equal(good.ready, true);
  assert.equal(good.runs[0].reading, 'checks@1');
  const rerun = await check([{ ...pass, id: 456, status: 'queued', conclusion: null }], good);
  assert.equal(rerun.ready, false);
  assert.deepEqual(rerun.change.superseded, [{ name: pass.name, id: pass.id }]);
  const stale = { ...good, pull: { ...good.pull, head: 'f'.repeat(40) } };
  const changed = await check([pass], stale);
  assert.equal(changed.change.headChanged, true);
  assert.equal(changed.change.superseded.length, 1);
  assert.equal((await check([], good)).ready, false);
  await assert.rejects(check([pass], { ...good, pull: { ...good.pull, number: 8 } }), /same|this repository/);
});

test('a local regression reopens a green verdict and a fix needs fresh checks', async t => {
  const observe = (revision, runs, requireChecks = []) => gatherFacts({ repository, number: 9, requireChecks,
    api: github({ revision, runs, files: ['runtime/src/reactive.rs'] }) });
  const green = [run('core semantics'), run(SWEEP_CHECK)];
  const initial = await observe(head, green);
  const session = kit.runtime.open(await readFile(PROGRAM, 'utf8'));
  t.after(() => session.close());
  const send = (event, payload = {}) => {
    const result = session.dispatch(event, payload);
    assert.equal(result.outcome, 'accepted', result.message);
    return result.snapshot;
  };
  for (const { event, payload } of initial.events) send(event, payload);
  const ready = session.snapshot();
  assert.equal(ready.bindings.pr.verdict, 'ready');

  // A reviewer supplies this result locally. GitHub still has two green jobs.
  const reopened = send('check', { outcome: 'failed', sweep: 0 });
  assert.equal(reopened.bindings.pr.verdict, 'not decided');
  const entry = reopened.decision_journal.at(-1);
  assert.equal(entry.commitment, 'done@1');
  assert.equal(entry.change, 'reopened');
  assert.deepEqual(entry.because, ['checks@3']);
  const held = send('decide');
  assert.equal(held.bindings.pr.verdict, 'not ready');
  assert.deepEqual(held.commitment_grounds['done@1'], ready.commitment_grounds['done@1']);
  assert.ok(held.commitment_grounds['not_done@1'].evidence.includes('checks@3'));

  const fix = 'a'.repeat(40);
  const stale = await observe(fix, green);
  assert.equal((await decide({ facts: stale, kit })).ready, false);
  // The reviewer adds the reproducer to CI and names it as a required job.
  const regression = 'save and restore regression';
  const reruns = green.map(job => ({ ...job, head_sha: fix }));
  const incomplete = await observe(fix, reruns, [regression]);
  assert.equal((await decide({ facts: incomplete, kit })).ready, false);
  const fresh = await observe(fix, [...reruns, { ...run(regression), head_sha: fix }], [regression]);
  assert.equal((await decide({ facts: fresh, kit })).ready, true);
});

test('an external project names its own checks and needs no Caveat project ledger', async () => {
  const elsewhere = 'example/project';
  const call = async (runs, requireChecks) => {
    const get = github({ runs, files: ['runtime/lib.rs'] });
    const api = path => {
      assert.doesNotMatch(path, /ledger|state=closed/);
      return get(path.replace(elsewhere, repository));
    };
    const facts = await gatherFacts({ api, repository: elsewhere, number: 9, requireChecks });
    return (await decide({ facts, kit })).ready;
  };
  await assert.rejects(call([run('build')], []), /at least one required/);
  assert.equal(await call([run('build')], ['build']), true);
  assert.equal(await call([run('build')], ['build', 'test']), false);
  assert.equal(await call([run('build'), run('test', 'completed', 'skipped')], ['test']), false);
});

test('the agent CLI handles paged checks, JSON explanations, partial data and strict exit codes', async t => {
  const checks = Array.from({ length: 100 }, (_, i) => ({ ...run('optional-' + i, 'completed', 'skipped'), id: i }));
  const api = github({ runs: checks });
  const received = [];
  let conclusion = 'skipped', count = 101;
  const server = createServer(async (request, response) => {
    received.push(request.method);
    const path = request.url.replace('/other/project', '/' + repository);
    try {
      if (path.includes('check-runs?')) {
        const list = path.endsWith('&page=1') ? checks : [{ ...run('test build', 'completed', conclusion), id: 199 }];
        response.end(JSON.stringify({ total_count: count, check_runs: list }));
      } else response.end(JSON.stringify(await api(path)));
    } catch { response.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { ...process.env, GITHUB_TOKEN: '', GITHUB_API_URL: 'http://127.0.0.1:' + server.address().port };
  const invoke = () => promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('done.mjs', import.meta.url)), '9', '--repo=other/project', '--require=test build',
    '--json', '--explain', '--strict',
  ], { env });
  await assert.rejects(invoke, error => error.code === 1 && JSON.parse(error.stdout).ready === false);
  conclusion = 'success';
  const record = JSON.parse((await invoke()).stdout);
  assert.equal(record.ready, true);
  assert.match(record.explanation, /done@1/);
  assert.equal(record.runs.length, 101);
  assert.equal(record.runs.filter(row => row.reading).length, 1);
  count++;
  await assert.rejects(invoke, error => error.code === 2 && /Incomplete check/.test(error.stderr));
  assert.deepEqual([...new Set(received)], ['GET']);
});
