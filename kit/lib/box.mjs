// Pure WebAssembly Component Model inspection and Step 3 capability-grant
// validation for Caveat boxed tasks (docs/design/boxed-tasks.md).
// Performs zero filesystem, network, subprocess or environment I/O.
import { RunnerError } from './run.mjs';

export const COMPONENT_WORLD = 'caveat:task@0.1.0';
export const HOST_INTERFACE = 'caveat:task/host@0.1.0';
export const ALLOWED_WASI_PREFIXES = Object.freeze([
  'wasi:io/',
  'wasi:cli/',
  'wasi:clocks/',
  'wasi:random/',
  'wasi:filesystem/',
  'wasi:sockets/',
  'wasi:http/',
]);
export const DEFAULT_MEMORY_MB = 64;
export const DEFAULT_MAX_HTTP_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_REPORT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_COMPONENT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PREPARE_TIMEOUT_MS = 30_000;

// The WASI 0.2 interfaces both boxes provide (box-worker.mjs and
// python/caveat_lang/_box_wasi.py). A component importing any other WASI
// interface would pass startup and then fail every try, so startup refuses it
// (D131).
const PROVIDED_WASI_INTERFACES = new Set([
  'wasi:io/error', 'wasi:io/poll', 'wasi:io/streams',
  'wasi:cli/environment', 'wasi:cli/exit', 'wasi:cli/stdin', 'wasi:cli/stdout', 'wasi:cli/stderr',
  'wasi:cli/terminal-input', 'wasi:cli/terminal-output',
  'wasi:cli/terminal-stdin', 'wasi:cli/terminal-stdout', 'wasi:cli/terminal-stderr',
  'wasi:clocks/wall-clock', 'wasi:clocks/monotonic-clock',
  'wasi:random/random', 'wasi:random/insecure', 'wasi:random/insecure-seed',
  'wasi:filesystem/types', 'wasi:filesystem/preopens',
  'wasi:http/types', 'wasi:http/outgoing-handler',
  'wasi:sockets/instance-network', 'wasi:sockets/network', 'wasi:sockets/ip-name-lookup',
  'wasi:sockets/tcp', 'wasi:sockets/tcp-create-socket', 'wasi:sockets/udp', 'wasi:sockets/udp-create-socket',
]);
const WASI_02_VERSION = /^0\.2\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const VALID_GRANT_KEY = /^(?:http|dirs|clock|random|memoryMb|maxHttpBytes|allowLoopbackHttp)$/;
const VALID_DIR_KEY = /^(?:path|guest|mode)$/;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// ------------------------------------------------------------------ Component Model binary parser

const EXTERN_KINDS = new Map([
  [0x00, 'core:module'],
  [0x01, 'func'],
  [0x02, 'value'],
  [0x03, 'type'],
  [0x04, 'component'],
  [0x05, 'instance'],
]);

const CORE_SORTS = new Map([
  [0x00, 'core:func'],
  [0x01, 'core:table'],
  [0x02, 'core:memory'],
  [0x03, 'core:global'],
  [0x10, 'core:type'],
  [0x11, 'core:module'],
  [0x12, 'core:instance'],
]);

class BinaryReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  remaining() {
    return this.bytes.length - this.offset;
  }

  readByte(limit = this.bytes.length) {
    if (this.offset >= limit) {
      throw new RunnerError('config', 'component binary ended unexpectedly');
    }
    return this.bytes[this.offset++];
  }

  readSlice(length, limit = this.bytes.length) {
    if (length < 0 || this.offset + length > limit) {
      throw new RunnerError('config', 'component binary section or string exceeds bounds');
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readU32(limit = this.bytes.length) {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.readByte(limit);
      if (i === 4 && (byte & 0xf0) !== 0) {
        throw new RunnerError('config', 'component binary contains invalid u32 LEB128');
      }
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new RunnerError('config', 'component binary contains overlong u32 LEB128');
  }

  readS33(limit = this.bytes.length) {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 5; i++) {
      const byte = this.readByte(limit);
      result |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
      if ((byte & 0x80) === 0) {
        if ((byte & 0x40) !== 0) {
          result |= -(1n << shift);
        }
        return result;
      }
    }
    throw new RunnerError('config', 'component binary contains overlong s33 LEB128');
  }

  readUtf8(limit = this.bytes.length) {
    const length = this.readU32(limit);
    const slice = this.readSlice(length, limit);
    try {
      return UTF8_FATAL.decode(slice);
    } catch {
      throw new RunnerError('config', 'component binary contains invalid UTF-8 name');
    }
  }

  readExternName(limit = this.bytes.length) {
    const discriminant = this.readByte(limit);
    if (discriminant !== 0x00 && discriminant !== 0x01) {
      throw new RunnerError('config', `component binary contains unsupported extern name tag 0x${discriminant.toString(16)}`);
    }
    return this.readUtf8(limit);
  }

  readExternDesc(limit = this.bytes.length) {
    const tag = this.readByte(limit);
    if (tag === 0x00) {
      const sub = this.readByte(limit);
      if (sub !== 0x11) {
        throw new RunnerError('config', `component binary contains unsupported core extern desc 0x00 0x${sub.toString(16)}`);
      }
      this.readU32(limit);
      return 'core:module';
    }
    if (tag === 0x01) {
      this.readU32(limit);
      return 'func';
    }
    if (tag === 0x02) {
      this.readS33(limit);
      return 'value';
    }
    if (tag === 0x03) {
      const bound = this.readByte(limit);
      if (bound === 0x00) this.readU32(limit);
      else if (bound !== 0x01) {
        throw new RunnerError('config', `component binary contains unsupported typebound tag 0x${bound.toString(16)}`);
      }
      return bound === 0x00 ? 'type:eq' : 'type:subresource';
    }
    if (tag === 0x04) {
      this.readU32(limit);
      return 'component';
    }
    if (tag === 0x05) {
      this.readU32(limit);
      return 'instance';
    }
    throw new RunnerError('config', `component binary contains unsupported externdesc tag 0x${tag.toString(16)}`);
  }

  readSort(limit = this.bytes.length) {
    const tag = this.readByte(limit);
    if (tag === 0x00) {
      const coreSort = this.readByte(limit);
      const name = CORE_SORTS.get(coreSort);
      if (!name) {
        throw new RunnerError('config', `component binary contains unsupported core sort 0x${coreSort.toString(16)}`);
      }
      return name;
    }
    const kind = EXTERN_KINDS.get(tag);
    if (!kind) {
      throw new RunnerError('config', `component binary contains unsupported sort tag 0x${tag.toString(16)}`);
    }
    return kind;
  }
}

/**
 * Inspects a WebAssembly Component binary (layer 1, version 0x0d) and returns
 * its top-level imports and exports without instantiating or running it.
 */
