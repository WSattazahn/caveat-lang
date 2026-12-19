// Node.js capability-boxed WebAssembly task engine (`caveat-lang/box`,
// Step 3 / docs/design/boxed-tasks.md).
// Sole Node box module holding filesystem (component loading, realpath
// protected-path checks, confined granted dirs) and outbound HTTP/HTTPS
// capabilities. Runs every untrusted component try inside an isolated Node
// Worker (`kit/lib/box-worker.mjs`) terminated via worker.terminate() on
// timeout, cancellation or runner.close().
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open as openFile,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  ALLOWED_WASI_PREFIXES,
  COMPONENT_WORLD,
  DEFAULT_MAX_COMPONENT_BYTES,
  DEFAULT_MAX_HTTP_BYTES,
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_MEMORY_MB,
  DEFAULT_PREPARE_TIMEOUT_MS,
  HOST_INTERFACE,
  inspectComponent,
  isAllowedComponentImport,
  isAncestorOrEqual,
  isBlockedIp,
  isLoopbackIp,
  normalizeGrant,
  normalizeGuestMountPath,
  normalizeHttpOrigin,
  pathsOverlap,
  validateTaskComponent,
} from './box.mjs';
import { RunnerError, TRY_INPUTS_SCHEMA } from './run.mjs';
import { MAX_TRY_ERROR_BYTES, VALID_TRY_ERROR_CODES, recordedHttpUrl, redactHeaders } from './try-redact.mjs';

export const TRY_VERIFY_SCHEMA = 'caveat-try-verify/0.1';

export {
  ALLOWED_WASI_PREFIXES,
  COMPONENT_WORLD,
  DEFAULT_MAX_COMPONENT_BYTES,
  DEFAULT_MAX_HTTP_BYTES,
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_MEMORY_MB,
  DEFAULT_PREPARE_TIMEOUT_MS,
  HOST_INTERFACE,
  inspectComponent,
  isAllowedComponentImport,
  isAncestorOrEqual,
  isBlockedIp,
  isLoopbackIp,
  normalizeGrant,
  normalizeGuestMountPath,
  normalizeHttpOrigin,
  pathsOverlap,
  validateTaskComponent,
};

const WORKER_URL = new URL('./box-worker.mjs', import.meta.url);
const KIT_ROOT_URL = new URL('..', import.meta.url);
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const SAB_TOTAL_BYTES = 256 * 1024 + 64;
const SAB_DATA_CAPACITY = SAB_TOTAL_BYTES - 16;
const MAX_OPEN_FILES_PER_TRY = 64;
const MAX_HTTP_RESPONSES_PER_TRY = 32;
const MAX_CORE_MODULES = 64;
const MAX_WRITE_CHUNK_BYTES = 1024 * 1024;
const HTTP_METHOD_TOKEN = /^[A-Z][A-Z0-9_-]{0,15}$/;
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// A request target the box sends: a path of printable ASCII (D132).
const REQUEST_TARGET = /^\/[\x21-\x7e]*$/;
const UNVERSIONED_ALLOWED_IMPORT = /^(?:caveat:task\/host|wasi:(?:io|cli|clocks|random|filesystem|sockets|http)\/[a-z][a-z0-9-]*)$/;
const FORBIDDEN_GLUE_PATTERN = /\bfrom\s*['"](?:node:|file:)|\bimport\s*\(|\brequire\s*\(/;
const UTF8_ENCODER = new TextEncoder();
// Keep U+FEFF in the capture. The full byte count and digest include its bytes.
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const HEX_SHA256 = /^[a-f0-9]{64}$/;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_TRY_INPUT_LINE_BYTES = 1024 * 1024;
const VALID_TRY_OUTCOMES = new Set(['returned', 'error', 'timed_out', 'closed']);
const VALID_TRY_OPS = new Set([
  'waiting', 'report', 'clock_wall', 'clock_monotonic', 'random_bytes', 'insecure_seed',
  'http', 'fs_stat', 'fs_readdir', 'fs_open', 'fs_read', 'fs_write', 'fs_close', 'fs_mkdir', 'fs_unlink',
]);

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function canonicalizeJson(value) {
  if (value === null) return null;
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalizeJson(value[key]);
    }
    return out;
  }
  return null;
}

const canonicalJson = value => JSON.stringify(canonicalizeJson(value));

function decodeRecordedBytes(obj, label) {
  if (!isObject(obj)) return { corrupted: `${label}: expected byte capture object` };
  if (obj.bytes_truncated === true) return { unreplayable: `${label} bytes were truncated` };
  if (!Number.isSafeInteger(obj.bytes) || obj.bytes < 0) {
    return { corrupted: `${label}: invalid bytes count` };
  }
  if (obj.bytes === 0) {
    if (obj.sha256 !== undefined && obj.sha256 !== EMPTY_SHA256) {
      return { corrupted: `${label}: sha256 mismatch for empty bytes` };
    }
    if ((obj.utf8 !== undefined && obj.utf8 !== '') || (obj.base64 !== undefined && obj.base64 !== '')) {
      return { corrupted: `${label}: non-empty payload for 0 bytes` };
    }
    return { bytes: Buffer.alloc(0) };
  }
  if (typeof obj.sha256 !== 'string' || !HEX_SHA256.test(obj.sha256)) {
    return { corrupted: `${label}: missing or invalid sha256` };
  }
  let raw;
  if (typeof obj.utf8 === 'string') {
    if (typeof obj.utf8.isWellFormed === 'function' && !obj.utf8.isWellFormed()) {
      return { corrupted: `${label}: invalid utf8` };
    }
    raw = Buffer.from(obj.utf8, 'utf8');
  } else if (typeof obj.base64 === 'string') {
    if (!STRICT_BASE64.test(obj.base64)) return { corrupted: `${label}: invalid base64` };
    raw = Buffer.from(obj.base64, 'base64');
  } else {
    return { corrupted: `${label}: missing utf8 or base64 payload` };
  }
  if (raw.byteLength !== obj.bytes) {
    return { corrupted: `${label}: recorded bytes (${obj.bytes}) != decoded length (${raw.byteLength})` };
  }
  const actualSha = sha256Hex(raw);
  if (actualSha !== obj.sha256) {
    return { corrupted: `${label}: sha256 mismatch (recorded ${obj.sha256} != decoded ${actualSha})` };
  }
  return { bytes: raw };
}

function validateTryRecord(record, lineNum) {
  const fail = msg => { throw new RunnerError('config', `try-inputs line ${lineNum}: ${msg}`); };
  if (!isObject(record)) fail('must be a JSON object');
  if (record.schema !== TRY_INPUTS_SCHEMA) fail(`unsupported schema ${JSON.stringify(record.schema)}`);
  for (const field of ['id', 'series', 'key', 'agent']) {
    if (typeof record[field] !== 'string' || !record[field]) fail(`${field} must be a non-empty string`);
  }
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) fail('revision must be a positive integer');
  if (record.step !== 'perform' && record.step !== 'lookup') fail('step must be perform or lookup');
  if (record.step === 'perform' && (!Number.isSafeInteger(record.attempt) || record.attempt < 1)) {
    fail('perform try must include a positive integer attempt');
  }
  if (record.component_sha256 !== null && record.component_sha256 !== undefined
    && (typeof record.component_sha256 !== 'string' || !HEX_SHA256.test(record.component_sha256))) {
    fail('component_sha256 must be null or a 64-char lowercase hex sha256');
  }
  if (!isObject(record.grant)) fail('grant must be an object');
  if (!Array.isArray(record.grant.http) || !record.grant.http.every(h => typeof h === 'string')) {
    fail('grant.http must be an array of strings');
  }
  if (!Array.isArray(record.grant.dirs) || !record.grant.dirs.every(d => isObject(d)
    && typeof d.guest === 'string' && d.guest.startsWith('/') && (d.mode === 'ro' || d.mode === 'rw'))) {
    fail('grant.dirs must be an array of { guest, mode } entries');
  }
  if (typeof record.grant.clock !== 'boolean' || typeof record.grant.random !== 'boolean') {
    fail('grant.clock and grant.random must be booleans');
  }
  if (!Number.isSafeInteger(record.grant.memory_mb) || record.grant.memory_mb < 1 || record.grant.memory_mb > 4096) {
    fail('grant.memory_mb must be an integer between 1 and 4096');
  }
  if (!isObject(record.request)) fail('request must be an object');
  if (record.request.id !== record.id || record.request.revision !== record.revision || record.request.key !== record.key) {
    fail('request id/revision/key must match the try record');
  }
  if (record.request.value !== null && (typeof record.request.value !== 'number' || !Number.isFinite(record.request.value))) {
    fail('request.value must be null or a finite number');
  }
  if (!Array.isArray(record.request.grounds) || !record.request.grounds.every(g => isObject(g)
    && typeof g.name === 'string'
    && (g.value === null || (typeof g.value === 'number' && Number.isFinite(g.value)))
    && (g.note === null || typeof g.note === 'string'))) {
    fail('request.grounds must be an array of { name, value, note } entries');
  }
  if (!VALID_TRY_OUTCOMES.has(record.outcome)) fail(`unsupported outcome ${JSON.stringify(record.outcome)}`);
  if (Object.hasOwn(record, 'error_code')) {
    if (record.outcome !== 'error') fail('error_code is only allowed when outcome is error');
    if (typeof record.error_code !== 'string' || !VALID_TRY_ERROR_CODES.has(record.error_code)) {
      fail(`unsupported error_code ${JSON.stringify(record.error_code)}`);
    }
  }
  if (Object.hasOwn(record, 'error')) {
    if (record.outcome !== 'error') fail('error is only allowed when outcome is error');
    if (typeof record.error !== 'string' || !record.error) fail('error must be a non-empty string');
    if (Buffer.byteLength(record.error, 'utf8') > MAX_TRY_ERROR_BYTES) {
      fail(`error exceeds ${MAX_TRY_ERROR_BYTES} bytes`);
    }
  }
  if (Object.hasOwn(record, 'error_detail')) {
    if (record.outcome !== 'error') fail('error_detail is only allowed when outcome is error');
    if (typeof record.error_detail !== 'string' || !record.error_detail) fail('error_detail must be a non-empty string');
    if (Buffer.byteLength(record.error_detail, 'utf8') > MAX_TRY_ERROR_BYTES) {
      fail(`error_detail exceeds ${MAX_TRY_ERROR_BYTES} bytes`);
    }
  }
  if (Object.hasOwn(record, 'error_detail_truncated')) {
    if (typeof record.error_detail_truncated !== 'boolean') fail('error_detail_truncated must be a boolean');
    if (!Object.hasOwn(record, 'error_detail')) fail('error_detail_truncated requires error_detail');
  }
  // Read-only compatibility for earlier pre-1.9.0 recordings; new writers never emit error_truncated.
  if (Object.hasOwn(record, 'error_truncated')) {
    if (typeof record.error_truncated !== 'boolean') fail('error_truncated must be a boolean');
    if (!Object.hasOwn(record, 'error')) fail('error_truncated requires error');
  }
  if (typeof record.truncated !== 'boolean') fail('truncated must be a boolean');
  const omitted = Object.hasOwn(record, 'omitted_events') ? record.omitted_events : 0;
  if (!Number.isSafeInteger(omitted) || omitted < 0 || (omitted > 0 && !record.truncated)) {
    fail('omitted_events must be a non-negative integer and requires truncated when positive');
  }
  if (!Array.isArray(record.inputs)) fail('inputs must be an array');
  // Older writers also numbered omitted calls. Only allow strictly increasing
  // gaps covered by the omission count. Such tries never reach replay.
  let previous = 0;
  for (let i = 0; i < record.inputs.length; i++) {
    const entry = record.inputs[i];
    if (!isObject(entry)) fail(`inputs[${i}] must be an object`);
    if (!Number.isSafeInteger(entry.seq) || entry.seq <= previous || entry.seq - (i + 1) > omitted) {
      if (omitted) fail(`inputs[${i}].seq must increase with gaps covered by omitted_events`);
      fail(`inputs[${i}].seq must be ${i + 1}, got ${JSON.stringify(entry.seq)}`);
    }
    previous = entry.seq;
    if (typeof entry.op !== 'string' || !VALID_TRY_OPS.has(entry.op)) {
      fail(`inputs[${i}] has unsupported op ${JSON.stringify(entry.op)}`);
    }
    if (entry.op === 'report') {
      if (typeof entry.event !== 'string') fail(`inputs[${i}].event must be a string`);
      if (entry.outcome !== 'accepted' && entry.outcome !== 'refused') {
        fail(`inputs[${i}].outcome must be accepted or refused`);
      }
      if (entry.payload !== null && !isObject(entry.payload)) {
        fail(`inputs[${i}].payload must be null or a JSON object`);
      }
    }
  }
}

