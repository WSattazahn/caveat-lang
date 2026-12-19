import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeFromDirectory } from '../kit/lib/node.mjs';
import { cases, renderCase, validateCase, SCHEMA, STATES, GENERATOR_SEED } from './lean-conformance-cases.mjs';
import { assertFreshRuntime } from './runtime-build-fingerprint.mjs';
import { leanRunnerDecoderCases } from './lean-runner-decoder-cases.mjs';
import { lateCases, renderLateCase, validateLateCase, LATE_SCHEMA, LATE_STATES, LATE_CAVEATS, COMMITMENTS } from './lean-late-qualification-cases.mjs';
import { reopenCases, renderReopenCase, validateReopenCase, REOPEN_SCHEMA, REOPEN_STATES, REOPEN_COMMITMENTS, EVIDENCE_CAVEATS } from './lean-reopening-cases.mjs';
import { reinstateCases, renderReinstateCase, REINSTATE_SCHEMA } from './lean-reinstatement-cases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const suffix = process.platform === 'win32' ? '.exe' : '';
const digest = value => createHash('sha256').update(value).digest('hex');
export class InfrastructureFailure extends Error {}
export class SemanticMismatch extends Error {
  constructor(caseId, runner, difference) {
    super(caseId + ': ' + runner + ' differs at ' + difference.path);
    Object.assign(this, { caseId, runner, difference });
  }
}

export function firstDifference(expected, actual, path = '') {
  if (Object.is(expected, actual)) return null;
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    return { path: path || '/', expected, actual };
  }
  if (Array.isArray(expected) !== Array.isArray(actual)) return { path: path || '/', expected, actual };
  const left = Array.isArray(expected) ? Object.keys(expected) : Object.keys(expected).sort();
  const right = Array.isArray(actual) ? Object.keys(actual) : Object.keys(actual).sort();
  if (JSON.stringify(left) !== JSON.stringify(right)) return { path: path || '/', expected, actual };
  for (const key of left) {
    const difference = firstDifference(expected[key], actual[key], path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'));
    if (difference) return difference;
  }
  return null;
}

function keys(value, expected, label) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...expected].sort())) {
    throw new InfrastructureFailure('Malformed ' + label);
  }
}
function strings(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new InfrastructureFailure('Malformed ' + label);
  return value;
}
function provenance(value) {
  keys(value, ['evidence', 'caveats'], 'provenance');
  return Object.fromEntries(['evidence', 'caveats'].map(kind => [kind, [...new Set(strings(value[kind], kind))].sort()]));
}
function number(value) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || Math.abs(value) > 1e9) throw new InfrastructureFailure('Numeric result outside registered exact-integer domain');
  return value;
}
// Ungrounded citation is the only classified refusal reachable in this fragment.

function outcome(value, index) {
  const kind = value?.outcome;
  keys(value, kind === 'rejected' ? ['outcome', 'origin', 'code'] : ['outcome'], 'model outcome');
  if (index === 0) {
    if (kind === 'initial') return { outcome: 'initial' };
    throw new InfrastructureFailure('Only frame zero may be initial, and it must be initial');
  }
  if (kind === 'accepted') return { outcome: 'accepted' };
  if (index > 1 && kind === 'rejected' && value.origin === 'evaluation' && value.code === 'ungrounded_citation') {
    return { outcome: 'rejected', origin: value.origin, code: value.code };
  }
  // A crash/fatal is not a killed semantic mutant in this deliberately nonfatal fragment.
  throw new InfrastructureFailure('Unexpected fatal, initial, seed refusal or malformed outcome in the registered fragment');
}

function orderedRecords(frame) {
  if (!Array.isArray(frame.decision_journal) || frame.decision_journal.length !== 0 || !Array.isArray(frame.effects)) {
    throw new InfrastructureFailure('Malformed or unsupported ordered records');
  }
  for (const effect of frame.effects) {
    keys(effect, ['kind', 'evidence'], 'reveal effect');
    if (effect.kind !== 'reveal' || !['ea', 'eb', 'eg'].includes(effect.evidence)) {
      throw new InfrastructureFailure('Unsupported effect in registered fragment');
    }
  }
}

export function modelTrace(value, fixture) {
  keys(value, ['schema', 'id', 'frames'], 'model document');
  if (value.schema !== SCHEMA || value.id !== fixture.id || !Array.isArray(value.frames) ||
    value.frames.length !== fixture.steps.length + 2) throw new InfrastructureFailure('Wrong model identity/frame count');
  return {
    schema: SCHEMA, id: fixture.id,
    frames: value.frames.map((frame, index) => {
      keys(frame, ['outcome', 'states', 'observations', 'decision_journal', 'effects'], 'model frame');
      keys(frame.states, STATES, 'model state names');
      const states = Object.fromEntries(STATES.map(name => {
        const state = frame.states[name];
        keys(state, ['value', 'lineage', 'grounds'], 'model state');
        return [name, { value: number(state.value), lineage: provenance(state.lineage), grounds: provenance(state.grounds) }];
      }));
      orderedRecords(frame);
      return { outcome: outcome(frame.outcome, index), states,
        observations: strings(frame.observations, 'observations'), decision_journal: frame.decision_journal, effects: frame.effects };
    }),
  };
}

function captureShape(record, names = STATES) {
  const snapshot = record.snapshot;
  const view = record.view;
  if (!snapshot || Array.isArray(snapshot) || snapshot.schema !== 'caveat-reactive/0.1' ||
    !view || Array.isArray(view) || view.schema !== 'caveat-reactive-view/0.1' || typeof record.save !== 'string') {
    throw new InfrastructureFailure('Malformed runtime snapshot/view/save capture');
  }
  let save;
  try { save = JSON.parse(record.save); } catch { throw new InfrastructureFailure('Malformed save JSON'); }
  if (!save || Array.isArray(save) || save.schema !== 'caveat-reactive-save/0.1' ||
    typeof snapshot.source_id !== 'string' || save.source_id !== snapshot.source_id ||
    !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0 ||
    save.sequence !== snapshot.sequence || view.sequence !== snapshot.sequence) {
    throw new InfrastructureFailure('Inconsistent capture identity/sequence');
  }
  keys(snapshot.values, names, 'runtime state names');
  keys(snapshot.qualified_values, names, 'runtime qualified state names');
  keys(snapshot.value_grounds, names, 'runtime grounds state names');
  for (const name of names) {
    const tracked = snapshot.qualified_values[name];
    keys(tracked, ['value', 'provenance'], 'runtime tracked state');
    if (!Object.is(number(tracked.value), number(snapshot.values[name]))) {
      throw new InfrastructureFailure('Runtime numeric projections disagree for ' + name);
    }
  }
  for (const field of ['decision_journal', 'effects']) {
    if (firstDifference(snapshot[field], view[field])) throw new InfrastructureFailure('Snapshot/view disagree on ' + field);
  }
}

function rawOutcome(record, index) {
  const value = record.outcome;
  const kind = value?.outcome;
  if (kind === 'accepted') {
    keys(value, ['schema', 'outcome', 'snapshot'], 'accepted runtime outcome');
    if (firstDifference(record.snapshot, value.snapshot)) throw new InfrastructureFailure('Accepted outcome snapshot differs from capture');
  } else if (kind === 'rejected') {
    keys(value, ['schema', 'outcome', 'origin', 'code', 'message'], 'rejected runtime outcome');
    if (typeof value.message !== 'string') throw new InfrastructureFailure('Malformed rejection message');
  } else {
    throw new InfrastructureFailure('Unexpected fatal or malformed runtime outcome');
  }
  if (value.schema !== 'caveat-dispatch/0.1') throw new InfrastructureFailure('Unexpected dispatch schema');
  return outcome(kind === 'accepted' ? { outcome: kind }
    : { outcome: kind, origin: value.origin, code: value.code }, index);
}

export function runtimeTrace(value, fixture) {
  keys(value, ['initial', 'events'], 'native document');
  keys(value.initial, ['snapshot', 'save', 'view'], 'initial runtime record');
  if (!Array.isArray(value.events) || value.events.length !== fixture.steps.length + 1) throw new InfrastructureFailure('Wrong native event count');
  const records = [value.initial, ...value.events];
  return modelTrace({
    schema: SCHEMA, id: fixture.id,
    frames: records.map((record, index) => {
      keys(record, index === 0 ? ['snapshot', 'save', 'view'] : ['snapshot', 'save', 'view', 'outcome'], 'runtime record');
      captureShape(record);
      const s = record.snapshot;
      // Neutral-only source has no ledger until seed. It must be present after
      // seed; silently defaulting a missing later ledger would hide bad output.
      if (index > 0 && !Object.hasOwn(s, 'observations')) throw new InfrastructureFailure('Missing neutral observation ledger');
      return { outcome: index === 0 ? { outcome: 'initial' } : rawOutcome(record, index),
        states: Object.fromEntries(STATES.map(name => [name, {
          value: number(s.values[name]), lineage: provenance(s.qualified_values[name].provenance),
          grounds: provenance(s.value_grounds[name]),
        }])),
        observations: Object.hasOwn(s, 'observations') ? s.observations : [], decision_journal: s.decision_journal, effects: s.effects,
      };
    }),
  }, fixture);
}

