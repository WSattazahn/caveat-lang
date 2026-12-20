// Task runner for Caveat programs (spec/caveat-runner-0.1.md).
// Built on the starter host with the event log and single-writer lock on.
// Pure: performs no direct filesystem, network, subprocess or environment I/O;
// all persistence goes through the supplied StarterStore.
import { explain as computeExplain, undoList } from './explain.mjs';
import { CaveatError, payloadText } from './session.mjs';
import { openHost, sourceDigest, StarterError } from './starter.mjs';
import { formatTryErrorRecord } from './try-redact.mjs';

export const RUNNER_STATE_SCHEMA = 'caveat-runner-state/0.1';
export const RUN_SCHEMA = 'caveat-run/0.1';
export const TRY_INPUTS_SCHEMA = 'caveat-try-inputs/0.1';

const HEX_SHA256 = /^[a-f0-9]{64}$/;
const UTF8_ENCODER = new TextEncoder();
const DEFAULT_ATTEMPTS = 1;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_FLUSH_RETRY_MS = 10;
const MAX_RECORDED_EVENTS_PER_TRY = 256;
const MAX_RECORDED_BYTES_PER_TRY = 262_144;
const MAX_INLINE_BYTES_PER_CALL = 65_536;
// Why a try or lookup ended without an answer (D122): it threw, it ran past the
// task's timeout, or it returned without an accepted answer.
const FAILURE_REASONS = new Set(['error', 'timed_out', 'no_answer']);
const TRY_RETURNED = Symbol('returned');
const TRY_TIMED_OUT = Symbol('timed out');
const TRY_CLOSED = Symbol('closed');

export class RunnerError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'RunnerError';
    this.kind = kind;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const frozenFailures = entry => Object.freeze((entry?.failures ?? []).map(failure => Object.freeze({ ...failure })));

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function defaultGenerateKey() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `rk_${hex}`;
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseSendOptions(options) {
  if (options === undefined) return undefined;
  if (!isObject(options)) throw new TypeError('options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'agent') throw new TypeError(`unknown send option ${key}`);
  }
  const { agent } = options;
  if (agent !== undefined && (typeof agent !== 'string' || !agent)) {
    throw new TypeError('agent must be a non-empty string');
  }
  return agent === undefined ? undefined : { agent };
}

function parseRunnerState(text, expectedDigest) {
  let state;
  try { state = JSON.parse(text); } catch {
    throw new RunnerError('store', 'the stored runner state is not JSON');
  }
  if (!isObject(state) || state.schema !== RUNNER_STATE_SCHEMA) {
    throw new RunnerError('store', `the stored runner state is not ${RUNNER_STATE_SCHEMA}`);
  }
  if (typeof state.source_sha256 !== 'string' || !HEX_SHA256.test(state.source_sha256)) {
    throw new RunnerError('store', 'the stored runner state names no valid source_sha256');
  }
  if (state.source_sha256 !== expectedDigest) {
    throw new RunnerError('source', `the runner state was made under source ${state.source_sha256}, not this source ${expectedDigest}`);
  }
  if (!isObject(state.requests)) {
    throw new RunnerError('store', 'the stored runner state requests must be an object');
  }
  const normalized = {};
  for (const [id, entry] of Object.entries(state.requests)) {
    if (!isObject(entry)
      || !Number.isSafeInteger(entry.attempts) || entry.attempts < 0
      || typeof entry.lookup_called !== 'boolean') {
      throw new RunnerError('store', `the stored runner state for ${id} is malformed`);
    }
    const item = { attempts: entry.attempts, lookup_called: entry.lookup_called };
    if (entry.refused_start !== undefined && entry.refused_start !== null) {
      if (!isObject(entry.refused_start) || typeof entry.refused_start.origin !== 'string'
        || typeof entry.refused_start.code !== 'string' || typeof entry.refused_start.message !== 'string') {
        throw new RunnerError('store', `the stored runner state refused_start for ${id} is malformed`);
      }
      item.refused_start = {
        origin: entry.refused_start.origin,
        code: entry.refused_start.code,
        message: entry.refused_start.message,
      };
    }
    if (entry.refused_stop !== undefined && entry.refused_stop !== null) {
      if (!isObject(entry.refused_stop) || typeof entry.refused_stop.origin !== 'string'
        || typeof entry.refused_stop.code !== 'string' || typeof entry.refused_stop.message !== 'string') {
        throw new RunnerError('store', `the stored runner state refused_stop for ${id} is malformed`);
      }
      item.refused_stop = {
        origin: entry.refused_stop.origin,
        code: entry.refused_stop.code,
        message: entry.refused_stop.message,
      };
    }
    if (entry.refused_reports !== undefined) {
      if (!Array.isArray(entry.refused_reports)) {
        throw new RunnerError('store', `the stored runner state refused_reports for ${id} is malformed`);
      }
      item.refused_reports = entry.refused_reports.map(rec => {
        if (!isObject(rec) || typeof rec.event !== 'string' || !isObject(rec.payload)
          || !isObject(rec.rejection) || typeof rec.rejection.origin !== 'string'
          || typeof rec.rejection.code !== 'string' || typeof rec.rejection.message !== 'string') {
          throw new RunnerError('store', `a stored refused report for ${id} is malformed`);
        }
        return {
          event: rec.event,
          payload: structuredClone(rec.payload),
          rejection: {
            origin: rec.rejection.origin,
            code: rec.rejection.code,
            message: rec.rejection.message,
          },
        };
      });
    }
    if (entry.failures !== undefined) {
      if (!Array.isArray(entry.failures)) {
        throw new RunnerError('store', `the stored runner state failures for ${id} is malformed`);
      }
      item.failures = entry.failures.map(rec => {
        if (!isObject(rec) || !FAILURE_REASONS.has(rec.reason)
          || !(rec.step === 'lookup' ? rec.attempt === undefined
            : rec.step === 'perform' && Number.isSafeInteger(rec.attempt) && rec.attempt >= 1)) {
          throw new RunnerError('store', `a stored failure for ${id} is malformed`);
        }
        return rec.step === 'perform'
          ? { step: 'perform', attempt: rec.attempt, reason: rec.reason }
          : { step: 'lookup', reason: rec.reason };
      });
    }
    normalized[id] = item;
  }
  return { schema: RUNNER_STATE_SCHEMA, source_sha256: expectedDigest, requests: normalized };
}

function emptyRunnerState(digest) {
  return { schema: RUNNER_STATE_SCHEMA, source_sha256: digest, requests: {} };
}

function ensureEntry(state, id) {
  if (!Object.hasOwn(state.requests, id)) {
    state.requests[id] = { attempts: 0, lookup_called: false };
  }
  return state.requests[id];
}