export function parseTryInputs(text) {
  if (typeof text !== 'string') throw new RunnerError('config', 'tryInputs must be a JSONL string');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const lineNum = i + 1;
    const byteLen = Buffer.byteLength(trimmed, 'utf8');
    if (byteLen > MAX_TRY_INPUT_LINE_BYTES) {
      throw new RunnerError('config', `try-inputs line ${lineNum}: line exceeds ${MAX_TRY_INPUT_LINE_BYTES} bytes (${byteLen})`);
    }
    let record;
    try { record = JSON.parse(trimmed); } catch (error) {
      throw new RunnerError('config', `try-inputs line ${lineNum}: invalid JSON (${error.message})`);
    }
    validateTryRecord(record, lineNum);
    parsed.push({ line: lineNum, record });
  }
  return parsed;
}

function inspectTryInputs(record) {
  // Older writers also flagged a clipped HTTP request as a truncated log.
  // Its full length and digest must still match when the component sends it.
  if (record.truncated && (record.omitted_events
    || !record.inputs.some(e => e.op === 'http' && e.request_body?.bytes_truncated === true)
    || record.inputs.some(e => e.bytes_truncated || e.response_body?.bytes_truncated === true))) {
    return { status: 'unreplayable', reason: 'truncated_log', detail: 'try input log was truncated' };
  }
  if (record.outcome !== 'returned' && record.outcome !== 'error') {
    return {
      status: 'unreplayable',
      reason: 'non_deterministic_outcome',
      detail: `try ended with non-deterministic outcome ${record.outcome}`,
    };
  }
  const decoded = new Map();
  let redactedResponseHeaders = false;
  for (const entry of record.inputs) {
    const label = `input seq ${entry.seq} (${entry.op})`;
    if ((entry.op === 'fs_read' && entry.ok === true) || entry.op === 'random_bytes') {
      const res = decodeRecordedBytes(entry, label);
      if (res.unreplayable) return { status: 'unreplayable', reason: 'truncated_input_bytes', detail: res.unreplayable };
      if (res.corrupted) return { status: 'mismatch', reason: 'corrupted_input', detail: res.corrupted };
      decoded.set(entry.seq, res.bytes);
    } else if (entry.op === 'http') {
      if (entry.request_body !== undefined) {
        if (!isObject(entry.request_body)
          || !Number.isSafeInteger(entry.request_body.bytes) || entry.request_body.bytes < 0
          || typeof entry.request_body.sha256 !== 'string' || !HEX_SHA256.test(entry.request_body.sha256)) {
          return { status: 'mismatch', reason: 'corrupted_input', detail: `${label}: invalid request_body digest` };
        }
      }
      if (entry.ok === true) {
        const res = decodeRecordedBytes(entry.response_body, `${label} response_body`);
        if (res.unreplayable) return { status: 'unreplayable', reason: 'truncated_input_bytes', detail: res.unreplayable };
        if (res.corrupted) return { status: 'mismatch', reason: 'corrupted_input', detail: res.corrupted };
        decoded.set(entry.seq, res.bytes);
        if (Array.isArray(entry.response_headers)
          && entry.response_headers.some(pair => Array.isArray(pair) && pair[1] === '[REDACTED]')) {
          redactedResponseHeaders = true;
        }
      }
    } else if (entry.op === 'fs_write' && entry.ok === true) {
      if (!Number.isSafeInteger(entry.written) || entry.written < 0
        || typeof entry.sha256 !== 'string' || !HEX_SHA256.test(entry.sha256)) {
        return { status: 'mismatch', reason: 'corrupted_input', detail: `${label}: invalid written count or sha256` };
      }
    }
  }
  return { status: 'ready', decoded, redactedResponseHeaders };
}

function recordedReportsOf(record) {
  return record.inputs
    .filter(entry => entry.op === 'report')
    .map(entry => ({ event: entry.event, payload: entry.payload, outcome: entry.outcome }));
}

function captureBytes(raw, recorder) {
  const buf = raw instanceof Uint8Array ? raw : Buffer.from(raw ?? 0);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const take = recorder.consumeBytes(buf.byteLength);
  const slice = take < buf.byteLength ? buf.subarray(0, take) : buf;
  const truncated = take < buf.byteLength;
  let hasNul = false;
  for (let i = 0; i < slice.byteLength; i++) {
    if (slice[i] === 0) { hasNul = true; break; }
  }
  if (!hasNul) {
    try {
      const utf8 = UTF8_STRICT_DECODER.decode(slice);
      return { bytes: buf.byteLength, sha256, utf8, ...(truncated ? { bytes_truncated: true } : {}) };
    } catch { /* fall through to base64 */ }
  }
  return {
    bytes: buf.byteLength,
    sha256,
    base64: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'),
    ...(truncated ? { bytes_truncated: true } : {}),
  };
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function canonicalPath(rawPath) {
  const resolved = path.resolve(rawPath);
  try {
    return await realpath(resolved);
  } catch {
    // If the leaf does not exist yet, resolve its deepest existing ancestor so
    // symlinks on parent directories are still canonicalized.
    const tail = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
      try {
        const realParent = await realpath(current);
        return path.join(realParent, ...tail.reverse());
      } catch {
        // Keep walking up.
      }
    }
  }
}

/**
 * Resolves `realpath` on every `grant.dirs` entry and refuses any directory
 * that does not exist, is not a directory, or overlaps any protected path
 * (store directory, `.cav` program, `--tasks` module, `.wasm` components, the
 * installed Caveat package root, or caller-supplied extra paths).
 */
export async function validateProtectedDirs(dirs, protectedPaths = {}) {
  const normalizedDirs = dirs ?? [];
  const kitRoot = await canonicalPath(fileURLToPath(KIT_ROOT_URL));
  const protectedEntries = [{ label: 'the Caveat package directory', path: kitRoot }];

  if (protectedPaths?.store) {
    protectedEntries.push({ label: 'the store directory', path: await canonicalPath(protectedPaths.store) });
  }
  if (protectedPaths?.program) {
    protectedEntries.push({ label: 'the program path', path: await canonicalPath(protectedPaths.program) });
  }
  if (protectedPaths?.tasks) {
    protectedEntries.push({ label: 'the tasks module path', path: await canonicalPath(protectedPaths.tasks) });
  }
  for (const comp of protectedPaths?.components ?? []) {
    if (typeof comp === 'string' && comp) {
      protectedEntries.push({ label: `component path ${comp}`, path: await canonicalPath(comp) });
    }
  }
  for (const extra of protectedPaths?.extra ?? []) {
    if (typeof extra === 'string' && extra) {
      protectedEntries.push({ label: `protected path ${extra}`, path: await canonicalPath(extra) });
    }
  }

  const resolvedDirs = [];
  for (const dir of normalizedDirs) {
    let realDir;
    let info;
    try {
      realDir = await realpath(path.resolve(dir.path));
      info = await stat(realDir);
    } catch (error) {
      throw new RunnerError('config', `grant.dirs path ${dir.path} cannot be resolved: ${error.message}`);
    }
    if (!info.isDirectory()) {
      throw new RunnerError('config', `grant.dirs path ${dir.path} is not a directory`);
    }
    for (const item of protectedEntries) {
      if (pathsOverlap(realDir, item.path, { caseInsensitive: CASE_INSENSITIVE_FS })) {
        throw new RunnerError(
          'config',
          `grant.dirs path ${dir.path} (${realDir}) overlaps ${item.label} (${item.path}) and is refused`,
        );
      }
    }
    resolvedDirs.push(Object.freeze({
      path: dir.path,
      realPath: realDir,
      guest: dir.guest,
      mode: dir.mode,
    }));
  }
  return Object.freeze(resolvedDirs);
}

// ------------------------------------------------------------------ Host-side confined directory operations

function mapFsError(error) {
  const code = error?.code;
  if (code === 'ENOENT') return 'no-entry';
  if (code === 'EEXIST') return 'exist';
  if (code === 'EACCES') return 'access';
  if (code === 'EPERM' || code === 'ELOOP') return 'not-permitted';
  if (code === 'EROFS') return 'read-only';
  if (code === 'EISDIR') return 'is-directory';
  if (code === 'ENOTDIR') return 'not-directory';
  if (code === 'ENOTEMPTY') return 'not-empty';
  if (code === 'EINVAL' || code === 'ENAMETOOLONG') return 'invalid';
  return 'io';
}

function splitCleanRelativePath(relPath) {
  if (typeof relPath !== 'string') return null;
  if (relPath === '' || relPath === '.') return [];
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/') || /^[a-zA-Z]:/.test(relPath)) {
    return null;
  }
  const parts = relPath.split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '.' || part === '..') return null;
  }
  return parts;
}

// Walks every component under rootReal, refusing any symlink whose real target
// escapes rootReal. When `allowMissingLeaf` is true, the final segment may not
// exist yet (for create/mkdir), provided its parent resolves inside rootReal.
async function resolveConfinedPath(rootReal, relPath, { allowMissingLeaf = false } = {}) {
  const parts = splitCleanRelativePath(relPath);
  if (parts === null) return { ok: false, errorCode: 'not-permitted' };
  let current = rootReal;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    const candidate = path.join(current, parts[i]);
    try {
      await lstat(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT' && allowMissingLeaf && isLast) {
        return { ok: true, hostPath: candidate, exists: false };
      }
      return { ok: false, errorCode: mapFsError(error) };
    }
    let resolved;
    try {
      resolved = await realpath(candidate);
    } catch (error) {
      return { ok: false, errorCode: mapFsError(error) };
    }
    if (!isAncestorOrEqual(rootReal, resolved, { caseInsensitive: CASE_INSENSITIVE_FS })) {
      return { ok: false, errorCode: 'not-permitted' };
    }
    current = resolved;
  }
  return { ok: true, hostPath: current, exists: true };
}

