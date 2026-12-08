// Isolated Node Worker thread for Step 3 boxed WebAssembly components
// (docs/design/boxed-tasks.md). Runs untrusted guest code off the runner's
// thread with Caveat's own deny-by-default WASI 0.2 host shim.
// Holds no store, host, session, filesystem or network module imports; all
// allowed host interactions cross the SharedArrayBuffer + MessagePort bridge
// to kit/lib/box-node.mjs.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_ENCODER = new TextEncoder();

class BoxAbortedError extends Error {
  constructor() {
    super('boxed try aborted');
    this.name = 'BoxAbortedError';
  }
}

class WasiExitError extends Error {
  constructor(status) {
    super(`component exited (${status})`);
    this.name = 'WasiExitError';
    this.status = status;
  }
}

// ------------------------------------------------------------------ Core Wasm memory limit enforcement

function readU32Leb(bytes, state) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (state.offset >= bytes.length) throw new RangeError('truncated core Wasm binary');
    const b = bytes[state.offset++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  throw new RangeError('overlong LEB128 in core Wasm binary');
}

function encodeU32Leb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

// Enforces grant.memoryMb at the WebAssembly linear-memory instruction level by
// clamping every declared memory in core section 5 to maxPages so Wasm
// `memory.grow` fails cleanly once the cap is reached. Also returns how many
// memories the module defines, since a try may create only one (D119).
function clampCoreMemoryLimits(bytes, maxPages) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (src.length < 8 || src[0] !== 0x00 || src[1] !== 0x61 || src[2] !== 0x73 || src[3] !== 0x6d) {
    return { bytes: src, initialPages: 0, memories: 0 };
  }
  const chunks = [src.subarray(0, 8)];
  const state = { offset: 8 };
  let modified = false;
  let initialPages = 0;
  let memories = 0;

  while (state.offset < src.length) {
    const sectionStart = state.offset;
    const sectionId = src[state.offset++];
    const sectionSize = readU32Leb(src, state);
    const payloadStart = state.offset;
    const payloadEnd = payloadStart + sectionSize;
    if (payloadEnd > src.length) throw new RangeError('core Wasm section exceeds binary length');

    if (sectionId === 5) {
      const pState = { offset: payloadStart };
      const count = readU32Leb(src, pState);
      memories += count;
      const patched = [...encodeU32Leb(count)];
      for (let i = 0; i < count; i++) {
        if (pState.offset >= payloadEnd) throw new RangeError('truncated core Wasm memory section');
        const flags = src[pState.offset++];
        const hasMax = (flags & 0x01) !== 0;
        const isMemory64 = (flags & 0x04) !== 0;
        if (isMemory64) {
          throw new RangeError('memory64 core modules are not supported in Step 3');
        }
        const initial = readU32Leb(src, pState);
        initialPages += initial;
        if (initialPages > maxPages) {
          throw new RangeError(`component initial linear memory (${initialPages} pages) exceeds grant.memoryMb limit (${maxPages} pages)`);
        }
        const declaredMax = hasMax ? readU32Leb(src, pState) : maxPages;
        const clampedMax = Math.min(declaredMax, maxPages);
        const newFlags = flags | 0x01;
        if (!hasMax || clampedMax !== declaredMax) modified = true;
        patched.push(newFlags, ...encodeU32Leb(initial), ...encodeU32Leb(clampedMax));
      }
      chunks.push(new Uint8Array([sectionId, ...encodeU32Leb(patched.length), ...patched]));
    } else {
      chunks.push(src.subarray(sectionStart, payloadEnd));
    }
    state.offset = payloadEnd;
  }

  if (!modified) return { bytes: src, initialPages, memories };
  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of chunks) {
    out.set(part, pos);
    pos += part.length;
  }
  return { bytes: out, initialPages, memories };
}

// ------------------------------------------------------------------ SharedArrayBuffer synchronous bridge

function createBridge(port, sab) {
  const ctrl = new Int32Array(sab, 0, 4);
  const data = new Uint8Array(sab, 16);

  function rpc(op, payload = {}) {
    if (Atomics.load(ctrl, 0) === 2) throw new BoxAbortedError();
    Atomics.store(ctrl, 0, 0);
    port.postMessage({ op, ...payload });
    while (true) {
      const state = Atomics.load(ctrl, 0);
      if (state === 1) break;
      if (state === 2) throw new BoxAbortedError();
      Atomics.wait(ctrl, 0, 0, 100);
    }
    const metaLen = Atomics.load(ctrl, 1);
    const binLen = Atomics.load(ctrl, 2);
    const metaCopy = data.slice(0, metaLen);
    const meta = JSON.parse(UTF8_DECODER.decode(metaCopy));
    const bin = binLen > 0 ? data.slice(metaLen, metaLen + binLen) : new Uint8Array(0);
    if (meta?.aborted) throw new BoxAbortedError();
    return { meta, bin };
  }

  return { rpc };
}

// ------------------------------------------------------------------ Deny-by-default WASI 0.2 host shim

class WasiError {
  constructor(message, code = undefined) {
    this._message = String(message ?? 'io error');
    // The filesystem error code `filesystem-error-code` gives back, if any.
    this._code = typeof code === 'string' ? code : undefined;
  }
  toDebugString() {
    return this._message;
  }
}

