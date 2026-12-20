// Why a session is the way it is: every decision with what it rests on and its
// history, every piece of observed evidence with its caveats, and every
// displayed value with the evidence it cites. Pure: it reads a snapshot, and
// the events that produced it, and never runs a program.

import {archiveResolver, archiveHistory} from './archive.mjs';

export const EXPLAIN_SCHEMA = 'caveat-explain/0.1';
export const BRIEF_EXPLAIN_SCHEMA = 'caveat-explain-brief/0.1';

const none = () => ({ evidence: [], caveats: [] });

// Include every persisted/output provenance holder without treating archive
// payloads as live snapshot data. Iterative for deeply nested host objects.
function departureMarkers(snapshot) {
  const pending = [snapshot], seen = new Set(), markers = [];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value.departed)) for (const marker of value.departed) markers.push(marker);
    for (const [key, child] of Object.entries(value)) if (key !== 'departed' && child && typeof child === 'object') pending.push(child);
  }
  return markers;
}

// Departed records (spec/caveat-departure-0.1.md). A record of a windowed
// history is departed when the session no longer holds it: it is below the
// history's oldest live record and not retired. The session holds a reading
// stream's and a renewal's records in their occurrence lists.
function heldRecords(snapshot) {
  const held = new Map();
  const add = (history, id) => {
    const number = Number(id.slice(history.length + 1));
    if (id.startsWith(`${history}@`) && Number.isInteger(number)) (held.get(history) ?? held.set(history, new Set()).get(history)).add(number);
  };
  for (const [name, stream] of Object.entries(snapshot.reading_streams ?? {})) {
    held.set(name, held.get(name) ?? new Set());
    for (const occurrence of stream.occurrences ?? []) add(name, occurrence.id);
  }
  for (const [name, renewal] of Object.entries(snapshot.renewals ?? {})) {
    held.set(name, held.get(name) ?? new Set());
    for (const occurrence of renewal.occurrences ?? []) add(name, occurrence);
  }
  return held;
}

// How many of a history's records from `from` to `through` have departed, or
// null when the snapshot does not hold the history's records.
function departedBetween(held, history, from, through) {
  const records = held.get(history);
  if (!records) return null;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 1 || through < from) return null;
  let count = through - from + 1;
  for (const number of records) if (number >= from && number <= through) count--;
  return count;
}

// "read all 59 of departed witness_cave@1 to @59, the last at #412", or "read
// at least 41 of ...", or the one name when the range is one record
// (spec/caveat-lineage-compaction-0.1.md, "Explain, dependents and the view").
function markerText(marker) {
  const { history, read, from, through, departed_at: at, departed_between: total, records, archive_status: status } = marker;
  if (status === 'complete' && records?.length) return `departed ${records.join(', ')} (${records.length === 1 ? 'at' : 'the last at'} #${at}; archive membership reconstructed)`;
  const unavailable = ' [marker summary; exact archive reconstruction unavailable]';
  if (from === through) return `departed ${history}@${from} (at #${at})${unavailable}`;
  const amount = total === read ? `all ${read}` : `at least ${read}`;
  return `read ${amount} of departed ${history}@${from} to @${through}, the last at #${at}${unavailable}`;
}

// A provenance with each marker given how many records its range holds that
// departed and, from a complete drained provenance graph, its exact members.
function annotate(provenance, held, named = () => null) {
  if (!provenance?.departed?.length) return provenance;
  return {
    ...provenance,
    departed: provenance.departed.map(marker => {
      const total = departedBetween(held, marker.history, marker.from, marker.through);
      const records = named(marker);
      const {records: _oldRecords, archive_status: _oldStatus, ...plain} = marker;
      return {
        ...plain,
        departed_between: total,
        archive_status: records ? 'complete' : 'unavailable',
        ...(records ? { records } : {}),
      };
    }),
  };
}

// The caveats that qualify each piece of observed evidence through a live
// relation. A take-back leaves its `qualifies` relation in the graph, marked
// by a `taken_back` record (spec/caveat-take-back-0.1.md, "Later reads"); for
// each caveat and occurrence, the relations are matched to the records in
// order, so a pair with as many records as relations has no live one (D029).
function caveatsByEvidence(snapshot) {
  const caveats = {};
  const counted = {};
  for (const relation of snapshot.relations ?? []) {
    if (relation.relation === 'qualifies') (counted[relation.to] ??= {})[relation.from] = (counted[relation.to]?.[relation.from] ?? 0) + 1;
  }
  for (const record of snapshot.taken_back ?? []) {
    if (counted[record.evidence]?.[record.caveat]) counted[record.evidence][record.caveat] -= 1;
  }
  for (const [evidence, names] of Object.entries(counted)) {
    const live = Object.entries(names).filter(([, count]) => count > 0).map(([name]) => name);
    if (live.length) caveats[evidence] = live.sort();
  }
  return caveats;
}

// The take-backs recorded against each piece of evidence, in record order.
function takeBacksByEvidence(snapshot) {
  const records = {};
  for (const item of snapshot.taken_back ?? []) {
    (records[item.evidence] ??= []).push({ caveat: item.caveat, sequence: item.sequence, event: item.event, ...agentOf(item) });
  }
  return records;
}

/**
 * A structured explanation of `snapshot`. `events` lists what led to it, in
 * order, as `{event, payload, outcome}` where `outcome` is a dispatch outcome
 * without its snapshot.
 */
// The source a decision journal entry was made under (owner decision D6;
// spec/caveat-save-0.1.md, "Source digest"): the session's SHA-256, or null
// when the entry ran before its lineage recorded one. It identifies the source
// text; it does not authenticate a save or its history.
function sourceAt(snapshot) {
  const digest = snapshot.source_sha256 ?? null;
  const through = snapshot.source_unrecorded_through ?? 0;
  return sequence => (digest !== null && sequence > through ? digest : null);
}

// The accepted event that first observed each occurrence (issue #199), from
// the effects the runtime reported for it: a `reveal` names the evidence
// occurrence it observed, a `sample` the reading it recorded, and a
// `reinstate` the new occurrence. Only events that carry their `sequence`
// and `effects` count; null when none does.
function observers(events, initialSnapshot, reinstatements, changedStances, sinceSequence) {
  if (!events.some(entry => Array.isArray(entry.effects))) return null;
  const prior = new Set(initialSnapshot?.observations);
  for (const { from, relation } of initialSnapshot?.relations ?? []) {
    if (relation === 'supports' || relation === 'opposes') prior.add(from);
  }
  const found = new Map();
  for (const entry of events) {
    if (entry.outcome?.outcome !== 'accepted' || !Array.isArray(entry.effects) || !Number.isSafeInteger(entry.sequence)) continue;
    for (const effect of entry.effects) {
      const id = effect.kind === 'reveal' ? effect.evidence : effect.kind === 'sample' ? effect.id : effect.kind === 'reinstate' ? effect.occurrence : null;
      if (effect.kind === 'reveal') {
        // A later stance still changed in this step. Its sender did not
        // first observe an existing or reinstated occurrence.
        if (changedStances && entry.sequence >= sinceSequence) changedStances.add(id);
        if (prior.has(id) || reinstatements.has(id)) continue;
      }
      if (typeof id === 'string' && !found.has(id)) found.set(id, { sequence: entry.sequence, event: entry.event, ...agentOf(entry), payload: entry.payload ?? {} });
    }
  }
  return found;
}

const unobserved = { sequence: null, event: null, payload: null };

// The agent a record or event names, as a field to spread: none when it names
// none, so a program without agents explains as before
// (spec/caveat-agents-0.1.md).
const agentOf = record => (typeof record?.agent === 'string' ? { agent: record.agent } : {});
// The withdrawn occurrence a reinstatement record stands behind again: `E@k+1`
// reinstates `E@k`, and `E@2` reinstates `E` (spec/caveat-reinstatement-0.1.md).
function reinstatedPredecessor(item) {
  const at = item.occurrence.lastIndexOf('@');
  const n = at > 0 ? Number(item.occurrence.slice(at + 1)) : 0;
  if (!Number.isSafeInteger(n) || n < 2) return null;
  return n === 2 ? item.evidence : `${item.evidence}@${n - 1}`;
}
const by = item => (typeof item?.agent === 'string' ? ` by ${item.agent}` : '');

