// Render the receipts emitted by the same-bytes job after its guest assertions.
import { appendFile } from 'node:fs/promises';

const env = process.env;
const sha = (value, length) =>
  value?.length === length && /^[a-f0-9]+$/i.test(value) ? value.toLowerCase() : null;

function sourceLink() {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt, SOURCE_JOB_ID: job } = env;
  const number = /^[1-9]\d*$/;
  if (!server || !repo || !number.test(run || '')) return null;
  const runUrl = server + '/' + repo + '/actions/runs/' + run;
  if (number.test(job || '')) return '[Source job](' + runUrl + '/job/' + job + ')';
  if (number.test(attempt || '')) return '[Source workflow attempt](' + runUrl + '/attempts/' + attempt + ')';
  return null;
}

function guest(name, digest, outcome) {
  const hash = sha(digest, 64);
  // The harness emits the digest only after both engines agree for this guest.
  // A later guest or the cross-guest comparison can still fail the whole step.
  const ran = ['success', 'failure', 'cancelled'].includes(outcome);
  if (hash && ran) return { name, hash, execution: 'Ran', agreement: 'Confirmed' };
  const skipped = outcome === 'skipped' && !digest;
  return { name, hash: null, execution: skipped ? 'Skipped' : 'Unconfirmed', agreement: skipped ? 'Skipped' : 'Unconfirmed' };
}

const commit = sha(env.TESTED_SHA, 40);
const wat = guest('WAT', env.WAT_SHA256, env.WAT_OUTCOME);
const rust = guest('Rust', env.RUST_SHA256, env.GUESTS_OUTCOME);
const c = guest('C', env.C_SHA256, env.GUESTS_OUTCOME);
// A Rust task that makes WASI file, clock, random and web calls (rust-wasi/).
const wasi = guest('Rust WASI', env.WASI_SHA256, env.WASI_OUTCOME);
const matrix = env.GUESTS_OUTCOME === 'success' && rust.hash && c.hash && rust.hash !== c.hash;
const verified = Boolean(commit && env.WAT_OUTCOME === 'success' && wat.hash && matrix
  && env.WASI_OUTCOME === 'success' && wasi.hash);
const reason = [];
if (!commit) reason.push('The tested checkout SHA is missing or malformed.');
if (env.WAT_OUTCOME !== 'success') reason.push('The WAT step did not finish successfully.');
if (env.GUESTS_OUTCOME !== 'success') reason.push('The Rust/C comparison step did not finish successfully.');
if (env.WASI_OUTCOME !== 'success') reason.push('The WASI step did not finish successfully.');
const missing = [wat, rust, c, wasi].filter(row => !row.hash);
if (missing.length) reason.push('Valid agreement receipts are missing for ' + missing.map(row => row.name).join(', ') + '.');
if (rust.hash && c.hash && rust.hash === c.hash) reason.push('Rust and C supplied identical component digests.');

const lines = [
  '## Boxed refund component parity',
  '',
  '**Technical result: ' + (verified ? 'Verified' : 'Unconfirmed') + '**',
  '',
  'Tested checkout: ' + (commit ? '`' + commit + '`' : 'Unconfirmed'),
  '',
  sourceLink() || 'Source job: unavailable',
  '',
  '| Guest | Wasmtime | Jco | Same-component agreement | Component SHA-256 |',
  '| --- | --- | --- | --- | --- |',
];
for (const row of [wat, rust, c, wasi]) {
  const digest = row.hash ? '`' + row.hash + '`' : '—';
  lines.push('| ' + [row.name, row.execution, row.execution, row.agreement, digest].join(' | ') + ' |');
}
const matrixStatus = matrix ? 'Confirmed' : env.GUESTS_OUTCOME === 'skipped' ? 'Skipped' : 'Unconfirmed';
lines.push('', 'Rust/C cross-guest comparison (records, view and explanations): **' + matrixStatus + '**.');
if (reason.length) lines.push('', ...reason.map(message => '- ' + message));
const markdown = lines.join('\n') + '\n';
process.stdout.write(markdown);
if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, markdown);
if (!verified) {
  console.error('::error title=Boxed refund parity unconfirmed::' + reason.join(' '));
  process.exitCode = 1;
}
