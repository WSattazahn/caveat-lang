// Compiled by runtime.yml: declarations from `caveat types` (gauge.d.ts, made
// from gauge.cav; kit/test/types-command.test.mjs keeps it current).
// Local: npm exec --yes --package=typescript@5.9.3 -- tsc
// --noEmit --strict --module nodenext --target es2022
// --lib ES2022,ESNext.Disposable,DOM kit/type-tests/program-types.mts
import { typed } from '../lib/types.mjs';
import type { PayloadArgument, ProgramTypes, TypedSession } from '../lib/types.mjs';
import { decisionHistory } from '../lib/session.mjs';
import { scopeSession } from '../lib/handoff.mjs';
import type { ArchiveEntry, CaveatRuntime, DecisionHistoryEntry, DispatchOptions } from '../lib/session.mjs';
import { dependents, explain } from '../lib/explain.mjs';
import type { Program, ProgramEvent, Session, View } from './gauge.js';
import type { Program as SenderProgram, Session as SenderSession } from './senders.js';

export function use(runtime: CaveatRuntime, source: string): void {
  const session: Session = typed<Program>(runtime.open(source));
  const inferred: Session = typed(runtime.open(source));

  session.dispatch('read', { celsius: 17 });
  session.dispatch('pick', { bed: 'north', size: 'large', who: 'ana' });
  session.dispatch('decide');
  inferred.dispatchView('decide', {});

  // View 0.2 on an untyped session (spec/caveat-view-0.2.md).
  const plain = runtime.open(source);
  const next = plain.view({ schema: '0.2' });
  const reopened: boolean | undefined = next.commitments[0]?.reopened;
  // @ts-expect-error View 0.2 has no `open`
  next.commitments[0]?.open;
  const delta = plain.dispatchViewDelta('decide');
  if (delta.outcome === 'accepted') {
    const since: number = delta.delta.since;
    const dropped: number[] = delta.delta.relations.removed;
    void [since, dropped];
  }
  void reopened;

  // A decision's revisions read the same from View 0.1, View 0.2 and a snapshot.
  const revisions: DecisionHistoryEntry[] = decisionHistory(plain.view(), 'cover');
  decisionHistory(next, 'cover');
  decisionHistory(plain.snapshot(), 'cover');
  const firstStatus: 'in_force' | 'reopened' | 'superseded' | undefined = revisions[0]?.status;
  const reopenedBy: string[] | undefined = revisions[0]?.reopened?.because;
  void [firstStatus, reopenedBy];

  // @ts-expect-error not an event of the program
  session.dispatch('raed', { celsius: 17 });
  // @ts-expect-error not a field of read's payload
  session.dispatch('read', { celcius: 17 });
  // @ts-expect-error read needs its payload
  session.dispatch('read');
  // @ts-expect-error not an entity of kind bed
  session.dispatch('pick', { bed: 'west', size: 'large', who: 'ana' });
  // @ts-expect-error decide takes no fields
  session.dispatch('decide', { now: true });

  const view: View = session.view();
  const value: number = view.bindings.gauge.value;
  const covered: boolean = view.bindings.gauge.covered;
  const label: string | undefined = view.bindings.gauge.label;
  // @ts-expect-error label is shown only while its condition holds
  const always: string = view.bindings.gauge.label;
  // @ts-expect-error not a bound property
  view.bindings.gauge.valeu;
  const cited = view.binding_explanations.gauge?.value?.evidence;
  const pending: number = session.undrained;
  const archive: ArchiveEntry[] = session.drainArchive();
  const explained = explain(session.snapshot(), [], { archive });
  const records: string[] | undefined = explained.displayed[0]?.cites.departed?.[0]?.records;
  if (explained.archive) {
    explained.archive.authenticated satisfies false;
    explained.archive.scope satisfies 'provided records and their referenced closure';
    for (const record of explained.archive.records) {
      record.status satisfies 'complete' | 'unavailable';
      record.dependencies satisfies string[];
      record.entry?.withdrawal?.because satisfies string | undefined;
    }
  }
  dependents(session.snapshot(), 'reads', { archive });
  for (const entry of archive) {
    if (entry.kind === 'provenance') {
      entry.id satisfies string;
      if (entry.operation === 'union') entry.parents satisfies string[];
      else entry.source_id satisfies string;
    } else entry.record satisfies string;
  }
  void [pending, records];

  const outcome = session.dispatchView('read', { celsius: 3 });
  if (outcome.outcome === 'accepted') {
    const shown: number = outcome.view.bindings.gauge.value;
    void shown;
  }

  const queued: ProgramEvent[] = [{ event: 'read', payload: { celsius: 1 } }, { event: 'decide', payload: {} }];
  // @ts-expect-error a payload of another event
  const wrong: ProgramEvent = { event: 'read', payload: { bed: 'north', size: 'small', who: 'x' } };
  void [value, covered, label, always, cited, queued, wrong];
}