export function inspectComponent(input, { maxComponentBytes = DEFAULT_MAX_COMPONENT_BYTES } = {}) {
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
  if (!bytes || bytes.byteLength < 8) {
    throw new RunnerError('config', 'component must be a WebAssembly Component binary (at least 8 bytes)');
  }
  if (!Number.isSafeInteger(maxComponentBytes) || maxComponentBytes < 8) {
    throw new RunnerError('config', 'maxComponentBytes must be an integer >= 8');
  }
  if (bytes.byteLength > maxComponentBytes) {
    throw new RunnerError(
      'config',
      `component binary (${bytes.byteLength} bytes) exceeds maxComponentBytes (${maxComponentBytes} bytes)`,
    );
  }
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new RunnerError('config', 'component does not start with the WebAssembly magic header');
  }
  const version = bytes[4] | (bytes[5] << 8);
  const layer = bytes[6] | (bytes[7] << 8);
  if (version === 1 && layer === 0) {
    throw new RunnerError('config', 'expected a WebAssembly Component (layer 1), got a core WebAssembly module');
  }
  if (version !== 0x0d || layer !== 0x01) {
    throw new RunnerError(
      'config',
      `unsupported WebAssembly Component header (version 0x${version.toString(16)}, layer 0x${layer.toString(16)})`,
    );
  }

  const reader = new BinaryReader(bytes);
  reader.offset = 8;
  const imports = [];
  const exports = [];

  while (reader.remaining() > 0) {
    const sectionId = reader.readByte();
    if (sectionId > 12) {
      throw new RunnerError('config', `component binary contains unknown section id ${sectionId}`);
    }
    const sectionSize = reader.readU32();
    const sectionEnd = reader.offset + sectionSize;
    if (sectionEnd > bytes.length) {
      throw new RunnerError('config', `component section ${sectionId} extends past end of binary`);
    }

    if (sectionId === 10) {
      const count = reader.readU32(sectionEnd);
      for (let i = 0; i < count; i++) {
        const name = reader.readExternName(sectionEnd);
        const kind = reader.readExternDesc(sectionEnd);
        imports.push(Object.freeze(kind.startsWith('type:')
          ? { name, kind: 'type', typeBound: kind.slice(5) }
          : { name, kind }));
      }
      if (reader.offset !== sectionEnd) {
        throw new RunnerError('config', 'component import section has trailing bytes');
      }
    } else if (sectionId === 11) {
      const count = reader.readU32(sectionEnd);
      for (let i = 0; i < count; i++) {
        const name = reader.readExternName(sectionEnd);
        const kind = reader.readSort(sectionEnd);
        reader.readU32(sectionEnd);
        const hasDesc = reader.readByte(sectionEnd);
        if (hasDesc === 0x01) reader.readExternDesc(sectionEnd);
        else if (hasDesc !== 0x00) {
          throw new RunnerError('config', `component export section has invalid descriptor flag 0x${hasDesc.toString(16)}`);
        }
        exports.push(Object.freeze({ name, kind }));
      }
      if (reader.offset !== sectionEnd) {
        throw new RunnerError('config', 'component export section has trailing bytes');
      }
    } else {
      reader.offset = sectionEnd;
    }
  }

  return Object.freeze({
    world: COMPONENT_WORLD,
    imports: Object.freeze(imports),
    exports: Object.freeze(exports),
  });
}

// Counts the linear memories a core module's own memory section defines.
// Imported memories are not counted: only a memory section creates one.
function countCoreModuleMemories(bytes, start, end) {
  if (end - start < 8 || bytes[start] !== 0x00 || bytes[start + 1] !== 0x61
      || bytes[start + 2] !== 0x73 || bytes[start + 3] !== 0x6d) {
    throw new RunnerError('config', 'component binary contains a core module without the WebAssembly header');
  }
  const reader = new BinaryReader(bytes);
  reader.offset = start + 8;
  let count = 0;
  while (reader.offset < end) {
    const sectionId = reader.readByte(end);
    const sectionSize = reader.readU32(end);
    const sectionEnd = reader.offset + sectionSize;
    if (sectionEnd > end) {
      throw new RunnerError('config', 'component binary contains a core module section that extends past its module');
    }
    if (sectionId === 5) count += reader.readU32(sectionEnd);
    reader.offset = sectionEnd;
  }
  return count;
}