export function explain(snapshot, events = [], {
  archive = [],
  initialSnapshot,
  laterCaveats = false,
  lineageNotes = false,
  trusted = false,
  brief = false,
  currentOnly = false,
  sinceSequence = undefined,
} = {}) {
  if (currentOnly && !brief) throw new Error('currentOnly requires brief: true');
  if (trusted && brief) throw new Error('trusted cannot be combined with brief: true');
  const qualifiedBy = caveatsByEvidence(snapshot);
  const takenBackBy = takeBacksByEvidence(snapshot);
  const held = heldRecords(snapshot);
  const archivedNames = archiveResolver(snapshot, archive);
  // Withdrawn observations (spec/caveat-withdrawal-0.1.md), by evidence.
  const withdrawals = new Map((snapshot.withdrawals ?? []).map(item =>
    [item.evidence, { because: item.because, sequence: item.sequence, event: item.event, ...agentOf(item) }]));
  // Reinstated observations (spec/caveat-reinstatement-0.1.md), by occurrence and predecessor.
  const reinstatements = new Map();
  const reinstatedAs = new Map();
  for (const item of snapshot.reinstatements ?? []) {
    reinstatements.set(item.occurrence, { because: item.because, sequence: item.sequence, event: item.event, ...agentOf(item) });
    const predecessor = reinstatedPredecessor(item);
    if (predecessor !== null) reinstatedAs.set(predecessor, item.occurrence);
  }
  const changedStances = currentOnly && Number.isSafeInteger(sinceSequence) ? new Set() : undefined;
  const observedBy = observers(events, initialSnapshot, reinstatements, changedStances, sinceSequence);
  // Retired records of windowed histories (spec/caveat-windows-0.1.md): shown
  // as they were, with the sequence at which they retired.
  const retired = snapshot.retired ?? {};
  const retiredAt = id => (Object.hasOwn(retired, id) ? { retired_at: retired[id] } : {});
  const readings = new Map();
  for (const stream of Object.values(snapshot.reading_streams ?? {})) {
    for (const occurrence of stream.occurrences ?? []) readings.set(occurrence.id, occurrence);
  }
  const stances = (snapshot.relations ?? [])
    .filter(relation => relation.relation === 'supports' || relation.relation === 'opposes');
  // Older and stance-only snapshots use edge order. Once neutral observation
  // exists, acquisition order comes from the explicit occurrence ledger. A
  // later stance must not move an earlier neutral observation in that order.
  const relations = snapshot.observations?.length
    ? [...new Set([...snapshot.observations, ...stances.map(item => item.from)])].flatMap(id => {
      const found = stances.filter(item => item.from === id);
      return found.length ? found : [{ from: id, relation: null, to: null }];
    })
    : stances;
  const evidence = relations.map(relation => {
    const reading = readings.get(relation.from);
    return {
      id: relation.from, relation: relation.relation, claim: relation.to,
      value: reading?.value ?? null, sequence: reading?.sequence ?? null, event: reading?.event ?? null,
      ...agentOf(reading),
      caveats: qualifiedBy[relation.from] ?? [],
      ...(takenBackBy[relation.from] ? { taken_back: takenBackBy[relation.from] } : {}),
      withdrawn: withdrawals.get(relation.from) ?? null,
      ...(reinstatements.has(relation.from) ? { reinstated: reinstatements.get(relation.from) } : {}),
      ...(reinstatedAs.has(relation.from) ? { reinstated_as: reinstatedAs.get(relation.from) } : {}),
      ...retiredAt(relation.from),
    };
  });

  const journal = snapshot.decision_journal ?? [];
  const source = sourceAt(snapshot);
  const commitments = new Map((snapshot.commitments ?? []).map(item => [item.action, item]));
  const describe = (id, current, outcome) => {
    const history = journal.filter(entry => entry.commitment === id).map(entry => ({
      change: entry.change, sequence: entry.sequence, event: entry.event, ...agentOf(entry), because: entry.because, caveats: entry.caveats,
      // An outcome's entry says what it was (spec/caveat-outcomes-0.1.md).
      ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
      ...(entry.materialized?.length ? { materialized: entry.materialized } : {}),
      source_sha256: source(entry.sequence),
    }));
    const record = commitments.get(id);
    // The current graph status survives journal retirement and recommitment.
    // An outcome changes no status.
    const reopened = record ? record.open : history.filter(entry => entry.change !== 'resolved').at(-1)?.change === 'reopened';
    const grounds = annotate(snapshot.commitment_grounds?.[id] ?? none(), held,
      archivedNames);
    return {
      id,
      value: snapshot.commitment_bases?.[id]?.value ?? null,
      status: id !== current ? 'superseded' : reopened ? 'reopened' : 'in force',
      grounds,
      lineage: annotate(snapshot.commitment_bases?.[id]?.provenance ?? none(), held,
        archivedNames),
      retained: record?.retained ?? grounds.caveats,
      permission: snapshot.commitment_permissions?.[id] ?? null,
      ...(snapshot.retention_reasons?.[id] ? { retention_reasons: snapshot.retention_reasons[id] } : {}),
      withdrawn: grounds.evidence.filter(name => withdrawals.has(name))
        .map(name => ({ evidence: name, ...withdrawals.get(name) })),
      ...(laterCaveats ? { qualified_since: qualifiedSince(grounds, record?.retained ?? grounds.caveats, qualifiedBy) } : {}),
      ...(observedBy ? { observed_by: grounds.evidence.map(name => ({ evidence: name, ...(observedBy.get(name) ?? unobserved) })) } : {}),
      ...(outcome ? { outcome } : {}),
      // The thresholds its commit named (spec/caveat-thresholds-0.1.md).
      ...(snapshot.commitment_bases?.[id]?.thresholds ? { thresholds: snapshot.commitment_bases[id].thresholds } : {}),
      history,
      ...retiredAt(id),
    };
  };
  // Irreversible series, what they foreclose, and which committed revision
  // forecloses each action (spec/caveat-foreclosure-0.1.md); reversible series
  // that foreclose while their current revision is in force
  // (spec/caveat-foreclosure-0.2.md). All absent for a program that declares
  // none.
  const irreversible = snapshot.irreversible ?? {};
  const reversible = snapshot.forecloses ?? {};
  const inForce = series => {
    const current = snapshot.decision_series?.[series]?.current;
    const revision = snapshot.decision_series?.[series]?.revisions?.find(item => item.id === current);
    return revision && !commitments.get(current)?.open ? revision : undefined;
  };
  const foreclosing = name => [
    ...Object.entries(irreversible)
      .filter(([, actions]) => actions.includes(name))
      .map(([series]) => [series, snapshot.decision_series?.[series]?.revisions?.[0]]),
    ...Object.entries(reversible)
      .filter(([, actions]) => actions.includes(name))
      .map(([series]) => [series, inForce(series)]),
  ]
    .filter(([, revision]) => revision)
    .sort(([a, first], [b, second]) => first.sequence - second.sequence || (a < b ? -1 : a > b ? 1 : 0))
    .map(([, revision]) => revision.id);
  const foreclosure = name => {
    const by = foreclosing(name);
    const forecloses = irreversible[name] ?? reversible[name];
    return {
      ...(Object.hasOwn(irreversible, name) ? { irreversible: true } : {}),
      ...(forecloses?.length ? { forecloses } : {}),
      ...(by.length ? { foreclosed_by: by } : {}),
    };
  };
  const windows = new Set(snapshot.windows ?? []);
  const seriesIds = new Set();
  const decisions = Object.entries(snapshot.decision_series ?? {}).map(([name, series]) => ({
    name,
    limit: series.limit,
    ...(windows.has(name) ? { window: true } : {}),
    current: series.current,
    revisions: notedLineage((series.revisions ?? []).map(revision => {
      seriesIds.add(revision.id);
      return describe(revision.id, series.current, revision.outcome);
    }), lineageNotes),
    ...foreclosure(name),
  }));
  // A plain commit has one current record rather than a declared revision
  // history. Keep its journal and reasons visible without inventing a series.
  for (const { action } of commitments.values()) {
    if (seriesIds.has(action)) continue;
    decisions.push({ name: action, kind: 'plain', limit: 1, current: action,
      revisions: [describe(action, action)], ...foreclosure(action) });
  }

  const displayed = Object.entries(snapshot.bindings ?? {}).flatMap(([target, properties]) =>
    Object.entries(properties).map(([property, value]) => ({
      name: `${target}.${property}`, value, cites: annotate(snapshot.binding_explanations?.[target]?.[property] ?? none(), held, archivedNames),
      ...(snapshot.binding_qualifications?.[target]?.[property]?.departed?.length
        ? {lineage: annotate(snapshot.binding_qualifications[target][property], held, archivedNames)} : {}),
    })));

  const historical = archiveHistory(snapshot, archive, departureMarkers(snapshot));
  const report = { schema: EXPLAIN_SCHEMA, sequence: snapshot.sequence, elapsed: snapshot.elapsed,
    source: { sha256: snapshot.source_sha256 ?? null, unrecorded_through: snapshot.source_unrecorded_through ?? 0 },
    events: events.map(({ sequence: _sequence, effects: _effects, ...entry }) => entry), decisions, evidence, displayed,
    ...(historical ? {archive: historical} : {}),
    ...(trusted ? { trusted: takenOnTrust(decisions, snapshot.symbols ?? [], withdrawals, observedBy) } : {}) };
  if (!brief) return report;
  const notes = new Map();
  for (const [id, occurrence] of readings) {
    if (occurrence?.note !== undefined && occurrence?.note !== null) notes.set(id, occurrence.note);
  }
  return projectBrief(report, { currentOnly, sinceSequence, notes, observed: observedBy }, changedStances);
}