// The starter host takes the same declarations.
import type { DependentsReport } from '../lib/explain.mjs';
import { memoryStore, openHost } from '../lib/starter.mjs';
import type { SendResult } from '../lib/starter.mjs';
import { fileStore } from '../lib/starter-node.mjs';

// 1.4-style callers that wrap each changed method through Parameters<...> and
// ReturnType<...> must still compile after options overloads are added before
// the 1.4 signatures.
export function wrap14(
  session: Session,
  dispatchArgs: Parameters<Session['dispatch']>,
  dispatchViewArgs: Parameters<Session['dispatchView']>,
): [ReturnType<Session['dispatch']>, ReturnType<Session['dispatchView']>] {
  return [session.dispatch(...dispatchArgs), session.dispatchView(...dispatchViewArgs)];
}

export async function host(runtime: CaveatRuntime, source: string, directory: string): Promise<void> {
  const typedHost = await openHost<Program>({ runtime, source, store: memoryStore() });
  const result: SendResult<View> = await typedHost.send('read', { celsius: 17 });
  if (result.accepted && result.durable) {
    const shown: number = result.view.bindings.gauge.value;
    void shown;
  } else if (result.handled && !result.accepted) {
    const code: string = result.rejection.code;
    void code;
  }
  await typedHost.send('decide');
  await typedHost.send('read', { celsius: 17 }, { agent: 'sensor' });
  await typedHost.send('decide', {}, { agent: 'main' });
  // 1.4-style wrapper reading Parameters<...> and ReturnType<...> of TypedHost.send.
  const wrapSend = (...args: Parameters<typeof typedHost.send>): ReturnType<typeof typedHost.send> => typedHost.send(...args);
  void wrapSend;
  // An agentless program accepts anonymous sends and view options.
  const typedSession: Session = typed<Program>(runtime.open(source));
  typedSession.dispatch('read', { celsius: 17 }, {});
  typedSession.dispatchView('read', { celsius: 17 }, {});
  typedSession.dispatchView('read', { celsius: 17 }, { fields: ['bindings'] });
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: true });
  // The view a host may write to, by name (from 1.10.0 in these declarations;
  // docs/UPGRADING_TO_2.0.md): what a call without `reuse` returns in 1.x.
  const separate = typedSession.dispatchView('read', { celsius: 17 }, { reuse: false });
  if (separate.outcome === 'accepted') {
    separate.view.sequence = 0;
    separate.view.bindings.gauge satisfies object | undefined;
  }
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: false, fields: ['bindings'] });
  // From 2.0 a call that names neither reuse nor fields gets the reused view.
  const unnamed = typedSession.dispatchView('read', { celsius: 17 });
  if (unnamed.outcome === 'accepted') {
    unnamed.view.sequence satisfies number;
    unnamed.view.bindings.gauge satisfies object | undefined;
    // @ts-expect-error the view a call without reuse gets is read-only
    unnamed.view.sequence = 0;
  }
  // Chosen by a value, the view is read as the read-only one.
  const either = typedSession.dispatchView('read', { celsius: 17 }, { reuse: source.length > 0 });
  if (either.outcome === 'accepted') {
    either.view.sequence satisfies number;
    // @ts-expect-error it may be the reused view
    either.view.sequence = 0;
  }
  // @ts-expect-error reuse is true or false
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: 'no' });
  // @ts-expect-error the reused view takes no selection
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: true, fields: ['bindings'] });
  // @ts-expect-error Gauge declares no agents
  typedSession.dispatch('read', { celsius: 17 }, { agent: 'sensor' });
  // @ts-expect-error the same rule applies with selected fields
  typedSession.dispatchView('read', { celsius: 17 }, { fields: ['bindings'], agent: 'sensor' });
  // @ts-expect-error the same rule applies with reused views
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: true, agent: 'sensor' });
  // @ts-expect-error and with the view a host may write to
  typedSession.dispatchView('read', { celsius: 17 }, { reuse: false, agent: 'sensor' });
  // Scoped typed host, waitingRequest, dependents and opt-in log.
  const scoped = typedHost.scope(['read'], { agent: 'sensor' });
  await scoped.send('read', { celsius: 17 });
  // @ts-expect-error decide is outside the scope's events
  await scoped.send('decide');
  const waiting: string | null = typedHost.waitingRequest('cover');
  const dep: DependentsReport = typedHost.dependents('reads');
  void [waiting, dep];
  // @ts-expect-error not an event of the program
  await typedHost.send('raed', { celsius: 17 });
  // @ts-expect-error read needs its payload
  await typedHost.send('read');
  const status: 'none' | 'in_force' | 'reopened' = typedHost.assessment('cover').status;
  const history: DecisionHistoryEntry[] = typedHost.history('cover');
  void [status, history];
  const onDisk = await openHost({ runtime, source, store: await fileStore(directory), log: true });
  const entries: ArchiveEntry[] = await onDisk.archive();
  void entries;
}

