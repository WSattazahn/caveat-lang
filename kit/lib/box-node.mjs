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
import { RunnerError } from './run.mjs';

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
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
const CAMEL_BOUNDARY = /([a-z0-9])([A-Z])/g;
const SENSITIVE_HEADER = /(?:^|[-_])(?:auth(?:enticate|orization)?|cookie|token|secret|pass(?:word|wd|phrase)?|pwd|credential|signature|session|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?key|secret[-_]?key|signing[-_]?key|subscription[-_]?key)(?:$|[-_])/i;
const SENSITIVE_QUERY_PARAM = /(?:^|[-_.])(?:key|sig|sid|jwt|pwd|bearer|cookie|auth(?:enticate|orization)?|token|secret|pass(?:word|wd|phrase)?|credential|signature|session|api[-_.]?key|apikey|access[-_.]?key|private[-_.]?key|client[-_.]?key)(?:$|[-_.])/i;
const URL_USERINFO = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#@]+)@/;

function splitCamel(text) {
  return text.replace(CAMEL_BOUNDARY, '$1_$2');
}

function redactQueryPairs(raw) {
  return raw.split('&').map(segment => {
    const eq = segment.indexOf('=');
    if (eq <= 0) return segment;
    const rawName = segment.slice(0, eq);
    let decoded = rawName;
    try { decoded = decodeURIComponent(rawName.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    return SENSITIVE_QUERY_PARAM.test(splitCamel(decoded)) ? `${rawName}=[REDACTED]` : segment;
  }).join('&');
}

function recordedHttpUrl(rawUrl, rawPath) {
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

function redactHeaders(headers) {
  return (headers ?? []).map(([name, value]) => {
    const key = String(name);
    return [key, SENSITIVE_HEADER.test(splitCamel(key)) ? '[REDACTED]' : String(value)];
  });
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

  return Object.freeze({
    engine: 'jco',

    async prepareTask({ agent, answers, component, grant, protectedPaths = {} }) {
      let bytes;
      const componentPaths = [...(protectedPaths?.components ?? [])];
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
        componentPaths.push(component);
      } else if (component instanceof Uint8Array) {
        bytes = component;
      } else if (component instanceof ArrayBuffer) {
        bytes = new Uint8Array(component);
      } else {
        throw new RunnerError('config', `task ${agent} component must be a .wasm file path or Uint8Array`);
      }

      // 1. Validate component header, imports and exports BEFORE calling jco.
      const inspection = validateTaskComponent(bytes, { maxComponentBytes });
      const componentSha256 = createHash('sha256').update(bytes).digest('hex');

      // 2. Validate grant shape, origins and protected-path exclusions.
      const normalizedGrant = normalizeGrant(grant);
      const resolvedDirs = await validateProtectedDirs(normalizedGrant.dirs, {
        ...protectedPaths,
        components: componentPaths,
      });

      // 3. Transpile with jco under startup timeout and output size cap.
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
              if (typeof message?.error === 'string') failure = new Error(message.error);
              worker.terminate().catch(() => {}).finally(finish);
            });
            worker.once('error', error => {
              if (!ended) failure ??= error instanceof Error ? error : new Error(String(error));
              finish();
            });
            worker.once('exit', code => {
              if (!ended && !terminated) failure ??= new Error(`the box worker stopped (exit code ${code}) before the try ended`);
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
