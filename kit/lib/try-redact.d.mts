// Types for try-redact.mjs: internal pure redaction and error-formatting helpers
// shared by run.mjs and box-node.mjs for caveat-try-inputs/0.1 logs.

export declare const MAX_RECORDED_ERROR_BYTES: 1024;
export declare const MAX_TRY_ERROR_BYTES: 4096;

export type TryErrorCode = 'task_error' | 'box_stopped' | 'box_protocol_error' | 'box_aborted' | 'box_error';

export declare const TRY_ERROR_MESSAGES: Readonly<Record<TryErrorCode, string>>;
export declare const VALID_TRY_ERROR_CODES: ReadonlySet<TryErrorCode>;

export interface ScrubbableDir {
  readonly path?: string | null;
  readonly realPath?: string | null;
  readonly guest?: string | null;
}

export interface FormattedTryError {
  error: string;
  error_truncated?: true;
}

export interface FormatTryErrorRecordOptions {
  includeMessage?: boolean;
  dirs?: readonly ScrubbableDir[];
}

export interface TryErrorRecord {
  error_code: TryErrorCode;
  error: string;
  error_detail?: string;
  error_detail_truncated?: true;
}

export declare function classifyTryError(error: unknown): TryErrorCode;
export declare function formatTryErrorRecord(error: unknown, options?: FormatTryErrorRecordOptions): TryErrorRecord;
export declare function redactQueryPairs(raw: string): string;
export declare function recordedHttpUrl(rawUrl: unknown, rawPath?: unknown): string;
export declare function redactHeaders(headers?: readonly (readonly [unknown, unknown])[] | null): [string, string][];
export declare function formatTryError(error: unknown, dirs?: readonly ScrubbableDir[]): FormattedTryError | null;
