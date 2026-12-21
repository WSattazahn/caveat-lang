// Types for types.mjs: declarations for one program from its interface
// (spec/caveat-interface-0.1.md), and the typed session they describe.
import type {
  ArchiveEntry,
  BindingValue,
  CaveatSession,
  DeepReadonly,
  DispatchOptions,
  DispatchOutcome,
  DispatchRejected,
  DispatchViewAccepted,
  DispatchViewOutcome,
  ProgramInterface,
  Provenance,
  SessionState,
  Snapshot,
  View,
  ViewField,
  ViewSelection,
} from './session.mjs';

export declare const INTERFACE_SCHEMA: 'caveat-interface/0.1';

/** What `caveat types` declares as `Program`: each event's payload, and the bindings. */
export interface ProgramTypes {
  events: { [event: string]: object };
  bindings: { [target: string]: { [property: string]: BindingValue | undefined } };
}

/** An event's payload argument, optional when the event takes no fields. */
export type PayloadArgument<T extends ProgramTypes, K extends keyof T['events']> =
  {} extends T['events'][K] ? [payload?: T['events'][K]] : [payload: T['events'][K]];

type EventName<T extends ProgramTypes> = keyof T['events'] & string;
type WithSenders<T extends ProgramTypes> = { senders: Record<EventName<T>, { agent?: string | undefined }> };

// Older declarations describe payloads and bindings only. Keep their dispatch signatures.
type AnonymousEvent<T extends ProgramTypes> = T extends WithSenders<T>
  ? { [K in EventName<T>]: {} extends T['senders'][K] ? K : never }[EventName<T>]
  : EventName<T>;

// A value usable for every event in K is the intersection of their parameter types.
type CommonValue<M, K extends keyof M> =
  { [E in K]: (value: M[E]) => void }[K] extends (value: infer V) => void ? V : never;

type SenderOptions<S, Extra> = Omit<DispatchOptions, 'agent'> & S & Extra;

// Infer K from the event. Callers may pass options accepted by every event in K
// (or every event in T when K is generic), or forward a paired tuple union.
type DispatchArgs<T extends ProgramTypes, K extends EventName<T>, Extra = unknown> =
  T extends WithSenders<T>
    ? [event: K, payload: T['events'][K], options: SenderOptions<CommonValue<T['senders'], K>, Extra>]
      | [event: K, payload: T['events'][K] | CommonValue<T['events'], EventName<T>>, options: SenderOptions<CommonValue<T['senders'], EventName<T>>, Extra>]
      | (K extends unknown ? [event: K, payload: T['events'][K], options: SenderOptions<T['senders'][K], Extra>] : never)
    : [event: K, payload: T['events'][K], options: DispatchOptions & Extra];

// When every event requires a named sender, fall back to DispatchArgs on the
// final overload so Parameters<Session['dispatch']> stays usable instead of never.
type DefaultEvent<T extends ProgramTypes> =
  [AnonymousEvent<T>] extends [never] ? EventName<T> : AnonymousEvent<T>;

type DefaultDispatchArgs<T extends ProgramTypes, K extends DefaultEvent<T>> =
  [AnonymousEvent<T>] extends [never]
    ? DispatchArgs<T, K>
    : [event: K, ...payload: PayloadArgument<T, K>];

/** The view, with the program's bindings and what each one cites. */
export type TypedView<T extends ProgramTypes> = Omit<View, 'bindings' | 'binding_explanations'> & {
  bindings: T['bindings'];
  binding_explanations: { [K in keyof T['bindings']]?: { [P in keyof T['bindings'][K]]?: Provenance } };
};

export type TypedDispatchViewOutcome<T extends ProgramTypes> =
  (Omit<DispatchViewAccepted, 'view'> & { view: TypedView<T> }) | DispatchRejected;

/** A `CaveatSession` whose events, payloads and bindings are the program's. */
export interface TypedSession<T extends ProgramTypes> {
  readonly state: SessionState;
  dispatch: {
    <K extends EventName<T>>(...args: DispatchArgs<T, K>): DispatchOutcome;
    <K extends DefaultEvent<T>>(...args: DefaultDispatchArgs<T, K>): DispatchOutcome;
  };
  dispatchView: {
    <K extends EventName<T>>(...args: DispatchArgs<T, K, { fields: readonly ViewField[]; reuse?: false }>): DispatchViewOutcome<ViewSelection>;
    <K extends EventName<T>>(...args: DispatchArgs<T, K, { reuse: true }>): DispatchViewOutcome<DeepReadonly<TypedView<T>>>;
    <K extends EventName<T>>(...args: DispatchArgs<T, K, { reuse: false }>): TypedDispatchViewOutcome<T>;
    <K extends EventName<T>>(...args: DispatchArgs<T, K, { reuse: boolean }>): DispatchViewOutcome<DeepReadonly<TypedView<T>>>;
    <K extends EventName<T>>(...args: DispatchArgs<T, K>): DispatchViewOutcome<DeepReadonly<TypedView<T>>>;
    <K extends DefaultEvent<T>>(...args: DefaultDispatchArgs<T, K>): DispatchViewOutcome<DeepReadonly<TypedView<T>>>;
  };
  snapshotText: () => string;
  snapshot: () => Snapshot;
  viewText: () => string;
  view: () => TypedView<T>;
  save: () => string;
  drainArchive: () => ArchiveEntry[];
  readonly undrained: number;
  close: () => void;
}

export interface DeclarationOptions {
  /** Names the program in the header. */
  program?: string;
  /** The module the declarations import `TypedSession` from; `caveat-lang/types` by default. */
  from?: string;
}

export interface PythonDeclarationOptions {
  /** Names the program in the header. */
  program?: string;
}

/** The text of a .d.ts module for the program. Throws for anything but a caveat-interface/0.1 interface. */
export declare function declarations(programInterface: ProgramInterface, options?: DeclarationOptions): string;

/** The text of a Python typing module for the program (CPython 3.9+, stdlib only). Throws for anything but a caveat-interface/0.1 interface. */
export declare function pythonDeclarations(programInterface: ProgramInterface, options?: PythonDeclarationOptions): string;

/** The session itself; its type is the program's when the declarations give `T`. */
export declare function typed<T extends ProgramTypes>(session: CaveatSession): TypedSession<T>;
