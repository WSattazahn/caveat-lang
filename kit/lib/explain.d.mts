// Types for explain.mjs: why a session is the way it is, and what rests on a
// name. Both read a snapshot and never run a program.
import type {
  ArchiveEntry,
  ArchiveRecord,
  BindingValue,
  CaveatErrorKind,
  DispatchRejected,
  DepartureMarker,
  Effect,
  Outcome,
  PermissionRecord,
  Provenance,
  Reinstatement,
  Snapshot,
  Withdrawal,
} from './session.mjs';

export declare const EXPLAIN_SCHEMA: 'caveat-explain/0.1';
export declare const BRIEF_EXPLAIN_SCHEMA: 'caveat-explain-brief/0.1';
export declare const DEPENDENTS_SCHEMA: 'caveat-dependents/0.1';

/**
 * An event that led to the snapshot, in order: a dispatch outcome without
 * its snapshot (with or without its schema), or a fatal one.
 */
export interface ExplainEvent {
  event: string;
  payload: unknown;
  /** From 1.4: the agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
  outcome: ExplainEventOutcome;
}

/**
 * An event as `explain` takes it. For an accepted event, the snapshot's
 * `sequence` and `effects` after it may come with it; then each revision
 * reports `observed_by`. The report's `events` leave both out.
 */
export interface ExplainInputEvent extends ExplainEvent {
  sequence?: number;
  effects?: Effect[];
}

export type ExplainEventOutcome =
  | { outcome: 'accepted'; schema?: 'caveat-dispatch/0.1' }
  | (Omit<DispatchRejected, 'schema'> & { schema?: 'caveat-dispatch/0.1' })
  | { outcome: 'fatal'; message: string; kind?: CaveatErrorKind | null };

export interface ExplainReport {
  schema: 'caveat-explain/0.1';
  sequence: number;
  elapsed: number;
  /** The session's source digest, and the last sequence whose decisions have none recorded (0 when all do). */
  source: { sha256: string | null; unrecorded_through: number };
  events: ExplainEvent[];
  decisions: ExplainedSeries[];
  evidence: ExplainedEvidence[];
  displayed: ExplainedDisplay[];
  /** Draft archive-backed history, separate from all snapshot-backed fields. */
  archive?: ArchivedHistory;
  /** With `trusted` (from 1.10.0): the evidence decisions in force rest on or could have been influenced by. */
  trusted?: TrustedEvidence[];
}

/**
 * Evidence a decision in force rests on (`as: 'grounds'`) or could have been
 * influenced by (`as: 'lineage'`), as the host supplied it. Caveat checks
 * neither its truth nor its sender.
 */
export interface TrustedEvidence {
  evidence: string;
  /** The source its declaration names, or null. */
  source: string | null;
  as: 'grounds' | 'lineage';
  /** The revisions in force that rest on it or could have been influenced by it. */
  decisions: string[];
  /** The accepted event that first observed it, as in `observed_by`; null when unknown. */
  observed: { sequence: number; event: string; agent?: string; payload: unknown } | null;
  withdrawn: boolean;
}

/**
 * Draft report contract: complete checks only the named dependency closure of
 * supplied records. It never proves archive inventory completeness, payload
 * authenticity, absence of other edges, or unique same-source execution.
 */
export interface ArchivedHistory {
  scope: 'provided records and their referenced closure';
  authenticated: false;
  records: ArchivedHistoryRecord[];
  /** Required records or membership roots not reconstructable from this input. */
  unresolved: string[];
  /** Known archived withdrawals; query-matched in a dependents report. */
  withdrawals: Withdrawal[];
  /** Present for dependents: known archived withdrawals with a selected reason. */
  reasonForWithdrawals?: Withdrawal[];
  /** Typed historical edges, deduplicated across supplied complete records. */
  relations: {from: string; relation: string; to: string}[];
}

export interface ArchivedHistoryRecord {
  record: string;
  /** Completeness is scoped to supplied referenced closure, not global history. */
  status: 'complete' | 'unavailable';
  dependencies: string[];
  unresolved: string[];
  /** Present only for a source-matched entry with consistent referenced closure. */
  entry?: ArchiveRecord;
}

export interface ExplainedSeries {
  /** Present for a plain commitment without a declared revision history. */
  kind?: 'plain';
  name: string;
  limit: number;
  /** Present when the series is declared with a sliding window (spec/caveat-decision-windows-0.1.md). */
  window?: true;
  current: string | null;
  revisions: ExplainedRevision[];
  /** Present when the series is declared irreversible (spec/caveat-foreclosure-0.1.md). */
  irreversible?: true;
  /** The actions the series forecloses, in source order; present when it declares any. An irreversible series forecloses them once committed, any other while its current revision is in force (spec/caveat-foreclosure-0.2.md). */
  forecloses?: string[];
  /** The revisions that foreclose this decision now, in commit order: committed irreversible revisions, and current revisions in force of series that foreclose it; present when there are any. */
  foreclosed_by?: string[];
}

export type RevisionStatus = 'in force' | 'reopened' | 'superseded';

export interface ExplainedDepartureMarker extends DepartureMarker {
  departed_between: number | null;
  /** Complete means structurally consistent membership, not authenticated history. */
  archive_status: 'complete' | 'unavailable';
  /** Present only when the archive has complete, consistent membership proof. */
  records?: string[];
}

export interface ExplainedProvenance extends Omit<Provenance, 'departed'> {
  departed?: ExplainedDepartureMarker[];
}

export interface ExplainedRevision {
  id: string;
  value: number | null;
  status: RevisionStatus;
  grounds: ExplainedProvenance;
  lineage: ExplainedProvenance;
  /** Caveats retained by the commitment; no evidence-carrier is implied. */
  retained: string[];
  /** What permitted it, frozen: not its grounds. */
  permission: PermissionRecord | null;
  /**
   * Each retained caveat that named a reason, with the reason's occurrence;
   * absent when none did (spec/caveat-retention-reasons-0.1.md).
   */
  retention_reasons?: Record<string, string>;
  /** Grounds withdrawn since the decision was made. */
  withdrawn: Withdrawal[];
  /**
   * With `laterCaveats`: current live caveat names on each grounds occurrence
   * that are absent from both the revision's frozen grounds and its retained
   * caveats. Not a per-occurrence qualification history: a name already held
   * elsewhere in the revision is excluded. Taken-back qualifications and
   * `withdrawn` are excluded. Only snapshot relations contribute; supplied
   * archive records do not establish current qualifications on departed
   * grounds. An empty list does not establish that no qualification occurred.
   * The frozen record is unchanged; this field is absent without the option.
   */
  qualified_since?: { evidence: string; caveats: string[] }[];
  /**
   * With `lineageNotes`: each lineage evidence outside the grounds that the
   * previous revision rested on (`as: 'grounds'`), was reopened because of
   * (`as: 'reopening'`) or could have been influenced by (`as: 'lineage'`).
   * Empty for a first revision; absent without the option.
   */
  lineage_from?: { evidence: string; revision: string; as: 'grounds' | 'reopening' | 'lineage' }[];
  /**
   * For each grounds evidence, in grounds order, the accepted event whose
   * `reveal`, `sample` or `reinstate` effect first observed it, with its payload. Present
   * when the events given to `explain` carry their effects; all null when
   * none of them observed it.
   */
  observed_by?: GroundsObservation[];
  /** From 1.3: how it turned out, once a `resolve` recorded it (spec/caveat-outcomes-0.1.md). */
  outcome?: Outcome;
  /** From 1.5.0: the thresholds its commit named, with their values (spec/caveat-thresholds-0.1.md). */
  thresholds?: Record<string, number>;
  history: RevisionChange[];
  /** The sequence at which this revision retired from its window; absent while live (spec/caveat-decision-windows-0.1.md). */
  retired_at?: number;
}

export type GroundsObservation =
  | { evidence: string; sequence: number; event: string; agent?: string; payload: unknown }
  | { evidence: string; sequence: null; event: null; payload: null };

export interface RevisionChange {
  change: 'committed' | 'reopened' | 'held' | 'deferred' | 'released' | 'resolved';
  sequence: number;
  event: string;
  /** From 1.4: the agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
  because: string[];
  caveats: string[];
  /** For `resolved`, the outcome's value. */
  outcome?: number;
  /** For `resolved`, the retained caveats it says came true. */
  materialized?: string[];
  /**
   * SHA-256 of the source this change was made under, or null when it ran
   * before saves recorded one ("not recorded"). Identifies the source; does
   * not authenticate a save or its history.
   */
  source_sha256: string | null;
}

export interface ExplainedEvidence {
  id: string;
  /** Null together with claim for observed evidence without a stance. */
  relation: 'supports' | 'opposes' | null;
  claim: string | null;
  value: number | null;
  sequence: number | null;
  event: string | null;
  /** From 1.4: the agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
  /** The caveats that qualify it through a live relation; a taken-back one is listed under `taken_back` instead (D029). */
  caveats: string[];
  /** From 1.5: the take-backs recorded against it, in record order; absent when none (spec/caveat-take-back-0.1.md). */
  taken_back?: TakeBackNote[];
  withdrawn: WithdrawalNote | null;
  /** From 1.9.0: reinstatement record when this occurrence was created by `reinstate`; absent otherwise (spec/caveat-reinstatement-0.1.md). */
  reinstated?: ReinstatementNote;
  /** From 1.9.0: the new occurrence that reinstated this withdrawn occurrence; absent otherwise. */
  reinstated_as?: string;
  /** The sequence at which it retired from its window; absent while live. */
  retired_at?: number;
}

export interface TakeBackNote {
  caveat: string;
  sequence: number;
  event: string;
  /** The agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
}

export interface WithdrawalNote {
  because: string;
  sequence: number;
  event: string;
  /** From 1.4: the agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
}

export interface ReinstatementNote {
  because: string;
  sequence: number;
  event: string;
  /** The agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
}

export interface ExplainedDisplay {
  name: string;
  value: BindingValue;
  cites: ExplainedProvenance;
  /** Present when displayed lineage contains departure markers, including uncited reads. */
  lineage?: ExplainedProvenance;
}

/** What `explain` may be given beside the snapshot. */
export interface ExplainOptions {
  /**
   * Snapshot immediately before the supplied events, e.g. after restore.
   * A later reveal of an already observed occurrence adds a stance without
   * becoming the first observer. Only observations and relations are read.
   */
  initialSnapshot?: Pick<Snapshot, 'observations' | 'relations'>;
  /**
   * Entries drained from the session's archive. Exact names require the
   * marker's complete, hash-consistent, source-matched provenance graph and
   * its departed record entries. Incomplete/conflicting graphs stay ranges.
   * Draft historical rendering additionally joins supplied record payloads in
   * a separate archive section. Source-scoped leaves do not authenticate those
   * payloads or prove the supplied archive is exhaustive.
   */
  archive?: ArchiveEntry[];
  /**
   * Also list current caveat names on grounds that the revision did not
   * record (`qualified_since`, with the limits documented there). Off by
   * default, so the report and its text stay as before.
   */
  laterCaveats?: boolean;
  /**
   * Also say, for each revision, which of its lineage evidence came with the
   * revision before it (`lineage_from`). Off by default, so the report and
   * its text stay as before.
   */
  lineageNotes?: boolean;
  /**
   * From 1.10.0: also list, under `trusted`, the evidence each decision in
   * force rests on or could have been influenced by, which Caveat took on
   * trust. Off by default, so the report and its text stay as before. Not
   * with `brief`.
   */
  trusted?: boolean;
}

/** First observing event metadata per evidence ID (not every observation; without event payload). */
export interface BriefObservation {
  sequence: number | null;
  event: string | null;
  agent?: string;
}

/** Options for `briefExplanation` (from 1.9.0). */
export interface BriefExplainOptions {
  /** Keep only each series's current revision (plus any revision changed at or after `sinceSequence`) and transitively referenced evidence. */
  currentOnly?: boolean;
  /** Inclusive sequence floor used with `currentOnly` to retain revisions, readings and withdrawals touched in the current step. */
  sinceSequence?: number;
  /** Optional reading notes keyed by occurrence ID, attached as `evidence[].note` when present. */
  notes?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Optional first-observer records keyed by evidence ID; fills missing `sequence`/`event`/`agent` on revealed evidence without copying payloads or inventing values when `sequence`/`event` are `null`. */
  observed?: ReadonlyMap<string, BriefObservation> | Readonly<Record<string, BriefObservation>>;
}

/** `explain` options requesting `caveat-explain-brief/0.1` (from 1.9.0). */
export interface ExplainBriefOptions extends ExplainOptions {
  brief: true;
  currentOnly?: boolean;
  sinceSequence?: number;
}

export type BriefProvenanceObject = {
  evidence?: string[];
  caveats?: string[];
  departed?: ExplainedDepartureMarker[];
  inherited?: string[];
  kept?: string[];
};

export type BriefProvenance = string[] | BriefProvenanceObject;

export type BriefEventOutcome =
  | Omit<DispatchRejected, 'schema'>
  | { outcome: 'fatal'; message: string; kind?: CaveatErrorKind | null };

export interface BriefExplainEvent {
  event: string;
  agent?: string;
  payload?: unknown;
  /** Omitted for accepted events; carries the rejection or fatal record without nested `schema`. */
  outcome?: BriefEventOutcome;
}

export interface BriefOutcome {
  value: number;
  because?: string[];
  materialized?: string[];
  sequence: number;
  event: string;
  /** Omitted when empty or equal to `because` with no caveats or markers. */
  lineage?: BriefProvenance;
}

export interface BriefRevisionChange {
  change: 'committed' | 'reopened' | 'held' | 'deferred' | 'released' | 'resolved';
  sequence: number;
  event: string;
  agent?: string;
  because?: string[];
  caveats?: string[];
  outcome?: number;
  materialized?: string[];
  /** Present only when it differs from the report's top-level `source_sha256` (including `null` for unrecorded entries). */
  source_sha256?: string | null;
}

export interface BriefRevision {
  id: string;
  status: RevisionStatus;
  value?: number;
  grounds?: BriefProvenance;
  /** Omitted when empty or identical to `grounds`. */
  lineage?: BriefProvenance;
  retained?: string[];
  permission?: PermissionRecord;
  retention_reasons?: Record<string, string>;
  /** Evidence IDs withdrawn from `grounds`; details live on the matching `evidence` entry. */
  withdrawn?: string[];
  qualified_since?: { evidence: string; caveats: string[] }[];
  lineage_from?: { evidence: string; revision: string; as: 'grounds' | 'reopening' | 'lineage' }[];
  outcome?: BriefOutcome;
  thresholds?: Record<string, number>;
  history: BriefRevisionChange[];
  retired_at?: number;
}

export interface BriefSeries {
  kind?: 'plain';
  name: string;
  limit: number;
  window?: true;
  current?: string;
  /** Present when `currentOnly` pruned one or more revisions from this series. */
  total_revisions?: number;
  revisions: BriefRevision[];
  irreversible?: true;
  forecloses?: string[];
  foreclosed_by?: string[];
}

export interface BriefEvidence {
  id: string;
  relation?: 'supports' | 'opposes';
  claim?: string;
  value?: number;
  /** Reading note from `snapshot.reading_streams`, when present. */
  note?: string;
  sequence?: number;
  event?: string;
  agent?: string;
  caveats?: string[];
  taken_back?: TakeBackNote[];
  withdrawn?: WithdrawalNote;
  reinstated?: ReinstatementNote;
  reinstated_as?: string;
  retired_at?: number;
}

export interface BriefDisplay {
  name: string;
  value: BindingValue;
  cites?: BriefProvenance;
  /** Omitted when empty or identical to `cites`. */
  lineage?: BriefProvenance;
}

/** Compact opt-in explanation (`caveat-explain-brief/0.1`, from 1.9.0). */
export interface BriefExplainReport {
  schema: 'caveat-explain-brief/0.1';
  sequence: number;
  elapsed?: number;
  source_sha256?: string;
  unrecorded_through?: number;
  current_only?: true;
  events?: BriefExplainEvent[];
  decisions: BriefSeries[];
  displayed: BriefDisplay[];
  evidence: BriefEvidence[];
  /** Present when `currentOnly` pruned one or more unreferenced evidence entries. */
  total_evidence?: number;
  archive?: ArchivedHistory;
}

/** A structured explanation of `snapshot`; `events` lists what led to it, in order. */
export declare function explain(snapshot: Snapshot, events: ExplainInputEvent[] | undefined, options: ExplainBriefOptions): BriefExplainReport;
export declare function explain(snapshot: Snapshot, events?: ExplainInputEvent[], options?: ExplainOptions & { brief?: false }): ExplainReport;
export declare function explain(snapshot: Snapshot, events: ExplainInputEvent[] | undefined, options: ExplainOptions & { brief?: boolean; currentOnly?: boolean; sinceSequence?: number }): ExplainReport | BriefExplainReport;

/** Projects a full `ExplainReport` into `caveat-explain-brief/0.1` (from 1.9.0). */
export declare function briefExplanation(report: ExplainReport, options?: BriefExplainOptions): BriefExplainReport;

/** The explanation as text for a person. `title` names the program. */
export declare function formatExplanation(report: ExplainReport, title?: string): string;

export interface DependentsReport {
  schema: 'caveat-dependents/0.1';
  subject: string;
  kind: 'evidence' | 'caveat';
  sequence: number;
  /** True for a departed subject: complete archive membership is exact; unresolved markers report may rest on. */
  departed?: true;
  /** Retired records the subject stands for, with the sequence at which each retired; absent when none. */
  retired?: RetiredRecord[];
  /** Query-matched withdrawn occurrences, in withdrawal order, even without dependents. */
  withdrawals: Withdrawal[];
  /** Withdrawals whose reason is selected by the query. */
  reasonForWithdrawals: Withdrawal[];
  /** From 1.5: take-backs of the subject caveat, or of a caveat on the subject evidence; absent when none (D029). */
  taken_back?: DependentTakeBack[];
  /** From 1.9.0: query-matched reinstatements; absent when none (spec/caveat-reinstatement-0.1.md). */
  reinstatements?: Reinstatement[];
  /** From 1.9.0: reinstatements whose reason is selected by the query; absent when none. */
  reasonForReinstatements?: Reinstatement[];
  /** Supporting/opposing relations from query-matched evidence. */
  claims: DependentClaim[];
  decisions: DependentDecision[];
  changes: DependentChange[];
  values: DependentValue[];
  displayed: DependentDisplay[];
  /** Draft historical query results; live lists above retain their meaning. */
  archive?: ArchivedHistory;
}

export interface DependentClaim {
  evidence: string;
  relation: 'supports' | 'opposes';
  claim: string;
}

export interface RetiredRecord {
  record: string;
  sequence: number;
}

export interface DependentDecision {
  id: string;
  value: number | null;
  status: RevisionStatus;
  /** From 1.5, `kept`: a caveat the revision retains that its grounds do not carry, kept through its lineage (D029). */
  basis: 'grounds' | 'permission' | 'retained' | 'kept' | 'lineage' | 'may rest on';
  via: string[];
  /** Withdrawals affecting the query-matched evidence in this reported basis. */
  withdrawn: Withdrawal[];
}

export interface DependentTakeBack extends TakeBackNote {
  evidence: string;
}

export interface DependentChange {
  sequence: number;
  event: string;
  /** From 1.4: the agent the host said sent it; absent when it named none (spec/caveat-agents-0.1.md). */
  agent?: string;
  commitment: string;
  change: 'committed' | 'reopened' | 'held' | 'deferred' | 'released' | 'resolved';
  via: string[];
  /** Withdrawals affecting the query-matched evidence in this reported basis. */
  withdrawn: Withdrawal[];
  /**
   * SHA-256 of the source this change was made under, or null when it ran
   * before saves recorded one ("not recorded"). Identifies the source; does
   * not authenticate a save or its history.
   */
  source_sha256: string | null;
}

export interface DependentValue {
  name: string;
  value: number;
  basis: 'grounds' | 'lineage' | 'may rest on';
  via: string[];
  /** Withdrawals affecting the query-matched evidence in this reported basis. */
  withdrawn: Withdrawal[];
}

export interface DependentDisplay {
  name: string;
  value: BindingValue;
  basis: 'cites' | 'lineage' | 'may rest on';
  via: string[];
  /** Withdrawals affecting the query-matched evidence in this reported basis. */
  withdrawn: Withdrawal[];
}

/**
 * Everything in `snapshot` that rests on `subject`: evidence, a reading
 * stream or a caveat. Throws an Error when the program declares no such name.
 */
export declare function dependents(snapshot: Snapshot, subject: string, options?: ExplainOptions): DependentsReport;

type FormattableDependent<T> = Omit<T, 'withdrawn'> & { withdrawn?: Withdrawal[] };

/** Formatter input also accepts reports written before withdrawal annotations were added. */
export type DependentsFormatInput = Omit<DependentsReport, 'withdrawals' | 'reasonForWithdrawals' | 'claims' | 'decisions' | 'changes' | 'values' | 'displayed'> & {
  withdrawals?: Withdrawal[];
  reasonForWithdrawals?: Withdrawal[];
  claims?: DependentClaim[];
  decisions: FormattableDependent<DependentDecision>[];
  /** Reports written before rc.17 have no `source_sha256`. */
  changes: (FormattableDependent<Omit<DependentChange, 'source_sha256'>> & { source_sha256?: string | null })[];
  values: FormattableDependent<DependentValue>[];
  displayed: FormattableDependent<DependentDisplay>[];
};

/** The dependents report as text for a person. Events is how many led to the snapshot. */
export declare function formatDependents(report: DependentsFormatInput, title?: string, events?: number): string;

export declare const UNDO_SCHEMA: 'caveat-undo/0.1';

/**
 * The undo list (spec/caveat-untrusted-sources-0.1.md, from 1.4.0): every
 * decision revision whose frozen grounds hold withdrawn evidence.
 */
export interface UndoReport {
  schema: 'caveat-undo/0.1';
  sequence: number;
  /** The snapshot's withdrawal ledger, in its order. */
  withdrawals: UndoWithdrawal[];
  /** Revisions resting on withdrawn evidence, in the order `explain` lists them. */
  decisions: UndoDecision[];
}

export interface UndoDecision {
  series: string;
  id: string;
  value: number | null;
  status: RevisionStatus;
  /** Present for an irreversible series: the revision cannot be called back. */
  irreversible?: true;
  /** Present when an outcome was recorded (spec/caveat-outcomes-0.1.md). */
  outcome?: ExplainedRevision['outcome'];
  /** The withdrawals of evidence in the revision's grounds, in ledger order. */
  withdrawn: UndoWithdrawal[];
}

/** A withdrawal record on the undo list. */
export interface UndoWithdrawal extends Withdrawal {
  /**
   * From 1.10.0: present when the withdrawn occurrence was since reinstated
   * (spec/caveat-reinstatement-0.1.md). The withdrawal stays on record. The
   * reinstatement's own reason may be withdrawn later; `withdrawals` then
   * holds a record whose `evidence` is this `because`.
   */
  reinstated?: UndoReinstatement;
}

/** The reinstatement of a withdrawn occurrence: the occurrence it made, and why. */
export interface UndoReinstatement {
  occurrence: string;
  because: string;
  sequence: number;
  event: string;
}

/** Every revision, current or past, resting on withdrawn evidence. Reads the snapshot only. */
export declare function undoList(snapshot: Snapshot): UndoReport;

/** The undo list as text for a person. Events is how many led to the snapshot. */
export declare function formatUndoList(report: UndoReport, title?: string, events?: number): string;

/** An events file: one `{"event": NAME}` per line, with an optional `"payload"`. */
export interface EventLine {
  event: string;
  payload: unknown;
  /** The agent that sent it, when the line names one (spec/caveat-agents-0.1.md). */
  agent?: string;
}

/** Parses an events file. Blank lines are skipped; throws an Error that names the line. */
export declare function parseEvents(text: string): EventLine[];
