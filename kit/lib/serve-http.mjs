// Local HTTP transport for `caveat serve --http PORT` (spec/caveat-serve-0.1.md).
// Listens on 127.0.0.1 only, requires a secret bearer token, refuses non-loopback
// Host headers, any Origin header, and non-JSON requests, and leaves restore,
// drainArchive and close off unless explicitly enabled.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';

export const HTTP_DEFAULT_DISABLED_OPS = Object.freeze(['restore', 'drainArchive', 'close']);

export function httpListenError(port, error, schema = 'caveat-serve/0.1') {
  return {
    schema,
    ready: false,
    error: { kind: 'http', message: `cannot listen on 127.0.0.1:${port}: ${error.message}` },
  };
}

const FLAG_FOR_OP = {
  restore: '--allow-restore',
  drainArchive: '--allow-drain-archive',
  close: '--allow-close',
};

function isLoopbackHost(header, port) {
  if (typeof header !== 'string') return false;
  const lower = header.toLowerCase();
  if (lower === `127.0.0.1:${port}` || lower === `localhost:${port}` || lower === `[::1]:${port}`) {
    return true;
  }
  return port === 80 && (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]');
}

function isJsonContentType(header) {
  if (typeof header !== 'string') return false;
  return header.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        resolve({ ok: true, text });
      } catch {
        resolve({ ok: false, message: 'request body must be valid UTF-8' });
      }
    });
    req.on('aborted', () => reject(new Error('request aborted')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = `${JSON.stringify(payload)}\n`;
  return new Promise(resolve => {
    if (res.writableEnded || res.destroyed) { resolve(); return; }
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolve(); } };
    res.once('close', finish);
    res.once('error', finish);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(body, finish);
  });
}

function checkDisabledOp(text, disabledSet) {
  if (disabledSet.size === 0) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { id = null, op } = parsed;
  if (typeof op === 'string' && disabledSet.has(op)) {
    const flag = FLAG_FOR_OP[op];
    const hint = flag ? `; start with ${flag} to enable it` : '';
    return { id, ok: false, error: { kind: 'request', message: `${op} is disabled over HTTP${hint}` } };
  }
  return null;
}

/**
 * Starts the loopback HTTP listener for a CaveatServer.
 * Returns `{ info, wait, close }` once bound to `127.0.0.1`.
 */
