// Replays the S01 reinstatement-stance comparison and prints (or with --check,
// verifies) the frozen grounds and undo-list state at each milestone.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { explain, undoList } from '../../kit/lib/explain.mjs';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeDir = fileURLToPath(new URL('../../dist/pkg-reactive/', import.meta.url));
const checkOnly = process.argv.includes('--check');

const source = await readFile(path.join(here, 'reinstatement_comparison.cav'), 'utf8');
const runtime = await loadRuntimeFromDirectory(runtimeDir);
const session = runtime.open(source);

const milestones = [];
const sent = [];
for (const event of ['read', 'worry', 'decide', 'finding', 'audit', 'approve', 'retract_audit']) {
  const { snapshot, ...outcome } = session.dispatch(event, {});
  assert.equal(outcome.outcome, 'accepted', `${event} refused: ${JSON.stringify(outcome)}`);
  sent.push({ event, payload: {}, outcome, sequence: snapshot.sequence, effects: snapshot.effects });
  if (['decide', 'finding', 'audit', 'approve', 'retract_audit'].includes(event)) {
    const report = explain(snapshot, sent);
    const undo = undoList(snapshot);
    const series = Object.fromEntries(report.decisions.map(d => [
      d.name,
      d.revisions.map(r => ({
        id: r.id,
        status: r.status,
        grounds: r.grounds.evidence,
        caveats: r.grounds.caveats,
        withdrawn: r.withdrawn.map(w => `${w.evidence} (${w.because})`),
      })),
    ]));
    milestones.push({
      after: event,
      sequence: snapshot.sequence,
      series,
      undo_revisions: undo.decisions.map(d => d.id),
    });
  }
}
session.close();

const byEvent = Object.fromEntries(milestones.map(m => [m.after, m]));
assert.equal(byEvent.audit.series.auto_signal.at(-1).id, 'auto_signal@2');
assert.equal(byEvent.audit.series.auto_signal.at(-1).status, 'in force');
assert.deepEqual([...byEvent.audit.series.auto_signal.at(-1).grounds].sort(), ['corvane_audit', 'p14@2']);
assert.deepEqual(byEvent.audit.series.auto_signal.at(-1).caveats, ['concern']);
assert.equal(byEvent.audit.series.gated_signal.length, 1);
assert.equal(byEvent.audit.series.gated_signal[0].status, 'reopened');
assert.deepEqual(byEvent.audit.undo_revisions, ['auto_signal@1', 'gated_signal@1']);

assert.equal(byEvent.approve.series.gated_signal.at(-1).id, 'gated_signal@2');
assert.equal(byEvent.approve.series.gated_signal.at(-1).status, 'in force');
assert.deepEqual(byEvent.retract_audit.undo_revisions, ['auto_signal@1', 'auto_signal@2', 'gated_signal@1', 'gated_signal@2']);
assert.deepEqual(byEvent.retract_audit.series.auto_signal.at(-1).withdrawn, ['corvane_audit (audit_retraction)']);
assert.deepEqual(byEvent.retract_audit.series.gated_signal.at(-1).withdrawn, ['corvane_audit (audit_retraction)']);

if (checkOnly) {
  console.log('Reinstatement prototype check passed (5 milestones, both @2 revisions caught by audit retraction).');
} else {
  console.log(JSON.stringify(milestones, null, 2));
}
