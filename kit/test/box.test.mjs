// Step 3 JavaScript capability-boxed WebAssembly task runner tests
// (caveat-lang/box, docs/design/boxed-tasks.md, spec/wit/caveat-task-0.1.0.wit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { real, repo } from './helpers.mjs';
import {
  COMPONENT_WORLD,
  HOST_INTERFACE,
  TRY_VERIFY_SCHEMA,
  createJcoBox,
  executeGrantedHttp,
  formatTryVerify,
  inspectComponent,
  isAllowedComponentImport,
  isBlockedIp,
  isLoopbackIp,
  normalizeGrant,
  normalizeHttpOrigin,
  parseTryInputs,
  validateProtectedDirs,
  validateTaskComponent,
  verifyTryInputs,
} from '../lib/box-node.mjs';
import { openRunner, RunnerError, TRY_INPUTS_SCHEMA } from '../lib/run.mjs';
import { memoryStore } from '../lib/starter.mjs';
import { fileStore } from '../lib/starter-node.mjs';
import {
  TRY_ERROR_MESSAGES,
  classifyTryError,
  formatTryError,
  formatTryErrorRecord,
} from '../lib/try-redact.mjs';

const cli = fileURLToPath(new URL('../bin/caveat.mjs', import.meta.url));
const kitDir = fileURLToPath(new URL('..', import.meta.url));
const boxNodeHref = new URL('../lib/box-node.mjs', import.meta.url).href;

const REFUND_PROGRAM = `
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
evidence provider_error from "the payment provider's error";
evidence ping_note from "concurrent app ping";
readings tickets from ticket limit 16;
readings approvals from manager limit 16;
readings starts from runner_log limit 16;
readings stops from runner_log limit 16;
readings receipts from provider limit 16;
readings failures from provider_error limit 16;
decisions refund limit 16;
identifiers limit 256;
state pending = 0;
state asked = 0;
state started = 0;
state stopped = 0;
state pings = 0;

agent support sends request_refund, ping;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded, refund_failed;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event ping;
event refund_started revision min 1 max 16, key id;
event refund_stopped revision min 1 max 16;
event refunded revision min 1 max 16, receipt id;
event refund_failed revision min 1 max 16;

on ping set pings = pings + 1;
on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve sample approvals = order;
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != history_count(refund) reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;
on refund_stopped when revision == history_count(refund) set stopped = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
on refund_failed sample failures = 1;
on refund_failed resolve revision(refund, revision) = 0 because latest(failures);

bind refund.status = if(not committed(refund), "none",
    if(reopened(refund), "reopened", if(resolved(refund), "paid or failed",
        if(stopped == history_count(refund), "needs a person", "asked"))));
bind refund.pings = pings;
`;

// ------------------------------------------------------------------ Component Model & Core Wasm binary builders

function u32Leb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function encodeName(str, tag = 0x00) {
  const utf8 = Buffer.from(str, 'utf8');
  return [tag, ...u32Leb(utf8.length), ...utf8];
}

function section(id, payload) {
  return [id, ...u32Leb(payload.length), ...payload];
}

/**
 * Builds a valid WebAssembly Component Model binary (version 0x0d, layer 0x01)
 * with exact section 10 (imports) and section 11 (exports), plus an optional
 * custom section carrying a test tag so mock jco.transpile can dispatch per component.
 */
function buildComponentBinary({
  imports = [HOST_INTERFACE],
  exports = ['perform', 'lookup'],
  tag = 'default',
  extraCustomBytes = 0,
} = {}) {
  const parts = [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];

  // Section 10: component imports (instance with type index 0 by default)
  if (imports.length > 0) {
    const body = [...u32Leb(imports.length)];
    for (const imp of imports) {
      const name = typeof imp === 'string' ? imp : imp.name;
      const desc = typeof imp === 'string' ? [0x05, 0x00]
        : (imp.desc ?? [imp.descTag ?? 0x05, 0x00]);
      const nameTag = name.includes(':') ? 0x01 : 0x00;
      body.push(...encodeName(name, nameTag), ...desc);
    }
    parts.push(...section(10, body));
  }

  // Section 11: component exports (func exports, sort 0x01, idx, no desc 0x00)
  if (exports.length > 0) {
    const body = [...u32Leb(exports.length)];
    exports.forEach((exp, idx) => {
      const name = typeof exp === 'string' ? exp : exp.name;
      const sort = typeof exp === 'string' ? 0x01 : (exp.sort ?? 0x01);
      body.push(...encodeName(name, 0x00), sort, ...u32Leb(idx), 0x00);
    });
    parts.push(...section(11, body));
  }

  // Section 0: custom section identifying the test behavior for the test jco adapter
  const customName = Buffer.from('caveat-test-tag', 'utf8');
  const tagBytes = Buffer.from(tag, 'utf8');
  const pad = extraCustomBytes > 0 ? new Array(extraCustomBytes).fill(0) : [];
  parts.push(...section(0, [...u32Leb(customName.length), ...customName, ...tagBytes, ...pad]));
  return new Uint8Array(parts);
}

function readCustomTag(bytes) {
  const marker = Buffer.from('caveat-test-tag', 'utf8');
  const buf = Buffer.from(bytes);
  const idx = buf.indexOf(marker);
  if (idx < 0) return 'default';
  return buf.subarray(idx + marker.length).toString('utf8').replace(/\0+$/, '');
}

// Real Core WebAssembly module: (module (func (export "spin") (loop (br 0))))
// Executes a genuine infinite WebAssembly CPU loop inside V8.
const CORE_WASM_INFINITE_LOOP = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // Type section: () -> ()
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  // Function section: func 0 has type 0
  0x03, 0x02, 0x01, 0x00,
  // Export section: export "spin" func 0
  0x07, 0x08, 0x01, 0x04, 0x73, 0x70, 0x69, 0x6e, 0x00, 0x00,
  // Code section: loop (blocktype empty 0x40), br 0, end, end
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b,
]);

// Real Core WebAssembly module whose exported "trap" runs `unreachable`.
const CORE_WASM_TRAP = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // Type section: () -> ()
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  // Function section: func 0 has type 0
  0x03, 0x02, 0x01, 0x00,
  // Export section: export "trap" func 0
  0x07, 0x08, 0x01, 0x04, 0x74, 0x72, 0x61, 0x70, 0x00, 0x00,
  // Code section: unreachable, end
  0x0a, 0x05, 0x01, 0x03, 0x00, 0x00, 0x0b,
]);

// Real Core WebAssembly module with UNBOUNDED memory (flags 0x00, initial 1 page)
// and exported grow(delta: i32) -> i32 executing `memory.grow`:
//   (module
//     (memory (export "mem") 1)
//     (func (export "grow") (param i32) (result i32)
//       (memory.grow (local.get 0))))
function buildCoreMemoryGrowerWasm(initialPages = 1) {
  const memPayload = [0x01, 0x00, ...u32Leb(initialPages)]; // 1 memory, unbounded (0x00)
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    // Type section: (i32) -> (i32)
    0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
    // Function section: func 0 type 0
    0x03, 0x02, 0x01, 0x00,
    // Memory section (id 5): initialPages, NO maximum (0x00)
    ...section(5, memPayload),
    // Export section: "mem" (mem 0), "grow" (func 0)
    0x07, 0x0e, 0x02,
    0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
    0x04, 0x67, 0x72, 0x6f, 0x77, 0x00, 0x00,
    // Code section: local.get 0 (0x20 0x00), memory.grow 0 (0x40 0x00), end (0x0b)
    0x0a, 0x08, 0x01, 0x06, 0x00, 0x20, 0x00, 0x40, 0x00, 0x0b,
  ]);
}

/**
 * Lightweight zero-dependency jco-compatible test transpiler. Produces real
 * `--instantiation async --no-nodejs-compat` JS glue + real core `.wasm`
 * modules executed inside box-worker.mjs against Caveat's real WASI 0.2 host.
 */
function makeTestJco(handlersByTag) {
  return {
    async transpile(bytes, options) {
      assert.equal(options.instantiation, 'sync');
      assert.equal(options.nodejsCompat, false);
      const tag = readCustomTag(bytes);
      const spec = handlersByTag[tag];
      if (!spec) throw new Error(`no test handler registered for tag ${tag}`);
      const files = new Map();
      files.set('task.js', spec.glue);
      for (const [name, wasmBytes] of Object.entries(spec.coreModules ?? {})) {
        files.set(name, wasmBytes);
      }
      return {
        files,
        imports: spec.imports ?? [HOST_INTERFACE],
        exports: [['perform', 'function'], ['lookup', 'function']],
      };
    },
  };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-box-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

// ------------------------------------------------------------------ 1. WIT contract consistency

test('spec/wit/caveat-task-0.1.0.wit matches the design note and declares use host.{request}', async () => {
  const witPath = path.join(repo, 'spec', 'wit', 'caveat-task-0.1.0.wit');
  const wit = await readFile(witPath, 'utf8');
  assert.match(wit, /^package caveat:task@0\.1\.0;/m);
  assert.match(wit, /\binterface host \{/);
  assert.match(wit, /\bworld task \{/);
  assert.match(wit, /\bimport host;/);
  assert.match(wit, /\buse host\.\{request\};/);
  assert.match(wit, /\bexport perform: func\(req: request\) -> result<_, string>;/);
  assert.match(wit, /\bexport lookup: func\(req: request\) -> result<_, string>;/);

  const design = await readFile(path.join(repo, 'docs', 'design', 'boxed-tasks.md'), 'utf8');
  const match = /```wit\r?\n([\s\S]*?)```/.exec(design);
  assert.ok(match, 'boxed-tasks.md must include a ```wit block');
  assert.equal(match[1].replaceAll('\r\n', '\n').trim(), wit.replaceAll('\r\n', '\n').trim());
});

// ------------------------------------------------------------------ 2. Component inspection & startup checks

test('compiled task request equality is a type import, not a capability', () => {
  const request = { name: 'request', desc: [0x03, 0x00, 0x00] };
  const info = validateTaskComponent(buildComponentBinary({ imports: [HOST_INTERFACE, request] }));
  assert.deepEqual(info.imports[1], { name: 'request', kind: 'type', typeBound: 'eq' });
  for (const imports of [
    [request], // the task interface must already be imported
    [HOST_INTERFACE, request, request],
    [HOST_INTERFACE, { name: 'other-record', desc: request.desc }],
    [HOST_INTERFACE, 'request'],
    [HOST_INTERFACE, { name: 'request', desc: [0x03, 0x01] }], // subresource
    [HOST_INTERFACE, { name: 'request', desc: [0x01, 0x00] }], // function
  ]) {
    assert.throws(() => validateTaskComponent(buildComponentBinary({ imports })), /disallowed interface/);
  }
});

test('inspectComponent and validateTaskComponent accept allowed WASI 0.2 imports and refuse disallowed or malformed binaries before touching the store', async () => {
  const valid = buildComponentBinary({
    imports: [
      HOST_INTERFACE,
      'wasi:cli/environment@0.2.2',
      'wasi:http/outgoing-handler@0.2.2',
      'wasi:filesystem/preopens@0.2.2',
      'wasi:sockets/tcp@0.2.2',
    ],
    exports: ['perform', 'lookup'],
  });
  const info = validateTaskComponent(valid);
  assert.equal(info.world, COMPONENT_WORLD);
  assert.equal(info.imports.length, 5);
  assert.deepEqual(info.exports.map(e => e.name), ['perform', 'lookup']);

  assert.equal(isAllowedComponentImport(HOST_INTERFACE), true);
  assert.equal(isAllowedComponentImport('wasi:http/outgoing-handler@0.2.6'), true);
  assert.equal(isAllowedComponentImport('wasi:http/outgoing-handler@0.3.0'), false);
  assert.equal(isAllowedComponentImport('wasi:nn/graph@0.2.0'), false);
  assert.equal(isAllowedComponentImport('custom:shell/exec@0.1.0'), false);
  assert.equal(isAllowedComponentImport('wasi:cli/environment'), false);

  // Core Wasm module is refused with a clear message.
  assert.throws(
    () => inspectComponent(CORE_WASM_INFINITE_LOOP),
    err => err instanceof RunnerError && err.kind === 'config' && /core WebAssembly module/.test(err.message),
  );
  // Truncated binary is refused.
  assert.throws(
    () => inspectComponent(new Uint8Array([0x00, 0x61, 0x73, 0x6d])),
    err => err instanceof RunnerError && err.kind === 'config',
  );
  // Missing lookup export is refused.
  const noLookup = buildComponentBinary({ imports: [HOST_INTERFACE], exports: ['perform'] });
  assert.throws(
    () => validateTaskComponent(noLookup),
    err => err instanceof RunnerError && err.kind === 'config' && /lookup/.test(err.message),
  );

  // Disallowed import fails openRunner BEFORE recording any start or writing store files.
  const evilImport = buildComponentBinary({
    imports: [HOST_INTERFACE, 'evil:host/shell@0.1.0'],
    exports: ['perform', 'lookup'],
  });
  let transpileCalled = false;
  const spyJco = {
    transpile() {
      transpileCalled = true;
      return { files: new Map() };
    },
  };
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const store = await fileStore(storeDir);
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store,
        agent: 'runner',
        box: createJcoBox({ jco: spyJco }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          component: evilImport,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /evil:host\/shell@0\.1\.0/.test(err.message),
    );
    assert.equal(transpileCalled, false, 'jco.transpile must never run on a component with disallowed imports');
    await assert.rejects(() => readFile(path.join(storeDir, 'events.jsonl')));
    await assert.rejects(() => readFile(path.join(storeDir, 'checkpoint.json')));
    await assert.rejects(() => readFile(path.join(storeDir, 'runner.json')));
  });

  // Oversized component binary and slow transpile are refused before touching the store.
  const big = buildComponentBinary({ extraCustomBytes: 2048 });
  assert.throws(
    () => validateTaskComponent(big, { maxComponentBytes: 512 }),
    err => err instanceof RunnerError && err.kind === 'config' && /maxComponentBytes/.test(err.message),
  );

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const store = await fileStore(storeDir);
    const slowJco = { transpile: () => new Promise(resolve => setTimeout(() => resolve({ files: new Map() }), 5000)) };
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store,
        agent: 'runner',
        box: createJcoBox({ jco: slowJco, prepareTimeout: 40 }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          component: valid,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /timed out/.test(err.message),
    );
  });

  // Mutual exclusivity of perform vs component and requirement for box option.
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const store = await fileStore(storeDir);
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store,
        agent: 'runner',
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          component: valid,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /box/.test(err.message),
    );
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store,
        agent: 'runner',
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          perform: () => {},
          grant: { clock: true },
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /grant/.test(err.message),
    );
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store,
        agent: 'runner',
        box: createJcoBox({ jco: spyJco }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          perform: () => {},
          component: valid,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /both perform and component/.test(err.message),
    );
  });
});

// ------------------------------------------------------------------ 3. Protected-path exclusions on grant.dirs

test('grants reaching the store (direct, parent, child or symlink), component, tasks module, program or Caveat package fail openRunner', async () => {
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const storeSub = path.join(storeDir, 'nested');
    const compDir = path.join(dir, 'comp');
    const progDir = path.join(dir, 'prog');
    const tasksDir = path.join(dir, 'tasks');
    const okDataDir = path.join(dir, 'data');
    const linkToStore = path.join(dir, 'link-to-store');

    await mkdir(storeSub, { recursive: true });
    await mkdir(compDir, { recursive: true });
    await mkdir(progDir, { recursive: true });
    await mkdir(tasksDir, { recursive: true });
    await mkdir(okDataDir, { recursive: true });

    const compPath = path.join(compDir, 'pay.wasm');
    const progPath = path.join(progDir, 'refund.cav');
    const tasksPath = path.join(tasksDir, 'tasks.mjs');
    await writeFile(compPath, buildComponentBinary({ tag: 'noop' }));
    await writeFile(progPath, REFUND_PROGRAM);
    await writeFile(tasksPath, 'export const tasks = [];\n');

    let symlinkCreated = false;
    try {
      await symlink(storeDir, linkToStore, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const noopJco = makeTestJco({
      noop: { glue: 'export async function instantiate() { return { perform() {}, lookup() {} }; }' },
    });
    const box = createJcoBox({ jco: noopJco });
    const protectedPaths = { program: progPath, tasks: tasksPath };

    const forbidden = [
      ['store direct', storeDir],
      ['store parent', dir],
      ['store child', storeSub],
      ...(symlinkCreated ? [['store symlink', linkToStore]] : []),
      ['component directory', compDir],
      ['program directory', progDir],
      ['tasks module directory', tasksDir],
      ['Caveat package root', kitDir],
      ['Caveat package subdir', path.join(kitDir, 'lib')],
    ];

    const resolvedStore = await fileStore(storeDir);
    for (const [label, targetPath] of forbidden) {
      await assert.rejects(
        () => openRunner({
          runtime: real,
          source: REFUND_PROGRAM,
          store: resolvedStore,
          agent: 'runner',
          box,
          protectedPaths,
          tasks: [{
            agent: 'payments',
            answers: 'refund',
            start: 'refund_started',
            stop: 'refund_stopped',
            component: compPath,
            grant: { dirs: [{ path: targetPath, guest: '/mnt', mode: 'ro' }] },
          }],
        }),
        err => err instanceof RunnerError && err.kind === 'config' && /overlaps/.test(err.message),
        `granting ${label} (${targetPath}) must be refused as overlapping a protected path`,
      );
    }

    // An unrelated sibling directory is accepted cleanly.
    const allowed = await validateProtectedDirs(
      [{ path: okDataDir, guest: '/data', mode: 'ro' }],
      { store: storeDir, program: progPath, tasks: tasksPath, components: [compPath] },
    );
    assert.equal(allowed.length, 1);
    assert.equal(allowed[0].guest, '/data');
  });
});

// ------------------------------------------------------------------ 4. HTTP origin allowlist, redirect denial, SSRF IP blocking & zero env

test('HTTP origin normalization, SSRF IP blocking, and DNS pinning enforce strict policy', async () => {
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('10.0.0.1'), true);
  assert.equal(isBlockedIp('172.16.5.1'), true);
  assert.equal(isBlockedIp('192.168.1.5'), true);
  assert.equal(isBlockedIp('169.254.169.254'), true);
  assert.equal(isBlockedIp('0.0.0.0'), true);
  assert.equal(isBlockedIp('224.0.0.1'), true);
  assert.equal(isBlockedIp('::'), true);
  assert.equal(isBlockedIp('::1'), true);
  assert.equal(isBlockedIp('fc00::1'), true);
  assert.equal(isBlockedIp('fe80::1'), true);
  assert.equal(isBlockedIp('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIp('::ffff:169.254.169.254'), true);
  assert.equal(isBlockedIp('64:ff9b::169.254.169.254'), true);
  assert.equal(isBlockedIp('2002:7f00:1::'), true);
  assert.equal(isBlockedIp('not-an-ip'), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);
  assert.equal(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946'), false);

  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('127.0.0.2'), false);

  // Bare hostname defaults to https://
  assert.equal(normalizeHttpOrigin('api.payments.example').origin, 'https://api.payments.example');
  // Plain http refused without opt-in, and refused for non-loopback or missing port even with opt-in
  assert.throws(() => normalizeHttpOrigin('http://127.0.0.1:8080'), RunnerError);
  assert.throws(() => normalizeHttpOrigin('http://example.com:8080', { allowLoopbackHttp: true }), RunnerError);
  assert.throws(() => normalizeHttpOrigin('http://localhost:8080', { allowLoopbackHttp: true }), RunnerError);
  assert.throws(() => normalizeHttpOrigin('http://127.0.0.1', { allowLoopbackHttp: true }), RunnerError);
  assert.throws(() => normalizeHttpOrigin('https://*.example.com'), RunnerError);
  assert.throws(() => normalizeHttpOrigin('https://user:pass@example.com'), RunnerError);
  assert.throws(() => normalizeHttpOrigin('https://example.com/path'), RunnerError);
  assert.throws(() => normalizeHttpOrigin('https://169.254.169.254'), RunnerError);
  assert.throws(() => normalizeHttpOrigin('https://127.0.0.1'), RunnerError);
  assert.equal(
    normalizeHttpOrigin('http://127.0.0.1:4567', { allowLoopbackHttp: true }).origin,
    'http://127.0.0.1:4567',
  );

  // DNS resolution returning private or metadata IP is blocked before connecting.
  const grant = normalizeGrant({ http: ['https://api.payments.example'] });
  const blockedMetadata = await executeGrantedHttp(
    { method: 'GET', url: 'https://api.payments.example/charge' },
    grant,
    { lookupFn: async () => [{ address: '169.254.169.254', family: 4 }] },
  );
  assert.deepEqual(blockedMetadata, { ok: false, errorTag: 'destination-IP-prohibited' });

  // Mixed public + private DNS answer also fails closed.
  const blockedMixed = await executeGrantedHttp(
    { method: 'GET', url: 'https://api.payments.example/charge' },
    grant,
    { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] },
  );
  assert.deepEqual(blockedMixed, { ok: false, errorTag: 'destination-IP-prohibited' });
});

