import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultRuntimeDirectory, loadRuntimeFromDirectory } from '../../../../kit/lib/node.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const program = join(root, 'examples/tasks/refund-agent/refund.cav');
const runtimeDir = process.env.CAVEAT_TEST_RUNTIME || defaultRuntimeDirectory();
const source = await readFile(program, 'utf8');
const author = await readFile(join(here, 'refund.mts'), 'utf8');
const runtime = await loadRuntimeFromDirectory(runtimeDir);
const receipts = ['synthetic-500', 'synthetic-450'];

const cases = [
  { id: 'correct' },
  { id: 'missing-field', from: ', receipt: `synthetic-${amount}`', to: '' },
  { id: 'wrong-agent', from: "agent: 'payments'", to: "agent: 'manager'" },
  { id: 'stale-value', from: '`synthetic-${amount}`', to: "'synthetic-500'" },
];

function tsc(...args) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['exec', '--yes', '--package=typescript@5.9.3', '--', 'tsc', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  assert.notEqual(result.status, null, result.signal);
  return result;
}

function accepted(session, event, payload, agent) {
  const result = session.dispatch(event, payload, { agent });
  assert.equal(result.outcome, 'accepted', JSON.stringify(result));
  return result.snapshot;
}

function runTask(reportRefund) {
  const session = runtime.open(source);
  try {
    let refusal;
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      accepted(session, 'request_refund', { order, amount }, 'support');
      const approved = accepted(session, 'approve', { order }, 'manager');
      const series = approved.decision_series.refund;
      const revision = series.revisions.at(-1);
      const basis = approved.commitment_bases[revision.id];
      assert.equal(basis.value, amount);
      assert.ok(basis.provenance.evidence.includes(`tickets@${revision.ordinal}`));
      accepted(session, 'refund_started', { revision: revision.ordinal, key: 'real-' + revision.id }, 'runner');
      const before = session.snapshotText();
      const result = reportRefund(session, revision.ordinal, basis.value);
      if (result.outcome === 'rejected') {
        assert.equal(session.snapshotText(), before, 'a refused report changed the session');
        refusal = { origin: result.origin, code: result.code, message: result.message };
        break;
      }
      assert.equal(result.outcome, 'accepted');
    }
    const snapshot = session.snapshot();
    const approvedAmounts = snapshot.decision_journal
      .filter(entry => entry.change === 'committed' && entry.decision === 'refund')
      .map(entry => entry.value);
    const recorded = snapshot.reading_streams.receipts.occurrences.map(reading => ({
      revision: reading.value, receipt: reading.note,
    }));
    const resolved = snapshot.decision_journal.filter(entry => entry.change === 'resolved')
      .map(entry => ({ commitment: entry.commitment, because: entry.because }));
    assert.deepEqual(resolved, recorded.map(({ revision }) => ({
      commitment: `refund@${revision}`, because: [`receipts@${revision}`],
    })));
    const matchesExpected = !refusal && recorded.length === receipts.length &&
      recorded.every((row, index) => row.revision === index + 1 && row.receipt === receipts[index]);
    return { runtime: refusal ? 'rejected' : 'accepted', ...(refusal && { refusal }),
      approvedAmounts, recorded, resolved, matchesExpected };
  } finally {
    session.close();
  }
}

const version = tsc('--version');
assert.equal(version.status, 0, version.stderr);
assert.equal(version.stdout.trim(), 'Version 5.9.3', 'compiler must match the repository CI pin');
const scratch = await mkdtemp(join(tmpdir(), 'caveat-refund-ts-'));
try {
  const from = relative(scratch, join(root, 'kit/lib/types.mjs')).split(sep).join('/');
  const types = spawnSync(process.execPath, [join(root, 'kit/bin/caveat.mjs'), 'types',
    '--from', from.startsWith('.') ? from : './' + from, '--runtime', runtimeDir, program], { encoding: 'utf8' });
  if (types.error) throw types.error;
  assert.equal(types.status, 0, types.stderr);
  await writeFile(join(scratch, 'refund-program.d.mts'), types.stdout);
  const results = [];
  for (const example of cases) {
    let content = author;
    if (example.from) {
      assert.equal(author.split(example.from).length, 2, 'seed must edit exactly one source fragment');
      content = author.replace(example.from, example.to);
    }
    const entry = join(scratch, example.id + '.mts');
    await writeFile(entry, content);
    const compilation = tsc('--strict', '--noEmitOnError', '--module', 'nodenext', '--target', 'es2022',
      '--lib', 'ES2022,ESNext.Disposable,DOM', '--pretty', 'false', entry);
    const diagnostic = compilation.stdout + compilation.stderr;
    if (compilation.status !== 0) {
      assert.ok(example.from, 'the unmodified TypeScript example must compile:\n' + diagnostic);
      const editedLine = author.slice(0, author.indexOf(example.from)).split('\n').length;
      const errors = diagnostic.split(/\r?\n/).filter(line => /\berror TS\d+:/.test(line));
      assert.ok(errors.length, 'compiler process failed without a TypeScript diagnostic:\n' + diagnostic);
      // A compiler/configuration error outside the edited source is a broken
      // trial. Count only a source diagnostic on the line changed by the seed.
      for (const error of errors) {
        const at = /^(.*?)\((\d+),\d+\): error TS\d+:/.exec(error);
        assert.ok(at && resolve(root, at[1]) === entry && Number(at[2]) === editedLine, diagnostic);
      }
      const messages = compilation.stdout.trim().split(/\r?\n/).map(line =>
        line.trim().replace(/^.*?\(\d+,\d+\): error /, '')).join(' ');
      results.push({ id: example.id, static: 'rejected', diagnostic: messages, runtime: 'not-run' });
      continue;
    }
    const js = pathToFileURL(join(scratch, example.id + '.mjs')).href;
    const run = runTask((await import(js)).reportRefund);
    if (!example.from) assert.equal(run.matchesExpected, true, JSON.stringify(run));
    results.push({ id: example.id, static: 'accepted', ...run });
  }
  console.log(JSON.stringify({ arm: 'TypeScript', compiler: version.stdout.trim(), runtimeIdentity: runtime.identity, results }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