// Late qualification: one modeled step from the runtime's own state before it.
// Commitment creation is not modeled; the projection is states, commitment
// bases and grounds, observations, and an accepted step's effects.
function lateState(value, label) {
  keys(value, ['states', 'commitments', 'observations'], label);
  keys(value.states, LATE_STATES, label + ' state names');
  const states = Object.fromEntries(LATE_STATES.map(name => {
    const state = value.states[name];
    keys(state, ['value', 'lineage', 'grounds'], label + ' state');
    return [name, { value: number(state.value), lineage: provenance(state.lineage), grounds: provenance(state.grounds) }];
  }));
  const commitments = value.commitments;
  if (!commitments || Array.isArray(commitments) || typeof commitments !== 'object' ||
    Object.keys(commitments).some(name => !COMMITMENTS.includes(name))) throw new InfrastructureFailure('Malformed ' + label + ' commitments');
  return { states, observations: strings(value.observations, 'observations'),
    commitments: Object.fromEntries(Object.keys(commitments).sort().map(name => {
      const commitment = commitments[name];
      keys(commitment, ['basis', 'grounds'], label + ' commitment');
      keys(commitment.basis, ['value', 'evidence', 'caveats'], label + ' commitment basis');
      const basisValue = commitment.basis.value === null ? null : number(commitment.basis.value);
      const basis = provenance({ evidence: commitment.basis.evidence, caveats: commitment.basis.caveats });
      return [name, { basis: { value: basisValue, ...basis }, grounds: provenance(commitment.grounds) }];
    })) };
}

function lateFrame(frame, label) {
  const kind = frame?.outcome?.outcome;
  keys(frame, kind === 'accepted' ? ['outcome', 'states', 'commitments', 'observations', 'effects']
    : ['outcome', 'states', 'commitments', 'observations'], label);
  let outcomeValue;
  if (kind === 'accepted') {
    keys(frame.outcome, ['outcome'], label + ' outcome');
    outcomeValue = { outcome: 'accepted' };
  } else if (kind === 'rejected' && frame.outcome.origin === 'evaluation' && frame.outcome.code === 'unobserved_evidence') {
    keys(frame.outcome, ['outcome', 'origin', 'code'], label + ' outcome');
    outcomeValue = { outcome: 'rejected', origin: 'evaluation', code: 'unobserved_evidence' };
  } else {
    // Unobserved evidence is the only classified refusal reachable in this fragment.
    throw new InfrastructureFailure('Unexpected fatal or unregistered outcome in the late-qualification fragment');
  }
  const { states, commitments, observations } = lateState(
    { states: frame.states, commitments: frame.commitments, observations: frame.observations }, label);
  const result = { outcome: outcomeValue, states, commitments, observations };
  if (kind === 'accepted') {
    if (!Array.isArray(frame.effects)) throw new InfrastructureFailure('Malformed ' + label + ' effects');
    result.effects = frame.effects.map(effect => {
      keys(effect, ['kind', 'evidence', 'caveat'], label + ' effect');
      if (effect.kind !== 'qualify' || typeof effect.evidence !== 'string' || typeof effect.caveat !== 'string') {
        throw new InfrastructureFailure('Unsupported effect in the late-qualification fragment');
      }
      return { kind: 'qualify', evidence: effect.evidence, caveat: effect.caveat };
    });
  }
  return result;
}

export function lateModelFrame(value, fixture) {
  keys(value, ['schema', 'id', 'after'], 'late model document');
  if (value.schema !== LATE_SCHEMA || value.id !== fixture.id) throw new InfrastructureFailure('Wrong late model identity');
  return lateFrame(value.after, 'late model frame');
}

function lateRuntimeState(record) {
  captureShape(record, LATE_STATES);
  const s = record.snapshot;
  const names = Object.keys(s.commitment_bases ?? {});
  if (!s.commitment_bases || !s.commitment_grounds ||
    JSON.stringify(names.sort()) !== JSON.stringify(Object.keys(s.commitment_grounds).sort())) {
    throw new InfrastructureFailure('Runtime commitment bases and grounds disagree');
  }
  return {
    states: Object.fromEntries(LATE_STATES.map(name => [name, { value: s.values[name],
      lineage: s.qualified_values[name].provenance, grounds: s.value_grounds[name] }])),
    commitments: Object.fromEntries(names.map(name => [name, {
      basis: { value: s.commitment_bases[name].value, ...s.commitment_bases[name].provenance },
      grounds: s.commitment_grounds[name] }])),
    observations: s.observations,
  };
}

/** The runtime's projection after a qualification event. */
export function lateRuntimeFrame(record) {
  keys(record, ['snapshot', 'save', 'view', 'outcome'], 'late runtime record');
  const value = record.outcome;
  if (value?.schema !== 'caveat-dispatch/0.1') throw new InfrastructureFailure('Unexpected dispatch schema');
  if (value.outcome === 'accepted') {
    keys(value, ['schema', 'outcome', 'snapshot'], 'accepted runtime outcome');
    if (firstDifference(record.snapshot, value.snapshot)) throw new InfrastructureFailure('Accepted outcome snapshot differs from capture');
  } else if (value.outcome === 'rejected') {
    keys(value, ['schema', 'outcome', 'origin', 'code', 'message'], 'rejected runtime outcome');
  } else {
    throw new InfrastructureFailure('Unexpected fatal or malformed runtime outcome');
  }
  const state = lateRuntimeState(record);
  const frame = { ...state, outcome: value.outcome === 'accepted' ? { outcome: 'accepted' }
    : { outcome: value.outcome, origin: value.origin, code: value.code } };
  if (value.outcome === 'accepted') frame.effects = record.snapshot.effects;
  return lateFrame(frame, 'late runtime frame');
}

/** The Lean request for qualification `index`, from the runtime record before it. */
export function lateRequest(fixture, index, beforeRecord) {
  validateLateCase(fixture);
  const q = fixture.qualifications[index];
  if (!q) throw new InfrastructureFailure('Unknown qualification step');
  const before = lateState(lateRuntimeState(beforeRecord), 'late runtime state');
  return { schema: LATE_SCHEMA, id: fixture.id, before, qualification: {
    evidence: q.evidence, caveat: q.caveat, qualifiers: [...LATE_CAVEATS[q.caveat]], guard: q.guard } };
}

const commitmentMutationAnchor = '        // Current values only. Commitment bases and grounds, reading\n' +
  '        // archives and the journal record what was known then.\n';
// make_mut writes any record, and tells the event's write log so.
const basisMutation = '        let mutated_bases: Vec<String> = self.commitment_bases.iter()\n' +
  '            .filter(|(_, basis)| basis.provenance.evidence.contains(evidence))\n' +
  '            .map(|(name, _)| name.to_owned())\n' +
  '            .collect();\n' +
  '        for name in mutated_bases {\n' +
  '            self.commitment_bases.get_mut(&name).unwrap().provenance.merge(&added)?;\n' +
  '        }\n';
const commitmentMutations = {
  basis: '        // Deliberate mutation: the late caveat reaches recorded commitment bases.\n' + basisMutation,
  // Grounds must stay within the basis and the journal must repeat the grounds,
  // so this mutant rewrites all three and restore validation still accepts its
  // saves: only the comparison with the model can catch it.
  records: '        // Deliberate mutation: the late caveat reaches every commitment record.\n' + basisMutation +
    '        for (name, grounds) in self.commitment_grounds.make_mut().iter_mut() {\n' +
    '            if grounds.evidence.contains(evidence) {\n' +
    '                grounds.merge(&added)?;\n' +
    '                for index in 0..self.journal.len() {\n' +
    '                    if self.journal[index].change == "committed" && &self.journal[index].commitment == name {\n' +
    '                        if let Some(entry) = self.journal.get_mut(index) {\n' +
    '                            entry.caveats = grounds.caveats.iter().map(|name| name.to_string()).collect();\n' +
    '                        }\n' +
    '                    }\n' +
    '                }\n' +
    '            }\n' +
    '        }\n',
};
export function commitmentQualificationMutation(source, field) {
  if (!Object.hasOwn(commitmentMutations, field)) throw new InfrastructureFailure('Unregistered commitment mutation');
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(commitmentMutationAnchor).length !== 2) {
    throw new InfrastructureFailure('Late-qualification mutation anchor must occur exactly once');
  }
  return normalized.replace(commitmentMutationAnchor, commitmentMutationAnchor + commitmentMutations[field]);
}

// The registered discrepancy: exactly the commitment records (bases, and for
// the records mutant grounds) that include the evidence gain the late caveat
// and its qualifiers, nothing else.
export function verifyLateMutation(id, expected, actual, qualification) {
  const difference = firstDifference(expected, actual);
  if (!difference) throw new InfrastructureFailure('Semantic mutant survived: ' + id);
  try {
    const fields = { 'qualify-reaches-commitment-basis': ['basis'],
      'qualify-reaches-commitment-records': ['basis', 'grounds'] }[id];
    if (!fields) throw new Error('Unknown semantic mutation: ' + id);
    assert.deepEqual(expected.outcome, { outcome: 'accepted' });
    const intended = structuredClone(expected);
    const added = [qualification.caveat, ...LATE_CAVEATS[qualification.caveat]];
    const reached = new Set();
    for (const commitment of Object.values(intended.commitments)) {
      for (const field of fields) {
        const target = commitment[field];
        if (!target.evidence.includes(qualification.evidence)) continue;
        const caveats = [...new Set([...target.caveats, ...added])].sort();
        if (caveats.length !== target.caveats.length) reached.add(field);
        target.caveats = caveats;
      }
    }
    assert.deepEqual([...reached].sort(), [...fields].sort(), 'the witness has a commitment record the caveat would newly reach');
    assert.deepEqual(actual, intended, 'the complete projection must have exactly the intended semantic change');
  } catch (error) {
    throw new InfrastructureFailure('Mutation did not reach its registered discrepancy: ' + id + ': ' + error.message);
  }
  return difference;
}