test('boxed component reaches granted origin, is denied on ungranted origin and 302 redirect, and reads zero host env vars', async () => {
  let portBHits = 0;
  const serverB = await startHttpServer((_req, res) => {
    portBHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('SECRET_FROM_B');
  });
  const serverA = await startHttpServer((req, res) => {
    if (req.url === '/pay') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 're_port_a_ok' }));
      return;
    }
    if (req.url === '/redirect-to-b') {
      res.writeHead(302, { location: `${serverB.origin}/secret` });
      res.end();
      return;
    }
    if (req.url === '/oversized') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(16 * 1024, 0x41));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const glue = `
      export async function instantiate(_getCoreModule, imports) {
        const host = imports['caveat:task/host@0.1.0'];
        const env = imports['wasi:cli/environment@0.2.2'];
        const clocks = imports['wasi:clocks/wall-clock@0.2.2'];
        const rand = imports['wasi:random/random@0.2.2'];
        const seed = imports['wasi:random/insecure-seed@0.2.2'];
        const sockets = imports['wasi:sockets/tcp-create-socket@0.2.2'];
        const httpTypes = imports['wasi:http/types@0.2.2'];
        const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];

        function doGet(authority, pathWithQuery) {
          const req = new httpTypes.OutgoingRequest(new httpTypes.Fields());
          req.setMethod({ tag: 'get' });
          req.setScheme({ tag: 'HTTP' });
          req.setAuthority(authority);
          req.setPathWithQuery(pathWithQuery);
          const fut = httpOut.handle(req);
          const res = fut.get().val;
          if (res.tag === 'err') return { ok: false, errorTag: res.val.tag };
          const status = res.val.status();
          const locVals = res.val.headers().get('location');
          const location = locVals.length ? new TextDecoder().decode(locVals[0]) : null;
          const stream = res.val.consume().stream();
          const chunks = [];
          while (true) {
            try { chunks.push(stream.blockingRead(4096n)); } catch (e) { if (e?.tag === 'closed') break; throw e; }
          }
          const total = chunks.reduce((s, c) => s + c.length, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { merged.set(c, off); off += c.length; }
          return { ok: true, status, location, text: new TextDecoder().decode(merged) };
        }

        return {
          perform(req) {
            // 1. Zero host environment variables and zero ungranted clock/random/sockets.
            if (env.getEnvironment().length !== 0) throw new Error('leaked env');
            if (env.getArguments().length !== 0) throw new Error('leaked argv');
            const now = clocks.now();
            if (now.seconds !== 0n || now.nanoseconds !== 0) throw new Error('leaked clock');
            const s = seed.insecureSeed();
            if (s[0] !== 0n || s[1] !== 0n) throw new Error('leaked insecure seed');
            let randDenied = false;
            try { rand.getRandomBytes(8n); } catch { randDenied = true; }
            if (!randDenied) throw new Error('random should be denied');
            let socketDenied = false;
            try { sockets.createTcpSocket('ipv4'); } catch { socketDenied = true; }
            if (!socketDenied) throw new Error('sockets should be denied');

            // 2. Allowed PORT_A succeeds.
            const okA = doGet('127.0.0.1:${serverA.port}', '/pay');
            if (!okA.ok || okA.status !== 200) throw new Error('PORT_A failed');
            const parsed = JSON.parse(okA.text);

            // 3. Ungranted PORT_B is denied.
            const denyB = doGet('127.0.0.1:${serverB.port}', '/secret');
            if (denyB.ok || denyB.errorTag !== 'HTTP-request-denied') throw new Error('PORT_B should be denied');

            // 4. 302 redirect from PORT_A to PORT_B is NOT auto-followed, and following Location is denied.
            const redir = doGet('127.0.0.1:${serverA.port}', '/redirect-to-b');
            if (!redir.ok || redir.status !== 302) throw new Error('expected raw 302');
            const follow = doGet('127.0.0.1:${serverB.port}', '/secret');
            if (follow.ok || follow.errorTag !== 'HTTP-request-denied') throw new Error('redirect follow must be denied');

            // 5. Response body past maxHttpBytes is refused.
            const over = doGet('127.0.0.1:${serverA.port}', '/oversized');
            if (over.ok || over.errorTag !== 'HTTP-response-body-size') throw new Error('oversized must fail');

            // 6. Report valid receipt.
            const reply = host.report('refunded', JSON.stringify({ receipt: parsed.receipt }));
            if (reply.tag !== 'accepted') throw new Error('expected accepted reply');
          },
          lookup() {},
        };
      }
    `;

    const componentBytes = buildComponentBinary({
      imports: [
        HOST_INTERFACE,
        'wasi:cli/environment@0.2.2',
        'wasi:clocks/wall-clock@0.2.2',
        'wasi:random/random@0.2.2',
        'wasi:random/insecure-seed@0.2.2',
        'wasi:sockets/tcp-create-socket@0.2.2',
        'wasi:http/types@0.2.2',
        'wasi:http/outgoing-handler@0.2.2',
      ],
      tag: 'http-confinement',
    });

    await withTempDir(async dir => {
      const storeDir = path.join(dir, 'store');
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: await fileStore(storeDir),
        agent: 'runner',
        box: createJcoBox({ jco: makeTestJco({ 'http-confinement': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 1,
          timeout: 5000,
          component: componentBytes,
          grant: {
            http: [serverA.origin],
            allowLoopbackHttp: true,
            maxHttpBytes: 4096,
          },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'H-1', amount: 120 }, { agent: 'support' });
        await runner.send('approve', { order: 'H-1' }, { agent: 'manager' });
        await runner.idle();

        assert.equal(portBHits, 0, 'ungranted PORT_B must never receive a single HTTP request');
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
        const explained = await runner.explain();
        assert.equal(explained.events.length, 4);
        assert.equal(explained.events[3].payload.receipt, 're_port_a_ok');
      } finally {
        await runner.close();
      }
    });
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

// ------------------------------------------------------------------ 5. Timeout termination: real Wasm infinite loop + hung HTTP + concurrent send

test('infinite WebAssembly CPU loop is terminated on timeout, retried with same key, without blocking concurrent runner.send', async () => {
  // Server tracks attempts and records the exact request.key from each try.
  const seenKeys = [];
  const server = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const key = u.searchParams.get('key');
    seenKeys.push(key);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attempt: seenKeys.length }));
  });

  try {
    const glue = `
      export async function instantiate(getCoreModule, imports, instantiateCore) {
        const host = imports['caveat:task/host@0.1.0'];
        const httpTypes = imports['wasi:http/types@0.2.2'];
        const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];
        const mod = await getCoreModule('spin.core.wasm');
        const core = await instantiateCore(mod, {});
        return {
          perform(req) {
            const outReq = new httpTypes.OutgoingRequest(new httpTypes.Fields());
            outReq.setMethod({ tag: 'get' });
            outReq.setScheme({ tag: 'HTTP' });
            outReq.setAuthority('127.0.0.1:${server.port}');
            outReq.setPathWithQuery('/try?key=' + encodeURIComponent(req.key));
            const res = httpOut.handle(outReq).get().val.val;
            const chunk = res.consume().stream().blockingRead(4096n);
            const { attempt } = JSON.parse(new TextDecoder().decode(chunk));
            if (attempt === 1) {
              // Genuine WebAssembly infinite CPU loop: only worker.terminate() can stop it!
              core.exports.spin();
            }
            host.report('refunded', JSON.stringify({ receipt: 're_after_loop_' + attempt }));
          },
          lookup() {},
        };
      }
    `;

    const componentBytes = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:http/types@0.2.2', 'wasi:http/outgoing-handler@0.2.2'],
      tag: 'wasm-infinite-loop',
    });

    await withTempDir(async dir => {
      const storeDir = path.join(dir, 'store');
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: await fileStore(storeDir),
        agent: 'runner',
        generateKey: () => 'rk_same_loop_key',
        box: createJcoBox({
          jco: makeTestJco({
            'wasm-infinite-loop': { glue, coreModules: { 'spin.core.wasm': CORE_WASM_INFINITE_LOOP } },
          }),
        }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 2,
          // The deadline includes worker startup on loaded CI machines.
          timeout: 1500,
          component: componentBytes,
          grant: { http: [server.origin], allowLoopbackHttp: true },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'L-1', amount: 80 }, { agent: 'support' });
        await runner.send('approve', { order: 'L-1' }, { agent: 'manager' });

        // Concurrent runner.send while the Wasm infinite loop is spinning inside the Worker.
        const pingResult = await runner.send('ping', {}, { agent: 'support' });
        assert.equal(pingResult.accepted, true);
        assert.equal(runner.view().bindings.refund.pings, 1);

        await runner.idle();
        assert.deepEqual(seenKeys, ['rk_same_loop_key', 'rk_same_loop_key']);
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
        // D122: runner.json says why the first try failed.
        const state = JSON.parse(await readFile(path.join(storeDir, 'runner.json'), 'utf8'));
        assert.deepEqual(state.requests['refund@1'].failures, [{ step: 'perform', attempt: 1, reason: 'timed_out' }]);
      } finally {
        await runner.close();
      }
    });
  } finally {
    await server.close();
  }
});

test('hung HTTP endpoint is aborted and terminated on timeout, retried with same key, without blocking concurrent runner.send', async () => {
  const seenKeys = [];
  const hungSockets = [];
  const server = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    seenKeys.push(u.searchParams.get('key'));
    if (seenKeys.length === 1) {
      // Never respond on try 1!
      hungSockets.push(res.socket);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ receipt: 're_retry_ok' }));
  });

  try {
    const glue = `
      export async function instantiate(_getCoreModule, imports) {
        const host = imports['caveat:task/host@0.1.0'];
        const httpTypes = imports['wasi:http/types@0.2.2'];
        const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];
        return {
          perform(req) {
            const outReq = new httpTypes.OutgoingRequest(new httpTypes.Fields());
            outReq.setMethod({ tag: 'get' });
            outReq.setScheme({ tag: 'HTTP' });
            outReq.setAuthority('127.0.0.1:${server.port}');
            outReq.setPathWithQuery('/pay?key=' + encodeURIComponent(req.key));
            const res = httpOut.handle(outReq).get().val;
            if (res.tag === 'err') return;
            const chunk = res.val.consume().stream().blockingRead(4096n);
            const { receipt } = JSON.parse(new TextDecoder().decode(chunk));
            host.report('refunded', JSON.stringify({ receipt }));
          },
          lookup() {},
        };
      }
    `;

    const componentBytes = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:http/types@0.2.2', 'wasi:http/outgoing-handler@0.2.2'],
      tag: 'hung-http',
    });

    await withTempDir(async dir => {
      const storeDir = path.join(dir, 'store');
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: await fileStore(storeDir),
        agent: 'runner',
        generateKey: () => 'rk_same_hung_key',
        box: createJcoBox({ jco: makeTestJco({ 'hung-http': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 2,
          // The deadline includes worker startup on loaded CI machines.
          timeout: 1500,
          component: componentBytes,
          grant: { http: [server.origin], allowLoopbackHttp: true },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'HUNG-1', amount: 45 }, { agent: 'support' });
        await runner.send('approve', { order: 'HUNG-1' }, { agent: 'manager' });

        // Concurrent send must succeed while try 1 is blocked on the hung HTTP server.
        const pingResult = await runner.send('ping', {}, { agent: 'support' });
        assert.equal(pingResult.accepted, true);

        await runner.idle();
        assert.deepEqual(seenKeys, ['rk_same_hung_key', 'rk_same_hung_key']);
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      } finally {
        for (const s of hungSockets) try { s.destroy(); } catch { /* ignore */ }
        await runner.close();
      }
    });
  } finally {
    await server.close();
  }
});

// ------------------------------------------------------------------ 6. Memory ceiling & report size cap

test('grant.memoryMb clamps core Wasm linear memory growth and maxReportBytes refuses oversized report payloads', async () => {
  const glue = `
    export async function instantiate(getCoreModule, imports, instantiateCore) {
      const host = imports['caveat:task/host@0.1.0'];
      const mod = await getCoreModule('mem.core.wasm');
      const core = await instantiateCore(mod, {});
      return {
        perform() {
          // grant.memoryMb = 1 => 16 pages max. Start at 1 page; +1 succeeds (prev 1), +32 must fail (-1)!
          const okGrow = core.exports.grow(1);
          if (okGrow !== 1) throw new Error('expected grow(1) to return 1, got ' + okGrow);
          const blockedGrow = core.exports.grow(32);
          if (blockedGrow !== -1) throw new Error('expected grow(32) past memoryMb to return -1, got ' + blockedGrow);

          // Oversized report payload must be refused cleanly without touching the store.
          const huge = JSON.stringify({ receipt: 'x'.repeat(2048) });
          const refused = host.report('refunded', huge);
          if (refused.tag !== 'refused' || refused.val.code !== 'payload_invalid') {
            throw new Error('expected oversized report refusal, got ' + JSON.stringify(refused));
          }

          const accepted = host.report('refunded', JSON.stringify({ receipt: 're_mem_ok' }));
          if (accepted.tag !== 'accepted') throw new Error('expected accepted');
        },
        lookup() {},
      };
    }
  `;

  const componentBytes = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'mem-cap' });

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({
        jco: makeTestJco({
          'mem-cap': { glue, coreModules: { 'mem.core.wasm': buildCoreMemoryGrowerWasm(1) } },
        }),
        maxReportBytes: 256,
      }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
        grant: { memoryMb: 1 },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'M-1', amount: 20 }, { agent: 'support' });
      await runner.send('approve', { order: 'M-1' }, { agent: 'manager' });
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    } finally {
      await runner.close();
    }
  });
});

// D119: a core module defining `count` memories of 1 page each, with no maximum.
function coreModuleDefiningMemories(count) {
  const payload = [...u32Leb(count)];
  for (let i = 0; i < count; i++) payload.push(0x00, 0x01);
  return [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...section(5, payload)];
}

// D119: a core module that imports its memory ("env" "memory", 1 page) and defines none.
function coreModuleImportingMemory() {
  const coreName = text => [...u32Leb(Buffer.byteLength(text)), ...Buffer.from(text, 'utf8')];
  const payload = [0x01, ...coreName('env'), ...coreName('memory'), 0x02, 0x00, 0x01];
  return [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...section(2, payload)];
}

test('D119: a component that defines more than one linear memory is refused at startup, at any depth', () => {
  const base = buildComponentBinary({ imports: [HOST_INTERFACE] });
  const withSections = (...extra) => new Uint8Array([...base, ...extra.flat()]);
  const oneMemory = section(1, coreModuleDefiningMemories(1));
  const importsMemory = section(1, coreModuleImportingMemory());

  assert.equal(validateTaskComponent(withSections(oneMemory)).world, COMPONENT_WORLD);
  assert.equal(validateTaskComponent(withSections(oneMemory, importsMemory)).world, COMPONENT_WORLD);
  assert.throws(
    () => validateTaskComponent(withSections(oneMemory, oneMemory)),
    /component defines 2 linear memories; a boxed task may define only one, so that its memory limit holds for the whole try/,
  );
  const nested = section(4, [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00, ...oneMemory]);
  assert.throws(() => validateTaskComponent(withSections(oneMemory, nested)), /component defines 2 linear memories/);
  assert.throws(
    () => validateTaskComponent(withSections(section(1, coreModuleDefiningMemories(2)))),
    /component defines 2 linear memories/,
  );
  assert.throws(
    () => validateTaskComponent(withSections(section(1, [0x01, 0x02, 0x03, 0x04, 0x01, 0x00, 0x00, 0x00]))),
    /core module without the WebAssembly header/,
  );
});

test('D119: grant.memoryMb holds for the whole try: one memory reaches it and a second memory is refused', async () => {
  const glue = `
    export function instantiate(getCoreModule, imports, instantiateCore) {
      const host = imports['caveat:task/host@0.1.0'];
      const mod = getCoreModule('mem.core.wasm');
      const core = instantiateCore(mod, {});
      const checks = [];
      // grant.memoryMb = 1 => 16 pages for the whole try. The memory starts at 1 page.
      checks.push(core.exports.grow(15) === 1 ? 'grew-to-grant' : 'grow-failed');
      checks.push(core.exports.grow(1) === -1 ? 'held-at-grant' : 'grew-past-grant');
      try {
        instantiateCore(mod, {});
        checks.push('second-memory-created');
      } catch (error) {
        checks.push(/second linear memory/.test(error.message) ? 'second-memory-refused' : 'other-' + error.message);
      }
      try {
        instantiateCore(new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])), {});
        checks.push('foreign-module-run');
      } catch (error) {
        checks.push(/did not load/.test(error.message) ? 'foreign-module-refused' : 'other-' + error.message);
      }
      return {
        perform() {
          const reply = host.report('refunded', JSON.stringify({ receipt: checks.join('.') }));
          if (reply.tag !== 'accepted') throw new Error('expected accepted: ' + JSON.stringify(reply));
        },
        lookup() {},
      };
    }
  `;

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({
        jco: makeTestJco({
          'whole-try': { glue, coreModules: { 'mem.core.wasm': buildCoreMemoryGrowerWasm(1) } },
        }),
      }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'whole-try' }),
        grant: { memoryMb: 1 },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'D119-1', amount: 20 }, { agent: 'support' });
      await runner.send('approve', { order: 'D119-1' }, { agent: 'manager' });
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(
        lines.filter(l => l.event === 'refunded').map(l => l.payload.receipt),
        ['grew-to-grant.held-at-grant.second-memory-refused.foreign-module-refused'],
      );
    } finally {
      await runner.close();
    }
  });
});

test('D122: a boxed try or lookup that traps or throws is recorded as an error, and onError gets its message', async () => {
  const glue = `
    export function instantiate(getCoreModule, imports, instantiateCore) {
      const core = instantiateCore(getCoreModule('trap.core.wasm'), {});
      return {
        perform() { core.exports.trap(); },
        lookup() { throw new Error('provider said 502'); },
      };
    }
  `;

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const reports = [];
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      onError: report => { reports.push(report); },
      box: createJcoBox({
        jco: makeTestJco({ traps: { glue, coreModules: { 'trap.core.wasm': CORE_WASM_TRAP } } }),
      }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'traps' }),
        grant: {},
      }],
    });
    try {
      await runner.send('request_refund', { order: 'D122-1', amount: 20 }, { agent: 'support' });
      await runner.send('approve', { order: 'D122-1' }, { agent: 'manager' });
      await runner.idle();
      // The box used to end such a try as if it had returned, so the runner
      // could not tell a trap from a task that had nothing to report.
      const failures = [{ step: 'perform', attempt: 1, reason: 'error' }, { step: 'lookup', reason: 'error' }];
      assert.deepEqual(runner.needsAttention()[0].failures, failures);
      const state = JSON.parse(await readFile(path.join(storeDir, 'runner.json'), 'utf8'));
      assert.deepEqual(state.requests['refund@1'].failures, failures);
      assert.deepEqual(reports.map(report => report.step), ['perform', 'lookup']);
      assert.match(reports[0].error.message, /unreachable/);
      assert.equal(reports[1].error.message, 'provider said 502');
    } finally {
      await runner.close();
    }
  });
});

