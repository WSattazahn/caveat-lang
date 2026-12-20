// Types for run.mjs: the JavaScript task runner (`caveat-lang/run`) and the
// line-protocol server for `caveat run` (spec/caveat-runner-0.1.md).
import type { BoxGrant } from './box.mjs';
import type { ProtectedPaths, TaskBox } from './box-node.mjs';
import type { DependentsReport, ExplainOptions, ExplainReport, UndoReport } from './explain.mjs';
import type {
  ArchiveEntry,
  CaveatRuntime,
  DecisionHistoryEntry,
  DeepReadonly,
  JsonObject,
  Origin,
  RejectionCode,
  RestoreOptions,
  RuntimeIdentity,
  Snapshot,
  View,
} from './session.mjs';
import type {
  Assessment,
  Persisted,
  ResyncResult,
  SendOptions,
  SendResult,
  StarterStore,
} from './starter.mjs';

export declare const RUNNER_STATE_SCHEMA: 'caveat-runner-state/0.1';
export declare const RUN_SCHEMA: 'caveat-run/0.1';
export declare const TRY_INPUTS_SCHEMA: 'caveat-try-inputs/0.1';

export type RunnerErrorKind = 'config' | 'store' | 'source' | 'agent' | 'fatal' | 'closed' | 'aborted' | 'unknown';

export declare class RunnerError extends Error {
  constructor(kind: RunnerErrorKind, message: string);
  readonly kind: RunnerErrorKind;
}

/** One ground of a request revision, with its reading value and note when it came from a reading stream. */
export interface TaskGround {
  readonly name: string;
  readonly value: number | null;
  readonly note: string | null;
}

/** Read-only request object passed to `perform` and `lookup`. Holds no session, host, store or save. */
export interface TaskRequest {
  readonly id: string;
  readonly series: string;
  readonly revision: number;
  readonly key: string;
  readonly value: number | null;
  readonly grounds: readonly TaskGround[];
  readonly signal: AbortSignal;
  readonly waiting: () => boolean;
  readonly view: DeepReadonly<View>;
}

/** Request-bound reporter passed to `perform` and `lookup`. Sets `revision` itself and refuses events outside the task agent's `sends`. */
export type ReportFn = (event: string, payload?: object) => Promise<SendResult<View>>;

/** One Step 2 JavaScript host task bound to a decision series and a dedicated declared agent. */
export interface HostTaskDefinition {
  agent: string;
  answers: string;
  start: string;
  stop: string;
  attempts?: number;
  timeout?: number;
  perform: (request: TaskRequest, report: ReportFn) => Promise<unknown> | unknown;
  lookup?: (request: TaskRequest, report: ReportFn) => Promise<unknown> | unknown;
  component?: never;
  grant?: never;
}

/** One Step 3 capability-boxed WebAssembly Component task bound to a decision series and a dedicated declared agent. */
export interface BoxedTaskDefinition {
  agent: string;
  answers: string;
  start: string;
  stop: string;
  attempts?: number;
  timeout?: number;
  component: string | Uint8Array | ArrayBuffer;
  grant?: BoxGrant;
  perform?: never;
  lookup?: never;
}

/** One task bound to a decision series and a dedicated declared agent. */
export type TaskDefinition = HostTaskDefinition | BoxedTaskDefinition;

export interface TaskSummary {
  readonly agent: string;
  readonly answers: string;
  readonly start: string;
  readonly stop: string;
  readonly attempts: number;
  readonly timeout: number;
}

export interface RejectionSummary {
  readonly origin: Origin;
  readonly code: RejectionCode;
  readonly message: string;
}

export interface RefusedReportRecord {
  readonly event: string;
  readonly payload: JsonObject;
  readonly rejection: RejectionSummary;
}

/** Why a try or lookup ended without an answer: it threw, ran past its timeout, or returned. */
export type FailureReason = 'error' | 'timed_out' | 'no_answer';

/** One try or lookup that ended without an answer, as `runner.json` records it. */
export type TryFailure =
  | { readonly step: 'perform'; readonly attempt: number; readonly reason: FailureReason }
  | { readonly step: 'lookup'; readonly reason: FailureReason };

