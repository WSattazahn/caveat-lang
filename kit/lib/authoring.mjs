// Internal operation layer for the bounded, inline authoring bridge.
// No runtime is loaded until arguments and bridge limits have been checked.
import { createHash } from 'node:crypto';
import { loadRuntimeFromDirectory } from './node.mjs';
import { BRIEF_EXPLAIN_SCHEMA, dependents, explain, EXPLAIN_SCHEMA, undoList } from './explain.mjs';
import { findDecisions, queryWords } from './ledgers.mjs';
import { runRipple, validateRipple } from './ripple.mjs';
import { validateScenarioFile, runScenarioFile, report as scenarioReport, ScenarioFileError } from './scenarios.mjs';
import { withDefaults } from './session.mjs';

export const AUTHORING_SCHEMA = 'caveat-authoring/0.1';
export const AUTHORING_LIMITS = Object.freeze({
  messageBytes: 4 * 1024 * 1024, sourceBytes: 1024 * 1024, dataBytes: 1024 * 1024,
  depth: 64, events: 1000, records: 64, scenarios: 32, steps: 2000, sends: 1000, outputBytes: 4 * 1024 * 1024,
  saveBytes: 2 * 1024 * 1024,
});
// caveat_dispatch continues one ledger across calls: the host passes back the
// save the previous call returned. The bridge itself keeps nothing.
export const DISPATCH_STEP_SCHEMA = 'caveat-dispatch-step/0.1';

export class AuthoringError extends Error {
  constructor(kind, message) { super(message); this.name = 'AuthoringError'; this.kind = kind; }
}