// Reopening: one modeled step from the runtime's own state before it. The
// projection is each commitment's basis, grounds, retained caveats and causes,
// observations, the journal's commitment/change/because/caveats, and an
// accepted step's effects.
const sortedSet = (value, label) => [...new Set(strings(value, label))].sort();
function reopenState(value, label) {
  keys(value, ['commitments', 'observations', 'journal'], label);
  const commitments = value.commitments;
  if (!commitments || Array.isArray(commitments) || typeof commitments !== 'object' ||
    Object.keys(commitments).some(name => !REOPEN_COMMITMENTS.includes(name))) throw new InfrastructureFailure('Malformed ' + label + ' commitments');
  if (!Array.isArray(value.journal)) throw new InfrastructureFailure('Malformed ' + label + ' journal');
  return {
    commitments: Object.fromEntries(Object.keys(commitments).sort().map(name => {
      const commitment = commitments[name];
      keys(commitment, ['basis', 'grounds', 'retained', 'reopened_by'], label + ' commitment');
      keys(commitment.basis, ['value', 'evidence', 'caveats'], label + ' commitment basis');
      const basisValue = commitment.basis.value === null ? null : number(commitment.basis.value);
      const basis = provenance({ evidence: commitment.basis.evidence, caveats: commitment.basis.caveats });
      return [name, { basis: { value: basisValue, ...basis }, grounds: provenance(commitment.grounds),
        retained: sortedSet(commitment.retained, 'retained'), reopened_by: strings(commitment.reopened_by, 'reopened_by') }];
    })),
    observations: strings(value.observations, 'observations'),
    journal: value.journal.map(entry => {
      keys(entry, ['commitment', 'change', 'because', 'caveats'], label + ' journal entry');
      if (!['committed', 'reopened'].includes(entry.change) || typeof entry.commitment !== 'string') {
        throw new InfrastructureFailure('Malformed ' + label + ' journal entry');
      }
      return { commitment: entry.commitment, change: entry.change, because: strings(entry.because, 'because'),
        caveats: sortedSet(entry.caveats, 'caveats') };
    }),
  };
}

const reopenRefusals = ['unobserved_evidence', 'not_committed'];
function reopenFrame(frame, label) {
  const kind = frame?.outcome?.outcome;
  keys(frame, kind === 'accepted' ? ['outcome', 'commitments', 'observations', 'journal', 'effects']
    : ['outcome', 'commitments', 'observations', 'journal'], label);
  let outcomeValue;
  if (kind === 'accepted') {
    keys(frame.outcome, ['outcome'], label + ' outcome');
    outcomeValue = { outcome: 'accepted' };
  } else if (kind === 'rejected' && frame.outcome.origin === 'evaluation' && reopenRefusals.includes(frame.outcome.code)) {
    keys(frame.outcome, ['outcome', 'origin', 'code'], label + ' outcome');
    outcomeValue = { outcome: 'rejected', origin: 'evaluation', code: frame.outcome.code };
  } else {
    // Unobserved evidence and an uncommitted target are the classified refusals reachable here.
    throw new InfrastructureFailure('Unexpected fatal or unregistered outcome in the reopening fragment');
  }
  const result = { outcome: outcomeValue, ...reopenState(
    { commitments: frame.commitments, observations: frame.observations, journal: frame.journal }, label) };
  if (kind === 'accepted') {
    if (!Array.isArray(frame.effects)) throw new InfrastructureFailure('Malformed ' + label + ' effects');
    result.effects = frame.effects.map(effect => {
      keys(effect, ['kind', 'action', 'because'], label + ' effect');
      if (effect.kind !== 'reopen' || typeof effect.action !== 'string' || typeof effect.because !== 'string') {
        throw new InfrastructureFailure('Unsupported effect in the reopening fragment');
      }
      return { kind: 'reopen', action: effect.action, because: effect.because };
    });
  }
  return result;
}

export function reopenModelFrame(value, fixture) {
  keys(value, ['schema', 'id', 'after'], 'reopening model document');
  if (value.schema !== REOPEN_SCHEMA || value.id !== fixture.id) throw new InfrastructureFailure('Wrong reopening model identity');
  return reopenFrame(value.after, 'reopening model frame');
}

function reopenRuntimeState(record) {
  captureShape(record, REOPEN_STATES);
  const s = record.snapshot;
  if (!Array.isArray(s.commitments) || !s.commitment_bases || !s.commitment_grounds) {
    throw new InfrastructureFailure('Malformed runtime commitments');
  }
  const names = s.commitments.map(commitment => commitment.action);
  if (JSON.stringify([...names].sort()) !== JSON.stringify(Object.keys(s.commitment_bases).sort()) ||
    JSON.stringify([...names].sort()) !== JSON.stringify(Object.keys(s.commitment_grounds).sort())) {
    throw new InfrastructureFailure('Runtime commitments, bases and grounds disagree');
  }
  return {
    commitments: Object.fromEntries(s.commitments.map(commitment => [commitment.action, {
      basis: { value: s.commitment_bases[commitment.action].value, ...s.commitment_bases[commitment.action].provenance },
      grounds: s.commitment_grounds[commitment.action],
      retained: commitment.retained, reopened_by: commitment.reopened_by }])),
    observations: s.observations,
    journal: s.decision_journal.map(entry => ({ commitment: entry.commitment, change: entry.change,
      because: entry.because, caveats: entry.caveats })),
  };
}

/** The runtime's projection after a reopening event. */
export function reopenRuntimeFrame(record) {
  keys(record, ['snapshot', 'save', 'view', 'outcome'], 'reopening runtime record');
  const value = record.outcome;
  if (value?.schema !== 'caveat-dispatch/0.1') throw new InfrastructureFailure('Unexpected dispatch schema');
  if (value.outcome === 'accepted') {
    keys(value, ['schema', 'outcome', 'snapshot'], 'accepted runtime outcome');
    if (firstDifference(record.snapshot, value.snapshot)) throw new InfrastructureFailure('Accepted outcome snapshot differs from capture');
  } else if (value.outcome === 'rejected') {
    keys(value, ['schema', 'outcome', 'origin', 'code', 'message'], 'rejected runtime outcome');
  } else {
    throw new InfrastructureFailure('Unexpected fatal or malformed runtime outcome');
  }
  const frame = { ...reopenRuntimeState(record), outcome: value.outcome === 'accepted' ? { outcome: 'accepted' }
    : { outcome: value.outcome, origin: value.origin, code: value.code } };
  if (value.outcome === 'accepted') frame.effects = record.snapshot.effects;
  return reopenFrame(frame, 'reopening runtime frame');
}

/** The Lean request for reopening `index`, from the runtime record before it. */
export function reopenRequest(fixture, index, beforeRecord) {
  validateReopenCase(fixture);
  const r = fixture.reopenings[index];
  if (!r) throw new InfrastructureFailure('Unknown reopening step');
  const before = reopenState(reopenRuntimeState(beforeRecord), 'reopening runtime state');
  // The guard is the rule's `when g != 0`, read from the runtime's own state.
  const guard = r.guard === null ? true : number(beforeRecord.snapshot.values[r.guard]) !== 0;
  return { schema: REOPEN_SCHEMA, id: fixture.id, before, reopening: {
    commitment: r.commitment, evidence: r.evidence, caveats: [...EVIDENCE_CAVEATS[r.evidence]], guard } };
}

// The session writes its graph only through reactive_write.rs, so the
// retained-caveats mutant edits the reopening there. It removes edges, so it
// seals the graph again. A newly sealed graph's log says that anything may
// have changed, and its relation lists are made from its edges, which is
// what every write that removes edges must leave.
const reopenAnchor = '        self.graph.write().reopen(commitment, because);\n';
const journalAnchor = '            because,\n            caveats: caveats.into_iter().collect(),\n';
const reopenMutations = {
  // The reopened commitment loses the caveats it retained.
  retained: ['reactive_write.rs', reopenAnchor, reopenAnchor +
    '        // Deliberate mutation: reopening drops the retained caveats.\n' +
    '        let mut graph = (*self.graph.graph).clone();\n' +
    '        graph.edges.retain(|edge| !(edge.from == commitment && edge.relation == Relation::Retains));\n' +
    '        self.graph = SealedGraph::new(graph);\n'],
  // The journal records the cause without its caveats.
  cause: ['reactive.rs', journalAnchor,
    '            because,\n' +
    '            // Deliberate mutation: the reopening entry drops its cause\'s caveats.\n' +
    '            caveats: Vec::new(),\n'],
};
// The runtime source file, under runtime/src, that a reopening mutation edits.
export function reopenMutationFile(field) {
  if (!Object.hasOwn(reopenMutations, field)) throw new InfrastructureFailure('Unregistered reopening mutation');
  return reopenMutations[field][0];
}
export function reopenMutation(source, field) {
  if (!Object.hasOwn(reopenMutations, field)) throw new InfrastructureFailure('Unregistered reopening mutation');
  const [, anchor, replacement] = reopenMutations[field];
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(anchor).length !== 2) {
    throw new InfrastructureFailure('Reopening mutation anchor must occur exactly once');
  }
  return normalized.replace(anchor, replacement);
}