function validateRevisionParam(eventInfo, series, role) {
  const param = eventInfo.parameters.find(p => p.name === 'revision');
  if (!param || param.type !== 'number') {
    throw new RunnerError('config', `${role} event ${eventInfo.name} must declare a numeric revision parameter`);
  }
  // A window series numbers its requests without end, so the maximum is the
  // most requests it can ever answer; one no higher than the window stops the
  // series the first time its window would turn over (D120).
  if (series.window === true) {
    if (!(param.min <= 1 && param.max > series.limit)) {
      throw new RunnerError(
        'config',
        `${role} event ${eventInfo.name}'s revision parameter (${param.min}..${param.max}) must allow 1..${series.limit + 1} or more for window series ${series.name}: a window series numbers its requests without end, so this maximum is the most requests it can ever answer (declare a high one, such as 1000000000000)`,
      );
    }
    return;
  }
  if (!(param.min <= 1 && param.max >= series.limit)) {
    throw new RunnerError(
      'config',
      `${role} event ${eventInfo.name}'s revision parameter (${param.min}..${param.max}) must allow 1..${series.limit} for series ${series.name}`,
    );
  }
}

function validateTasksAgainstInterface(iface, runnerAgent, rawTasks, { hasBox = false } = {}) {
  if (typeof runnerAgent !== 'string' || !runnerAgent) {
    throw new RunnerError('config', 'runner agent must be a non-empty string');
  }
  if (!Array.isArray(rawTasks)) {
    throw new RunnerError('config', 'tasks must be an array');
  }
  const agents = new Map((iface.agents ?? []).map(a => [a.name, a]));
  const events = new Map((iface.events ?? []).map(e => [e.name, e]));
  const decisions = new Map((iface.decisions ?? []).map(d => [d.name, d]));
  const sendersByEvent = new Map();
  for (const agent of iface.agents ?? []) {
    for (const eventName of agent.sends) {
      if (!sendersByEvent.has(eventName)) sendersByEvent.set(eventName, []);
      sendersByEvent.get(eventName).push(agent.name);
    }
  }

  const runnerDecl = agents.get(runnerAgent);
  if (!runnerDecl) {
    throw new RunnerError('config', `runner agent ${runnerAgent} is not declared in the program`);
  }
  const runnerSends = new Set(runnerDecl.sends);

  const usedTaskAgents = new Set();
  const usedSeries = new Set();
  const usedRunnerEvents = new Set();
  const validated = [];

  for (let index = 0; index < rawTasks.length; index++) {
    const task = rawTasks[index];
    if (!isObject(task)) throw new RunnerError('config', `tasks[${index}] must be an object`);
    const {
      agent,
      answers,
      start,
      stop,
      attempts = DEFAULT_ATTEMPTS,
      timeout = DEFAULT_TIMEOUT_MS,
      perform,
      lookup,
      component,
      grant,
    } = task;
    if (typeof agent !== 'string' || !agent) throw new RunnerError('config', `tasks[${index}].agent must be a non-empty string`);
    if (typeof answers !== 'string' || !answers) throw new RunnerError('config', `tasks[${index}].answers must be a non-empty string`);
    if (typeof start !== 'string' || !start) throw new RunnerError('config', `tasks[${index}].start must be a non-empty string`);
    if (typeof stop !== 'string' || !stop) throw new RunnerError('config', `tasks[${index}].stop must be a non-empty string`);

    const hasPerform = perform !== undefined;
    const hasComponent = component !== undefined;
    if (hasPerform && hasComponent) {
      throw new RunnerError('config', `tasks[${index}] cannot specify both perform and component`);
    }
    if (!hasPerform && !hasComponent) {
      throw new RunnerError('config', `tasks[${index}] must specify either perform or component`);
    }
    if (hasPerform) {
      if (typeof perform !== 'function') throw new RunnerError('config', `tasks[${index}].perform must be a function`);
      if (lookup !== undefined && typeof lookup !== 'function') {
        throw new RunnerError('config', `tasks[${index}].lookup must be a function`);
      }
      if (grant !== undefined) {
        throw new RunnerError('config', `tasks[${index}].grant is only allowed on component tasks`);
      }
    } else {
      if (typeof component !== 'string' && !(component instanceof Uint8Array) && !(component instanceof ArrayBuffer)) {
        throw new RunnerError('config', `tasks[${index}].component must be a .wasm path or Uint8Array`);
      }
      if (lookup !== undefined) {
        throw new RunnerError('config', `tasks[${index}].lookup cannot be supplied on a component task; the component exports lookup itself`);
      }
      if (!hasBox) {
        throw new RunnerError('config', `tasks[${index}] uses a component and requires the box option (from caveat-lang/box)`);
      }
    }

    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new RunnerError('config', `tasks[${index}].attempts must be a positive integer`);
    }
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw new RunnerError('config', `tasks[${index}].timeout must be a positive finite number`);
    }
    if (agent === runnerAgent) {
      throw new RunnerError('config', `task agent ${agent} cannot be the runner's own agent`);
    }
    if (usedTaskAgents.has(agent)) {
      throw new RunnerError('config', `more than one task uses agent ${agent}`);
    }
    usedTaskAgents.add(agent);

    const agentDecl = agents.get(agent);
    if (!agentDecl) {
      throw new RunnerError('config', `task agent ${agent} is not declared in the program`);
    }
    if (!agentDecl.sends.length) {
      throw new RunnerError('config', `task agent ${agent} sends no events`);
    }

    const series = decisions.get(answers);
    if (!series) {
      throw new RunnerError('config', `answers ${answers} is not a decision series of the program`);
    }
    if (usedSeries.has(answers)) {
      throw new RunnerError('config', `more than one task answers series ${answers}`);
    }
    usedSeries.add(answers);

    for (const eventName of agentDecl.sends) {
      const eventInfo = events.get(eventName);
      if (!eventInfo) {
        throw new RunnerError('config', `event ${eventName} sent by ${agent} is not declared`);
      }
      validateRevisionParam(eventInfo, series, `task ${agent}`);
    }

    if (start === stop) {
      throw new RunnerError('config', `task for ${answers} cannot use ${start} as both start and stop`);
    }
    for (const [role, eventName] of [['start', start], ['stop', stop]]) {
      if (!runnerSends.has(eventName)) {
        throw new RunnerError('config', `${role} event ${eventName} must be in runner agent ${runnerAgent}'s sends list`);
      }
      const senders = sendersByEvent.get(eventName) ?? [];
      if (senders.length !== 1 || senders[0] !== runnerAgent) {
        throw new RunnerError('config', `${role} event ${eventName} must be sent by runner agent ${runnerAgent} alone`);
      }
      if (usedRunnerEvents.has(eventName)) {
        throw new RunnerError('config', `${role} event ${eventName} is already used by another task`);
      }
      usedRunnerEvents.add(eventName);
      const eventInfo = events.get(eventName);
      if (!eventInfo) {
        throw new RunnerError('config', `${role} event ${eventName} is not declared`);
      }
      validateRevisionParam(eventInfo, series, role);
      if (role === 'start') {
        const keyParam = eventInfo.parameters.find(p => p.name === 'key');
        if (!keyParam || keyParam.type !== 'id') {
          throw new RunnerError('config', `start event ${eventName} must declare a key parameter of type id`);
        }
        const extra = eventInfo.parameters.find(p => p.name !== 'revision' && p.name !== 'key');
        if (extra) {
          throw new RunnerError('config', `start event ${eventName} has unsupported parameter ${extra.name}; only revision and key are allowed`);
        }
      } else {
        const extra = eventInfo.parameters.find(p => p.name !== 'revision');
        if (extra) {
          throw new RunnerError('config', `stop event ${eventName} has unsupported parameter ${extra.name}; only revision is allowed`);
        }
      }
    }

    validated.push({
      agent,
      answers,
      start,
      stop,
      attempts,
      timeout,
      kind: hasComponent ? 'component' : 'host',
      perform: hasPerform ? perform : null,
      lookup: hasPerform ? (lookup ?? null) : null,
      component: hasComponent ? component : null,
      grant: hasComponent ? grant : undefined,
      prepared: null,
      sends: Object.freeze([...agentDecl.sends]),
      allowedEvents: new Set(agentDecl.sends),
    });
  }

  return validated;
}