/** What `onError` receives: a failed try or lookup, or a `generateKey` that threw (`step: 'key'`). */
export type RunnerFailureReport =
  | (TryFailure & {
    readonly id: string;
    readonly series: string;
    readonly revision: number;
    /** What the try threw; undefined when it timed out or returned. */
    readonly error?: unknown;
  })
  | {
    readonly step: 'key' | 'try_inputs';
    readonly id: string;
    readonly series: string;
    readonly revision: number;
    readonly error: unknown;
  };

export interface AttentionRequest {
  readonly id: string;
  readonly series: string;
  readonly revision: number;
  readonly reason: 'stopped' | 'start_refused' | 'stop_refused';
  readonly key: string | null;
  readonly waiting: boolean;
  readonly refusedStart?: RejectionSummary;
  readonly refusedStop?: RejectionSummary;
  readonly refusedReports: readonly RefusedReportRecord[];
  readonly failures: readonly TryFailure[];
}

export interface KeyGeneratorContext {
  series: string;
  revision: number;
  id: string;
}

export interface OpenRunnerOptions {
  runtime: CaveatRuntime;
  source: string;
  store: StarterStore;
  agent: string;
  tasks: readonly TaskDefinition[];
  generateKey?: (context: KeyGeneratorContext) => string;
  moduleBindings?: RestoreOptions['moduleBindings'];
  flushRetryDelay?: number;
  box?: TaskBox;
  protectedPaths?: ProtectedPaths;
  /** Keep each boxed try's inputs (request, abilities, `waiting` and `report`) in `try-inputs.jsonl` beside the store. Off by default. */
  recordTryInputs?: boolean;
  /** Also write bounded, best-effort-redacted exception text (`error_detail`) on `outcome: 'error'` lines in `try-inputs.jsonl` (requires `recordTryInputs: true`). Off by default: without it, only `error_code` and a fixed safe `error` message are recorded. Redaction is best-effort and cannot catch unlabeled secrets, custom formats or ungranted host paths. */
  recordTryErrorMessages?: boolean;
  /** Called for each failed try or lookup and each `generateKey` that throws; its result is ignored. */
  onError?: (report: RunnerFailureReport) => unknown;
}

export interface CaveatRunner {
  readonly state: 'open' | 'closed' | 'fatal';
  readonly agent: string;
  readonly tasks: readonly TaskSummary[];
  readonly sourceSha256: string;
  readonly sequence: number;
  readonly durable: boolean;
  send(event: string, payload?: object, options?: SendOptions): Promise<SendResult<View>>;
  flush(): Promise<Persisted>;
  view(): View;
  snapshot(): Snapshot;
  resync(clientSequence: number | null): ResyncResult<View>;
  assessment(decision: string): Assessment;
  permits(decision: string): boolean;
  waitingRequest(series: string): string | null;
  history(decision: string): DecisionHistoryEntry[];
  dependents(name: string, options?: ExplainOptions): DependentsReport;
  archive(): Promise<ArchiveEntry[]>;
  explain(): Promise<ExplainReport>;
  needsAttention(): readonly AttentionRequest[];
  idle(): Promise<void>;
  close(): Promise<void>;
}

export declare function openRunner(options: OpenRunnerOptions): Promise<CaveatRunner>;

export interface CreateRunServerOptions {
  runner: CaveatRunner;
  program?: string | null;
  storePath?: string | null;
  runtime?: Readonly<RuntimeIdentity>;
}

export interface RunReady {
  schema: 'caveat-run/0.1';
  ready: true;
  program: string | null;
  agent: string;
  tasks: Array<{ agent: string; answers: string; start: string; stop: string }>;
  store: { path: string | null };
  runtime: Readonly<RuntimeIdentity>;
}

export interface RunServerResponse {
  id: string | number | null;
  ok: boolean;
  outcome?: 'accepted' | 'rejected';
  origin?: Origin;
  code?: RejectionCode;
  message?: string;
  durable?: boolean;
  archived?: boolean;
  storeError?: string;
  sequence?: number;
  snapshot?: Snapshot;
  view?: View;
  /** From `explain`, `dependents` or, from 1.10.0, `undoList`. */
  report?: ExplainReport | DependentsReport | UndoReport;
  requests?: readonly AttentionRequest[];
  error?: { kind: string; message: string };
}

export interface RunServerResult {
  response: RunServerResponse;
  exit: number | null;
  changed: boolean;
}

export interface RunServer {
  ready: RunReady;
  handle(line: string): Promise<RunServerResult>;
  close(): Promise<void>;
}

export declare function createRunServer(options: CreateRunServerOptions): RunServer;