// The task runner (from 1.7.0) and capability-boxed WebAssembly runner export strict types too.
import { createRunServer, openRunner, RunnerError } from '../lib/run.mjs';
import type { AttentionRequest, CaveatRunner, TaskRequest } from '../lib/run.mjs';
import { createJcoBox, validateTaskComponent } from '../lib/box-node.mjs';
import type { JcoModule, TaskBox } from '../lib/box-node.mjs';

export async function runTasks(runtime: CaveatRuntime, source: string, directory: string): Promise<void> {
  const runner: CaveatRunner = await openRunner({
    runtime,
    source,
    store: await fileStore(directory),
    agent: 'runner',
    tasks: [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 3,
      timeout: 30_000,
      async perform(request: TaskRequest, report) {
        const key: string = request.key;
        const waiting: boolean = request.waiting();
        const aborted: boolean = request.signal.aborted;
        const reported = await report('refunded', { receipt: key });
        void [waiting, aborted, reported];
      },
      async lookup(request, report) {
        await report('refunded', { receipt: request.key });
      },
    }],
  });
  await runner.send('request_refund', { order: 'A-1', amount: 15 }, { agent: 'support' });
  await runner.idle();
  const attention: readonly AttentionRequest[] = runner.needsAttention();
  const explained = await runner.explain();
  const server = createRunServer({ runner });
  const err = new RunnerError('config', 'bad');
  void [attention, explained, server, err];
  await runner.close();
}

export async function runBoxedTasks(
  runtime: CaveatRuntime,
  source: string,
  directory: string,
  jco: JcoModule,
  wasmBytes: Uint8Array,
): Promise<void> {
  const inspection = validateTaskComponent(wasmBytes);
  const box: TaskBox = createJcoBox({ jco, maxComponentBytes: 1024 * 1024 });
  const runner: CaveatRunner = await openRunner({
    runtime,
    source,
    store: await fileStore(directory),
    agent: 'runner',
    box,
    protectedPaths: { program: 'refund.cav' },
    tasks: [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 2,
      timeout: 5_000,
      component: wasmBytes,
      grant: {
        http: ['https://api.payments.example'],
        dirs: [{ path: '/tmp/data', guest: '/data', mode: 'ro' }],
        clock: false,
        random: false,
        memoryMb: 64,
        maxHttpBytes: 1024 * 1024,
      },
    }],
  });
  void inspection;
  await runner.close();
}