// jco calls this when the guest drops its last handle to a resource.
const DISPOSE = Symbol.dispose || Symbol.for('dispose');

// Answers `err` for a WASI `result` whose error carries nothing: jco takes a
// thrown value's `payload` as the error, where a thrown Error is a trap.
const refuse = () => { throw { payload: undefined }; };

// A request's parts are checked by the rules of WASI's reference host
// (Wasmtime's wasi-http, through the http crate), so a task gets the same
// refusals on both boxes and on Wasmtime's own host (D132, D136).
const AUTHORITY = /^[A-Za-z0-9!$&'()*+,\-.:;=@[\]_~%]+$/;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// The http crate takes any scheme of up to 64 of these; only http and https are sent.
const SCHEME = /^[A-Za-z0-9+.~-]{0,64}$/;
// Headers WASI's reference host does not let a guest set.
const FORBIDDEN_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'transfer-encoding', 'upgrade', 'host', 'http2-settings',
]);

// The header-error WASI's reference host gives for a field, before it checks
// mutability (D136).
function headerError(name, values = []) {
  if (typeof name !== 'string' || !TOKEN.test(name)) return 'invalid-syntax';
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) return 'forbidden';
  for (const value of values) {
    for (const byte of value) {
      if ((byte < 0x20 && byte !== 0x09) || byte === 0x7f) return 'invalid-syntax';
    }
  }
  return null;
}

// The http crate's rule for an authority, as Wasmtime applies it (D132).
function validAuthority(text) {
  if (!AUTHORITY.test(text)) return false;
  let colons = 0;
  let opened = false;
  let closed = false;
  let percent = false;
  let at = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === ':') {
      if (colons >= 8) return false;
      colons += 1;
    } else if (char === '[') {
      if (percent || opened) return false;
      opened = true;
    } else if (char === ']') {
      if (!opened || closed) return false;
      closed = true;
      colons = 0;
      percent = false;
    } else if (char === '@') {
      // What came before was the user part, whose colons and escapes are allowed.
      at = index;
      colons = 0;
      percent = false;
    } else if (char === '%') {
      percent = true;
    }
  }
  return opened === closed && colons <= 1 && at !== text.length - 1 && !percent;
}

// The http crate's rule for a request's path and query, as Wasmtime applies it (D132).
function validPathWithQuery(text) {
  let inQuery = false;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === 0x23) return true; // '#' begins the fragment, which is not sent
    if (code >= 0x7f) continue; // DEL and every non-ASCII character
    if (!inQuery && code === 0x3f) {
      inQuery = true;
      continue;
    }
    const allowed = inQuery
      ? code === 0x21 || (code >= 0x24 && code <= 0x3b) || code === 0x3d || (code >= 0x3f && code <= 0x7e)
      : code === 0x21 || code === 0x22 || code === 0x3d || (code >= 0x24 && code <= 0x3b)
        || (code >= 0x40 && code <= 0x5f) || (code >= 0x61 && code <= 0x7e);
    if (!allowed) return false;
  }
  return true;
}

// The request line's target: the path as the task set it, without its
// fragment, with each byte outside printable ASCII percent-encoded (D132).
function requestTarget(pathWithQuery) {
  let path = String(pathWithQuery ?? '');
  const hash = path.indexOf('#');
  if (hash >= 0) path = path.slice(0, hash);
  if (!path.startsWith('/')) path = `/${path}`;
  let target = '';
  for (const byte of UTF8_ENCODER.encode(path)) {
    target += byte >= 0x21 && byte <= 0x7e
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return target;
}

// Header values cross to the parent as one character per byte, so the guest's
// bytes are the bytes sent and received (D133).
function bytesToLatin1(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return text;
}

function latin1ToBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0xff) return UTF8_ENCODER.encode(text);
    out[i] = code;
  }
  return out;
}

// A read or write that fails with a filesystem error code is the stream's
// `last-operation-failed`, which the guest can ask the code of; thrown as a
// bare code it would trap the guest (D128).
function streamFailure(error) {
  if (typeof error === 'string') {
    return { tag: 'last-operation-failed', val: new WasiError(error, error) };
  }
  return error;
}

class Pollable {
  constructor(readyFn = () => true, blockFn = () => {}) {
    this._ready = readyFn;
    this._block = blockFn;
  }
  ready() {
    return Boolean(this._ready());
  }
  block() {
    this._block();
  }
}

class InputStream {
  constructor(readChunk) {
    this._readChunk = readChunk;
    this._closed = false;
  }
  read(len) {
    return this.blockingRead(len);
  }
  blockingRead(len) {
    if (this._closed) throw { tag: 'closed' };
    const want = Number(len > 196608n ? 196608n : (len < 0n ? 0n : len));
    let result;
    try {
      result = this._readChunk(want);
    } catch (error) {
      throw streamFailure(error);
    }
    if (result === null) {
      this._closed = true;
      throw { tag: 'closed' };
    }
    return result;
  }
  skip(len) {
    return this.blockingSkip(len);
  }
  blockingSkip(len) {
    const chunk = this.blockingRead(len);
    return BigInt(chunk.length);
  }
  subscribe() {
    return new Pollable(() => true, () => {});
  }
}

