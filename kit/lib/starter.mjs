// The integration starter: one program's session behind a host that keeps
// what an application needs apart. A send is handled or not, an event is
// accepted or not, the checkpoint (or opt-in event log) holding it is durable
// or not, and whether a decision permits anything or a request is waiting is
// read from the current view, never from the send. External actions stay with
// the application.
//
// Persistence goes through a store. Every accepted event is checkpointed: the
// compact save, the source digest and any archive items not yet appended. An archive
// chunk is appended only after a checkpoint that holds it is durable, so the
// archive never runs ahead of the checkpoint, and a chunk is retried, never
// dropped, until an append succeeds. With { log: true }, accepted events are
// also appended one JSON line each to the store's event log before
// checkpointing, the checkpoint names the log's SHA-256 up to its sequence,
// and the host holds the store's single-writer lock while open. A store is
// only as durable as its own writes; memoryStore is not durable at all.
import { archiveSha256 } from './archive.mjs';
import { dependents as computeDependents } from './explain.mjs';
import { CaveatError, decisionHistory, payloadText } from './session.mjs';

export const CHECKPOINT_SCHEMA = 'caveat-starter-checkpoint/0.1';
export const LOG_CHECKPOINT_SCHEMA = 'caveat-starter-log-checkpoint/0.1';

/** SHA-256 of the exact source text, as the checkpoint records it. */
export function sourceDigest(source) {
  if (typeof source !== 'string') throw new TypeError('source must be text');
  return archiveSha256(source);
}

export class StarterError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'StarterError';
    this.kind = kind;
  }
}

const chunkDigest = entries => archiveSha256(JSON.stringify(entries));
const HEX_SHA256 = /^[a-f0-9]{64}$/;

// SHA-256 of the first `count` event log lines, each terminated by LF (`\n`).
// For count === 0, SHA-256 of the empty string.
function logDigest(lines, count) {
  if (count === 0) return archiveSha256('');
  return archiveSha256(`${lines.slice(0, count).join('\n')}\n`);
}

// One line of events.jsonl: only event, payload, and optional agent, so
// `caveat explain` reads it as it is.
function formatLogLine(event, payload, agent) {
  const normalized = JSON.parse(payloadText(payload));
  return JSON.stringify(agent === undefined ? { event, payload: normalized } : { event, payload: normalized, agent });
}

function parseLogLine(line, number) {
  let record;
  try { record = JSON.parse(line); } catch (error) {
    throw new StarterError('store', `the event log line ${number} is not JSON: ${error.message}`);
  }
  if (!object(record)) throw new StarterError('store', `the event log line ${number} must be a JSON object`);
  for (const key of Object.keys(record)) {
    if (key !== 'event' && key !== 'payload' && key !== 'agent') {
      throw new StarterError('store', `the event log line ${number} has unknown field ${key}`);
    }
  }
  if (typeof record.event !== 'string' || !record.event) {
    throw new StarterError('store', `the event log line ${number} must name an event`);
  }
  if ('payload' in record && !object(record.payload)) {
    throw new StarterError('store', `the event log line ${number} payload must be an object`);
  }
  if ('agent' in record && (typeof record.agent !== 'string' || !record.agent)) {
    throw new StarterError('store', `the event log line ${number} agent must be a non-empty string`);
  }
  return {
    event: record.event,
    payload: record.payload ?? {},
    ...(record.agent === undefined ? {} : { agent: record.agent }),
  };
}

