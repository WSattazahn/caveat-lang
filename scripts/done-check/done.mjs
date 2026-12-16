// Is a pull request done? Fetches what GitHub says about it, sends each fact
// to done.cav, and prints the program's verdict with its reasons. Advisory:
// it exits 0 whatever the verdict unless --strict is given.
//
//   node scripts/done-check/done.mjs PR [--explain] [--json] [--strict]
//
// GITHUB_TOKEN is used when set; in a Claude session, run it with
// NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt and no
// GITHUB_TOKEN so requests go through the session's proxy.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CARRIED_NAMES, CARRY_JOB, CARRY_NOTICE } from '../ci-reuse/reuse.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROGRAM = path.join(here, 'done.cav');
export const REPOSITORY = 'WSattazahn/caveat-lang';
// The CI job that runs the corpus and save sweeps (departure, rc.15
// compatibility, View 0.2 delta) over every tracked program.
export const SWEEP_CHECK = 'rc.15 compatibility and departure gates';
const LEDGER = 'ledger/events.jsonl';

async function pages(api, url, key, stop = () => false) {
  const values = [];
  let expected;
  for (let page = 1; ; page++) {
    const response = await api(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const list = key ? response[key] : response;
    assert.ok(Array.isArray(list), `GitHub did not return ${key ?? 'a list'} for ${url}.`);
    if (key && response.total_count !== undefined) {
      expected ??= response.total_count;
      assert.equal(response.total_count, expected, 'Check list changed while paging. Retry verification.');
    }
    values.push(...list);
    if (list.length < 100 || stop(list)) {
      if (expected !== undefined) assert.equal(values.length, expected, 'Incomplete check results.');
      return values;
    }
  }
}

export const touchesRuntime = name => name.startsWith('runtime/') || name.startsWith('spec/');
// A skipped/neutral job says nothing about readiness. Record it for the
// reader, but never turn it into positive evidence, even for a required job.
export function checkOutcome(run) {
  if (run.status !== 'completed') return 'running';
  if (run.conclusion === 'success') return 'passed';
  if (run.conclusion === 'skipped' || run.conclusion === 'neutral') return run.conclusion;
  return 'failed';
}

export function classifyRuns(runs, head, required) {
  const rows = runs.map(run => ({
    name: run.name, id: run.id ?? null, head: run.head_sha,
    status: run.status, conclusion: run.conclusion ?? null,
    outcome: run.head_sha === head ? checkOutcome(run) : 'stale',
  }));
  const counts = new Map();
  for (const row of rows) {
    if (row.outcome !== 'stale') counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }
  for (const name of required) {
    if (!counts.has(name)) rows.push({ name, outcome: 'missing' });
  }
  for (const row of rows) {
    row.required = required.has(row.name);
    // A stale result is never counted. An absent current result has its
    // own missing row. Do not pick a winner between same-named providers.
    if (row.outcome === 'stale') row.evidence = null;
    else if (['missing', 'neutral', 'skipped'].includes(row.outcome)) row.evidence = row.required ? 'unavailable' : null;
    else if (row.required && counts.get(row.name) > 1 && row.outcome === 'passed') {
      row.outcome = 'ambiguous';
      row.evidence = 'unavailable';
    } else row.evidence = row.outcome;
  }
  return rows;
}

// The checks that carried round 1's result over to this head without running
// (scripts/ci-reuse/README.md): present only when the head's round-1 carry
// check succeeded, and only the checks whose own carry step left its notice.
// A job run again in full afterwards, alone or with the rest of the head,
// left no notice on its latest check run.
export async function carriedChecks(api, repository, runs) {
  const carry = runs.find(run => run.name === CARRY_JOB && run.status === 'completed' && run.conclusion === 'success');
  if (!carry) return null;
  const names = [];
  for (const run of runs) {
    if (!CARRIED_NAMES.includes(run.name) || run.conclusion !== 'success' || !(run.output?.annotations_count > 0)) continue;
    const annotations = await pages(api, `/repos/${repository}/check-runs/${run.id}/annotations`, null);
    if (annotations.some(annotation => annotation.annotation_level === 'notice' && annotation.title === CARRY_NOTICE)) names.push(run.name);
  }
  return { from: carry.html_url ?? null, names };
}

// The pull requests merged to main after the one that last changed the ledger.
export async function ledgerOwed(api, repository, exclude) {
  const [last] = await api(`/repos/${repository}/commits?sha=main&path=${LEDGER}&per_page=1`);
  if (!last) return { since: null, owed: [] };
  const carriers = await api(`/repos/${repository}/commits/${last.sha}/pulls`);
  const carrier = carriers.find(pull => pull.merged_at && pull.base?.ref === 'main');
  const since = carrier?.merged_at ?? last.commit?.committer?.date;
  const closed = await pages(api, `/repos/${repository}/pulls?state=closed&base=main&sort=updated&direction=desc`, null,
    list => list.every(pull => pull.updated_at < since));
  const owed = closed.filter(pull => pull.merged_at && pull.merged_at > since && pull.number !== carrier?.number && pull.number !== exclude)
    .map(pull => pull.number).sort((a, b) => a - b);
  return { since, carrier: carrier?.number ?? null, owed };
}

export async function loadKit(directory = process.env.CAVEAT_GATE_KIT || path.join(here, '..', '..', 'kit')) {
  const lib = name => pathToFileURL(path.join(directory, 'lib', name)).href;
  const [node, explain] = await Promise.all([import(lib('node.mjs')), import(lib('explain.mjs'))]);
  return { runtime: await node.loadRuntimeFromDirectory(node.defaultRuntimeDirectory()), explain };
}

// The facts for one pull request, in the order the program takes them.
export async function gatherFacts({ api, repository, number, requireChecks = [] }) {
  const local = repository.toLowerCase() === REPOSITORY.toLowerCase();
  const required = new Set(requireChecks);
  if (local) required.add('core semantics');
  else assert.ok(required.size, 'Name at least one required check for another repository with --require.');
  const route = `/repos/${repository}/pulls/${number}`;
  const pull = await api(route);
  const head = pull.head.sha;
  const base = pull.base.sha;
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.match(base, /^[0-9a-f]{40}$/);
  const comparison = await api(`/repos/${repository}/compare/${base}...${head}`);
  assert.ok(Number.isSafeInteger(comparison.behind_by) && comparison.behind_by >= 0, 'Missing base comparison.');
  const entries = await pages(api, `${route}/files`, null);
  assert.equal(entries.length, pull.changed_files, 'Incomplete changed files. Retry with the current PR.');
  const files = entries.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]);
  const needsSweep = local && files.some(touchesRuntime);
  if (needsSweep) required.add(SWEEP_CHECK);
  const ledger = local ? await ledgerOwed(api, repository, number) : { since: null, owed: [] };
  const raw = await pages(api, `/repos/${repository}/commits/${head}/check-runs?filter=latest`, 'check_runs');
  const ids = raw.map(run => run.id).filter(id => id != null);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate check result across pages. Retry verification.');
  const runs = classifyRuns(raw, head, required);
  const carried = local ? await carriedChecks(api, repository, raw.filter(run => run.head_sha === head)) : null;
  const end = await api(route);
  assert.ok(end.head.sha === head && end.base.sha === base && end.base.ref === pull.base.ref,
    'The PR head or base changed during verification. Run again.');
  let check = 0;
  const events = [
    { event: 'head', payload: { contains_main: comparison.behind_by === 0 ? 1 : 0 } },
    ...runs.filter(run => run.evidence).map(run => {
      run.reading = 'checks@' + (++check);
      return { event: 'check', payload: { outcome: run.evidence, sweep: needsSweep && run.name === SWEEP_CHECK ? 1 : 0 } };
    }),
    { event: 'files', payload: { runtime: needsSweep ? 1 : 0 } },
    { event: 'ledger', payload: { owed: Math.min(ledger.owed.length, 999) } },
    { event: 'decide', payload: {} },
  ];
  return { pull: { repository, number, head, base: pull.base.ref, base_sha: base, behind_by: comparison.behind_by, title: pull.title, merged_at: end.merged_at ?? null },
    runs, required: [...required], carried, files, ledger, changesLedger: files.includes(LEDGER), events };
}

