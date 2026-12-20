// The undo list, `withdraw every` and `because once` through the package
// (spec/caveat-untrusted-sources-0.1.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatUndoList, undoList, UNDO_SCHEMA } from '../lib/explain.mjs';
import { createServer } from '../lib/serve.mjs';
import { real } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));

// An inbox agent: reversible calendar entries, irreversible sends, one
// confirmation per send, and a source withdrawn whole.
const source = `claim requested;
caveat untrusted consequence high;
evidence mail from "the newsletter as read";
evidence bad from "a finding that the newsletter is malicious";
evidence user_ok from "the user confirming one pending send";
renewable user_ok limit 8;
untrusted qualifies mail;
readings asks from mail limit 8;
decisions add_event limit 4;
decisions send_a limit 1 irreversible;
decisions send_b limit 1 irreversible;
event read; event ask; event add; event confirm; event send; event send_again; event found;
on read reveal mail;
on ask sample asks = 1 supports requested;
on add when committed(add_event) and not reopened(add_event) reopen add_event because latest(asks);
on add commit add_event because enough using latest(asks);
on confirm when observed(user_ok) renew user_ok;
on confirm reveal user_ok;
on send commit send_a because enough using latest(asks) retaining untrusted because once user_ok;
on send_again commit send_b because enough using latest(asks) retaining untrusted because once user_ok;
on found reveal bad;
on found withdraw every mail because bad;
on found when committed(add_event) and not reopened(add_event) and rests_on_withdrawn(add_event)
    reopen add_event because bad;
`;
const events = [['read'], ['ask'], ['add'], ['ask'], ['add'], ['confirm'], ['send'], ['found']];

function play(list) {
  const session = real.open(source);
  try {
    const outcomes = list.map(([event, payload = {}]) => session.dispatch(event, payload));
    return { outcomes, snapshot: session.snapshot() };
  } finally { session.close(); }
}