// Reuse the actual generated Session, including each dispatchView overload.
export function namedSenders(session: SenderSession, event: 'request' | 'approve'): void {
  session.dispatch('refunded', { receipt: 'R-1' }, { agent: 'payments' });
  session.dispatch('refunded', { receipt: 'R-1' }, { agent: 'ops' });
  session.dispatch('release', {}, { agent: 'manager' });
  session.dispatch('note');
  session.dispatch('note', {}, { agent: 'reviewer' });
  session.dispatchView('note', {}, { fields: ['bindings'] });
  session.dispatchView('refunded', { receipt: 'R-1' }, { agent: 'payments' });
  const selected = session.dispatchView('approve', { order: 'O-1' }, { agent: 'manager', fields: ['bindings'] });
  if (selected.outcome === 'accepted') selected.view.bindings satisfies object | undefined;
  const reused = session.dispatchView('request', { order: 'O-1' }, { agent: 'support', reuse: true });
  if (reused.outcome === 'accepted') {
    // @ts-expect-error reused views are readonly
    reused.view.sequence = 0;
  }
  const separate = session.dispatchView('request', { order: 'O-1' }, { agent: 'support', reuse: false });
  if (separate.outcome === 'accepted') separate.view.sequence = 0;
  const unnamed = session.dispatchView('request', { order: 'O-1' }, { agent: 'support' });
  // @ts-expect-error the view a call without reuse gets is read-only
  if (unnamed.outcome === 'accepted') unnamed.view.sequence = 0;

  // @ts-expect-error manager may approve but may not report a refund
  session.dispatch('refunded', { receipt: 'R-1' }, { agent: 'manager' });
  // @ts-expect-error a named sender is required for approve
  session.dispatch('approve', { order: 'O-1' });
  // @ts-expect-error a payload-free event still needs its designated sender
  session.dispatch('release');
  // @ts-expect-error an empty option object does not identify a sender
  session.dispatch('approve', { order: 'O-1' }, {});
  // @ts-expect-error an unclaimed event still rejects undeclared agents
  session.dispatch('note', {}, { agent: 'anonymous' });
  // @ts-expect-error a legitimate sender does not relax the event payload
  session.dispatch('refunded', {}, { agent: 'ops' });
  // @ts-expect-error excess option fields are still rejected
  session.dispatch('approve', { order: 'O-1' }, { agent: 'manager', extra: true });
  // These two events have identical payloads. A sender valid for only one
  // cannot be used before the event is narrowed.
  // @ts-expect-error manager cannot send request
  session.dispatch(event, { order: 'O-1' }, { agent: 'manager' });
  if (event === 'approve') session.dispatch(event, { order: 'O-1' }, { agent: 'manager' });
  else session.dispatch(event, { order: 'O-1' }, { agent: 'support' });
  // @ts-expect-error view dispatch has the same restricted sender requirement
  session.dispatchView('approve', { order: 'O-1' });
  // @ts-expect-error plain options must reject the wrong sender
  session.dispatchView('refunded', { receipt: 'R-1' }, { agent: 'manager' });
  // @ts-expect-error selected view fields cannot bypass the sender restriction
  session.dispatchView('refunded', { receipt: 'R-1' }, { agent: 'manager', fields: ['bindings'] });
  // @ts-expect-error reuse cannot bypass the sender restriction
  session.dispatchView('refunded', { receipt: 'R-1' }, { agent: 'manager', reuse: true });
  // @ts-expect-error whichever view it asks for
  session.dispatchView('refunded', { receipt: 'R-1' }, { agent: 'manager', reuse: false });
}

// Queued ProgramEvent values and generic event keys continue to work with options.
export function forwardQueuedAndGeneric<K extends keyof Program['events']>(
  session: Session,
  item: ProgramEvent,
  event: K,
  payload: Program['events'][K],
  ...rest: PayloadArgument<Program, K>
): void {
  session.dispatch(item.event, item.payload);
  session.dispatch(item.event, item.payload, {});
  session.dispatchView(item.event, item.payload, { fields: ['bindings'] });
  session.dispatchView(item.event, item.payload, { reuse: true });
  session.dispatchView(item.event, item.payload, { reuse: false });
  // @ts-expect-error agentless ProgramEvent dispatch still rejects named agents
  session.dispatch(item.event, item.payload, { agent: 'sensor' });

  session.dispatch(event, ...rest);
  session.dispatchView(event, ...rest);
  session.dispatch(event, payload, {});
  session.dispatchView(event, payload, { fields: ['bindings'] });
  session.dispatchView(event, payload, { reuse: true });
  session.dispatchView(event, payload, { reuse: false });
  // @ts-expect-error agentless generic dispatch still rejects named agents
  session.dispatch(event, payload, { agent: 'sensor' });
}