// The path `fsStat` examines. Without `noFollow` every segment is followed
// and must stay inside rootReal. With it, the last segment is examined itself:
// its parent must resolve inside rootReal, and a symbolic link there is
// reported as a link, whatever it points at (D118). wasi-libc reads every
// directory entry this way.
async function resolveStatTarget(rootReal, relPath, noFollow) {
  if (!noFollow) {
    const resolved = await resolveConfinedPath(rootReal, relPath);
    return resolved.ok ? { ok: true, hostPath: resolved.hostPath, noFollow: false } : resolved;
  }
  const parts = splitCleanRelativePath(relPath);
  if (parts === null) return { ok: false, errorCode: 'not-permitted' };
  if (parts.length === 0) return { ok: true, hostPath: rootReal, noFollow: false };
  const parent = await resolveConfinedPath(rootReal, parts.slice(0, -1).join('/'));
  if (!parent.ok) return parent;
  return { ok: true, hostPath: path.join(parent.hostPath, parts.at(-1)), noFollow: true };
}

// ------------------------------------------------------------------ Host-side allowlisted HTTP

function sanitizeHeaders(rawHeaders, hostHeader) {
  const clean = {};
  for (const [rawKey, rawVal] of rawHeaders ?? []) {
    const key = String(rawKey).trim();
    const val = String(rawVal);
    if (!HEADER_NAME_TOKEN.test(key)) {
      return { ok: false, errorTag: 'HTTP-request-header-section-size' };
    }
    if (/[\r\n\0]/.test(val)) {
      return { ok: false, errorTag: 'HTTP-request-header-section-size' };
    }
    const lower = key.toLowerCase();
    // Never let guest override Host or inject hop-by-hop smuggling headers.
    if (lower === 'host' || lower === 'connection' || lower === 'transfer-encoding' || lower === 'keep-alive' || lower === 'proxy-authorization') {
      continue;
    }
    clean[lower] = clean[lower] === undefined ? val : `${clean[lower]}, ${val}`;
  }
  clean.host = hostHeader;
  return { ok: true, headers: clean };
}

/**
 * Executes one outbound HTTP/HTTPS request strictly under `grant`:
 * - Exact origin allowlist match (`protocol`, `hostname`, `port`).
 * - Single host DNS resolution with private/loopback/metadata IP blocking and
 *   direct connect to the verified pinned IP (TLS SNI pinned to allowed host).
 * - Never automatically follows 3xx redirects.
 * - Enforces `grant.maxHttpBytes` on both request and response bodies.
 * - Immediately destroys the socket when `signal` aborts.
 */
export async function executeGrantedHttp(request, grant, { signal = undefined, lookupFn = dns.lookup } = {}) {
  if (signal?.aborted) {
    return { ok: false, errorTag: 'connection-terminated' };
  }
  if (!grant.http?.length) {
    return { ok: false, errorTag: 'HTTP-request-denied' };
  }

  let parsed;
  try {
    parsed = new URL(String(request?.url ?? ''));
  } catch {
    return { ok: false, errorTag: 'HTTP-request-URI-invalid' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, errorTag: 'HTTP-request-denied' };
  }
  const protocol = parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') {
    return { ok: false, errorTag: 'HTTP-request-denied' };
  }
  const rawHost = parsed.hostname.toLowerCase();
  const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const defaultPort = protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;

  const allowed = grant.http.find(
    origin => origin.protocol === protocol && origin.hostname === hostname && origin.port === port,
  );
  if (!allowed) {
    return { ok: false, errorTag: 'HTTP-request-denied' };
  }

  const method = String(request?.method ?? 'GET').toUpperCase();
  if (!HTTP_METHOD_TOKEN.test(method)) {
    return { ok: false, errorTag: 'HTTP-request-method-invalid' };
  }

  const body = request?.body instanceof Uint8Array
    ? request.body
    : (request?.body ? new Uint8Array(request.body) : new Uint8Array(0));
  if (body.byteLength > grant.maxHttpBytes) {
    return { ok: false, errorTag: 'HTTP-request-body-size' };
  }

  const sanitized = sanitizeHeaders(request?.headers ?? [], allowed.hostHeader);
  if (!sanitized.ok) return sanitized;
  if (body.byteLength > 0) {
    sanitized.headers['content-length'] = String(body.byteLength);
  }

  // Resolve DNS once and validate every resolved IP before connecting.
  let pinnedIp;
  let pinnedFamily;
  if (allowed.loopbackHttp) {
    if (!grant.allowLoopbackHttp || !isLoopbackIp(allowed.hostname)) {
      return { ok: false, errorTag: 'destination-IP-prohibited' };
    }
    pinnedIp = allowed.hostname;
    pinnedFamily = allowed.hostname.includes(':') ? 6 : 4;
  } else {
    const literalFamily = net.isIP(allowed.hostname);
    if (literalFamily !== 0) {
      if (isBlockedIp(allowed.hostname) && !(grant.allowLoopbackHttp && isLoopbackIp(allowed.hostname))) {
        return { ok: false, errorTag: 'destination-IP-prohibited' };
      }
      pinnedIp = allowed.hostname;
      pinnedFamily = literalFamily;
    } else {
      let addresses;
      try {
        addresses = await lookupFn(allowed.hostname, { all: true, verbatim: true });
      } catch {
        return { ok: false, errorTag: 'DNS-error' };
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        return { ok: false, errorTag: 'DNS-error' };
      }
      for (const entry of addresses) {
        if (!entry?.address || isBlockedIp(entry.address)) {
          return { ok: false, errorTag: 'destination-IP-prohibited' };
        }
      }
      pinnedIp = addresses[0].address;
      pinnedFamily = addresses[0].family || (pinnedIp.includes(':') ? 6 : 4);
    }
  }

  if (signal?.aborted) {
    return { ok: false, errorTag: 'connection-terminated' };
  }

  // The box sends the request target as the task set it (D132); without one,
  // the URL's own path and query are used.
  let target = `${parsed.pathname}${parsed.search}`;
  if (request?.path !== undefined && request?.path !== null) {
    target = String(request.path);
    if (!REQUEST_TARGET.test(target)) return { ok: false, errorTag: 'HTTP-request-URI-invalid' };
  }

  const transport = protocol === 'https:' ? https : http;
  const reqOptions = {
    host: pinnedIp,
    family: pinnedFamily,
    port: allowed.port,
    method,
    path: target,
    headers: sanitized.headers,
    ...(protocol === 'https:' ? { servername: allowed.hostname } : {}),
  };

  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const req = transport.request(reqOptions, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > grant.maxHttpBytes) {
          req.destroy();
          res.destroy();
          finish({ ok: false, errorTag: 'HTTP-response-body-size' });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const respHeaders = [];
        for (let i = 0; i < (res.rawHeaders?.length ?? 0); i += 2) {
          respHeaders.push([res.rawHeaders[i], res.rawHeaders[i + 1] ?? '']);
        }
        finish({
          ok: true,
          status: res.statusCode ?? 0,
          headers: respHeaders,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', () => {
        finish({ ok: false, errorTag: 'connection-terminated' });
      });
    });

    const onAbort = () => {
      req.destroy();
      finish({ ok: false, errorTag: 'connection-terminated' });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', error => {
      const code = error?.code;
      if (code === 'ECONNREFUSED') finish({ ok: false, errorTag: 'connection-refused' });
      else if (code === 'ETIMEDOUT') finish({ ok: false, errorTag: 'connection-timeout' });
      else finish({ ok: false, errorTag: 'connection-terminated' });
    });

    if (body.byteLength > 0) req.write(body);
    req.end();
  });
}

// ------------------------------------------------------------------ Transpile normalization