// Counts the linear memories the core modules inside a component define, at
// any nesting depth (D119). A boxed task may define only one, so that its
// memory limit holds for the whole try. A module instantiated more than once
// is caught when the try instantiates it.
function countComponentMemories(bytes) {
  let total = 0;
  const bodies = [{ start: 8, end: bytes.length }];
  while (bodies.length > 0) {
    const { start, end } = bodies.pop();
    const reader = new BinaryReader(bytes);
    reader.offset = start;
    while (reader.offset < end) {
      const sectionId = reader.readByte(end);
      const sectionSize = reader.readU32(end);
      const sectionEnd = reader.offset + sectionSize;
      if (sectionEnd > end) {
        throw new RunnerError('config', `component section ${sectionId} extends past end of binary`);
      }
      if (sectionId === 1) {
        total += countCoreModuleMemories(bytes, reader.offset, sectionEnd);
      } else if (sectionId === 4) {
        if (sectionSize < 8 || bytes[reader.offset] !== 0x00 || bytes[reader.offset + 1] !== 0x61
            || bytes[reader.offset + 2] !== 0x73 || bytes[reader.offset + 3] !== 0x6d) {
          throw new RunnerError('config', 'component binary contains a nested component without the WebAssembly header');
        }
        bodies.push({ start: reader.offset + 8, end: sectionEnd });
      }
      reader.offset = sectionEnd;
    }
  }
  return total;
}

/**
 * True iff `name` is `caveat:task/host@0.1.0` or, at a 0.2.x version, one of
 * the WASI interfaces the box provides (D131).
 */
export function isAllowedComponentImport(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name === HOST_INTERFACE) return true;
  const at = name.indexOf('@');
  return at > 0 && PROVIDED_WASI_INTERFACES.has(name.slice(0, at)) && WASI_02_VERSION.test(name.slice(at + 1));
}

/**
 * Validates the task host and allowed WASI interface imports, allows the
 * request type equality declared by the task world, and requires both
 * `perform` and `lookup` functions.
 */