// With `trusted`: the evidence that decisions in force rest on, or that
// could have influenced them, as the host supplied it. The runtime checks
// none of it: not that it is true, not who sent it. Grounds come before
// lineage, each in the order the decisions name it. `observed` is the event
// that first observed it, as in `observed_by`, or null when the events carry
// no effects or none observed it. It adds to the report and changes no other
// part.
function takenOnTrust(decisions, symbols, withdrawals, observedBy) {
  const sources = new Map(symbols.map(symbol => [symbol.name, symbol.source ?? null]));
  const sourceOf = name => sources.get(name) ?? sources.get(name.split('@')[0]) ?? null;
  const items = new Map();
  const note = (name, as, revision) => {
    const item = items.get(name);
    if (item) {
      if (!item.decisions.includes(revision.id)) item.decisions.push(revision.id);
      if (as === 'grounds') item.as = 'grounds';
      return;
    }
    const observed = observedBy?.get(name);
    items.set(name, {
      evidence: name, source: sourceOf(name), as, decisions: [revision.id],
      observed: observed ? { sequence: observed.sequence, event: observed.event, ...agentOf(observed), payload: observed.payload } : null,
      withdrawn: withdrawals.has(name),
    });
  };
  const inForce = decisions.flatMap(series => series.revisions.filter(revision => revision.status === 'in force'));
  for (const revision of inForce) for (const name of revision.grounds.evidence) note(name, 'grounds', revision);
  for (const revision of inForce) {
    for (const name of revision.lineage.evidence) if (!revision.grounds.evidence.includes(name)) note(name, 'lineage', revision);
  }
  return [...items.values()];
}

function formatTrusted(lines, trusted) {
  if (!trusted) return;
  lines.push('', 'Taken on trust');
  if (!trusted.length) { lines.push('  no decision in force rests on evidence'); return; }
  lines.push('  Supplied by the host. Caveat did not check that it is true or who sent it.');
  for (const item of trusted) {
    const source = item.source === null ? '' : ` "${item.source}"`;
    const payload = item.observed?.payload && Object.keys(item.observed.payload).length ? ` ${JSON.stringify(item.observed.payload)}` : '';
    const when = item.observed ? `, observed at #${item.observed.sequence} ${item.observed.event}${by(item.observed)}${payload}` : '';
    const role = item.as === 'grounds' ? 'rests on it' : 'could have been influenced by it';
    const withdrawn = item.withdrawn ? ', since withdrawn' : '';
    lines.push(`  ${item.evidence}${source}${when}${withdrawn}: ${list(item.decisions)} ${item.decisions.length === 1 ? role : role.replace('rests', 'rest')}`);
  }
}

const jsonEqual = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function compactProvenance(provenance) {
  if (!provenance) return undefined;
  const compact = {};
  if (provenance.evidence?.length) compact.evidence = provenance.evidence;
  if (provenance.caveats?.length) compact.caveats = provenance.caveats;
  if (provenance.departed?.length) compact.departed = provenance.departed;
  if (provenance.inherited?.length) compact.inherited = provenance.inherited;
  if (provenance.kept?.length) compact.kept = provenance.kept;
  const keys = Object.keys(compact);
  if (keys.length === 0) return undefined;
  return keys.length === 1 && keys[0] === 'evidence' ? compact.evidence : compact;
}

function compactOutcome(outcome) {
  const { lineage, materialized, because, ...rest } = outcome;
  const out = { ...rest };
  if (because?.length) out.because = because;
  if (materialized?.length) out.materialized = materialized;
  const compactLineage = compactProvenance(lineage);
  if (compactLineage !== undefined && !jsonEqual(compactLineage, because ?? [])) {
    out.lineage = compactLineage;
  }
  return out;
}

function lookupById(records) {
  if (!records || typeof records !== 'object') return () => undefined;
  if (records instanceof Map) return id => records.get(id);
  return id => (Object.hasOwn(records, id) ? records[id] : undefined);
}

function observerLookup(observed, report) {
  const fromReport = new Map();
  for (const series of report.decisions ?? []) {
    for (const rev of series.revisions ?? []) {
      for (const row of rev.observed_by ?? []) {
        if (!row || typeof row.evidence !== 'string' || fromReport.has(row.evidence)) continue;
        if (Number.isSafeInteger(row.sequence) && typeof row.event === 'string') {
          fromReport.set(row.evidence, row);
        }
      }
    }
  }
  const fromOption = lookupById(observed);
  return id => {
    const direct = fromOption(id);
    if (direct && Number.isSafeInteger(direct.sequence) && typeof direct.event === 'string') return direct;
    return fromReport.get(id);
  };
}

/**
 * Compact, opt-in projection of an `ExplainReport` (`caveat-explain-brief/0.1`,
 * from 1.9.0). Drops `observed_by` (preserving the first observing event's
 * `event`, `sequence` and optional `agent` per evidence ID on `evidence[]` when
 * known — not every observation — without repeating payloads and without
 * inventing them after a save restore), repeated
 * `source_sha256` on journal entries matching the top-level digest, nested
 * `outcome.schema`, accepted event outcomes, empty/null defaults, and `lineage`
 * equal to `grounds`. With `currentOnly`, keeps only each series's current
 * revision (plus any revision changed at or after `sinceSequence`) and the
 * transitively referenced evidence.
 */
export function briefExplanation(report, options) {
  return projectBrief(report, options);
}