// ------------------------------------------------------------------ 7. Wall Rules 1, 2, 5 & 6 (refused reports leave events.jsonl unchanged; lookup & stop)

test('hostile reports outside agent sends or with another revision receive refused(refusal) and leave events.jsonl byte-for-byte unchanged', async () => {
  const glue = `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      return {
        perform(req) {
          if (!host.waiting()) throw new Error('expected waiting() true');
          // 1. Disallowed event (belongs to manager, not payments).
          const r1 = host.report('approve', JSON.stringify({ order: 'FORGED' }));
          if (r1.tag !== 'refused' || r1.val.origin !== 'input' || r1.val.code !== 'unknown_event') {
            throw new Error('expected unknown_event refusal: ' + JSON.stringify(r1));
          }
          // 2. Conflicting revision.
          const r2 = host.report('refunded', JSON.stringify({ revision: Number(req.revision) + 1, receipt: 're_wrong' }));
          if (r2.tag !== 'refused' || r2.val.origin !== 'input' || r2.val.code !== 'payload_invalid') {
            throw new Error('expected payload_invalid refusal: ' + JSON.stringify(r2));
          }
          // 3. Invalid JSON & non-object JSON.
          const r3 = host.report('refunded', '{not-json');
          if (r3.tag !== 'refused' || r3.val.code !== 'payload_invalid') throw new Error('expected invalid JSON refusal');
          const r4 = host.report('refunded', '[1, 2, 3]');
          if (r4.tag !== 'refused' || r4.val.code !== 'payload_invalid') throw new Error('expected array JSON refusal');
          // Intentionally report nothing valid in perform so give-up calls lookup!
        },
        lookup(req) {
          // Verify request.key and request.revision (BigInt) arrived cleanly and settle via lookup.
          if (req.revision !== 1n || req.key !== 'rk_wall_key') throw new Error('bad lookup req');
          const ok = host.report('refunded', JSON.stringify({ receipt: 're_from_lookup' }));
          if (ok.tag !== 'accepted') throw new Error('expected lookup accept');
        },
      };
    }
  `;

  const componentBytes = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'wall-rules' });

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      generateKey: () => 'rk_wall_key',
      box: createJcoBox({ jco: makeTestJco({ 'wall-rules': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
      }],
    });
    try {
      await runner.send('request_refund', { order: 'W-1', amount: 55 }, { agent: 'support' });
      await runner.send('approve', { order: 'W-1' }, { agent: 'manager' });
      await runner.idle();

      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      // Only request_refund, approve, refund_started, refunded — ZERO forged or bad events written!
      assert.deepEqual(lines.map(l => [l.agent, l.event]), [
        ['support', 'request_refund'],
        ['manager', 'approve'],
        ['runner', 'refund_started'],
        ['payments', 'refunded'],
      ]);
      assert.equal(lines[3].payload.revision, 1);
      assert.equal(lines[3].payload.receipt, 're_from_lookup');
    } finally {
      await runner.close();
    }
  });
});

test('refused report alone leaves events.jsonl byte-for-byte unchanged and proceeds to stop', async () => {
  const glue = `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      return {
        perform() {
          host.report('approve', JSON.stringify({ order: 'FORGED' }));
          host.report('refunded', JSON.stringify({ revision: 99, receipt: 're_wrong' }));
        },
        lookup() {
          // Nothing to look up.
        },
      };
    }
  `;

  const componentBytes = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'wall-stop' });

  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({ jco: makeTestJco({ 'wall-stop': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
      }],
    });
    try {
      await runner.send('request_refund', { order: 'W-2', amount: 30 }, { agent: 'support' });
      await runner.send('approve', { order: 'W-2' }, { agent: 'manager' });
      await runner.idle();

      assert.equal(runner.view().bindings.refund.status, 'needs a person');
      assert.equal(runner.needsAttention().length, 1);
      assert.equal(runner.needsAttention()[0].reason, 'stopped');
      const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(lines.map(l => l.event), ['request_refund', 'approve', 'refund_started', 'refund_stopped']);
    } finally {
      await runner.close();
    }
  });
});

// ------------------------------------------------------------------ 8. Confined filesystem grants (ro, rw, traversal & symlink escape refusal)

test('grant.dirs confines reads and writes, enforces ro vs rw, and refuses traversal and symlink escapes', async () => {
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const outsideDir = path.join(dir, 'outside');
    const roDir = path.join(dir, 'ro-data');
    const rwDir = path.join(dir, 'rw-data');
    await mkdir(outsideDir, { recursive: true });
    await mkdir(roDir, { recursive: true });
    await mkdir(rwDir, { recursive: true });

    const secretFile = path.join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'TOP_SECRET');
    await writeFile(path.join(roDir, 'hello.txt'), 're_from_ro_file');

    let symlinkCreated = false;
    try {
      await symlink(secretFile, path.join(roDir, 'escape-link.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const glue = `
      export async function instantiate(_getCoreModule, imports) {
        const host = imports['caveat:task/host@0.1.0'];
        const preopens = imports['wasi:filesystem/preopens@0.2.2'];
        return {
          perform() {
            const dirs = new Map(preopens.getDirectories().map(([desc, guest]) => [guest, desc]));
            const ro = dirs.get('/ro');
            const rw = dirs.get('/rw');
            if (!ro || !rw) throw new Error('missing preopens');

            // 1. Reading inside /ro works.
            const f = ro.openAt({}, 'hello.txt', {}, { read: true });
            const [bytes] = f.read(1024n, 0n);
            f.close();
            const text = new TextDecoder().decode(bytes);
            if (text !== 're_from_ro_file') throw new Error('unexpected file text: ' + text);

            // 2. Writing to /ro is denied with 'read-only'.
            let roWriteErr = null;
            try { ro.openAt({}, 'nope.txt', { create: true }, { write: true }); } catch (e) { roWriteErr = e; }
            if (roWriteErr !== 'read-only') throw new Error('expected read-only on /ro, got ' + roWriteErr);

            // 3. Path traversal out of /ro is denied with 'not-permitted'.
            let travErr = null;
            try { ro.openAt({}, '../outside/secret.txt', {}, { read: true }); } catch (e) { travErr = e; }
            if (travErr !== 'not-permitted') throw new Error('expected not-permitted on traversal, got ' + travErr);

            // 4. Symlink escaping /ro is denied with 'not-permitted'.
            if (${JSON.stringify(symlinkCreated)}) {
              let symErr = null;
              try { ro.openAt({}, 'escape-link.txt', {}, { read: true }); } catch (e) { symErr = e; }
              if (symErr !== 'not-permitted') throw new Error('expected not-permitted on symlink escape, got ' + symErr);
            }

            // 5. Creating and writing inside /rw succeeds.
            const out = rw.openAt({}, 'receipt.txt', { create: true, truncate: true }, { write: true });
            out.write(new TextEncoder().encode('written-ok'), 0n);
            out.close();

            host.report('refunded', JSON.stringify({ receipt: text }));
          },
          lookup() {},
        };
      }
    `;

    const componentBytes = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2'],
      tag: 'fs-confinement',
    });

    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({ jco: makeTestJco({ 'fs-confinement': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
        grant: {
          dirs: [
            { path: roDir, guest: '/ro', mode: 'ro' },
            { path: rwDir, guest: '/rw', mode: 'rw' },
          ],
        },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'FS-1', amount: 12 }, { agent: 'support' });
      await runner.send('approve', { order: 'FS-1' }, { agent: 'manager' });
      await runner.idle();

      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      assert.equal(await readFile(path.join(rwDir, 'receipt.txt'), 'utf8'), 'written-ok');
    } finally {
      await runner.close();
    }
  });
});

test('D118: the WASI shim answers the file and web-call calls standard guests make', async () => {
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const outsideDir = path.join(dir, 'outside');
    const roDir = path.join(dir, 'ro-data');
    await mkdir(outsideDir, { recursive: true });
    await mkdir(roDir, { recursive: true });
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET');
    await writeFile(path.join(roDir, 'hello.txt'), 'hello');
    await writeFile(path.join(roDir, 'other.txt'), 'other');

    let symlinkCreated = false;
    try {
      await symlink(path.join(outsideDir, 'secret.txt'), path.join(roDir, 'escape-link.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const glue = `
      export async function instantiate(_getCoreModule, imports) {
        const host = imports['caveat:task/host@0.1.0'];
        const preopens = imports['wasi:filesystem/preopens@0.2.2'];
        const types = imports['wasi:filesystem/types@0.2.2'];
        const http = imports['wasi:http/types@0.2.2'];
        const same = (a, b) => typeof a.lower === 'bigint' && typeof a.upper === 'bigint'
          && a.lower === b.lower && a.upper === b.upper;
        const code = fn => { try { fn(); return 'ok'; } catch (e) { return e; } };
        return {
          perform() {
            const [[root]] = preopens.getDirectories();

            // wasi-libc opens a preopen's own folder as '.', hashes it, lists
            // it, and hashes every entry without following links.
            const self = root.openAt({ symlinkFollow: true }, '.', { directory: true }, { read: true });
            if (!same(self.metadataHash(), root.metadataHash())) throw new Error('. hashes differently');
            if (!self.isSameObject(root)) throw new Error('. is not its preopen');
            const names = [];
            const stream = self.readDirectory();
            for (let entry = stream.readDirectoryEntry(); entry; entry = stream.readDirectoryEntry()) {
              self.metadataHashAt({ symlinkFollow: false }, entry.name);
              names.push(entry.name);
            }
            const expected = ${JSON.stringify(symlinkCreated)}
              ? 'escape-link.txt,hello.txt,other.txt' : 'hello.txt,other.txt';
            if (names.sort().join(',') !== expected) throw new Error('listed ' + names.join(','));

            // The same path gives the same hash; another file another hash.
            const file = self.openAt({ symlinkFollow: true }, 'hello.txt', {}, { read: true });
            if (!same(file.metadataHash(), root.metadataHashAt({ symlinkFollow: true }, 'hello.txt'))) {
              throw new Error('hello.txt hashes differently through . and its preopen');
            }
            if (same(file.metadataHash(), root.metadataHashAt({ symlinkFollow: true }, 'other.txt'))) {
              throw new Error('two files share a hash');
            }
            if (file.isSameObject(root)) throw new Error('a file is its folder');

            // Refusals keep their codes.
            const missing = code(() => root.metadataHashAt({ symlinkFollow: true }, 'absent.txt'));
            if (missing !== 'no-entry') throw new Error('absent file: ' + missing);
            const parent = code(() => root.metadataHashAt({ symlinkFollow: false }, '../outside/secret.txt'));
            if (parent !== 'not-permitted') throw new Error('parent path: ' + parent);
            if (${JSON.stringify(symlinkCreated)}) {
              const link = root.statAt({ symlinkFollow: false }, 'escape-link.txt');
              if (link.type !== 'symbolic-link' || link.size !== 0n) throw new Error('link stat ' + link.type);
              const followed = code(() => root.statAt({ symlinkFollow: true }, 'escape-link.txt'));
              if (followed !== 'not-permitted') throw new Error('followed link: ' + followed);
              const opened = code(() => root.openAt({ symlinkFollow: true }, 'escape-link.txt', {}, { read: true }));
              if (opened !== 'not-permitted') throw new Error('opened link: ' + opened);
            }

            // Every descriptor call WASI 0.2 names exists; the ones the shim
            // does not provide answer unsupported instead of trapping.
            for (const name of ['readViaStream', 'writeViaStream', 'appendViaStream', 'advise', 'syncData',
              'getFlags', 'getType', 'setSize', 'setTimes', 'read', 'write', 'readDirectory', 'sync',
              'createDirectoryAt', 'stat', 'statAt', 'setTimesAt', 'linkAt', 'openAt', 'readlinkAt',
              'removeDirectoryAt', 'renameAt', 'symlinkAt', 'unlinkFileAt', 'isSameObject', 'metadataHash',
              'metadataHashAt']) {
              if (typeof types.Descriptor.prototype[name] !== 'function') throw new Error('Descriptor lacks ' + name);
            }
            for (const call of [() => file.sync(), () => file.syncData(), () => root.renameAt('hello.txt', root, 'moved.txt')]) {
              const answer = code(call);
              if (answer !== 'unsupported') throw new Error('unprovided call answered ' + answer);
            }
            file.close();

            // A finished web-call body hands back future trailers, holding none.
            if (typeof http.FutureTrailers !== 'function') throw new Error('no FutureTrailers');
            const trailers = http.IncomingBody.finish(undefined);
            if (!(trailers instanceof http.FutureTrailers)) throw new Error('finish gave no FutureTrailers');
            trailers.subscribe().block();
            const first = trailers.get();
            if (first?.tag !== 'ok' || first.val?.tag !== 'ok' || first.val.val !== undefined) {
              throw new Error('trailers: ' + JSON.stringify(first));
            }
            if (trailers.get()?.tag !== 'err') throw new Error('trailers taken twice');

            host.report('refunded', JSON.stringify({ receipt: 'shim-ok' }));
          },
          lookup() {},
        };
      }
    `;

    const componentBytes = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2', 'wasi:http/types@0.2.2'],
      tag: 'shim-calls',
    });

    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({ jco: makeTestJco({ 'shim-calls': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
        grant: { dirs: [{ path: roDir, guest: '/ro', mode: 'ro' }] },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'SHIM-1', amount: 12 }, { agent: 'support' });
      await runner.send('approve', { order: 'SHIM-1' }, { agent: 'manager' });
      await runner.idle();

      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(lines.filter(l => l.event === 'refunded').map(l => l.payload.receipt), ['shim-ok']);
    } finally {
      await runner.close();
    }
  });
});

// A guest that calls the WASI shim the way jco's generated code does: it
// drops a handle through Symbol.dispose and reads a result's error from the
// value thrown. `perform` is the body of a function returning the receipt.
async function runShimGuest(dir, { tag, perform, grant, lookupFn = undefined }) {
  const storeDir = path.join(dir, `store-${tag}`);
  const glue = `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      const preopens = imports['wasi:filesystem/preopens@0.2.2'];
      const types = imports['wasi:filesystem/types@0.2.2'];
      const http = imports['wasi:http/types@0.2.2'];
      const handler = imports['wasi:http/outgoing-handler@0.2.2'];
      const DISPOSE = Symbol.dispose ?? Symbol.for('dispose');
      const code = fn => { try { fn(); return 'ok'; } catch (e) { return e; } };
      return {
        perform() {
          const receipt = (() => { ${perform} })();
          host.report('refunded', JSON.stringify({ receipt }));
        },
        lookup() {},
      };
    }
  `;
  const runner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: await fileStore(storeDir),
    agent: 'runner',
    box: createJcoBox({ jco: makeTestJco({ [tag]: { glue } }), ...(lookupFn ? { lookupFn } : {}) }),
    tasks: [{
      agent: 'payments',
      answers: 'refund',
      start: 'refund_started',
      stop: 'refund_stopped',
      attempts: 1,
      timeout: 5000,
      component: buildComponentBinary({
        imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2',
          'wasi:http/types@0.2.2', 'wasi:http/outgoing-handler@0.2.2'],
        tag,
      }),
      grant,
    }],
  });
  try {
    await runner.send('request_refund', { order: `${tag}-1`, amount: 12 }, { agent: 'support' });
    await runner.send('approve', { order: `${tag}-1` }, { agent: 'manager' });
    await runner.idle();
  } finally {
    await runner.close();
  }
  const lines = (await readFile(path.join(storeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  return lines.filter(l => l.event === 'refunded').map(l => l.payload.receipt);
}

test('D126: dropping a file closes it, so a guest can open files one at a time past the 64-file limit', async () => {
  await withTempDir(async dir => {
    const data = path.join(dir, 'data');
    await mkdir(data);
    await writeFile(path.join(data, 'hello.txt'), 'hello');
    const receipts = await runShimGuest(dir, {
      tag: 'd126',
      grant: { dirs: [{ path: data, guest: '/data', mode: 'ro' }] },
      perform: `
        const [[root]] = preopens.getDirectories();
        const open = () => root.openAt({ symlinkFollow: true }, 'hello.txt', {}, { read: true });
        for (let i = 0; i < 70; i++) {
          const file = open();
          if (typeof file[DISPOSE] !== 'function') return 'fail-no-dispose';
          file[DISPOSE]();
        }
        // Files the guest still holds count: the 65th open is refused.
        const held = [];
        for (let i = 0; i < 64; i++) held.push(open());
        if (code(open) !== 'too-many-links') return 'fail-limit';
        held.pop()[DISPOSE]();
        if (code(open) !== 'ok') return 'fail-reopen';
        return 'd126-ok';
      `,
    });
    assert.deepEqual(receipts, ['d126-ok']);
  });
});

test('D127: refused web calls carry the payload their WASI case declares, under its WIT name', async () => {
  await withTempDir(async dir => {
    const receipts = await runShimGuest(dir, {
      tag: 'd127',
      grant: { http: ['https://dns-fails.example', 'https://metadata.example'] },
      lookupFn: async host => {
        if (host === 'dns-fails.example') throw new Error('getaddrinfo ENOTFOUND');
        return [{ address: '169.254.169.254', family: 4 }];
      },
      perform: `
        const send = authority => {
          const request = new http.OutgoingRequest(new http.Fields());
          request.setScheme({ tag: 'HTTPS' });
          request.setAuthority(authority);
          const outcome = handler.handle(request, undefined).get();
          if (outcome?.tag !== 'ok' || outcome.val?.tag !== 'err') return undefined;
          return outcome.val.val;
        };
        const dns = send('dns-fails.example');
        if (dns?.tag !== 'DNS-error') return 'fail-dns-tag';
        if (!dns.val || !('rcode' in dns.val) || !('infoCode' in dns.val)) return 'fail-dns-payload';
        const blocked = send('metadata.example');
        if (blocked?.tag !== 'destination-IP-prohibited' || 'val' in blocked) return 'fail-blocked';
        return 'd127-ok';
      `,
    });
    assert.deepEqual(receipts, ['d127-ok']);
  });
});

test('D128: a stream read or write that fails is last-operation-failed with its code, not a trap', async () => {
  await withTempDir(async dir => {
    const data = path.join(dir, 'data');
    await mkdir(path.join(data, 'sub'), { recursive: true });
    await writeFile(path.join(data, 'hello.txt'), 'hello');
    const receipts = await runShimGuest(dir, {
      tag: 'd128',
      grant: { dirs: [{ path: data, guest: '/data', mode: 'ro' }] },
      perform: `
        const [[root]] = preopens.getDirectories();
        // Reading a folder as a file, as Rust's fs::read_to_string does.
        const folder = root.openAt({ symlinkFollow: true }, 'sub', {}, { read: true });
        const read = code(() => folder.readViaStream(0n).blockingRead(1024n));
        if (read?.tag !== 'last-operation-failed') return 'fail-read';
        if (types.filesystemErrorCode(read.val) !== 'bad-descriptor') return 'fail-read-code';
        if (read.val.toDebugString() !== 'bad-descriptor') return 'fail-read-message';
        const file = root.openAt({ symlinkFollow: true }, 'hello.txt', {}, { read: true });
        const wrote = code(() => file.writeViaStream(0n).blockingWriteAndFlush(new Uint8Array([1])));
        if (wrote?.tag !== 'last-operation-failed') return 'fail-write';
        if (types.filesystemErrorCode(wrote.val) !== 'read-only') return 'fail-write-code';
        return 'd128-ok';
      `,
    });
    assert.deepEqual(receipts, ['d128-ok']);
  });
});

test('D129: a folder lists in name order (by UTF-8 bytes), as in the Python box', async () => {
  await withTempDir(async dir => {
    const data = path.join(dir, 'data');
    await mkdir(data);
    // Made out of order. Node's readdir already sorts by bytes on Linux and
    // macOS (libuv), but not on Windows, where NTFS lists _mid.txt last.
    for (const name of ['beta', '9.txt', 'zeta.txt', 'Alpha.txt', '10.txt', '_mid.txt']) {
      if (name === 'beta') await mkdir(path.join(data, name));
      else await writeFile(path.join(data, name), name);
    }
    const receipts = await runShimGuest(dir, {
      tag: 'd129',
      grant: { dirs: [{ path: data, guest: '/data', mode: 'ro' }] },
      perform: `
        const [[root]] = preopens.getDirectories();
        const names = [];
        const stream = root.readDirectory();
        for (let entry = stream.readDirectoryEntry(); entry; entry = stream.readDirectoryEntry()) names.push(entry.name);
        return names.join('-').replace(/[^A-Za-z0-9-]/g, '');
      `,
    });
    assert.deepEqual(receipts, ['10txt-9txt-Alphatxt-midtxt-beta-zetatxt']);
  });
});

test('D130: http-error-code answers none for an error that is not a web call error', async () => {
  await withTempDir(async dir => {
    const data = path.join(dir, 'data');
    await mkdir(data);
    await writeFile(path.join(data, 'hello.txt'), 'hello');
    const receipts = await runShimGuest(dir, {
      tag: 'd130',
      grant: { dirs: [{ path: data, guest: '/data', mode: 'ro' }] },
      perform: `
        const [[root]] = preopens.getDirectories();
        const file = root.openAt({ symlinkFollow: true }, 'hello.txt', {}, { read: true });
        const wrote = code(() => file.writeViaStream(0n).blockingWriteAndFlush(new Uint8Array([1])));
        if (wrote?.tag !== 'last-operation-failed') return 'fail-write';
        return http.httpErrorCode(wrote.val) === undefined ? 'd130-ok' : 'fail-not-none';
      `,
    });
    assert.deepEqual(receipts, ['d130-ok']);
  });
});

// What a guest's call answers: 'ok', 'refused' for a WASI `err` with no
// payload, or the header-error case it carries.
const ANSWER = `
  const answer = fn => {
    const got = code(fn);
    if (got === 'ok') return 'ok';
    if (got && typeof got === 'object' && 'payload' in got && got.payload === undefined) return 'refused';
    if (got && typeof got === 'object' && typeof got.tag === 'string') return got.tag;
    return 'trap';
  };
  const send = request => {
    const outcome = handler.handle(request, undefined).get();
    if (outcome?.tag !== 'ok') return 'no-outcome';
    return outcome.val?.tag === 'ok' ? outcome.val.val : outcome.val?.val?.tag;
  };
`;

test('D131: startup refuses WASI interfaces the box does not provide, and the box provides each one it allows', async () => {
  // Every WASI 0.2.4 interface; the box provides all but three.
  const wasi = [
    'wasi:cli/environment', 'wasi:cli/exit', 'wasi:cli/run', 'wasi:cli/stderr', 'wasi:cli/stdin', 'wasi:cli/stdout',
    'wasi:cli/terminal-input', 'wasi:cli/terminal-output', 'wasi:cli/terminal-stderr', 'wasi:cli/terminal-stdin',
    'wasi:cli/terminal-stdout', 'wasi:clocks/monotonic-clock', 'wasi:clocks/timezone', 'wasi:clocks/wall-clock',
    'wasi:filesystem/preopens', 'wasi:filesystem/types', 'wasi:http/incoming-handler', 'wasi:http/outgoing-handler',
    'wasi:http/types', 'wasi:io/error', 'wasi:io/poll', 'wasi:io/streams', 'wasi:random/insecure',
    'wasi:random/insecure-seed', 'wasi:random/random', 'wasi:sockets/instance-network', 'wasi:sockets/ip-name-lookup',
    'wasi:sockets/network', 'wasi:sockets/tcp', 'wasi:sockets/tcp-create-socket', 'wasi:sockets/udp',
    'wasi:sockets/udp-create-socket',
  ];
  const missing = new Set(['wasi:cli/run', 'wasi:clocks/timezone', 'wasi:http/incoming-handler']);
  assert.equal(new Set(wasi).size, 32);
  for (const name of wasi) {
    for (const version of ['0.2.0', '0.2.4', '0.2.10', '0.2.0-rc-2023-12-05']) {
      assert.equal(isAllowedComponentImport(`${name}@${version}`), !missing.has(name), `${name}@${version}`);
    }
    for (const version of ['0.3.0', '0.2', '']) {
      assert.equal(isAllowedComponentImport(`${name}@${version}`), false, `${name}@${version}`);
    }
  }
  assert.equal(isAllowedComponentImport('wasi:io/made-up@0.2.0'), false);
  for (const name of missing) {
    const component = buildComponentBinary({ imports: [HOST_INTERFACE, `${name}@0.2.4`] });
    assert.throws(() => validateTaskComponent(component), error => error.message.includes(`disallowed interface ${name}@0.2.4`));
  }

  // What startup allows is what the box's shim answers.
  await withTempDir(async dir => {
    const receipts = await runShimGuest(dir, {
      tag: 'd131',
      grant: {},
      perform: `return ${JSON.stringify(wasi)}.map(name => ((name + '@0.2.4') in imports ? '1' : '0')).join('');`,
    });
    assert.deepEqual(receipts, [wasi.map(name => (missing.has(name) ? '0' : '1')).join('')]);
  });
});

test('D132: request parts follow WASI rules, and the path goes out as the task set it', async () => {
  const seen = [];
  const server = await startHttpServer((req, res) => {
    seen.push(req.url);
    res.end('ok');
  });
  const setters = {
    path: [
      ['/a b', 'refused'], ['/a<b', 'refused'], ['/a`b', 'refused'], ['/q?x="y"', 'refused'], ['/tab\there', 'refused'],
      ['/a/../b/./c', 'ok'], ['/a\\b', 'ok'], ['/{"k"}', 'ok'], ["/q^?x='y'`", 'ok'], ['/café?q=ü#frag', 'ok'],
      ['rel', 'ok'],
    ],
    authority: [
      ['127.0.0.1:9/x', 'refused'], ['bad host', 'refused'], ['', 'refused'], ['a:1:2', 'refused'], ['[::1', 'refused'],
      ['::1]', 'refused'], ['user@', 'refused'], ['a%20b', 'refused'], ['[::1]:80', 'ok'], ['u:p%20w@host:80', 'ok'],
      ['user@127.0.0.1:9', 'ok'],
    ],
    method: [['GE T', 'refused'], ['PURGE', 'ok']],
    scheme: [['ht:tp', 'refused'], ['a b', 'refused'], ['x'.repeat(65), 'refused'], ['1http', 'ok'], ['', 'ok'], ['~', 'ok']],
  };
  const sent = [
    ["/café/../x?q='1'#frag", "/caf%C3%A9/../x?q='1'"],
    ['/a\\b', '/a\\b'],
    ['rel', '/rel'],
    [null, '/'],
  ];
  try {
    await withTempDir(async dir => {
      const receipts = await runShimGuest(dir, {
        tag: 'd132',
        grant: { http: [server.origin], allowLoopbackHttp: true },
        perform: `${ANSWER}
          const cases = ${JSON.stringify(setters)};
          const request = new http.OutgoingRequest(new http.Fields());
          const calls = {
            path: value => request.setPathWithQuery(value),
            authority: value => request.setAuthority(value),
            method: value => request.setMethod({ tag: 'other', val: value }),
            scheme: value => request.setScheme({ tag: 'other', val: value }),
          };
          for (const [part, list] of Object.entries(cases)) {
            for (const [value, expected] of list) {
              const got = answer(() => calls[part](value));
              if (got !== expected) return 'fail-' + part + ' ' + JSON.stringify(value) + ' ' + got;
            }
          }
          const make = path => {
            const out = new http.OutgoingRequest(new http.Fields());
            out.setScheme({ tag: 'HTTP' });
            out.setAuthority('127.0.0.1:${server.port}');
            if (path !== null) out.setPathWithQuery(path);
            return out;
          };
          for (const [path] of ${JSON.stringify(sent)}) {
            const response = send(make(path));
            if (typeof response?.status !== 'function' || response.status() !== 200) return 'fail-send ' + path;
          }
          // Only http and https are sent: any other scheme is HTTP-protocol-error.
          const other = make('/never');
          other.setScheme({ tag: 'other', val: 'http' });
          const refused = send(other);
          return refused === 'HTTP-protocol-error' ? 'd132-ok' : 'fail-other-scheme ' + refused;
        `,
      });
      assert.deepEqual(receipts, ['d132-ok']);
    });
    assert.deepEqual(seen, sent.map(([, target]) => target));
  } finally {
    await server.close();
  }
});