export async function startHttpServer({
  server,
  port,
  disabledOps = HTTP_DEFAULT_DISABLED_OPS,
  checkpoint = null,
  statePath = null,
  appendLog = null,
  logPath = null,
  token = randomBytes(32).toString('hex'),
  signals = true,
}) {
  const disabledSet = new Set(disabledOps);
  const disabled = [
    ...HTTP_DEFAULT_DISABLED_OPS.filter(op => disabledSet.has(op)),
    ...[...disabledSet].filter(op => !HTTP_DEFAULT_DISABLED_OPS.includes(op)),
  ];
  const expectedAuthDigest = createHash('sha256').update(`Bearer ${token}`, 'utf8').digest();
  const isAuthorized = header => {
    if (typeof header !== 'string') return false;
    const actualDigest = createHash('sha256').update(header, 'utf8').digest();
    return timingSafeEqual(actualDigest, expectedAuthDigest);
  };

  let boundPort = port;
  let closing = false;
  let finalized = false;
  let exitStatus = 0;
  let shouldCloseSession = false;
  let pendingInQueue = 0;
  let queue = Promise.resolve();
  let closeListenerPromise = null;

  let resolveDone;
  const donePromise = new Promise(resolve => { resolveDone = resolve; });

  const httpServer = http.createServer();

  const startClosingListener = () => {
    if (closeListenerPromise === null) {
      closeListenerPromise = new Promise(resolve => httpServer.close(() => resolve()));
    }
    return closeListenerPromise;
  };

  const cleanupSignals = () => {
    if (!signals) return;
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  };

  const finalize = async () => {
    if (finalized) return;
    finalized = true;
    cleanupSignals();
    const listeningClosed = startClosingListener();
    if (shouldCloseSession) {
      try { await server.close(); } catch { /* session already closed or trapped */ }
    }
    httpServer.closeIdleConnections();
    // Let responses sent with Connection: close finish flushing gracefully,
    // without letting a stalled client keep the process alive indefinitely.
    const forceClose = setTimeout(() => httpServer.closeAllConnections(), 1000);
    forceClose.unref();
    await listeningClosed;
    clearTimeout(forceClose);
    resolveDone(exitStatus);
  };

  const beginShutdown = (status, closeSession) => {
    if (!closing) {
      closing = true;
      exitStatus = status;
      shouldCloseSession = closeSession;
      startClosingListener();
      httpServer.closeIdleConnections();
    }
    if (pendingInQueue === 0) void finalize();
  };

  const onSignal = () => beginShutdown(0, true);

  const handleHttp = async (req, res, expectContinue) => {
    if (closing) {
      await sendJson(res, 503, { id: null, ok: false, error: { kind: 'closed', message: 'server is closing' } }, { Connection: 'close' });
      return;
    }
    if (!isLoopbackHost(req.headers.host, boundPort)) {
      await sendJson(res, 403, { id: null, ok: false, error: { kind: 'request', message: 'Host header must name a loopback address' } }, { Connection: 'close' });
      return;
    }
    if (Object.hasOwn(req.headers, 'origin')) {
      await sendJson(res, 403, { id: null, ok: false, error: { kind: 'request', message: 'requests with an Origin header are refused' } }, { Connection: 'close' });
      return;
    }
    if (!isAuthorized(req.headers.authorization)) {
      await sendJson(res, 401, { id: null, ok: false, error: { kind: 'request', message: 'missing or invalid Authorization bearer token' } }, { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
      return;
    }
    if (req.method !== 'POST') {
      await sendJson(res, 405, { id: null, ok: false, error: { kind: 'request', message: 'only POST is accepted' } }, { Allow: 'POST', Connection: 'close' });
      return;
    }
    if (req.url !== '/') {
      await sendJson(res, 404, { id: null, ok: false, error: { kind: 'request', message: 'POST / is the only endpoint' } }, { Connection: 'close' });
      return;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      await sendJson(res, 415, { id: null, ok: false, error: { kind: 'request', message: 'Content-Type must be application/json' } }, { Connection: 'close' });
      return;
    }
    if (expectContinue) res.writeContinue();
    let body;
    try {
      body = await readBody(req);
    } catch {
      return;
    }
    if (!body.ok) {
      await sendJson(res, 400, { id: null, ok: false, error: { kind: 'request', message: body.message } });
      return;
    }
    if (closing) {
      await sendJson(res, 503, { id: null, ok: false, error: { kind: 'closed', message: 'server is closing' } }, { Connection: 'close' });
      return;
    }

    pendingInQueue += 1;
    const run = async () => {
      try {
        if (closing) {
          await sendJson(res, 503, { id: null, ok: false, error: { kind: 'closed', message: 'server is closing' } }, { Connection: 'close' });
          return;
        }
        const disabledError = checkDisabledOp(body.text, disabledSet);
        if (disabledError !== null) {
          await sendJson(res, 403, disabledError);
          return;
        }
        const { response, exit, changed } = await server.handle(body.text);
        if (changed && appendLog !== null) {
          try {
            await appendLog();
          } catch (error) {
            closing = true;
            exitStatus = 1;
            shouldCloseSession = true;
            startClosingListener();
            await sendJson(res, 500, {
              id: response.id,
              ok: false,
              error: { kind: 'log', message: `cannot write ${logPath}: ${error.message}` },
            }, { Connection: 'close' });
            return;
          }
        }
        if (changed && checkpoint !== null) {
          try {
            await checkpoint();
          } catch (error) {
            closing = true;
            exitStatus = 1;
            shouldCloseSession = true;
            startClosingListener();
            await sendJson(res, 500, {
              id: response.id,
              ok: false,
              error: { kind: 'state', message: `cannot write ${statePath}: ${error.message}` },
            }, { Connection: 'close' });
            return;
          }
        }
        const status = response.ok ? 200 : (response.error?.kind === 'request' ? 400 : 500);
        if (typeof exit === 'number') {
          closing = true;
          exitStatus = exit;
          shouldCloseSession = exit !== 0;
          startClosingListener();
          await sendJson(res, status, response, { Connection: 'close' });
          return;
        }
        await sendJson(res, status, response);
      } finally {
        pendingInQueue -= 1;
        if (closing && pendingInQueue === 0) void finalize();
      }
    };
    const task = queue.then(run, run);
    queue = task;
    await task;
  };

  httpServer.on('request', (req, res) => { void handleHttp(req, res, false); });
  httpServer.on('checkContinue', (req, res) => { void handleHttp(req, res, true); });

  await new Promise((resolve, reject) => {
    const onError = error => {
      httpServer.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.removeListener('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen({ host: '127.0.0.1', port, exclusive: true });
  });

  const address = httpServer.address();
  boundPort = typeof address === 'object' && address !== null ? address.port : port;

  if (signals) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  const info = {
    url: `http://127.0.0.1:${boundPort}`,
    host: '127.0.0.1',
    port: boundPort,
    token,
    disabled,
  };

  return {
    info,
    wait: () => donePromise,
    close: async (closeSession = false) => {
      beginShutdown(0, closeSession);
      return donePromise;
    },
  };
}