// The registered discrepancy: the reopened commitment's retained caveats, or
// the new journal entry's caveats, differ from the model's, and nothing else.
export function verifyReopenMutation(id, expected, actual, reopening) {
  const difference = firstDifference(expected, actual);
  if (!difference) throw new InfrastructureFailure('Semantic mutant survived: ' + id);
  try {
    assert.deepEqual(expected.outcome, { outcome: 'accepted' });
    const intended = structuredClone(expected);
    if (id === 'reopen-drops-retained') {
      assert.notDeepEqual(intended.commitments[reopening.commitment].retained, [], 'the witness retains a caveat');
      intended.commitments[reopening.commitment].retained = [];
    } else if (id === 'reopen-drops-cause-caveats') {
      const entry = intended.journal.at(-1);
      assert.equal(entry.change, 'reopened');
      assert.notDeepEqual(entry.caveats, [], 'the witness cause carries a caveat');
      entry.caveats = [];
    } else {
      throw new Error('Unknown semantic mutation: ' + id);
    }
    assert.deepEqual(actual, intended, 'the complete projection must have exactly the intended semantic change');
  } catch (error) {
    throw new InfrastructureFailure('Mutation did not reach its registered discrepancy: ' + id + ': ' + error.message);
  }
  return difference;
}

// One neutral report and one prior commitment. The fixtures never take back
// a qualification, so live qualifiers can be read directly from the graph.
function reinstateCaveats(snapshot, name) {
  return sortedSet(snapshot.relations.filter(r => r.to === name && r.relation === 'qualifies')
    .map(r => r.from), 'occurrence caveats');
}

function reinstateState(record) {
  captureShape(record, ['score']);
  const s = record.snapshot;
  keys(s.commitment_bases, ['prior'], 'reinstatement bases');
  keys(s.commitment_grounds, ['prior'], 'reinstatement grounds');
  const prior = s.commitment_bases.prior;
  if (!Array.isArray(s.relations) || s.taken_back?.length) throw new InfrastructureFailure('Unexpected reinstatement graph');
  // The sole commitment was made on the qualified report before withdrawal.
  if (s.commitments?.length !== 1 || s.commitments[0].action !== 'prior' ||
      firstDifference(['concern'], sortedSet(s.commitments[0].retained, 'prior retained caveats'))) {
    throw new InfrastructureFailure('Expected the prior commitment to retain concern');
  }
  return {
    prior: { basis: { value: number(prior.value), ...provenance(prior.provenance) }, grounds: provenance(s.commitment_grounds.prior) },
    observations: strings(s.observations, 'observations'),
    withdrawals: (s.withdrawals ?? []).map(({ evidence, because }) => ({ evidence, because })),
    caveats: reinstateCaveats(s, 'report'), auditCaveats: reinstateCaveats(s, 'audit'),
  };
}

export function reinstateRequest(fixture, seed) {
  if (seed?.outcome?.outcome !== 'accepted' || seed.snapshot?.reinstatements?.length) {
    throw new InfrastructureFailure('Expected a successful seed without reinstatements');
  }
  return { schema: REINSTATE_SCHEMA, id: fixture.id, guard: fixture.guard,
    indirect: fixture.indirect, before: reinstateState(seed) };
}

export function reinstateModelFrame(value, fixture) {
  keys(value, ['schema', 'id', 'after'], 'reinstatement response');
  if (value.schema !== REINSTATE_SCHEMA || value.id !== fixture.id) throw new InfrastructureFailure('Wrong reinstatement model identity');
  const frame = value.after;
  keys(frame, ['outcome', 'prior', 'observations', 'withdrawals', 'caveats', 'reinstatements', 'score'], 'reinstatement frame');
  if (frame.outcome?.outcome === 'accepted') keys(frame.outcome, ['outcome'], 'reinstatement acceptance');
  else {
    keys(frame.outcome, ['outcome', 'origin', 'code'], 'reinstatement refusal');
    if (frame.outcome.outcome !== 'rejected' || frame.outcome.origin !== 'evaluation' ||
        !['withdrawn_reason', 'unobserved_evidence'].includes(frame.outcome.code)) {
      throw new InfrastructureFailure('Unexpected reinstatement outcome');
    }
  }
  keys(frame.prior, ['basis', 'grounds'], 'prior commitment');
  keys(frame.prior.basis, ['value', 'evidence', 'caveats'], 'prior commitment basis');
  number(frame.prior.basis.value);
  strings(frame.prior.basis.evidence, 'prior evidence');
  strings(frame.prior.basis.caveats, 'prior caveats');
  provenance(frame.prior.grounds);
  const observations = strings(frame.observations, 'observations');
  keys(frame.caveats, observations.includes('report@2') ? ['report', 'report@2'] : ['report'], 'occurrence names');
  for (const caveats of Object.values(frame.caveats)) strings(caveats, 'occurrence caveats');
  for (const [records, target] of [[frame.withdrawals, 'evidence'], [frame.reinstatements, 'occurrence']]) {
    if (!Array.isArray(records)) throw new InfrastructureFailure('Expected a list of ' + target + ' records');
    for (const record of records) {
      keys(record, [target, 'because'], target + ' record');
      strings([record[target], record.because], target + ' and reason');
    }
  }
  keys(frame.score, ['value', 'lineage', 'grounds'], 'reinstatement read');
  number(frame.score.value);
  provenance(frame.score.lineage);
  provenance(frame.score.grounds);
  return frame;
}

export function reinstateRuntimeFrame(raw, fixture) {
  if (raw.events?.length !== 3 || raw.events[0]?.outcome?.outcome !== 'accepted' ||
      raw.events[2]?.outcome?.outcome !== 'accepted') throw new InfrastructureFailure('Bad reinstatement setup or continuation');
  const [, cleared, read] = raw.events;
  const { outcome, schema, origin, code, snapshot } = cleared.outcome;
  if (schema !== 'caveat-dispatch/0.1' || (outcome === 'accepted' && firstDifference(snapshot, cleared.snapshot))) {
    throw new InfrastructureFailure('Bad reinstatement dispatch capture');
  }
  const state = reinstateState(cleared);
  const s = cleared.snapshot;
  captureShape(read, ['score']);
  const score = read.snapshot.qualified_values.score;
  const caveats = { report: state.caveats };
  if (state.observations.includes('report@2')) caveats['report@2'] = reinstateCaveats(s, 'report@2');
  const after = {
    outcome: outcome === 'accepted' ? { outcome } : { outcome, origin, code },
    prior: state.prior, observations: state.observations, withdrawals: state.withdrawals, caveats,
    reinstatements: (s.reinstatements ?? []).map(({ occurrence, because }) => ({ occurrence, because })),
    score: { value: number(score.value), lineage: provenance(score.provenance), grounds: provenance(read.snapshot.value_grounds.score) },
  };
  return reinstateModelFrame({ schema: REINSTATE_SCHEMA, id: fixture.id, after }, fixture);
}

const reasonAnchor = '            provenance.merge(&self.qualify_checked(reason, &[])?)?;\n';
export function reinstateMutation(source) {
  if (source.split(reasonAnchor).length !== 2) throw new InfrastructureFailure('Expected one reinstatement reason read');
  return source.replace(reasonAnchor, '            let _ = reason; // deliberate omission of reinstatement grounds\n');
}

export function verifyReinstateMutation(expected, actual) {
  const intended = structuredClone(expected);
  for (const channel of ['lineage', 'grounds']) {
    const value = intended.score[channel];
    if (!value.evidence.includes('audit') || !value.caveats.includes('limit_note')) {
      throw new InfrastructureFailure('Missing audit witness in ' + channel);
    }
    value.evidence = value.evidence.filter(name => name !== 'audit');
    value.caveats = value.caveats.filter(name => name !== 'limit_note');
  }
  if (firstDifference(intended, actual)) throw new InfrastructureFailure('Expected only loss of audit provenance in both channels');
  return firstDifference(expected, actual);
}

export function compare(expected, actual, caseId, runner) {
  const difference = firstDifference(expected, actual);
  if (difference) throw new SemanticMismatch(caseId, runner, difference);
}

const mutationAnchor = [
  '                let tracked = host',
  '                    .number(name)?',
  '                    .ok_or_else(|| format!("unknown numeric identifier {name}"))?;',
  '                let value = finite(tracked.value)?;',
  '                keep(tracked.provenance)?;',
].join('\n');

const dualMutationAnchor = [
  '                let (val, lin, gnd) = host',
  '                    .number(name, quiet_grounds)?',
  '                    .ok_or_else(|| format!("unknown numeric identifier {name}"))?;',
  '                let value = finite(val)?;',
  '                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;',
].join('\n');