function projectBrief(report, {
  currentOnly = false,
  sinceSequence = undefined,
  notes = undefined,
  observed = undefined,
} = {}, changedStances) {
  const topSourceSha = report.source?.sha256 ?? null;
  const hasSince = Number.isSafeInteger(sinceSequence);
  const out = {
    schema: BRIEF_EXPLAIN_SCHEMA,
    sequence: report.sequence,
    ...(report.elapsed ? { elapsed: report.elapsed } : {}),
    ...(topSourceSha !== null ? { source_sha256: topSourceSha } : {}),
    ...(report.source?.unrecorded_through ? { unrecorded_through: report.source.unrecorded_through } : {}),
    ...(currentOnly ? { current_only: true } : {}),
  };

  if (report.events?.length) {
    out.events = report.events.map(entry => {
      const item = { event: entry.event };
      if (entry.agent !== undefined) item.agent = entry.agent;
      if (entry.payload !== undefined && entry.payload !== null
        && (typeof entry.payload !== 'object' || Array.isArray(entry.payload) || Object.keys(entry.payload).length > 0)) {
        item.payload = entry.payload;
      }
      if (entry.outcome?.outcome !== 'accepted') {
        const { schema: _schema, ...rest } = entry.outcome ?? {};
        item.outcome = rest;
      }
      return item;
    });
  }

  out.decisions = (report.decisions ?? []).map(series => {
    const allRevisions = (series.revisions ?? []).map(rev => {
      const item = { id: rev.id, status: rev.status };
      if (rev.value !== null && rev.value !== undefined) item.value = rev.value;
      const grounds = compactProvenance(rev.grounds);
      const lineage = compactProvenance(rev.lineage);
      if (grounds !== undefined) item.grounds = grounds;
      if (lineage !== undefined && !jsonEqual(lineage, grounds)) item.lineage = lineage;
      if (rev.retained?.length) item.retained = rev.retained;
      if (rev.permission) item.permission = rev.permission;
      if (rev.retention_reasons && Object.keys(rev.retention_reasons).length) item.retention_reasons = rev.retention_reasons;
      if (rev.withdrawn?.length) item.withdrawn = rev.withdrawn.map(entry => entry.evidence);
      if (rev.qualified_since?.length) item.qualified_since = rev.qualified_since;
      if (rev.lineage_from?.length) item.lineage_from = rev.lineage_from;
      if (rev.outcome) item.outcome = compactOutcome(rev.outcome);
      if (rev.thresholds) item.thresholds = rev.thresholds;
      item.history = (rev.history ?? []).map(entry => {
        const row = { change: entry.change, sequence: entry.sequence, event: entry.event };
        if (entry.agent !== undefined) row.agent = entry.agent;
        if (entry.because?.length) row.because = entry.because;
        if (entry.caveats?.length) row.caveats = entry.caveats;
        if (entry.outcome !== undefined && entry.outcome !== null) row.outcome = entry.outcome;
        if (entry.materialized?.length) row.materialized = entry.materialized;
        if (entry.source_sha256 !== topSourceSha) row.source_sha256 = entry.source_sha256;
        return row;
      });
      if (rev.retired_at !== undefined) item.retired_at = rev.retired_at;
      return item;
    });

    const revisions = currentOnly
      ? allRevisions.filter(rev => rev.id === series.current || (hasSince && rev.history.some(entry => entry.sequence >= sinceSequence)))
      : allRevisions;

    const item = {
      name: series.name,
      ...(series.kind !== undefined ? { kind: series.kind } : {}),
      limit: series.limit,
      ...(series.window ? { window: true } : {}),
      ...(series.current !== null && series.current !== undefined ? { current: series.current } : {}),
      ...(revisions.length < allRevisions.length ? { total_revisions: allRevisions.length } : {}),
      revisions,
      ...(series.irreversible ? { irreversible: true } : {}),
      ...(series.forecloses?.length ? { forecloses: series.forecloses } : {}),
      ...(series.foreclosed_by?.length ? { foreclosed_by: series.foreclosed_by } : {}),
    };
    return item;
  });

  const getNote = lookupById(notes);
  const getObserver = observerLookup(observed, report);
  const allEvidence = (report.evidence ?? []).map(entry => {
    const item = { id: entry.id };
    if (entry.relation !== null && entry.relation !== undefined) {
      item.relation = entry.relation;
      item.claim = entry.claim;
    }
    if (entry.value !== null && entry.value !== undefined) item.value = entry.value;
    const note = getNote(entry.id);
    if (note !== undefined && note !== null) item.note = note;
    const needsObserver = (entry.sequence === null || entry.sequence === undefined)
      && (entry.event === null || entry.event === undefined);
    const obs = needsObserver ? (entry.reinstated ?? getObserver(entry.id)) : undefined;
    const sequence = entry.sequence ?? obs?.sequence ?? null;
    const event = entry.event ?? obs?.event ?? null;
    if (sequence !== null && sequence !== undefined) item.sequence = sequence;
    if (event !== null && event !== undefined) item.event = event;
    const agent = entry.agent !== undefined ? entry.agent : obs?.agent;
    if (typeof agent === 'string') item.agent = agent;
    if (entry.caveats?.length) item.caveats = entry.caveats;
    if (entry.taken_back?.length) item.taken_back = entry.taken_back;
    if (entry.withdrawn) item.withdrawn = entry.withdrawn;
    if (entry.reinstated) item.reinstated = entry.reinstated;
    if (entry.reinstated_as) item.reinstated_as = entry.reinstated_as;
    if (entry.retired_at !== undefined) item.retired_at = entry.retired_at;
    return item;
  });

  out.displayed = (report.displayed ?? []).map(entry => {
    const item = { name: entry.name, value: entry.value };
    const cites = compactProvenance(entry.cites);
    const lineage = compactProvenance(entry.lineage);
    if (cites !== undefined) item.cites = cites;
    if (lineage !== undefined && !jsonEqual(lineage, cites)) item.lineage = lineage;
    return item;
  });

  if (currentOnly) {
    const kept = new Set(changedStances);
    const addProv = value => {
      if (!value) return;
      if (Array.isArray(value)) for (const id of value) kept.add(id);
      else if (Array.isArray(value.evidence)) for (const id of value.evidence) kept.add(id);
    };
    for (const series of out.decisions) {
      for (const rev of series.revisions) {
        addProv(rev.grounds);
        addProv(rev.lineage);
        for (const id of rev.withdrawn ?? []) kept.add(id);
        for (const row of rev.history) for (const id of row.because ?? []) kept.add(id);
        if (rev.outcome) {
          for (const id of rev.outcome.because ?? []) kept.add(id);
          addProv(rev.outcome.lineage);
        }
        if (rev.retention_reasons) for (const id of Object.values(rev.retention_reasons)) kept.add(id);
        for (const row of rev.qualified_since ?? []) kept.add(row.evidence);
        for (const row of rev.lineage_from ?? []) kept.add(row.evidence);
      }
    }
    for (const entry of out.displayed) {
      addProv(entry.cites);
      addProv(entry.lineage);
    }
    if (hasSince) {
      for (const entry of allEvidence) {
        if ((entry.sequence !== undefined && entry.sequence >= sinceSequence)
          || (entry.withdrawn?.sequence !== undefined && entry.withdrawn.sequence >= sinceSequence)
          || (entry.reinstated?.sequence !== undefined && entry.reinstated.sequence >= sinceSequence)) {
          kept.add(entry.id);
        }
      }
    }
    const relatedById = new Map();
    for (const entry of allEvidence) {
      const refs = [];
      if (entry.withdrawn?.because) refs.push(entry.withdrawn.because);
      if (entry.reinstated?.because) refs.push(entry.reinstated.because);
      if (entry.reinstated_as) refs.push(entry.reinstated_as);
      if (refs.length) relatedById.set(entry.id, refs);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of [...kept]) {
        for (const ref of relatedById.get(id) ?? []) {
          if (!kept.has(ref)) {
            kept.add(ref);
            changed = true;
          }
        }
      }
    }
    out.evidence = allEvidence.filter(entry => kept.has(entry.id));
    if (out.evidence.length < allEvidence.length) out.total_evidence = allEvidence.length;
  } else {
    out.evidence = allEvidence;
  }

  if (report.archive) out.archive = report.archive;
  return out;
}

// A difference from the whole revision's frozen/retained caveat set, not a
// per-occurrence qualification history. A name held through another ground
// or explicit retention is excluded. Only live snapshot relations contribute:
// a take-back removes a name, and archives do not make departed relations live.
// The record stays frozen (D015); `withdrawn` has its own report.
function qualifiedSince(grounds, recorded, qualifiedBy) {
  const held = new Set([...grounds.caveats, ...recorded]);
  return grounds.evidence.flatMap(name => {
    const caveats = (qualifiedBy[name] ?? []).filter(caveat => caveat !== 'withdrawn' && !held.has(caveat));
    return caveats.length ? [{ evidence: name, caveats }] : [];
  });
}