test('D132: the parent sends the target it is given, and refuses one that is not printable ASCII', async () => {
  const seen = [];
  const server = await startHttpServer((req, res) => {
    seen.push(req.url);
    res.end();
  });
  try {
    const grant = normalizeGrant({ http: [server.origin], allowLoopbackHttp: true });
    for (const target of ["/a/../b?x='y'", '/a\\b', '/caf%C3%A9']) {
      const reply = await executeGrantedHttp({ url: `${server.origin}/`, path: target }, grant);
      assert.equal(reply.ok, true, target);
    }
    assert.deepEqual(seen, ["/a/../b?x='y'", '/a\\b', '/caf%C3%A9']);
    for (const target of ['/a b', '/café', 'no-slash']) {
      const reply = await executeGrantedHttp({ url: `${server.origin}/`, path: target }, grant);
      assert.deepEqual(reply, { ok: false, errorTag: 'HTTP-request-URI-invalid' }, target);
    }
    assert.equal(seen.length, 3);
  } finally {
    await server.close();
  }
});

test('D133: header bytes reach the server and the guest unchanged, and control characters are refused', async () => {
  const seen = [];
  const server = await startHttpServer((req, res) => {
    // Node reads header values one character per byte.
    seen.push([...Buffer.from(req.headers['x-probe'] ?? '', 'latin1')], [...Buffer.from(req.headers['x-latin'] ?? '', 'latin1')]);
    res.setHeader('x-bytes', Buffer.from([0xe9, 0x7a]).toString('latin1'));
    res.end();
  });
  try {
    await withTempDir(async dir => {
      const receipts = await runShimGuest(dir, {
        tag: 'd133',
        grant: { http: [server.origin], allowLoopbackHttp: true },
        perform: `${ANSWER}
          const headers = new http.Fields();
          if (answer(() => headers.append('x-probe', new Uint8Array([0x63, 0x61, 0x66, 0xc3, 0xa9]))) !== 'ok') return 'fail-utf8';
          if (answer(() => headers.append('x-latin', new Uint8Array([0x61, 0xe9]))) !== 'ok') return 'fail-latin';
          for (const value of [[0x61, 0x01, 0x62], [0x61, 0x7f], [0x61, 0x0d, 0x0a, 0x78]]) {
            if (answer(() => headers.append('x-probe', new Uint8Array(value))) !== 'invalid-syntax') return 'fail-control ' + value;
          }
          if (answer(() => headers.append('x-tab', new Uint8Array([0x61, 0x09, 0x62]))) !== 'ok') return 'fail-tab';
          const request = new http.OutgoingRequest(headers);
          request.setScheme({ tag: 'HTTP' });
          request.setAuthority('127.0.0.1:${server.port}');
          const response = send(request);
          if (typeof response?.headers !== 'function') return 'fail-send ' + response;
          const got = response.headers().get('x-bytes');
          if (got.length !== 1 || got[0].join(',') !== '233,122') return 'fail-received ' + JSON.stringify(got.map(v => [...v]));
          return 'd133-ok';
        `,
      });
      assert.deepEqual(receipts, ['d133-ok']);
    });
    assert.deepEqual(seen, [[0x63, 0x61, 0x66, 0xc3, 0xa9], [0x61, 0xe9]]);
  } finally {
    await server.close();
  }
});

test('D134: a second take of a body or a stream answers err, not a trap', async () => {
  const server = await startHttpServer((_req, res) => res.end('hello'));
  try {
    await withTempDir(async dir => {
      const receipts = await runShimGuest(dir, {
        tag: 'd134',
        grant: { http: [server.origin], allowLoopbackHttp: true },
        perform: `${ANSWER}
          const request = new http.OutgoingRequest(new http.Fields());
          request.setScheme({ tag: 'HTTP' });
          request.setAuthority('127.0.0.1:${server.port}');
          const outgoing = request.body();
          if (answer(() => outgoing.write()) !== 'ok') return 'fail-write';
          if (answer(() => outgoing.write()) !== 'refused') return 'fail-write-twice';
          const response = send(request);
          let body;
          if (answer(() => { body = response.consume(); }) !== 'ok') return 'fail-consume';
          if (answer(() => response.consume()) !== 'refused') return 'fail-consume-twice';
          if (answer(() => body.stream()) !== 'ok') return 'fail-stream';
          if (answer(() => body.stream()) !== 'refused') return 'fail-stream-twice';
          return 'd134-ok';
        `,
      });
      assert.deepEqual(receipts, ['d134-ok']);
    });
  } finally {
    await server.close();
  }
});

test('D135: a dropped response no longer counts toward the 32 a try may hold', async () => {
  const server = await startHttpServer((_req, res) => res.end('ok'));
  try {
    await withTempDir(async dir => {
      const receipts = await runShimGuest(dir, {
        tag: 'd135',
        grant: { http: [server.origin], allowLoopbackHttp: true },
        perform: `${ANSWER}
          const make = () => {
            const request = new http.OutgoingRequest(new http.Fields());
            request.setScheme({ tag: 'HTTP' });
            request.setAuthority('127.0.0.1:${server.port}');
            return request;
          };
          // Each way a guest lets go of a response frees its place.
          for (let i = 0; i < 40; i++) {
            const future = handler.handle(make(), undefined);
            if (i % 4 === 0) { future[DISPOSE](); continue; }
            const response = future.get().val.val;
            future[DISPOSE]();
            if (i % 4 === 1) { response[DISPOSE](); continue; }
            const body = response.consume();
            response[DISPOSE]();
            if (i % 4 === 2) { body[DISPOSE](); continue; }
            http.IncomingBody.finish(body);
          }
          // Responses the guest still holds count: the 33rd is refused.
          const held = [];
          for (let i = 0; i < 32; i++) {
            const response = send(make());
            if (typeof response?.status !== 'function') return 'fail-held ' + i + ' ' + response;
            held.push(response);
          }
          if (send(make()) !== 'HTTP-request-denied') return 'fail-limit';
          held.pop()[DISPOSE]();
          return typeof send(make())?.status === 'function' ? 'd135-ok' : 'fail-after-drop';
        `,
      });
      assert.deepEqual(receipts, ['d135-ok']);
    });
  } finally {
    await server.close();
  }
});

test('D136: request objects follow WASI take-once, immutable and header rules', async () => {
  await withTempDir(async dir => {
    const receipts = await runShimGuest(dir, {
      tag: 'd136',
      grant: {},
      perform: `${ANSWER}
        const headers = new http.Fields();
        if (answer(() => headers.append('X-Name', new Uint8Array([0x61]))) !== 'ok') return 'fail-append';
        if (headers.entries()[0][0] !== 'x-name') return 'fail-lowercase';
        for (const [name, expected] of [['bad name', 'invalid-syntax'], ['', 'invalid-syntax'], ['Host', 'forbidden'],
          ['connection', 'forbidden'], ['transfer-encoding', 'forbidden'], ['x-ok', 'ok']]) {
          const got = answer(() => headers.set(name, [new Uint8Array([0x62])]));
          if (got !== expected) return 'fail-set ' + name + ' ' + got;
        }
        if (answer(() => headers.delete('host')) !== 'forbidden') return 'fail-delete-forbidden';
        if (answer(() => http.Fields.fromList([['x-a', new Uint8Array([0x61, 0x0a])]])) !== 'invalid-syntax') return 'fail-from-list';
        if (answer(() => http.Fields.fromList([['upgrade', new Uint8Array([0x61])]])) !== 'forbidden') return 'fail-from-list-forbidden';
        const request = new http.OutgoingRequest(headers);
        // A request's headers can be read but not changed; a clone can.
        const own = request.headers();
        if (own.get('x-name')[0]?.[0] !== 0x61) return 'fail-read';
        if (answer(() => own.append('x-more', new Uint8Array([0x63]))) !== 'immutable') return 'fail-immutable';
        if (answer(() => own.delete('x-name')) !== 'immutable') return 'fail-immutable-delete';
        if (answer(() => own.append('bad name', new Uint8Array([0x63]))) !== 'invalid-syntax') return 'fail-order';
        if (answer(() => own.clone().append('x-more', new Uint8Array([0x63]))) !== 'ok') return 'fail-clone';
        if (request.headers().has('x-more')) return 'fail-changed';
        // A request's body is taken once.
        if (answer(() => request.body()) !== 'ok') return 'fail-body';
        if (answer(() => request.body()) !== 'refused') return 'fail-body-twice';
        return 'd136-ok';
      `,
    });
    assert.deepEqual(receipts, ['d136-ok']);
  });
});

// ------------------------------------------------------------------ 9. CLI `caveat run` boxed component support

test('caveat run CLI reports actionable exit 2 when @bytecodealliance/jco is absent and runs boxed tasks exported with box', async () => {
  await withTempDir(async dir => {
    const progPath = path.join(dir, 'refund.cav');
    const compPath = path.join(dir, 'pay.wasm');
    const storeMissingJco = path.join(dir, 'store-no-jco');
    const storeWithBox = path.join(dir, 'store-with-box');
    const tasksModulePath = path.join(dir, 'boxed-tasks.mjs');

    await writeFile(progPath, REFUND_PROGRAM);
    await writeFile(compPath, buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'cli-box' }));

    // Case A: --component without @bytecodealliance/jco installed -> clean exit 2.
    const noJco = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          cli, 'run',
          '--agent', 'runner',
          '--component', `payments:refund:refund_started:refund_stopped=${compPath}`,
          '--store', storeMissingJco,
          progPath,
        ],
        { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.end();
    });
    assert.equal(noJco.code, 2, noJco.stdout + noJco.stderr);
    const readyFail = JSON.parse(noJco.stdout.trim());
    assert.equal(readyFail.ready, false);
    assert.equal(readyFail.error.kind, 'config');
    assert.match(readyFail.error.message, /@bytecodealliance\/jco/);

    // Case B: --tasks module exporting { agent, box, tasks } runs a boxed component over stdio.
    await writeFile(tasksModulePath, `
      import { createJcoBox } from ${JSON.stringify(boxNodeHref)};
      export const agent = 'runner';
      export const box = createJcoBox({
        jco: {
          transpile() {
            return {
              files: {
                'task.js': \`
                  export async function instantiate(_getCoreModule, imports) {
                    const host = imports['caveat:task/host@0.1.0'];
                    return {
                      perform(req) {
                        host.report('refunded', JSON.stringify({ receipt: 're_cli_' + req.revision }));
                      },
                      lookup() {},
                    };
                  }
                \`,
              },
              imports: ['caveat:task/host@0.1.0'],
            };
          },
        },
      });
      export const tasks = [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        component: ${JSON.stringify(compPath)},
      }];
    `);

    const ran = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, 'run', '--tasks', tasksModulePath, '--store', storeWithBox, progPath],
        { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.write(
        `${JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', payload: { order: 'CLI-1', amount: 19 }, agent: 'support' })}\n`
        + `${JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', payload: { order: 'CLI-1' }, agent: 'manager' })}\n`
        + `${JSON.stringify({ id: 3, op: 'idle' })}\n`
        + `${JSON.stringify({ id: 4, op: 'view' })}\n`
        + `${JSON.stringify({ id: 5, op: 'close' })}\n`,
      );
      child.stdin.end();
    });
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    const lines = ran.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines[0].ready, true);
    const viewLine = lines.find(l => l.id === 4);
    assert.equal(viewLine.view.bindings.refund.status, 'paid or failed');
  });
});