export function dependencyDropMutation(source, name = "a") {
  if (!["a", "b", "g"].includes(name)) throw new InfrastructureFailure("Unregistered metadata-drop state");
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(mutationAnchor).length !== 2 || normalized.split(dualMutationAnchor).length !== 2) {
    throw new InfrastructureFailure('Dependency-drop mutation anchor must occur exactly once');
  }
  return normalized
    .replace(mutationAnchor, mutationAnchor.replace(
      'keep(tracked.provenance)?;',
      'if name.as_str() != ' + JSON.stringify(name) + ' { keep(tracked.provenance)?; }'))
    .replace(dualMutationAnchor, dualMutationAnchor.replace(
      'keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;',
      'if name.as_str() != ' + JSON.stringify(name) + ' { keep_both(lineage, grounds, quiet_grounds, lin, gnd)?; }'));
}

const branchMutationAnchor = "            Node::If(condition, yes, no) => {\n                if condition\n                    .evaluate_values_host(host, provenance, remaining)?\n                    .boolean()?\n                {\n                    yes.evaluate_values_host(host, provenance, remaining)\n                } else {\n                    no.evaluate_values_host(host, provenance, remaining)\n                }\n            }\n";
const branchMutationReplacement = "            Node::If(condition, yes, no) => {\n                let chosen = condition\n                    .evaluate_values_host(host, provenance, remaining)?\n                    .boolean()?;\n                // Deliberate mutation: evaluate both branches and retain the selected number.\n                let yes_value = yes.evaluate_values_host(host, provenance, remaining)?;\n                let no_value = no.evaluate_values_host(host, provenance, remaining)?;\n                if chosen { Ok(yes_value) } else { Ok(no_value) }\n            }\n";
const dualBranchMutationAnchor = "            Node::If(condition, yes, no) => {\n                if condition\n                    .evaluate_both_values(host, lineage, grounds, remaining)?\n                    .boolean()?\n                {\n                    yes.evaluate_both_values(host, lineage, grounds, remaining)\n                } else {\n                    no.evaluate_both_values(host, lineage, grounds, remaining)\n                }\n            }\n";
const dualBranchMutationReplacement = "            Node::If(condition, yes, no) => {\n                let chosen = condition\n                    .evaluate_both_values(host, lineage, grounds, remaining)?\n                    .boolean()?;\n                // Deliberate mutation: evaluate both branches and retain the selected number.\n                let yes_value = yes.evaluate_both_values(host, lineage, grounds, remaining)?;\n                let no_value = no.evaluate_both_values(host, lineage, grounds, remaining)?;\n                if chosen { Ok(yes_value) } else { Ok(no_value) }\n            }\n";
export function unselectedBranchMutation(source) {
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(branchMutationAnchor).length !== 2 || normalized.split(dualBranchMutationAnchor).length !== 2) {
    throw new InfrastructureFailure('Untaken-branch mutation anchor must occur exactly once');
  }
  return normalized
    .replace(branchMutationAnchor, branchMutationReplacement)
    .replace(dualBranchMutationAnchor, dualBranchMutationReplacement);
}

function capture(session) { return { snapshot: session.snapshot(), save: session.save(), view: session.view() }; }
export async function wasmTrace(runtime, source, events) {
  const session = runtime.open(source);
  try {
    const result = { initial: capture(session), events: [] };
    for (const event of events) {
      const before = capture(session);
      const twin = runtime.restore(source, before.save);
      try {
        assert.deepEqual(capture(twin), before, 'WASM prefix restoration');
        const dispatched = session.dispatch(event);
        const resumed = twin.dispatch(event);
        assert.deepEqual(dispatched, resumed, 'WASM continued dispatch');
        const after = capture(session);
        assert.deepEqual(capture(twin), after, 'WASM resumed state');
        if (dispatched.outcome === 'rejected') assert.deepEqual(after, before, 'WASM rejected event rollback');
        result.events.push({ outcome: dispatched, ...after });
      } finally { twin.close(); }
    }
    const final = capture(session);
    const restored = runtime.restore(source, final.save);
    try { assert.deepEqual(capture(restored), final, 'WASM final prefix restoration'); } finally { restored.close(); }
    return result;
  } catch (error) {
    throw new InfrastructureFailure('WASM capture/rollback/restore failed: ' + error.message);
  } finally { session.close(); }
}

// These are narrow assertions about the registered mutation witnesses, not an
// alternate evaluator. An unrelated mismatch never earns semantic-control credit.
export function verifyMutation(id, expected, actual) {
  const difference = firstDifference(expected, actual);
  if (!difference) throw new InfrastructureFailure('Semantic mutant survived: ' + id);
  const intended = structuredClone(expected);
  const remove = (value, evidence, caveat) => {
    value.evidence = value.evidence.filter(name => name !== evidence);
    value.caveats = value.caveats.filter(name => name !== caveat);
  };
  try {
    switch (id) {
      case 'drop-both-channels': {
        const x = intended.frames[2].states.x;
        assert.equal(intended.frames[2].outcome.outcome, 'accepted');
        assert.equal(x.value, 0, 'the accepted cancellation witness is zero');
        for (const field of ['lineage', 'grounds']) {
          assert(x[field].evidence.includes('ea') && x[field].caveats.includes('ca'));
          remove(x[field], 'ea', 'ca');
        }
        for (const kind of ['evidence', 'caveats']) {
          assert(actual.frames[2].states.x.grounds[kind].every(name => actual.frames[2].states.x.lineage[kind].includes(name)));
        }
        break;
      }
      case 'branch-condition-loss':
      case 'branch-selected-loss':
      case 'branch-unselected-injection': {
        assert.equal(intended.frames.length, 3, 'registered branch witnesses have one modeled step');
        const frame = intended.frames[2];
        assert.equal(frame.outcome.outcome, 'accepted');
        const yes = intended.frames[1].states.g.value !== 0;
        const selected = yes ? ['ea', 'ca'] : ['eb', 'cb'];
        const unused = yes ? ['eb', 'cb'] : ['ea', 'ca'];
        const x = frame.states.x;
        assert.equal(x.value, yes ? 3 : -2);
        for (const field of ['lineage', 'grounds']) {
          assert.deepEqual(x[field], { evidence: [selected[0], 'eg'].sort(), caveats: [selected[1], 'cg'].sort() });
          if (id === 'branch-unselected-injection') {
            x[field].evidence.push(unused[0]); x[field].evidence.sort();
            x[field].caveats.push(unused[1]); x[field].caveats.sort();
          } else {
            const lost = id === 'branch-condition-loss' ? ['eg', 'cg'] : selected;
            remove(x[field], ...lost);
          }
        }
        break;
      }
      case 'skip-guard-loss': {
        const x = intended.frames[3].states.x;
        assert.equal(intended.frames[3].outcome.outcome, 'accepted');
        assert(x.lineage.evidence.includes('eg') && x.lineage.caveats.includes('cg'));
        remove(x.lineage, 'eg', 'cg');
        break;
      }
      case 'guard-into-grounds': {
        const x = intended.frames[2].states.x;
        assert.equal(intended.frames[2].outcome.outcome, 'accepted');
        assert(x.lineage.evidence.includes('eg') && x.lineage.caveats.includes('cg'));
        assert(!x.grounds.evidence.includes('eg') && !x.grounds.caveats.includes('cg'));
        x.grounds.evidence = [...x.grounds.evidence, 'eg'].sort();
        x.grounds.caveats = [...x.grounds.caveats, 'cg'].sort();
        break;
      }
      case 'bypass-citation': {
        assert.deepEqual(intended.frames[2].outcome, { outcome: 'rejected', origin: 'evaluation', code: 'ungrounded_citation' });
        const admitted = structuredClone(intended.frames[1].states.a);
        admitted.grounds = { evidence: [], caveats: [] };
        intended.frames[2].outcome = { outcome: 'accepted' };
        intended.frames[2].effects = [];
        for (const frame of intended.frames.slice(2)) frame.states.x = structuredClone(admitted);
        break;
      }
      case 'reorder-observations': {
        for (const frame of intended.frames.slice(1)) {
          assert.deepEqual(frame.observations, ['eg', 'ea', 'eb']);
          frame.observations = ['ea', 'eg', 'eb'];
        }
        assert.deepEqual(intended.frames[1].effects, ['eg', 'ea', 'eb'].map(evidence => ({ kind: 'reveal', evidence })));
        intended.frames[1].effects = ['ea', 'eg', 'eb'].map(evidence => ({ kind: 'reveal', evidence }));
        break;
      }
      default: throw new Error('Unknown semantic mutation: ' + id);
    }
    assert.deepEqual(actual, intended, 'the complete projection must have exactly the intended semantic change');
  } catch (error) {
    throw new InfrastructureFailure('Mutation did not reach its registered discrepancy: ' + id + ': ' + error.message);
  }
  return difference;
}

export function assertSourceHashesUnchanged(before, after) {
  const difference = firstDifference(before, after);
  if (difference) throw new InfrastructureFailure('Conformance inputs changed during execution at ' + difference.path);
}

function filesBelow(path) {
  return readdirSync(path, { withFileTypes: true }).filter(entry => entry.name !== '.lake').flatMap(entry =>
    entry.isDirectory() ? filesBelow(join(path, entry.name)) : [join(path, entry.name)]);
}