class OutputStream {
  constructor(writeChunk, { limit = Infinity } = {}) {
    this._writeChunk = writeChunk;
    this._limit = limit;
    this._written = 0;
  }
  checkWrite() {
    if (this._written >= this._limit) return 0n;
    return BigInt(Math.min(65536, this._limit - this._written));
  }
  write(contents) {
    const bytes = contents instanceof Uint8Array ? contents : new Uint8Array(contents);
    if (this._written + bytes.length > this._limit) {
      throw { tag: 'last-operation-failed', val: new WasiError('output stream size limit exceeded') };
    }
    this._written += bytes.length;
    try {
      this._writeChunk(bytes);
    } catch (error) {
      throw streamFailure(error);
    }
  }
  blockingWriteAndFlush(contents) {
    this.write(contents);
  }
  flush() {}
  blockingFlush() {}
  writeZeroes(len) {
    const n = Number(len);
    if (n > 0) this.write(new Uint8Array(Math.min(n, 65536)));
  }
  blockingWriteZeroesAndFlush(len) {
    this.writeZeroes(len);
  }
  splice(src, len) {
    const bytes = src.blockingRead(len);
    this.write(bytes);
    return BigInt(bytes.length);
  }
  blockingSplice(src, len) {
    return this.splice(src, len);
  }
  subscribe() {
    return new Pollable(() => true, () => {});
  }
}