test('D125: caveat run loads @bytecodealliance/jco from the folder it runs in, as under npx or a global install', async () => {
  await withTempDir(async dir => {
    const progPath = path.join(dir, 'refund.cav');
    const compPath = path.join(dir, 'pay.wasm');
    await writeFile(progPath, REFUND_PROGRAM);
    await writeFile(compPath, buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'cli-d125' }));
    // The project's own copy: a stand-in with jco's package name and transpile().
    const jcoDir = path.join(dir, 'node_modules', '@bytecodealliance', 'jco');
    await mkdir(jcoDir, { recursive: true });
    await writeFile(path.join(jcoDir, 'package.json'), JSON.stringify({
      name: '@bytecodealliance/jco', version: '0.0.0-d125', type: 'module', exports: { '.': './api.js' },
    }));
    await writeFile(path.join(jcoDir, 'api.js'), `
      export function transpile() {
        return {
          files: {
            'task.js': \`
              export async function instantiate(_getCoreModule, imports) {
                const host = imports['caveat:task/host@0.1.0'];
                return {
                  perform(req) {
                    host.report('refunded', JSON.stringify({ receipt: 're_d125_' + req.revision }));
                  },
                  lookup() {},
                };
              }
            \`,
          },
          imports: ['caveat:task/host@0.1.0'],
        };
      }
    `);

    const ran = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          cli, 'run',
          '--agent', 'runner',
          '--component', `payments:refund:refund_started:refund_stopped=${compPath}`,
          '--store', path.join(dir, 'store'),
          progPath,
        ],
        { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.write(
        `${JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', payload: { order: 'D125', amount: 19 }, agent: 'support' })}\n`
        + `${JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', payload: { order: 'D125' }, agent: 'manager' })}\n`
        + `${JSON.stringify({ id: 3, op: 'idle' })}\n`
        + `${JSON.stringify({ id: 4, op: 'view' })}\n`
        + `${JSON.stringify({ id: 5, op: 'close' })}\n`,
      );
      child.stdin.end();
    });
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    const lines = ran.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines[0].ready, true, ran.stdout);
    assert.equal(lines.find(l => l.id === 4).view.bindings.refund.status, 'paid or failed');

    // A project copy that is found but fails to load is named, not reported missing.
    await writeFile(path.join(jcoDir, 'api.js'), "throw new Error('broken d125 install');\n");
    const broken = spawnSync(
      process.execPath,
      [
        cli, 'run',
        '--agent', 'runner',
        '--component', `payments:refund:refund_started:refund_stopped=${compPath}`,
        '--store', path.join(dir, 'store-broken'),
        progPath,
      ],
      { cwd: dir, input: '', encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(broken.status, 2, broken.stdout + broken.stderr);
    const failed = JSON.parse(broken.stdout.trim());
    assert.equal(failed.ready, false);
    assert.equal(failed.error.kind, 'config');
    assert.match(failed.error.message, /^cannot load @bytecodealliance\/jco from .*api\.js: broken d125 install$/);
  });
});

// ------------------------------------------------------------------ 10. Optional per-try boxed input log (caveat-try-inputs/0.1)

test('recordTryInputs is off by default and validates options and store capability at startup', async () => {
  const glue = `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      return {
        perform() { host.report('refunded', JSON.stringify({ receipt: 're_no_log' })); },
        lookup() {},
      };
    }
  `;
  const componentBytes = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'try-inputs-default-off' });
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: await fileStore(storeDir),
      agent: 'runner',
      box: createJcoBox({ jco: makeTestJco({ 'try-inputs-default-off': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
      }],
    });
    try {
      await runner.send('request_refund', { order: 'TI-0', amount: 10 }, { agent: 'support' });
      await runner.send('approve', { order: 'TI-0' }, { agent: 'manager' });
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    } finally {
      await runner.close();
    }
    await assert.rejects(() => access(path.join(storeDir, 'try-inputs.jsonl')));

    // Non-boolean recordTryInputs is refused.
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: memoryStore(),
        agent: 'runner',
        recordTryInputs: 'yes',
        box: createJcoBox({ jco: makeTestJco({ 'try-inputs-default-off': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          component: componentBytes,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'config' && /recordTryInputs/.test(err.message),
    );

    // Custom store lacking appendTryInput is refused at startup when recordTryInputs is true.
    const bareStore = memoryStore();
    delete bareStore.appendTryInput;
    await assert.rejects(
      () => openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: bareStore,
        agent: 'runner',
        recordTryInputs: true,
        box: createJcoBox({ jco: makeTestJco({ 'try-inputs-default-off': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          component: componentBytes,
        }],
      }),
      err => err instanceof RunnerError && err.kind === 'store' && /appendTryInput/.test(err.message),
    );
  });
});

test('recordTryInputs records fs, http (with redacted headers), clock, random, waiting and reports without leaking host paths', async () => {
  const server = await startHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=super-secret-cookie; HttpOnly',
        'X-Trace': 'trace-42',
      });
      res.end(JSON.stringify({ receipt: 're_logged_ok', echo: Buffer.concat(chunks).toString('utf8') }));
    });
  });

  try {
    await withTempDir(async dir => {
      const storeDir = path.join(dir, 'store');
      const docsDir = path.join(dir, 'secret-host-docs-dir');
      const outDir = path.join(dir, 'secret-host-out-dir');
      await mkdir(docsDir, { recursive: true });
      await mkdir(outDir, { recursive: true });
      const docText = 'Runtime dependencies: present (uses libfoo 2.1).\n';
      const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff]);
      await writeFile(path.join(docsDir, 'doc.txt'), docText);
      await writeFile(path.join(docsDir, 'blob.bin'), binBytes);

      const glue = `
        export async function instantiate(_getCoreModule, imports) {
          const host = imports['caveat:task/host@0.1.0'];
          const preopens = imports['wasi:filesystem/preopens@0.2.2'];
          const wall = imports['wasi:clocks/wall-clock@0.2.2'];
          const mono = imports['wasi:clocks/monotonic-clock@0.2.2'];
          const rand = imports['wasi:random/random@0.2.2'];
          const seed = imports['wasi:random/insecure-seed@0.2.2'];
          const httpTypes = imports['wasi:http/types@0.2.2'];
          const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];
          return {
            perform(req) {
              if (!host.waiting()) throw new Error('expected waiting');
              const dirs = new Map(preopens.getDirectories().map(([desc, guest]) => [guest, desc]));
              const docs = dirs.get('/docs');
              const out = dirs.get('/out');
              docs.statAt({}, 'doc.txt');
              const rd = docs.readDirectory();
              while (rd.readDirectoryEntry()) {}
              const f = docs.openAt({}, 'doc.txt', {}, { read: true });
              f.read(4096n, 0n);
              f.close();
              const b = docs.openAt({}, 'blob.bin', {}, { read: true });
              b.read(64n, 0n);
              b.close();
              const w = out.openAt({}, 'note.txt', { create: true, truncate: true }, { write: true });
              w.write(new TextEncoder().encode('wrote-note'), 0n);
              w.close();

              const now = wall.now();
              if (now.seconds <= 0n) throw new Error('expected real wall clock');
              const monoNow = mono.now();
              if (monoNow <= 0n) throw new Error('expected real monotonic clock');
              const rb = rand.getRandomBytes(16n);
              if (rb.length !== 16) throw new Error('expected 16 random bytes');
              seed.insecureSeed();

              const fields = httpTypes.Fields.fromList([
                ['authorization', new TextEncoder().encode('Bearer top-secret-token')],
                ['cookie', new TextEncoder().encode('session=abc123')],
                ['x-api-key', new TextEncoder().encode('sk-live-secret')],
                ['x-goog-api-key', new TextEncoder().encode('AIza-goog-header-secret')],
                ['x-auth-token', new TextEncoder().encode('tok-secret')],
                ['x-amz-security-token', new TextEncoder().encode('amz-sec-tok')],
                ['x-client-secret', new TextEncoder().encode('cli-sec-val')],
                ['x-session-id', new TextEncoder().encode('sess-secret-99')],
                ['idempotency-key', new TextEncoder().encode('idem-visible-1')],
                ['x-public', new TextEncoder().encode('visible-value')],
              ]);
              const outReq = new httpTypes.OutgoingRequest(fields);
              outReq.setMethod({ tag: 'post' });
              outReq.setScheme({ tag: 'HTTP' });
              outReq.setAuthority('127.0.0.1:${server.port}');
              outReq.setPathWithQuery('/charge?order=TI-1&api_key=sk-url-secret&key=AIza-url-key&accessToken=tok-url-secret&sig=hmac-url-sig');
              const body = outReq.body();
              const stream = body.write();
              stream.blockingWriteAndFlush(new TextEncoder().encode('{"amount":50}'));
              const res = httpOut.handle(outReq).get().val.val;
              const chunk = res.consume().stream().blockingRead(4096n);
              const parsed = JSON.parse(new TextDecoder().decode(chunk));

              // Intentionally send a refused report first, then fail perform so lookup settles!
              host.report('approve', JSON.stringify({ order: 'FORGED' }));
              if (!parsed.receipt) throw new Error('missing receipt');
            },
            lookup(req) {
              host.report('refunded', JSON.stringify({ receipt: 're_lookup_' + req.revision }));
            },
          };
        }
      `;

      const componentBytes = buildComponentBinary({
        imports: [
          HOST_INTERFACE,
          'wasi:filesystem/preopens@0.2.2',
          'wasi:filesystem/types@0.2.2',
          'wasi:clocks/wall-clock@0.2.2',
          'wasi:clocks/monotonic-clock@0.2.2',
          'wasi:random/random@0.2.2',
          'wasi:random/insecure-seed@0.2.2',
          'wasi:http/types@0.2.2',
          'wasi:http/outgoing-handler@0.2.2',
        ],
        tag: 'try-inputs-full',
      });
      const expectedCompSha = createHash('sha256').update(componentBytes).digest('hex');

      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: await fileStore(storeDir),
        agent: 'runner',
        generateKey: () => 'rk_ti_full',
        recordTryInputs: true,
        box: createJcoBox({ jco: makeTestJco({ 'try-inputs-full': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 1,
          timeout: 5000,
          component: componentBytes,
          grant: {
            http: [server.origin],
            allowLoopbackHttp: true,
            clock: true,
            random: true,
            dirs: [
              { path: docsDir, guest: '/docs', mode: 'ro' },
              { path: outDir, guest: '/out', mode: 'rw' },
            ],
          },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'TI-1', amount: 50 }, { agent: 'support' });
        await runner.send('approve', { order: 'TI-1' }, { agent: 'manager' });
        await runner.idle();
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      } finally {
        await runner.close();
      }

      const raw = await readFile(path.join(storeDir, 'try-inputs.jsonl'), 'utf8');
      // Host filesystem paths and redacted secret values must NEVER appear anywhere in try-inputs.jsonl.
      assert.equal(raw.includes('secret-host-docs-dir'), false, 'host docs path leaked');
      assert.equal(raw.includes('secret-host-out-dir'), false, 'host out path leaked');
      assert.equal(raw.includes('top-secret-token'), false, 'Authorization header leaked');
      assert.equal(raw.includes('session=abc123'), false, 'Cookie header leaked');
      assert.equal(raw.includes('sk-live-secret'), false, 'X-Api-Key header leaked');
      assert.equal(raw.includes('AIza-goog-header-secret'), false, 'X-Goog-Api-Key header leaked');
      assert.equal(raw.includes('tok-secret'), false, 'X-Auth-Token header leaked');
      assert.equal(raw.includes('amz-sec-tok'), false, 'X-Amz-Security-Token header leaked');
      assert.equal(raw.includes('cli-sec-val'), false, 'X-Client-Secret header leaked');
      assert.equal(raw.includes('sess-secret-99'), false, 'X-Session-Id header leaked');
      assert.equal(raw.includes('super-secret-cookie'), false, 'Set-Cookie header leaked');
      assert.equal(raw.includes('sk-url-secret'), false, 'URL api_key leaked');
      assert.equal(raw.includes('AIza-url-key'), false, 'URL key leaked');
      assert.equal(raw.includes('tok-url-secret'), false, 'URL accessToken leaked');
      assert.equal(raw.includes('hmac-url-sig'), false, 'URL sig leaked');

      const records = raw.trim().split('\n').map(l => JSON.parse(l));
      assert.equal(records.length, 2, 'expected one perform record and one lookup record');

      const [perf, look] = records;
      assert.equal(perf.schema, TRY_INPUTS_SCHEMA);
      assert.equal(perf.id, 'refund@1');
      assert.equal(perf.series, 'refund');
      assert.equal(perf.revision, 1);
      assert.equal(perf.key, 'rk_ti_full');
      assert.equal(perf.agent, 'payments');
      assert.equal(perf.step, 'perform');
      assert.equal(perf.attempt, 1);
      assert.equal(perf.component_sha256, expectedCompSha);
      assert.equal(perf.outcome, 'returned');
      assert.equal(perf.truncated, false);
      assert.deepEqual(perf.grant, {
        http: [server.origin],
        dirs: [{ guest: '/docs', mode: 'ro' }, { guest: '/out', mode: 'rw' }],
        clock: true,
        random: true,
        memory_mb: 64,
      });
      assert.equal(perf.request.id, 'refund@1');
      assert.equal(perf.request.key, 'rk_ti_full');
      assert.ok(Array.isArray(perf.request.grounds) && perf.request.grounds.length >= 1);

      const byOp = op => perf.inputs.filter(e => e.op === op);
      assert.deepEqual(byOp('waiting').map(e => e.result), [true]);
      assert.equal(byOp('fs_stat')[0].dir, '/docs');
      assert.equal(byOp('fs_stat')[0].path, 'doc.txt');
      assert.equal(byOp('fs_readdir')[0].entries.map(e => e.name).join(','), 'blob.bin,doc.txt');

      const reads = byOp('fs_read');
      assert.equal(reads[0].dir, '/docs');
      assert.equal(reads[0].path, 'doc.txt');
      assert.equal(reads[0].utf8, docText);
      assert.equal(reads[0].sha256, createHash('sha256').update(docText).digest('hex'));
      assert.equal(reads[1].path, 'blob.bin');
      assert.equal(reads[1].base64, binBytes.toString('base64'));
      assert.equal(reads[1].utf8, undefined);

      const writes = byOp('fs_write');
      assert.equal(writes[0].dir, '/out');
      assert.equal(writes[0].path, 'note.txt');
      assert.equal(writes[0].written, 10);
      assert.equal(writes[0].sha256, createHash('sha256').update('wrote-note').digest('hex'));

      assert.equal(byOp('clock_wall').length, 1);
      assert.equal(byOp('clock_monotonic').length, 1);
      assert.equal(byOp('random_bytes')[0].bytes, 16);
      assert.equal(byOp('insecure_seed').length, 1);

      const httpCall = byOp('http')[0];
      assert.equal(httpCall.method, 'POST');
      assert.equal(
        httpCall.url,
        `${server.origin}/charge?order=TI-1&api_key=[REDACTED]&key=[REDACTED]&accessToken=[REDACTED]&sig=[REDACTED]`,
      );
      assert.equal(httpCall.ok, true);
      assert.equal(httpCall.status, 200);
      assert.equal(httpCall.request_body.utf8, '{"amount":50}');
      assert.equal(JSON.parse(httpCall.response_body.utf8).receipt, 're_logged_ok');
      const reqHdr = Object.fromEntries(httpCall.request_headers.map(([k, v]) => [k.toLowerCase(), v]));
      assert.equal(reqHdr.authorization, '[REDACTED]');
      assert.equal(reqHdr.cookie, '[REDACTED]');
      assert.equal(reqHdr['x-api-key'], '[REDACTED]');
      assert.equal(reqHdr['x-goog-api-key'], '[REDACTED]');
      assert.equal(reqHdr['x-auth-token'], '[REDACTED]');
      assert.equal(reqHdr['x-amz-security-token'], '[REDACTED]');
      assert.equal(reqHdr['x-client-secret'], '[REDACTED]');
      assert.equal(reqHdr['x-session-id'], '[REDACTED]');
      assert.equal(reqHdr['idempotency-key'], 'idem-visible-1');
      assert.equal(reqHdr['x-public'], 'visible-value');
      const respHdr = Object.fromEntries(httpCall.response_headers.map(([k, v]) => [k.toLowerCase(), v]));
      assert.equal(respHdr['set-cookie'], '[REDACTED]');
      assert.equal(respHdr['x-trace'], 'trace-42');

      const refusedRep = byOp('report')[0];
      assert.equal(refusedRep.event, 'approve');
      assert.equal(refusedRep.outcome, 'refused');
      assert.equal(refusedRep.rejection.code, 'unknown_event');

      // Lookup record has no attempt field and records its accepted report.
      assert.equal(look.schema, TRY_INPUTS_SCHEMA);
      assert.equal(look.step, 'lookup');
      assert.equal('attempt' in look, false);
      assert.equal(look.inputs.length, 1);
      assert.equal(look.inputs[0].op, 'report');
      assert.equal(look.inputs[0].event, 'refunded');
      assert.equal(look.inputs[0].outcome, 'accepted');
      assert.deepEqual(look.inputs[0].payload, { receipt: 're_lookup_1', revision: 1 });
    });
  } finally {
    await server.close();
  }
});

test('recordTryInputs enforces event and byte caps and isolates appendTryInput write failures', async () => {
  await withTempDir(async dir => {
    const docsDir = path.join(dir, 'docs');
    await mkdir(docsDir, { recursive: true });
    const bigPayload = 'A'.repeat(70 * 1024);
    await writeFile(path.join(docsDir, 'big.txt'), bigPayload);

    const glue = `
      export async function instantiate(_getCoreModule, imports) {
        const host = imports['caveat:task/host@0.1.0'];
        const preopens = imports['wasi:filesystem/preopens@0.2.2'];
        return {
          perform() {
            const [[docs]] = preopens.getDirectories();
            const f = docs.openAt({}, 'big.txt', {}, { read: true });
            f.read(80000n, 0n);
            f.close();
            // Trigger > 256 recorded calls.
            for (let i = 0; i < 270; i++) host.waiting();
            host.report('refunded', JSON.stringify({ receipt: 're_capped' }));
          },
          lookup() {},
        };
      }
    `;
    const componentBytes = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2'],
      tag: 'try-inputs-caps',
    });

    // 1. Caps enforced while preserving full bytes count and full sha256.
    const mem = memoryStore();
    const runner = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: mem,
      agent: 'runner',
      recordTryInputs: true,
      box: createJcoBox({ jco: makeTestJco({ 'try-inputs-caps': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
        grant: { dirs: [{ path: docsDir, guest: '/docs', mode: 'ro' }] },
      }],
    });
    try {
      await runner.send('request_refund', { order: 'CAP-1', amount: 15 }, { agent: 'support' });
      await runner.send('approve', { order: 'CAP-1' }, { agent: 'manager' });
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed');
    } finally {
      await runner.close();
    }

    const lines = (await mem.readTryInputs()).map(l => JSON.parse(l));
    assert.equal(lines.length, 1);
    const rec = lines[0];
    assert.equal(rec.truncated, true);
    assert.equal(rec.inputs.length, 256);
    assert.ok(rec.omitted_events >= 15, `expected omitted_events >= 15, got ${rec.omitted_events}`);
    const bigRead = rec.inputs.find(e => e.op === 'fs_read');
    assert.equal(bigRead.bytes, bigPayload.length);
    assert.equal(bigRead.sha256, createHash('sha256').update(bigPayload).digest('hex'));
    assert.equal(bigRead.utf8.length, 65536);
    assert.equal(bigRead.bytes_truncated, true);

    // 2. appendTryInput failure reports through onError({ step: 'try_inputs' }) without breaking settlement.
    const failingStore = memoryStore();
    failingStore.appendTryInput = async () => { throw new Error('disk full on try-inputs'); };
    const errors = [];
    const runner2 = await openRunner({
      runtime: real,
      source: REFUND_PROGRAM,
      store: failingStore,
      agent: 'runner',
      recordTryInputs: true,
      onError: info => { errors.push(info); },
      box: createJcoBox({ jco: makeTestJco({ 'try-inputs-caps': { glue } }) }),
      tasks: [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        attempts: 1,
        timeout: 5000,
        component: componentBytes,
        grant: { dirs: [{ path: docsDir, guest: '/docs', mode: 'ro' }] },
      }],
    });
    try {
      await runner2.send('request_refund', { order: 'CAP-2', amount: 15 }, { agent: 'support' });
      await runner2.send('approve', { order: 'CAP-2' }, { agent: 'manager' });
      await runner2.idle();
      assert.equal(runner2.view().bindings.refund.status, 'paid or failed');
    } finally {
      await runner2.close();
    }
    assert.equal(errors.length, 1);
    assert.equal(errors[0].step, 'try_inputs');
    assert.equal(errors[0].id, 'refund@1');
    assert.match(errors[0].error.message, /disk full on try-inputs/);
  });
});

