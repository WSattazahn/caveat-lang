// One isolated Caveat decision per PR. Repository text never becomes code.
const policy = `
claim ready;
evidence run from "the selected CI run on the PR head";
evidence finding from "a hypothetical problem with that run";
readings passed from run limit 1;
decisions approval limit 1;
event green number min 1 max 999999999;
event dispute;
on green sample passed = number supports ready;
on green commit approval because enough using latest(passed);
on dispute reveal finding opposes ready;
on dispute withdraw latest(passed) because finding;
on dispute when committed(approval) and not reopened(approval) and rests_on_withdrawn(approval) reopen approval because finding;
`;

// Two public Quality Checks runs. The file counts come from the formatter
// lines in the linked logs. They are context for the viewer, never a rule
// for inferring a failed check. Only the viewer can withdraw the first pass.
const formatter = [
  { pr: 15520, files: 0, run: 42035120986, job: 127459956215 },
  { pr: 15566, files: 1325, run: 42637133985, job: 129228259974 },
].map(({ pr, files, run, job }) => ({
  pr, files, log: 'https://github.com/cline/cline/actions/runs/' + run + '/job/' + job,
  checks: [{ key: 'Quality Checks', conclusion: 'success' }],
}));

export function formatterReplay(runtime, dispute) {
  const scope = dispute ? new Set([formatter[0].pr]) : new Set();
  return replay(runtime, formatter, 'Quality Checks', scope);
}

export function demo(data) {
  const name = 'replay / macos-latest';
  const source = data.sources.find(s => s.role === 'check' && s.name === name);
  const rows = data.rows.filter(row => row.pr >= 557 && row.pr <= 561).sort((a, b) => a.pr - b.pr)
    .map(({ pr, title, merged_at, head, grounds, against }) => {
      const match = ([id]) => id === source.id;
      const check = { key: name, name, app: 'Saved ledger' };
      const checks = [];
      if (grounds.some(match)) checks.push({ ...check, conclusion: 'success' });
      // The export records opposition. The reason for this one opposing run
      // is documented in actions/pr-ledger/README.md.
      if (against.some(match)) checks.push({ ...check, conclusion: pr === 560 ? 'cancelled' : 'opposed' });
      return { pr, title, merged_at, head, checks };
    });
  return { repo: data.repo, rows, demo: true };
}

export function parseNumbers(input) {
  if (!input.trim()) return undefined;
  return input.split(',').map(part => {
    const match = part.trim().match(/^#?([1-9][0-9]{0,8})$/);
    if (!match) throw new Error('Enter merged PR numbers separated by commas, for example 42, 57.');
    return Number(match[1]);
  });
}

export function choices(rows) {
  const options = new Map();
  for (const row of rows) {
    if (row.error) continue;
    for (const check of row.checks) {
      const item = options.get(check.key) ?? { ...check, passes: 0 };
      if (check.conclusion === 'success') item.passes++;
      options.set(check.key, item);
    }
  }
  return [...options.values()].sort((a, b) => b.passes - a.passes ||
    a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

function decide(runtime, number, withdraw) {
  const session = runtime.open(policy);
  try {
    if (session.dispatch('green', { number }).outcome !== 'accepted' ||
        (withdraw && session.dispatch('dispute').outcome !== 'accepted')) {
      throw new Error('Caveat rejected the replay.');
    }
    const { commitment_grounds, decision_journal } = session.snapshot();
    const grounds = commitment_grounds['approval@1'].evidence;
    const last = decision_journal.at(-1);
    if (grounds.length !== 1 || grounds[0] !== 'passed@1' || last.value !== number ||
        !['committed', 'reopened'].includes(last.change)) throw new Error('Unexpected Caveat decision.');
    return { grounds, journal: decision_journal, status: last.change === 'reopened' ? 'review' : 'retained' };
  } finally {
    session.close();
  }
}

export function replay(runtime, rows, key, disputed = new Set()) {
  return rows.map(row => {
    const check = row.error ? undefined : row.checks.find(c => c.key === key);
    if (check?.conclusion === 'success') {
      return { row, check, ...decide(runtime, row.pr, disputed.has(row.pr)) };
    }
    const gap = !check || ['pending', 'ambiguous'].includes(check.conclusion);
    return { row, check, status: gap ? 'gap' : 'other' };
  });
}