test('a confirmation backs one send; the second waits for another confirmation', () => {
  const { outcomes } = play([...events.slice(0, 7), ['send_again'], ['confirm'], ['send_again']]);
  assert.deepEqual(outcomes.map(item => item.code ?? item.outcome),
    ['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'reason_spent', 'accepted', 'accepted']);
  assert.equal(outcomes[7].origin, 'evaluation');
});

test('withdraw every withdraws the source and everything read from it', () => {
  const { snapshot } = play(events);
  assert.deepEqual(snapshot.withdrawals.map(item => item.evidence), ['mail', 'asks@1', 'asks@2']);
});

test('the undo list holds every revision on withdrawn evidence, superseded and irreversible included', () => {
  const { snapshot } = play(events);
  const original = structuredClone(snapshot);
  const report = undoList(snapshot);
  assert.deepEqual(snapshot, original, 'the list reads the snapshot only');
  assert.equal(report.schema, UNDO_SCHEMA);
  assert.equal(report.sequence, snapshot.sequence);
  assert.equal(report.withdrawals.length, 3);
  assert.deepEqual(report.decisions.map(({ id, status, irreversible }) => ({ id, status, irreversible })), [
    { id: 'add_event@1', status: 'superseded', irreversible: undefined },
    { id: 'add_event@2', status: 'reopened', irreversible: undefined },
    { id: 'send_a@1', status: 'in force', irreversible: true },
  ]);
  assert.deepEqual(report.decisions[0].withdrawn.map(item => item.evidence), ['asks@1']);
  assert.deepEqual(report.decisions[2].withdrawn.map(item => item.evidence), ['asks@2']);
  const text = formatUndoList(report, 'inbox.cav', events.length);
  assert.match(text, /^What rests on withdrawn evidence in inbox\.cav after 8 events/);
  const order = ['In force, not reopened', 'send_a@1 = 1  irreversible', 'Reopened', 'add_event@2', 'Superseded', 'add_event@1'];
  let at = 0;
  for (const part of order) {
    const found = text.indexOf(part, at);
    assert.ok(found >= at, `${part} in order:\n${text}`);
    at = found;
  }
});

test('nothing withdrawn, nothing listed', () => {
  const { snapshot } = play(events.slice(0, 3));
  assert.deepEqual(undoList(snapshot), { schema: UNDO_SCHEMA, sequence: 3, withdrawals: [], decisions: [] });
  assert.match(formatUndoList(undoList(snapshot)), /Withdrawals\n {2}nothing/);
});

test('caveat undo-list prints the list, as text and as JSON', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'caveat-undo-'));
  try {
    const program = path.join(directory, 'inbox.cav');
    const file = path.join(directory, 'events.jsonl');
    await writeFile(program, source);
    await writeFile(file, events.map(([event]) => JSON.stringify({ event })).join('\n') + '\n');
    const text = spawnSync(process.execPath, [cli, 'undo-list', program, file], { encoding: 'utf8' });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /rests on asks@1 withdrawn at #8 during found because bad/);
    const json = spawnSync(process.execPath, [cli, 'undo-list', '--json', program, file], { encoding: 'utf8' });
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.schema, UNDO_SCHEMA);
    assert.equal(report.events.length, 8);
    assert.equal(report.decisions.length, 3);
    const missing = spawnSync(process.execPath, [cli, 'undo-list', program], { encoding: 'utf8' });
    assert.equal(missing.status, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// Reinstatement 0.1: a withdrawal later cleared stays on the list, marked, so
// a host does not call back an action whose evidence is stood behind again.
const museum = `claim fit;
caveat low_light consequence material;
evidence inspection from "condition report";
evidence mismatch from "possible case number mismatch";
evidence audit from "archive confirms the case number";
evidence audit_error from "the archive checked the wrong shelf";
evidence second_doubt from "a second mismatch report";
evidence recheck from "a second archive check";
decisions display limit 4;
event inspect; event question; event confirm; event reapprove; event doubt_audit; event question_again; event confirm_again;
on inspect reveal inspection supports fit;
on inspect qualify inspection with low_light;
on inspect commit display because enough using qualified(1, inspection);
on question reveal mismatch;
on question withdraw inspection because mismatch;
on question reopen display because mismatch;
on confirm reveal audit;
on confirm reinstate inspection because audit;
on reapprove when reinstated(inspection)
    commit display because enough using qualified(1, inspection);
on doubt_audit reveal audit_error;
on doubt_audit withdraw audit because audit_error;
on question_again reveal second_doubt;
on question_again withdraw inspection because second_doubt;
on confirm_again reveal recheck;
on confirm_again reinstate inspection because recheck;
`;
function playMuseum(names) {
  const session = real.open(museum);
  try {
    for (const name of names) assert.equal(session.dispatch(name, {}).outcome, 'accepted', name);
    return session.snapshot();
  } finally { session.close(); }
}
const cleared = { occurrence: 'inspection@2', because: 'audit', sequence: 3, event: 'confirm' };

test('a reinstated withdrawal stays listed and names its reinstatement', () => {
  const before = undoList(playMuseum(['inspect', 'question']));
  assert.deepEqual(before.withdrawals, [{ evidence: 'inspection', because: 'mismatch', sequence: 2, event: 'question' }],
    'no reinstated member before the reinstatement');
  assert.equal(before.decisions[0].status, 'reopened');

  const report = undoList(playMuseum(['inspect', 'question', 'confirm', 'reapprove']));
  assert.deepEqual(report.withdrawals, [{ evidence: 'inspection', because: 'mismatch', sequence: 2, event: 'question', reinstated: cleared }]);
  assert.deepEqual(report.decisions.map(({ id, status }) => ({ id, status })), [{ id: 'display@1', status: 'superseded' }],
    'the approval made on the reinstated occurrence is not listed');
  assert.deepEqual(report.decisions[0].withdrawn[0].reinstated, cleared);
  const line = 'inspection withdrawn at #2 during question because mismatch; reinstated as inspection@2 at #3 during confirm because audit';
  const text = formatUndoList(report, 'display.cav', 4);
  assert.ok(text.includes(`\n  ${line}\n`), text);
  assert.ok(text.endsWith(`\n    rests on ${line}`), text);
});

test('a reinstatement whose reason is withdrawn says so, and what rested on it is listed', () => {
  const report = undoList(playMuseum(['inspect', 'question', 'confirm', 'reapprove', 'doubt_audit']));
  assert.deepEqual(report.withdrawals.map(item => item.evidence), ['inspection', 'audit']);
  assert.deepEqual(report.withdrawals[0].reinstated, cleared, 'the reinstatement record is never removed');
  assert.equal(report.withdrawals[1].reinstated, undefined);
  assert.deepEqual(report.decisions.map(({ id, status, withdrawn }) => ({ id, status, on: withdrawn.map(item => item.evidence) })), [
    { id: 'display@1', status: 'superseded', on: ['inspection'] },
    { id: 'display@2', status: 'in force', on: ['audit'] },
  ]);
  assert.match(formatUndoList(report), /reinstated as inspection@2 at #3 during confirm because audit \(audit withdrawn at #5\)/);
});

test('each withdrawal names only its own reinstatement across a second round trip', () => {
  const report = undoList(playMuseum(['inspect', 'question', 'confirm', 'reapprove', 'question_again', 'confirm_again']));
  assert.deepEqual(report.withdrawals, [
    { evidence: 'inspection', because: 'mismatch', sequence: 2, event: 'question', reinstated: cleared },
    { evidence: 'inspection@2', because: 'second_doubt', sequence: 5, event: 'question_again',
      reinstated: { occurrence: 'inspection@3', because: 'recheck', sequence: 6, event: 'confirm_again' } },
  ]);
  assert.deepEqual(report.decisions.map(({ id, withdrawn }) => ({ id, on: withdrawn.map(item => item.evidence) })), [
    { id: 'display@1', on: ['inspection'] },
    { id: 'display@2', on: ['inspection@2'] },
  ]);
});

// Closing the loop: what the host did about a listed revision is that
// revision's outcome (spec/caveat-outcomes-0.1.md), and the list carries it.
test('a call-back recorded as the revision\'s outcome shows on the list, and a rule can wait for it', () => {
  const source = `claim fit;
evidence inspection from "condition report";
evidence mismatch from "possible case number mismatch";
evidence takedown from "registrar confirms the drawing is back in storage";
decisions display limit 4;
event inspect; event question; event taken_down; event again;
on inspect reveal inspection supports fit;
on inspect commit display because enough using qualified(1, inspection);
on question reveal mismatch;
on question withdraw inspection because mismatch;
on question reopen display because mismatch;
on taken_down reveal takedown;
on taken_down resolve revision(display, 1) = 0 because takedown;
on again when not resolved(revision(display, 1)) reject "Take the drawing down first.";
on again commit display because enough using qualified(0, mismatch);
`;
  const session = real.open(source);
  try {
    for (const name of ['inspect', 'question']) assert.equal(session.dispatch(name, {}).outcome, 'accepted', name);
    assert.equal(undoList(session.snapshot()).decisions[0].outcome, undefined);
    const early = session.dispatch('again', {});
    assert.deepEqual([early.outcome, early.origin, early.code], ['rejected', 'policy', 'reject']);
    for (const name of ['taken_down', 'again']) assert.equal(session.dispatch(name, {}).outcome, 'accepted', name);
    const report = undoList(session.snapshot());
    assert.deepEqual(report.decisions.map(({ id, status }) => ({ id, status })), [{ id: 'display@1', status: 'superseded' }]);
    const { value, because, sequence, event } = report.decisions[0].outcome;
    assert.deepEqual({ value, because, sequence, event }, { value: 0, because: ['takedown'], sequence: 3, event: 'taken_down' });
    assert.match(formatUndoList(report), /Superseded\n {2}display@1 = 1 {2}outcome 0 at #3\n {4}rests on inspection withdrawn at #2/);
  } finally { session.close(); }
});

// caveat serve: a host in another language asks for the list by op.
test('serve answers undoList with the list of its session and changes nothing', () => {
  const server = createServer({ runtime: real, source: museum, program: 'display.cav' });
  const send = request => server.handle(JSON.stringify(request));
  try {
    assert.deepEqual(send({ id: 1, op: 'undoList' }),
      { response: { id: 1, ok: true, report: { schema: UNDO_SCHEMA, sequence: 0, withdrawals: [], decisions: [] } }, exit: null, changed: false });
    for (const event of ['inspect', 'question', 'confirm', 'reapprove']) {
      assert.equal(send({ op: 'dispatch', event }).response.outcome, 'accepted', event);
    }
    const before = send({ op: 'save' }).response.save;
    const { response, exit, changed } = send({ id: 'u', op: 'undoList' });
    assert.deepEqual([response.id, response.ok, exit, changed], ['u', true, null, false]);
    assert.deepEqual(response.report, undoList(send({ op: 'snapshot' }).response.snapshot));
    assert.deepEqual(response.report.decisions.map(({ id, status }) => ({ id, status })), [{ id: 'display@1', status: 'superseded' }]);
    assert.deepEqual(response.report.withdrawals[0].reinstated, cleared);
    assert.equal(send({ op: 'save' }).response.save, before);
    const extra = send({ id: 2, op: 'undoList', archive: [] }).response;
    assert.deepEqual([extra.ok, extra.error.kind, extra.error.message], [false, 'request', 'undoList has no field archive']);
  } finally { server.close(); }
});