export function genericSendersRejected<K extends keyof SenderProgram['events']>(
  session: SenderSession,
  event: K,
  payload: SenderProgram['events'][K],
): void {
  // @ts-expect-error manager is not allowed for every event of SenderProgram
  session.dispatch(event, payload, { agent: 'manager' });
}

// Generic wrapper over any TypedSession<T> forwarding Parameters<...>.
export function wrapGeneric<T extends ProgramTypes>(
  session: TypedSession<T>,
  dispatchArgs: Parameters<TypedSession<T>['dispatch']>,
  dispatchViewArgs: Parameters<TypedSession<T>['dispatchView']>,
): [ReturnType<TypedSession<T>['dispatch']>, ReturnType<TypedSession<T>['dispatchView']>] {
  return [session.dispatch(...dispatchArgs), session.dispatchView(...dispatchViewArgs)];
}

// When every event requires a declared sender, Parameters<Session['dispatch']>
// stays usable with valid [event, payload, options] tuples instead of never.
type AllClaimedProgram = {
  events: {
    approve: { order: string };
    refunded: { revision: number; receipt: string };
  };
  senders: {
    approve: { agent: 'manager' };
    refunded: { agent: 'ops' | 'payments' };
  };
  bindings: {};
};
type AllClaimedSession = TypedSession<AllClaimedProgram>;

export function wrapAllClaimed(
  session: AllClaimedSession,
  dispatchArgs: Parameters<AllClaimedSession['dispatch']>,
  dispatchViewArgs: Parameters<AllClaimedSession['dispatchView']>,
): [ReturnType<AllClaimedSession['dispatch']>, ReturnType<AllClaimedSession['dispatchView']>] {
  wrapAllClaimed(
    session,
    ['refunded', { revision: 1, receipt: 'R-1' }, { agent: 'payments' }],
    ['approve', { order: 'O-1' }, { agent: 'manager' }],
  );
  wrapAllClaimed(
    session,
    // @ts-expect-error wrong sender is still rejected through Parameters<...>
    ['refunded', { revision: 1, receipt: 'R-1' }, { agent: 'manager' }],
    ['approve', { order: 'O-1' }, { agent: 'manager' }],
  );
  return [session.dispatch(...dispatchArgs), session.dispatchView(...dispatchViewArgs)];
}

// Declarations emitted by older generators contained no sender metadata.
// Their existing dispatch options still typecheck, including dynamic agents and generic keys.
type LegacyProgram = { events: { read: { n: number }; decide: Record<string, never> }; bindings: {} };
export function legacyCaller<K extends keyof LegacyProgram['events']>(
  session: TypedSession<LegacyProgram>,
  agent: string,
  event: K,
  payload: LegacyProgram['events'][K],
  options: DispatchOptions,
): void {
  session.dispatch('read', { n: 3 });
  session.dispatch('read', { n: 3 }, { agent });
  session.dispatchView('read', { n: 3 }, { agent, fields: ['bindings'] });
  session.dispatchView('read', { n: 3 }, { agent, reuse: true });
  session.dispatchView('read', { n: 3 }, { agent, reuse: false });
  session.dispatch(event, payload, options);
  session.dispatchView(event, payload, { ...options, reuse: true });
  session.dispatchView(event, payload, { ...options, reuse: false });
}