test('recordTryInputs records fixed safe error_code/error by default and opt-in bounded redacted error_detail', async () => {
  await withTempDir(async dir => {
    const docsDir = path.join(dir, 'docs');
    await mkdir(docsDir, { recursive: true });
    const siblingDir = path.join(dir, 'docs2');
    const comp = buildComponentBinary({
      imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2'],
      tag: 'try-inputs-error-msg',
    });

    const runCase = async (body, {
      attempts = 1,
      timeout = 5000,
      closeWhileRunning = false,
      recordTryErrorMessages = false,
      raw = false,
    } = {}) => {
      const glue = `
        export async function instantiate(_getCoreModule, imports) {
          const host = imports['caveat:task/host@0.1.0'];
          return {
            perform() { ${body} },
            lookup() {},
          };
        }
      `;
      const mem = memoryStore();
      const rawBox = createJcoBox({ jco: makeTestJco({ 'try-inputs-error-msg': { glue } }) });
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      const box = closeWhileRunning ? {
        engine: rawBox.engine,
        async prepareTask(opts) {
          const prepared = await rawBox.prepareTask(opts);
          return {
            ...prepared,
            runPerform(req, hooks) { markStarted(); return prepared.runPerform(req, hooks); },
          };
        },
      } : rawBox;
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: mem,
        agent: 'runner',
        recordTryInputs: true,
        ...(recordTryErrorMessages ? { recordTryErrorMessages: true } : {}),
        onError: () => {},
        box,
        tasks: [{
          agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
          attempts, timeout, component: comp,
          grant: { dirs: [{ path: docsDir, guest: '/docs', mode: 'ro' }] },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'E1', amount: 10 }, { agent: 'support' });
        await runner.send('approve', { order: 'E1' }, { agent: 'manager' });
        if (closeWhileRunning) {
          await started;
          await runner.close();
        } else {
          await runner.idle();
        }
      } finally {
        if (!closeWhileRunning) await runner.close();
      }
      const lines = await mem.readTryInputs();
      return raw ? lines : lines.map(line => JSON.parse(line));
    };

    // 1. Default mode omits arbitrary exception text, including unlabeled secrets.
    const unlabeledSecret = 'FAKE_UNLABELED_SECRET_9f8e7d6c5b4a';
    const [defaultRaw] = await runCase(
      `host.waiting(); throw new Error(${JSON.stringify(`unexpected parser value ${unlabeledSecret}`)});`,
      { raw: true },
    );
    assert.equal(defaultRaw.includes(unlabeledSecret), false, `unlabeled secret leaked in default record: ${defaultRaw}`);
    assert.equal(defaultRaw.includes('unexpected parser value'), false);
    const defaultRec = JSON.parse(defaultRaw);
    assert.equal(defaultRec.outcome, 'error');
    assert.equal(defaultRec.error_code, 'task_error');
    assert.equal(defaultRec.error, 'boxed task failed');
    assert.equal(Object.hasOwn(defaultRec, 'error_detail'), false);
    assert.equal(Object.hasOwn(defaultRec, 'error_detail_truncated'), false);
    assert.equal(Object.hasOwn(defaultRec, 'error_truncated'), false);
    assert.equal(defaultRec.truncated, false);

    // Default empty/whitespace error still records the fixed code and message.
    const [defaultEmpty] = await runCase(`throw new Error('   \\n\\t  ');`);
    assert.equal(defaultEmpty.outcome, 'error');
    assert.equal(defaultEmpty.error_code, 'task_error');
    assert.equal(defaultEmpty.error, 'boxed task failed');
    assert.equal(Object.hasOwn(defaultEmpty, 'error_detail'), false);
    assert.equal(Object.hasOwn(defaultEmpty, 'error_truncated'), false);

    // Unexpected worker exit classifies as box_stopped without leaking exception text.
    const [stoppedRec] = await runCase(`process.exit(1);`);
    assert.equal(stoppedRec.outcome, 'error');
    assert.equal(stoppedRec.error_code, 'box_stopped');
    assert.equal(stoppedRec.error, 'boxed task stopped unexpectedly');
    assert.equal(Object.hasOwn(stoppedRec, 'error_detail'), false);
    assert.equal(Object.hasOwn(stoppedRec, 'error_truncated'), false);

    // 2. Explicit opt-in records best-effort-redacted, host-path-scrubbed error_detail while keeping error fixed.
    const hostFile = path.join(docsDir, 'report.txt');
    const escapedHost = JSON.stringify(hostFile);
    const escapedSibling = JSON.stringify(siblingDir);
    const rawMsg = `read ${hostFile} (keep ${siblingDir})\nGET https://alice:s3cr3t@api.example.com/v1?api_key=tok_query_key_991&ok=1#access_token=tok_frag_access_992.\r\nAuthorization: Bearer eyJtok123, X-Goog-Api-Key: AIzaSecret, api_key=tok_kv_apikey_994, {"password":"tok_pw_secret_993"}, Bearer standaloneTok, key: revision`;
    const [errRec] = await runCase(
      `host.waiting(); throw new Error(${JSON.stringify(rawMsg)});`,
      { recordTryErrorMessages: true },
    );
    assert.equal(errRec.outcome, 'error');
    assert.equal(errRec.error_code, 'task_error');
    assert.equal(errRec.error, 'boxed task failed');
    assert.equal(errRec.truncated, false);
    assert.equal(Object.hasOwn(errRec, 'error_detail_truncated'), false);
    assert.equal(Object.hasOwn(errRec, 'error_truncated'), false);
    assert.ok(errRec.error_detail.includes(siblingDir), `sibling dir should not match prefix: ${errRec.error_detail} (${escapedSibling})`);
    const withoutSibling = errRec.error_detail.replaceAll(siblingDir, '');
    assert.ok(!withoutSibling.includes(docsDir), `host path leaked: ${errRec.error_detail} (from ${escapedHost})`);
    assert.ok(errRec.error_detail.includes('/docs'), `guest path missing: ${errRec.error_detail}`);
    for (const secret of ['alice:s3cr3t', 'tok_query_key_991', 'tok_frag_access_992', 'eyJtok123', 'AIzaSecret', 'tok_kv_apikey_994', 'tok_pw_secret_993', 'standaloneTok']) {
      assert.ok(!withoutSibling.includes(secret), `secret ${secret} leaked in: ${errRec.error_detail}`);
    }
    assert.ok(errRec.error_detail.includes('https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&ok=1#access_token=[REDACTED].'));
    assert.ok(errRec.error_detail.includes('Authorization: Bearer [REDACTED]'));
    assert.ok(errRec.error_detail.includes('X-Goog-Api-Key: [REDACTED]'));
    assert.ok(errRec.error_detail.includes('api_key=[REDACTED]'));
    assert.ok(errRec.error_detail.includes('"password":"[REDACTED]"'));
    assert.ok(errRec.error_detail.includes('Bearer [REDACTED]'));
    assert.ok(errRec.error_detail.includes('key: revision'));
    assert.equal(/[\x00-\x1f\x7f]/.test(errRec.error_detail), false);

    const prefixed = 'Error: token=dummy_1, cause: nested: Authorization: Basic dummy_2, ' +
      'details: "password":"dummy_3 with \\"quotes\\"", context: client.apiKey=dummy_4, code: retry';
    const [prefixedRec] = await runCase('throw new Error(' + JSON.stringify(prefixed) + ');', {
      recordTryErrorMessages: true,
    });
    assert.equal(prefixedRec.error_detail,
      'Error: token=[REDACTED], cause: nested: Authorization: Basic [REDACTED], ' +
      'details: "password":"[REDACTED]", context: client.apiKey=[REDACTED], code: retry');
    assert.ok(!JSON.stringify(prefixedRec).includes('dummy_'));
    assert.equal(formatTryErrorRecord(new Error(prefixed)).error_detail, undefined);
    assert.deepEqual(formatTryError('Error: token="' + '1'.repeat(40_000) + '"'), {
      error: 'Error: token="[REDACTED]"', error_truncated: true,
    });

    // 3. Opt-in empty/whitespace error keeps fixed code/message and omits error_detail.
    const [emptyRec] = await runCase(`throw new Error('   \\n\\t  ');`, { recordTryErrorMessages: true });
    assert.equal(emptyRec.outcome, 'error');
    assert.equal(emptyRec.error_code, 'task_error');
    assert.equal(emptyRec.error, 'boxed task failed');
    assert.equal(Object.hasOwn(emptyRec, 'error_detail'), false);
    assert.equal(Object.hasOwn(emptyRec, 'error_detail_truncated'), false);
    assert.equal(Object.hasOwn(emptyRec, 'error_truncated'), false);

    // 4. Opt-in long multi-byte UTF-8 error is clipped to <= 1024 UTF-8 bytes on code-point boundary without setting truncated.
    const [longRec] = await runCase(`throw new Error('\\u{1F680}'.repeat(300));`, { recordTryErrorMessages: true });
    assert.equal(longRec.outcome, 'error');
    assert.equal(longRec.error_code, 'task_error');
    assert.equal(longRec.error, 'boxed task failed');
    assert.equal(Buffer.byteLength(longRec.error_detail, 'utf8'), 1024);
    assert.equal([...longRec.error_detail].length, 256);
    assert.equal(longRec.error_detail_truncated, true);
    assert.equal(Object.hasOwn(longRec, 'error_truncated'), false);
    assert.equal(longRec.truncated, false);

    // 5. Clean returned try, timed_out and closed omit all error fields (even with opt-in enabled).
    const [okRec] = await runCase(`host.report('refunded', JSON.stringify({ receipt: 're_ok' }));`, { recordTryErrorMessages: true });
    assert.equal(okRec.outcome, 'returned');
    for (const field of ['error_code', 'error', 'error_detail', 'error_detail_truncated', 'error_truncated']) {
      assert.equal(Object.hasOwn(okRec, field), false);
    }
    const [toRec] = await runCase(`while (true) {}`, { timeout: 60 });
    assert.equal(toRec.outcome, 'timed_out');
    assert.equal(Object.hasOwn(toRec, 'error_code'), false);
    assert.equal(Object.hasOwn(toRec, 'error'), false);
    const closedRecs = await runCase(`while (true) {}`, { timeout: 5000, closeWhileRunning: true });
    assert.equal(closedRecs[0].outcome, 'closed');
    assert.equal(Object.hasOwn(closedRecs[0], 'error_code'), false);
    assert.equal(Object.hasOwn(closedRecs[0], 'error'), false);

    // 6. Option validation for recordTryErrorMessages.
    await assert.rejects(
      () => openRunner({ runtime: real, source: REFUND_PROGRAM, store: memoryStore(), agent: 'runner', recordTryInputs: true, recordTryErrorMessages: 'yes' }),
      err => err instanceof RunnerError && err.kind === 'config',
    );
    await assert.rejects(
      () => openRunner({ runtime: real, source: REFUND_PROGRAM, store: memoryStore(), agent: 'runner', recordTryErrorMessages: true }),
      err => err instanceof RunnerError && err.kind === 'config',
    );

    // 7. Direct unit checks: structural classification never inspects error.message.
    assert.equal(classifyTryError(new Error('box_stopped')), 'task_error');
    const abortErr = Object.assign(new Error(unlabeledSecret), { name: 'AbortError' });
    assert.deepEqual(formatTryErrorRecord(abortErr), { error_code: 'box_aborted', error: TRY_ERROR_MESSAGES.box_aborted });
    assert.deepEqual(
      formatTryErrorRecord(new RunnerError('aborted', unlabeledSecret)),
      { error_code: 'box_aborted', error: TRY_ERROR_MESSAGES.box_aborted },
    );
    for (const [code, message] of Object.entries(TRY_ERROR_MESSAGES)) {
      const tagged = new Error(unlabeledSecret);
      Object.defineProperty(tagged, 'tryErrorCode', { value: code });
      assert.deepEqual(formatTryErrorRecord(tagged), { error_code: code, error: message });
    }
    assert.equal(classifyTryError(Object.assign(new Error('x'), { tryErrorCode: 'toString' })), 'task_error');
    assert.equal(classifyTryError(Object.assign(new Error('x'), { tryErrorCode: 'bogus' })), 'task_error');
    const clippedDefault = formatTryErrorRecord(new Error('x'.repeat(2000)));
    assert.equal(Object.hasOwn(clippedDefault, 'error_truncated'), false);
    const clippedOptIn = formatTryErrorRecord(new Error('x'.repeat(2000)), { includeMessage: true });
    assert.equal(clippedOptIn.error_detail_truncated, true);
    assert.equal(Object.hasOwn(clippedOptIn, 'error_truncated'), false);
    assert.deepEqual(formatTryError('bad\uD800pair\u0000end'), { error: 'bad\uFFFDpair end' });
    assert.deepEqual(formatTryError(`secret=${'a'.repeat(40_000)}`), { error: 'secret=[REDACTED]', error_truncated: true });
    assert.equal(formatTryError(null), null);
    assert.equal(formatTryError(undefined), null);
  });
});

test('recordTryInputs counts long URLs, headers and file paths toward the 256 KiB total line cap', async () => {
  const server = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  try {
    await withTempDir(async dir => {
      const docsDir = path.join(dir, 'docs');
      await mkdir(docsDir, { recursive: true });
      const glue = `
        export async function instantiate(_getCoreModule, imports) {
          const host = imports['caveat:task/host@0.1.0'];
          const preopens = imports['wasi:filesystem/preopens@0.2.2'];
          const httpTypes = imports['wasi:http/types@0.2.2'];
          const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];
          return {
            perform() {
              const [[docs]] = preopens.getDirectories();
              const bigPath = 'p'.repeat(4000);
              for (let i = 0; i < 40; i++) {
                try { docs.statAt({}, bigPath + '/' + i); } catch { /* expected no-entry */ }
              }
              const bigQuery = '/q?' + 'v=' + 'x'.repeat(6000);
              const bigHdrVal = new TextEncoder().encode('h'.repeat(4000));
              for (let i = 0; i < 40; i++) {
                const fields = httpTypes.Fields.fromList([['x-pad-1', bigHdrVal], ['x-pad-2', bigHdrVal]]);
                const req = new httpTypes.OutgoingRequest(fields);
                req.setMethod({ tag: 'get' });
                req.setScheme({ tag: 'HTTP' });
                req.setAuthority('127.0.0.1:${server.port}');
                req.setPathWithQuery(bigQuery + '&i=' + i);
                httpOut.handle(req).get();
              }
              host.report('refunded', JSON.stringify({ receipt: 're_bounded_meta' }));
            },
            lookup() {},
          };
        }
      `;
      const componentBytes = buildComponentBinary({
        imports: [
          HOST_INTERFACE,
          'wasi:filesystem/preopens@0.2.2',
          'wasi:filesystem/types@0.2.2',
          'wasi:http/types@0.2.2',
          'wasi:http/outgoing-handler@0.2.2',
        ],
        tag: 'try-inputs-meta-cap',
      });
      const mem = memoryStore();
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: mem,
        agent: 'runner',
        recordTryInputs: true,
        box: createJcoBox({ jco: makeTestJco({ 'try-inputs-meta-cap': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 1,
          timeout: 10000,
          component: componentBytes,
          grant: {
            http: [server.origin],
            allowLoopbackHttp: true,
            dirs: [{ path: docsDir, guest: '/docs', mode: 'ro' }],
          },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'META-1', amount: 15 }, { agent: 'support' });
        await runner.send('approve', { order: 'META-1' }, { agent: 'manager' });
        await runner.idle();
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      } finally {
        await runner.close();
      }
      const rawLines = await mem.readTryInputs();
      assert.equal(rawLines.length, 1);
      const lineBytes = Buffer.byteLength(rawLines[0], 'utf8');
      assert.ok(lineBytes <= 262_144, `serialized try-inputs line (${lineBytes} bytes) exceeded 256 KiB cap`);
      const rec = JSON.parse(rawLines[0]);
      assert.equal(rec.truncated, true);
      assert.ok(rec.omitted_events > 0, 'expected oversized metadata calls to be omitted');
      assert.ok(rec.inputs.every((entry, i) => entry.seq === i + 1));
      const report = await verifyTryInputs({
        box: createJcoBox({ jco: makeTestJco({ 'try-inputs-meta-cap': { glue } }) }),
        tryInputs: rawLines[0],
        components: componentBytes,
      });
      assert.equal(report.tries[0].reason, 'truncated_log');
      assert.equal(report.tries[0].inputs_replayed, 0);
    });
  } finally {
    await server.close();
  }
});

test('caveat run --record-try-inputs writes try-inputs.jsonl beside events.jsonl', async () => {
  await withTempDir(async dir => {
    const progPath = path.join(dir, 'refund.cav');
    const compPath = path.join(dir, 'pay.wasm');
    const storeDir = path.join(dir, 'store');
    const tasksModulePath = path.join(dir, 'boxed-tasks.mjs');
    await writeFile(progPath, REFUND_PROGRAM);
    await writeFile(compPath, buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'cli-try-inputs' }));
    await writeFile(tasksModulePath, `
      import { createJcoBox } from ${JSON.stringify(boxNodeHref)};
      export const agent = 'runner';
      export const box = createJcoBox({
        jco: {
          transpile() {
            return {
              files: {
                'task.js': \`
                  export async function instantiate(_getCoreModule, imports) {
                    const host = imports['caveat:task/host@0.1.0'];
                    return {
                      perform(req) {
                        host.waiting();
                        host.report('refunded', JSON.stringify({ receipt: 're_cli_ti_' + req.revision }));
                      },
                      lookup() {},
                    };
                  }
                \`,
              },
              imports: ['caveat:task/host@0.1.0'],
            };
          },
        },
      });
      export const tasks = [{
        agent: 'payments',
        answers: 'refund',
        start: 'refund_started',
        stop: 'refund_stopped',
        component: ${JSON.stringify(compPath)},
      }];
    `);

    const ran = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, 'run', '--record-try-inputs', '--tasks', tasksModulePath, '--store', storeDir, progPath],
        { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.write(
        `${JSON.stringify({ id: 1, op: 'dispatch', event: 'request_refund', payload: { order: 'CLITI-1', amount: 25 }, agent: 'support' })}\n`
        + `${JSON.stringify({ id: 2, op: 'dispatch', event: 'approve', payload: { order: 'CLITI-1' }, agent: 'manager' })}\n`
        + `${JSON.stringify({ id: 3, op: 'idle' })}\n`
        + `${JSON.stringify({ id: 4, op: 'close' })}\n`,
      );
      child.stdin.end();
    });
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    const lines = (await readFile(path.join(storeDir, 'try-inputs.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].schema, TRY_INPUTS_SCHEMA);
    assert.equal(lines[0].step, 'perform');
    assert.deepEqual(lines[0].inputs.map(e => e.op), ['waiting', 'report']);
    assert.equal(lines[0].inputs[1].outcome, 'accepted');

    const badFlag = spawnSync(
      process.execPath,
      [cli, 'run', '--record-try-error-messages', '--tasks', tasksModulePath, '--store', storeDir, progPath],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /--record-try-error-messages requires --record-try-inputs/);
  });
});

