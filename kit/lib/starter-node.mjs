// The starter's Node store: a directory holding checkpoint.json,
// archive.jsonl and, when opened with { log: true }, events.jsonl and
// store.lock. The checkpoint is replaced by writing a temporary file, syncing
// it, renaming it over the old one and syncing the directory. Chunks and event
// log entries are appended one JSON line each and synced before the append
// resolves. A last line without its newline is a torn append that never
// resolved; opening or reading the store cuts it off before anything else is
// appended.
//
// The single-writer lock binds an ephemeral loopback TCP socket on 127.0.0.1
// and records its port and random nonce in store.lock (caveat-starter-lock/0.1)
// via an atomic link. When the holding process exits or is killed, the OS
// closes the listening socket immediately; the next opener (in Node or Python)
// probes 127.0.0.1:port, gets ECONNREFUSED, and safely reclaims store.lock.
// The listener binds loopback only and reads no bytes from incoming connections.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { StarterError } from './starter.mjs';

const CHECKPOINT = 'checkpoint.json';
const ARCHIVE = 'archive.jsonl';
const EVENTS = 'events.jsonl';
const TRY_INPUTS = 'try-inputs.jsonl';
const RUNNER_STATE = 'runner.json';
const LOCK = 'store.lock';
const RECLAIM = 'store.lock.reclaim';
const LOCK_SCHEMA = 'caveat-starter-lock/0.1';
const LOCK_PREFIX = `${LOCK_SCHEMA} `;

async function syncDirectory(directory) {
  // Windows cannot open a directory for syncing; there the rename stands alone.
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeSynced(file, text, flags) {
  const handle = await open(file, flags);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
}

// Complete LF-terminated lines in a JSONL file, and the byte length they end at.
async function readCompleteLines(file) {
  if (!existsSync(file)) return { lines: [], complete: 0 };
  const bytes = await readFile(file);
  const complete = bytes.lastIndexOf(0x0a) + 1;
  if (complete === 0) return { lines: [], complete: 0 };
  const lines = bytes.subarray(0, complete - 1).toString('utf8').split('\n');
  return { lines, complete };
}

// Cuts off a torn last line (missing trailing LF), from a crash or partial
// append, so the next append starts on a line of its own.
async function mendFile(file) {
  if (!existsSync(file)) return;
  const handle = await open(file, 'r');
  let torn;
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    torn = size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] !== 0x0a;
  } finally { await handle.close(); }
  if (!torn) return;
  const { complete } = await readCompleteLines(file);
  const writable = await open(file, 'r+');
  try {
    await writable.truncate(complete);
    await writable.sync();
  } finally { await writable.close(); }
}

async function readArchive(file) {
  const { lines, complete } = await readCompleteLines(file);
  const chunks = [];
  for (const line of lines) {
    if (!line) continue;
    try { chunks.push(JSON.parse(line)); } catch {
      throw new StarterError('store', `${file} holds a line that is not JSON`);
    }
  }
  return { chunks, complete };
}

function parseLock(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.schema !== LOCK_SCHEMA) return null;
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
  if (typeof value.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(value.nonce)) return null;
  return value;
}