const fields = {
  caveat_validate: ['source'], caveat_check: ['source', 'strict', 'caveat2'], caveat_test: ['source', 'scenarios', 'defaults'],
  caveat_explain: ['source', 'events', 'brief', 'currentOnly', 'undoList', 'defaults'], caveat_dependents: ['source', 'subject', 'events', 'defaults'],
  caveat_dispatch: ['source', 'save', 'moduleBindings', 'events', 'brief', 'currentOnly', 'undoList', 'defaults'],
  caveat_find: ['source', 'records', 'query', 'defaults'],
  caveat_record: ['ledger', 'entries', 'brief'], caveat_what_if: ['ledger', 'fact', 'brief'],
  caveat_reconsider: ['ledger', 'fact', 'reason', 'brief'],
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fail = message => { throw new AuthoringError('input', message); };
function limit(condition, message) { if (!condition) throw new AuthoringError('limit', message); }
function knownFields(value, allowed, label) {
  if (!object(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${label} has no field ${key}`);
}
function inspectJson(value, depth = 0, ancestors = new Set()) {
  limit(depth <= AUTHORING_LIMITS.depth, `JSON nesting exceeds ${AUTHORING_LIMITS.depth}`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!Array.isArray(value) && !object(value)) fail('arguments must contain only JSON values and finite numbers');
  if (ancestors.has(value)) fail('arguments cannot contain cyclic data');
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) fail('arguments cannot contain array holes');
      inspectJson(value[index], depth + 1, ancestors);
    }
  } else for (const item of Object.values(value)) inspectJson(item, depth + 1, ancestors);
  ancestors.delete(value);
}

export function validateAuthoringArguments(toolName, args) {
  if (typeof toolName !== 'string') fail('authoring tool name must be text');
  if (!Object.hasOwn(fields, toolName)) fail(`unknown authoring tool ${toolName}`);
  inspectJson(args);
  knownFields(args, fields[toolName], 'arguments');
  if (!fields[toolName].includes('source')) {
    limit(Buffer.byteLength(JSON.stringify(args), 'utf8') <= AUTHORING_LIMITS.dataBytes, 'ledger arguments exceed 1 MiB serialized UTF-8');
    try { validateRipple(toolName, args); }
    catch (error) { fail(error.message); }
    return args;
  }
  if (typeof args.source !== 'string') fail('source must be inline Caveat text');
  limit(Buffer.byteLength(args.source, 'utf8') <= AUTHORING_LIMITS.sourceBytes, 'source exceeds 1 MiB UTF-8');
  if ('strict' in args && typeof args.strict !== 'boolean') fail('strict must be a boolean');
  if ('caveat2' in args && typeof args.caveat2 !== 'boolean') fail('caveat2 must be a boolean');
  if ('brief' in args && typeof args.brief !== 'boolean') fail('brief must be a boolean');
  if ('currentOnly' in args) {
    if (typeof args.currentOnly !== 'boolean') fail('currentOnly must be a boolean');
    if (args.currentOnly && !args.brief) fail('currentOnly requires brief: true');
  }
  if ('undoList' in args && typeof args.undoList !== 'boolean') fail('undoList must be a boolean');
  if ('save' in args) {
    if (typeof args.save !== 'string') fail('save must be the save text an earlier caveat_dispatch call returned');
    limit(Buffer.byteLength(args.save, 'utf8') <= AUTHORING_LIMITS.saveBytes, 'save exceeds 2 MiB UTF-8');
  }
  if ('moduleBindings' in args) {
    if (args.moduleBindings !== 'scoped' && args.moduleBindings !== 'legacy-hold-capture') fail('moduleBindings must be "scoped" or "legacy-hold-capture"');
    if (!('save' in args)) fail('moduleBindings requires save, the save whose history it names');
  }
  // Only a fresh session takes the choice (spec/caveat-defaults-0.1.md): a
  // session that goes on from a save keeps the defaults it was opened under.
  if ('defaults' in args) {
    if (args.defaults !== 1 && args.defaults !== 2) fail('defaults must be 1 or 2');
    if ('save' in args) fail('defaults chooses for a fresh session, and a save keeps the defaults its session was opened under; omit defaults with save');
  }
  if (toolName === 'caveat_dependents' && (typeof args.subject !== 'string' || !args.subject.trim())) fail('subject must name evidence, a reading stream or a caveat');
  const checkEvents = events => {
    if (!Array.isArray(events)) fail('events must be an array');
    limit(events.length <= AUTHORING_LIMITS.events, 'events exceeds 1000 entries');
    for (const event of events) {
      knownFields(event, ['event', 'payload', 'agent'], 'event');
      if (typeof event.event !== 'string' || !event.event) fail('event must name a non-empty event');
      if ('payload' in event && !object(event.payload)) fail('event payload must be an object');
      if ('agent' in event && (typeof event.agent !== 'string' || !event.agent)) fail('event agent must be a non-empty string');
    }
  };
  if ('events' in args) {
    checkEvents(args.events);
    limit(Buffer.byteLength(JSON.stringify(args.events), 'utf8') <= AUTHORING_LIMITS.dataBytes, 'events exceeds 1 MiB serialized UTF-8');
  }
  if (toolName === 'caveat_find') {
    if (typeof args.query !== 'string' || !queryWords(args.query).length) fail('query must hold at least one word');
    if (!Array.isArray(args.records) || !args.records.length) fail('records must be a non-empty array');
    limit(args.records.length <= AUTHORING_LIMITS.records, 'records exceeds 64 entries');
    limit(Buffer.byteLength(JSON.stringify(args.records), 'utf8') <= AUTHORING_LIMITS.dataBytes, 'records exceeds 1 MiB serialized UTF-8');
    const names = new Set();
    for (const record of args.records) {
      knownFields(record, ['name', 'events'], 'record');
      if (typeof record.name !== 'string' || !record.name) fail('record must have a non-empty name');
      if (names.has(record.name)) fail(`record name ${record.name} is repeated`);
      names.add(record.name);
      checkEvents(record.events);
    }
  }
  if (toolName === 'caveat_test') {
    if (!object(args.scenarios)) fail('scenarios must be a scenario document object');
    limit(Buffer.byteLength(JSON.stringify(args.scenarios), 'utf8') <= AUTHORING_LIMITS.dataBytes, 'scenarios exceeds 1 MiB serialized UTF-8');
    if (args.scenarios.source !== 'inline.cav') fail('scenario source must be the virtual name inline.cav');
    if (Array.isArray(args.scenarios.scenarios)) {
      limit(args.scenarios.scenarios.length <= AUTHORING_LIMITS.scenarios, 'scenario count exceeds 32');
      let steps = 0;
      let sends = 0;
      for (const scenario of args.scenarios.scenarios) {
        if (!object(scenario)) continue; // Existing schema validator reports this.
        if ('source' in scenario && scenario.source !== 'inline.cav') fail('per-scenario source must be the virtual name inline.cav');
        if (!Array.isArray(scenario.steps)) continue;
        steps += scenario.steps.length;
        for (const step of scenario.steps) {
          if (!object(step) || !('send' in step)) continue;
          // Invalid repeat syntax is diagnosed by the existing scenario parser.
          sends += Number.isInteger(step.repeat) && step.repeat >= 1 ? step.repeat : 1;
        }
      }
      limit(steps <= AUTHORING_LIMITS.steps, 'total scenario steps exceeds 2000');
      limit(sends <= AUTHORING_LIMITS.sends, 'expanded scenario sends exceeds 1000');
    }
  }
  return args;
}

// Same declaration projection as the validate CLI; no language interpretation.
export function describeValidation(snapshot, program = 'inline.cav') {
  // A windowed history's limit is its window (spec/caveat-windows-0.1.md).
  const windowed = name => (snapshot.windows?.includes(name) ? { window: true } : {});
  return {
    schema: 'caveat-validate/0.1', program, loads: true,
    events: snapshot.events ?? [],
    reading_streams: Object.fromEntries(Object.entries(snapshot.reading_streams ?? {})
      .map(([name, stream]) => [name, { from: stream.template, limit: stream.limit, ...windowed(name) }])),
    decision_series: Object.fromEntries(Object.entries(snapshot.decision_series ?? {})
      .map(([name, series]) => [name, { limit: series.limit }])),
    displayed: Object.entries(snapshot.bindings ?? {}).flatMap(([target, properties]) =>
      Object.keys(properties).map(property => `${target}.${property}`)),
  };
}

// Preserve accepted/rejected outcomes and stop at the first fatal event. The
// report then describes the last good snapshot, as explain/dependents CLI do.
function replay(runtime, source, events, open = () => runtime.open(source)) {
  const session = open();
  let snapshot;
  const sent = [];
  const archive = [];
  let failed = false;
  try {
    snapshot = session.snapshot();
    const { sequence: startSequence, observations, relations } = snapshot;
    for (const { event, payload = {}, agent } of events) {
      const agentField = agent === undefined ? {} : { agent };
      try {
        const { snapshot: after, ...outcome } = agent === undefined
          ? session.dispatch(event, payload)
          : session.dispatch(event, payload, { agent });
        sent.push({ event, payload, ...agentField, outcome,
          ...(outcome.outcome === 'accepted' ? { sequence: after.sequence, effects: after.effects } : {}) });
        if (outcome.outcome === 'accepted') {
          snapshot = after;
          for (const item of session.drainArchive()) archive.push(item);
        }
      } catch (error) {
        sent.push({ event, payload, ...agentField, outcome: { outcome: 'fatal', kind: error.kind ?? null, message: error.message } });
        failed = true;
        break;
      }
    }
    return { snapshot, sent, archive, failed, startSequence, initialSnapshot: { observations, relations } };
  } finally { session.close(); }
}

// The runtime as `defaults` asks for it (spec/caveat-defaults-0.1.md, "Asking
// for the defaults"): every session the operation opens fresh from it reads
// the program under those defaults, the sessions of a scenario file, of each
// record and of a second pass included. A runtime opens no session under
// later defaults than its own. That is refused here, before the source is
// read as they would have, so it is never reported as a program that does
// not load.
function asked(runtime, args) {
  if (!Object.hasOwn(args, 'defaults')) return runtime;
  if (args.defaults > runtime.defaults) {
    throw new AuthoringError('runtime', `defaults ${args.defaults}: this runtime reads a program under Caveat ${runtime.defaults}'s defaults and opens no session under Caveat ${args.defaults}'s`);
  }
  return withDefaults(runtime, args.defaults);
}

// Both sides of the worker boundary hash the same validated inline input.
export function authoringDigest(args) {
  const sha = value => createHash('sha256').update(value).digest('hex');
  return Object.hasOwn(args, 'source') ? { sourceSha256: sha(args.source) } : { inputSha256: sha(JSON.stringify(args)) };
}

export async function runAuthoringOperation(toolName, args, { runtimeDirectory } = {}) {
  validateAuthoringArguments(toolName, args);
  const operation = toolName.slice('caveat_'.length);
  let runtime;
  try { runtime = await loadRuntimeFromDirectory(runtimeDirectory); }
  catch (error) { throw new AuthoringError('runtime', error.message); }
  const wrap = (exitCode, report) => ({
    schema: AUTHORING_SCHEMA, operation, ...authoringDigest(args),
    runtime: { ...runtime.identity }, exitCode, report,
  });
  if (!fields[toolName].includes('source')) {
    try { return wrap(0, runRipple(runtime, toolName, args)); }
    catch (error) { throw new AuthoringError('runtime', error.message); }
  }
  // What opens this call's fresh sessions; the runtime itself where the
  // call names no defaults.
  const opening = asked(runtime, args);
  const program = 'inline.cav';
  if (operation === 'validate') {
    let session;
    try {
      session = runtime.open(args.source);
      return wrap(0, describeValidation(session.snapshot(), program));
    } catch (error) {
      if (error.kind !== 'load') throw new AuthoringError('runtime', error.message);
      return wrap(2, { schema: 'caveat-validate/0.1', program, loads: false, error: error.message });
    } finally { session?.close(); }
  }
  if (operation === 'check') {
    if (args.source.startsWith('#caveat-bundle')) {
      return wrap(2, { schema: 'caveat-check/0.1', program, loads: false, error: 'is a bundle; check reads a single-file program' });
    }
    const unloaded = error => {
      if (error.kind !== 'load') throw new AuthoringError('runtime', error.message);
      return wrap(2, { schema: 'caveat-check/0.1', program, loads: false, error: `does not load: ${error.message}` });
    };
    let checked;
    try {
      // caveat2 adds C014, C015 and C016: what the program leaves unsaid that
      // Caveat 2's defaults decide otherwise (spec/caveat-check-0.1.md).
      checked = runtime.check(args.source, args.caveat2 ? { caveat2: true } : {});
    } catch (error) {
      if (!args.caveat2) return unloaded(error);
      if (error.kind !== 'load') throw new AuthoringError('runtime', error.message);
      // A runtime build that predates the check of Caveat 2's defaults
      // refuses the request with a load error too. The check without it
      // says which: only a program that does not load there is reported as
      // one that does not load.
      try { runtime.check(args.source); } catch (plain) { return unloaded(plain); }
      throw new AuthoringError('runtime', error.message);
    }
    const { schema, diagnostics, suppressed } = checked;
    const strict = args.strict ?? false;
    return wrap(strict && diagnostics.length ? 1 : 0, { schema, program, loads: true, strict, diagnostics, suppressed });
  }
  if (operation === 'test') {
    try { validateScenarioFile(args.scenarios); }
    catch (error) {
      if (!(error instanceof ScenarioFileError)) throw error;
      return wrap(2, { file: 'inline.scenarios.json', valid: false, error: error.message });
    }
    const sourceSha256 = createHash('sha256').update(args.source).digest('hex');
    // As the CLI does: check the program before the first scenario; a program
    // that does not load is left to its scenarios to report.
    const check = {};
    if (!args.source.startsWith('#caveat-bundle')) {
      try {
        const { diagnostics, suppressed } = runtime.check(args.source);
        check[program] = { diagnostics, suppressed };
      } catch { /* reported by the scenarios */ }
    }
    if (check[program]?.diagnostics.some(diagnostic => diagnostic.severity === 'error')) {
      const unrun = { file: 'inline.scenarios.json', sources: {}, check, scenarios: [], passed: 0, failed: 0 };
      return wrap(2, scenarioReport([unrun], runtime.identity));
    }
    const result = await runScenarioFile(args.scenarios, {
      runtime: opening, file: 'inline.scenarios.json',
      readSource: name => {
        if (name !== program) throw new AuthoringError('input', 'only inline.cav is available');
        return args.source;
      },
      reload: async () => asked(await loadRuntimeFromDirectory(runtimeDirectory), args),
    });
    result.sources = { [program]: sourceSha256 };
    result.check = check;
    return wrap(result.failed ? 1 : 0, scenarioReport([result], runtime.identity));
  }
  if (operation === 'dispatch') return dispatchStep(opening, args, wrap);
  if (operation === 'find') {
    // As the other operations do: a source that does not load is a report.
    try { opening.open(args.source).close(); } catch (error) {
      if (error.kind !== 'load') throw new AuthoringError('runtime', error.message);
      return wrap(2, { program, loads: false, error: error.message });
    }
    // Each record is a ledger of the one program, named by the record.
    const ledgers = args.records.map(record => ({ program, name: record.name, events_file: record.name, source: args.source,
      events: record.events.map(({ event, payload = {}, agent }) => ({ event, payload, ...(agent === undefined ? {} : { agent }) })) }));
    const report = findDecisions(source => opening.open(source), ledgers, args.query);
    const failed = report.searched.find(entry => entry.error);
    if (failed) throw new AuthoringError('runtime', failed.error);
    return wrap(report.searched.some(entry => entry.fatal) ? 1 : 0, { program, ...report });
  }
  let replayed;
  try { replayed = replay(opening, args.source, args.events ?? []); }
  catch (error) {
    if (error.kind !== 'load') throw new AuthoringError('runtime', error.message);
    return wrap(2, { program, loads: false, error: error.message });
  }
  const { snapshot, sent, archive, failed, initialSnapshot } = replayed;
  if (operation === 'explain') {
    const explainOptions = { archive, initialSnapshot, brief: args.brief, currentOnly: args.currentOnly };
    return wrap(failed ? 1 : 0, { program, ...explain(snapshot, sent, explainOptions), ...undoMember(args, snapshot) });
  }
  try {
    const events = sent.map(({ event, payload, agent, outcome }) => ({ event, payload, ...(agent === undefined ? {} : { agent }), outcome }));
    return wrap(failed ? 1 : 0, { program, events, ...dependents(snapshot, args.subject, { archive }) });
  } catch (error) {
    return wrap(2, { program, subject: args.subject, error: error.message });
  }
}

// With undoList: true the report also carries the undo list of the state it
// explains (spec/caveat-untrusted-sources-0.1.md, section 3): every held
// revision, current or past, whose grounds hold withdrawn evidence. It is
// whole whatever brief and currentOnly prune, since a superseded revision
// that went out on withdrawn evidence is what a pruned explanation drops.
const undoMember = (args, snapshot) => (args.undoList ? { undo_list: undoList(snapshot) } : {});

// The save an agent passes back costs it tokens twice, read and written, so
// the step returns the session's smallest save: the positional replay save
// while the accepted events fit in one, otherwise the state save
// (spec/caveat-replay-save-0.2.md). Both restore to the same session. A
// runtime that predates positional saves gets the state save.
function compactSave(session) {
  try { return session.save({ compact: true, positional: true }); }
  catch (error) { if (error.kind === 'load') return session.save(); throw error; }
}

// Internal shared error classification for the CLI and authoring bridge. A
// marked save selects its own bindings, even when its state is invalid: a
// fresh load cannot diagnose a failure under that interpretation. This does
// not validate or rewrite the save; the runtime owns its meaning and errors.
export function hasBindingMarker(saved) {
  try { return Object.hasOwn(JSON.parse(saved) ?? {}, 'module_bindings'); }
  catch { return false; }
}

// One step of a ledger kept by the host. Without save, a fresh session,
// under the defaults the call asks for when it names them (the runtime it is
// handed opens it so); with it, that save restored against this exact source
// (a save binds its source, and restore never repairs one), reading its
// modules as moduleBindings names when the save names no reading itself
// (spec/caveat-save-0.1.md), and its program under the defaults the save
// names (spec/caveat-defaults-0.1.md). The events
// are sent in order, and the result carries the save to pass to the next
// call, which names its reading. A fatal event stops the step: the save then
// holds the state before it, rebuilt from the accepted events, since the
// session that met the fatal event cannot save.
function dispatchStep(runtime, args, wrap) {
  const program = 'inline.cav';
  const restored = Object.hasOwn(args, 'save');
  const options = Object.hasOwn(args, 'moduleBindings') ? { moduleBindings: args.moduleBindings } : undefined;
  const open = () => (restored ? runtime.restore(args.source, args.save, options) : runtime.open(args.source));
  let replayed;
  try { replayed = replay(runtime, args.source, args.events ?? [], open); }
  catch (error) {
    let failure = error;
    // A runtime build that predates binding choices refuses the choice
    // before reading the save or the source.
    if (options !== undefined && error.kind === 'load') throw new AuthoringError('runtime', error.message);
    // A marked or chosen restore can fail before its selected program loads.
    // Fresh scoped loading cannot establish whether that historical program
    // loads, so retain the restore error without claiming either answer.
    if (error.kind === 'restore' && (options !== undefined || hasBindingMarker(args.save))) {
      return wrap(2, { schema: DISPATCH_STEP_SCHEMA, program, restored: false, error: error.message });
    }
    // A restore error may hide a program that does not load at all. An
    // unmarked save of a bundle can be read, though, as the releases that
    // could have written it read the bundle, which a fresh load does not: a
    // fresh load that fails otherwise than the restore did cannot say whether
    // that reading loads, so the restore error stands without either answer
    // (D096).
    if (error.kind === 'restore') {
      try { runtime.open(args.source).close(); } catch (loadError) {
        if (loadError.kind === 'load' && args.source.startsWith('#caveat-bundle') && loadError.message !== error.message) {
          return wrap(2, { schema: DISPATCH_STEP_SCHEMA, program, restored: false, error: error.message });
        }
        failure = loadError;
      }
    }
    if (failure.kind === 'load') return wrap(2, { schema: DISPATCH_STEP_SCHEMA, program, loads: false, restored: false, error: failure.message });
    if (failure.kind === 'restore') return wrap(2, { schema: DISPATCH_STEP_SCHEMA, program, loads: true, restored: false, error: failure.message });
    throw new AuthoringError('runtime', failure.message);
  }
  const { snapshot, sent, archive, failed, startSequence, initialSnapshot } = replayed;
  let save;
  const session = open();
  try {
    for (const { event, payload, agent, outcome } of sent) {
      if (outcome.outcome === 'accepted') {
        if (agent === undefined) session.dispatch(event, payload);
        else session.dispatch(event, payload, { agent });
      }
    }
    save = compactSave(session);
  } catch (error) { throw new AuthoringError('runtime', `cannot save the step: ${error.message}`); }
  finally { session.close(); }
  if (Buffer.byteLength(save, 'utf8') > AUTHORING_LIMITS.saveBytes) {
    throw new AuthoringError('limit', 'the resulting save exceeds 2 MiB UTF-8 and could not be passed back; keep the ledger with the caveat-lang package instead');
  }
  const explainOptions = { archive, initialSnapshot, brief: args.brief, currentOnly: args.currentOnly, sinceSequence: startSequence + 1 };
  return wrap(failed ? 1 : 0, {
    ...explain(snapshot, sent, explainOptions), schema: DISPATCH_STEP_SCHEMA,
    explainSchema: args.brief ? BRIEF_EXPLAIN_SCHEMA : EXPLAIN_SCHEMA,
    program, restored, save, ...undoMember(args, snapshot),
  });
}