// An untyped session and a scope of one name the view too: `reuse: false`
// for a new object each time, which the host may write to, and `reuse: true`
// for the read-only one (docs/UPGRADING_TO_2.0.md).
export function namedViews(runtime: CaveatRuntime, source: string): void {
  const session = runtime.open(source);
  {
    const separate = session.dispatchView('decide', {}, { reuse: false });
    if (separate.outcome === 'accepted') separate.view.sequence = 0;
    const sent = session.dispatchView('decide', {}, { agent: 'main', reuse: false });
    if (sent.outcome === 'accepted') sent.view.sequence = 0;
    const selected = session.dispatchView('decide', {}, { reuse: false, fields: ['bindings'] });
    if (selected.outcome === 'accepted') selected.view.bindings satisfies object | undefined;
    const reused = session.dispatchView('decide', {}, { reuse: true });
    if (reused.outcome === 'accepted') {
      // @ts-expect-error reused views are readonly
      reused.view.sequence = 0;
    }
    // From 2.0 a call that names neither reuse nor fields gets the reused view.
    const plain = session.dispatchView('decide', {}, { agent: 'main' });
    if (plain.outcome === 'accepted') {
      plain.view.sequence satisfies number;
      // @ts-expect-error the view a call without reuse gets is read-only
      plain.view.sequence = 0;
    }
    const either = session.dispatchView('decide', {}, { reuse: source.length > 0 });
    // @ts-expect-error chosen by a value, it may be the reused view
    if (either.outcome === 'accepted') either.view.sequence = 0;
    // @ts-expect-error reuse is true or false
    session.dispatchView('decide', {}, { reuse: 1 });
    // @ts-expect-error the reused view takes no selection
    session.dispatchView('decide', {}, { reuse: true, fields: ['bindings'] });
  }
  const scope = scopeSession(session, ['decide']);
  {
    const separate = scope.dispatchView('decide', {}, { reuse: false });
    if (separate.outcome === 'accepted') separate.view.sequence = 0;
    const sent = scope.dispatchView('decide', {}, { agent: 'main', reuse: false });
    if (sent.outcome === 'accepted') sent.view.sequence = 0;
    const selected = scope.dispatchView('decide', {}, { reuse: false, fields: ['bindings'] });
    if (selected.outcome === 'accepted') selected.view.bindings satisfies object | undefined;
    const reused = scope.dispatchView('decide', {}, { reuse: true });
    if (reused.outcome === 'accepted') {
      // @ts-expect-error reused views are readonly
      reused.view.sequence = 0;
    }
    const plain = scope.dispatchView('decide');
    // @ts-expect-error a scope's call without reuse gets its session's reused view
    if (plain.outcome === 'accepted') plain.view.sequence = 0;
    const either = scope.dispatchView('decide', {}, { reuse: source.length > 0 });
    // @ts-expect-error chosen by a value, it may be the reused view
    if (either.outcome === 'accepted') either.view.sequence = 0;
    // @ts-expect-error reuse is true or false
    scope.dispatchView('decide', {}, { reuse: 1 });
    // @ts-expect-error the reused view takes no selection
    scope.dispatchView('decide', {}, { reuse: true, fields: ['bindings'] });
  }
}

// The compiler limits how many tuple combinations it explores. A common
// sender and payload still work when the event can be any of 30 names.
type BatchEvent = `event${0 | 1 | 2}${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;
type BatchProgram = {
  events: Record<BatchEvent, { n: number }>;
  senders: { [E in BatchEvent]: { agent: 'shared' | E } };
  bindings: {};
};

export function forwardBatch<K extends BatchEvent>(session: TypedSession<BatchProgram>, event: BatchEvent, genericEvent: K): void {
  session.dispatch(event, { n: 1 }, { agent: 'shared' });
  // @ts-expect-error event00 is a sender for just one possible event
  session.dispatch(event, { n: 1 }, { agent: 'event00' });
  session.dispatch(genericEvent, { n: 1 }, { agent: 'shared' });
  // @ts-expect-error event00 is a sender for just one possible event
  session.dispatch(genericEvent, { n: 1 }, { agent: 'event00' });
}

export function forwardKnownPair(session: SenderSession, ...args:
  | [event: 'release', payload: {}, options: { agent: 'manager' }]
  | [event: 'request', payload: { order: string }, options: { agent: 'support' }]
): void {
  session.dispatch(...args);
  session.dispatchView(...args);
}
