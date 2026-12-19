// Pure redaction and error-message formatting helpers shared by run.mjs and
// box-node.mjs for optional per-try boxed input logs (caveat-try-inputs/0.1).
// Performs zero filesystem, subprocess, environment or network I/O.

export const MAX_RECORDED_ERROR_BYTES = 1024;
export const MAX_TRY_ERROR_BYTES = 4096;

/**
 * Closed catalog of stable error codes and fixed, safe messages written to
 * `try-inputs.jsonl` when a boxed try ends with `outcome === 'error'`.
 * Default recording never reads or writes arbitrary exception text.
 */
export const TRY_ERROR_MESSAGES = Object.freeze({
  task_error: 'boxed task failed',
  box_stopped: 'boxed task stopped unexpectedly',
  box_protocol_error: 'boxed task returned a malformed host message',
  box_aborted: 'boxed task was aborted',
  box_error: 'boxed task worker failed',
});

export const VALID_TRY_ERROR_CODES = new Set(Object.keys(TRY_ERROR_MESSAGES));

const MAX_RAW_ERROR_CHARS = 32_768;
const UTF8_ENCODER = new TextEncoder();
const CAMEL_BOUNDARY = /([a-z0-9])([A-Z])/g;
const SENSITIVE_HEADER = /(?:^|[-_])(?:auth(?:enticate|orization)?|cookie|token|secret|pass(?:word|wd|phrase)?|pwd|credential|signature|session|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?key|secret[-_]?key|signing[-_]?key|subscription[-_]?key)(?:$|[-_])/i;
const SENSITIVE_QUERY_PARAM = /(?:^|[-_.])(?:key|sig|sid|jwt|pwd|bearer|cookie|auth(?:enticate|orization)?|token|secret|pass(?:word|wd|phrase)?|credential|signature|session|api[-_.]?key|apikey|access[-_.]?key|private[-_.]?key|client[-_.]?key)(?:$|[-_.])/i;
const URL_USERINFO = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#@]+)@/;
const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>()[\]{}]+/g;
const TRAILING_URL_PUNCT = /[.,;:]+$/;
const CONTROL_RUN = /[\x00-\x1f\x7f]+/g;
const LEADING_TRIM = /^[\s\x00-\x1f\x7f]+/;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const PATH_BEFORE = /^[\s:'",({[<=/\\]$/;
const PATH_AFTER = /^[\s/\\:'",;)}\]>?#]$/;
const ASSIGNMENT_KEY = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z][A-Za-z0-9_.-]{0,63})\1\s*[:=]\s*/g;
const BEARER_TOKEN = /\b(Bearer)([ \t]+)[A-Za-z0-9\-._~+/=]+/gi;

function splitCamel(text) {
  return text.replace(CAMEL_BOUNDARY, '$1_$2');
}

function redactAssignments(text) {
  // Only consume a value after a sensitive key. Otherwise a prefix such as
  // "Error:" swallows the next assignment in "Error: token=...".
  // The raw-message cap can cut off a closing quote. Still redact to the end.
  const valueAt = /(?:(?:Bearer|Basic|Digest)[ \t]+)?("(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s,;'"<>()[\]}]+)/iy;
  let out = '';
  let start = 0;
  for (const key of text.matchAll(ASSIGNMENT_KEY)) {
    if (key.index < start || !SENSITIVE_HEADER.test(splitCamel(key[2]).replace(/\./g, '_'))) continue;
    valueAt.lastIndex = key.index + key[0].length;
    const match = valueAt.exec(text);
    if (!match) continue;
    const value = match[1];
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    out += text.slice(start, valueAt.lastIndex - value.length) + quote + '[REDACTED]' + quote;
    start = valueAt.lastIndex;
  }
  return out + text.slice(start);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingSeparators(value) {
  let end = value.length;
  while (end > 1 && (value[end - 1] === '/' || value[end - 1] === '\\')) {
    if (end === 3 && WINDOWS_DRIVE.test(value)) break;
    end -= 1;
  }
  return value.slice(0, end);
}

