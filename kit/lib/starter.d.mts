// Types for starter.mjs: one program's session behind a host that
// checkpoints every accepted event and keeps the archive (and optionally an
// append-only event log) beside it.
import type { DependentsReport, ExplainOptions } from './explain.mjs';
import type { ArchiveEntry, CaveatErrorKind, CaveatRuntime, DecisionHistoryEntry, Origin, RejectionCode, RestoreOptions, RuntimeIdentity, Snapshot, View } from './session.mjs';
import type { PayloadArgument, ProgramTypes, TypedView } from './types.mjs';

export declare const CHECKPOINT_SCHEMA: 'caveat-starter-checkpoint/0.1';
export declare const LOG_CHECKPOINT_SCHEMA: 'caveat-starter-log-checkpoint/0.1';

/** SHA-256 of the exact source text. It identifies the text; it authenticates nothing. */
export declare function sourceDigest(source: string): string;

/**
 * `store`: the store failed or holds something the host cannot use.
 * `source`: the checkpoint was made under other source text.
 * `unknown`: not a decision, evidence, stream or caveat of the program.
 * `fatal`: the session is unusable.
 * `closed`: the host was closed.
 */
export type StarterErrorKind = 'store' | 'source' | 'unknown' | 'fatal' | 'closed';

export declare class StarterError extends Error {
  constructor(kind: StarterErrorKind, message: string);
  readonly kind: StarterErrorKind;
}

/** Archive items drained after one accepted event, numbered from 0. */
export interface ArchiveChunk {
  number: number;
  sequence: number;
  /** SHA-256 of the entries' JSON text: a consistency check, not authentication. */
  sha256: string;
  entries: ArchiveEntry[];
}

/** What the store keeps after every accepted event without an event log. */
export interface Checkpoint {
  schema: 'caveat-starter-checkpoint/0.1';
  /** SHA-256 of the source text the session runs from. */
  source_sha256: string;
  runtime: Readonly<RuntimeIdentity>;
  sequence: number;
  save: string;
  next_chunk: number;
  /** Chunks not yet appended to the archive when the checkpoint was written. */
  pending: ArchiveChunk[];
}

/** What the store keeps after every accepted event when opened with `log: true`. */
export interface LogCheckpoint {
  schema: 'caveat-starter-log-checkpoint/0.1';
  /** SHA-256 of the source text the session runs from. */
  source_sha256: string;
  runtime: Readonly<RuntimeIdentity>;
  sequence: number;
  /** SHA-256 of the LF-terminated lines 1..sequence of the event log (empty string at sequence 0). */
  log_sha256: string;
  save: string;
  next_chunk: number;
  /** Chunks not yet appended to the archive when the checkpoint was written. */
  pending: ArchiveChunk[];
}

/** Releases a store's single-writer lock. */
export type StoreUnlock = () => Promise<void> | void;

/** What a host persists through. Each write resolves only once it is as durable as the store can make it. */
export interface StarterStore {
  /** False for a store that keeps nothing past the process. */
  readonly durable?: boolean;
  readCheckpoint(): Promise<string | null>;
  /** Replaces the checkpoint as a whole or not at all. */
  writeCheckpoint(text: string): Promise<void>;
  readChunks(): Promise<ArchiveChunk[]>;
  /** Appends in order. The same chunk may be appended again after a failure. */
  appendChunks(chunks: ArchiveChunk[]): Promise<void>;
  /** Complete event log lines in sequence order, without trailing newlines. Required when `log: true`. */
  readLog?(): Promise<string[]>;
  /** Appends one JSON event line (without trailing newline) and syncs it. Required when `log: true`. */
  appendLog?(line: string): Promise<void>;
  /** Complete boxed try-input lines in append order, without trailing newlines. */
  readTryInputs?(): Promise<string[]>;
  /** Appends one JSON try-input line (without trailing newline) and syncs it. Required when `recordTryInputs: true`. */
  appendTryInput?(line: string): Promise<void>;
  /** Acquires the store's single-writer lock, refusing another holder. Required when `log: true`. */
  acquireLock?(): Promise<StoreUnlock>;
  /** Reads the runner's operational state file (`runner.json`), or null if absent. Required by `openRunner`. */
  readRunnerState?(): Promise<string | null>;
  /** Atomically replaces the runner's operational state file (`runner.json`). Required by `openRunner`. */
  writeRunnerState?(text: string): Promise<void>;
  close?(): Promise<void>;
}