// With `lineageNotes`: a revision after a reopening holds its predecessor's
// basis and the evidence that reopened it in its lineage
// (spec/caveat-reactive-0.5.md), so evidence the new decision never used can
// be listed as something that could have influenced it. Each such name is
// noted with the previous revision: what it rested on, why it was reopened,
// or what could have influenced it.
function notedLineage(revisions, lineageNotes) {
  if (!lineageNotes) return revisions;
  return revisions.map((revision, index) => {
    const previous = revisions[index - 1];
    if (!previous) return { ...revision, lineage_from: [] };
    const also = revision.lineage.evidence.filter(name => !revision.grounds.evidence.includes(name));
    const lineage_from = also.flatMap(name => {
      if (previous.grounds.evidence.includes(name)) return [{ evidence: name, revision: previous.id, as: 'grounds' }];
      if (previous.history.some(entry => entry.change === 'reopened' && entry.because.includes(name))) {
        return [{ evidence: name, revision: previous.id, as: 'reopening' }];
      }
      if (previous.lineage.evidence.includes(name)) return [{ evidence: name, revision: previous.id, as: 'lineage' }];
      return [];
    });
    return { ...revision, lineage_from };
  });
}

const list = values => (values.length ? values.join(', ') : 'nothing');
const withdrawnNote = ({ sequence, because }) => `withdrawn at #${sequence} because ${because}`;
const reinstatedNote = ({ sequence, because }) => `reinstated at #${sequence} because ${because}`;
const retiredNote = item => (item.retired_at === undefined ? '' : `  retired at #${item.retired_at}`);
const withCaveats = ({ evidence, caveats, departed = [] }) => {
  const names = [...evidence, ...departed.map(markerText)];
  return `${list(names)}${caveats.length ? ` (caveats: ${caveats.join(', ')})` : ''}`;
};
const show = value => (typeof value === 'string' ? JSON.stringify(value) : String(value));
// The caveats in `names` that a qualification edge places on one of the
// `evidence` observations. A caveat both carried and authored is shown as
// carried; one whose edge was taken back after the commit is shown as retained.
const carriedBy = (report, evidence, names) => {
  const qualifying = new Set(report.evidence.filter(item => evidence.includes(item.id))
    .flatMap(item => [...(item.caveats ?? []), ...(item.taken_back ?? []).map(record => record.caveat)]));
  return names.filter(name => qualifying.has(name));
};
// A take-back record, as explain shows one beside its evidence (D029).
const takenBackNote = record => `${record.caveat} taken back at #${record.sequence} ${record.event}${by(record)}`;

function formatArchive(lines, archive) {
  if (!archive) return;
  lines.push('', 'Archived history (provided records and their referenced closure; not authenticated or proven exhaustive)');
  for (const row of archive.records) {
    if (row.status !== 'complete') {
      lines.push(`  ${row.record}: archive reconstruction unavailable (${list(row.unresolved)})`);
      continue;
    }
    const entry = row.entry;
    lines.push(`  ${row.record}: retired at #${entry.retired_at}, departed at #${entry.departed_at}; supplied referenced closure complete`);
    if (entry.reading) lines.push(`    archived value ${show(entry.reading.value)} (#${entry.reading.sequence} ${entry.reading.event})`);
    if (entry.decision) {
      const { revision, basis, grounds, permission } = entry.decision;
      const value = basis.value === null || basis.value === undefined ? '' : ` = ${show(basis.value)}`;
      lines.push(`    archived decision${value} (#${revision.sequence} ${revision.event}); based on ${withCaveats(grounds)}`);
      if (permission) {
        const { grant, scope, caveats } = permission;
        const checked = scope ? ` for ${show(scope.required)}` : '';
        lines.push(`    permitted by ${grant}${checked}${caveats?.length ? ` (caveats: ${caveats.join(', ')})` : ''}`);
      }
      if (revision.outcome) {
        const { value: outcomeValue, because, sequence, event, materialized } = revision.outcome;
        const mat = materialized?.length ? `; materialized: ${list(materialized)}` : '';
        lines.push(`    outcome = ${show(outcomeValue)} because ${list(because)} (#${sequence} ${event})${mat}`);
      }
    }
    if (entry.withdrawal) lines.push(`    ${withdrawnNote(entry.withdrawal)} during ${entry.withdrawal.event}`);
    if (entry.reinstatement) lines.push(`    ${reinstatedNote(entry.reinstatement)} during ${entry.reinstatement.event}`);
    if (row.dependencies.length) lines.push(`    references ${list(row.dependencies)}`);
  }
  for (const name of archive.unresolved) lines.push(`  ${name}: archive reconstruction unavailable`);
  for (const relation of archive.relations) lines.push(`  archived relation: ${relation.from} ${relation.relation} ${relation.to}`);
}

function outcomeText(outcome) {
  if (outcome.outcome === 'accepted') return 'accepted';
  if (outcome.outcome === 'fatal') return `failed: ${outcome.message}`;
  const code = outcome.code && outcome.code !== 'reject' ? `/${outcome.code}` : '';
  return `refused (${outcome.origin}${code}): ${outcome.message}`;
}