function buildRequestGrounds(snapshot, id) {
  const evidenceNames = snapshot.commitment_grounds?.[id]?.evidence ?? [];
  const readingById = new Map();
  for (const stream of Object.values(snapshot.reading_streams ?? {})) {
    for (const occ of stream.occurrences ?? []) readingById.set(occ.id, occ);
  }
  return Object.freeze(evidenceNames.map(name => {
    const occ = readingById.get(name);
    return Object.freeze({
      name,
      value: occ ? occ.value : null,
      note: occ?.note ?? null,
    });
  }));
}

function parseRevisionOrdinal(id, series) {
  const prefix = `${series}@`;
  if (!id.startsWith(prefix)) return null;
  const num = Number(id.slice(prefix.length));
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

function wrapStarterError(error) {
  if (error instanceof StarterError) return new RunnerError(error.kind, error.message);
  return error;
}

function sanitizeGrantForRecord(grant) {
  return {
    http: (grant?.http ?? []).map(entry => (typeof entry === 'string' ? entry : entry.origin)),
    dirs: (grant?.dirs ?? []).map(dir => ({ guest: dir.guest, mode: dir.mode })),
    clock: Boolean(grant?.clock),
    random: Boolean(grant?.random),
    memory_mb: grant?.memoryMb ?? 64,
  };
}

function createTryInputRecorder() {
  const inputs = [];
  let omittedEvents = 0;
  let usedBytes = 0;
  let pendingInlineBytes = 0;
  let truncated = false;
  const utf8Bytes = text => UTF8_ENCODER.encode(text).byteLength;
  return {
    record(entry) {
      pendingInlineBytes = 0;
      if (inputs.length >= MAX_RECORDED_EVENTS_PER_TRY) {
        omittedEvents += 1;
        truncated = true;
        return;
      }
      // A smaller call may still fit after an omission. Number retained entries.
      const recorded = { seq: inputs.length + 1, ...entry };
      const entryBytes = utf8Bytes(JSON.stringify(recorded)) + (inputs.length > 0 ? 1 : 0);
      if (usedBytes + entryBytes > MAX_RECORDED_BYTES_PER_TRY) {
        omittedEvents += 1;
        truncated = true;
        return;
      }
      // Outgoing request bytes are compared by length and digest.
      if (entry?.bytes_truncated || entry?.response_body?.bytes_truncated) {
        truncated = true;
      }
      usedBytes += entryBytes;
      inputs.push(recorded);
    },
    consumeBytes(wanted) {
      const n = Math.max(0, Math.floor(Number(wanted) || 0));
      const avail = Math.max(0, MAX_RECORDED_BYTES_PER_TRY - usedBytes - pendingInlineBytes - 512);
      const take = Math.min(n, MAX_INLINE_BYTES_PER_CALL, avail);
      pendingInlineBytes += take;
      return take;
    },
    finish(meta) {
      const build = () => ({
        schema: TRY_INPUTS_SCHEMA,
        ...meta,
        inputs,
        truncated,
        ...(omittedEvents > 0 ? { omitted_events: omittedEvents } : {}),
      });
      let out = build();
      while (inputs.length > 0 && utf8Bytes(JSON.stringify(out)) > MAX_RECORDED_BYTES_PER_TRY) {
        inputs.pop();
        omittedEvents += 1;
        truncated = true;
        out = build();
      }
      return out;
    },
  };
}

/**
 * Opens a Caveat task runner on `store` (with event log and single-writer lock).
 * Validates every task against `runtime.interface(source)` before touching the store.
 */
export async function openRunner({
  runtime,
  source,
  store,
  agent,
  tasks,
  generateKey = defaultGenerateKey,
  moduleBindings = undefined,
  flushRetryDelay = DEFAULT_FLUSH_RETRY_MS,
  box = undefined,
  protectedPaths = undefined,
  recordTryInputs = false,
  recordTryErrorMessages = false,
  onError = undefined,
} = {}) {
  if (!runtime || typeof runtime.open !== 'function' || typeof runtime.interface !== 'function') {
    throw new TypeError('runtime must be a loaded Caveat runtime');
  }
  if (!store) throw new TypeError('store is required');
  if (typeof generateKey !== 'function') throw new TypeError('generateKey must be a function');
  if (typeof recordTryInputs !== 'boolean') throw new RunnerError('config', 'recordTryInputs must be a boolean');
  if (typeof recordTryErrorMessages !== 'boolean') {
    throw new RunnerError('config', 'recordTryErrorMessages must be a boolean');
  }
  if (recordTryErrorMessages && !recordTryInputs) {
    throw new RunnerError('config', 'recordTryErrorMessages requires recordTryInputs: true');
  }
  if (onError !== undefined && typeof onError !== 'function') throw new TypeError('onError must be a function');
  if (typeof flushRetryDelay !== 'number' || !Number.isFinite(flushRetryDelay) || flushRetryDelay < 0) {
    throw new TypeError('flushRetryDelay must be a non-negative finite number');
  }
  if (box !== undefined && (!isObject(box) || typeof box.prepareTask !== 'function')) {
    throw new RunnerError('config', 'box must be a TaskBox created by caveat-lang/box');
  }
  if (protectedPaths !== undefined && !isObject(protectedPaths)) {
    throw new RunnerError('config', 'protectedPaths must be an object');
  }
  if (typeof store.readLog !== 'function' || typeof store.appendLog !== 'function'
    || typeof store.acquireLock !== 'function' || typeof store.readRunnerState !== 'function'
    || typeof store.writeRunnerState !== 'function') {
    throw new RunnerError(
      'store',
      'this store does not support the task runner (missing readLog, appendLog, acquireLock, readRunnerState or writeRunnerState)',
    );
  }
  if (recordTryInputs && typeof store.appendTryInput !== 'function') {
    throw new RunnerError('store', 'this store does not support recordTryInputs (missing appendTryInput)');
  }

  const digest = sourceDigest(source);
  const iface = runtime.interface(source);
  const validatedTasks = validateTasksAgainstInterface(iface, agent, tasks, { hasBox: box !== undefined });
  const taskBySeries = new Map(validatedTasks.map(task => [task.answers, task]));
  const taskByStart = new Map(validatedTasks.map(task => [task.start, task]));
  const taskByStop = new Map(validatedTasks.map(task => [task.stop, task]));
  const taskAgents = new Set(validatedTasks.map(task => task.agent));

  // Prepare and validate every boxed WebAssembly component and grant BEFORE
  // opening, locking or writing the store.
  const preparedTasks = [];
  const disposePrepared = async () => {
    for (const prepared of preparedTasks) {
      try { await prepared.dispose?.(); } catch { /* ignore */ }
    }
  };
  const allComponentPaths = validatedTasks
    .filter(task => task.kind === 'component' && typeof task.component === 'string')
    .map(task => task.component);
  const mergedProtectedPaths = {
    store: typeof store.directory === 'string' ? store.directory : (protectedPaths?.store ?? null),
    program: protectedPaths?.program ?? null,
    tasks: protectedPaths?.tasks ?? null,
    components: [...allComponentPaths, ...(protectedPaths?.components ?? [])],
    extra: protectedPaths?.extra ?? [],
  };
  try {
    for (const task of validatedTasks) {
      if (task.kind === 'component') {
        const prepared = await box.prepareTask({
          agent: task.agent,
          answers: task.answers,
          component: task.component,
          grant: task.grant,
          protectedPaths: mergedProtectedPaths,
        });
        task.prepared = prepared;
        preparedTasks.push(prepared);
      }
    }
  } catch (error) {
    await disposePrepared();
    throw error;
  }

  let host;
  try {
    host = await openHost({ runtime, source, store, log: true, moduleBindings });
  } catch (error) {
    await disposePrepared();
    throw wrapStarterError(error);
  }

  let runnerState;
  const startedRequests = new Map(); // id -> key
  const stoppedRequests = new Set(); // id
  try {
    const rawState = await store.readRunnerState();
    runnerState = rawState === null || rawState === undefined
      ? emptyRunnerState(digest)
      : parseRunnerState(rawState, digest);
    const lines = await store.readLog();
    if (!Array.isArray(lines)) throw new RunnerError('store', 'store.readLog() did not return a list of lines');
    if (lines.length !== host.sequence) {
      throw new RunnerError('store', `the event log has ${lines.length} line(s), which does not match sequence ${host.sequence}`);
    }
    for (const line of lines) {
      const rec = JSON.parse(line);
      if (rec.agent !== agent) continue;
      const startTask = taskByStart.get(rec.event);
      if (startTask && Number.isSafeInteger(rec.payload?.revision) && typeof rec.payload?.key === 'string') {
        const id = `${startTask.answers}@${rec.payload.revision}`;
        if (!startedRequests.has(id)) startedRequests.set(id, rec.payload.key);
      }
      const stopTask = taskByStop.get(rec.event);
      if (stopTask && Number.isSafeInteger(rec.payload?.revision)) {
        stoppedRequests.add(`${stopTask.answers}@${rec.payload.revision}`);
      }
    }
  } catch (error) {
    await host.close();
    await disposePrepared();
    throw wrapStarterError(error);
  }

  const taskScopes = new Map(validatedTasks.map(task => [
    task.answers,
    host.scope(task.sends, { agent: task.agent }),
  ]));

  let closing = false;
  let closed = false;
  const closeController = new AbortController();
  let stateQueue = Promise.resolve();
  let tryInputQueue = Promise.resolve();
  let schedulePromise = null;
  let schedulePending = false;
  const activeWorkers = new Map(); // id -> Promise<void>
  const runningControllers = new Map(); // id -> Set<AbortController>

  function usable() {
    if (closed || closing) throw new RunnerError('closed', 'the runner is closed');
    if (host.state !== 'open') throw new RunnerError('fatal', 'the session is unusable; open the runner again from its store');
  }

  function mutateRunnerState(fn) {
    const run = stateQueue.then(async () => {
      const draft = structuredClone(runnerState);
      fn(draft);
      await store.writeRunnerState(JSON.stringify(draft));
      runnerState = draft;
    });
    stateQueue = run.catch(() => {});
    return run;
  }

  function appendTryInputRecord(record, meta) {
    const line = JSON.stringify(record);
    const run = tryInputQueue.then(() => store.appendTryInput(line)).catch(error => {
      reportError({ step: 'try_inputs', id: meta.id, series: meta.series, revision: meta.revision, error });
    });
    tryInputQueue = run;
    return run;
  }

  function isRequestWaiting(series, id) {
    if (closed || closing || host.state !== 'open') return false;
    try {
      return host.waitingRequest(series) === id;
    } catch {
      return false;
    }
  }

  function findRevisionInSnapshot(snapshot, series, id) {
    return snapshot.decision_series?.[series]?.revisions?.find(rev => rev.id === id) ?? null;
  }

  function isRequestResolved(series, id) {
    if (closed || host.state !== 'open') return false;
    try {
      const rev = findRevisionInSnapshot(host.snapshot(), series, id);
      return rev !== null && rev.outcome !== undefined;
    } catch {
      return false;
    }
  }

  function checkSignals() {
    for (const [id, controllers] of runningControllers) {
      const at = id.lastIndexOf('@');
      const series = at > 0 ? id.slice(0, at) : '';
      if (!isRequestWaiting(series, id)) {
        for (const controller of controllers) {
          if (!controller.signal.aborted) controller.abort(new Error(`request ${id} is no longer waiting`));
        }
      }
    }
  }

  async function ensureDurable() {
    while (!closing && !closed && host.state === 'open' && !host.durable) {
      const flushed = await host.flush();
      if (flushed.durable) return true;
      if (closing || closed || host.state !== 'open') return false;
      await sleep(flushRetryDelay, closeController.signal);
    }
    return !closed && host.state === 'open' && host.durable;
  }

  function buildTaskRequest(task, id, revision, key, signal) {
    const snapshot = host.snapshot();
    const value = snapshot.commitment_bases?.[id]?.value ?? null;
    const grounds = buildRequestGrounds(snapshot, id);
    const view = deepFreeze(structuredClone(host.view()));
    return Object.freeze({
      id,
      series: task.answers,
      revision,
      key,
      value,
      grounds,
      signal,
      waiting: () => isRequestWaiting(task.answers, id),
      view,
    });
  }

  function makeTryReport(task, id, revision, stateObj) {
    const scope = taskScopes.get(task.answers);
    let tryClosed = false;
    const close = () => { tryClosed = true; };

    const report = async (event, payload = {}) => {
      if (tryClosed || closing || closed) {
        return {
          handled: false,
          accepted: false,
          durable: closed ? false : host.durable,
          error: { kind: 'closed', message: 'this try is closed' },
        };
      }
      if (typeof event !== 'string' || !event) {
        return {
          handled: false,
          accepted: false,
          durable: host.durable,
          error: { kind: 'payload', message: 'event must be a non-empty string' },
        };
      }
      if (!task.allowedEvents.has(event)) {
        return {
          handled: true,
          accepted: false,
          durable: host.durable,
          rejection: {
            origin: 'input',
            code: 'unknown_event',
            message: `${event} is not in ${task.agent}'s sends list: ${task.sends.join(', ')}`,
          },
          sequence: host.sequence,
        };
      }
      if (!isObject(payload)) {
        return {
          handled: false,
          accepted: false,
          durable: host.durable,
          error: { kind: 'payload', message: 'payload must be a plain object' },
        };
      }
      if (Object.hasOwn(payload, 'revision') && payload.revision !== revision) {
        return {
          handled: true,
          accepted: false,
          durable: host.durable,
          rejection: {
            origin: 'input',
            code: 'payload_invalid',
            message: `report for ${id} cannot name revision ${String(payload.revision)}`,
          },
          sequence: host.sequence,
        };
      }
      const finalPayload = { ...payload, revision };
      try { payloadText(finalPayload); } catch (error) {
        if (error instanceof CaveatError) {
          return {
            handled: false,
            accepted: false,
            durable: host.durable,
            error: { kind: error.kind, message: error.message },
          };
        }
        throw error;
      }

      const result = await scope.send(event, finalPayload);
      if (result.accepted) {
        if (!result.durable) {
          await ensureDurable();
        }
        stateObj.acceptedAnswer = true;
        checkSignals();
        kickSchedule();
        return { ...result, durable: host.durable };
      }
      if (result.handled && !result.accepted) {
        if (result.rejection.origin === 'evaluation' && result.rejection.code === 'already_resolved') {
          stateObj.alreadyResolved = true;
        } else {
          stateObj.reportRefused = true;
          stateObj.refusals = (stateObj.refusals ?? 0) + 1;
          try {
            await mutateRunnerState(draft => {
              const entry = ensureEntry(draft, id);
              entry.refused_reports ??= [];
              entry.refused_reports.push({
                event,
                payload: JSON.parse(payloadText(finalPayload)),
                rejection: { ...result.rejection },
              });
            });
          } catch { /* runner state write failed; refusal already observed in memory */ }
        }
      }
      return result;
    };

    return { report, close };
  }

  async function invokeWithTimeout(task, id, revision, key, fnOrMode, outcomeTracker, requireWaiting = false, attempt = undefined) {
    const controller = new AbortController();
    let set = runningControllers.get(id);
    if (!set) { set = new Set(); runningControllers.set(id, set); }
    set.add(controller);

    const { report, close: closeReport } = makeTryReport(task, id, revision, outcomeTracker);
    const tryRecorder = recordTryInputs && task.kind === 'component' ? createTryInputRecorder() : null;
    let recordedBoxRequest = null;

    let timer = null;
    let onCloseAbort = null;
    const timeoutPromise = new Promise(resolve => {
      timer = setTimeout(() => {
        closeReport();
        if (!controller.signal.aborted) controller.abort(new Error(`task ${task.agent} timed out after ${task.timeout}ms`));
        resolve(TRY_TIMED_OUT);
      }, task.timeout);
      onCloseAbort = () => {
        closeReport();
        if (!controller.signal.aborted) controller.abort(new Error('runner closed'));
        resolve(TRY_CLOSED);
      };
      if (closeController.signal.aborted) onCloseAbort();
      else closeController.signal.addEventListener('abort', onCloseAbort, { once: true });
    });

    const workPromise = Promise.resolve().then(() => {
      if (requireWaiting && !isRequestWaiting(task.answers, id)) {
        if (!controller.signal.aborted) controller.abort(new Error(`request ${id} is no longer waiting`));
        return undefined;
      }
      if (task.kind === 'component') {
        const snapshot = host.snapshot();
        const boxRequest = Object.freeze({
          id,
          revision,
          key,
          value: snapshot.commitment_bases?.[id]?.value ?? null,
          grounds: buildRequestGrounds(snapshot, id),
        });
        recordedBoxRequest = boxRequest;
        const hooks = {
          signal: controller.signal,
          waiting: () => isRequestWaiting(task.answers, id),
          report,
          ...(tryRecorder ? { tryRecorder } : {}),
        };
        return fnOrMode === 'lookup'
          ? task.prepared.runLookup(boxRequest, hooks)
          : task.prepared.runPerform(boxRequest, hooks);
      }
      const request = buildTaskRequest(task, id, revision, key, controller.signal);
      return fnOrMode(request, report);
    });
    // Prevent unhandled rejection if work settles after a timeout.
    workPromise.catch(() => {});

    let result = { outcome: 'returned' };
    try {
      const winner = await Promise.race([workPromise.then(() => TRY_RETURNED), timeoutPromise]);
      if (winner === TRY_TIMED_OUT) result = { outcome: 'timed_out' };
      else if (winner === TRY_CLOSED) result = { outcome: 'closed' };
      // For boxed tasks, wait briefly for worker.terminate() cleanup after an
      // abort so no worker outlives its try or runner.close().
      if (task.kind === 'component' && (winner === TRY_TIMED_OUT || winner === TRY_CLOSED)) {
        await Promise.race([workPromise.catch(() => {}), sleep(2000)]);
      }
    } catch (error) {
      // A task that throws reports nothing; retries or lookup/stop follow.
      result = { outcome: 'error', error };
    } finally {
      clearTimeout(timer);
      if (onCloseAbort) closeController.signal.removeEventListener('abort', onCloseAbort);
      closeReport();
      set.delete(controller);
      if (set.size === 0) runningControllers.delete(id);
      if (tryRecorder && recordedBoxRequest) {
        const step = fnOrMode === 'lookup' ? 'lookup' : 'perform';
        const effectiveGrant = task.prepared?.grant ?? task.grant;
        const formattedError = result.outcome === 'error'
          ? formatTryErrorRecord(result.error, {
            includeMessage: recordTryErrorMessages,
            dirs: recordTryErrorMessages ? [
              ...(task.prepared?.resolvedDirs ?? []),
              ...(effectiveGrant?.dirs ?? []),
            ] : [],
          })
          : null;
        const record = tryRecorder.finish({
          id,
          series: task.answers,
          revision,
          key,
          agent: task.agent,
          step,
          ...(step === 'perform' ? { attempt } : {}),
          component_sha256: task.prepared?.componentSha256 ?? null,
          grant: sanitizeGrantForRecord(effectiveGrant),
          request: {
            id: recordedBoxRequest.id,
            revision: recordedBoxRequest.revision,
            key: recordedBoxRequest.key,
            value: recordedBoxRequest.value,
            grounds: recordedBoxRequest.grounds.map(g => ({ name: g.name, value: g.value, note: g.note })),
          },
          outcome: result.outcome,
          ...(formattedError ?? {}),
        });
        await appendTryInputRecord(record, { id, series: task.answers, revision });
      }
    }
    return result;
  }

  function reportError(info) {
    if (!onError) return;
    try {
      const pending = onError(Object.freeze(info));
      if (pending && typeof pending.then === 'function') pending.then(undefined, () => {});
    } catch { /* an onError that throws changes nothing */ }
  }

  // Record why a try or lookup ended without an answer, in runner.json and
  // through onError (D122). Nothing is recorded when the runner closed the try,
  // when a perform try's request is no longer waiting, or when the program
  // refused one of the try's reports (refused_reports already says why).
  async function noteFailure(task, id, revision, step, attempt, result, refusalsBefore, tracker) {
    if (result.outcome === 'closed' || closing || closed || host.state !== 'open') return;
    if ((tracker.refusals ?? 0) > refusalsBefore) return;
    if (step === 'perform' && !isRequestWaiting(task.answers, id)) return;
    const reason = result.outcome === 'error' ? 'error' : result.outcome === 'timed_out' ? 'timed_out' : 'no_answer';
    const failure = step === 'perform' ? { step, attempt, reason } : { step, reason };
    try {
      await mutateRunnerState(draft => {
        const item = ensureEntry(draft, id);
        item.failures ??= [];
        item.failures.push({ ...failure });
      });
    } catch { /* runner state write failed; the failure is still reported below */ }
    reportError({ ...failure, id, series: task.answers, revision, error: result.error });
  }

  async function runRequestWorker(task, id, revision, key) {
    const tracker = { acceptedAnswer: false, alreadyResolved: false, reportRefused: false };
    const hasAnswer = () => tracker.acceptedAnswer || tracker.alreadyResolved || isRequestResolved(task.answers, id);

    // 1. Perform loop while still waiting and attempts remain.
    while (!closing && !closed && host.state === 'open') {
      if (hasAnswer()) return true;
      const entry = runnerState.requests[id];
      const attemptsSoFar = entry?.attempts ?? 0;
      const lookupDone = entry?.lookup_called === true;
      const priorRefused = (entry?.refused_reports?.length ?? 0) > 0;
      if (!isRequestWaiting(task.answers, id) || attemptsSoFar >= task.attempts || lookupDone || priorRefused || tracker.reportRefused) {
        break;
      }
      try {
        await mutateRunnerState(draft => {
          const item = ensureEntry(draft, id);
          item.attempts += 1;
        });
      } catch {
        // Could not persist try count; do not invoke task unrecorded or tight-loop.
        return false;
      }
      if (closing || closed || host.state !== 'open') return true;
      if (hasAnswer()) return true;
      if (!isRequestWaiting(task.answers, id)) break;
      const refusalsBefore = tracker.refusals ?? 0;
      const tried = await invokeWithTimeout(task, id, revision, key, task.kind === 'component' ? 'perform' : task.perform, tracker, true, attemptsSoFar + 1);
      if (hasAnswer()) return true;
      await noteFailure(task, id, revision, 'perform', attemptsSoFar + 1, tried, refusalsBefore, tracker);
      if (tracker.reportRefused) break;
    }

    if (closing || closed || host.state !== 'open') return true;
    if (hasAnswer()) return true;

    // 2. Give-up path: lookup (at most once) then stop.
    const beforeLookup = runnerState.requests[id];
    const hasLookup = task.kind === 'component' ? true : Boolean(task.lookup);
    if (hasLookup && !beforeLookup?.lookup_called) {
      try {
        await mutateRunnerState(draft => {
          const item = ensureEntry(draft, id);
          item.lookup_called = true;
        });
      } catch {
        // Could not persist lookup call; do not invoke lookup unrecorded or tight-loop.
        return false;
      }
      if (closing || closed || host.state !== 'open') return true;
      if (hasAnswer()) return true;
      const refusalsBefore = tracker.refusals ?? 0;
      const looked = await invokeWithTimeout(task, id, revision, key, task.kind === 'component' ? 'lookup' : task.lookup, tracker);
      if (hasAnswer()) return true;
      await noteFailure(task, id, revision, 'lookup', undefined, looked, refusalsBefore, tracker);
    }

    if (closing || closed || host.state !== 'open') return true;
    if (hasAnswer() || stoppedRequests.has(id) || runnerState.requests[id]?.refused_stop) return true;

    const stopResult = await host.send(task.stop, { revision }, { agent });
    if (stopResult.accepted) {
      stoppedRequests.add(id);
      if (!stopResult.durable) await ensureDurable();
      checkSignals();
      kickSchedule();
    } else if (stopResult.handled && !stopResult.accepted) {
      if (!isRequestResolved(task.answers, id)) {
        try {
          await mutateRunnerState(draft => {
            const item = ensureEntry(draft, id);
            item.refused_stop = { ...stopResult.rejection };
          });
        } catch { /* ignore runner state write failure */ }
      }
    }
    return true;
  }

  function spawnWorker(task, id, revision, key) {
    if (activeWorkers.has(id) || closing || closed) return;
    let reschedule = true;
    const promise = runRequestWorker(task, id, revision, key)
      .then(shouldReschedule => { reschedule = shouldReschedule !== false; })
      .catch(() => {})
      .finally(() => {
        activeWorkers.delete(id);
        if (reschedule && !closing && !closed && host.state === 'open') kickSchedule();
      });
    activeWorkers.set(id, promise);
  }

  async function schedulePass() {
    if (closing || closed || host.state !== 'open') return;
    checkSignals();
    const durable = await ensureDurable();
    if (!durable || closing || closed || host.state !== 'open') return;

    const snapshot = host.snapshot();

    // Case A: Resume or finish any already-started, unanswered, unstopped held revisions.
    for (const [id, key] of startedRequests) {
      if (activeWorkers.has(id) || stoppedRequests.has(id)) continue;
      const at = id.lastIndexOf('@');
      if (at < 1) continue;
      const series = id.slice(0, at);
      const task = taskBySeries.get(series);
      if (!task) continue;
      const rev = findRevisionInSnapshot(snapshot, series, id);
      if (!rev || rev.outcome !== undefined) continue;
      if (runnerState.requests[id]?.refused_stop) continue;
      spawnWorker(task, id, rev.ordinal, key);
    }

    // Case B: Start any current waiting revision not yet started or start-refused.
    for (const task of validatedTasks) {
      if (closing || closed || host.state !== 'open') return;
      const waitingId = host.waitingRequest(task.answers);
      if (!waitingId) continue;
      if (startedRequests.has(waitingId) || activeWorkers.has(waitingId)) continue;
      if (runnerState.requests[waitingId]?.refused_start) continue;

      const revision = parseRevisionOrdinal(waitingId, task.answers);
      if (revision === null) continue;
      let key;
      try {
        key = String(generateKey({ series: task.answers, revision, id: waitingId }));
      } catch (error) {
        // A key generator that throws skips this request, not the pass; the
        // next accepted send, flush or finished try tries again (D122).
        reportError({ step: 'key', id: waitingId, series: task.answers, revision, error });
        continue;
      }
      const startResult = await host.send(task.start, { revision, key }, { agent });
      if (!startResult.handled) continue;
      if (!startResult.accepted) {
        try {
          await mutateRunnerState(draft => {
            const item = ensureEntry(draft, waitingId);
            item.refused_start = { ...startResult.rejection };
          });
        } catch { /* ignore runner state write failure */ }
        continue;
      }
      startedRequests.set(waitingId, key);
      const startDurable = startResult.durable ? true : await ensureDurable();
      if (!startDurable || closing || closed || host.state !== 'open') return;
      spawnWorker(task, waitingId, revision, key);
    }
  }

  function kickSchedule() {
    if (closing || closed || host.state !== 'open') return;
    schedulePending = true;
    if (schedulePromise) return;
    schedulePromise = (async () => {
      try {
        while (schedulePending && !closing && !closed && host.state === 'open') {
          schedulePending = false;
          await schedulePass();
        }
      } catch {
        // As in the Python runner, a pass that throws ends that pass, not the
        // process; the next accepted send, flush or finished try schedules
        // again (D122).
      } finally {
        schedulePromise = null;
      }
    })();
  }

  async function idle() {
    while (true) {
      if (schedulePromise) await schedulePromise;
      if (activeWorkers.size > 0) {
        await Promise.all([...activeWorkers.values()]);
        continue;
      }
      if (!schedulePending || closing || closed || host.state !== 'open') break;
    }
  }

  function needsAttention() {
    usable();
    const snapshot = host.snapshot();
    const list = [];
    for (const task of validatedTasks) {
      const seriesObj = snapshot.decision_series?.[task.answers];
      if (!seriesObj) continue;
      const waitingId = host.waitingRequest(task.answers);
      for (const rev of seriesObj.revisions ?? []) {
        if (rev.outcome !== undefined) continue;
        const id = rev.id;
        const entry = runnerState.requests[id];
        const waiting = waitingId === id;
        if (stoppedRequests.has(id)) {
          list.push(Object.freeze({
            id,
            series: task.answers,
            revision: rev.ordinal,
            reason: 'stopped',
            key: startedRequests.get(id) ?? null,
            waiting,
            refusedReports: Object.freeze(structuredClone(entry?.refused_reports ?? [])),
            failures: frozenFailures(entry),
          }));
        } else if (entry?.refused_stop) {
          list.push(Object.freeze({
            id,
            series: task.answers,
            revision: rev.ordinal,
            reason: 'stop_refused',
            key: startedRequests.get(id) ?? null,
            waiting,
            refusedStop: Object.freeze({ ...entry.refused_stop }),
            refusedReports: Object.freeze(structuredClone(entry.refused_reports ?? [])),
            failures: frozenFailures(entry),
          }));
        } else if (entry?.refused_start && waiting) {
          list.push(Object.freeze({
            id,
            series: task.answers,
            revision: rev.ordinal,
            reason: 'start_refused',
            key: null,
            waiting: true,
            refusedStart: Object.freeze({ ...entry.refused_start }),
            refusedReports: Object.freeze([]),
            failures: frozenFailures(entry),
          }));
        }
      }
    }
    return Object.freeze(list);
  }

  async function explainFromLog() {
    usable();
    // The log is sent again as the host's session reads the program, which
    // a checkpoint a release with other defaults wrote keeps as that release
    // read it.
    const { defaults } = host;
    if (!host.durable) {
      const flushed = await host.flush();
      if (!flushed.durable) {
        throw new RunnerError('store', 'cannot explain while the event log has unflushed events');
      }
    }
    const lines = await store.readLog();
    const session = runtime.open(source, { defaults });
    const sent = [];
    const archive = [];
    let snapshot = session.snapshot();
    try {
      for (const line of lines) {
        const rec = JSON.parse(line);
        const payload = rec.payload ?? {};
        const from = rec.agent === undefined ? {} : { agent: rec.agent };
        const { snapshot: after, ...outcome } = rec.agent === undefined
          ? session.dispatch(rec.event, payload)
          : session.dispatch(rec.event, payload, from);
        sent.push({
          event: rec.event,
          payload,
          ...from,
          outcome,
          ...(outcome.outcome === 'accepted' ? { sequence: after.sequence, effects: after.effects } : {}),
        });
        if (outcome.outcome === 'accepted') {
          snapshot = after;
          for (const item of session.drainArchive()) archive.push(item);
        }
      }
    } finally {
      session.close();
    }
    return computeExplain(snapshot, sent, { archive });
  }

  const runner = {
    get state() { return closed ? 'closed' : host.state; },
    get agent() { return agent; },
    get tasks() {
      return Object.freeze(validatedTasks.map(t => Object.freeze({
        agent: t.agent,
        answers: t.answers,
        start: t.start,
        stop: t.stop,
        attempts: t.attempts,
        timeout: t.timeout,
      })));
    },
    get sourceSha256() { return host.sourceSha256; },
    get sequence() { return host.sequence; },
    get durable() { return host.durable; },
    async send(event, payload = {}, options = undefined) {
      usable();
      const parsed = parseSendOptions(options);
      if (parsed?.agent === agent) {
        return {
          handled: true,
          accepted: false,
          durable: host.durable,
          rejection: {
            origin: 'input',
            code: 'wrong_agent',
            message: `agent ${agent} is reserved for the runner`,
          },
          sequence: host.sequence,
        };
      }
      if (parsed?.agent !== undefined && taskAgents.has(parsed.agent)) {
        return {
          handled: true,
          accepted: false,
          durable: host.durable,
          rejection: {
            origin: 'input',
            code: 'wrong_agent',
            message: `agent ${parsed.agent} is reserved for its task`,
          },
          sequence: host.sequence,
        };
      }
      const result = await host.send(event, payload, parsed);
      if (result.accepted) {
        checkSignals();
        kickSchedule();
      }
      return result;
    },
    async flush() {
      usable();
      const result = await host.flush();
      if (result.durable) kickSchedule();
      return result;
    },
    view() { usable(); return host.view(); },
    snapshot() { usable(); return host.snapshot(); },
    resync(clientSequence) { usable(); return host.resync(clientSequence); },
    assessment(decision) { usable(); return host.assessment(decision); },
    permits(decision) { usable(); return host.permits(decision); },
    waitingRequest(series) { usable(); return host.waitingRequest(series); },
    history(decision) { usable(); return host.history(decision); },
    dependents(name, depOptions) { usable(); return host.dependents(name, depOptions); },
    archive() { usable(); return host.archive(); },
    explain: explainFromLog,
    needsAttention,
    idle,
    async close() {
      if (closed) return;
      closing = true;
      schedulePending = false;
      if (!closeController.signal.aborted) closeController.abort(new Error('runner closed'));
      for (const controllers of runningControllers.values()) {
        for (const controller of controllers) {
          if (!controller.signal.aborted) controller.abort(new Error('runner closed'));
        }
      }
      try {
        if (schedulePromise) await schedulePromise;
      } catch { /* ignore */ }
      if (activeWorkers.size > 0) {
        await Promise.allSettled([...activeWorkers.values()]);
      }
      try {
        await stateQueue;
      } catch { /* ignore */ }
      try {
        await tryInputQueue;
      } catch { /* ignore */ }
      closed = true;
      await disposePrepared();
      await host.close();
    },
  };

  // Start or resume any pending work from the reopened store immediately.
  kickSchedule();
  return runner;
}

// ------------------------------------------------------------------ line protocol for `caveat run`

const RUN_FIELDS = {
  dispatch: ['event', 'payload', 'agent', 'snapshot', 'view'],
  view: [],
  snapshot: [],
  explain: [],
  dependents: ['of'],
  undoList: [],
  needsAttention: [],
  idle: [],
  close: [],
};

class RunRequestError extends Error {}

function parseRunRequest(line) {
  let request;
  try { request = JSON.parse(line); } catch (error) {
    throw new RunRequestError(`not JSON: ${error.message}`);
  }
  if (!isObject(request)) throw new RunRequestError('a request must be a JSON object');
  const { id = null, op, ...rest } = request;
  if (op === 'restore') {
    throw Object.assign(
      new RunRequestError('restore is not allowed in caveat run; a restore would replace the record without matching event-log entries'),
      { id },
    );
  }
  if (op === 'drainArchive') {
    throw Object.assign(
      new RunRequestError('drainArchive is not allowed in caveat run; the store already retains the archive'),
      { id },
    );
  }
  if (typeof op !== 'string' || !Object.hasOwn(RUN_FIELDS, op)) {
    throw Object.assign(new RunRequestError(`"op" must be one of ${Object.keys(RUN_FIELDS).join(', ')}`), { id });
  }
  const extra = Object.keys(rest).find(key => !RUN_FIELDS[op].includes(key));
  if (extra) throw Object.assign(new RunRequestError(`${op} has no field ${extra}`), { id });
  return { id, op, ...rest };
}

/**
 * Pure line-protocol adapter around a CaveatRunner, for `caveat run` over
 * standard input or `--http` (spec/caveat-runner-0.1.md).
 */
export function createRunServer({ runner, program = null, storePath = null, runtime = {} }) {
  if (!runner || typeof runner.send !== 'function') throw new TypeError('runner is required');
  const ready = {
    schema: RUN_SCHEMA,
    ready: true,
    program,
    agent: runner.agent,
    tasks: runner.tasks.map(({ agent, answers, start, stop }) => ({ agent, answers, start, stop })),
    store: { path: storePath },
    runtime,
  };

  async function run({ op, ...req }) {
    if (op === 'dispatch') {
      if (typeof req.event !== 'string' || !req.event) throw new RunRequestError('dispatch needs an "event" name');
      if (req.payload !== undefined && !isObject(req.payload)) throw new RunRequestError('"payload" must be an object');
      if (req.snapshot !== undefined && typeof req.snapshot !== 'boolean') throw new RunRequestError('"snapshot" must be true or false');
      if (req.view !== undefined && typeof req.view !== 'boolean') throw new RunRequestError('"view" must be true or false');
      if (req.agent !== undefined && (typeof req.agent !== 'string' || !req.agent)) throw new RunRequestError('"agent" must be a non-empty string');
      const sent = await runner.send(req.event, req.payload ?? {}, req.agent === undefined ? undefined : { agent: req.agent });
      if (!sent.handled) {
        if (sent.error.kind === 'payload') throw new RunRequestError(sent.error.message);
        throw new RunnerError(sent.error.kind, sent.error.message);
      }
      if (!sent.accepted) {
        return {
          outcome: 'rejected',
          origin: sent.rejection.origin,
          code: sent.rejection.code,
          message: sent.rejection.message,
          sequence: sent.sequence,
        };
      }
      return {
        outcome: 'accepted',
        durable: sent.durable,
        archived: sent.archived,
        ...(sent.storeError !== undefined ? { storeError: sent.storeError } : {}),
        sequence: sent.sequence,
        ...(req.snapshot ? { snapshot: runner.snapshot() } : {}),
        ...(req.view ? { view: sent.view } : {}),
      };
    }
    if (op === 'view') return { view: runner.view() };
    if (op === 'snapshot') return { snapshot: runner.snapshot() };
    if (op === 'explain') return { report: await runner.explain() };
    if (op === 'dependents') {
      if (typeof req.of !== 'string' || !req.of) throw new RunRequestError('dependents needs "of", a name');
      const archive = await runner.archive();
      try {
        return { report: runner.dependents(req.of, { archive }) };
      } catch (error) {
        if (error instanceof StarterError && error.kind === 'unknown') throw new RunRequestError(error.message);
        throw error;
      }
    }
    // Every held revision resting on withdrawn evidence
    // (spec/caveat-untrusted-sources-0.1.md, section 3). Reads the snapshot only.
    if (op === 'undoList') return { report: undoList(runner.snapshot()) };
    if (op === 'needsAttention') return { requests: runner.needsAttention() };
    if (op === 'idle') {
      await runner.idle();
      return { sequence: runner.sequence };
    }
    await runner.close();
    return {};
  }

  async function handle(line) {
    let id = null;
    try {
      const request = parseRunRequest(line);
      id = request.id;
      const result = await run(request);
      const changed = request.op === 'dispatch' && result.outcome === 'accepted';
      return { response: { id, ok: true, ...result }, exit: request.op === 'close' ? 0 : null, changed };
    } catch (error) {
      if (error instanceof RunRequestError) {
        return { response: { id: error.id ?? id, ok: false, error: { kind: 'request', message: error.message } }, exit: null, changed: false };
      }
      const kind = error instanceof RunnerError || error instanceof CaveatError || error instanceof StarterError
        ? error.kind
        : 'fatal';
      return { response: { id, ok: false, error: { kind, message: String(error?.message ?? error) } }, exit: 1, changed: false };
    }
  }

  return { ready, handle, close: () => runner.close() };
}