function createWasiShim({ bridge, grant, maxReportBytes, recordTryInputs = false }) {
  // 1. caveat:task/host@0.1.0
  const caveatHost = {
    waiting() {
      const { meta } = bridge.rpc('waiting');
      return Boolean(meta.waiting);
    },
    report(event, payloadJson) {
      if (typeof event !== 'string' || typeof payloadJson !== 'string') {
        return {
          tag: 'refused',
          val: { origin: 'input', code: 'payload_invalid', message: 'report requires (event: string, payload-json: string)' },
        };
      }
      if (UTF8_ENCODER.encode(payloadJson).byteLength > maxReportBytes) {
        return {
          tag: 'refused',
          val: { origin: 'input', code: 'payload_invalid', message: `report payload exceeds ${maxReportBytes} bytes` },
        };
      }
      const { meta } = bridge.rpc('report', { event, payloadJson });
      return meta;
    },
  };

  // 2. wasi:io/*
  const ioError = { Error: WasiError };
  const ioPoll = {
    Pollable,
    poll(list) {
      const ready = [];
      for (let i = 0; i < list.length; i++) {
        list[i].block();
        ready.push(i);
      }
      return new Uint32Array(ready);
    },
  };
  const ioStreams = { InputStream, OutputStream };

  // 3. wasi:cli/* — always empty environment/argv, no host stdio leak
  const cliEnvironment = {
    getEnvironment() { return []; },
    getArguments() { return []; },
    initialCwd() { return undefined; },
  };
  const cliExit = {
    exit(status) {
      const code = status && typeof status === 'object' && status.tag === 'err' ? 1 : 0;
      throw new WasiExitError(code);
    },
  };
  const cliStdin = { getStdin: () => new InputStream(() => null) };
  const cliStdout = { getStdout: () => new OutputStream(() => {}) };
  const cliStderr = { getStderr: () => new OutputStream(() => {}) };
  const cliTerminalInput = { TerminalInput: class TerminalInput {} };
  const cliTerminalOutput = { TerminalOutput: class TerminalOutput {} };
  const cliTerminalStdin = { getTerminalStdin: () => undefined };
  const cliTerminalStdout = { getTerminalStdout: () => undefined };
  const cliTerminalStderr = { getTerminalStderr: () => undefined };

  // 4. wasi:clocks/* — zeroed unless grant.clock === true
  const clocksWall = {
    now() {
      if (!grant.clock) return { seconds: 0n, nanoseconds: 0 };
      if (recordTryInputs) {
        const { meta } = bridge.rpc('clockWall');
        return { seconds: BigInt(meta.seconds), nanoseconds: meta.nanoseconds };
      }
      const ms = Date.now();
      return { seconds: BigInt(Math.floor(ms / 1000)), nanoseconds: (ms % 1000) * 1_000_000 };
    },
    resolution() {
      return { seconds: 0n, nanoseconds: 1_000_000 };
    },
  };
  const clocksMonotonic = {
    now() {
      if (!grant.clock) return 0n;
      if (recordTryInputs) {
        const { meta } = bridge.rpc('clockMonotonic');
        return BigInt(meta.nanoseconds);
      }
      return process.hrtime.bigint();
    },
    resolution() {
      return 1000n;
    },
    subscribeInstant() {
      return new Pollable(() => true, () => {});
    },
    subscribeDuration() {
      return new Pollable(() => true, () => {});
    },
  };

  // 5. wasi:random/* — insecure-seed returns [0n, 0n] when ungranted so
  // guest standard libraries initialize cleanly without leaking host entropy;
  // cryptographic random fails closed unless grant.random === true.
  const randomMain = {
    getRandomBytes(len) {
      if (!grant.random) throw new Error('capability denied: grant.random is false');
      const count = Number(len);
      if (!Number.isSafeInteger(count) || count < 0 || count > 16 * 1024 * 1024) {
        throw new RangeError('invalid random byte count');
      }
      const buf = new Uint8Array(count);
      for (let off = 0; off < count; off += 65536) {
        const step = Math.min(65536, count - off);
        if (recordTryInputs) {
          const { bin } = bridge.rpc('randomBytes', { length: step });
          buf.set(bin, off);
        } else {
          globalThis.crypto.getRandomValues(buf.subarray(off, off + step));
        }
      }
      return buf;
    },
    getRandomU64() {
      const bytes = randomMain.getRandomBytes(8n);
      return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
    },
  };
  const randomInsecure = {
    getInsecureRandomBytes(len) {
      const count = Number(len);
      if (!Number.isSafeInteger(count) || count < 0 || count > 16 * 1024 * 1024) {
        throw new RangeError('invalid random byte count');
      }
      if (!grant.random) return new Uint8Array(count);
      return randomMain.getRandomBytes(BigInt(count));
    },
    getInsecureRandomU64() {
      if (!grant.random) return 0n;
      return randomMain.getRandomU64();
    },
  };
  const randomInsecureSeed = {
    insecureSeed() {
      if (!grant.random) return [0n, 0n];
      if (recordTryInputs) {
        const { meta } = bridge.rpc('insecureSeed');
        return [BigInt(meta.low), BigInt(meta.high)];
      }
      return [randomMain.getRandomU64(), randomMain.getRandomU64()];
    },
  };

  // 6. wasi:filesystem/* — confined strictly to grant.dirs via host bridge

  // The shim has no inode numbers. A descriptor's metadata hash is a fixed
  // 128-bit digest of its preopen and its path inside the grant (two 64-bit
  // FNV-1a passes), so the same path always gives the same hash (D118).
  // wasi-libc reads it for st_ino and d_ino, so Rust's std::fs calls it on
  // every stat and directory listing.
  const FNV_PRIME_64 = 0x100000001b3n;
  const MASK_64 = 0xffffffffffffffffn;
  function fnv1a64(bytes, basis) {
    let hash = basis;
    for (const byte of bytes) {
      hash ^= BigInt(byte);
      hash = (hash * FNV_PRIME_64) & MASK_64;
    }
    return hash;
  }
  function normalizeGuestPath(relPath) {
    return String(relPath ?? '').split('/').filter(part => part && part !== '.').join('/');
  }
  function metadataHashOf(dirIndex, relPath) {
    const bytes = UTF8_ENCODER.encode(`${dirIndex}\0${normalizeGuestPath(relPath)}`);
    return { lower: fnv1a64(bytes, 0xcbf29ce484222325n), upper: fnv1a64(bytes, 0x84222325cbf29ce4n) };
  }
  // Descriptor calls the shim does not provide answer `unsupported` instead
  // of trapping the guest.
  const unsupported = () => { throw 'unsupported'; };

  class DirectoryEntryStream {
    constructor(entries) {
      this._entries = entries;
      this._index = 0;
    }
    readDirectoryEntry() {
      if (this._index >= this._entries.length) return undefined;
      return this._entries[this._index++];
    }
  }

  class Descriptor {
    constructor({ dirIndex, mode, relPath = '', fd = null, isDir = true }) {
      this._dirIndex = dirIndex;
      this._mode = mode;
      this._relPath = relPath;
      this._fd = fd;
      this._isDir = isDir;
    }

    // `.` segments are dropped: wasi-libc opens a preopen's own folder as
    // `.`, and the host refuses `.` and `..` segments (D118).
    _join(subPath) {
      return normalizeGuestPath(`${this._relPath}/${subPath ?? ''}`);
    }

    getType() {
      return this._isDir ? 'directory' : 'regular-file';
    }

    getFlags() {
      return {
        read: true,
        write: this._mode === 'rw',
        fileIntegritySync: false,
        dataIntegritySync: false,
        requestedWriteSync: false,
        mutateDirectory: this._isDir && this._mode === 'rw',
      };
    }

    stat() {
      const { meta } = bridge.rpc('fsStat', { dirIndex: this._dirIndex, relPath: this._relPath });
      if (!meta.ok) throw meta.errorCode;
      return {
        type: meta.type,
        linkCount: 1n,
        size: BigInt(meta.size),
        dataAccessTimestamp: undefined,
        dataModificationTimestamp: undefined,
        statusChangeTimestamp: undefined,
      };
    }

    statAt(pathFlags, relPath) {
      const target = this._join(relPath);
      const { meta } = bridge.rpc('fsStat', {
        dirIndex: this._dirIndex,
        relPath: target,
        noFollow: !pathFlags?.symlinkFollow,
      });
      if (!meta.ok) throw meta.errorCode;
      return {
        type: meta.type,
        linkCount: 1n,
        size: BigInt(meta.size),
        dataAccessTimestamp: undefined,
        dataModificationTimestamp: undefined,
        statusChangeTimestamp: undefined,
      };
    }

    openAt(_pathFlags, relPath, openFlags = {}, descriptorFlags = {}) {
      const target = this._join(relPath);
      const { meta } = bridge.rpc('fsOpen', {
        dirIndex: this._dirIndex,
        relPath: target,
        create: Boolean(openFlags?.create),
        directory: Boolean(openFlags?.directory),
        exclusive: Boolean(openFlags?.exclusive),
        truncate: Boolean(openFlags?.truncate),
        write: Boolean(descriptorFlags?.write || descriptorFlags?.mutateDirectory),
      });
      if (!meta.ok) throw meta.errorCode;
      return new Descriptor({
        dirIndex: this._dirIndex,
        mode: this._mode,
        relPath: target,
        fd: meta.fd ?? null,
        isDir: Boolean(meta.isDir),
      });
    }

    read(length, offset) {
      if (this._fd === null) throw 'bad-descriptor';
      const maxBytes = Math.min(Number(length), 196608);
      const { meta, bin } = bridge.rpc('fsRead', { fd: this._fd, offset: Number(offset), length: maxBytes });
      if (!meta.ok) throw meta.errorCode;
      return [bin, Boolean(meta.eof)];
    }

    readViaStream(offset) {
      let cursor = Number(offset);
      return new InputStream(want => {
        const [chunk, eof] = this.read(BigInt(want), BigInt(cursor));
        cursor += chunk.length;
        if (chunk.length === 0 && eof) return null;
        return chunk;
      });
    }

    write(buffer, offset) {
      if (this._fd === null) throw 'bad-descriptor';
      if (this._mode !== 'rw') throw 'read-only';
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      const { meta } = bridge.rpc('fsWrite', { fd: this._fd, offset: Number(offset), bytes });
      if (!meta.ok) throw meta.errorCode;
      return BigInt(meta.written);
    }

    writeViaStream(offset) {
      let cursor = Number(offset);
      return new OutputStream(bytes => {
        const written = Number(this.write(bytes, BigInt(cursor)));
        cursor += written;
      });
    }

    readDirectory() {
      const { meta } = bridge.rpc('fsReaddir', { dirIndex: this._dirIndex, relPath: this._relPath });
      if (!meta.ok) throw meta.errorCode;
      return new DirectoryEntryStream(meta.entries);
    }

    createDirectoryAt(relPath) {
      if (this._mode !== 'rw') throw 'read-only';
      const target = this._join(relPath);
      const { meta } = bridge.rpc('fsMkdir', { dirIndex: this._dirIndex, relPath: target });
      if (!meta.ok) throw meta.errorCode;
    }

    unlinkFileAt(relPath) {
      if (this._mode !== 'rw') throw 'read-only';
      const target = this._join(relPath);
      const { meta } = bridge.rpc('fsUnlink', { dirIndex: this._dirIndex, relPath: target });
      if (!meta.ok) throw meta.errorCode;
    }

    metadataHash() {
      return metadataHashOf(this._dirIndex, this._relPath);
    }

    metadataHashAt(pathFlags, relPath) {
      const target = this._join(relPath);
      const { meta } = bridge.rpc('fsStat', {
        dirIndex: this._dirIndex,
        relPath: target,
        noFollow: !pathFlags?.symlinkFollow,
      });
      if (!meta.ok) throw meta.errorCode;
      return metadataHashOf(this._dirIndex, target);
    }

    isSameObject(other) {
      return other instanceof Descriptor
        && other._dirIndex === this._dirIndex
        && normalizeGuestPath(other._relPath) === normalizeGuestPath(this._relPath);
    }

    appendViaStream() { unsupported(); }
    advise() { unsupported(); }
    syncData() { unsupported(); }
    sync() { unsupported(); }
    setSize() { unsupported(); }
    setTimes() { unsupported(); }
    setTimesAt() { unsupported(); }
    linkAt() { unsupported(); }
    readlinkAt() { unsupported(); }
    removeDirectoryAt() { unsupported(); }
    renameAt() { unsupported(); }
    symlinkAt() { unsupported(); }

    close() {
      if (this._fd !== null) {
        bridge.rpc('fsClose', { fd: this._fd });
        this._fd = null;
      }
    }

    // Dropping a file's last handle closes it in the parent, so that the
    // try's open-file limit counts files the guest still holds (D126).
    [DISPOSE]() {
      this.close();
    }
  }

  const filesystemTypes = {
    Descriptor,
    DirectoryEntryStream,
    filesystemErrorCode(err) {
      return err instanceof WasiError ? err._code : undefined;
    },
  };
  const filesystemPreopens = {
    getDirectories() {
      return grant.dirs.map((dir, index) => [
        new Descriptor({ dirIndex: index, mode: dir.mode, relPath: '', isDir: true }),
        dir.guest,
      ]);
    },
  };

  // 7. wasi:http/* — routed exclusively through host-enforced allowlist bridge
  // header-error results answer `err` with the error's case (D136).
  const headerRefusal = problem => { throw { tag: problem }; };

  class Fields {
    // A text value is a header the parent read, one character per byte (D133).
    // A request's or a response's own headers cannot be changed (D136).
    constructor(entries = [], immutable = false) {
      this._entries = entries.map(([k, v]) => [
        String(k).toLowerCase(),
        v instanceof Uint8Array ? new Uint8Array(v) : latin1ToBytes(String(v)),
      ]);
      this._immutable = immutable;
    }
    static fromList(entries) {
      for (const [name, value] of entries) {
        const problem = headerError(name, [value]);
        if (problem) headerRefusal(problem);
      }
      return new Fields(entries);
    }
    get(name) {
      const lower = String(name).toLowerCase();
      return this._entries.filter(([k]) => k === lower).map(([, v]) => new Uint8Array(v));
    }
    has(name) {
      const lower = String(name).toLowerCase();
      return this._entries.some(([k]) => k === lower);
    }
    _check(name, values = []) {
      const problem = headerError(name, values) ?? (this._immutable ? 'immutable' : null);
      if (problem) headerRefusal(problem);
    }
    set(name, values) {
      this._check(name, values);
      const lower = name.toLowerCase();
      this._entries = this._entries.filter(([k]) => k !== lower);
      for (const value of values) this._entries.push([lower, new Uint8Array(value)]);
    }
    delete(name) {
      this._check(name);
      const lower = name.toLowerCase();
      this._entries = this._entries.filter(([k]) => k !== lower);
    }
    append(name, value) {
      this._check(name, [value]);
      this._entries.push([name.toLowerCase(), new Uint8Array(value)]);
    }
    entries() {
      return this._entries.map(([k, v]) => [k, new Uint8Array(v)]);
    }
    clone() {
      return new Fields(this._entries);
    }
  }

  class OutgoingBody {
    constructor(maxBytes) {
      this._chunks = [];
      this._maxBytes = maxBytes;
      this._streamTaken = false;
    }
    // A body's stream, and a response's body, may each be taken once; a second
    // call answers `err`, as WASI says, not a trap (D134).
    write() {
      if (this._streamTaken) refuse();
      this._streamTaken = true;
      return new OutputStream(chunk => {
        this._chunks.push(new Uint8Array(chunk));
      }, { limit: this._maxBytes });
    }
    static finish(_body, _trailers) {}
    _collect() {
      const total = this._chunks.reduce((sum, c) => sum + c.length, 0);
      const out = new Uint8Array(total);
      let pos = 0;
      for (const chunk of this._chunks) {
        out.set(chunk, pos);
        pos += chunk.length;
      }
      return out;
    }
  }

  class OutgoingRequest {
    constructor(headers = new Fields()) {
      this._headers = headers instanceof Fields ? headers : new Fields();
      this._method = { tag: 'get' };
      this._scheme = { tag: 'HTTPS' };
      this._authority = undefined;
      this._pathWithQuery = '/';
      this._body = new OutgoingBody(grant.maxHttpBytes);
      this._bodyTaken = false;
    }
    // A request's body may be taken once (D136).
    body() {
      if (this._bodyTaken) refuse();
      this._bodyTaken = true;
      return this._body;
    }
    method() { return this._method; }
    // The setters refuse what WASI's reference host refuses (D132, D136).
    setMethod(method) {
      if (method?.tag === 'other' && !TOKEN.test(String(method.val ?? ''))) refuse();
      this._method = method;
    }
    pathWithQuery() { return this._pathWithQuery; }
    setPathWithQuery(p) {
      if (p !== undefined && p !== null && !validPathWithQuery(String(p))) refuse();
      this._pathWithQuery = p ?? '/';
    }
    scheme() { return this._scheme; }
    setScheme(s) {
      if (s?.tag === 'other' && !SCHEME.test(String(s.val ?? ''))) refuse();
      this._scheme = s;
    }
    authority() { return this._authority; }
    setAuthority(a) {
      if (a !== undefined && a !== null && !validAuthority(String(a))) refuse();
      this._authority = a;
    }
    // A request's headers cannot be changed once it is made (D136).
    headers() { return new Fields(this._headers._entries, true); }
  }

  class RequestOptions {
    constructor() {
      this._connectTimeout = undefined;
      this._firstByteTimeout = undefined;
      this._betweenBytesTimeout = undefined;
    }
    connectTimeout() { return this._connectTimeout; }
    setConnectTimeout(v) { this._connectTimeout = v; }
    firstByteTimeout() { return this._firstByteTimeout; }
    setFirstByteTimeout(v) { this._firstByteTimeout = v; }
    betweenBytesTimeout() { return this._betweenBytesTimeout; }
    setBetweenBytesTimeout(v) { this._betweenBytesTimeout = v; }
  }

  class IncomingBody {
    constructor(responseId) {
      this._responseId = responseId;
      this._streamTaken = false;
    }
    stream() {
      if (this._streamTaken) refuse();
      this._streamTaken = true;
      let eofReached = false;
      return new InputStream(want => {
        if (eofReached) return null;
        const { meta, bin } = bridge.rpc('httpReadBody', { responseId: this._responseId, maxBytes: want });
        if (!meta.ok) throw { tag: 'last-operation-failed', val: new WasiError(meta.message ?? 'body read error') };
        if (meta.eof) eofReached = true;
        if (bin.length === 0 && meta.eof) return null;
        return bin;
      });
    }
    static finish(body) {
      dropResponseBody(body?._responseId);
      return new FutureTrailers();
    }
    // A response body the guest can no longer read no longer counts toward
    // the responses a try may hold (D135).
    [DISPOSE]() {
      dropResponseBody(this._responseId);
    }
  }

  // The bridge reads no trailers, so a finished body has none (D118).
  class FutureTrailers {
    constructor() {
      this._taken = false;
    }
    subscribe() {
      return new Pollable(() => true, () => {});
    }
    get() {
      if (this._taken) return { tag: 'err', val: undefined };
      this._taken = true;
      return { tag: 'ok', val: { tag: 'ok', val: undefined } };
    }
  }

  class IncomingResponse {
    constructor(responseId, status, headers) {
      this._responseId = responseId;
      this._status = status;
      this._headers = new Fields(headers);
      this._consumed = false;
    }
    status() { return this._status; }
    // A response's headers cannot be changed (D136).
    headers() { return new Fields(this._headers._entries, true); }
    consume() {
      if (this._consumed) refuse();
      this._consumed = true;
      return new IncomingBody(this._responseId);
    }
    [DISPOSE]() {
      if (!this._consumed) dropResponseBody(this._responseId);
    }
  }

  class FutureIncomingResponse {
    constructor(outcome) {
      this._outcome = outcome;
      this._taken = false;
    }
    subscribe() {
      return new Pollable(() => true, () => {});
    }
    get() {
      if (this._taken) return { tag: 'err', val: undefined };
      this._taken = true;
      return { tag: 'ok', val: this._outcome };
    }
    [DISPOSE]() {
      if (!this._taken && this._outcome?.tag === 'ok') dropResponseBody(this._outcome.val?._responseId);
    }
  }

  function dropResponseBody(responseId) {
    if (responseId !== undefined) bridge.rpc('httpDropBody', { responseId });
  }

  function decodeMethod(method) {
    if (typeof method === 'string') return method.toUpperCase();
    if (!method || typeof method !== 'object') return 'GET';
    if (method.tag === 'other') return String(method.val ?? 'GET').toUpperCase();
    return String(method.tag ?? 'get').toUpperCase();
  }

  function decodeScheme(scheme) {
    let raw;
    if (typeof scheme === 'string') raw = scheme.toLowerCase();
    else if (!scheme || typeof scheme !== 'object') raw = 'https:';
    else if (scheme.tag === 'other') raw = String(scheme.val ?? '').toLowerCase();
    else raw = String(scheme.tag ?? 'https:').toLowerCase();
    return raw.endsWith(':') ? raw : `${raw}:`;
  }

  const httpTypes = {
    Fields,
    Headers: Fields,
    Trailers: Fields,
    OutgoingRequest,
    OutgoingBody,
    RequestOptions,
    IncomingResponse,
    IncomingBody,
    FutureTrailers,
    FutureIncomingResponse,
    // option<error-code>: the box's stream errors carry no web-call error
    // code, so this is none; the error itself is not an error-code, and
    // answering it would trap the guest (D130).
    httpErrorCode(_err) {
      return undefined;
    },
  };

  const httpOutgoingHandler = {
    handle(request, _options) {
      if (!grant.http.length) {
        return new FutureIncomingResponse({ tag: 'err', val: { tag: 'HTTP-request-denied' } });
      }
      // Only http and https are sent; WASI's reference host answers any other
      // scheme with HTTP-protocol-error (D132).
      if (request.scheme()?.tag === 'other') {
        return new FutureIncomingResponse({ tag: 'err', val: { tag: 'HTTP-protocol-error' } });
      }
      const scheme = decodeScheme(request.scheme());
      const authority = request.authority();
      if (!authority) {
        return new FutureIncomingResponse({ tag: 'err', val: { tag: 'HTTP-request-URI-invalid' } });
      }
      // The origin travels as a URL and the request target beside it, as the
      // task set it, so neither box rewrites the path (D132).
      const url = `${scheme}//${authority}/`;
      const path = requestTarget(request.pathWithQuery());
      const method = decodeMethod(request.method());
      const headers = request._headers.entries().map(([k, v]) => [k, bytesToLatin1(v)]);
      const body = request._body._collect();
      const { meta } = bridge.rpc('httpRequest', { method, url, path, headers, body });
      if (!meta.ok) {
        const tag = meta.errorTag ?? 'HTTP-request-denied';
        // DNS-error carries a record; without one the guest would trap (D127).
        const val = tag === 'DNS-error' ? { rcode: undefined, infoCode: undefined } : meta.detail;
        return new FutureIncomingResponse({
          tag: 'err',
          val: { tag, ...(val !== undefined ? { val } : {}) },
        });
      }
      return new FutureIncomingResponse({
        tag: 'ok',
        val: new IncomingResponse(meta.responseId, meta.status, meta.headers),
      });
    },
  };

  // 8. wasi:sockets/* — ALWAYS denied
  const socketDenied = () => { throw 'access-denied'; };
  const deniedSocketModule = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return socketDenied;
    },
  });

  const interfaces = new Map([
    ['caveat:task/host', caveatHost],
    ['wasi:io/error', ioError],
    ['wasi:io/poll', ioPoll],
    ['wasi:io/streams', ioStreams],
    ['wasi:cli/environment', cliEnvironment],
    ['wasi:cli/exit', cliExit],
    ['wasi:cli/stdin', cliStdin],
    ['wasi:cli/stdout', cliStdout],
    ['wasi:cli/stderr', cliStderr],
    ['wasi:cli/terminal-input', cliTerminalInput],
    ['wasi:cli/terminal-output', cliTerminalOutput],
    ['wasi:cli/terminal-stdin', cliTerminalStdin],
    ['wasi:cli/terminal-stdout', cliTerminalStdout],
    ['wasi:cli/terminal-stderr', cliTerminalStderr],
    ['wasi:clocks/wall-clock', clocksWall],
    ['wasi:clocks/monotonic-clock', clocksMonotonic],
    ['wasi:random/random', randomMain],
    ['wasi:random/insecure', randomInsecure],
    ['wasi:random/insecure-seed', randomInsecureSeed],
    ['wasi:filesystem/types', filesystemTypes],
    ['wasi:filesystem/preopens', filesystemPreopens],
    ['wasi:http/types', httpTypes],
    ['wasi:http/outgoing-handler', httpOutgoingHandler],
    ['wasi:sockets/instance-network', deniedSocketModule],
    ['wasi:sockets/network', deniedSocketModule],
    ['wasi:sockets/ip-name-lookup', deniedSocketModule],
    ['wasi:sockets/tcp', deniedSocketModule],
    ['wasi:sockets/tcp-create-socket', deniedSocketModule],
    ['wasi:sockets/udp', deniedSocketModule],
    ['wasi:sockets/udp-create-socket', deniedSocketModule],
  ]);

  function resolveInterface(specifier) {
    if (typeof specifier !== 'string') return undefined;
    if (interfaces.has(specifier)) return interfaces.get(specifier);
    const at = specifier.indexOf('@');
    if (at > 0) {
      const base = specifier.slice(0, at);
      const version = specifier.slice(at + 1);
      if (base === 'caveat:task/host' && version === '0.1.0') return caveatHost;
      if (base.startsWith('wasi:') && /^0\.2\.\d+/.test(version) && interfaces.has(base)) {
        return interfaces.get(base);
      }
    }
    return undefined;
  }

  return new Proxy({}, {
    has(_target, prop) {
      return typeof prop === 'string' && resolveInterface(prop) !== undefined;
    },
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      const found = resolveInterface(prop);
      if (!found) throw new Error(`disallowed component import ${prop}`);
      return found;
    },
    ownKeys() {
      return [...interfaces.keys()];
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      const found = resolveInterface(prop);
      if (!found) return undefined;
      return { enumerable: true, configurable: true, value: found };
    },
  });
}

