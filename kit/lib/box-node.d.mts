// Types for box-node.mjs (`caveat-lang/box`): the Step 3 JavaScript
// capability-boxed WebAssembly task runner engine.
import type {
  BoxGrant,
  ComponentExtern,
  ComponentInspection,
  DirGrant,
  HttpOriginOptions,
  InspectComponentOptions,
  NormalizedBoxGrant,
  NormalizedDirGrant,
  NormalizedHttpOrigin,
  PathCompareOptions,
} from './box.mjs';
import type { SendResult } from './starter.mjs';
import type { View } from './session.mjs';

export declare const COMPONENT_WORLD: 'caveat:task@0.1.0';
export declare const HOST_INTERFACE: 'caveat:task/host@0.1.0';
export declare const ALLOWED_WASI_PREFIXES: readonly [
  'wasi:io/',
  'wasi:cli/',
  'wasi:clocks/',
  'wasi:random/',
  'wasi:filesystem/',
  'wasi:sockets/',
  'wasi:http/',
];
export declare const DEFAULT_MEMORY_MB: 64;
export declare const DEFAULT_MAX_HTTP_BYTES: 4194304;
export declare const DEFAULT_MAX_REPORT_BYTES: 1048576;
export declare const DEFAULT_MAX_COMPONENT_BYTES: 16777216;
export declare const DEFAULT_PREPARE_TIMEOUT_MS: 30000;

export type {
  BoxGrant,
  ComponentExtern,
  ComponentInspection,
  DirGrant,
  HttpOriginOptions,
  InspectComponentOptions,
  NormalizedBoxGrant,
  NormalizedDirGrant,
  NormalizedHttpOrigin,
  PathCompareOptions,
};

export interface ProtectedPaths {
  store?: string | null;
  program?: string | null;
  tasks?: string | null;
  components?: readonly string[];
  extra?: readonly string[];
}

export interface ResolvedDirGrant extends NormalizedDirGrant {
  readonly realPath: string;
}

export interface DnsLookupAddress {
  address: string;
  family?: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly DnsLookupAddress[]>;

export interface JcoTranspileOptions {
  name?: string;
  instantiation?: 'async' | 'sync';
  noNodejsCompat?: boolean;
  noTypescript?: boolean;
}

export interface JcoTranspileResult {
  files: Map<string, Uint8Array | string> | readonly [string, Uint8Array | string][] | Record<string, Uint8Array | string>;
  imports?: readonly (string | { name: string })[];
  exports?: readonly unknown[];
}

export interface JcoModule {
  transpile(componentBytes: Uint8Array, options?: JcoTranspileOptions): Promise<JcoTranspileResult> | JcoTranspileResult;
}

export interface CreateJcoBoxOptions {
  jco: JcoModule;
  maxComponentBytes?: number;
  maxReportBytes?: number;
  prepareTimeout?: number;
  lookupFn?: DnsLookupFn;
}

export interface BoxedRequestData {
  readonly id: string;
  readonly revision: number;
  readonly key: string;
  readonly value: number | null;
  readonly grounds: readonly { readonly name: string; readonly value: number | null; readonly note: string | null }[];
}

export interface BoxedTryRecorder {
  record(entry: Record<string, unknown>): void;
  consumeBytes(wanted: number): number;
}

export interface BoxedTryHooks {
  readonly signal: AbortSignal;
  readonly waiting: () => boolean;
  readonly report: (event: string, payload?: object) => Promise<SendResult<View>>;
  readonly tryRecorder?: BoxedTryRecorder;
}

export interface PrepareBoxTaskOptions {
  agent: string;
  answers: string;
  component: string | Uint8Array | ArrayBuffer;
  grant?: BoxGrant;
  protectedPaths?: ProtectedPaths;
}

export interface PreparedBoxTask {
  readonly agent: string;
  readonly answers: string;
  readonly inspection: ComponentInspection;
  readonly componentSha256?: string;
  readonly grant: NormalizedBoxGrant;
  runPerform(request: BoxedRequestData, hooks: BoxedTryHooks): Promise<void>;
  runLookup(request: BoxedRequestData, hooks: BoxedTryHooks): Promise<void>;
  dispose(): Promise<void> | void;
}

export interface TaskBox {
  readonly engine: string;
  prepareTask(options: PrepareBoxTaskOptions): Promise<PreparedBoxTask>;
}

export interface OutboundHttpRequest {
  method?: string;
  url: string;
  headers?: readonly [string, string][];
  body?: Uint8Array;
}

export interface ExecuteGrantedHttpOptions {
  signal?: AbortSignal;
  lookupFn?: DnsLookupFn;
}

export type OutboundHttpResult =
  | { readonly ok: true; readonly status: number; readonly headers: readonly [string, string][]; readonly body: Uint8Array }
  | { readonly ok: false; readonly errorTag: string };

export declare function inspectComponent(bytes: Uint8Array | ArrayBuffer, options?: InspectComponentOptions): ComponentInspection;
export declare function isAllowedComponentImport(name: string): boolean;
export declare function validateTaskComponent(bytes: Uint8Array | ArrayBuffer, options?: InspectComponentOptions): ComponentInspection;
export declare function isBlockedIp(ip: string): boolean;
export declare function isLoopbackIp(ip: string): boolean;
export declare function normalizeHttpOrigin(entry: string, options?: HttpOriginOptions): NormalizedHttpOrigin;
export declare function normalizeGuestMountPath(guest: string): string;
export declare function normalizeGrant(grant?: BoxGrant): NormalizedBoxGrant;
export declare function isAncestorOrEqual(ancestor: string, target: string, options?: PathCompareOptions): boolean;
export declare function pathsOverlap(pathA: string, pathB: string, options?: PathCompareOptions): boolean;
export declare function validateProtectedDirs(dirs: readonly NormalizedDirGrant[], protectedPaths?: ProtectedPaths): Promise<readonly ResolvedDirGrant[]>;
export declare function executeGrantedHttp(request: OutboundHttpRequest, grant: NormalizedBoxGrant, options?: ExecuteGrantedHttpOptions): Promise<OutboundHttpResult>;
export declare function createJcoBox(options: CreateJcoBoxOptions): TaskBox;