/** The explanation as text for a person. `title` names the program. */
export function formatExplanation(report, title = 'the program') {
  const count = report.events.length;
  const lines = [`${title} after ${count} event${count === 1 ? '' : 's'} (sequence ${report.sequence}${report.elapsed ? `, elapsed ${report.elapsed}` : ''})`];
  if (count) {
    lines.push('', 'Events');
    // The list counts every event; `#N` below counts accepted ones, the
    // session's sequence. Where the two differ, as after a refusal, an
    // accepted row names its `#N`.
    let sequence = report.sequence - report.events.filter(entry => entry.outcome.outcome === 'accepted').length;
    report.events.forEach((entry, index) => {
      const payload = entry.payload && Object.keys(entry.payload).length ? ` ${JSON.stringify(entry.payload)}` : '';
      const accepted = entry.outcome.outcome === 'accepted';
      if (accepted) sequence += 1;
      const as = accepted && sequence !== index + 1 ? ` as #${sequence}` : '';
      lines.push(`  ${String(index + 1).padStart(3)}  ${entry.event}${by(entry)}${payload}  ${outcomeText(entry.outcome)}${as}`);
    });
  }
  lines.push('', 'Decisions');
  const source = report.source ?? { sha256: null, unrecorded_through: 0 };
  const changed = report.decisions.some(series => series.revisions.some(revision => revision.history.length));
  if (changed && source.sha256 !== null) {
    lines.push(`  made under source sha256:${source.sha256}`);
    if (source.unrecorded_through > 0) lines.push(`  source not recorded for events through #${source.unrecorded_through}`);
  }
  if (!report.decisions.length) lines.push('  none declared');
  // Each observation is described once, at the first revision that rests on
  // it; later revisions name it in their grounds. Repeating it under every
  // revision made the text grow with grounds times revisions
  // (docs/TOKEN_COST.md, "Reading a record later").
  const described = new Set();
  for (const series of report.decisions) {
    lines.push((series.kind === 'plain' ? `  ${series.name}: plain commitment`
      : series.window ? `  ${series.name}: ${series.revisions.length} held (window ${series.limit})`
      : `  ${series.name}: ${series.revisions.length} of at most ${series.limit}`)
      + (series.irreversible ? ', irreversible' : '')
      + (series.forecloses?.length ? `, forecloses ${series.forecloses.join(', ')}` : '')
      + (series.foreclosed_by?.length ? `, foreclosed by ${series.foreclosed_by.join(', ')}` : ''));
    for (const revision of series.revisions) {
      lines.push(`    ${revision.id} = ${show(revision.value)}  ${revision.status}${retiredNote(revision)}`);
      // The commit record unions the caveats its grounds carried with those the
      // author retained (spec/caveat-reactive-0.3.md). Show a caveat that a
      // grounds observation carries beside the grounds, and list under
      // `retaining:` only the grounds caveats no grounds observation carries.
      // A revision after a reopening also holds its predecessor's basis and
      // reopening witness, which its grounds exclude (spec/caveat-reactive-0.5.md,
      // spec/caveat-explanations-0.2.md "Grounds of a commitment"); show those
      // caveats apart, as lineage.
      const retained = revision.retained ?? revision.grounds.caveats;
      const carried = carriedBy(report, revision.grounds.evidence, revision.grounds.caveats);
      lines.push(`      based on ${withCaveats({ ...revision.grounds, caveats: carried })}`);
      if (revision.thresholds) {
        lines.push(`      thresholds: ${Object.entries(revision.thresholds).map(([name, value]) => `${name} = ${show(value)}`).join(', ')}`);
      }
      for (const item of revision.observed_by ?? []) {
        if (described.has(item.evidence)) continue;
        described.add(item.evidence);
        if (item.sequence === null) { lines.push(`      ${item.evidence}: observed before these events`); continue; }
        const payload = item.payload && Object.keys(item.payload).length ? ` ${JSON.stringify(item.payload)}` : '';
        lines.push(`      ${item.evidence}: observed at #${item.sequence} ${item.event}${by(item)}${payload}`);
      }
      // A caveat retained with a reason is listed with it even when grounds
      // evidence also carries it (spec/caveat-retention-reasons-0.1.md).
      const reasons = revision.retention_reasons ?? {};
      const authored = revision.grounds.caveats.filter(name => !carried.includes(name) || reasons[name]);
      if (authored.length) {
        lines.push(`      retaining: ${list(authored.map(name => (reasons[name] ? `${name} because ${reasons[name]}` : name)))}`);
      }
      const inherited = retained.filter(name => !revision.grounds.caveats.includes(name));
      if (inherited.length) lines.push(`      also carrying, through its lineage: ${list(inherited)}`);
      for (const item of revision.withdrawn ?? []) lines.push(`      ${item.evidence} has since been ${withdrawnNote(item)}`);
      for (const item of revision.qualified_since ?? []) lines.push(`      ${item.evidence} now carries ${list(item.caveats)}, absent from this record`);
      if (revision.permission) {
        const { grant, scope, caveats } = revision.permission;
        const checked = scope ? ` for ${show(scope.required)}` : '';
        lines.push(`      permitted by ${grant}${checked}${caveats?.length ? ` (caveats: ${caveats.join(', ')})` : ''}`);
        const revoked = report.evidence.find(item => item.id === grant)?.withdrawn;
        if (revoked) lines.push(`      ${grant} has since been ${withdrawnNote(revoked)}`);
      }
      const also = revision.lineage.evidence.filter(name => !revision.grounds.evidence.includes(name));
      const markerIdentity = marker => JSON.stringify([marker.history, marker.read, marker.from, marker.through, marker.departed_at, marker.archive_ref, marker.records]);
      const inGrounds = new Set((revision.grounds.departed ?? []).map(markerIdentity));
      const alsoDeparted = (revision.lineage.departed ?? [])
        .filter(marker => !inGrounds.has(markerIdentity(marker)));
      if (also.length || alsoDeparted.length) {
        const noted = new Map((revision.lineage_from ?? []).map(item => [item.evidence, item]));
        const named = also.map(name => {
          const from = noted.get(name);
          if (!from) return name;
          if (from.as === 'grounds') return `${name} (${from.revision} rested on it)`;
          if (from.as === 'reopening') return `${name} (it reopened ${from.revision})`;
          return `${name} (it could have influenced ${from.revision})`;
        });
        lines.push(`      could also have been influenced by ${list([...named, ...alsoDeparted.map(markerText)])}`);
      }
      for (const entry of revision.history) {
        const committed = entry.change === 'committed';
        const caveats = committed ? carriedBy(report, entry.because, entry.caveats) : entry.caveats;
        const kept = committed ? entry.caveats.filter(name => !caveats.includes(name)) : [];
        const retaining = kept.length ? `; retaining: ${list(kept)}` : '';
        const unrecorded = entry.source_sha256 === null ? '  (source not recorded)' : '';
        const resolved = entry.outcome === undefined ? '' : ` = ${show(entry.outcome)}`;
        const materialized = entry.materialized?.length ? `; materialized: ${list(entry.materialized)}` : '';
        lines.push(`      #${entry.sequence} ${entry.event}${by(entry)}: ${entry.change}${resolved} because ${withCaveats({ evidence: entry.because, caveats })}${retaining}${materialized}${unrecorded}`);
      }
    }
  }
  lines.push('', 'Evidence');
  if (!report.evidence.length) lines.push('  none observed');
  for (const item of report.evidence) {
    const value = item.value === null ? '' : ` = ${show(item.value)}`;
    const when = item.sequence === null ? '' : `  (#${item.sequence} ${item.event}${by(item)})`;
    const withdrawn = item.withdrawn ? `  ${withdrawnNote(item.withdrawn)}` : '';
    const reinstated = item.reinstated ? `  ${reinstatedNote(item.reinstated)}` : '';
    const stance = item.relation === null ? 'observed (no stance)' : `${item.relation} ${item.claim}`;
    lines.push(`  ${item.id}${value} ${stance}${when}${item.caveats.length ? `  caveats: ${item.caveats.join(', ')}` : ''}${reinstated}${withdrawn}${retiredNote(item)}`);
    for (const record of item.taken_back ?? []) lines.push(`    ${takenBackNote(record)}`);
  }
  lines.push('', 'Displayed');
  if (!report.displayed.length) lines.push('  nothing bound');
  for (const item of report.displayed) {
    const cited = item.cites.evidence.length || item.cites.caveats.length || item.cites.departed?.length;
    lines.push(`  ${item.name} = ${show(item.value)}${cited ? `  because ${withCaveats(item.cites)}` : ''}`);
    if (item.lineage && JSON.stringify(item.lineage) !== JSON.stringify(item.cites)) {
      lines.push(`    could have been influenced by ${withCaveats(item.lineage)}`);
    }
  }
  formatArchive(lines, report.archive);
  formatTrusted(lines, report.trusted);
  return lines.join('\n');
}

export const DEPENDENTS_SCHEMA = 'caveat-dependents/0.1';

// What a subject stands for. A caveat stands for itself. Evidence stands for
// itself and its occurrences (NAME@1, NAME@2, ...); a reading stream, and the
// evidence a stream reads from, stand for the stream's readings. Null when the
// program declares no such evidence, stream or caveat.
function resolveSubject(snapshot, subject) {
  const kinds = new Map((snapshot.symbols ?? []).map(symbol => [symbol.name, symbol.kind]));
  if (kinds.get(subject) === 'caveat') return { kind: 'caveat', ids: new Set([subject]) };
  const streams = snapshot.reading_streams ?? {};
  const known = kinds.get(subject) === 'evidence' || Object.hasOwn(streams, subject)
    || Object.values(streams).some(stream => stream.template === subject);
  if (!known) return null;
  const ids = new Set();
  for (const [name, kind] of kinds) {
    const suffix = name.startsWith(`${subject}@`) ? name.slice(subject.length + 1) : null;
    if (kind === 'evidence' && (name === subject || (suffix && /^\d+$/.test(suffix)))) ids.add(name);
  }
  for (const [name, stream] of Object.entries(streams)) {
    if (name === subject || stream.template === subject) for (const reading of stream.occurrences ?? []) ids.add(reading.id);
  }
  const histories = new Set(Object.entries(streams)
    .filter(([name, stream]) => name === subject || stream.template === subject).map(([name]) => name));
  if (Object.hasOwn(snapshot.renewals ?? {}, subject)) histories.add(subject);
  return { kind: 'evidence', ids, histories };
}

// The history and number of `subject` when it names a departed record of a
// windowed history: an allocated ordinal the session no longer holds. Older
// pinned records may surround a departed gap, so use the newest ordinal.
function departedSubject(snapshot, subject) {
  const at = subject.lastIndexOf('@');
  if (at < 1) return null;
  const history = subject.slice(0, at);
  const ordinal = subject.slice(at + 1);
  const number = Number(ordinal);
  if (!Number.isSafeInteger(number) || number < 1 || ordinal !== String(number)) return null;
  const windows = new Set(snapshot.windows ?? []);
  if (!windows.has(history)) return null;
  const records = heldRecords(snapshot).get(history);
  if (!records || records.has(number) || Object.hasOwn(snapshot.retired ?? {}, subject)) return null;
  // The first renewal occurrence keeps the declared name, never NAME@1.
  if (number === 1 && Object.hasOwn(snapshot.renewals ?? {}, history)) return null;
  let newest = 0;
  for (const held of records) newest = Math.max(newest, held);
  return number < newest ? { history, number } : null;
}