export function checkedOutput(result, label) {
  if (result.error || result.signal || result.status !== 0) {
    throw new InfrastructureFailure("Command failed: " + label + "\n" + (result.stderr ?? result.error?.message ?? ""));
  }
  return result.stdout;
}

export function checkedDecoderRejection(result, control) {
  if (result.error || result.signal || result.status !== 1 || result.stdout !== '' ||
    typeof result.stderr !== 'string' || !result.stderr.includes(control.diagnostic)) {
    throw new InfrastructureFailure('Decoder control did not produce its registered refusal: ' + control.id);
  }
}

export function stageMutantRuntime(sourceRoot, output) {
  const workspace = mkdtempSync(join(output, 'runtime-mutant-'));
  const mutantRoot = join(workspace, 'runtime');
  mkdirSync(mutantRoot);
  // Compile-time source includes remain reachable even without game exports.
  for (const file of ['game/the_door_round2.cav', 'web/the_door_round2.cav']) {
    const destination = join(workspace, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(sourceRoot, file), destination);
  }
  // Cargo validates every declared example even when building only the mutant
  // runner. Keep nested example modules/data and future declared targets too.
  for (const path of ['src', 'examples', 'Cargo.toml', 'Cargo.lock', 'prelude.cav']) {
    cpSync(join(sourceRoot, 'runtime', path), join(mutantRoot, path), { recursive: true });
  }
  return mutantRoot;
}