/** Persistence of a change: `durable` once persisted (checkpoint without log, event line with log), `archived` once no chunk waits. */
export interface Persisted {
  durable: boolean;
  archived: boolean;
  /** The store's error, when a write failed. Nothing pending was discarded. */
  storeError?: string;
}

/** The request was not handled: the payload cannot be sent, or the session failed. Nothing changed. */
export interface SendUnhandled {
  handled: false;
  accepted: false;
  durable: boolean;
  error: { kind: CaveatErrorKind; message: string };
}

/** The event was refused. The session is unchanged. */
export interface SendRejected {
  handled: true;
  accepted: false;
  durable: boolean;
  rejection: { origin: Origin; code: RejectionCode; message: string };
  sequence: number;
}

/** The event was accepted. Act on it only when `durable`, and only as the current assessment permits. */
export interface SendAccepted<V = View> extends Persisted {
  handled: true;
  accepted: true;
  view: V;
  sequence: number;
}

export type SendResult<V = View> = SendUnhandled | SendRejected | SendAccepted<V>;

/** Optional sender for `send` (spec/caveat-agents-0.1.md). */
export interface SendOptions {
  /** The declared agent sending this event. */
  agent?: string;
}

/** Options for `scope`: the declared agent every event of the scope is sent as. */
export interface ScopeHostOptions {
  agent?: string;
}

export type ResyncResult<V = View> = { resync: false; sequence: number } | { resync: true; sequence: number; view: V };

/** The decision's last journal change in the current view, with the source it was made under. */
export interface Assessment {
  decision: string;
  status: 'none' | 'in_force' | 'reopened';
  /** The session's sequence when the assessment was read. */
  sequence: number;
  revision?: string | null;
  change?: {
    change: 'committed' | 'reopened' | 'held' | 'deferred' | 'released' | 'resolved';
    sequence: number;
    event: string;
    because: string[];
    caveats: string[];
    value?: number;
    permitted_by?: string;
    /** For `resolved`, the outcome's value (spec/caveat-outcomes-0.1.md). */
    outcome?: number;
    materialized?: string[];
  };
  /** The source digest the revision was committed under: the session's own, since a save restores only under its source. */
  source_sha256?: string;
}

/** A handle on a host restricted to a fixed list of events (and optionally one agent). */
export interface ScopedHost<V = View> {
  readonly events: readonly string[];
  readonly agent: string | null;
  readonly state: 'open' | 'closed' | 'fatal';
  readonly sourceSha256: string;
  readonly sequence: number;
  readonly durable: boolean;
  send(event: string, payload?: object, options?: SendOptions): Promise<SendResult<V>>;
  view(): V;
  snapshot(): Snapshot;
  resync(clientSequence: number | null): ResyncResult<V>;
  assessment(decision: string): Assessment;
  permits(decision: string): boolean;
  /** The current revision when committed, not reopened and not resolved; otherwise null. */
  waitingRequest(series: string): string | null;
  history(decision: string): DecisionHistoryEntry[];
  /** Everything in the current snapshot resting on `name` (evidence, reading stream or caveat). */
  dependents(name: string, options?: ExplainOptions): DependentsReport;
  archive(): Promise<ArchiveEntry[]>;
}

