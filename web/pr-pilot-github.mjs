// Public GitHub reads only. Build every URL here, including pagination. Never
// forward credentials, the page URL, or follow URLs supplied in API responses.
export function parseRepository(input) {
  const match = typeof input === 'string' && input.trim().match(
    /^(?:https:\/\/github\.com\/)?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]+)\/?$/i
  );
  const name = match && match[2].replace(/\.git$/i, '');
  if (!name || name.length > 100 || /^\.\.?$|\.git$/i.test(name)) {
    throw new Error('Enter owner/repo or a public https://github.com/owner/repo URL.');
  }
  return match[1] + '/' + name;
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const timestamp = value => nonblank(value) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));

function pullRow(pull, expected) {
  if (expected && pull?.number !== expected) throw new Error('GitHub returned the wrong pull request.');
  if (pull?.merged_at === null) throw new Error('PR #' + pull.number + ' has not been merged.');
  if (!positive(pull?.number) || !timestamp(pull.merged_at) || !nonblank(pull.title) ||
      !nonblank(pull.base?.ref) || !nonblank(pull.head?.sha) || !/^[a-f0-9]{40}$/i.test(pull.head.sha)) {
    throw new Error('GitHub returned incomplete pull request details.');
  }
  return {
    pr: pull.number, title: pull.title, merged_at: pull.merged_at,
    head: pull.head.sha, base: pull.base.ref, checks: [], error: null,
  };
}

async function sample(get, numbers, limit) {
  if (numbers !== undefined) {
    if (!Array.isArray(numbers) || numbers.length < 1 || numbers.length > 10 ||
        new Set(numbers).size !== numbers.length || [...numbers].some(n => !positive(n) || n > 999999999)) {
      throw new Error('Enter 1–10 unique PR numbers between 1 and 999999999.');
    }
    const rows = [];
    for (const n of [...numbers]) rows.push(pullRow(await get('/pulls/' + n), n));
    return { rows, scanned: rows.length };
  }

  const pulls = await get('/pulls?state=closed&sort=updated&direction=desc&per_page=100');
  if (!Array.isArray(pulls) || pulls.length > 100) throw new Error('Invalid pull request list from GitHub.');
  const rows = pulls.filter(p => p?.merged_at !== null).map(p => pullRow(p));
  if (new Set(rows.map(row => row.pr)).size !== rows.length) throw new Error('Duplicate pull request from GitHub.');
  if (!rows.length) throw new Error('No merged PRs found among the recent closed pull requests.');
  rows.sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at) || b.pr - a.pr);
  return { rows: rows.slice(0, limit), scanned: pulls.length };
}

// Use the latest completed run available by merge, independent of API order.
// A run known to be underway is useful only if there was no completed result.
function consider(latest, run, row) {
  const { id, name, app, status, conclusion, started_at, completed_at } = run;
  const completed = status === 'completed';
  if (run.head_sha !== row.head || !nonblank(name) || !positive(app?.id) || !nonblank(status) ||
      (started_at != null && !timestamp(started_at)) ||
      (completed ? !timestamp(completed_at) || !nonblank(conclusion) : completed_at != null || conclusion != null)) {
    throw new Error('Incomplete or mismatched check data.');
  }
  const merge = Date.parse(row.merged_at);
  // Skipped jobs never executed. GitHub can stamp their nominal start a
  // second after completion. Both timestamps must still precede the cutoff
  // to show a skip, and a skip can never supply a passing result.
  const skipped = completed && conclusion === 'skipped';
  if (completed && !skipped && started_at && Date.parse(started_at) > Date.parse(completed_at)) {
    throw new Error('Inconsistent GitHub check times.');
  }
  const atMerge = completed && Date.parse(completed_at) <= merge &&
    (!skipped || !started_at || Date.parse(started_at) <= merge);
  if (!atMerge && (!started_at || Date.parse(started_at) > merge)) return;

  const key = JSON.stringify([app.id, name]);
  const candidate = {
    key, id, name, appId: app.id, app: app.name || app.slug || 'App #' + app.id,
    conclusion: atMerge ? conclusion : 'pending', completed_at: atMerge ? completed_at : null,
  };
  // Keep only the numeric Actions run ID for building a link on the input
  // repository. Never use the returned URL as a navigation target.
  const action = typeof run.html_url === 'string' &&
    run.html_url.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/job\/(\d+)$/);
  if (action && action[2] === String(id)) candidate.action = action[1];
  const prior = latest.get(key);
  if (prior) {
    const before = prior.completed_at ? Date.parse(prior.completed_at) : -Infinity;
    const after = atMerge ? Date.parse(completed_at) : -Infinity;
    if (after < before) return;
    if (after === before) {
      // An ID breaks display ties only. It cannot settle conflicting evidence.
      const winner = prior.id > id ? prior : candidate;
      if (prior.conclusion !== candidate.conclusion) winner.conclusion = 'ambiguous';
      latest.set(key, winner);
      return;
    }
  }
  latest.set(key, candidate);
}

async function checksFor(get, row) {
  const latest = new Map();
  const seen = new Set();
  let total;
  for (let page = 1; page <= 3; page++) {
    const result = await get('/commits/' + row.head + '/check-runs?filter=all&per_page=100&page=' + page);
    const count = result?.total_count;
    const runs = result?.check_runs;
    if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(runs) ||
        (page > 1 && total !== count) || runs.length !== Math.min(100, count - seen.size)) {
      throw new Error('Incomplete or changing check results.');
    }
    total = count;
    if (total > 300) throw new Error('More than 300 check runs on this head.');
    for (const run of runs) {
      if (!positive(run?.id) || seen.has(run.id)) throw new Error('Missing or repeated check run ID.');
      seen.add(run.id);
      consider(latest, run, row);
    }
    if (seen.size === total) return [...latest.values()];
  }
  throw new Error('Incomplete check results.');
}

export async function collect(repository, {
  fetch: fetcher = globalThis.fetch, signal, progress = () => {}, limit = 10, numbers,
} = {}) {
  const repo = parseRepository(repository);
  if (!positive(limit) || limit > 10) throw new Error('Choose a sample size from 1 to 10.');
  let requests = 0;
  let blocked;
  async function get(path) {
    signal?.throwIfAborted();
    if (blocked) throw blocked;
    const timeout = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requests++;
    let response;
    try {
      response = await fetcher('https://api.github.com/repos/' + repo + path, {
        method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        cache: 'no-store', headers: { Accept: 'application/vnd.github+json' }, signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      if (response.headers?.get('x-ratelimit-remaining') === '0' || [403, 429].includes(response.status)) {
        blocked = new Error('GitHub access or rate limit reached. Try again later.');
      }
      if (response.ok) {
        const data = await response.json();
        requestSignal.throwIfAborted();
        return data;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('GitHub request timed out.');
      if (error.name === 'AbortError') throw error;
      throw new Error(response ? 'Invalid GitHub response.' : 'Could not reach GitHub.');
    }
    if (blocked) throw blocked;
    if (response.status === 404) throw new Error('Not found on public GitHub. Check the repository and PR.');
    throw new Error('GitHub returned HTTP ' + response.status + '.');
  }

  const { rows, scanned } = await sample(get, numbers, limit);
  for (const [index, row] of rows.entries()) {
    try {
      row.checks = await checksFor(get, row);
    } catch (error) {
      signal?.throwIfAborted();
      if (error.name === 'AbortError') throw error;
      row.error = error.message;
    }
    progress(index + 1, rows.length);
    signal?.throwIfAborted();
  }
  return { repo, rows, scanned, requests };
}
