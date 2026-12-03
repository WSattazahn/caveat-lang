// Pure WebAssembly Component inspection and capability-grant policy validation
// for Step 3 boxed tasks (docs/design/boxed-tasks.md).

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

export interface InspectComponentOptions {
  maxComponentBytes?: number;
}

export interface ComponentExtern {
  readonly name: string;
  readonly kind: string;
  readonly typeBound?: 'eq' | 'subresource';
}

export interface ComponentInspection {
  readonly world: 'caveat:task@0.1.0';
  readonly imports: readonly ComponentExtern[];
  readonly exports: readonly ComponentExtern[];
}

export interface HttpOriginOptions {
  allowLoopbackHttp?: boolean;
}

export interface NormalizedHttpOrigin {
  readonly origin: string;
  readonly protocol: 'https:' | 'http:';
  readonly hostname: string;
  readonly port: number;
  readonly hostHeader: string;
  readonly loopbackHttp: boolean;
}

export interface DirGrant {
  path: string;
  guest: string;
  mode: 'ro' | 'rw';
}

export interface NormalizedDirGrant {
  readonly path: string;
  readonly guest: string;
  readonly mode: 'ro' | 'rw';
}

export interface BoxGrant {
  http?: readonly string[];
  dirs?: readonly DirGrant[];
  clock?: boolean;
  random?: boolean;
  memoryMb?: number;
  maxHttpBytes?: number;
  allowLoopbackHttp?: boolean;
}

export interface NormalizedBoxGrant {
  readonly http: readonly NormalizedHttpOrigin[];
  readonly dirs: readonly NormalizedDirGrant[];
  readonly clock: boolean;
  readonly random: boolean;
  readonly memoryMb: number;
  readonly maxHttpBytes: number;
  readonly allowLoopbackHttp: boolean;
}

export interface PathCompareOptions {
  caseInsensitive?: boolean;
}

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
