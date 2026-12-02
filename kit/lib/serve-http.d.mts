// Types for serve-http.mjs: local loopback listener for `caveat serve --http` and `caveat run --http`.
import type { RunServer } from './run.mjs';
import type { CaveatServer } from './serve.mjs';

export declare const HTTP_DEFAULT_DISABLED_OPS: readonly ['restore', 'drainArchive', 'close'];

export interface ServeHttpInfo {
  url: string;
  host: '127.0.0.1';
  port: number;
  token: string;
  disabled: string[];
}

export interface ServeHttpOptions {
  server: CaveatServer | RunServer;
  port: number;
  disabledOps?: Iterable<string>;
  checkpoint?: (() => Promise<void>) | null;
  statePath?: string | null;
  token?: string;
  signals?: boolean;
}

export interface ServeHttpHandle {
  info: ServeHttpInfo;
  wait(): Promise<number>;
  close(closeSession?: boolean): Promise<number>;
}

export interface ServeHttpListenError {
  schema: string;
  ready: false;
  error: { kind: string; message: string };
}

export declare function httpListenError(port: number, error: Error, schema?: string): ServeHttpListenError;
export declare function startHttpServer(options: ServeHttpOptions): Promise<ServeHttpHandle>;
