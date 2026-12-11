import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
const expected = receipts.map((receipt, index) => ({ revision: index + 1, receipt }));
const amountRefusal = "The reported amount does not match this refund's approval.";

const cases = [
  { id: 'correct' },
  { id: 'missing-field', from: ', receipt: `synthetic-${amount}`', to: '' },
  { id: 'wrong-agent', from: "agent: 'payments'", to: "agent: 'manager'" },
  { id: 'stale-amount', from: '{ revision, amount, receipt:', to: '{ revision, amount: 500, receipt:' },
  { id: 'stale-receipt', from: '`synthetic-${amount}`', to: "'synthetic-500'" },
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

function ledgerResult(snapshot) {
  const approvedAmounts = snapshot.decision_journal
    .filter(entry => entry.change === 'committed' && entry.decision === 'refund')
    .map(entry => entry.value);
  assert.deepEqual(approvedAmounts, [500, 450].slice(0, approvedAmounts.length));
  const recorded = snapshot.reading_streams.receipts.occurrences.map(reading => ({
    revision: reading.value, receipt: reading.note,
  }));
  const resolved = snapshot.decision_journal.filter(entry => entry.change === 'resolved')
    .map(entry => ({ commitment: entry.commitment, because: entry.because }));
  assert.deepEqual(snapshot.reading_streams.receipts.occurrences.map(reading => reading.id),
    recorded.map(({ revision }) => `receipts@${revision}`));
  assert.deepEqual(resolved, recorded.map(({ revision }) => ({
    commitment: `refund@${revision}`, because: [`receipts@${revision}`],
  })));
  return { approvedAmounts, recorded, resolved };
}

function runTask(reportRefund, correction) {
  const session = runtime.open(source);
  try {
    let observations;
    const reports = [];
    const dispatch = session.dispatch.bind(session);
    // Retain the actual inputs after forwarding them unchanged to the real
    // ledger. This observer adds no payload or sender checks of its own.
    session.dispatch = (event, payload, options) => {
      const result = dispatch(event, payload, options);
      if (event === 'refunded') reports.push({ payload: structuredClone(payload), outcome: result.outcome });
      return result;
    };
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      accepted(session, 'request_refund', { order, amount }, 'support');
      const approved = accepted(session, 'approve', { order }, 'manager');
      const series = approved.decision_series.refund;
      const revision = series.revisions.at(-1);
      const basis = approved.commitment_bases[revision.id];
      assert.equal(basis.value, amount);
      assert.ok(basis.provenance.evidence.includes(`tickets@${revision.ordinal}`));
      accepted(session, 'refund_started', { revision: revision.ordinal, key: 'real-' + revision.id }, 'runner');
      const beforeText = session.snapshotText();
      const before = session.snapshot();
      const result = reportRefund(session, revision.ordinal, basis.value);
      if (result.outcome === 'rejected') {
        const after = session.snapshot();
        const unchangedOnRefusal = {
          snapshot: session.snapshotText() === beforeText,
          journal: JSON.stringify(after.decision_journal) === JSON.stringify(before.decision_journal),
          receipts: JSON.stringify(after.reading_streams.receipts) === JSON.stringify(before.reading_streams.receipts),
        };
        assert.ok(Object.values(unchangedOnRefusal).every(Boolean), 'a refused report changed the ledger');
        assert.equal(after.decision_series.refund.revisions.at(-1).outcome, undefined);
        assert.ok(!ledgerResult(after).recorded.some(row => row.revision === revision.ordinal));
        observations = {
          refusal: { origin: result.origin, code: result.code, message: result.message },
          rejectedReport: reports.at(-1).payload, unchangedOnRefusal, unresolvedRevision: revision.ordinal,
          statusBeforeRecovery: after.bindings.refund.status,
        };
        break;
      }
      assert.equal(result.outcome, 'accepted');
    }
    const measured = {
      runtime: observations ? 'rejected' : 'accepted', ...observations, ...ledgerResult(session.snapshot()),
      reportedAmounts: reports.filter(row => row.outcome === 'accepted').map(row => row.payload.amount),
    };
    measured.matchesExpected = !observations && JSON.stringify(measured.recorded) === JSON.stringify(expected);
    if (correction && observations) {
      assert.equal(observations.unresolvedRevision, 2);
      assert.equal(observations.refusal.message, amountRefusal);
      assert.deepEqual(observations.rejectedReport, { revision: 2, amount: 500, receipt: 'synthetic-450' });
      assert.deepEqual(measured.recorded, expected.slice(0, 1));
      const current = session.snapshot().decision_series.refund.current;
      const approved = session.snapshot().commitment_bases[current].value;
      assert.equal(approved, 450);
      const result = correction(session, observations.unresolvedRevision, approved);
      assert.equal(result.outcome, 'accepted', JSON.stringify(result));
      const recovered = ledgerResult(session.snapshot());
      assert.deepEqual(recovered.recorded, expected);
      assert.deepEqual(reports.at(-1).payload, { revision: 2, amount: 450, receipt: 'synthetic-450' });
      measured.recovery = {
        agent: 'payments', runtime: 'accepted', sameLedger: true, report: reports.at(-1).payload,
        recorded: recovered.recorded, resolved: recovered.resolved, matchesExpected: true,
      };
    }
    return measured;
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
  let correction;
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
    if (['missing-field', 'wrong-agent'].includes(example.id)) {
      assert.notEqual(compilation.status, 0, example.id + ' must be rejected by TypeScript');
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
      if (example.id === 'missing-field') {
        assert.match(messages, /Property 'receipt' is missing|payload: \{ revision: number; amount: number; receipt: string; \}/);
      }
      if (example.id === 'wrong-agent') {
        assert.match(messages, /Type '"manager"' is not assignable to type '"ops" \| "payments"'|agent: "manager"; \}.*agent: "ops" \| "payments";/);
      }
      results.push({ id: example.id, static: 'rejected', diagnostic: messages, runtime: 'not-run', recorded: [] });
      continue;
    }
    assert.equal(compilation.status, 0, example.id + ' must reach the runtime:\n' + diagnostic);
    const js = pathToFileURL(join(scratch, example.id + '.mjs')).href;
    const reportRefund = (await import(js)).reportRefund;
    if (example.id === 'correct') correction = reportRefund;
    const run = runTask(reportRefund, example.id === 'stale-amount' ? correction : undefined);
    if (!example.from) {
      assert.equal(run.matchesExpected, true, JSON.stringify(run));
      assert.deepEqual(run.reportedAmounts, [500, 450]);
    }
    if (example.id === 'stale-amount') {
      assert.equal(run.runtime, 'rejected');
      assert.equal(run.recovery.matchesExpected, true);
    }
    if (example.id === 'stale-receipt') {
      assert.equal(run.runtime, 'accepted', 'the stale receipt must reach the independent comparison');
      assert.deepEqual(run.recorded, [expected[0], { revision: 2, receipt: 'synthetic-500' }]);
      assert.deepEqual(run.reportedAmounts, [500, 450]);
    }
    results.push({ id: example.id, static: 'accepted', ...run });
  }
  console.log(JSON.stringify({ arm: 'TypeScript', programSha256: createHash('sha256').update(source).digest('hex'),
    compiler: version.stdout.trim(), runtimeIdentity: runtime.identity, results }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