/**
 * Everything in `snapshot` that rests on `subject`, which names evidence, a
 * reading stream or a caveat: the decisions and values based on it or that it
 * could have influenced, the decision changes it caused, and the displayed
 * values that cite it or could have been influenced by it. The reverse of
 * `explain`. Throws an Error when the program declares no such name.
 */
export function dependents(snapshot, subject, {archive = []} = {}) {
  const departedRecord = departedSubject(snapshot, subject);
  const resolved = departedRecord ? { kind: 'evidence', ids: new Set() } : resolveSubject(snapshot, subject);
  if (!resolved) throw new Error(`${subject} is not evidence, a reading stream or a caveat in this program`);
  // A departed record no longer appears among the live evidence names. A
  // complete archived graph establishes membership; an unresolved covering
  // range says only that the value may rest on it.
  const reconstruct = archiveResolver(snapshot, archive);
  const covering = provenance => (provenance?.departed ?? []).filter(marker => departedRecord
    ? marker.history === departedRecord.history && marker.from <= departedRecord.number && departedRecord.number <= marker.through
    : resolved.histories?.has(marker.history));
  const via = provenance => {
    const names = resolved.kind === 'caveat' ? provenance?.caveats : provenance?.evidence;
    const exact = (names ?? []).filter(name => resolved.ids.has(name));
    for (const marker of covering(provenance)) {
      const records = reconstruct(marker);
      if (departedRecord) {
        if (records?.includes(subject)) exact.push(subject);
      } else if (records) for (const record of records) exact.push(record);
    }
    return [...new Set(exact)];
  };
  const basis = (primary, primaryLabel, lineage) => {
    const direct = via(primary);
    if (direct.length) return { basis: primaryLabel, via: direct };
    const possible = via(lineage);
    if (possible.length) return { basis: 'lineage', via: possible };
    return [...covering(primary), ...covering(lineage)].some(marker => reconstruct(marker) === null)
      ? { basis: 'may rest on', via: [subject] } : null;
  };

  // Report only withdrawals associated with this query. A caveat selects the
  // evidence it actually qualifies, not every withdrawn input in a value.
  // The evidence a subject caveat qualifies through a live relation; one taken
  // back is listed under `taken_back` instead (D029).
  const withdrawalIds = resolved.kind === 'caveat'
    ? new Set(Object.entries(caveatsByEvidence(snapshot))
      .filter(([, names]) => names.includes(subject)).map(([evidence]) => evidence))
    : resolved.ids;
  const withdrawals = (snapshot.withdrawals ?? [])
    .filter(item => withdrawalIds.has(item.evidence))
    .map(item => ({ evidence: item.evidence, because: item.because, sequence: item.sequence, event: item.event, ...agentOf(item) }));
  // Reverse the reason edge as well as showing withdrawals of the subject.
  // An extra retained caveat never fabricates an evidence qualification.
  const reasonIds = resolved.kind === 'caveat' ? withdrawalIds : resolved.ids;
  const reasonForWithdrawals = (snapshot.withdrawals ?? [])
    .filter(item => reasonIds.has(item.because))
    .map(item => ({ evidence: item.evidence, because: item.because, sequence: item.sequence, event: item.event, ...agentOf(item) }));
  const claims = (snapshot.relations ?? [])
    .filter(item => reasonIds.has(item.from) && ['supports', 'opposes'].includes(item.relation))
    .map(({ from, relation, to }) => ({ evidence: from, relation, claim: to }));
  // The take-backs of the subject caveat, or of a caveat on the subject
  // evidence (spec/caveat-take-back-0.1.md; D029).
  const takenBack = (snapshot.taken_back ?? [])
    .filter(item => (resolved.kind === 'caveat' ? item.caveat === subject : resolved.ids.has(item.evidence)))
    .map(item => ({ evidence: item.evidence, caveat: item.caveat, sequence: item.sequence, event: item.event, ...agentOf(item) }));
  const mapReinstatement = item => ({ evidence: item.evidence, occurrence: item.occurrence, because: item.because, sequence: item.sequence, event: item.event, ...agentOf(item) });
  const reinstatements = (snapshot.reinstatements ?? []).filter(item => withdrawalIds.has(item.occurrence)).map(mapReinstatement);
  const reasonForReinstatements = (snapshot.reinstatements ?? []).filter(item => reasonIds.has(item.because)).map(mapReinstatement);
  const withdrawnVia = (found, provenance) => {
    const ids = new Set(resolved.kind === 'caveat' ? provenance?.evidence ?? [] : found.via);
    return withdrawals.filter(item => ids.has(item.evidence));
  };

  // `via` above resolves each marker using this query's archive. Describing
  // current decisions needs no second full historical archive reconstruction.
  const decisions = explain(snapshot).decisions.flatMap(series => series.revisions.flatMap(revision => {
    // A grant is in the lineage, but its role is permission.
    const grant = revision.permission?.grant;
    const permitted = resolved.kind === 'evidence' && grant && resolved.ids.has(grant) && !via(revision.grounds).length;
    const retained = resolved.kind === 'caveat' && (revision.retained ?? []).includes(subject);
    // A caveat the commitment retains but its grounds do not carry reached it
    // through its lineage: a predecessor's basis or a guard's read (D029).
    const kept = retained && !(revision.grounds.caveats ?? []).includes(subject);
    const found = kept ? { basis: 'kept', via: [subject] } : retained ? { basis: 'retained', via: [subject] }
      : permitted ? { basis: 'permission', via: [grant] } : basis(revision.grounds, 'grounds', revision.lineage);
    return found ? [{ id: revision.id, value: revision.value, status: revision.status, ...found,
      withdrawn: withdrawnVia(found, found.basis === 'grounds' ? revision.grounds : revision.lineage) }] : [];
  }));
  const source = sourceAt(snapshot);
  const changes = (snapshot.decision_journal ?? []).flatMap(entry => {
    const names = resolved.kind === 'caveat' ? entry.caveats : entry.because;
    const found = (names ?? []).filter(name => resolved.ids.has(name));
    return found.length ? [{ sequence: entry.sequence, event: entry.event, ...agentOf(entry), commitment: entry.commitment, change: entry.change, via: found,
      withdrawn: withdrawnVia({ via: found }, { evidence: entry.because }), source_sha256: source(entry.sequence) }] : [];
  });
  const values = Object.entries(snapshot.qualified_values ?? {}).flatMap(([name, value]) => {
    const found = basis(snapshot.value_grounds?.[name], 'grounds', value.provenance);
    return found ? [{ name, value: value.value, ...found,
      withdrawn: withdrawnVia(found, found.basis === 'grounds' ? snapshot.value_grounds?.[name] : value.provenance) }] : [];
  });
  const displayed = Object.entries(snapshot.bindings ?? {}).flatMap(([target, properties]) =>
    Object.entries(properties).flatMap(([property, value]) => {
      const found = basis(snapshot.binding_explanations?.[target]?.[property], 'cites',
        snapshot.binding_qualifications?.[target]?.[property]);
      return found ? [{ name: `${target}.${property}`, value, ...found,
        withdrawn: withdrawnVia(found, found.basis === 'cites' ? snapshot.binding_explanations?.[target]?.[property]
          : snapshot.binding_qualifications?.[target]?.[property]) }] : [];
    }));

  // Retired records the subject stands for: what still cites them is why
  // they are still here (spec/caveat-windows-0.1.md).
  const retired = Object.entries(snapshot.retired ?? {})
    .filter(([record]) => resolved.ids.has(record))
    .map(([record, sequence]) => ({ record, sequence }));
  const required = departureMarkers(snapshot).filter(marker => departedRecord
    ? marker.history === departedRecord.history && marker.from <= departedRecord.number && departedRecord.number <= marker.through
    : resolved.histories?.has(marker.history));
  if (departedRecord) required.push(subject);
  const historical = archiveHistory(snapshot, archive, required,
    {kind: resolved.kind, names: new Set([...resolved.ids, ...(departedRecord ? [subject] : [])]), histories: resolved.histories});
  return {
    schema: DEPENDENTS_SCHEMA, subject, kind: resolved.kind, sequence: snapshot.sequence,
    ...(departedRecord ? { departed: true } : {}),
    ...(retired.length ? { retired } : {}),
    withdrawals, reasonForWithdrawals, claims,
    ...(takenBack.length ? { taken_back: takenBack } : {}),
    ...(reinstatements.length ? { reinstatements } : {}),
    ...(reasonForReinstatements.length ? { reasonForReinstatements } : {}),
    decisions, changes, values, displayed,
    ...(historical ? {archive: historical} : {}),
  };
}