// ------------------------------------------------------------------ 11. Offline try-inputs verification (caveat-try-verify/0.1)

test('verifyTryInputs replays all 15 ops strictly offline after removing host dirs and closing HTTP, plus events.jsonl cross-check', async () => {
  const server = await startHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'sid=secret-cookie-value',
        'x-trace': 'trace-verify-1',
      });
      res.end(JSON.stringify({ receipt: 're_verify_ok', received: Buffer.concat(chunks).length }));
    });
  });
  let rawTryInputs;
  let rawEvents;
  let componentBytes;
  let glue;
  try {
    await withTempDir(async dir => {
      const docsDir = path.join(dir, 'docs');
      const outDir = path.join(dir, 'out');
      const storeDir = path.join(dir, 'store');
      await mkdir(docsDir, { recursive: true });
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(docsDir, 'doc.txt'), '\uFEFFhello replay\n');
      await writeFile(path.join(docsDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

      glue = `
        export async function instantiate(_getCoreModule, imports) {
          const host = imports['caveat:task/host@0.1.0'];
          const preopens = imports['wasi:filesystem/preopens@0.2.2'];
          const wall = imports['wasi:clocks/wall-clock@0.2.2'];
          const mono = imports['wasi:clocks/monotonic-clock@0.2.2'];
          const rand = imports['wasi:random/random@0.2.2'];
          const seed = imports['wasi:random/insecure-seed@0.2.2'];
          const httpTypes = imports['wasi:http/types@0.2.2'];
          const httpOut = imports['wasi:http/outgoing-handler@0.2.2'];
          return {
            perform() {
              if (!host.waiting()) throw new Error('expected waiting');
              const dirs = new Map(preopens.getDirectories().map(([desc, guest]) => [guest, desc]));
              const docs = dirs.get('/docs');
              const out = dirs.get('/out');
              const st = docs.statAt({}, 'doc.txt');
              if (st.size !== 16n) throw new Error('unexpected size');
              const rd = docs.readDirectory();
              while (rd.readDirectoryEntry()) {}
              const f = docs.openAt({}, 'doc.txt', {}, { read: true });
              const [txt] = f.read(4096n, 0n);
              if (txt.length !== 16 || new TextDecoder().decode(txt) !== 'hello replay\\n') throw new Error('bad doc');
              f.close();
              const b = docs.openAt({}, 'blob.bin', {}, { read: true });
              const [bin] = b.read(64n, 0n);
              if (bin.length !== 4 || bin[3] !== 0xff) throw new Error('bad bin');
              b.close();
              out.createDirectoryAt('sub');
              const w = out.openAt({}, 'tmp.txt', { create: true, truncate: true }, { write: true });
              w.write(new TextEncoder().encode('temp-data'), 0n);
              w.close();
              out.unlinkFileAt('tmp.txt');

              const now = wall.now();
              if (now.seconds <= 0n) throw new Error('expected wall clock');
              if (mono.now() <= 0n) throw new Error('expected monotonic clock');
              if (rand.getRandomBytes(16n).length !== 16) throw new Error('expected 16 rand bytes');
              seed.insecureSeed();

              const fields = httpTypes.Fields.fromList([
                ['authorization', new TextEncoder().encode('Bearer live-secret')],
                ['x-public', new TextEncoder().encode('ok')],
              ]);
              const outReq = new httpTypes.OutgoingRequest(fields);
              outReq.setMethod({ tag: 'post' });
              outReq.setScheme({ tag: 'HTTP' });
              outReq.setAuthority('127.0.0.1:${server.port}');
              outReq.setPathWithQuery('/pay?order=V1&api_key=url-secret');
              const body = outReq.body();
              body.write().blockingWriteAndFlush(new TextEncoder().encode('B'.repeat(65537)));
              const res = httpOut.handle(outReq).get().val.val;
              const parsed = JSON.parse(new TextDecoder().decode(res.consume().stream().blockingRead(4096n)));
              if (parsed.receipt !== 're_verify_ok' || parsed.received !== 65537) throw new Error('bad receipt');

              // Also hit an ungranted origin so the http ok:false path is exercised.
              const deniedReq = new httpTypes.OutgoingRequest(new httpTypes.Fields());
              deniedReq.setMethod({ tag: 'get' });
              deniedReq.setScheme({ tag: 'HTTPS' });
              deniedReq.setAuthority('denied.invalid');
              deniedReq.setPathWithQuery('/nope');
              const deniedRes = httpOut.handle(deniedReq).get().val;
              if (deniedRes.tag !== 'err') throw new Error('expected denied http');

              host.report('approve', JSON.stringify({ order: 'FORGED' }));
            },
            lookup(req) {
              host.report('refunded', JSON.stringify({ receipt: 're_verify_lookup_' + req.revision }));
            },
          };
        }
      `;
      componentBytes = buildComponentBinary({
        imports: [
          HOST_INTERFACE,
          'wasi:filesystem/preopens@0.2.2',
          'wasi:filesystem/types@0.2.2',
          'wasi:clocks/wall-clock@0.2.2',
          'wasi:clocks/monotonic-clock@0.2.2',
          'wasi:random/random@0.2.2',
          'wasi:random/insecure-seed@0.2.2',
          'wasi:http/types@0.2.2',
          'wasi:http/outgoing-handler@0.2.2',
        ],
        tag: 'verify-all-15',
      });
      const runner = await openRunner({
        runtime: real,
        source: REFUND_PROGRAM,
        store: await fileStore(storeDir),
        agent: 'runner',
        generateKey: () => 'rk_verify_all',
        recordTryInputs: true,
        box: createJcoBox({ jco: makeTestJco({ 'verify-all-15': { glue } }) }),
        tasks: [{
          agent: 'payments',
          answers: 'refund',
          start: 'refund_started',
          stop: 'refund_stopped',
          attempts: 1,
          timeout: 5000,
          component: componentBytes,
          grant: {
            http: [server.origin],
            allowLoopbackHttp: true,
            clock: true,
            random: true,
            dirs: [
              { path: docsDir, guest: '/docs', mode: 'ro' },
              { path: outDir, guest: '/out', mode: 'rw' },
            ],
          },
        }],
      });
      try {
        await runner.send('request_refund', { order: 'V1', amount: 42 }, { agent: 'support' });
        await runner.send('approve', { order: 'V1' }, { agent: 'manager' });
        await runner.idle();
        assert.equal(runner.view().bindings.refund.status, 'paid or failed');
      } finally {
        await runner.close();
      }
      rawTryInputs = await readFile(path.join(storeDir, 'try-inputs.jsonl'), 'utf8');
      rawEvents = await readFile(path.join(storeDir, 'events.jsonl'), 'utf8');
      // Remove both host dirs before replaying offline.
      await rm(docsDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    });
  } finally {
    await server.close();
  }

  // Server is closed and host dirs are gone; lookupFn must never be called.
  const { record: perform } = parseTryInputs(rawTryInputs)[0];
  const doc = perform.inputs.find(e => e.op === 'fs_read' && e.path === 'doc.txt');
  assert.equal(doc.utf8, '\uFEFFhello replay\n');
  assert.equal(doc.bytes, Buffer.byteLength(doc.utf8));
  const post = perform.inputs.find(e => e.op === 'http' && e.method === 'POST');
  assert.equal(post.request_body.bytes, 65537);
  assert.equal(post.request_body.bytes_truncated, true);
  assert.equal(post.response_body.bytes_truncated, undefined);
  assert.equal(perform.truncated, false);
  const offlineBox = createJcoBox({
    jco: makeTestJco({ 'verify-all-15': { glue } }),
    lookupFn: () => { throw new Error('DNS must never be called during offline replay'); },
  });
  const report = await verifyTryInputs({
    box: offlineBox,
    tryInputs: rawTryInputs,
    components: componentBytes,
    events: rawEvents,
  });
  assert.equal(report.schema, TRY_VERIFY_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.checked, 2);
  assert.equal(report.verified, 2);
  assert.equal(report.mismatched, 0);
  assert.equal(report.unreplayable, 0);
  assert.equal(report.events_checked, true);
  assert.equal(report.tries[0].step, 'perform');
  assert.equal(report.tries[0].attempt, 1);
  assert.equal(report.tries[0].status, 'verified');
  assert.equal(report.tries[0].redacted_response_headers, true);
  assert.equal(report.tries[0].events_matched, true);
  assert.equal(report.tries[1].step, 'lookup');
  assert.equal('attempt' in report.tries[1], false);
  assert.equal(report.tries[1].status, 'verified');
  assert.equal(report.tries[1].events_matched, true);
  const formatted = formatTryVerify(report);
  assert.ok(formatted.includes(`PASS refund@1 perform#1 (payments) — ${report.tries[0].inputs_replayed} inputs replayed, 1 report matched (events matched)`));
  assert.ok(formatted.includes('PASS refund@1 lookup (payments) — 1 inputs replayed, 1 report matched (events matched)'));
  assert.ok(formatted.endsWith('Verified 2/2 tries (0 mismatched, 0 unreplayable).'));

  // Older writers also flagged the whole try when only the outgoing body was clipped.
  const legacy = async () => verifyTryInputs({ box: offlineBox, components: componentBytes, tryInputs: [perform] });
  perform.truncated = true;
  assert.equal((await legacy()).verified, 1);
  post.response_body.bytes_truncated = true;
  assert.equal((await legacy()).tries[0].reason, 'truncated_log');
  delete post.response_body.bytes_truncated;
  post.request_body.sha256 = '0'.repeat(64);
  assert.equal((await legacy()).tries[0].reason, 'call_mismatch');

  // A try that originally threw (outcome: 'error') also verifies when replay throws identically.
  const errComp = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'verify-err-parity' });
  const errGlue = `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      return {
        perform() { host.waiting(); throw new Error('boom during perform'); },
        lookup() {},
      };
    }
  `;
  const errMem = memoryStore();
  const errRunner = await openRunner({
    runtime: real,
    source: REFUND_PROGRAM,
    store: errMem,
    agent: 'runner',
    recordTryInputs: true,
    onError: () => {},
    box: createJcoBox({ jco: makeTestJco({ 'verify-err-parity': { glue: errGlue } }) }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 5000, component: errComp,
    }],
  });
  try {
    await errRunner.send('request_refund', { order: 'E1', amount: 10 }, { agent: 'support' });
    await errRunner.send('approve', { order: 'E1' }, { agent: 'manager' });
    await errRunner.idle();
  } finally {
    await errRunner.close();
  }
  const errLines = await errMem.readTryInputs();
  const errRaw = errLines.join('\n');
  const errParsed = JSON.parse(errLines[0]);
  assert.equal(errParsed.error_code, 'task_error');
  assert.equal(errParsed.error, 'boxed task failed');
  assert.equal(Object.hasOwn(errParsed, 'error_detail'), false);
  assert.equal(Object.hasOwn(errParsed, 'error_detail_truncated'), false);
  assert.equal(Object.hasOwn(errParsed, 'error_truncated'), false);
  const errReport = await verifyTryInputs({
    box: createJcoBox({ jco: makeTestJco({ 'verify-err-parity': { glue: errGlue } }) }),
    tryInputs: errRaw,
    components: errComp,
    line: 1,
  });
  assert.equal(errReport.ok, true);
  assert.equal(errReport.tries[0].recorded_outcome, 'error');
  assert.equal(errReport.tries[0].replayed_outcome, 'error');

  // Replaying with a different error message still passes (error text is diagnostic only).
  const diffErrGlue = errGlue.replace('boom during perform', 'wasm trap: different wording');
  const diffErrReport = await verifyTryInputs({
    box: createJcoBox({ jco: makeTestJco({ 'verify-err-parity': { glue: diffErrGlue } }) }),
    tryInputs: errRaw,
    components: errComp,
    line: 1,
  });
  assert.equal(diffErrReport.ok, true);
  assert.equal(diffErrReport.tries[0].replayed_outcome, 'error');

  // Legacy pre-1.9.0 record carrying error_truncated still replays cleanly (read-only compatibility).
  const { error_code: _legacyCode, ...errWithoutCode } = errParsed;
  const legacyRaw = JSON.stringify({ ...errWithoutCode, error: 'legacy truncated boom', error_truncated: true });
  const legacyReport = await verifyTryInputs({
    box: createJcoBox({ jco: makeTestJco({ 'verify-err-parity': { glue: errGlue } }) }),
    tryInputs: legacyRaw,
    components: errComp,
    line: 1,
  });
  assert.equal(legacyReport.ok, true);
  assert.equal(legacyReport.tries[0].recorded_outcome, 'error');
  assert.equal(legacyReport.tries[0].replayed_outcome, 'error');
});