// Sends the facts and returns the verdict, its reasons and the record.
export async function decide({ facts, kit }) {
  const session = kit.runtime.open(await readFile(PROGRAM, 'utf8'));
  const sent = [];
  let snapshot = session.snapshot();
  try {
    for (const { event, payload } of facts.events) {
      const { snapshot: after, ...outcome } = session.dispatch(event, payload);
      sent.push({ event, payload, outcome, ...(outcome.outcome === 'accepted' ? { sequence: after.sequence, effects: after.effects } : {}) });
      assert.equal(outcome.outcome, 'accepted', `done.cav refused ${event}: ${outcome.message}`);
      snapshot = after;
    }
  } finally {
    session.close();
  }
  const pr = { ...snapshot.bindings.pr };
  if (facts.pull.base !== 'main') pr.main = pr.main.replaceAll('main', 'base branch');
  if (facts.pull.repository.toLowerCase() !== REPOSITORY.toLowerCase()) {
    pr.sweep = 'Caveat repository policy does not apply';
    pr.ledger = 'Caveat project ledger not queried';
  }
  return { ready: pr.verdict.startsWith('ready'), reasons: pr, explanation: kit.explain.formatExplanation(kit.explain.explain(snapshot, sent), 'done.cav'), sent };
}

function githubApi() {
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  const headers = { accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return async url => {
    const response = await fetch(`${base}${url}`, { headers, signal: AbortSignal.timeout(30_000) });
    assert.ok(response.ok, `GitHub request failed (${response.status}) for ${url}.`);
    return response.json();
  };
}

export function report(facts, verdict) {
  const { pull, ledger, carried } = facts;
  const ignored = facts.runs.filter(run => !run.evidence).map(run => `${run.name} (${run.outcome})`);
  const failing = facts.runs.filter(run => run.evidence && run.evidence !== 'passed').map(run => `${run.name} (${run.outcome})`);
  const behind = pull.behind_by ? ` (${pull.behind_by} commit${pull.behind_by === 1 ? '' : 's'} behind ${pull.base})` : '';
  const carriedNote = carried?.names.length
    ? `; ${carried.names.length} of them carried round 1's result over to this head without running (${CARRY_JOB}${carried.from ? `: ${carried.from}` : ''})` : '';
  const sweepNote = carried?.names.includes(SWEEP_CHECK) && verdict.reasons.sweep === 'needed, and green' ? ', carried over from round 1, whose tree differs only by the ledger lines this head adds' : '';
  return [
    `#${pull.number} at ${pull.head.slice(0, 7)}: ${verdict.reasons.verdict}${pull.merged_at ? ` (already merged, ${pull.merged_at})` : ''}`,
    `  ${pull.base}: ${verdict.reasons.main}${behind}`,
    `  checks: ${verdict.reasons.checks}${failing.length ? `: ${failing.join(', ')}` : ''}${carriedNote}`,
    ...(ignored.length ? [`  excluded: ${ignored.join(', ')}`] : []),
    `  sweep: ${verdict.reasons.sweep}${sweepNote}`,
    `  ledger: ${verdict.reasons.ledger}${ledger.owed.length ? ` (${ledger.owed.map(n => `#${n}`).join(', ')}, merged since #${ledger.carrier ?? '?'} changed it)` : ''}`
      + (facts.changesLedger ? '; this PR changes the ledger, so check it carries them' : ''),
  ].join('\n');
}

// Compare only after making a fresh decision. A previous report cannot
// satisfy a check on the new head or override what GitHub returned.
export function verification(facts, verdict, previous) {
  const { pull, required, runs, carried, ledger, events } = facts;
  const record = { schema: 'caveat-pr-verification/1', pull, ready: verdict.ready,
    reasons: verdict.reasons, required, runs, owed: ledger.owed, carried, events };
  if (previous) {
    assert.ok(previous.schema === record.schema && previous.pull?.repository === pull.repository
      && previous.pull?.number === pull.number && Array.isArray(previous.runs),
    'Previous report must be for this repository and pull request.');
    const passed = rows => rows.filter(row => row.evidence === 'passed');
    const ids = new Set(passed(runs).map(row => row.id));
    const moved = previous.pull.head !== pull.head;
    record.change = {
      previousHead: previous.pull.head, headChanged: moved, baseChanged: previous.pull.base_sha !== pull.base_sha,
      previousReady: previous.ready,
      superseded: passed(previous.runs).filter(row => moved || row.id == null || !ids.has(row.id))
        .map(({ name, id }) => ({ name, id })),
    };
  }
  return record;
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    json: { type: 'boolean' }, explain: { type: 'boolean' }, strict: { type: 'boolean' },
    repo: { type: 'string', default: REPOSITORY }, previous: { type: 'string' },
    require: { type: 'string', multiple: true, default: [] },
  } });
  const number = Number(positionals[0]);
  assert.ok(positionals.length === 1 && /^[1-9][0-9]*$/.test(positionals[0]) && Number.isSafeInteger(number),
    'Usage: node scripts/done-check/done.mjs PR [--repo owner/name] [--require NAME] [--previous FILE] [--json] [--explain] [--strict]');
  assert.match(values.repo, /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
  assert.ok(values.require.every(name => name.trim()), 'A required check needs a name.');
  const previous = values.previous ? JSON.parse(await readFile(values.previous, 'utf8')) : undefined;
  const facts = await gatherFacts({ api: githubApi(), repository: values.repo, number, requireChecks: values.require });
  const verdict = await decide({ facts, kit: await loadKit() });
  const record = verification(facts, verdict, previous);
  if (values.json) {
    if (values.explain) record.explanation = verdict.explanation;
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log(report(facts, verdict));
    if (record.change) console.log(`  previous: ${record.change.previousHead}, superseded checks: ${record.change.superseded.map(row => row.name).join(', ') || 'none'}`);
    if (values.explain) console.log(`\n${verdict.explanation}`);
  }
  if (values.strict && !verdict.ready) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