// Probes a lock holder's loopback listener. Resolves true only when a live
// holder replies with the exact nonce recorded in the lock file.
function probeLock(port, nonce) {
  const expected = `${LOCK_PREFIX}${nonce}\n`;
  return new Promise(resolve => {
    let settled = false;
    const finish = alive => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(1500);
    let received = '';
    socket.on('data', chunk => {
      received += chunk.toString('utf8');
      if (received.length >= expected.length || received.includes('\n')) {
        finish(received === expected);
      }
    });
    socket.on('end', () => finish(received === expected));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

function startLockServer(nonce) {
  const banner = Buffer.from(`${LOCK_PREFIX}${nonce}\n`, 'utf8');
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      socket.setTimeout(1000, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.end(banner);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('lock listener has no TCP port'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

async function tryAcquirePath(tempPath, targetPath, text) {
  try {
    await link(tempPath, targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    // Filesystems without hard links fall back to O_CREAT|O_EXCL.
    if (['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      try {
        await writeSynced(targetPath, text, 'wx');
        return true;
      } catch (wxError) {
        if (wxError?.code === 'EEXIST') return false;
        throw wxError;
      }
    }
    throw error;
  }
}

async function readIfPresent(file) {
  try { return await readFile(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function unlinkQuiet(file) {
  try { await unlink(file); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function unlinkIfMatches(file, expectedText) {
  const current = await readIfPresent(file);
  if (current === expectedText) await unlinkQuiet(file);
}

async function acquireDirectoryLock(directory) {
  const lockFile = path.join(directory, LOCK);
  const reclaimFile = path.join(directory, RECLAIM);
  const nonce = randomBytes(16).toString('hex');
  const { server, port } = await startLockServer(nonce);
  const lockText = `${JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, port, nonce })}\n`;
  const tempFile = path.join(directory, `${LOCK}.${process.pid}.${nonce}.tmp`);

  const closeServer = () => new Promise(resolve => {
    try { server.close(() => resolve()); } catch { resolve(); }
  });

  try {
    await writeSynced(tempFile, lockText, 'w');
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await tryAcquirePath(tempFile, lockFile, lockText)) {
        await syncDirectory(directory);
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          try { await unlinkIfMatches(lockFile, lockText); } finally { await closeServer(); }
        };
      }
      const existingText = await readIfPresent(lockFile);
      if (existingText === null) continue;
      const existing = parseLock(existingText);
      if (existing && await probeLock(existing.port, existing.nonce)) {
        throw new StarterError('store', `the store at ${directory} is held by another open host`);
      }
      // Dead or malformed lock file: serialize reclamation through RECLAIM.
      if (!(await tryAcquirePath(tempFile, reclaimFile, lockText))) {
        const reclaimText = await readIfPresent(reclaimFile);
        if (reclaimText === null) continue;
        const reclaiming = parseLock(reclaimText);
        if (reclaiming && await probeLock(reclaiming.port, reclaiming.nonce)) {
          throw new StarterError('store', `the store at ${directory} is held by another open host`);
        }
        await unlinkIfMatches(reclaimFile, reclaimText);
        continue;
      }
      try {
        const rechecked = await readIfPresent(lockFile);
        if (rechecked === existingText) {
          await unlinkQuiet(lockFile);
        }
        if (await tryAcquirePath(tempFile, lockFile, lockText)) {
          await syncDirectory(directory);
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            try { await unlinkIfMatches(lockFile, lockText); } finally { await closeServer(); }
          };
        }
      } finally {
        await unlinkIfMatches(reclaimFile, lockText);
      }
    }
    throw new StarterError('store', `could not acquire the lock on ${directory}`);
  } catch (error) {
    await closeServer();
    throw error;
  } finally {
    try { await unlinkQuiet(tempFile); } catch { /* ignore temp cleanup failure */ }
  }
}

export async function fileStore(directory) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('directory must be a path');
  await mkdir(directory, { recursive: true });
  const checkpoint = path.join(directory, CHECKPOINT);
  const archive = path.join(directory, ARCHIVE);
  const events = path.join(directory, EVENTS);
  const tryInputs = path.join(directory, TRY_INPUTS);
  const runnerState = path.join(directory, RUNNER_STATE);
  await mendFile(archive);
  return {
    durable: true,
    directory,
    async readCheckpoint() {
      return existsSync(checkpoint) ? readFile(checkpoint, 'utf8') : null;
    },
    async writeCheckpoint(text) {
      const temporary = `${checkpoint}.tmp`;
      await writeSynced(temporary, text, 'w');
      await rename(temporary, checkpoint);
      await syncDirectory(directory);
    },
    async readChunks() {
      return (await readArchive(archive)).chunks;
    },
    async appendChunks(list) {
      if (!list.length) return;
      await mendFile(archive);
      await writeSynced(archive, list.map(chunk => `${JSON.stringify(chunk)}\n`).join(''), 'a');
    },
    async readLog() {
      await mendFile(events);
      return (await readCompleteLines(events)).lines;
    },
    async appendLog(line) {
      await mendFile(events);
      await writeSynced(events, `${line}\n`, 'a');
    },
    async readTryInputs() {
      await mendFile(tryInputs);
      return (await readCompleteLines(tryInputs)).lines;
    },
    async appendTryInput(line) {
      await mendFile(tryInputs);
      await writeSynced(tryInputs, `${line}\n`, 'a');
    },
    async readRunnerState() {
      return existsSync(runnerState) ? readFile(runnerState, 'utf8') : null;
    },
    async writeRunnerState(text) {
      const temporary = `${runnerState}.tmp`;
      await writeSynced(temporary, text, 'w');
      await rename(temporary, runnerState);
      await syncDirectory(directory);
    },
    acquireLock() {
      return acquireDirectoryLock(directory);
    },
  };
}