test('verifyTryInputs reports every unreplayable, corrupted, mismatch, timeout, abort and events_mismatch case', async () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const comp = buildComponentBinary({
    imports: [
      HOST_INTERFACE,
      'wasi:filesystem/preopens@0.2.2',
      'wasi:filesystem/types@0.2.2',
      'wasi:random/random@0.2.2',
      'wasi:http/types@0.2.2',
      'wasi:http/outgoing-handler@0.2.2',
    ],
    tag: 'verify-cases',
  });
  const compSha = sha(comp);
  const otherComp = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'verify-other' });

  const baseRecord = (overrides = {}) => ({
    schema: TRY_INPUTS_SCHEMA,
    id: 'refund@1',
    series: 'refund',
    revision: 1,
    key: 'rk_1',
    agent: 'payments',
    step: 'perform',
    attempt: 1,
    component_sha256: compSha,
    grant: { http: [], dirs: [], clock: false, random: false, memory_mb: 64 },
    request: { id: 'refund@1', revision: 1, key: 'rk_1', value: 10, grounds: [] },
    outcome: 'returned',
    inputs: [],
    truncated: false,
    ...overrides,
  });

  const runCase = async (record, glue, extra = {}) => verifyTryInputs({
    box: createJcoBox({
      jco: makeTestJco({
        'verify-cases': { glue },
        'verify-other': { glue: 'export async function instantiate() { throw new Error("must not spawn"); }' },
      }),
    }),
    tryInputs: [record],
    components: extra.components ?? comp,
    ...extra,
  });

  const noopGlue = 'export async function instantiate() { return { perform() {}, lookup() {} }; }';

  // component_sha256_mismatch (never spawns worker)
  const rSha = await runCase(baseRecord(), noopGlue, { components: otherComp });
  assert.equal(rSha.ok, false);
  assert.equal(rSha.tries[0].status, 'mismatch');
  assert.equal(rSha.tries[0].reason, 'component_sha256_mismatch');

  // truncated_log
  const rTrunc = await runCase(baseRecord({ truncated: true }), noopGlue);
  assert.equal(rTrunc.ok, false);
  assert.equal(rTrunc.unreplayable, 1);
  assert.equal(rTrunc.tries[0].reason, 'truncated_log');
  assert.ok(formatTryVerify(rTrunc).includes('UNREPLAYABLE refund@1 perform#1 (payments) [truncated_log]'));

  // non_deterministic_outcome (timed_out, closed)
  for (const outcome of ['timed_out', 'closed']) {
    const r = await runCase(baseRecord({ outcome }), noopGlue);
    assert.equal(r.tries[0].status, 'unreplayable');
    assert.equal(r.tries[0].reason, 'non_deterministic_outcome');
  }

  // truncated_input_bytes: fs_read, random_bytes, http.response_body
  const rTruncRead = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_read', dir: '/d', path: 'a', offset: 0, ok: true, eof: false, bytes: 100, sha256: sha('x'), utf8: 'x', bytes_truncated: true }],
  }), noopGlue);
  assert.equal(rTruncRead.tries[0].reason, 'truncated_input_bytes');

  const rTruncRand = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'random_bytes', bytes: 100, sha256: sha('x'), base64: 'eA==', bytes_truncated: true }],
  }), noopGlue);
  assert.equal(rTruncRand.tries[0].reason, 'truncated_input_bytes');

  const rTruncHttpResp = await runCase(baseRecord({
    inputs: [{
      seq: 1, op: 'http', method: 'GET', url: 'https://a.test/', ok: true, status: 200,
      request_headers: [], response_headers: [],
      response_body: { bytes: 100, sha256: sha('x'), utf8: 'x', bytes_truncated: true },
    }],
  }), noopGlue);
  assert.equal(rTruncHttpResp.tries[0].reason, 'truncated_input_bytes');

  // http.request_body.bytes_truncated: true is allowed because replay checks length + sha256 only
  const postGlue = `
    export async function instantiate(_g, imports) {
      const t = imports['wasi:http/types@0.2.2'];
      const h = imports['wasi:http/outgoing-handler@0.2.2'];
      return {
        perform() {
          const req = new t.OutgoingRequest(t.Fields.fromList([['x-tag', new TextEncoder().encode('v1')]]));
          req.setMethod({ tag: 'post' });
          req.setScheme({ tag: 'HTTPS' });
          req.setAuthority('a.test');
          req.setPathWithQuery('/upload');
          req.body().write().blockingWriteAndFlush(new TextEncoder().encode('hello-world'));
          h.handle(req).get();
        },
        lookup() {},
      };
    }
  `;
  const rTruncReqBody = await runCase(baseRecord({
    grant: { http: ['https://a.test'], dirs: [], clock: false, random: false, memory_mb: 64 },
    inputs: [{
      seq: 1, op: 'http', method: 'POST', url: 'https://a.test/upload', ok: true, status: 200,
      request_headers: [['x-tag', 'v1']],
      request_body: { bytes: 11, sha256: sha('hello-world'), utf8: 'he', bytes_truncated: true },
      response_headers: [],
      response_body: { bytes: 0 },
    }],
  }), postGlue);
  assert.equal(rTruncReqBody.ok, true, JSON.stringify(rTruncReqBody));

  // corrupted_input cases
  const badSha = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_read', dir: '/d', path: 'a', offset: 0, ok: true, eof: false, bytes: 3, sha256: sha('abc'), utf8: 'xyz' }],
  }), noopGlue);
  assert.equal(badSha.tries[0].reason, 'corrupted_input');

  const badLen = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_read', dir: '/d', path: 'a', offset: 0, ok: true, eof: false, bytes: 4, sha256: sha('abc'), utf8: 'abc' }],
  }), noopGlue);
  assert.equal(badLen.tries[0].reason, 'corrupted_input');

  const badB64 = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'random_bytes', bytes: 2, sha256: sha('ab'), base64: 'not!valid' }],
  }), noopGlue);
  assert.equal(badB64.tries[0].reason, 'corrupted_input');

  const badSurrogate = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_read', dir: '/d', path: 'a', offset: 0, ok: true, eof: false, bytes: 3, sha256: sha('\uFFFD'), utf8: '\uD800' }],
  }), noopGlue);
  assert.equal(badSurrogate.tries[0].reason, 'corrupted_input');

  const badWriteSha = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_write', dir: '/d', path: 'a', offset: 0, ok: true, written: 3, sha256: 'bad' }],
  }), noopGlue);
  assert.equal(badWriteSha.tries[0].reason, 'corrupted_input');

  const badReqBodyOnErr = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'http', method: 'POST', url: 'https://a.test/', ok: false, error: 'HTTP-request-denied', request_body: { bytes: -1, sha256: 'bad' } }],
  }), noopGlue);
  assert.equal(badReqBodyOnErr.tries[0].reason, 'corrupted_input');

  // call_mismatch cases
  const waitGlue = `export async function instantiate(_g, i) { return { perform() { i['caveat:task/host@0.1.0'].waiting(); }, lookup() {} }; }`;
  const rExtra = await runCase(baseRecord({ inputs: [] }), waitGlue);
  assert.equal(rExtra.tries[0].reason, 'call_mismatch');
  assert.equal(rExtra.tries[0].replayed_outcome, null);

  const rWrongOp = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'fs_stat', dir: '/d', path: 'a', ok: false, error: 'no-entry' }],
  }), waitGlue);
  assert.equal(rWrongOp.tries[0].reason, 'call_mismatch');

  const openGlue = `
    export async function instantiate(_g, i) {
      return { perform() { const [[d]] = i['wasi:filesystem/preopens@0.2.2'].getDirectories(); const f = d.openAt({}, 'a.txt', {}, { read: true, write: true }); f.write(new TextEncoder().encode('abc'), 0n); f.close(); }, lookup() {} };
    }
  `;
  const rWrongPath = await runCase(baseRecord({
    grant: { http: [], dirs: [{ guest: '/d', mode: 'rw' }], clock: false, random: false, memory_mb: 64 },
    inputs: [{ seq: 1, op: 'fs_open', dir: '/d', path: 'b.txt', mode: 'rw', ok: true, fd: 1 }],
  }), openGlue);
  assert.equal(rWrongPath.tries[0].reason, 'call_mismatch');

  const rWrongWrite = await runCase(baseRecord({
    grant: { http: [], dirs: [{ guest: '/d', mode: 'rw' }], clock: false, random: false, memory_mb: 64 },
    inputs: [
      { seq: 1, op: 'fs_open', dir: '/d', path: 'a.txt', mode: 'rw', ok: true, fd: 1 },
      { seq: 2, op: 'fs_write', dir: '/d', path: 'a.txt', offset: 0, ok: true, written: 3, sha256: sha('xyz') },
      { seq: 3, op: 'fs_close', fd: 1, ok: true },
    ],
  }), openGlue);
  assert.equal(rWrongWrite.tries[0].reason, 'call_mismatch');

  const rWrongHttpUrl = await runCase(baseRecord({
    grant: { http: ['https://a.test'], dirs: [], clock: false, random: false, memory_mb: 64 },
    inputs: [{
      seq: 1, op: 'http', method: 'POST', url: 'https://a.test/other', ok: true, status: 200,
      request_headers: [['x-tag', 'v1']], request_body: { bytes: 11, sha256: sha('hello-world') },
      response_headers: [], response_body: { bytes: 0 },
    }],
  }), postGlue);
  assert.equal(rWrongHttpUrl.tries[0].reason, 'call_mismatch');

  const rWrongHttpHdr = await runCase(baseRecord({
    grant: { http: ['https://a.test'], dirs: [], clock: false, random: false, memory_mb: 64 },
    inputs: [{
      seq: 1, op: 'http', method: 'POST', url: 'https://a.test/upload', ok: true, status: 200,
      request_headers: [['x-tag', 'v2']], request_body: { bytes: 11, sha256: sha('hello-world') },
      response_headers: [], response_body: { bytes: 0 },
    }],
  }), postGlue);
  assert.equal(rWrongHttpHdr.tries[0].reason, 'call_mismatch');

  const rWrongHttpBody = await runCase(baseRecord({
    grant: { http: ['https://a.test'], dirs: [], clock: false, random: false, memory_mb: 64 },
    inputs: [{
      seq: 1, op: 'http', method: 'POST', url: 'https://a.test/upload', ok: true, status: 200,
      request_headers: [['x-tag', 'v1']], request_body: { bytes: 11, sha256: sha('other-bytes') },
      response_headers: [], response_body: { bytes: 0 },
    }],
  }), postGlue);
  assert.equal(rWrongHttpBody.tries[0].reason, 'call_mismatch');

  const randGlue = `export async function instantiate(_g, i) { return { perform() { i['wasi:random/random@0.2.2'].getRandomBytes(8n); }, lookup() {} }; }`;
  const rWrongRand = await runCase(baseRecord({
    grant: { http: [], dirs: [], clock: false, random: true, memory_mb: 64 },
    inputs: [{ seq: 1, op: 'random_bytes', bytes: 4, sha256: sha('1234'), base64: Buffer.from('1234').toString('base64') }],
  }), randGlue);
  assert.equal(rWrongRand.tries[0].reason, 'call_mismatch');

  // report_mismatch populates replayed_reports
  const repGlue = `export async function instantiate(_g, i) { return { perform() { i['caveat:task/host@0.1.0'].report('refunded', '{"receipt":"re_real"}'); }, lookup() {} }; }`;
  const rRep = await runCase(baseRecord({
    inputs: [{ seq: 1, op: 'report', event: 'refunded', payload: { receipt: 're_forged', revision: 1 }, outcome: 'accepted' }],
  }), repGlue);
  assert.equal(rRep.tries[0].reason, 'report_mismatch');
  assert.deepEqual(rRep.tries[0].replayed_reports, [{ event: 'refunded', payload: { receipt: 're_real', revision: 1 }, outcome: 'accepted' }]);
  assert.ok(formatTryVerify(rRep).includes('FAIL refund@1 perform#1 (payments) [report_mismatch]'));

  // outcome_mismatch
  const throwGlue = `export async function instantiate() { return { perform() { throw new Error('unexpected trap'); }, lookup() {} }; }`;
  const rOut = await runCase(baseRecord({ outcome: 'returned' }), throwGlue);
  assert.equal(rOut.tries[0].reason, 'outcome_mismatch');
  assert.equal(rOut.tries[0].replayed_outcome, 'error');

  // unconsumed_inputs
  const rUncons = await runCase(baseRecord({ inputs: [{ seq: 1, op: 'waiting', result: true }] }), noopGlue);
  assert.equal(rUncons.tries[0].reason, 'unconsumed_inputs');

  // replay_timeout
  const spinGlue = `export async function instantiate() { return { perform() { while (true) {} }, lookup() {} }; }`;
  const rTimeout = await runCase(baseRecord(), spinGlue, { timeout: 200 });
  assert.equal(rTimeout.tries[0].reason, 'replay_timeout');
  assert.equal(rTimeout.tries[0].replayed_outcome, 'timed_out');
  assert.equal(rTimeout.tries[0].detail, 'offline replay timed out after 200ms');

  // pre-aborted signal throws RunnerError('aborted', ...)
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runCase(baseRecord(), noopGlue, { signal: ac.signal }),
    err => err instanceof RunnerError && err.kind === 'aborted',
  );

  // events_mismatch: missing, tampered payload, extra unaccounted event (and line filter skips extra check)
  const acceptedRec = baseRecord({
    inputs: [{ seq: 1, op: 'report', event: 'refunded', payload: { receipt: 're_real', revision: 1 }, outcome: 'accepted' }],
  });
  const rEvMissing = await runCase(acceptedRec, repGlue, { events: '' });
  assert.equal(rEvMissing.tries[0].reason, 'events_mismatch');
  assert.equal(rEvMissing.tries[0].events_matched, false);

  const rEvTampered = await runCase(acceptedRec, repGlue, {
    events: [{ event: 'refunded', agent: 'payments', payload: { receipt: 're_other', revision: 1 } }],
  });
  assert.equal(rEvTampered.tries[0].reason, 'events_mismatch');

  const extraEvents = [
    { event: 'refund_started', agent: 'runner', payload: { revision: 1, key: 'rk_1' } },
    { event: 'refunded', agent: 'payments', payload: { receipt: 're_real', revision: 1 } },
    { event: 'refund_failed', agent: 'payments', payload: { revision: 1 } },
  ];
  const rEvExtra = await runCase(acceptedRec, repGlue, { events: extraEvents });
  assert.equal(rEvExtra.tries[0].reason, 'events_mismatch');
  assert.match(rEvExtra.tries[0].detail, /unaccounted event refund_failed/);

  const rEvExtraWithLine = await runCase(acceptedRec, repGlue, { events: extraEvents, line: 1 });
  assert.equal(rEvExtraWithLine.ok, true);

  // Committed C1_clean record parses and flags component_sha256_mismatch for a different component.
  const c1Raw = await readFile(path.join(repo, 'experiments/boxed-try-inputs-catch/records/C1_clean/try-inputs.jsonl'), 'utf8');
  const c1Parsed = parseTryInputs(c1Raw);
  assert.equal(c1Parsed.length, 2);
  const c1Res = await verifyTryInputs({
    box: createJcoBox({ jco: makeTestJco({ 'verify-other': { glue: noopGlue } }) }),
    tryInputs: c1Raw,
    components: otherComp,
  });
  assert.equal(c1Res.ok, false);
  assert.equal(c1Res.mismatched, 2);
  assert.equal(c1Res.tries[0].reason, 'component_sha256_mismatch');
});

test('parseTryInputs and verifyTryInputs validate limits, blank lines, filters, component maps and dispose()', async () => {
  const compA = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'map-a' });
  const compB = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'map-b' });
  const mkRec = (id, rev, agent, comp) => ({
    schema: TRY_INPUTS_SCHEMA, id, series: 's', revision: rev, key: `k${rev}`, agent,
    step: 'perform', attempt: 1, component_sha256: createHash('sha256').update(comp).digest('hex'),
    grant: { http: [], dirs: [], clock: false, random: false, memory_mb: 64 },
    request: { id, revision: rev, key: `k${rev}`, value: null, grounds: [] },
    outcome: 'returned', inputs: [], truncated: false,
  });
  const text = `\uFEFF\r\n${JSON.stringify(mkRec('s@1', 1, 'a', compA))}\r\n\r\n${JSON.stringify(mkRec('s@2', 2, 'b', compB))}\n`;
  const parsed = parseTryInputs(text);
  assert.deepEqual(parsed.map(p => p.line), [2, 4]);

  let prepareCalls = 0;
  let disposeCalls = 0;
  const noopGlue = 'export async function instantiate() { return { perform() {}, lookup() {} }; }';
  const baseBox = createJcoBox({ jco: makeTestJco({ 'map-a': { glue: noopGlue }, 'map-b': { glue: noopGlue } }) });
  const countingBox = {
    async prepareReplay(opts) {
      prepareCalls += 1;
      const p = await baseBox.prepareReplay(opts);
      return { ...p, dispose() { disposeCalls += 1; } };
    },
  };
  const rMap = await verifyTryInputs({
    box: countingBox,
    tryInputs: text,
    components: new Map([['a', compA], ['*', compB]]),
  });
  assert.equal(rMap.ok, true);
  assert.deepEqual(rMap.tries.map(t => t.line), [2, 4]);
  assert.equal(prepareCalls, 2);
  assert.equal(disposeCalls, 2);

  // Deduplication across two agents sharing '*'
  prepareCalls = 0;
  disposeCalls = 0;
  const rDedup = await verifyTryInputs({
    box: countingBox,
    tryInputs: [mkRec('s@1', 1, 'a', compA), mkRec('s@2', 2, 'b', compA)],
    components: { '*': compA },
  });
  assert.equal(rDedup.ok, true);
  assert.equal(prepareCalls, 1);
  assert.equal(disposeCalls, 1);

  // Filters
  const rId = await verifyTryInputs({ box: baseBox, tryInputs: text, components: { a: compA, b: compB }, id: 's@2' });
  assert.deepEqual(rId.tries.map(t => t.line), [4]);
  const rAgent = await verifyTryInputs({ box: baseBox, tryInputs: text, components: { a: compA }, agent: 'a' });
  assert.deepEqual(rAgent.tries.map(t => t.line), [2]);
  const rLine = await verifyTryInputs({ box: baseBox, tryInputs: text, components: { b: compB }, line: 4 });
  assert.deepEqual(rLine.tries.map(t => t.line), [4]);

  // Config / validation errors
  const bad = fn => assert.rejects(fn, err => err instanceof RunnerError && err.kind === 'config');
  await bad(async () => parseTryInputs(123));
  await bad(async () => parseTryInputs('{not json}'));
  await bad(async () => parseTryInputs(`${' '.repeat(0)}{"pad":"${'x'.repeat(1024 * 1024)}"}`));
  const rec = mkRec('s@1', 1, 'a', compA);
  // A legacy gap must be covered by omitted_events and can never be replayed.
  const withGap = {
    ...rec, truncated: true, omitted_events: 2,
    inputs: [1, 3, 5].map(seq => ({ seq, op: 'waiting', result: true })),
  };
  const mixed = [withGap, rec].map(r => JSON.stringify(r)).join('\n');
  const verifyMixed = line => verifyTryInputs({ box: baseBox, tryInputs: mixed, components: compA, line });
  assert.equal((await verifyMixed(1)).tries[0].reason, 'truncated_log');
  assert.equal((await verifyMixed(2)).verified, 1);
  for (const override of [
    { truncated: false }, { omitted_events: 1 }, { omitted_events: -1 }, { omitted_events: true },
    ...[[1, 3, 3], [1, 3, 2], [0, 2], [1, 2.5]].map(ids => ({ inputs: ids.map(seq => ({ seq, op: 'waiting' })) })),
  ]) {
    await bad(async () => parseTryInputs(JSON.stringify({ ...withGap, ...override })));
  }
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, schema: 'wrong/0.1' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, grant: { ...rec.grant, memory_mb: 0 } })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, grant: { ...rec.grant, memory_mb: 4097 } })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, inputs: [{ seq: 2, op: 'waiting', result: true }] })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, inputs: [{ seq: 1, op: 'bogus' }] })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, inputs: [{ seq: 1, op: 'report', event: 'x', payload: {}, outcome: 'maybe' }] })));
  // Optional error_code / error / error_detail / error_detail_truncated validation on caveat-try-inputs/0.1
  assert.equal(parseTryInputs(JSON.stringify({ ...rec, outcome: 'error' })).length, 1);
  assert.equal(parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_code: 'task_error', error: 'boxed task failed' })).length, 1);
  assert.equal(parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_code: 'task_error', error: 'boxed task failed', error_detail: 'boom', error_detail_truncated: true })).length, 1);
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'returned', error_code: 'task_error' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_code: 'unknown_code' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_code: 42 })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'returned', error: 'boom' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'timed_out', error: 'boom' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'closed', error: 'boom' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: '' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: null })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 42 })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'x'.repeat(4097) })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'returned', error_detail: 'boom' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_detail: '' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_detail: 'x'.repeat(4097) })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_detail_truncated: true })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_detail: 'boom', error_detail_truncated: 'yes' })));
  // Legacy error_truncated: accepted read-only as boolean alongside error (never emitted by new writers).
  const legacyTrue = parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'boom', error_truncated: true }));
  assert.equal(legacyTrue.length, 1);
  assert.equal(legacyTrue[0].record.error, 'boom');
  assert.equal(legacyTrue[0].record.error_truncated, true);
  assert.equal(parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'boom', error_truncated: false })).length, 1);
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error_truncated: true })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'boom', error_truncated: 'yes' })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'boom', error_truncated: 1 })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'error', error: 'boom', error_truncated: null })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'returned', error_truncated: true })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'returned', error: 'boom', error_truncated: true })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'timed_out', error_truncated: true })));
  await bad(async () => parseTryInputs(JSON.stringify({ ...rec, outcome: 'closed', error_truncated: true })));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: '\n\n', components: compA }));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: text, components: compA, id: 'nope@1' }));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: text, components: { a: compA } }));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: text, components: { a: null, b: compB } }));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: text, components: compA, timeout: 0 }));
  await bad(() => verifyTryInputs({ box: baseBox, tryInputs: text, components: compA, line: 0 }));
});

test('caveat verify-try CLI exits 0 on verified, 1 on mismatch/unreplayable, and 2 on invalid args or missing jco', async () => {
  await withTempDir(async dir => {
    const storeDir = path.join(dir, 'store');
    await mkdir(storeDir, { recursive: true });
    const compPath = path.join(dir, 'pay.wasm');
    const otherPath = path.join(dir, 'other.wasm');
    const compBytes = buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'cli-verify' });
    await writeFile(compPath, compBytes);
    await writeFile(otherPath, buildComponentBinary({ imports: [HOST_INTERFACE], tag: 'cli-verify-other' }));

    const jcoDir = path.join(dir, 'node_modules', '@bytecodealliance', 'jco');
    await mkdir(jcoDir, { recursive: true });
    await writeFile(path.join(jcoDir, 'package.json'), JSON.stringify({
      name: '@bytecodealliance/jco', version: '0.0.0-test', type: 'module', exports: { '.': './api.js' },
    }));
    await writeFile(path.join(jcoDir, 'api.js'), `
      export function transpile() {
        return {
          files: {
            'task.js': \`
              export async function instantiate(_g, imports) {
                const host = imports['caveat:task/host@0.1.0'];
                return {
                  perform() { host.report('refunded', JSON.stringify({ receipt: 're_cli_v1' })); },
                  lookup() {},
                };
              }
            \`,
          },
          imports: ['caveat:task/host@0.1.0'],
        };
      }
    `);

    const record = {
      schema: TRY_INPUTS_SCHEMA, id: 'refund@1', series: 'refund', revision: 1, key: 'rk_cli',
      agent: 'payments', step: 'perform', attempt: 1,
      component_sha256: createHash('sha256').update(compBytes).digest('hex'),
      grant: { http: [], dirs: [], clock: false, random: false, memory_mb: 64 },
      request: { id: 'refund@1', revision: 1, key: 'rk_cli', value: 10, grounds: [] },
      outcome: 'returned',
      inputs: [{ seq: 1, op: 'report', event: 'refunded', payload: { receipt: 're_cli_v1', revision: 1 }, outcome: 'accepted' }],
      truncated: false,
    };
    const tryPath = path.join(storeDir, 'try-inputs.jsonl');
    const evPath = path.join(storeDir, 'events.jsonl');
    await writeFile(tryPath, `${JSON.stringify(record)}\n`);
    await writeFile(evPath, `${JSON.stringify({ event: 'refunded', agent: 'payments', payload: { receipt: 're_cli_v1', revision: 1 } })}\n`);

    const runCli = (args, cwd = dir) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', timeout: 60_000,
    });

    // 0: --store + --json (auto-checks events.jsonl)
    const okJson = runCli(['verify-try', '--json', '--store', storeDir, '--component', compPath]);
    assert.equal(okJson.status, 0, okJson.stdout + okJson.stderr);
    const parsed = JSON.parse(okJson.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.events_checked, true);

    // 0: standalone + --events + named agent component + filters + text
    const okText = runCli([
      'verify-try', '--events', evPath, '--id', 'refund@1', '--agent', 'payments',
      '--timeout', '5000', '--component', `payments=${compPath}`, tryPath,
    ]);
    assert.equal(okText.status, 0, okText.stdout + okText.stderr);
    assert.match(okText.stdout, /PASS refund@1 perform#1 \(payments\).*\(events matched\)/);

    // 1: mismatch
    const badSha = runCli(['verify-try', '--json', '--store', storeDir, '--component', otherPath]);
    assert.equal(badSha.status, 1, badSha.stdout + badSha.stderr);
    assert.equal(JSON.parse(badSha.stdout.trim()).tries[0].reason, 'component_sha256_mismatch');

    // 2: usage / read / missing jco
    assert.equal(runCli(['verify-try', '--store', storeDir]).status, 2);
    assert.equal(runCli(['verify-try', '--store', storeDir, tryPath, '--component', compPath]).status, 2);
    assert.equal(runCli(['verify-try', '--component', compPath]).status, 2);
    assert.equal(runCli(['verify-try', '--timeout', '0', '--store', storeDir, '--component', compPath]).status, 2);
    assert.equal(runCli(['verify-try', '--store', storeDir, '--component', compPath, '--component', otherPath]).status, 2);
    assert.equal(runCli(['verify-try', '--store', storeDir, '--component', `payments=${compPath}`, '--component', `payments=${otherPath}`]).status, 2);
    assert.equal(runCli(['verify-try', path.join(dir, 'missing.jsonl'), '--component', compPath]).status, 2);

    // resolveProjectJco walks upward, so use a fresh sibling tempdir without @bytecodealliance/jco.
    await withTempDir(async otherDir => {
      const noJco = runCli(['verify-try', '--store', storeDir, '--component', compPath], otherDir);
      assert.equal(noJco.status, 2);
      assert.match(noJco.stderr, /@bytecodealliance\/jco/);
    });
  });
});