export async function verifyConformance({ caseId } = {}) {
  const output = join(root, 'test-results', 'lean-conformance');
  mkdirSync(output, { recursive: true });
  const report = { schema: 'caveat-conformance-report/0.1', startedAt: new Date().toISOString(),
    status: 'failed', mode: caseId ? 'single-case replay' : 'complete gate', fragment: SCHEMA, generatorSeed: GENERATOR_SEED, commands: [], cases: [], mutations: [], decoderControls: [],
    lateCases: [], reopenCases: [], reinstateCases: [],
    scope: 'bounded conditional expressions and guarded assignments/citations, one late-qualification or reopening step, or a first reinstatement and read from the runtime\'s own state; sampled correspondence, not Rust refinement' };
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  function commandResult(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8',
      timeout: 600000, maxBuffer: 32 * 1024 * 1024, ...options });
    const stem = 'command-' + String(report.commands.length + 1).padStart(3, '0');
    writeFileSync(join(output, stem + '.stdout'), result.stdout ?? '');
    writeFileSync(join(output, stem + '.stderr'), result.stderr ?? '');
    report.commands.push({ command, args,
      exitCode: result.status, signal: result.signal, error: result.error?.message,
      stdinSha256: options.input ? digest(options.input) : undefined, logs: stem });
    return result;
  }
  function run(command, args, options = {}) {
    return checkedOutput(commandResult(command, args, options), command + ' ' + args.join(' '));
  }
  function jsonCommand(command, args, input) {
    const text = run(command, args, { input: JSON.stringify(input) });
    try { return JSON.parse(text); } catch { throw new InfrastructureFailure('Runner emitted malformed JSON: ' + command); }
  }
  let sourceHashes;
  try {
    report.rustc = run('rustc', ['--version', '--verbose']).trim();
    try { report.runtimeBuild = await assertFreshRuntime(root); } catch (error) {
      throw new InfrastructureFailure('WASM build is not current: ' + error.message);
    }
    report.revision = run('git', ['rev-parse', 'HEAD']).trim();
    report.workingTree = run('git', ['status', '--short']).trim();
    sourceHashes = () => {
      const sourcePaths = [
        ...filesBelow(join(root, 'runtime', 'src')),
        ...filesBelow(join(root, 'runtime', 'examples')),
        ...filesBelow(join(root, 'proofs', 'lean')).filter(path => !path.includes('.lake')),
        ...filesBelow(join(root, 'kit', 'lib')),
        ...['runtime/Cargo.toml', 'runtime/Cargo.lock', 'runtime/prelude.cav',
          'scripts/lean-conformance-cases.mjs',
          'scripts/verify-lean-conformance.mjs', 'scripts/verify-lean-conformance.test.mjs', 'scripts/verify-lean.mjs',
          'scripts/lean-late-qualification-cases.mjs', 'scripts/lean-reopening-cases.mjs', 'scripts/lean-reinstatement-cases.mjs',
          'scripts/runtime-build-fingerprint.mjs', 'scripts/build-web.mjs', 'scripts/lean-runner-decoder-cases.mjs',
          'package.json', 'rust-toolchain.toml', 'dist/pkg-reactive/caveat_runtime.js',
          'dist/pkg-reactive/caveat_runtime_bg.wasm', 'dist/build-info.json'].map(path => join(root, path)),
      ];
        return Object.fromEntries(sourcePaths.sort().map(path => [relative(root, path).replaceAll('\\', '/'), digest(readFileSync(path))]));
    };
    report.sources = sourceHashes();
    // Building/auditing the model is mandatory before executing it as an oracle.
    run(process.execPath, ['scripts/verify-lean.mjs']);
    const proofReport = readFileSync(join(root, 'test-results/lean-verification/report.json'));
    report.proofs = JSON.parse(proofReport);
    if (report.proofs.status !== 'passed') throw new InfrastructureFailure('Proof gate did not pass');
    run('cargo', ['build', '--locked', '--manifest-path', 'runtime/Cargo.toml',
      '--target-dir', join(root, 'runtime/target'), '--no-default-features', '--example', 'lean_conformance']);
    const native = join(root, 'runtime/target/debug/examples/lean_conformance' + suffix);
    const lean = join(root, 'proofs/lean/.lake/build/bin/caveat_compare' + suffix);
    report.executables = { nativeSha256: digest(readFileSync(native)), leanSha256: digest(readFileSync(lean)) };
    const decoderControls = leanRunnerDecoderCases();
    if (!Array.isArray(decoderControls) || !decoderControls.length ||
      new Set(decoderControls.map(control => control.id)).size !== decoderControls.length) {
      throw new InfrastructureFailure('Decoder controls must be nonempty and have unique IDs');
    }
    for (const control of decoderControls) {
      keys(control, ['id', 'input', 'diagnostic'], 'decoder control');
      if (typeof control.id !== 'string' || !/^[a-z][a-z0-9-]+$/.test(control.id) ||
        typeof control.input !== 'string' || typeof control.diagnostic !== 'string' || !control.diagnostic) {
        throw new InfrastructureFailure('Malformed decoder control');
      }
      const inputPath = join(output, 'decoder-' + control.id + '.json');
      writeFileSync(inputPath, control.input);
      checkedDecoderRejection(commandResult(lean, [], { input: control.input }), control);
      report.decoderControls.push({ id: control.id, inputPath: relative(root, inputPath).replaceAll('\\', '/'),
        inputSha256: digest(control.input), diagnostic: control.diagnostic,
        result: 'refused as specified', logs: report.commands.at(-1).logs });
    }
    const runtime = await loadRuntimeFromDirectory(join(root, 'dist/pkg-reactive'));
    const fullCorpus = cases();
    const corpus = caseId ? fullCorpus.filter(item => item.id === caseId) : fullCorpus;
    const fullLateCorpus = lateCases();
    const lateCorpus = caseId ? fullLateCorpus.filter(item => item.id === caseId) : fullLateCorpus;
    const fullReopenCorpus = reopenCases();
    const reopenCorpus = caseId ? fullReopenCorpus.filter(item => item.id === caseId) : fullReopenCorpus;
    const fullReinstateCorpus = reinstateCases();
    const reinstateCorpus = caseId ? fullReinstateCorpus.filter(item => item.id === caseId) : fullReinstateCorpus;
    if (!corpus.length && !lateCorpus.length && !reopenCorpus.length && !reinstateCorpus.length) throw new InfrastructureFailure("Unknown or empty corpus/case ID");
    const allCases = [...fullCorpus, ...fullLateCorpus, ...fullReopenCorpus, ...fullReinstateCorpus];
    if (new Set(allCases.map(item => item.id)).size !== allCases.length) {
      throw new InfrastructureFailure('Duplicate fixture IDs');
    }
    if (new Set(corpus.map(item => item.id)).size !== corpus.length) throw new InfrastructureFailure('Duplicate fixture IDs');
    const leanResults = new Map();
    const sources = new Map();
    let accepted = 0, rejected = 0;
    for (const fixture of corpus) {
      validateCase(fixture);
      const rendered = renderCase(fixture);
      sources.set(fixture.id, rendered);
      const inputPath = join(output, fixture.id + '.input.json');
      writeFileSync(inputPath, JSON.stringify(fixture, null, 2) + '\n');
      writeFileSync(join(output, fixture.id + '.cav'), rendered.source);
      const expected = modelTrace(jsonCommand(lean, [], fixture), fixture);
      leanResults.set(fixture.id, expected);
      const nativeRaw = jsonCommand(native, [], { schema: 'caveat-native-trace/0.1', ...rendered });
      const wasmRaw = await wasmTrace(runtime, rendered.source, rendered.events);
      const nativeProjection = runtimeTrace(nativeRaw, fixture);
      const wasmProjection = runtimeTrace(wasmRaw, fixture);
      compare(expected, nativeProjection, fixture.id, 'native');
      compare(expected, wasmProjection, fixture.id, 'WASM');
      compare(nativeRaw, wasmRaw, fixture.id, 'native/WASM complete captures');
      const outcomes = expected.frames.slice(2).map(frame => frame.outcome.outcome);
      accepted += outcomes.filter(value => value === 'accepted').length;
      rejected += outcomes.filter(value => value === 'rejected').length;
      report.cases.push({ id: fixture.id, sourceSha256: digest(rendered.source),
        inputSha256: digest(JSON.stringify(fixture)), events: rendered.events, outcomes,
        replay: 'npm run verify:lean-conformance -- --case ' + fixture.id });
    }
    if (!caseId && (!accepted || !rejected)) throw new InfrastructureFailure('Corpus must exercise accepted and rejected events');
    report.events = { accepted, rejected };

    // Each qualification step: the model, given the runtime's state before the
    // step, must predict the runtime's state after it on both runtimes.
    const lateSources = new Map();
    let lateAccepted = 0, lateRejected = 0;
    async function lateTraces(fixture, rendered) {
      const nativeRaw = jsonCommand(native, [], { schema: 'caveat-native-trace/0.1', source: rendered.source, events: rendered.events });
      if (!Array.isArray(nativeRaw?.events) || nativeRaw.events.length !== rendered.events.length) {
        throw new InfrastructureFailure('Wrong native event count: ' + fixture.id);
      }
      const records = [nativeRaw.initial, ...nativeRaw.events];
      for (const record of records.slice(1, rendered.qualifyFrom + 1)) {
        if (record?.outcome?.outcome !== 'accepted') throw new InfrastructureFailure('Setup event refused: ' + fixture.id);
      }
      return { nativeRaw, records };
    }
    function lateStep(fixture, rendered, records, index) {
      const position = rendered.qualifyFrom + index + 1;
      const request = lateRequest(fixture, index, records[position - 1]);
      return { request, expected: lateModelFrame(jsonCommand(lean, [], request), fixture),
        actual: lateRuntimeFrame(records[position]) };
    }
    for (const fixture of lateCorpus) {
      validateLateCase(fixture);
      const rendered = renderLateCase(fixture);
      lateSources.set(fixture.id, rendered);
      writeFileSync(join(output, fixture.id + '.input.json'), JSON.stringify(fixture, null, 2) + '\n');
      writeFileSync(join(output, fixture.id + '.cav'), rendered.source);
      const { nativeRaw, records } = await lateTraces(fixture, rendered);
      const wasmRaw = await wasmTrace(runtime, rendered.source, rendered.events);
      compare(nativeRaw, wasmRaw, fixture.id, 'native/WASM complete captures');
      const wasmRecords = [wasmRaw.initial, ...wasmRaw.events];
      const outcomes = [];
      for (const index of fixture.qualifications.keys()) {
        const { expected, actual } = lateStep(fixture, rendered, records, index);
        compare(expected, actual, fixture.id + '/learn' + index, 'native');
        compare(expected, lateRuntimeFrame(wasmRecords[rendered.qualifyFrom + index + 1]), fixture.id + '/learn' + index, 'WASM');
        outcomes.push(expected.outcome.outcome);
      }
      lateAccepted += outcomes.filter(value => value === 'accepted').length;
      lateRejected += outcomes.filter(value => value === 'rejected').length;
      report.lateCases.push({ id: fixture.id, sourceSha256: digest(rendered.source),
        inputSha256: digest(JSON.stringify(fixture)), events: rendered.events, outcomes,
        replay: 'npm run verify:lean-conformance -- --case ' + fixture.id });
    }
    if (!caseId && (!lateAccepted || !lateRejected)) throw new InfrastructureFailure('Late corpus must exercise accepted and rejected steps');
    report.lateEvents = { accepted: lateAccepted, rejected: lateRejected };

    // Each reopening step, the same way: the runtime's state before it in, its state after it compared.
    const reopenSources = new Map();
    let reopenAccepted = 0, reopenRejected = 0;
    async function reopenTraces(fixture, rendered) {
      const nativeRaw = jsonCommand(native, [], { schema: 'caveat-native-trace/0.1', source: rendered.source, events: rendered.events });
      if (!Array.isArray(nativeRaw?.events) || nativeRaw.events.length !== rendered.events.length) {
        throw new InfrastructureFailure('Wrong native event count: ' + fixture.id);
      }
      const records = [nativeRaw.initial, ...nativeRaw.events];
      for (const record of records.slice(1, rendered.reopenFrom + 1)) {
        if (record?.outcome?.outcome !== 'accepted') throw new InfrastructureFailure('Setup event refused: ' + fixture.id);
      }
      return { nativeRaw, records };
    }
    function reopenStep(fixture, rendered, records, index) {
      const position = rendered.reopenFrom + index + 1;
      const request = reopenRequest(fixture, index, records[position - 1]);
      return { request, expected: reopenModelFrame(jsonCommand(lean, [], request), fixture),
        actual: reopenRuntimeFrame(records[position]) };
    }
    for (const fixture of reopenCorpus) {
      validateReopenCase(fixture);
      const rendered = renderReopenCase(fixture);
      reopenSources.set(fixture.id, rendered);
      writeFileSync(join(output, fixture.id + '.input.json'), JSON.stringify(fixture, null, 2) + '\n');
      writeFileSync(join(output, fixture.id + '.cav'), rendered.source);
      const { nativeRaw, records } = await reopenTraces(fixture, rendered);
      const wasmRaw = await wasmTrace(runtime, rendered.source, rendered.events);
      compare(nativeRaw, wasmRaw, fixture.id, 'native/WASM complete captures');
      const wasmRecords = [wasmRaw.initial, ...wasmRaw.events];
      const outcomes = [];
      for (const index of fixture.reopenings.keys()) {
        const { expected, actual } = reopenStep(fixture, rendered, records, index);
        compare(expected, actual, fixture.id + '/doubt' + index, 'native');
        compare(expected, reopenRuntimeFrame(wasmRecords[rendered.reopenFrom + index + 1]), fixture.id + '/doubt' + index, 'WASM');
        outcomes.push(expected.outcome.code ?? expected.outcome.outcome);
      }
      reopenAccepted += outcomes.filter(value => value === 'accepted').length;
      reopenRejected += outcomes.filter(value => value !== 'accepted').length;
      report.reopenCases.push({ id: fixture.id, sourceSha256: digest(rendered.source),
        inputSha256: digest(JSON.stringify(fixture)), events: rendered.events, outcomes,
        replay: 'npm run verify:lean-conformance -- --case ' + fixture.id });
    }
    if (!caseId && (!reopenAccepted || !reopenRejected)) throw new InfrastructureFailure('Reopening corpus must exercise accepted and rejected steps');
    report.reopenEvents = { accepted: reopenAccepted, rejected: reopenRejected };

    // Predict the first reinstatement from the seed, then check its use after
    // restore. Never put the result of clear or read into the model request.
    const reinstateWitnesses = new Map();
    const reinstateOutcomes = new Set();
    let reinstateAccepted = 0;
    for (const fixture of reinstateCorpus) {
      const rendered = renderReinstateCase(fixture);
      const input = { schema: 'caveat-native-trace/0.1', ...rendered };
      const nativeRaw = jsonCommand(native, [], input);
      const wasmRaw = await wasmTrace(runtime, rendered.source, rendered.events);
      compare(nativeRaw, wasmRaw, fixture.id, 'native/WASM complete captures');
      const request = reinstateRequest(fixture, nativeRaw.events?.[0]);
      writeFileSync(join(output, fixture.id + '.input.json'), JSON.stringify(request, null, 2) + '\n');
      writeFileSync(join(output, fixture.id + '.cav'), rendered.source);
      const expected = reinstateModelFrame(jsonCommand(lean, [], request), fixture);
      compare(expected, reinstateRuntimeFrame(nativeRaw, fixture), fixture.id, 'native');
      compare(expected, reinstateRuntimeFrame(wasmRaw, fixture), fixture.id, 'WASM');
      reinstateWitnesses.set(fixture.id, { fixture, input, expected });
      const outcome = expected.outcome.code ?? expected.outcome.outcome;
      if (outcome === 'accepted') reinstateAccepted++;
      reinstateOutcomes.add(outcome);
      report.reinstateCases.push({ id: fixture.id, sourceSha256: digest(rendered.source),
        inputSha256: digest(JSON.stringify(request)), events: rendered.events, outcomes: [outcome],
        replay: 'npm run verify:lean-conformance -- --case ' + fixture.id });
    }
    if (!caseId && (!reinstateAccepted || !reinstateOutcomes.has('unobserved_evidence') || !reinstateOutcomes.has('withdrawn_reason'))) {
      throw new InfrastructureFailure('Reinstatement corpus must exercise acceptance and both refusals');
    }
    report.reinstateEvents = { accepted: reinstateAccepted, rejected: reinstateCorpus.length - reinstateAccepted };
    if (caseId) {
      report.status = "passed";
      report.summary = "Case replay passed: " + caseId + "; full-corpus mutation gate was not run.";
      return;
    }
    function semanticMutation(id, fixtureId, runner, actualRaw) {
      const fixture = corpus.find(item => item.id === fixtureId);
      const expected = leanResults.get(fixtureId);
      const actual = runtimeTrace(actualRaw, fixture);
      const difference = verifyMutation(id, expected, actual);
      report.mutations.push({ id, fixtureId, runner, difference });
      return { expected, actual };
    }

    // A genuine compiled Rust mutant drops the same state-read metadata in both
    // lineage and grounds; no output projection or shadow evaluator fabricates it.
    const mutantRoot = stageMutantRuntime(root, output);
    // Each mutant changes exactly one file; every other mutable file is restored first.
    const originals = Object.fromEntries(['reactive_expr.rs', 'reactive.rs', 'reactive_write.rs'].map(file =>
      [file, readFileSync(join(root, 'runtime/src', file), 'utf8')]));
    const mutantTarget = join(root, 'runtime/target/lean-mutants');
    report.runtimeMutations = [];
    function buildMutant(id, variant, file, transform) {
      for (const [name, text] of Object.entries(originals)) writeFileSync(join(mutantRoot, 'src', name), text);
      const mutationFile = join(mutantRoot, 'src', file);
      writeFileSync(mutationFile, transform(originals[file]));
      const recordedSource = join(output, 'mutation-' + variant + '.rs');
      cpSync(mutationFile, recordedSource);
      const receipt = { id, variant, file: 'runtime/src/' + file, originalSha256: digest(originals[file]),
        mutatedSha256: digest(readFileSync(mutationFile)), path: relative(root, recordedSource).replaceAll('\\', '/') };
      run('cargo', ['build', '--locked', '--manifest-path', join(mutantRoot, 'Cargo.toml'),
        '--target-dir', mutantTarget, '--no-default-features', '--example', 'lean_conformance']);
      const mutant = join(mutantTarget, 'debug/examples/lean_conformance' + suffix);
      receipt.executableSha256 = digest(readFileSync(mutant));
      report.runtimeMutations.push(receipt);
      return mutant;
    }
    function compiledMutation(id, variant, transform, witnesses) {
      const mutant = buildMutant(id, variant, 'reactive_expr.rs', transform);
      for (const fixtureId of witnesses) {
        semanticMutation(id, fixtureId, 'compiled Rust mutation / ' + variant,
          jsonCommand(mutant, [], { schema: 'caveat-native-trace/0.1', ...sources.get(fixtureId) }));
      }
    }
    compiledMutation('drop-both-channels', 'drop-eager-a', source => dependencyDropMutation(source), ['eager-cancellation']);
    compiledMutation('branch-condition-loss', 'drop-condition-g', source => dependencyDropMutation(source, 'g'), ['branch-true', 'branch-false']);
    compiledMutation('branch-selected-loss', 'drop-selected-a', source => dependencyDropMutation(source, 'a'), ['branch-true']);
    compiledMutation('branch-selected-loss', 'drop-selected-b', source => dependencyDropMutation(source, 'b'), ['branch-false']);
    compiledMutation('branch-unselected-injection', 'evaluate-unselected', unselectedBranchMutation, ['branch-true', 'branch-false']);
    // A runtime whose late qualification also reached recorded commitments must be caught.
    for (const [id, field] of [['qualify-reaches-commitment-basis', 'basis'], ['qualify-reaches-commitment-records', 'records']]) {
      const mutant = buildMutant(id, 'commitment-' + field, 'reactive.rs', source => commitmentQualificationMutation(source, field));
      for (const fixtureId of ['late-commitment-basis', 'late-guard-evidence']) {
        const fixture = lateCorpus.find(item => item.id === fixtureId);
        const rendered = lateSources.get(fixtureId);
        const raw = jsonCommand(mutant, [], { schema: 'caveat-native-trace/0.1', source: rendered.source, events: rendered.events });
        if (!Array.isArray(raw?.events)) throw new InfrastructureFailure('Malformed mutant trace: ' + fixtureId);
        const { expected, actual } = lateStep(fixture, rendered, [raw.initial, ...raw.events], 0);
        const difference = verifyLateMutation(id, expected, actual, fixture.qualifications[0]);
        report.mutations.push({ id, fixtureId, runner: 'compiled Rust mutation / commitment-' + field, difference });
      }
    }
    // A runtime whose reopening changed the commitment it reopened must be caught.
    for (const [id, field] of [['reopen-drops-retained', 'retained'], ['reopen-drops-cause-caveats', 'cause']]) {
      const mutant = buildMutant(id, 'reopen-' + field, reopenMutationFile(field), source => reopenMutation(source, field));
      for (const fixtureId of ['reopen-retains-caveats', 'reopen-cause-caveats']) {
        const fixture = reopenCorpus.find(item => item.id === fixtureId);
        const rendered = reopenSources.get(fixtureId);
        const raw = jsonCommand(mutant, [], { schema: 'caveat-native-trace/0.1', source: rendered.source, events: rendered.events });
        if (!Array.isArray(raw?.events)) throw new InfrastructureFailure('Malformed mutant trace: ' + fixtureId);
        const { expected, actual } = reopenStep(fixture, rendered, [raw.initial, ...raw.events], 0);
        const difference = verifyReopenMutation(id, expected, actual, fixture.reopenings[0]);
        report.mutations.push({ id, fixtureId, runner: 'compiled Rust mutation / reopen-' + field, difference });
      }
    }
    // The same number with both channels missing the audit is still wrong.
    {
      const id = 'reinstate-drops-reason';
      const fixtureId = 'reinstate-inherit';
      const { fixture, input, expected } = reinstateWitnesses.get(fixtureId);
      const mutant = buildMutant(id, id, 'reactive.rs', reinstateMutation);
      const raw = jsonCommand(mutant, [], input);
      const difference = verifyReinstateMutation(expected, reinstateRuntimeFrame(raw, fixture));
      report.mutations.push({ id, fixtureId, runner: 'compiled Rust mutation / ' + id, difference });
    }
    // Separate source-translation mutations drive the unmodified real runtime.
    const translations = [
      ['skip-guard-loss', 'skipped-guard', source => source.replace('when g != 0', 'when false')],
      ['guard-into-grounds', 'successful-guard', source => source.replace('set x = a;', 'set x = a + g - g;')],
      ['bypass-citation', 'invalid-citation', source => source.replace('because b;', 'because nothing;')],
      ['reorder-observations', 'eager-cancellation', source => source.replace(
        'on seed reveal eg;\non seed reveal ea;', 'on seed reveal ea;\non seed reveal eg;')],
    ];
    for (const [id, fixtureId, mutate] of translations) {
      const original = sources.get(fixtureId);
      const source = mutate(original.source);
      if (source === original.source) throw new InfrastructureFailure('Mutation did not apply: ' + id);
      const changed = { schema: 'caveat-native-trace/0.1', source, events: original.events };
      semanticMutation(id, fixtureId, 'source translation / native', jsonCommand(native, [], changed));
      const wasmChanged = await wasmTrace(runtime, source, original.events);
      semanticMutation(id, fixtureId, 'source translation / WASM', wasmChanged);
      writeFileSync(join(output, id + '.mutant.cav'), source);
    }
    report.status = 'passed';
    report.summary = 'Conformance passed: ' + corpus.length + ' cases, ' + accepted + ' accepted / ' + rejected +
      ' rejected modeled steps; ' + lateCorpus.length + ' late-qualification cases, ' + lateAccepted + ' accepted / ' + lateRejected +
      ' rejected qualification steps; ' + reopenCorpus.length + ' reopening cases, ' + reopenAccepted + ' accepted / ' + reopenRejected +
      ' rejected reopening steps; ' + reinstateCorpus.length + ' reinstatement cases, ' + reinstateAccepted + ' accepted / ' +
      report.reinstateEvents.rejected + ' rejected; native/WASM full captures and continuation agree; ' +
      new Set(report.mutations.map(mutation => mutation.id)).size + ' semantic mutation families detected.';
  } catch (error) {
    report.error = { name: error.constructor.name, message: error.message,
      caseId: error.caseId, runner: error.runner, difference: error.difference };
    throw error;
  } finally {
    let integrityError;
    if (sourceHashes && report.sources) {
      try {
        try { await assertFreshRuntime(root); } catch (error) {
          throw new InfrastructureFailure('WASM build changed during execution: ' + error.message);
        }
        const after = sourceHashes();
        assertSourceHashesUnchanged(report.sources, after);
        report.sourceIntegrity = { checkedAt: new Date().toISOString(), unchanged: true };
      } catch (error) {
        report.sourceIntegrity = { checkedAt: new Date().toISOString(), unchanged: false, message: error.message };
        if (report.status === 'passed') integrityError = error;
        report.status = 'failed';
        report.error ??= { name: error.constructor.name, message: error.message };
      }
    }
    report.finishedAt = new Date().toISOString();
    writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    if (integrityError) throw integrityError;
    if (report.status === 'passed') console.log(report.summary);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && !(args.length === 2 && args[0] === '--case')) {
    console.error('Usage: node scripts/verify-lean-conformance.mjs [--case ID]'); process.exitCode = 1;
  } else {
    verifyConformance({ caseId: args[1] }).catch(error => { console.error(error); process.exitCode = 1; });
  }
}
