// Types for try-redact.mjs: internal pure redaction and error-formatting helpers
// shared by run.mjs and box-node.mjs for caveat-try-inputs/0.1 logs.

export declare const MAX_RECORDED_ERROR_BYTES: 1024;
export declare const MAX_TRY_ERROR_BYTES: 4096;

export interface ScrubbableDir {
  readonly path?: string | null;
  readonly realPath?: string | null;
  readonly guest?: string | null;
}

export interface FormattedTryError {
  error: string;
  error_truncated?: true;
}

export declare function redactQueryPairs(raw: string): string;
export declare function recordedHttpUrl(rawUrl: unknown, rawPath?: unknown): string;
export declare function redactHeaders(headers?: readonly (readonly [unknown, unknown])[] | null): [string, string][];
export declare function formatTryError(error: unknown, dirs?: readonly ScrubbableDir[]): FormattedTryError | null;