export function validateTaskComponent(bytes, options = {}) {
  const info = inspectComponent(bytes, options);
  let seenHost = false;
  let seenRequestType = false;
  for (const imp of info.imports) {
    // WIT's "use host.{request}" is encoded as a type equality, not a
    // runtime capability. Never admit a resource, value or callable by this name.
    if (seenHost && !seenRequestType && imp.name === 'request'
        && imp.kind === 'type' && imp.typeBound === 'eq') {
      seenRequestType = true;
      continue;
    }
    if (imp.kind !== 'instance' || !isAllowedComponentImport(imp.name)) {
      throw new RunnerError(
        'config',
        `component imports disallowed interface ${imp.name}; only ${HOST_INTERFACE} and the WASI 0.2.x interfaces the box provides are allowed`,
      );
    }
    if (imp.name === HOST_INTERFACE) seenHost = true;
  }
  const exportedFuncs = new Set(info.exports.filter(exp => exp.kind === 'func').map(exp => exp.name));
  for (const required of ['perform', 'lookup']) {
    if (!exportedFuncs.has(required)) {
      throw new RunnerError(
        'config',
        `component does not export required ${COMPONENT_WORLD} function ${required}`,
      );
    }
  }
  const memories = countComponentMemories(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  if (memories > 1) {
    throw new RunnerError(
      'config',
      `component defines ${memories} linear memories; a boxed task may define only one, so that its memory limit holds for the whole try`,
    );
  }
  return info;
}

// ------------------------------------------------------------------ IP & SSRF classification

function parseIpv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isBlockedIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true;                                  // 0.0.0.0/8 unspecified
  if (a === 10) return true;                                 // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 CGNAT
  if (a === 127) return true;                                // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true;          // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true;          // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true;                   // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true;       // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;        // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true;                                 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6(raw) {
  const stripped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const noZone = stripped.includes('%') ? stripped.slice(0, stripped.indexOf('%')) : stripped;
  if (!noZone.includes(':')) return null;

  let text = noZone.toLowerCase();
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parsePart = part => {
    if (part === '') return [];
    const groups = part.split(':');
    const out = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

function ipv6ToEmbeddedIpv4(groups) {
  return [
    (groups[6] >> 8) & 0xff,
    groups[6] & 0xff,
    (groups[7] >> 8) & 0xff,
    groups[7] & 0xff,
  ];
}

/**
 * True iff `ip` is in a loopback, private, link-local, metadata, ULA,
 * unspecified, multicast or reserved range (or is unparseable — fails closed).
 */
export function isBlockedIp(ip) {
  if (typeof ip !== 'string' || !ip.trim()) return true;
  const trimmed = ip.trim();
  const v4 = parseIpv4(trimmed);
  if (v4) return isBlockedIpv4Octets(v4);
  const v6 = parseIpv6(trimmed);
  if (!v6) return true;

  const isAllZeroPrefix6 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0;
  // :: (unspecified) and ::1 (loopback) and IPv4-compatible ::a.b.c.d
  if (isAllZeroPrefix6) {
    if (v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return true;
    return true; // Deprecated IPv4-compatible space ::/96 is always blocked.
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    return isBlockedIpv4Octets(ipv6ToEmbeddedIpv4(v6));
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0xffff && v6[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known prefix) and 64:ff9b:1::/48
  if (v6[0] === 0x0064 && v6[1] === 0xff9b) {
    if (v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) {
      return isBlockedIpv4Octets(ipv6ToEmbeddedIpv4(v6));
    }
    return true;
  }
  // 100::/64 (discard-only)
  if (v6[0] === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) return true;
  // 2001:db8::/32 (documentation)
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true;
  // 2002::/16 (6to4 tunneling)
  if (v6[0] === 0x2002) return true;
  // fc00::/7 (unique local addresses)
  if ((v6[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local unicast)
  if ((v6[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (deprecated site-local)
  if ((v6[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((v6[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * True iff `ip` is strictly `127.0.0.1` or `::1` (used for opt-in loopback
 * testing origins).
 */
export function isLoopbackIp(ip) {
  if (typeof ip !== 'string') return false;
  const trimmed = ip.trim();
  if (trimmed === '127.0.0.1') return true;
  const v6 = parseIpv6(trimmed);
  if (!v6) return false;
  return v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0
    && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1;
}

// ------------------------------------------------------------------ Origin and grant validation

/**
 * Validates and normalizes one `grant.http` entry.
 * Bare hostnames default to `https://`. Plain `http://` is permitted only when
 * `allowLoopbackHttp: true` and the host is strictly `127.0.0.1` or `[::1]`
 * with an explicit port.
 */
export function normalizeHttpOrigin(entry, { allowLoopbackHttp = false } = {}) {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new RunnerError('config', 'grant.http entries must be non-empty origin strings');
  }
  const raw = entry.trim();
  if (/[\s\0]/.test(raw)) {
    throw new RunnerError('config', `grant.http origin ${JSON.stringify(entry)} contains whitespace or control characters`);
  }
  if (raw.includes('*')) {
    throw new RunnerError('config', `grant.http origin ${entry} must not contain wildcards`);
  }
  if (raw.includes('@')) {
    throw new RunnerError('config', `grant.http origin ${entry} must not contain userinfo`);
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
  const candidate = hasScheme ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new RunnerError('config', `grant.http origin ${entry} is not a valid URL origin`);
  }
  if (parsed.username || parsed.password) {
    throw new RunnerError('config', `grant.http origin ${entry} must not contain userinfo`);
  }
  if (parsed.search || parsed.hash) {
    throw new RunnerError('config', `grant.http origin ${entry} must not include a query or fragment`);
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new RunnerError('config', `grant.http origin ${entry} must name an origin only, without a path`);
  }
  if (raw.endsWith('/')) {
    throw new RunnerError('config', `grant.http origin ${entry} must not include a trailing slash or path`);
  }

  const protocol = parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new RunnerError('config', `grant.http origin ${entry} must use https:// (or opt-in loopback http://)`);
  }
  const rawHostname = parsed.hostname.toLowerCase();
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname;
  if (!hostname) {
    throw new RunnerError('config', `grant.http origin ${entry} has no host`);
  }
  if (protocol === 'http:') {
    if (!allowLoopbackHttp) {
      throw new RunnerError(
        'config',
        `grant.http origin ${entry} uses plain http://, which requires allowLoopbackHttp: true and a 127.0.0.1 or [::1] origin with an explicit port`,
      );
    }
    if (!isLoopbackIp(hostname)) {
      throw new RunnerError(
        'config',
        `grant.http origin ${entry} with allowLoopbackHttp must target strictly 127.0.0.1 or [::1], not ${hostname}`,
      );
    }
    if (!parsed.port) {
      throw new RunnerError('config', `grant.http loopback origin ${entry} must specify an explicit port`);
    }
  } else {
    // Reject explicit private/loopback/metadata IP literals on https:// grants
    // unless allowLoopbackHttp explicitly allows that loopback address.
    const isIpLiteral = parseIpv4(hostname) !== null || parseIpv6(hostname) !== null;
    if (isIpLiteral && isBlockedIp(hostname) && !(allowLoopbackHttp && isLoopbackIp(hostname))) {
      throw new RunnerError('config', `grant.http origin ${entry} targets a blocked private, loopback or metadata IP address`);
    }
  }

  const defaultPort = protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RunnerError('config', `grant.http origin ${entry} has an invalid port`);
  }
  const formattedHost = hostname.includes(':') ? `[${hostname}]` : hostname;
  const hostHeader = port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
  const origin = `${protocol}//${hostHeader}`;
  return Object.freeze({
    origin,
    protocol,
    hostname,
    port,
    hostHeader,
    loopbackHttp: protocol === 'http:',
  });
}

/**
 * Validates and normalizes a virtual guest mount path (POSIX form, no `..`,
 * no null bytes, no backslashes or drive letters).
 */
export function normalizeGuestMountPath(guest) {
  if (typeof guest !== 'string' || !guest.trim()) {
    throw new RunnerError('config', 'grant.dirs[].guest must be a non-empty virtual mount path');
  }
  if (guest.includes('\0') || guest.includes('\\') || /^[a-zA-Z]:/.test(guest)) {
    throw new RunnerError('config', `grant.dirs[].guest ${JSON.stringify(guest)} is not a clean POSIX mount path`);
  }
  const parts = guest.split('/').filter(Boolean);
  if (parts.length === 0) {
    throw new RunnerError('config', `grant.dirs[].guest ${JSON.stringify(guest)} must name a mount directory`);
  }
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new RunnerError('config', `grant.dirs[].guest ${JSON.stringify(guest)} must not contain "." or ".." segments`);
    }
  }
  return `/${parts.join('/')}`;
}

/**
 * Validates and normalizes a boxed task's `grant` object (default: zero
 * external capabilities).
 */
export function normalizeGrant(grant = {}) {
  if (grant === undefined) grant = {};
  if (!isObject(grant)) {
    throw new RunnerError('config', 'task grant must be a plain object');
  }
  for (const key of Object.keys(grant)) {
    if (!VALID_GRANT_KEY.test(key)) {
      throw new RunnerError('config', `unknown grant option ${key}`);
    }
  }

  const allowLoopbackHttp = grant.allowLoopbackHttp ?? false;
  if (typeof allowLoopbackHttp !== 'boolean') {
    throw new RunnerError('config', 'grant.allowLoopbackHttp must be a boolean');
  }

  const clock = grant.clock ?? false;
  if (typeof clock !== 'boolean') {
    throw new RunnerError('config', 'grant.clock must be a boolean');
  }

  const random = grant.random ?? false;
  if (typeof random !== 'boolean') {
    throw new RunnerError('config', 'grant.random must be a boolean');
  }

  const memoryMb = grant.memoryMb ?? DEFAULT_MEMORY_MB;
  if (!Number.isSafeInteger(memoryMb) || memoryMb < 1 || memoryMb > 4096) {
    throw new RunnerError('config', 'grant.memoryMb must be an integer between 1 and 4096');
  }

  const maxHttpBytes = grant.maxHttpBytes ?? DEFAULT_MAX_HTTP_BYTES;
  if (!Number.isSafeInteger(maxHttpBytes) || maxHttpBytes < 1) {
    throw new RunnerError('config', 'grant.maxHttpBytes must be a positive safe integer');
  }

  const rawHttp = grant.http ?? [];
  if (!Array.isArray(rawHttp)) {
    throw new RunnerError('config', 'grant.http must be an array of origin strings');
  }
  const seenOrigins = new Set();
  const normalizedHttp = [];
  for (const entry of rawHttp) {
    const parsed = normalizeHttpOrigin(entry, { allowLoopbackHttp });
    if (!seenOrigins.has(parsed.origin)) {
      seenOrigins.add(parsed.origin);
      normalizedHttp.push(parsed);
    }
  }

  const rawDirs = grant.dirs ?? [];
  if (!Array.isArray(rawDirs)) {
    throw new RunnerError('config', 'grant.dirs must be an array of { path, guest, mode } entries');
  }
  const seenGuests = new Set();
  const normalizedDirs = [];
  for (let i = 0; i < rawDirs.length; i++) {
    const dir = rawDirs[i];
    if (!isObject(dir)) {
      throw new RunnerError('config', `grant.dirs[${i}] must be an object`);
    }
    for (const key of Object.keys(dir)) {
      if (!VALID_DIR_KEY.test(key)) {
        throw new RunnerError('config', `grant.dirs[${i}] has unknown option ${key}`);
      }
    }
    if (typeof dir.path !== 'string' || !dir.path.trim()) {
      throw new RunnerError('config', `grant.dirs[${i}].path must be a non-empty host directory path`);
    }
    if (dir.mode !== 'ro' && dir.mode !== 'rw') {
      throw new RunnerError('config', `grant.dirs[${i}].mode must be "ro" or "rw"`);
    }
    const guest = normalizeGuestMountPath(dir.guest);
    if (seenGuests.has(guest)) {
      throw new RunnerError('config', `grant.dirs mounts guest path ${guest} more than once`);
    }
    seenGuests.add(guest);
    normalizedDirs.push(Object.freeze({
      path: dir.path,
      guest,
      mode: dir.mode,
    }));
  }

  return Object.freeze({
    http: Object.freeze(normalizedHttp),
    dirs: Object.freeze(normalizedDirs),
    clock,
    random,
    memoryMb,
    maxHttpBytes,
    allowLoopbackHttp,
  });
}

// ------------------------------------------------------------------ Pure canonical path overlap helpers

function canonicalComparablePath(rawPath, caseInsensitive) {
  let text = String(rawPath).replaceAll('\\', '/');
  if (text.startsWith('//?/')) text = text.slice(4);
  if (text.length > 1 && text.endsWith('/') && !/^[a-zA-Z]:\/$/.test(text)) {
    text = text.replace(/\/+$/, '');
  }
  return caseInsensitive ? text.toLowerCase() : text;
}

/**
 * True iff canonical `ancestor` equals `target` or is an ancestor directory of
 * `target`.
 */
export function isAncestorOrEqual(ancestor, target, { caseInsensitive = false } = {}) {
  const a = canonicalComparablePath(ancestor, caseInsensitive);
  const b = canonicalComparablePath(target, caseInsensitive);
  if (a === b) return true;
  if (a === '/') return b.startsWith('/');
  if (/^[a-zA-Z]:\/$/.test(a)) return b.startsWith(a);
  return b.startsWith(`${a}/`);
}

/**
 * True iff canonical `pathA` and `pathB` are equal, or either is an ancestor of
 * the other.
 */
export function pathsOverlap(pathA, pathB, options = {}) {
  return isAncestorOrEqual(pathA, pathB, options) || isAncestorOrEqual(pathB, pathA, options);
}