// The session's compact save (spec/caveat-replay-save-0.1.md), or its state
// save on a runtime build that predates compact saves.
function compactSave(session) {
  try {
    return session.save({ compact: true });
  } catch (error) {
    if (error instanceof CaveatError && error.kind === 'load') return session.save();
    throw error;
  }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function eventList(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array of event names');
  const seen = new Set();
  for (const name of events) {
    if (typeof name !== 'string' || !name) throw new TypeError('each event must be a non-empty string');
    if (seen.has(name)) throw new TypeError(`duplicate event ${name}`);
    seen.add(name);
  }
  return Object.freeze([...events]);
}

function sendOptions(options) {
  if (options === undefined) return undefined;
  if (!object(options)) throw new TypeError('options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'agent') throw new TypeError(`unknown send option ${key}`);
  }
  const { agent } = options;
  if (agent !== undefined && (typeof agent !== 'string' || !agent)) {
    throw new TypeError('agent must be a non-empty string');
  }
  return agent === undefined ? undefined : { agent };
}

function validChunk(chunk) {
  return object(chunk) && Number.isSafeInteger(chunk.number) && chunk.number >= 0
    && Number.isSafeInteger(chunk.sequence) && Array.isArray(chunk.entries)
    && typeof chunk.sha256 === 'string' && chunk.sha256 === chunkDigest(chunk.entries);
}

function parseCheckpoint(text, { log = false } = {}) {
  let checkpoint;
  try { checkpoint = JSON.parse(text); } catch {
    throw new StarterError('store', 'the stored checkpoint is not JSON');
  }
  const expectedSchema = log ? LOG_CHECKPOINT_SCHEMA : CHECKPOINT_SCHEMA;
  if (!object(checkpoint) || checkpoint.schema !== expectedSchema) {
    throw new StarterError('store', `the stored checkpoint is not ${expectedSchema}`);
  }
  if (typeof checkpoint.save !== 'string' || typeof checkpoint.source_sha256 !== 'string'
    || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 0
    || !Number.isSafeInteger(checkpoint.next_chunk) || checkpoint.next_chunk < 0
    || !Array.isArray(checkpoint.pending) || !checkpoint.pending.every(validChunk)) {
    throw new StarterError('store', 'the stored checkpoint is malformed');
  }
  if (log && (typeof checkpoint.log_sha256 !== 'string' || !HEX_SHA256.test(checkpoint.log_sha256))) {
    throw new StarterError('store', 'the stored checkpoint names no valid log_sha256 digest');
  }
  return checkpoint;
}

// Chunks as stored, one per number. A repeated number must carry the same
// entries: a retried append may land twice, a different chunk may not.
function settleChunks(chunks) {
  const byNumber = new Map();
  for (const chunk of chunks) {
    if (!validChunk(chunk)) throw new StarterError('store', 'the stored archive holds a malformed chunk');
    const earlier = byNumber.get(chunk.number);
    if (earlier && earlier.sha256 !== chunk.sha256) {
      throw new StarterError('store', `the stored archive holds two different chunks numbered ${chunk.number}`);
    }
    byNumber.set(chunk.number, chunk);
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

class Host {
  #runtime;
  #store;
  #session;
  #digest;
  #nextChunk;
  #pending;
  #durableSequence;
  #sequence;
  #log;
  #logLines;
  #loggedSequence;
  #unlogged = [];
  #needLogCheck = false;
  #unlock;
  #queue = Promise.resolve();
  #state = 'open';

  constructor({ runtime, store, session, digest, nextChunk, pending, durableSequence, log = false, logLines = [], loggedSequence = 0, unlock = null }) {
    this.#runtime = runtime;
    this.#store = store;
    this.#session = session;
    this.#digest = digest;
    this.#nextChunk = nextChunk;
    this.#pending = pending;
    this.#durableSequence = durableSequence;
    this.#sequence = session.view().sequence;
    this.#log = log;
    this.#logLines = logLines;
    this.#loggedSequence = loggedSequence;
    this.#unlock = unlock;
  }

  get state() { return this.#state === 'open' ? this.#session.state : this.#state; }
  get sourceSha256() { return this.#digest; }
  // The defaults to open a session under that reads the program as the
  // host's does (session.defaults): what sends the host's event log again
  // as the host read it.
  get defaults() { this.#usable(); return this.#session.defaults; }
  get sequence() { return this.#sequence; }
  /**
   * Without the log: whether the store holds a checkpoint at the session's
   * current sequence. With the log: whether the event log holds every accepted
   * event up to the session's current sequence.
   */
  get durable() {
    return this.#log ? this.#loggedSequence === this.#sequence : this.#durableSequence === this.#sequence;
  }
  /** Archive chunks drained from the session and not yet appended to the store. */
  get pendingChunks() { return this.#pending.length; }

  // One operation at a time: a send, a flush or a close waits for the one before.
  #exclusive(operation) {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => {});
    return run;
  }

  #usable() {
    if (this.#state === 'closed') throw new StarterError('closed', 'the host is closed');
    if (this.#session.state !== 'open') throw new StarterError('fatal', 'the session is unusable; open the host again from its store');
  }

  async #sendLocked(event, payload, options) {
    this.#usable();
    const agent = options?.agent;
    let outcome;
    try {
      // The view a send returns is the caller's own, a new object each time,
      // so it is asked for by name: Caveat 2.0 changes what a dispatchView
      // call that names no reuse returns (docs/2.0-CANDIDATES.md, item 4),
      // and not what a send returns.
      outcome = agent === undefined
        ? this.#session.dispatchView(event, payload, { reuse: false })
        : this.#session.dispatchView(event, payload, { agent, reuse: false });
    } catch (error) {
      if (error instanceof CaveatError) {
        return { handled: false, accepted: false, durable: this.durable, error: { kind: error.kind, message: error.message } };
      }
      throw error;
    }
    if (outcome.outcome === 'rejected') {
      const { origin, code, message } = outcome;
      return { handled: true, accepted: false, durable: this.durable, rejection: { origin, code, message }, sequence: this.sequence };
    }
    this.#sequence = outcome.view.sequence;
    if (this.#log) {
      this.#unlogged.push({ sequence: this.#sequence, line: formatLogLine(event, payload, agent) });
    }
    const persisted = await this.#checkpoint();
    return { handled: true, accepted: true, ...persisted, view: outcome.view, sequence: outcome.view.sequence };
  }

  send(event, payload = {}, options = undefined) {
    const normalized = sendOptions(options);
    return this.#exclusive(() => this.#sendLocked(event, payload, normalized));
  }

  /**
   * A handle on this host restricted to `sends`, optionally sending every
   * event as `options.agent`. Sends run through this host's queue, event log,
   * checkpoint and archive; any event outside `sends` is refused as
   * `input/unknown_event` without touching the session or store.
   */
  scope(sends, options = {}) {
    if (!object(options)) throw new TypeError('options must be an object');
    for (const key of Object.keys(options)) {
      if (key !== 'agent') throw new TypeError(`unknown scope option ${key}`);
    }
    const { agent } = options;
    if (agent !== undefined && (typeof agent !== 'string' || !agent)) {
      throw new TypeError('agent must be a non-empty string');
    }
    const allowedList = eventList(sends);
    const allowed = new Set(allowedList);
    const scopeAgent = agent ?? null;
    const host = this;
    return {
      get events() { return allowedList; },
      get agent() { return scopeAgent; },
      get state() { return host.state; },
      get sourceSha256() { return host.sourceSha256; },
      get sequence() { return host.sequence; },
      get durable() { return host.durable; },
      send(event, payload = {}, callOptions = undefined) {
        const parsed = sendOptions(callOptions);
        if (parsed?.agent !== undefined && parsed.agent !== scopeAgent) {
          throw new TypeError(scopeAgent === null ? 'this scope sends as no agent' : `this scope sends as ${scopeAgent}`);
        }
        return host.#exclusive(async () => {
          host.#usable();
          if (typeof event !== 'string' || !event) throw new TypeError('event must be a non-empty string');
          try { payloadText(payload); } catch (error) {
            if (error instanceof CaveatError) {
              return { handled: false, accepted: false, durable: host.durable, error: { kind: error.kind, message: error.message } };
            }
            throw error;
          }
          if (!allowed.has(event)) {
            return {
              handled: true,
              accepted: false,
              durable: host.durable,
              rejection: {
                origin: 'input',
                code: 'unknown_event',
                message: `${event} is not one of this scope's events: ${allowedList.join(', ')}`,
              },
              sequence: host.sequence,
            };
          }
          return host.#sendLocked(event, payload, scopeAgent === null ? undefined : { agent: scopeAgent });
        });
      },
      view() { return host.view(); },
      snapshot() { return host.snapshot(); },
      resync(clientSequence) { return host.resync(clientSequence); },
      assessment(decision) { return host.assessment(decision); },
      permits(decision) { return host.permits(decision); },
      waitingRequest(series) { return host.waitingRequest(series); },
      history(decision) { return host.history(decision); },
      dependents(name, depOptions) { return host.dependents(name, depOptions); },
      archive() { return host.archive(); },
    };
  }

  /** Retries an event log append, checkpoint write or archive append that failed. */
  flush() {
    return this.#exclusive(async () => {
      this.#usable();
      return this.#checkpoint();
    });
  }

  async #checkpoint() {
    const entries = this.#session.drainArchive();
    if (entries.length) {
      this.#pending.push({ number: this.#nextChunk, sequence: this.sequence, sha256: chunkDigest(entries), entries });
      this.#nextChunk += 1;
    }
    const sequence = this.sequence;
    if (this.#log && this.#unlogged.length) {
      try {
        if (this.#needLogCheck) {
          const existing = await this.#store.readLog();
          if (!Array.isArray(existing)) throw new Error('store.readLog() did not return a list of lines');
          if (existing.length < this.#loggedSequence) {
            throw new Error(`event log has ${existing.length} line(s), fewer than logged sequence ${this.#loggedSequence}`);
          }
          while (this.#unlogged.length && existing.length >= this.#unlogged[0].sequence) {
            const next = this.#unlogged[0];
            if (existing[next.sequence - 1] !== next.line) {
              throw new Error(`event log line ${next.sequence} differs from the pending event`);
            }
            this.#logLines.push(next.line);
            this.#loggedSequence = next.sequence;
            this.#unlogged.shift();
          }
        }
        while (this.#unlogged.length) {
          const next = this.#unlogged[0];
          await this.#store.appendLog(next.line);
          this.#logLines.push(next.line);
          this.#loggedSequence = next.sequence;
          this.#unlogged.shift();
        }
        this.#needLogCheck = false;
      } catch (error) {
        this.#needLogCheck = true;
        return { durable: false, archived: false, storeError: String(error?.message ?? error) };
      }
    }
    if (this.#durableSequence !== sequence) {
      const checkpoint = this.#log
        ? {
          schema: LOG_CHECKPOINT_SCHEMA,
          source_sha256: this.#digest,
          runtime: this.#runtime.identity,
          sequence,
          log_sha256: logDigest(this.#logLines, sequence),
          save: compactSave(this.#session),
          next_chunk: this.#nextChunk,
          pending: this.#pending,
        }
        : {
          schema: CHECKPOINT_SCHEMA,
          source_sha256: this.#digest,
          runtime: this.#runtime.identity,
          sequence,
          save: compactSave(this.#session),
          next_chunk: this.#nextChunk,
          pending: this.#pending,
        };
      try {
        await this.#store.writeCheckpoint(JSON.stringify(checkpoint));
      } catch (error) {
        return { durable: this.#log, archived: false, storeError: String(error?.message ?? error) };
      }
      this.#durableSequence = sequence;
    }
    if (!this.#pending.length) return { durable: true, archived: true };
    const appending = [...this.#pending];
    try {
      await this.#store.appendChunks(appending);
    } catch (error) {
      return { durable: true, archived: false, storeError: String(error?.message ?? error) };
    }
    this.#pending = this.#pending.filter(chunk => !appending.includes(chunk));
    return { durable: true, archived: true };
  }

  view() { this.#usable(); return this.#session.view(); }
  snapshot() { this.#usable(); return this.#session.snapshot(); }

  /** The full view when the client's sequence is not the session's; View 0.1 has no delta. */
  resync(clientSequence) {
    const view = this.view();
    return clientSequence === view.sequence ? { resync: false, sequence: view.sequence } : { resync: true, sequence: view.sequence, view };
  }

  /**
   * The current assessment of one decision, from the current view: its
   * current revision, whether that revision is open again, the source it
   * was committed under, and the journal's last change to it. A windowed journal
   * may have retired that change; `change` is then absent.
   */
  assessment(decision) {
    const view = this.view();
    const series = view.decision_series[decision];
    if (!series) throw new StarterError('unknown', `${decision} is not a decision of the program`);
    if (series.current === null) return { decision, status: 'none', sequence: view.sequence, revision: null };
    // A revision without its commitment is never read as in force.
    const commitment = view.commitments.find(item => item.action === series.current);
    const result = { decision, status: commitment?.open === false ? 'in_force' : 'reopened', sequence: view.sequence, revision: series.current };
    // The runtime restores a save only under the source it was made under,
    // so every revision of this session was committed under this digest.
    result.source_sha256 = this.#digest;
    const entry = view.decision_journal.findLast(item => item.commitment === series.current);
    if (entry) {
      result.change = { change: entry.change, sequence: entry.sequence, event: entry.event, because: [...entry.because], caveats: [...entry.caveats] };
      if (entry.value !== undefined) result.change.value = entry.value;
      if (entry.permitted_by !== undefined) result.change.permitted_by = entry.permitted_by;
      if (entry.outcome !== undefined) result.change.outcome = entry.outcome;
      if (entry.materialized?.length) result.change.materialized = [...entry.materialized];
    }
    return result;
  }

  /** True only while the decision is in force in the current view. */
  permits(decision) {
    return this.assessment(decision).status === 'in_force';
  }

  /**
   * The current revision of `series` when it is committed, not reopened and
   * not resolved, and null otherwise.
   */
  waitingRequest(series) {
    const view = this.view();
    const record = view.decision_series[series];
    if (!record) throw new StarterError('unknown', `${series} is not a decision of the program`);
    if (record.current === null) return null;
    const commitment = view.commitments.find(item => item.action === record.current);
    if (commitment?.open !== false) return null;
    const revision = record.revisions.find(item => item.id === record.current);
    return revision && revision.outcome === undefined ? record.current : null;
  }

  /** Every revision of one decision in the current view, oldest first (decisionHistory). */
  history(decision) {
    const view = this.view();
    if (!view.decision_series[decision]) throw new StarterError('unknown', `${decision} is not a decision of the program`);
    return decisionHistory(view, decision);
  }

  /** Everything in the current snapshot that rests on `name` (evidence, stream or caveat). */
  dependents(name, options = undefined) {
    const snapshot = this.snapshot();
    try {
      return computeDependents(snapshot, name, options);
    } catch (error) {
      throw new StarterError('unknown', String(error?.message ?? error));
    }
  }

  /** Every archive item the store holds, in chunk order, then those still pending. */
  archive() {
    return this.#exclusive(async () => {
      const stored = settleChunks(await this.#store.readChunks());
      const numbers = new Set(stored.map(chunk => chunk.number));
      const chunks = [...stored, ...this.#pending.filter(chunk => !numbers.has(chunk.number))];
      return chunks.flatMap(chunk => chunk.entries);
    });
  }

  close() {
    return this.#exclusive(async () => {
      if (this.#state === 'closed') return;
      this.#state = 'closed';
      this.#session.close();
      const unlock = this.#unlock;
      this.#unlock = null;
      try {
        await unlock?.();
      } finally {
        await this.#store.close?.();
      }
    });
  }
}

/**
 * Opens the program from the store's checkpoint, or fresh when the store is
 * empty. A checkpoint made under other source text is refused: the runtime
 * restores a save only under the exact source it was made under.
 * `moduleBindings` is `runtime.restore`'s option for the checkpoint's save:
 * how to read one that names no module binding reading where releases could
 * have written it under either. Where the save does not name it yet, the
 * host writes its checkpoint again before it opens, naming that reading, so
 * later opens need no choice; if that write fails, openHost throws
 * StarterError('store') and the store keeps the checkpoint it had. An empty
 * store holds no save to read that way, so openHost refuses the option there,
 * as `caveat serve` refuses --restore-module-bindings without a state file.
 *
 * With `log: true`, the store keeps an append-only event log (`events.jsonl`)
 * beside its checkpoint (`caveat-starter-log-checkpoint/0.1`), checks the log
 * against the checkpoint's `log_sha256` on open, replays any lines past the
 * checkpoint, and holds the store's single-writer lock until `close()`.
 */
export async function openHost({ runtime, source, store, moduleBindings, log = false } = {}) {
  if (!runtime || typeof runtime.open !== 'function') throw new TypeError('runtime must be a loaded Caveat runtime');
  if (!store) throw new TypeError('store is required');
  if (moduleBindings !== undefined && moduleBindings !== 'scoped' && moduleBindings !== 'legacy-hold-capture') {
    throw new TypeError('moduleBindings must be "scoped" or "legacy-hold-capture"');
  }
  if (typeof log !== 'boolean') throw new TypeError('log must be a boolean');
  const digest = sourceDigest(source);

  let unlock = null;
  if (log) {
    if (typeof store.readLog !== 'function' || typeof store.appendLog !== 'function' || typeof store.acquireLock !== 'function') {
      throw new StarterError('store', 'this store does not support the event log (missing readLog, appendLog or acquireLock)');
    }
    unlock = await store.acquireLock();
  }

  let session = null;
  try {
    const text = await store.readCheckpoint();
    if (text === null || text === undefined) {
      if (moduleBindings !== undefined) {
        throw new StarterError('store', 'moduleBindings names how to read a checkpoint, and the store holds none');
      }
      if (log) {
        const existingLog = await store.readLog();
        if (!Array.isArray(existingLog)) throw new StarterError('store', 'store.readLog() did not return a list of lines');
        if (existingLog.length) {
          throw new StarterError('store', 'the store holds an event log without a checkpoint');
        }
      }
      session = runtime.open(source);
      const host = new Host({
        runtime, store, session, digest, nextChunk: 0, pending: [], durableSequence: null,
        log, logLines: [], loggedSequence: 0, unlock,
      });
      const first = await host.flush();
      if (first.storeError !== undefined) {
        throw new StarterError('store', `the first checkpoint was not written: ${first.storeError}`);
      }
      unlock = null;
      session = null;
      return host;
    }
    const checkpoint = parseCheckpoint(text, { log });
    if (checkpoint.source_sha256 !== digest) {
      throw new StarterError('source', `the checkpoint was made under source ${checkpoint.source_sha256}, not this source ${digest}`);
    }
    const stored = settleChunks(await store.readChunks());
    const ahead = stored.find(chunk => chunk.number >= checkpoint.next_chunk);
    if (ahead) {
      throw new StarterError('store', `the archive holds chunk ${ahead.number}, which the checkpoint does not know; the store mixes two histories`);
    }
    for (const chunk of checkpoint.pending) {
      const same = stored.find(item => item.number === chunk.number);
      if (same && same.sha256 !== chunk.sha256) throw new StarterError('store', `archive chunk ${chunk.number} differs from the checkpoint's`);
    }
    let logLines = [];
    let parsedTail = [];
    if (log) {
      const rawLines = await store.readLog();
      if (!Array.isArray(rawLines)) throw new StarterError('store', 'store.readLog() did not return a list of lines');
      const parsed = rawLines.map((line, index) => parseLogLine(line, index + 1));
      if (rawLines.length < checkpoint.sequence) {
        throw new StarterError('store', `the event log has ${rawLines.length} line(s), fewer than checkpoint sequence ${checkpoint.sequence}`);
      }
      if (logDigest(rawLines, checkpoint.sequence) !== checkpoint.log_sha256) {
        throw new StarterError('store', 'the event log digest does not match the checkpoint');
      }
      logLines = [...rawLines];
      parsedTail = parsed.slice(checkpoint.sequence);
    }
    session = runtime.restore(source, checkpoint.save, moduleBindings === undefined ? undefined : { moduleBindings });
    // A chosen reading the save does not name yet is written into the
    // checkpoint by the flush below. A save that names one restored only
    // because it is the same reading.
    const naming = moduleBindings !== undefined && !namesModuleBindings(checkpoint.save);
    const appended = new Set(stored.map(chunk => chunk.number));
    let nextChunk = checkpoint.next_chunk;
    const pending = checkpoint.pending.filter(chunk => !appended.has(chunk.number));
    for (let offset = 0; offset < parsedTail.length; offset++) {
      const lineNumber = checkpoint.sequence + offset + 1;
      const { event, payload, agent } = parsedTail[offset];
      let outcome;
      try {
        outcome = agent === undefined
          ? session.dispatchView(event, payload, { reuse: false })
          : session.dispatchView(event, payload, { agent, reuse: false });
      } catch (error) {
        throw new StarterError('store', `replaying event log line ${lineNumber} (${event}) failed: ${error.message}`);
      }
      if (outcome.outcome !== 'accepted') {
        throw new StarterError('store', `replaying event log line ${lineNumber} (${event}) was refused (${outcome.origin}/${outcome.code}): ${outcome.message}`);
      }
      const entries = session.drainArchive();
      if (entries.length) {
        pending.push({ number: nextChunk, sequence: outcome.view.sequence, sha256: chunkDigest(entries), entries });
        nextChunk += 1;
      }
    }
    const replayed = parsedTail.length > 0;
    const host = new Host({
      runtime, store, session, digest,
      nextChunk,
      pending,
      durableSequence: naming || replayed ? null : checkpoint.sequence,
      log,
      logLines,
      loggedSequence: log ? logLines.length : 0,
      unlock,
    });
    const opened = await host.flush();
    if (naming && opened.storeError !== undefined) {
      throw new StarterError('store', `the checkpoint naming module bindings ${moduleBindings} was not written: ${opened.storeError}`);
    }
    unlock = null;
    session = null;
    return host;
  } catch (error) {
    try { session?.close(); } catch { /* ignore cleanup error */ }
    try { await unlock?.(); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

// Whether a save names its module binding reading (spec/caveat-save-0.1.md).
function namesModuleBindings(save) {
  try { return Object.hasOwn(JSON.parse(save) ?? {}, 'module_bindings'); }
  catch { return false; }
}

/** A store in memory, for tests and demonstrations. Nothing survives the process. */
export function memoryStore() {
  let checkpoint = null;
  const chunks = [];
  const log = [];
  const tryInputs = [];
  let runnerState = null;
  let locked = false;
  return {
    durable: false,
    async readCheckpoint() { return checkpoint; },
    async writeCheckpoint(text) { checkpoint = text; },
    async readChunks() { return chunks.map(chunk => structuredClone(chunk)); },
    async appendChunks(list) { for (const chunk of list) chunks.push(structuredClone(chunk)); },
    async readLog() { return [...log]; },
    async appendLog(line) { log.push(String(line)); },
    async readTryInputs() { return [...tryInputs]; },
    async appendTryInput(line) { tryInputs.push(String(line)); },
    async readRunnerState() { return runnerState; },
    async writeRunnerState(text) { runnerState = text; },
    async acquireLock() {
      if (locked) throw new StarterError('store', 'the store is held by another open host');
      locked = true;
      let released = false;
      return async () => {
        if (!released) { released = true; locked = false; }
      };
    },
  };
}

const request = action => new Promise((resolve, reject) => {
  action.onsuccess = () => resolve(action.result);
  action.onerror = () => reject(action.error);
});

/**
 * A browser store in IndexedDB. The checkpoint is replaced and chunks are put
 * by number, each in one transaction that resolves when it completes. How
 * durable a completed transaction is depends on the browser.
 */
export async function indexedDbStore(name, { indexedDB = globalThis.indexedDB } = {}) {
  if (!indexedDB) throw new StarterError('store', 'IndexedDB is not available here');
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('checkpoint');
    opening.result.createObjectStore('chunks', { keyPath: 'number' });
  };
  const db = await request(opening);
  const transact = (stores, mode, work) => new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode, { durability: 'strict' });
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    Promise.resolve(work(transaction)).then(value => { result = value; }, reject);
  });
  return {
    durable: true,
    readCheckpoint: () => transact(['checkpoint'], 'readonly', tx => request(tx.objectStore('checkpoint').get('current')).then(value => value ?? null)),
    writeCheckpoint: text => transact(['checkpoint'], 'readwrite', tx => { tx.objectStore('checkpoint').put(text, 'current'); }),
    readChunks: () => transact(['chunks'], 'readonly', tx => request(tx.objectStore('chunks').getAll())),
    appendChunks: list => transact(['chunks'], 'readwrite', tx => { for (const chunk of list) tx.objectStore('chunks').put(chunk); }),
    close: async () => db.close(),
  };
}