export function redactQueryPairs(raw) {
  return raw.split('&').map(segment => {
    const eq = segment.indexOf('=');
    if (eq <= 0) return segment;
    const rawName = segment.slice(0, eq);
    let decoded = rawName;
    try { decoded = decodeURIComponent(rawName.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    return SENSITIVE_QUERY_PARAM.test(splitCamel(decoded)) ? `${rawName}=[REDACTED]` : segment;
  }).join('&');
}

export function recordedHttpUrl(rawUrl, rawPath) {
  const base = String(rawUrl ?? '');
  let full = base;
  if (typeof rawPath === 'string' && rawPath) {
    full = base.endsWith('/') && rawPath.startsWith('/') ? `${base.slice(0, -1)}${rawPath}` : `${base}${rawPath}`;
  }
  full = full.replace(URL_USERINFO, '$1[REDACTED]@');
  const hashIdx = full.indexOf('#');
  const beforeHash = hashIdx >= 0 ? full.slice(0, hashIdx) : full;
  let fragment = hashIdx >= 0 ? full.slice(hashIdx + 1) : null;
  const queryIdx = beforeHash.indexOf('?');
  let result = beforeHash;
  if (queryIdx >= 0) {
    result = `${beforeHash.slice(0, queryIdx)}?${redactQueryPairs(beforeHash.slice(queryIdx + 1))}`;
  }
  if (fragment !== null) {
    if (fragment.includes('=')) fragment = redactQueryPairs(fragment);
    result = `${result}#${fragment}`;
  }
  return result;
}

export function redactHeaders(headers) {
  return (headers ?? []).map(([name, value]) => {
    const key = String(name);
    return [key, SENSITIVE_HEADER.test(splitCamel(key)) ? '[REDACTED]' : String(value)];
  });
}

function scrubHostDirs(text, dirs) {
  if (!dirs || dirs.length === 0) return text;
  const candidates = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || typeof dir !== 'object') continue;
    const rawGuest = typeof dir.guest === 'string' && dir.guest ? stripTrailingSeparators(dir.guest) : null;
    if (!rawGuest) continue;
    for (const hostValue of [dir.realPath, dir.path]) {
      if (typeof hostValue !== 'string' || !hostValue) continue;
      const cleaned = stripTrailingSeparators(hostValue);
      const variants = cleaned.includes('\\') ? [cleaned, cleaned.replace(/\\/g, '/')] : [cleaned];
      for (const variant of variants) {
        if (variant.length < 2 || variant === rawGuest) continue;
        const caseInsensitive = WINDOWS_DRIVE.test(variant);
        const dedupKey = `${caseInsensitive ? 'i' : 's'}:${caseInsensitive ? variant.toLowerCase() : variant}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        candidates.push({ needle: variant, guest: rawGuest, caseInsensitive });
      }
    }
  }
  if (candidates.length === 0) return text;
  candidates.sort((a, b) => b.needle.length - a.needle.length || (a.needle < b.needle ? -1 : a.needle > b.needle ? 1 : 0));
  let out = text;
  for (const { needle, guest, caseInsensitive } of candidates) {
    const pattern = new RegExp(escapeRegExp(needle), caseInsensitive ? 'gi' : 'g');
    out = out.replace(pattern, (match, offset, full) => {
      const before = offset > 0 ? full[offset - 1] : '';
      const after = offset + match.length < full.length ? full[offset + match.length] : '';
      const okBefore = before === '' || PATH_BEFORE.test(before);
      const okAfter = after === '' || PATH_AFTER.test(after);
      return okBefore && okAfter ? guest : match;
    });
  }
  return out;
}

function truncateUtf8(text, maxBytes) {
  if (UTF8_ENCODER.encode(text).byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const size = UTF8_ENCODER.encode(ch).byteLength;
    if (used + size > maxBytes) break;
    used += size;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

/**
 * Classifies a caught boxed-try error strictly from structural markers — never
 * from `error.message` or string coercion — so arbitrary exception text cannot
 * leak into `error_code` or the default `error` message.
 */
export function classifyTryError(error) {
  if (error && typeof error === 'object') {
    const tagged = error.tryErrorCode;
    if (typeof tagged === 'string' && Object.hasOwn(TRY_ERROR_MESSAGES, tagged)) {
      return tagged;
    }
    if (error.name === 'AbortError' || (error.name === 'RunnerError' && error.kind === 'aborted')) {
      return 'box_aborted';
    }
  }
  return 'task_error';
}

/**
 * Builds the `caveat-try-inputs/0.1` diagnostic fields for `outcome === 'error'`.
 * By default (`includeMessage: false`), returns only `{ error_code, error }`
 * using the fixed safe catalog above. When `includeMessage: true` (explicit
 * opt-in), also attaches bounded, best-effort-redacted `error_detail` (and
 * `error_detail_truncated: true` when clipped).
 */
export function formatTryErrorRecord(error, { includeMessage = false, dirs = [] } = {}) {
  const code = classifyTryError(error);
  const out = { error_code: code, error: TRY_ERROR_MESSAGES[code] };
  if (includeMessage) {
    const detail = formatTryError(error, dirs);
    if (detail) {
      out.error_detail = detail.error;
      if (detail.error_truncated) out.error_detail_truncated = true;
    }
  }
  return out;
}

/**
 * Formats a caught error from a failed boxed try (`outcome === 'error'`) into a
 * single-line, best-effort-redacted, host-path-scrubbed UTF-8 string capped at
 * 1 KiB. Returns `null` when the error yields no non-whitespace message.
 */
export function formatTryError(error, dirs = []) {
  let raw = '';
  if (typeof error === 'string') raw = error;
  else if (error && typeof error === 'object' && typeof error.message === 'string') raw = error.message;
  else if (error !== null && error !== undefined) raw = String(error);

  raw = raw.replace(LEADING_TRIM, '');
  let wasRawTrimmed = false;
  if (raw.length > MAX_RAW_ERROR_CHARS) {
    raw = raw.slice(0, MAX_RAW_ERROR_CHARS);
    wasRawTrimmed = true;
  }
  if (typeof raw.toWellFormed === 'function') raw = raw.toWellFormed();

  let text = raw.replace(CONTROL_RUN, ' ').trim();
  if (!text) return null;

  text = scrubHostDirs(text, dirs);
  text = text.replace(URL_IN_TEXT, match => {
    const trailMatch = TRAILING_URL_PUNCT.exec(match);
    const trail = trailMatch ? trailMatch[0] : '';
    const core = trail ? match.slice(0, -trail.length) : match;
    return core ? `${recordedHttpUrl(core, null)}${trail}` : match;
  });
  text = redactAssignments(text);
  text = text.replace(BEARER_TOKEN, '$1$2[REDACTED]');

  const clipped = truncateUtf8(text, MAX_RECORDED_ERROR_BYTES);
  const truncated = clipped.truncated || wasRawTrimmed;
  return truncated ? { error: clipped.text, error_truncated: true } : { error: clipped.text };
}