/** A typed scoped host whose `send` accepts only the subset `Allowed` of `T['events']`. */
export interface TypedScopedHost<T extends ProgramTypes, Allowed extends keyof T['events'] & string = keyof T['events'] & string>
  extends Omit<ScopedHost<TypedView<T>>, 'send' | 'events'> {
  readonly events: readonly Allowed[];
  send: {
    <K extends Allowed>(event: K, payload: T['events'][K], options: SendOptions): Promise<SendResult<TypedView<T>>>;
    <K extends Allowed>(event: K, ...payload: PayloadArgument<T, K>): Promise<SendResult<TypedView<T>>>;
  };
}

export interface CaveatHost<V = View> {
  readonly state: 'open' | 'closed' | 'fatal';
  readonly sourceSha256: string;
  /**
   * The session's `defaults`: what to ask `runtime.open` for, to open a
   * session that reads the program as the host's does, such as one the
   * host's event log is sent to again (spec/caveat-defaults-0.1.md). A new
   * store's session has the runtime's own defaults, and a session opened
   * from a checkpoint keeps those its save names.
   */
  readonly defaults: 1 | 2;
  readonly sequence: number;
  readonly durable: boolean;
  readonly pendingChunks: number;
  send(event: string, payload?: object, options?: SendOptions): Promise<SendResult<V>>;
  scope(sends: readonly string[], options?: ScopeHostOptions): ScopedHost<V>;
  flush(): Promise<Persisted>;
  view(): V;
  snapshot(): Snapshot;
  resync(clientSequence: number | null): ResyncResult<V>;
  assessment(decision: string): Assessment;
  permits(decision: string): boolean;
  /** The current revision when committed, not reopened and not resolved; otherwise null. */
  waitingRequest(series: string): string | null;
  /** Every revision of one decision in the current view, oldest first. */
  history(decision: string): DecisionHistoryEntry[];
  /** Everything in the current snapshot resting on `name` (evidence, reading stream or caveat). */
  dependents(name: string, options?: ExplainOptions): DependentsReport;
  archive(): Promise<ArchiveEntry[]>;
  close(): Promise<void>;
}

/** A host whose events, payloads and bindings are the program's, from `caveat types`. */
export interface TypedHost<T extends ProgramTypes> extends Omit<CaveatHost<TypedView<T>>, 'send' | 'scope'> {
  send: {
    <K extends keyof T['events'] & string>(event: K, payload: T['events'][K], options: SendOptions): Promise<SendResult<TypedView<T>>>;
    <K extends keyof T['events'] & string>(event: K, ...payload: PayloadArgument<T, K>): Promise<SendResult<TypedView<T>>>;
  };
  scope: <K extends keyof T['events'] & string>(sends: readonly K[], options?: ScopeHostOptions) => TypedScopedHost<T, K>;
}

export interface OpenHostOptions {
  runtime: CaveatRuntime;
  source: string;
  store: StarterStore;
  /**
   * How to read a checkpoint whose save names no module binding reading,
   * where releases could have written it under either: `runtime.restore`'s
   * option. Where the save does not name it yet, the host writes its
   * checkpoint again before it opens, naming that reading, so later opens
   * need no choice; if that write fails, openHost throws StarterError
   * `store` and the store keeps the checkpoint it had. An empty store holds
   * no save to read that way, so openHost refuses the option there.
   */
  moduleBindings?: RestoreOptions['moduleBindings'];
  /**
   * Keep an append-only event log (`events.jsonl`) beside the checkpoint,
   * hold the store's single-writer lock while open, verify the log against
   * the checkpoint's `log_sha256` on open, and replay any lines past the
   * checkpoint. Defaults to false.
   */
  log?: boolean;
}

export declare function openHost<T extends ProgramTypes = ProgramTypes>(options: OpenHostOptions): Promise<TypedHost<T>>;

/** Keeps everything in memory. Not durable. */
export declare function memoryStore(): StarterStore;

/** A browser store in IndexedDB; how durable a completed transaction is depends on the browser. */
export declare function indexedDbStore(name: string, options?: { indexedDB?: unknown }): Promise<StarterStore>;