function normalizeTranspiledFiles(files) {
  const entries = [];
  if (files instanceof Map) {
    for (const [name, content] of files.entries()) entries.push([String(name), content]);
  } else if (Array.isArray(files)) {
    for (const pair of files) {
      if (!Array.isArray(pair) || pair.length < 2) {
        throw new RunnerError('config', 'jco.transpile returned malformed files array');
      }
      entries.push([String(pair[0]), pair[1]]);
    }
  } else if (isObject(files)) {
    for (const [name, content] of Object.entries(files)) entries.push([String(name), content]);
  } else {
    throw new RunnerError('config', 'jco.transpile did not return a files collection');
  }

  let entrySource = null;
  const coreModules = {};
  let totalBytes = 0;
  let coreCount = 0;

  for (const [rawName, rawContent] of entries) {
    const cleanName = rawName.replaceAll('\\', '/').replace(/^\.\//, '');
    const bytes = rawContent instanceof Uint8Array
      ? rawContent
      : (typeof rawContent === 'string' ? UTF8_ENCODER.encode(rawContent) : new Uint8Array(rawContent));
    totalBytes += bytes.byteLength;
    if (cleanName.endsWith('.wasm')) {
      coreCount += 1;
      if (coreCount > MAX_CORE_MODULES) {
        throw new RunnerError('config', `transpiled component exceeds ${MAX_CORE_MODULES} core Wasm modules`);
      }
      coreModules[cleanName] = bytes;
    } else if ((cleanName === 'task.js' || cleanName === 'task.mjs' || (!entrySource && (cleanName.endsWith('.js') || cleanName.endsWith('.mjs'))))) {
      entrySource = typeof rawContent === 'string' ? rawContent : Buffer.from(bytes).toString('utf8');
    }
  }
  if (!entrySource) {
    throw new RunnerError('config', 'jco.transpile produced no entry JavaScript module');
  }
  if (FORBIDDEN_GLUE_PATTERN.test(entrySource)) {
    throw new RunnerError('config', 'transpiled component glue references disallowed Node host APIs');
  }
  return { entrySource, coreModules, totalBytes };
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new RunnerError('config', `${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ SharedArrayBuffer reply helper

function writeSabReply(ctrl, data, meta, bin = null) {
  const metaBytes = UTF8_ENCODER.encode(JSON.stringify(meta));
  const binBytes = bin instanceof Uint8Array ? bin : new Uint8Array(0);
  if (metaBytes.byteLength + binBytes.byteLength > SAB_DATA_CAPACITY) {
    const errBytes = UTF8_ENCODER.encode(JSON.stringify({ ok: false, errorCode: 'io', errorTag: 'HTTP-response-body-size', message: 'bridge frame overflow' }));
    data.set(errBytes, 0);
    Atomics.store(ctrl, 1, errBytes.byteLength);
    Atomics.store(ctrl, 2, 0);
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0);
    return;
  }
  data.set(metaBytes, 0);
  if (binBytes.byteLength > 0) data.set(binBytes, metaBytes.byteLength);
  Atomics.store(ctrl, 1, metaBytes.byteLength);
  Atomics.store(ctrl, 2, binBytes.byteLength);
  Atomics.store(ctrl, 0, 1);
  Atomics.notify(ctrl, 0);
}

// ------------------------------------------------------------------ createJcoBox

/**
 * Creates a Step 3 capability-boxed WebAssembly task engine backed by a
 * caller-supplied `@bytecodealliance/jco` module and Node Worker threads.
 * `caveat-lang` itself carries zero npm dependencies; callers install and pass
 * `{ jco }` explicitly.
 */
export function createJcoBox({
  jco,
  maxComponentBytes = DEFAULT_MAX_COMPONENT_BYTES,
  maxReportBytes = DEFAULT_MAX_REPORT_BYTES,
  prepareTimeout = DEFAULT_PREPARE_TIMEOUT_MS,
  lookupFn = dns.lookup,
} = {}) {
  if (!jco || typeof jco.transpile !== 'function') {
    throw new RunnerError('config', 'createJcoBox requires { jco } with a transpile() function (from @bytecodealliance/jco)');
  }
  if (!Number.isSafeInteger(maxComponentBytes) || maxComponentBytes < 8) {
    throw new RunnerError('config', 'maxComponentBytes must be an integer >= 8');
  }
  if (!Number.isSafeInteger(maxReportBytes) || maxReportBytes < 64) {
    throw new RunnerError('config', 'maxReportBytes must be an integer >= 64');
  }
  if (typeof prepareTimeout !== 'number' || !Number.isFinite(prepareTimeout) || prepareTimeout <= 0) {
    throw new RunnerError('config', 'prepareTimeout must be a positive finite number');
  }
  if (typeof lookupFn !== 'function') {
    throw new RunnerError('config', 'lookupFn must be a function');
  }

  async function loadAndTranspile(agent, component) {
    let bytes;
    let componentPath = null;
    if (typeof component === 'string') {
      if (!component.trim()) {
        throw new RunnerError('config', `task ${agent} component path must be a non-empty string`);
      }
      let info;
      try {
        info = await stat(component);
      } catch (error) {
        throw new RunnerError('config', `cannot read component ${component}: ${error.message}`);
      }
      if (!info.isFile()) {
        throw new RunnerError('config', `component ${component} is not a regular file`);
      }
      if (info.size > maxComponentBytes) {
        throw new RunnerError(
          'config',
          `component ${component} (${info.size} bytes) exceeds maxComponentBytes (${maxComponentBytes} bytes)`,
        );
      }
      try {
        bytes = new Uint8Array(await readFile(component));
      } catch (error) {
        throw new RunnerError('config', `cannot read component ${component}: ${error.message}`);
      }
      componentPath = component;
    } else if (component instanceof Uint8Array) {
      bytes = component;
    } else if (component instanceof ArrayBuffer) {
      bytes = new Uint8Array(component);
    } else {
      throw new RunnerError('config', `task ${agent} component must be a .wasm file path or Uint8Array`);
    }

    // 1. Validate component header, imports and exports BEFORE calling jco.
    const inspection = validateTaskComponent(bytes, { maxComponentBytes });
    const componentSha256 = sha256Hex(bytes);

    // 2. Transpile with jco under startup timeout and output size cap.
    let transpiled;
    try {
      transpiled = await withTimeout(
        Promise.resolve().then(() => jco.transpile(bytes, {
          name: 'task',
          // Synchronous instantiation takes only the worker's in-memory loader.
          // Jco's async glue includes a dynamic filesystem-import fallback.
          instantiation: 'sync',
          nodejsCompat: false,
          base64Cutoff: 0,
          emitTypescriptDeclarations: false,
        })),
        prepareTimeout,
        `transpiling component for ${agent}`,
      );
    } catch (error) {
      if (error instanceof RunnerError) throw error;
      throw new RunnerError('config', `failed to transpile component for ${agent}: ${error?.message ?? error}`);
    }

    if (Array.isArray(transpiled?.imports)) {
      for (const imp of transpiled.imports) {
        const name = typeof imp === 'string' ? imp : imp?.name;
        if (typeof name === 'string' && !isAllowedComponentImport(name) && !UNVERSIONED_ALLOWED_IMPORT.test(name)) {
          throw new RunnerError('config', `transpiled component imports disallowed interface ${name}`);
        }
      }
    }

    const { entrySource, coreModules, totalBytes } = normalizeTranspiledFiles(transpiled?.files);
    if (totalBytes > maxComponentBytes * 4) {
      throw new RunnerError(
        'config',
        `transpiled component output (${totalBytes} bytes) exceeds size budget (${maxComponentBytes * 4} bytes)`,
      );
    }
    return { componentPath, inspection, componentSha256, entrySource, coreModules };
  }

  return Object.freeze({
    engine: 'jco',

    async prepareReplay({ agent, component }) {
      const { inspection, componentSha256, entrySource, coreModules } = await loadAndTranspile(agent, component);

      async function runReplay(record, { decodedInputs, timeout = 30_000, signal = undefined } = {}) {
        if (signal?.aborted) {
          throw new RunnerError('aborted', 'offline replay was aborted');
        }
        const replayGrant = Object.freeze({
          http: record.grant.http,
          dirs: record.grant.dirs.map(d => ({ guest: d.guest, mode: d.mode })),
          clock: record.grant.clock,
          random: record.grant.random,
          memoryMb: record.grant.memory_mb,
          maxHttpBytes: DEFAULT_MAX_HTTP_BYTES,
          allowLoopbackHttp: false,
        });

        const sab = new SharedArrayBuffer(SAB_TOTAL_BYTES);
        const ctrl = new Int32Array(sab, 0, 4);
        const data = new Uint8Array(sab, 16);
        const { port1: hostPort, port2: workerPort } = new MessageChannel();

        const virtualFds = new Map(); // fd -> { dir, path }
        const httpResponses = new Map(); // responseId -> { body, offset }
        const replayedReports = [];
        let cursor = 0;
        let nextResponseId = 1;
        let mismatch = null;
        let timedOut = false;
        let aborted = false;
        let terminated = false;

        const worker = new Worker(WORKER_URL, {
          workerData: {
            caveatBoxWorker: true,
            entrySource,
            coreModules,
            grant: replayGrant,
            mode: record.step,
            request: {
              id: record.request.id,
              revision: record.request.revision,
              key: record.request.key,
              value: record.request.value,
              grounds: record.request.grounds,
            },
            sab,
            port: workerPort,
            maxReportBytes,
            recordTryInputs: true,
          },
          transferList: [workerPort],
          resourceLimits: {
            maxOldGenerationSizeMb: Math.max(32, replayGrant.memoryMb + 32),
            maxYoungGenerationSizeMb: 16,
          },
        });

        const abortWorker = () => {
          if (terminated) return;
          terminated = true;
          Atomics.store(ctrl, 0, 2);
          Atomics.notify(ctrl, 0);
          worker.terminate().catch(() => {});
        };

        const diverge = (reason, detail) => {
          if (!mismatch) mismatch = { reason, detail };
          abortWorker();
        };

        const nextEntry = expectedOp => {
          if (cursor >= record.inputs.length) {
            diverge('call_mismatch', `extra call ${expectedOp} after all ${record.inputs.length} recorded inputs`);
            return null;
          }
          const entry = record.inputs[cursor++];
          if (entry.op !== expectedOp) {
            diverge('call_mismatch', `at seq ${entry.seq}: recorded op ${entry.op} != replayed op ${expectedOp}`);
            return null;
          }
          return entry;
        };

        const checkDirPath = (entry, dirIndex, relPath) => {
          const dir = replayGrant.dirs[dirIndex];
          const guestDir = dir ? dir.guest : null;
          const actualPath = String(relPath ?? '');
          if (entry.dir !== guestDir || entry.path !== actualPath) {
            diverge(
              'call_mismatch',
              `at seq ${entry.seq} (${entry.op}): recorded (${entry.dir}, ${entry.path}) != replayed (${guestDir}, ${actualPath})`,
            );
            return false;
          }
          return true;
        };

        function handleReplayRpc(msg) {
          if (terminated) {
            Atomics.store(ctrl, 0, 2);
            Atomics.notify(ctrl, 0);
            return;
          }
          const { op } = msg;

          if (op === 'httpDropBody') {
            httpResponses.delete(msg.responseId);
            writeSabReply(ctrl, data, { ok: true });
            return;
          }
          if (op === 'httpReadBody') {
            const resp = httpResponses.get(msg.responseId);
            if (!resp) {
              writeSabReply(ctrl, data, { ok: false, message: 'invalid HTTP response handle' });
              return;
            }
            const want = Math.max(0, Math.min(Number(msg.maxBytes ?? 65536), 196608));
            const remaining = resp.body.length - resp.offset;
            if (remaining <= 0) {
              httpResponses.delete(msg.responseId);
              writeSabReply(ctrl, data, { ok: true, eof: true });
              return;
            }
            const take = Math.min(want, remaining);
            const slice = resp.body.subarray(resp.offset, resp.offset + take);
            resp.offset += take;
            const eof = resp.offset >= resp.body.length;
            if (eof) httpResponses.delete(msg.responseId);
            writeSabReply(ctrl, data, { ok: true, eof }, slice);
            return;
          }

          if (op === 'waiting') {
            const entry = nextEntry('waiting');
            if (!entry) return;
            writeSabReply(ctrl, data, { waiting: Boolean(entry.result) });
            return;
          }

          if (op === 'report') {
            let actualPayload = null;
            try {
              const parsed = JSON.parse(msg.payloadJson);
              if (isObject(parsed)) {
                actualPayload = Object.hasOwn(parsed, 'revision') ? parsed : { ...parsed, revision: record.request.revision };
              }
            } catch { /* null payload matches live malformed JSON recording */ }
            const entry = nextEntry('report');
            if (!entry) {
              replayedReports.push({ event: msg.event, payload: actualPayload, outcome: 'refused' });
              return;
            }
            replayedReports.push({ event: msg.event, payload: actualPayload, outcome: entry.outcome });
            if (msg.event !== entry.event || canonicalJson(actualPayload) !== canonicalJson(entry.payload)) {
              diverge(
                'report_mismatch',
                `at seq ${entry.seq} (report): recorded ${entry.event} ${canonicalJson(entry.payload)} != replayed ${msg.event} ${canonicalJson(actualPayload)}`,
              );
              return;
            }
            if (entry.outcome === 'accepted') writeSabReply(ctrl, data, { tag: 'accepted' });
            else writeSabReply(ctrl, data, { tag: 'refused', val: entry.rejection ?? { origin: 'input', code: 'payload_invalid', message: 'refused' } });
            return;
          }

          if (op === 'clockWall') {
            if (!replayGrant.clock) { writeSabReply(ctrl, data, { seconds: '0', nanoseconds: 0 }); return; }
            const entry = nextEntry('clock_wall');
            if (!entry) return;
            writeSabReply(ctrl, data, { seconds: String(entry.seconds), nanoseconds: entry.nanoseconds });
            return;
          }

          if (op === 'clockMonotonic') {
            if (!replayGrant.clock) { writeSabReply(ctrl, data, { nanoseconds: '0' }); return; }
            const entry = nextEntry('clock_monotonic');
            if (!entry) return;
            writeSabReply(ctrl, data, { nanoseconds: String(entry.nanoseconds) });
            return;
          }

          if (op === 'randomBytes') {
            if (!replayGrant.random) { writeSabReply(ctrl, data, { ok: false, errorCode: 'not-permitted' }); return; }
            const entry = nextEntry('random_bytes');
            if (!entry) return;
            const len = Math.max(0, Math.min(Number(msg.length ?? 0), 65536));
            if (len !== entry.bytes) {
              diverge('call_mismatch', `at seq ${entry.seq} (random_bytes): recorded length ${entry.bytes} != replayed ${len}`);
              return;
            }
            writeSabReply(ctrl, data, { ok: true }, decodedInputs.get(entry.seq));
            return;
          }

          if (op === 'insecureSeed') {
            if (!replayGrant.random) { writeSabReply(ctrl, data, { low: '0', high: '0' }); return; }
            const entry = nextEntry('insecure_seed');
            if (!entry) return;
            writeSabReply(ctrl, data, { low: String(entry.low), high: String(entry.high) });
            return;
          }

          if (op === 'httpRequest') {
            const entry = nextEntry('http');
            if (!entry) return;
            const method = String(msg.method ?? 'GET');
            const fullUrl = recordedHttpUrl(msg.url, msg.path);
            if (method !== entry.method || fullUrl !== entry.url) {
              diverge('call_mismatch', `at seq ${entry.seq} (http): recorded ${entry.method} ${entry.url} != replayed ${method} ${fullUrl}`);
              return;
            }
            if (entry.request_headers !== undefined) {
              const reqHeaders = redactHeaders(msg.headers);
              if (canonicalJson(reqHeaders) !== canonicalJson(entry.request_headers)) {
                diverge('call_mismatch', `at seq ${entry.seq} (http): request headers differed`);
                return;
              }
            }
            const reqBody = msg.body instanceof Uint8Array ? msg.body : (msg.body ? Buffer.from(msg.body) : Buffer.alloc(0));
            if (entry.request_body !== undefined) {
              const bodySha = sha256Hex(reqBody);
              if (reqBody.byteLength !== entry.request_body.bytes || bodySha !== entry.request_body.sha256) {
                diverge('call_mismatch', `at seq ${entry.seq} (http): request body differed`);
                return;
              }
            } else if (entry.ok === true && reqBody.byteLength > 0) {
              diverge('call_mismatch', `at seq ${entry.seq} (http): unexpected request body (${reqBody.byteLength} bytes)`);
              return;
            }
            if (!entry.ok) {
              writeSabReply(ctrl, data, { ok: false, errorTag: entry.error ?? 'HTTP-request-denied' });
              return;
            }
            const responseId = nextResponseId++;
            httpResponses.set(responseId, { body: decodedInputs.get(entry.seq) ?? Buffer.alloc(0), offset: 0 });
            writeSabReply(ctrl, data, {
              ok: true,
              responseId,
              status: entry.status,
              headers: entry.response_headers ?? [],
            });
            return;
          }

          if (op === 'fsStat') {
            const entry = nextEntry('fs_stat');
            if (!entry || !checkDirPath(entry, msg.dirIndex, msg.relPath)) return;
            if (entry.ok) writeSabReply(ctrl, data, { ok: true, type: entry.type, size: entry.size });
            else writeSabReply(ctrl, data, { ok: false, errorCode: entry.error });
            return;
          }

          if (op === 'fsReaddir') {
            const entry = nextEntry('fs_readdir');
            if (!entry || !checkDirPath(entry, msg.dirIndex, msg.relPath)) return;
            if (entry.ok) writeSabReply(ctrl, data, { ok: true, entries: entry.entries });
            else writeSabReply(ctrl, data, { ok: false, errorCode: entry.error });
            return;
          }

          if (op === 'fsOpen') {
            const entry = nextEntry('fs_open');
            if (!entry || !checkDirPath(entry, msg.dirIndex, msg.relPath)) return;
            const openMode = (msg.write || msg.create || msg.truncate || msg.exclusive) ? 'rw' : 'r';
            if (entry.mode !== openMode) {
              diverge('call_mismatch', `at seq ${entry.seq} (fs_open): recorded mode ${entry.mode} != replayed ${openMode}`);
              return;
            }
            if (!entry.ok) { writeSabReply(ctrl, data, { ok: false, errorCode: entry.error }); return; }
            if (entry.is_dir) { writeSabReply(ctrl, data, { ok: true, isDir: true, fd: null }); return; }
            virtualFds.set(entry.fd, { dir: entry.dir, path: entry.path });
            writeSabReply(ctrl, data, { ok: true, isDir: false, fd: entry.fd });
            return;
          }

          if (op === 'fsRead') {
            const entry = nextEntry('fs_read');
            if (!entry) return;
            const item = virtualFds.get(msg.fd);
            const offset = Math.max(0, Number(msg.offset ?? 0));
            if (!item) {
              if (entry.ok || entry.fd !== msg.fd) {
                diverge('call_mismatch', `at seq ${entry.seq} (fs_read): bad descriptor ${msg.fd}`);
                return;
              }
              writeSabReply(ctrl, data, { ok: false, errorCode: entry.error });
              return;
            }
            if (entry.dir !== item.dir || entry.path !== item.path || entry.offset !== offset) {
              diverge(
                'call_mismatch',
                `at seq ${entry.seq} (fs_read): recorded (${entry.dir}, ${entry.path}, @${entry.offset}) != replayed (${item.dir}, ${item.path}, @${offset})`,
              );
              return;
            }
            if (!entry.ok) { writeSabReply(ctrl, data, { ok: false, errorCode: entry.error }); return; }
            const buf = decodedInputs.get(entry.seq) ?? Buffer.alloc(0);
            const maxLen = Math.max(0, Math.min(Number(msg.length ?? 65536), 196608));
            if (maxLen < buf.byteLength) {
              diverge('call_mismatch', `at seq ${entry.seq} (fs_read): requested length ${maxLen} < recorded bytes ${buf.byteLength}`);
              return;
            }
            writeSabReply(ctrl, data, { ok: true, eof: Boolean(entry.eof) }, buf);
            return;
          }

          if (op === 'fsWrite') {
            const entry = nextEntry('fs_write');
            if (!entry) return;
            const item = virtualFds.get(msg.fd);
            const offset = Math.max(0, Number(msg.offset ?? 0));
            if (!item) {
              if (entry.ok || entry.fd !== msg.fd) {
                diverge('call_mismatch', `at seq ${entry.seq} (fs_write): bad descriptor ${msg.fd}`);
                return;
              }
              writeSabReply(ctrl, data, { ok: false, errorCode: entry.error });
              return;
            }
            if (entry.dir !== item.dir || entry.path !== item.path || entry.offset !== offset) {
              diverge(
                'call_mismatch',
                `at seq ${entry.seq} (fs_write): recorded (${entry.dir}, ${entry.path}, @${entry.offset}) != replayed (${item.dir}, ${item.path}, @${offset})`,
              );
              return;
            }
            if (!entry.ok) { writeSabReply(ctrl, data, { ok: false, errorCode: entry.error }); return; }
            const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes ?? 0);
            if (bytes.byteLength < entry.written || sha256Hex(bytes.subarray(0, entry.written)) !== entry.sha256) {
              diverge('call_mismatch', `at seq ${entry.seq} (fs_write): written bytes differed`);
              return;
            }
            writeSabReply(ctrl, data, { ok: true, written: entry.written });
            return;
          }

          if (op === 'fsClose') {
            const entry = nextEntry('fs_close');
            if (!entry) return;
            if (entry.fd !== msg.fd) {
              diverge('call_mismatch', `at seq ${entry.seq} (fs_close): recorded fd ${entry.fd} != replayed ${msg.fd}`);
              return;
            }
            virtualFds.delete(msg.fd);
            writeSabReply(ctrl, data, { ok: true });
            return;
          }

          if (op === 'fsMkdir' || op === 'fsUnlink') {
            const expectedOp = op === 'fsMkdir' ? 'fs_mkdir' : 'fs_unlink';
            const entry = nextEntry(expectedOp);
            if (!entry || !checkDirPath(entry, msg.dirIndex, msg.relPath)) return;
            if (entry.ok) writeSabReply(ctrl, data, { ok: true });
            else writeSabReply(ctrl, data, { ok: false, errorCode: entry.error });
            return;
          }

          diverge('call_mismatch', `unsupported replay op ${op}`);
        }

        hostPort.on('message', msg => {
          try { handleReplayRpc(msg); } catch (error) {
            diverge('call_mismatch', String(error?.message ?? error));
          }
        });

        const timer = setTimeout(() => { timedOut = true; abortWorker(); }, timeout);
        const onSignalAbort = () => { aborted = true; abortWorker(); };
        signal?.addEventListener('abort', onSignalAbort, { once: true });

        let failure = null;
        try {
          await new Promise(resolve => {
            let done = false;
            let ended = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            worker.once('message', message => {
              ended = true;
              if (typeof message?.error === 'string') failure = message.error;
              worker.terminate().catch(() => {}).finally(finish);
            });
            worker.once('error', error => {
              if (!ended) failure ??= String(error?.message ?? error);
              finish();
            });
            worker.once('exit', code => {
              if (!ended && !terminated) failure ??= `the box worker stopped (exit code ${code}) before the try ended`;
              finish();
            });
          });
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onSignalAbort);
          terminated = true;
          Atomics.store(ctrl, 0, 2);
          Atomics.notify(ctrl, 0);
          try { hostPort.close(); } catch { /* ignore */ }
          httpResponses.clear();
          virtualFds.clear();
          try { await worker.terminate(); } catch { /* ignore */ }
        }

        if (mismatch) {
          return {
            status: 'mismatch',
            reason: mismatch.reason,
            detail: mismatch.detail,
            replayedOutcome: null,
            inputsReplayed: cursor,
            replayedReports,
          };
        }
        if (timedOut) {
          const timeoutMs = Math.round(timeout);
          return {
            status: 'mismatch',
            reason: 'replay_timeout',
            detail: `offline replay timed out after ${timeoutMs}ms`,
            replayedOutcome: 'timed_out',
            inputsReplayed: cursor,
            replayedReports,
          };
        }
        if (aborted) {
          throw new RunnerError('aborted', 'offline replay was aborted');
        }
        const replayedOutcome = failure === null ? 'returned' : 'error';
        if (replayedOutcome !== record.outcome) {
          return {
            status: 'mismatch',
            reason: 'outcome_mismatch',
            detail: `recorded outcome ${record.outcome} != replayed outcome ${replayedOutcome}${failure ? ` (${failure})` : ''}`,
            replayedOutcome,
            inputsReplayed: cursor,
            replayedReports,
          };
        }
        if (cursor < record.inputs.length) {
          return {
            status: 'mismatch',
            reason: 'unconsumed_inputs',
            detail: `replay ended after ${cursor}/${record.inputs.length} recorded inputs (next: seq ${record.inputs[cursor].seq} ${record.inputs[cursor].op})`,
            replayedOutcome,
            inputsReplayed: cursor,
            replayedReports,
          };
        }
        return {
          status: 'verified',
          replayedOutcome,
          inputsReplayed: cursor,
          replayedReports,
        };
      }

      return Object.freeze({
        agent,
        inspection,
        componentSha256,
        runReplay,
        dispose() {},
      });
    },

    async prepareTask({ agent, answers, component, grant, protectedPaths = {} }) {
      const { componentPath, inspection, componentSha256, entrySource, coreModules } = await loadAndTranspile(agent, component);
      const componentPaths = [...(protectedPaths?.components ?? []), ...(componentPath ? [componentPath] : [])];

      // Validate grant shape, origins and protected-path exclusions.
      const normalizedGrant = normalizeGrant(grant);
      const resolvedDirs = await validateProtectedDirs(normalizedGrant.dirs, {
        ...protectedPaths,
        components: componentPaths,
      });

      const workerGrant = Object.freeze({
        http: normalizedGrant.http,
        dirs: resolvedDirs.map(d => ({ guest: d.guest, mode: d.mode })),
        clock: normalizedGrant.clock,
        random: normalizedGrant.random,
        memoryMb: normalizedGrant.memoryMb,
        maxHttpBytes: normalizedGrant.maxHttpBytes,
        allowLoopbackHttp: normalizedGrant.allowLoopbackHttp,
      });

      async function runBoxed(mode, request, hooks) {
        if (hooks.signal?.aborted) return;

        const recorder = hooks.tryRecorder ?? null;
        const sab = new SharedArrayBuffer(SAB_TOTAL_BYTES);
        const ctrl = new Int32Array(sab, 0, 4);
        const data = new Uint8Array(sab, 16);
        const { port1: hostPort, port2: workerPort } = new MessageChannel();

        const tryAbort = new AbortController();
        const openFiles = new Map(); // fd -> { handle, mode, guestDir, relPath }
        const httpResponses = new Map(); // responseId -> { body: Buffer, offset: number }
        let nextFd = 1;
        let nextResponseId = 1;
        let terminated = false;

        const worker = new Worker(WORKER_URL, {
          workerData: {
            caveatBoxWorker: true,
            entrySource,
            coreModules,
            grant: workerGrant,
            mode,
            request: {
              id: request.id,
              revision: request.revision,
              key: request.key,
              value: request.value,
              grounds: request.grounds,
            },
            sab,
            port: workerPort,
            maxReportBytes,
            recordTryInputs: recorder !== null,
          },
          transferList: [workerPort],
          resourceLimits: {
            maxOldGenerationSizeMb: Math.max(32, normalizedGrant.memoryMb + 32),
            maxYoungGenerationSizeMb: 16,
          },
        });

        const abortWorker = () => {
          if (terminated) return;
          terminated = true;
          if (!tryAbort.signal.aborted) tryAbort.abort();
          Atomics.store(ctrl, 0, 2);
          Atomics.notify(ctrl, 0);
          worker.terminate().catch(() => {});
        };

        hooks.signal?.addEventListener('abort', abortWorker, { once: true });

        async function handleRpc(msg) {
          if (terminated || tryAbort.signal.aborted) {
            Atomics.store(ctrl, 0, 2);
            Atomics.notify(ctrl, 0);
            return;
          }
          const { op } = msg;

          if (op === 'waiting') {
            const waiting = Boolean(hooks.waiting());
            if (recorder) recorder.record({ op: 'waiting', result: waiting });
            writeSabReply(ctrl, data, { waiting });
            return;
          }

          if (op === 'report') {
            let parsed;
            try {
              parsed = JSON.parse(msg.payloadJson);
            } catch {
              const rejection = { origin: 'input', code: 'payload_invalid', message: 'payload-json is not valid JSON' };
              if (recorder) recorder.record({ op: 'report', event: msg.event, payload: null, outcome: 'refused', rejection });
              writeSabReply(ctrl, data, { tag: 'refused', val: rejection });
              return;
            }
            if (!isObject(parsed)) {
              const rejection = { origin: 'input', code: 'payload_invalid', message: 'payload-json must be a JSON object' };
              if (recorder) recorder.record({ op: 'report', event: msg.event, payload: null, outcome: 'refused', rejection });
              writeSabReply(ctrl, data, { tag: 'refused', val: rejection });
              return;
            }
            const res = await hooks.report(msg.event, parsed);
            const recordedPayload = Object.hasOwn(parsed, 'revision') ? parsed : { ...parsed, revision: request.revision };
            if (res.accepted) {
              if (recorder) recorder.record({ op: 'report', event: msg.event, payload: recordedPayload, outcome: 'accepted' });
              if (!terminated) writeSabReply(ctrl, data, { tag: 'accepted' });
            } else if (res.handled && res.rejection) {
              const rejection = {
                origin: res.rejection.origin,
                code: res.rejection.code,
                message: res.rejection.message,
              };
              if (recorder) recorder.record({ op: 'report', event: msg.event, payload: recordedPayload, outcome: 'refused', rejection });
              if (!terminated) writeSabReply(ctrl, data, { tag: 'refused', val: rejection });
            } else {
              const rejection = {
                origin: 'input',
                code: res.error?.kind ?? 'closed',
                message: res.error?.message ?? 'report failed',
              };
              if (recorder) recorder.record({ op: 'report', event: msg.event, payload: recordedPayload, outcome: 'refused', rejection });
              if (!terminated) writeSabReply(ctrl, data, { tag: 'refused', val: rejection });
            }
            return;
          }

          if (op === 'clockWall') {
            if (!normalizedGrant.clock) {
              writeSabReply(ctrl, data, { seconds: '0', nanoseconds: 0 });
              return;
            }
            const ms = Date.now();
            const seconds = Math.floor(ms / 1000);
            const nanoseconds = (ms % 1000) * 1_000_000;
            if (recorder) recorder.record({ op: 'clock_wall', seconds, nanoseconds });
            writeSabReply(ctrl, data, { seconds: String(seconds), nanoseconds });
            return;
          }

          if (op === 'clockMonotonic') {
            if (!normalizedGrant.clock) {
              writeSabReply(ctrl, data, { nanoseconds: '0' });
              return;
            }
            const ns = process.hrtime.bigint().toString();
            if (recorder) recorder.record({ op: 'clock_monotonic', nanoseconds: ns });
            writeSabReply(ctrl, data, { nanoseconds: ns });
            return;
          }

          if (op === 'randomBytes') {
            if (!normalizedGrant.random) {
              writeSabReply(ctrl, data, { ok: false, errorCode: 'not-permitted' });
              return;
            }
            const len = Math.max(0, Math.min(Number(msg.length ?? 0), 65536));
            const buf = randomBytes(len);
            if (recorder) {
              const sha256 = createHash('sha256').update(buf).digest('hex');
              const take = recorder.consumeBytes(buf.byteLength);
              const slice = take < buf.byteLength ? buf.subarray(0, take) : buf;
              recorder.record({
                op: 'random_bytes',
                bytes: buf.byteLength,
                sha256,
                base64: slice.toString('base64'),
                ...(take < buf.byteLength ? { bytes_truncated: true } : {}),
              });
            }
            writeSabReply(ctrl, data, { ok: true }, buf);
            return;
          }

          if (op === 'insecureSeed') {
            if (!normalizedGrant.random) {
              writeSabReply(ctrl, data, { low: '0', high: '0' });
              return;
            }
            const buf = randomBytes(16);
            const view = new DataView(buf.buffer, buf.byteOffset, 16);
            const low = view.getBigUint64(0, true).toString();
            const high = view.getBigUint64(8, true).toString();
            if (recorder) recorder.record({ op: 'insecure_seed', low, high });
            writeSabReply(ctrl, data, { low, high });
            return;
          }

          if (op === 'httpRequest') {
            const fullUrl = recordedHttpUrl(msg.url, msg.path);
            if (httpResponses.size >= MAX_HTTP_RESPONSES_PER_TRY) {
              if (recorder) {
                recorder.record({
                  op: 'http',
                  method: String(msg.method ?? 'GET'),
                  url: fullUrl,
                  ok: false,
                  error: 'HTTP-request-denied',
                });
              }
              writeSabReply(ctrl, data, { ok: false, errorTag: 'HTTP-request-denied' });
              return;
            }
            const outcome = await executeGrantedHttp(
              { method: msg.method, url: msg.url, path: msg.path, headers: msg.headers, body: msg.body },
              normalizedGrant,
              { signal: tryAbort.signal, lookupFn },
            );
            if (terminated) return;
            if (!outcome.ok) {
              if (recorder) {
                recorder.record({
                  op: 'http',
                  method: String(msg.method ?? 'GET'),
                  url: fullUrl,
                  request_headers: redactHeaders(msg.headers),
                  ok: false,
                  error: outcome.errorTag,
                });
              }
              writeSabReply(ctrl, data, { ok: false, errorTag: outcome.errorTag });
              return;
            }
            if (recorder) {
              const reqBody = msg.body instanceof Uint8Array ? msg.body : (msg.body ? Buffer.from(msg.body) : null);
              recorder.record({
                op: 'http',
                method: String(msg.method ?? 'GET'),
                url: fullUrl,
                request_headers: redactHeaders(msg.headers),
                ...(reqBody && reqBody.byteLength > 0 ? { request_body: captureBytes(reqBody, recorder) } : {}),
                ok: true,
                status: outcome.status,
                response_headers: redactHeaders(outcome.headers),
                response_body: captureBytes(outcome.body, recorder),
              });
            }
            const responseId = nextResponseId++;
            httpResponses.set(responseId, { body: outcome.body, offset: 0 });
            writeSabReply(ctrl, data, {
              ok: true,
              responseId,
              status: outcome.status,
              headers: outcome.headers,
            });
            return;
          }

          // The guest dropped a response it had not read to the end (D135).
          if (op === 'httpDropBody') {
            httpResponses.delete(msg.responseId);
            writeSabReply(ctrl, data, { ok: true });
            return;
          }

          if (op === 'httpReadBody') {
            const entry = httpResponses.get(msg.responseId);
            if (!entry) {
              writeSabReply(ctrl, data, { ok: false, message: 'invalid HTTP response handle' });
              return;
            }
            const want = Math.max(0, Math.min(Number(msg.maxBytes ?? 65536), 196608));
            const remaining = entry.body.length - entry.offset;
            if (remaining <= 0) {
              httpResponses.delete(msg.responseId);
              writeSabReply(ctrl, data, { ok: true, eof: true });
              return;
            }
            const take = Math.min(want, remaining);
            const slice = entry.body.subarray(entry.offset, entry.offset + take);
            entry.offset += take;
            const eof = entry.offset >= entry.body.length;
            if (eof) httpResponses.delete(msg.responseId);
            writeSabReply(ctrl, data, { ok: true, eof }, slice);
            return;
          }

          if (op === 'fsStat') {
            const dir = resolvedDirs[msg.dirIndex];
            const relPath = String(msg.relPath ?? '');
            if (!dir) {
              if (recorder) recorder.record({ op: 'fs_stat', dir: null, path: relPath, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            const resolved = await resolveStatTarget(dir.realPath, relPath, msg.noFollow === true);
            if (!resolved.ok) {
              if (recorder) recorder.record({ op: 'fs_stat', dir: dir.guest, path: relPath, ok: false, error: resolved.errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode: resolved.errorCode });
              return;
            }
            try {
              const info = resolved.noFollow ? await lstat(resolved.hostPath) : await stat(resolved.hostPath);
              const link = info.isSymbolicLink();
              const type = link ? 'symbolic-link' : (info.isDirectory() ? 'directory' : 'regular-file');
              const size = link ? 0 : info.size;
              if (recorder) recorder.record({ op: 'fs_stat', dir: dir.guest, path: relPath, ok: true, type, size });
              writeSabReply(ctrl, data, { ok: true, type, size });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_stat', dir: dir.guest, path: relPath, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsReaddir') {
            const dir = resolvedDirs[msg.dirIndex];
            const relPath = String(msg.relPath ?? '');
            if (!dir) {
              if (recorder) recorder.record({ op: 'fs_readdir', dir: null, path: relPath, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            const resolved = await resolveConfinedPath(dir.realPath, relPath);
            if (!resolved.ok) {
              if (recorder) recorder.record({ op: 'fs_readdir', dir: dir.guest, path: relPath, ok: false, error: resolved.errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode: resolved.errorCode });
              return;
            }
            try {
              const list = await readdir(resolved.hostPath, { withFileTypes: true });
              // Name order (by UTF-8 bytes), as in the Python box, so a guest
              // lists a folder the same way on both engines (D129).
              list.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
              const entries = list.map(ent => ({
                name: ent.name,
                type: ent.isDirectory() ? 'directory' : (ent.isSymbolicLink() ? 'symbolic-link' : 'regular-file'),
              }));
              if (recorder) recorder.record({ op: 'fs_readdir', dir: dir.guest, path: relPath, ok: true, entries });
              writeSabReply(ctrl, data, { ok: true, entries });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_readdir', dir: dir.guest, path: relPath, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsOpen') {
            const dir = resolvedDirs[msg.dirIndex];
            const relPath = String(msg.relPath ?? '');
            const wantsWrite = Boolean(msg.write || msg.create || msg.truncate || msg.exclusive);
            const openMode = wantsWrite ? 'rw' : 'r';
            if (!dir) {
              if (recorder) recorder.record({ op: 'fs_open', dir: null, path: relPath, mode: openMode, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            if (wantsWrite && dir.mode !== 'rw') {
              if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: 'read-only' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'read-only' });
              return;
            }
            const resolved = await resolveConfinedPath(dir.realPath, relPath, { allowMissingLeaf: Boolean(msg.create) });
            if (!resolved.ok) {
              if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: resolved.errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode: resolved.errorCode });
              return;
            }
            if (msg.directory) {
              try {
                const info = await stat(resolved.hostPath);
                if (!info.isDirectory()) {
                  if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: 'not-directory' });
                  writeSabReply(ctrl, data, { ok: false, errorCode: 'not-directory' });
                  return;
                }
                if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: true, is_dir: true });
                writeSabReply(ctrl, data, { ok: true, isDir: true, fd: null });
              } catch (error) {
                const errorCode = mapFsError(error);
                if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: errorCode });
                writeSabReply(ctrl, data, { ok: false, errorCode });
              }
              return;
            }
            if (openFiles.size >= MAX_OPEN_FILES_PER_TRY) {
              if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: 'too-many-links' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'too-many-links' });
              return;
            }
            let flags = wantsWrite ? fsConstants.O_RDWR : fsConstants.O_RDONLY;
            if (msg.create) flags |= fsConstants.O_CREAT;
            if (msg.exclusive) flags |= fsConstants.O_EXCL;
            if (msg.truncate) flags |= fsConstants.O_TRUNC;
            if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
            try {
              const handle = await openFile(resolved.hostPath, flags, 0o600);
              const info = await handle.stat();
              if (info.isDirectory()) {
                await handle.close();
                if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: true, is_dir: true });
                writeSabReply(ctrl, data, { ok: true, isDir: true, fd: null });
                return;
              }
              const fd = nextFd++;
              openFiles.set(fd, { handle, mode: dir.mode, guestDir: dir.guest, relPath });
              if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: true, fd });
              writeSabReply(ctrl, data, { ok: true, isDir: false, fd });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_open', dir: dir.guest, path: relPath, mode: openMode, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsRead') {
            const item = openFiles.get(msg.fd);
            if (!item) {
              if (recorder) recorder.record({ op: 'fs_read', fd: msg.fd, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            const len = Math.max(0, Math.min(Number(msg.length ?? 65536), 196608));
            const offset = Number(msg.offset ?? 0);
            const buf = Buffer.allocUnsafe(len);
            try {
              const { bytesRead } = await item.handle.read(buf, 0, len, offset);
              const chunk = buf.subarray(0, bytesRead);
              const eof = bytesRead === 0;
              if (recorder) {
                recorder.record({
                  op: 'fs_read',
                  dir: item.guestDir,
                  path: item.relPath,
                  offset,
                  ok: true,
                  eof,
                  ...(bytesRead > 0 ? captureBytes(chunk, recorder) : { bytes: 0 }),
                });
              }
              writeSabReply(ctrl, data, { ok: true, eof }, chunk);
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_read', dir: item.guestDir, path: item.relPath, offset, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsWrite') {
            const item = openFiles.get(msg.fd);
            if (!item) {
              if (recorder) recorder.record({ op: 'fs_write', fd: msg.fd, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            const offset = Number(msg.offset ?? 0);
            if (item.mode !== 'rw') {
              if (recorder) recorder.record({ op: 'fs_write', dir: item.guestDir, path: item.relPath, offset, ok: false, error: 'read-only' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'read-only' });
              return;
            }
            const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes ?? 0);
            if (bytes.byteLength > MAX_WRITE_CHUNK_BYTES) {
              if (recorder) recorder.record({ op: 'fs_write', dir: item.guestDir, path: item.relPath, offset, ok: false, error: 'file-too-large' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'file-too-large' });
              return;
            }
            try {
              const { bytesWritten } = await item.handle.write(bytes, 0, bytes.byteLength, offset);
              if (recorder) {
                recorder.record({
                  op: 'fs_write',
                  dir: item.guestDir,
                  path: item.relPath,
                  offset,
                  ok: true,
                  written: bytesWritten,
                  sha256: createHash('sha256').update(bytes.subarray(0, bytesWritten)).digest('hex'),
                });
              }
              writeSabReply(ctrl, data, { ok: true, written: bytesWritten });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_write', dir: item.guestDir, path: item.relPath, offset, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsClose') {
            const item = openFiles.get(msg.fd);
            if (item) {
              openFiles.delete(msg.fd);
              try { await item.handle.close(); } catch { /* ignore */ }
            }
            if (recorder) recorder.record({ op: 'fs_close', fd: msg.fd, ok: true });
            writeSabReply(ctrl, data, { ok: true });
            return;
          }

          if (op === 'fsMkdir') {
            const dir = resolvedDirs[msg.dirIndex];
            const relPath = String(msg.relPath ?? '');
            if (!dir) {
              if (recorder) recorder.record({ op: 'fs_mkdir', dir: null, path: relPath, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            if (dir.mode !== 'rw') {
              if (recorder) recorder.record({ op: 'fs_mkdir', dir: dir.guest, path: relPath, ok: false, error: 'read-only' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'read-only' });
              return;
            }
            const resolved = await resolveConfinedPath(dir.realPath, relPath, { allowMissingLeaf: true });
            if (!resolved.ok) {
              if (recorder) recorder.record({ op: 'fs_mkdir', dir: dir.guest, path: relPath, ok: false, error: resolved.errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode: resolved.errorCode });
              return;
            }
            try {
              await mkdir(resolved.hostPath);
              if (recorder) recorder.record({ op: 'fs_mkdir', dir: dir.guest, path: relPath, ok: true });
              writeSabReply(ctrl, data, { ok: true });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_mkdir', dir: dir.guest, path: relPath, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          if (op === 'fsUnlink') {
            const dir = resolvedDirs[msg.dirIndex];
            const relPath = String(msg.relPath ?? '');
            if (!dir) {
              if (recorder) recorder.record({ op: 'fs_unlink', dir: null, path: relPath, ok: false, error: 'bad-descriptor' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'bad-descriptor' });
              return;
            }
            if (dir.mode !== 'rw') {
              if (recorder) recorder.record({ op: 'fs_unlink', dir: dir.guest, path: relPath, ok: false, error: 'read-only' });
              writeSabReply(ctrl, data, { ok: false, errorCode: 'read-only' });
              return;
            }
            const resolved = await resolveConfinedPath(dir.realPath, relPath);
            if (!resolved.ok) {
              if (recorder) recorder.record({ op: 'fs_unlink', dir: dir.guest, path: relPath, ok: false, error: resolved.errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode: resolved.errorCode });
              return;
            }
            try {
              await unlink(resolved.hostPath);
              if (recorder) recorder.record({ op: 'fs_unlink', dir: dir.guest, path: relPath, ok: true });
              writeSabReply(ctrl, data, { ok: true });
            } catch (error) {
              const errorCode = mapFsError(error);
              if (recorder) recorder.record({ op: 'fs_unlink', dir: dir.guest, path: relPath, ok: false, error: errorCode });
              writeSabReply(ctrl, data, { ok: false, errorCode });
            }
            return;
          }

          writeSabReply(ctrl, data, { ok: false, errorCode: 'unsupported' });
        }

        let pendingRpc = null;
        hostPort.on('message', msg => {
          const call = handleRpc(msg).catch(() => {
            if (!terminated) {
              writeSabReply(ctrl, data, { ok: false, errorCode: 'io', errorTag: 'connection-terminated' });
            }
          });
          if (recorder) pendingRpc = call;
        });

        // A try that fails inside the box (a trap, a throw, a second memory, an
        // exit) rejects with the worker's message, so the runner can record why
        // (D122). A try the runner ended through its signal ends quietly: the
        // runner already knows why.
        let failure = null;
        try {
          await new Promise(resolve => {
            let done = false;
            let ended = false; // the worker said how the try ended
            const finish = () => {
              if (done) return;
              done = true;
              resolve();
            };
            worker.once('message', message => {
              ended = true;
              if (typeof message?.error === 'string') {
                failure = new Error(message.error);
                Object.defineProperty(failure, 'tryErrorCode', { value: 'task_error', enumerable: false, configurable: true });
              }
              worker.terminate().catch(() => {}).finally(finish);
            });
            worker.once('error', error => {
              if (!ended && failure === null) {
                failure = error instanceof Error ? error : new Error(String(error));
                try { Object.defineProperty(failure, 'tryErrorCode', { value: 'box_error', enumerable: false, configurable: true }); } catch { /* frozen error */ }
              }
              finish();
            });
            worker.once('exit', code => {
              if (!ended && !terminated && failure === null) {
                failure = new Error(`the box worker stopped (exit code ${code}) before the try ended`);
                Object.defineProperty(failure, 'tryErrorCode', { value: 'box_stopped', enumerable: false, configurable: true });
              }
              finish();
            });
          });
        } finally {
          terminated = true;
          hooks.signal?.removeEventListener('abort', abortWorker);
          if (!tryAbort.signal.aborted) tryAbort.abort();
          Atomics.store(ctrl, 0, 2);
          Atomics.notify(ctrl, 0);
          try { hostPort.close(); } catch { /* ignore */ }
          httpResponses.clear();
          for (const item of openFiles.values()) {
            try { await item.handle.close(); } catch { /* ignore */ }
          }
          openFiles.clear();
          try { await worker.terminate(); } catch { /* ignore */ }
          if (pendingRpc) await pendingRpc;
        }
        if (failure && !hooks.signal?.aborted) throw failure;
      }

      return Object.freeze({
        agent,
        answers,
        inspection,
        componentSha256,
        grant: normalizedGrant,
        resolvedDirs: Object.freeze(resolvedDirs.map(d => Object.freeze({ ...d }))),
        runPerform(request, hooks) {
          return runBoxed('perform', request, hooks);
        },
        runLookup(request, hooks) {
          return runBoxed('lookup', request, hooks);
        },
        dispose() {},
      });
    },
  });
}

// ------------------------------------------------------------------ Offline try-inputs verification

function parseEventsList(events) {
  if (events === undefined || events === null) return null;
  let items;
  if (typeof events === 'string') {
    items = [];
    const lines = events.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch (error) {
        throw new RunnerError('config', `events line ${i + 1}: invalid JSON (${error.message})`);
      }
      items.push(parsed);
    }
  } else if (Array.isArray(events)) {
    items = events.map((entry, idx) => {
      if (typeof entry === 'string') {
        try { return JSON.parse(entry); } catch (error) {
          throw new RunnerError('config', `events[${idx}]: invalid JSON (${error.message})`);
        }
      }
      return entry;
    });
  } else {
    throw new RunnerError('config', 'events must be a JSONL string or array of event objects');
  }
  return items.map((item, idx) => {
    if (!isObject(item) || typeof item.event !== 'string' || !item.event) {
      throw new RunnerError('config', `events[${idx}] must be an object with a non-empty event name`);
    }
    const payload = item.payload === undefined ? {} : item.payload;
    if (!isObject(payload)) {
      throw new RunnerError('config', `events[${idx}].payload must be a JSON object`);
    }
    return {
      event: item.event,
      agent: typeof item.agent === 'string' ? item.agent : null,
      payload,
      payloadCanonical: canonicalJson(payload),
      used: false,
    };
  });
}

function resolveComponentForAgent(components, agent) {
  if (typeof components === 'string' || components instanceof Uint8Array || components instanceof ArrayBuffer) {
    return components;
  }
  if (components instanceof Map) {
    if (components.has(agent)) return components.get(agent);
    if (components.has('*')) return components.get('*');
    return undefined;
  }
  if (isObject(components)) {
    if (Object.hasOwn(components, agent)) return components[agent];
    if (Object.hasOwn(components, '*')) return components['*'];
    return undefined;
  }
  return undefined;
}

export async function verifyTryInputs({
  box,
  tryInputs,
  components,
  events = undefined,
  id = undefined,
  agent = undefined,
  line = undefined,
  timeout = 30_000,
  signal = undefined,
} = {}) {
  if (!box || typeof box.prepareReplay !== 'function') {
    throw new RunnerError('config', 'verifyTryInputs requires a box created with createJcoBox()');
  }
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new RunnerError('config', 'timeout must be a positive finite number');
  }
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    throw new RunnerError('config', 'line filter must be a positive integer');
  }

  let parsedEntries;
  if (typeof tryInputs === 'string') {
    parsedEntries = parseTryInputs(tryInputs);
  } else if (Array.isArray(tryInputs)) {
    parsedEntries = tryInputs.map((item, idx) => {
      if (isObject(item) && Number.isSafeInteger(item.line) && isObject(item.record)) {
        validateTryRecord(item.record, item.line);
        return { line: item.line, record: item.record };
      }
      validateTryRecord(item, idx + 1);
      return { line: idx + 1, record: item };
    });
  } else {
    throw new RunnerError('config', 'tryInputs must be a JSONL string or array of try records');
  }
  if (parsedEntries.length === 0) {
    throw new RunnerError('config', 'try-inputs log contains no tries');
  }

  const selected = parsedEntries.filter(item => {
    if (id !== undefined && item.record.id !== id) return false;
    if (agent !== undefined && item.record.agent !== agent) return false;
    if (line !== undefined && item.line !== line) return false;
    return true;
  });
  if (selected.length === 0) {
    throw new RunnerError('config', 'no tries in try-inputs log matched the requested filter');
  }

  const parsedEvents = parseEventsList(events);
  const eventsChecked = parsedEvents !== null;

  // Prepare each unique component once.
  const preparedByAgent = new Map();
  const preparedByKey = new Map();
  const tries = [];
  try {
    for (const { record } of selected) {
      if (preparedByAgent.has(record.agent)) continue;
      const comp = resolveComponentForAgent(components, record.agent);
      if (comp === undefined) {
        throw new RunnerError('config', `no component provided for agent ${record.agent}`);
      }
      if (typeof comp !== 'string' && !(comp instanceof Uint8Array) && !(comp instanceof ArrayBuffer)) {
        throw new RunnerError('config', `task ${record.agent} component must be a .wasm file path or Uint8Array`);
      }
      const cacheKey = typeof comp === 'string'
        ? `path:${path.resolve(comp)}`
        : `sha:${sha256Hex(comp instanceof Uint8Array ? comp : new Uint8Array(comp))}`;
      let prepared = preparedByKey.get(cacheKey);
      if (!prepared) {
        prepared = await box.prepareReplay({ agent: record.agent, component: comp });
        preparedByKey.set(cacheKey, prepared);
      }
      preparedByAgent.set(record.agent, prepared);
    }

    for (const { line: lineNum, record } of selected) {
      const prepared = preparedByAgent.get(record.agent);
      const reports = recordedReportsOf(record);
      const base = {
        line: lineNum,
        id: record.id,
        series: record.series,
        revision: record.revision,
        key: record.key,
        agent: record.agent,
        step: record.step,
        ...(record.step === 'perform' ? { attempt: record.attempt } : {}),
        status: 'verified',
        component_sha256: prepared.componentSha256,
        recorded_outcome: record.outcome,
        replayed_outcome: null,
        inputs_replayed: 0,
        reports,
      };

      if (record.component_sha256 && prepared.componentSha256 !== record.component_sha256) {
        base.status = 'mismatch';
        base.reason = 'component_sha256_mismatch';
        base.detail = `recorded component_sha256 ${record.component_sha256} != supplied ${prepared.componentSha256}`;
      } else {
        const check = inspectTryInputs(record);
        if (check.status !== 'ready') {
          base.status = check.status;
          base.reason = check.reason;
          base.detail = check.detail;
        } else {
          if (check.redactedResponseHeaders) base.redacted_response_headers = true;
          const outcome = await prepared.runReplay(record, { decodedInputs: check.decoded, timeout, signal });
          base.status = outcome.status;
          base.replayed_outcome = outcome.replayedOutcome;
          base.inputs_replayed = outcome.inputsReplayed;
          if (outcome.status !== 'verified') {
            base.reason = outcome.reason;
            base.detail = outcome.detail;
            if (canonicalJson(outcome.replayedReports) !== canonicalJson(reports)) {
              base.replayed_reports = outcome.replayedReports;
            }
          }
        }
      }

      if (eventsChecked) {
        let matchedAll = true;
        let missingReport = null;
        for (const rep of reports) {
          if (rep.outcome !== 'accepted') continue;
          const repCanon = canonicalJson(rep.payload);
          const hit = parsedEvents.find(
            ev => !ev.used && ev.agent === record.agent && ev.event === rep.event && ev.payloadCanonical === repCanon,
          );
          if (hit) hit.used = true;
          else { matchedAll = false; missingReport ??= rep; }
        }
        base.events_matched = matchedAll;
        if (!matchedAll && base.status === 'verified') {
          base.status = 'mismatch';
          base.reason = 'events_mismatch';
          base.detail = `accepted report ${missingReport.event} ${canonicalJson(missingReport.payload)} for ${record.id} is not matched in events.jsonl`;
        }
      }

      tries.push(base);
    }
  } finally {
    for (const prepared of preparedByKey.values()) {
      try { await prepared.dispose?.(); } catch { /* ignore */ }
    }
  }

  // When all tries for a checked (agent, revision) were inspected (no line filter),
  // ensure events.jsonl contains no extra unaccounted events from that agent for that revision.
  if (eventsChecked && line === undefined) {
    const lastTryByAgentRev = new Map();
    for (const entry of tries) {
      lastTryByAgentRev.set(`${entry.agent}\0${entry.revision}`, entry);
    }
    for (const [key, entry] of lastTryByAgentRev.entries()) {
      const [evAgent, revText] = key.split('\0');
      const rev = Number(revText);
      const extra = parsedEvents.find(
        ev => !ev.used && ev.agent === evAgent && ev.payload.revision === rev,
      );
      if (extra) {
        entry.events_matched = false;
        if (entry.status === 'verified') {
          entry.status = 'mismatch';
          entry.reason = 'events_mismatch';
          entry.detail = `events.jsonl contains unaccounted event ${extra.event} ${extra.payloadCanonical} for ${evAgent} revision ${rev}`;
        }
      }
    }
  }

  const verified = tries.filter(t => t.status === 'verified').length;
  const mismatched = tries.filter(t => t.status === 'mismatch').length;
  const unreplayable = tries.filter(t => t.status === 'unreplayable').length;

  return {
    schema: TRY_VERIFY_SCHEMA,
    ok: mismatched === 0 && unreplayable === 0,
    checked: tries.length,
    verified,
    mismatched,
    unreplayable,
    events_checked: eventsChecked,
    tries,
  };
}

export function formatTryVerify(report) {
  const lines = [];
  for (const item of report.tries) {
    const stepLabel = item.step === 'perform' ? `perform#${item.attempt}` : item.step;
    if (item.status === 'verified') {
      const reportCount = item.reports.length;
      const reportWord = reportCount === 1 ? 'report' : 'reports';
      const evSuffix = report.events_checked ? ' (events matched)' : '';
      lines.push(
        `PASS ${item.id} ${stepLabel} (${item.agent}) — ${item.inputs_replayed} inputs replayed, ${reportCount} ${reportWord} matched${evSuffix}`,
      );
    } else if (item.status === 'unreplayable') {
      lines.push(`UNREPLAYABLE ${item.id} ${stepLabel} (${item.agent}) [${item.reason}] — ${item.detail}`);
    } else {
      lines.push(`FAIL ${item.id} ${stepLabel} (${item.agent}) [${item.reason}] — ${item.detail}`);
    }
  }
  lines.push(
    `Verified ${report.verified}/${report.checked} tries (${report.mismatched} mismatched, ${report.unreplayable} unreplayable).`,
  );
  return lines.join('\n');
}