// ------------------------------------------------------------------ Worker execution

async function runWorker(data) {
  const { entrySource, coreModules, grant, mode, request, sab, port, maxReportBytes, recordTryInputs = false } = data;
  try {
    const bridge = createBridge(port, sab);
    const imports = createWasiShim({ bridge, grant, maxReportBytes, recordTryInputs });
    const maxBytes = grant.memoryMb * 1024 * 1024;
    const maxPages = Math.floor(maxBytes / 65536);

    const moduleUrl = `data:text/javascript;base64,${Buffer.from(entrySource, 'utf8').toString('base64')}`;
    const transpiled = await import(moduleUrl);
    if (typeof transpiled.instantiate !== 'function') {
      throw new Error('transpiled component module does not export instantiate()');
    }

    const coreMap = new Map(Object.entries(coreModules));
    // grant.memoryMb holds for the whole try (D119): every memory a module
    // defines is clamped to the grant, and a try may create only one memory,
    // so a module instantiated twice cannot get the grant twice.
    const definedMemories = new WeakMap();
    const getCoreModule = relPath => {
      let bytes = coreMap.get(relPath);
      if (!bytes) {
        const clean = String(relPath).replace(/^\.\//, '');
        bytes = coreMap.get(clean) ?? coreMap.get(clean.split('/').at(-1));
      }
      if (!bytes) throw new Error(`missing core Wasm module ${relPath}`);
      const { bytes: clamped, memories } = clampCoreMemoryLimits(bytes, maxPages);
      const coreModule = new WebAssembly.Module(clamped);
      definedMemories.set(coreModule, memories);
      return coreModule;
    };

    let createdMemories = 0;
    const instantiateCore = (coreModule, coreImports) => {
      if (!definedMemories.has(coreModule)) {
        throw new TypeError('the component glue gave instantiateCore a module the box did not load');
      }
      createdMemories += definedMemories.get(coreModule);
      if (createdMemories > 1) {
        throw new RangeError('component creates a second linear memory; a boxed task gets one, so that grant.memoryMb holds for the whole try');
      }
      return new WebAssembly.Instance(coreModule, coreImports);
    };

    const instance = await transpiled.instantiate(getCoreModule, imports, instantiateCore);
    const fn = mode === 'lookup' ? instance.lookup : instance.perform;
    if (typeof fn !== 'function') {
      throw new Error(`instantiated component does not export ${mode}()`);
    }

    const witRequest = {
      id: request.id,
      revision: BigInt(request.revision),
      key: request.key,
      value: request.value === null || request.value === undefined ? undefined : request.value,
      grounds: request.grounds.map(g => ({
        name: g.name,
        value: g.value === null || g.value === undefined ? undefined : g.value,
        note: g.note === null || g.note === undefined ? undefined : g.note,
      })),
    };

    await fn(witRequest);
    parentPort.postMessage({ done: true });
  } catch (error) {
    if (error instanceof BoxAbortedError) {
      parentPort.postMessage({ done: true, aborted: true });
      return;
    }
    parentPort.postMessage({
      done: true,
      error: error instanceof WasiExitError ? error.message : String(error?.message ?? error),
    });
  } finally {
    try { port.close(); } catch { /* ignore */ }
  }
}

if (!isMainThread && parentPort && workerData?.caveatBoxWorker === true) {
  await runWorker(workerData);
}