/** The dependents report as text for a person. `title` names the program. */
export function formatDependents(report, title = 'the program', events = 0) {
  const through = names => (report.kind === 'caveat' ? `caveat ${list(names)}` : list(names));
  const label = { retained: 'retaining:', kept: 'carrying through its lineage:', grounds: 'based on', cites: 'cites', permission: 'permitted by', lineage: 'could have been influenced by', 'may rest on': 'may rest on' };
  const lines = [`What rests on ${report.subject} in ${title} after ${events} event${events === 1 ? '' : 's'} (sequence ${report.sequence})`];
  const withdrawalText = item => `${item.evidence} withdrawn at #${item.sequence} during ${item.event}${by(item)} because ${item.because}`;
  const section = (heading, items, line) => {
    lines.push('', heading);
    if (!items.length) lines.push('  nothing');
    for (const item of items) {
      lines.push(`  ${line(item)}`);
      for (const withdrawal of item.withdrawn ?? []) lines.push(`    ${withdrawalText(withdrawal)}`);
    }
  };
  if (report.departed) lines.push('', `${report.subject} has departed: complete archive provenance identifies exact membership; incomplete provenance is reported as may rest on. Archive consistency does not authenticate history.`);
  if (report.retired?.length) section('Retired', report.retired, item => `${item.record} retired at #${item.sequence}`);
  if (report.withdrawals?.length) section('Withdrawals', report.withdrawals, withdrawalText);
  if (report.reasonForWithdrawals?.length) section('Withdrawals resting on this reason', report.reasonForWithdrawals, withdrawalText);
  if (report.claims?.length) section('Claims', report.claims, item => `${item.evidence} ${item.relation} ${item.claim}`);
  if (report.taken_back?.length) section('Taken back', report.taken_back, item => `${item.caveat} from ${item.evidence} at #${item.sequence} ${item.event}${by(item)}`);
  const reinstatementText = item => `${item.occurrence} reinstated at #${item.sequence} during ${item.event}${by(item)} because ${item.because}`;
  if (report.reinstatements?.length) section('Reinstatements', report.reinstatements, reinstatementText);
  if (report.reasonForReinstatements?.length) section('Reinstatements resting on this reason', report.reasonForReinstatements, reinstatementText);
  section('Decisions', report.decisions, item => `${item.id} = ${show(item.value)}  ${item.status}  ${label[item.basis]} ${item.basis === 'retained' || item.basis === 'kept' ? list(item.via) : through(item.via)}`);
  section('Decision changes', report.changes, item => `#${item.sequence} ${item.event}${by(item)}: ${item.commitment} ${item.change} ${report.kind === 'caveat' && item.change === 'committed' ? 'retaining:' : 'because'} ${through(item.via)}${item.source_sha256 === null ? '  (source not recorded)' : ''}`);
  section('Values', report.values, item => `${item.name} = ${show(item.value)}  ${label[item.basis]} ${through(item.via)}`);
  section('Displayed', report.displayed, item => `${item.name} = ${show(item.value)}  ${label[item.basis]} ${through(item.via)}`);
  formatArchive(lines, report.archive);
  return lines.join('\n');
}

export const UNDO_SCHEMA = 'caveat-undo/0.1';

/**
 * Every decision revision in `snapshot`, current or past, whose frozen
 * grounds hold withdrawn evidence, with the withdrawals it rests on: the
 * undo list (spec/caveat-untrusted-sources-0.1.md). Grounds, not lineage, as
 * `rests_on_withdrawn` reads them. It reopens nothing and judges nothing.
 */
export function undoList(snapshot) {
  // A withdrawal whose occurrence was since reinstated says so
  // (spec/caveat-reinstatement-0.1.md): the record stays, and a host can tell
  // "still withdrawn" from "stood behind again".
  const reinstated = new Map();
  for (const item of snapshot.reinstatements ?? []) {
    const predecessor = reinstatedPredecessor(item);
    if (predecessor !== null) reinstated.set(predecessor, { occurrence: item.occurrence, because: item.because, sequence: item.sequence, event: item.event });
  }
  const withdrawals = (snapshot.withdrawals ?? [])
    .map(({ evidence, because, sequence, event }) => ({
      evidence, because, sequence, event,
      ...(reinstated.has(evidence) ? { reinstated: reinstated.get(evidence) } : {}),
    }));
  const decisions = explain(snapshot).decisions.flatMap(series => series.revisions
    .filter(revision => revision.withdrawn.length)
    .map(revision => {
      const evidence = new Set(revision.withdrawn.map(item => item.evidence));
      return {
        series: series.name, id: revision.id, value: revision.value, status: revision.status,
        ...(series.irreversible ? { irreversible: true } : {}),
        ...(revision.outcome ? { outcome: revision.outcome } : {}),
        withdrawn: withdrawals.filter(item => evidence.has(item.evidence)),
      };
    }));
  return { schema: UNDO_SCHEMA, sequence: snapshot.sequence, withdrawals, decisions };
}

/** The undo list as text for a person: in force first, then reopened, then superseded. */
export function formatUndoList(report, title = 'the program', events = 0) {
  const lines = [`What rests on withdrawn evidence in ${title} after ${events} event${events === 1 ? '' : 's'} (sequence ${report.sequence})`];
  // A reinstatement's reason can itself be withdrawn later; the text says so,
  // so "reinstated" is never read as "stands" when it no longer does.
  const reinstatedText = item => {
    if (!item.reinstated) return '';
    const { occurrence, because, sequence, event } = item.reinstated;
    const reason = report.withdrawals.find(entry => entry.evidence === because);
    return `; reinstated as ${occurrence} at #${sequence} during ${event} because ${because}${reason ? ` (${because} withdrawn at #${reason.sequence})` : ''}`;
  };
  const withdrawalText = item => `${item.evidence} withdrawn at #${item.sequence} during ${item.event} because ${item.because}${reinstatedText(item)}`;
  lines.push('', 'Withdrawals');
  if (!report.withdrawals.length) lines.push('  nothing');
  for (const item of report.withdrawals) lines.push(`  ${withdrawalText(item)}`);
  for (const [status, heading] of [['in force', 'In force, not reopened'], ['reopened', 'Reopened'], ['superseded', 'Superseded']]) {
    const items = report.decisions.filter(item => item.status === status);
    lines.push('', heading);
    if (!items.length) lines.push('  nothing');
    for (const item of items) {
      lines.push(`  ${item.id} = ${show(item.value)}${item.irreversible ? '  irreversible' : ''}${item.outcome ? `  outcome ${show(item.outcome.value)} at #${item.outcome.sequence}` : ''}`);
      for (const withdrawal of item.withdrawn) lines.push(`    rests on ${withdrawalText(withdrawal)}`);
    }
  }
  return lines.join('\n');
}

/**
 * Parses an events file: one JSON object per line, `{"event": NAME}` with an
 * optional `"payload"` object and an optional `"agent"` that sent it
 * (spec/caveat-agents-0.1.md). Blank lines are skipped. Throws an Error that
 * names the line.
 */
export function parseEvents(text) {
  const events = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let record;
    try { record = JSON.parse(line); } catch (error) { throw new Error(`line ${index + 1}: not JSON: ${error.message}`); }
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`line ${index + 1}: expected an object`);
    const extra = Object.keys(record).filter(key => key !== 'event' && key !== 'payload' && key !== 'agent');
    if (extra.length) throw new Error(`line ${index + 1}: unknown field ${extra[0]}`);
    if (typeof record.event !== 'string' || !record.event) throw new Error(`line ${index + 1}: "event" must name an event`);
    if ('agent' in record && (typeof record.agent !== 'string' || !record.agent)) throw new Error(`line ${index + 1}: "agent" must name an agent`);
    events.push({ event: record.event, payload: record.payload ?? {}, ...agentOf(record) });
  });
  return events;
}
