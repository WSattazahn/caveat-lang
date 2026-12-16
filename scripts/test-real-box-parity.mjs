// Run the WAT baseline, compare independent Rust and C components, or compare a
// Rust component that uses WASI, on both real boxes.
// Optional engines belong to the test environment, not the published packages.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox, formatTryVerify, verifyTryInputs } from '../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../kit/lib/node.mjs';
import { openRunner } from '../kit/lib/run.mjs';
import { fileStore } from '../kit/lib/starter-node.mjs';

const [python, jcoRoot, ...guests] = process.argv.slice(2);
const wasiGuest = guests[0] === '--wasi' && guests.length === 2 ? guests[1] : null;
assert(python && jcoRoot && (wasiGuest || [0, 2].includes(guests.length)),
  'usage: node scripts/test-real-box-parity.mjs <python> <jco-install-directory> [<rust.wasm> <c.wasm> | --wasi <wasi.wasm>]');
const jcoRequire = createRequire(join(resolve(jcoRoot), 'package.json'));
const jco = await import(pathToFileURL(jcoRequire.resolve('@bytecodealliance/jco')).href);
const fixtures = fileURLToPath(new URL('./fixtures/real-box-parity/', import.meta.url));
const source = fileURLToPath(new URL('../examples/tasks/refund-agent/refund.cav', import.meta.url));
const runPython = (...args) => {
  const run = spawnSync(python, [join(fixtures, 'run.py'), ...args], {
    encoding: 'utf8', timeout: 90000, windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
};

// The WASI guest calls web servers in this process, so Python runs while the
// event loop keeps serving them.
const runPythonAsync = (...args) => new Promise((resolveRun, rejectRun) => {
  const child = spawn(python, [join(fixtures, 'run.py'), ...args], {
    windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 90000);
  child.on('error', rejectRun);
  child.on('close', status => {
    clearTimeout(timer);
    if (status === 0) resolveRun(stdout);
    else rejectRun(new Error('run.py failed (' + status + '): ' + stderr));
  });
});

async function testGuest(dir, component, label, expectedReceipts) {
  const storeDirectory = join(dir, label);
  const digest = () => readFile(component).then(bytes => createHash('sha256').update(bytes).digest('hex'));
  const sha256 = await digest();
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: await readFile(source, 'utf8'),
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component, grant: {},
    }],
  });
  let result;
  try {
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      assert.equal((await runner.send('request_refund', { order, amount }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed', 'Jco must produce a real receipt');
    }
    result = { view: runner.view(), explain: await runner.explain() };
  } finally {
    await runner.close();
  }
  for (const filename of ['events.jsonl', 'runner.json']) {
    result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
  }
  const pythonResult = JSON.parse(runPython('run', source, component));
  assert.equal(await digest(), sha256, 'both engines must read an unchanged component');
  assert.deepEqual(pythonResult, result, label + ': real engines must agree on records and explanations');
  const [first, second] = result.explain.decisions.find(series => series.name === 'refund').revisions;
  assert.equal(first.value, 500);
  assert.equal(first.status, 'superseded');
  assert.deepEqual(first.history.find(event => event.change === 'reopened')?.because, ['approvals@2']);
  assert.equal(second.value, 450);
  assert.deepEqual(second.grounds.evidence, ['tickets@2']);
  assert.deepEqual(second.outcome.because, ['receipts@2']);
  assert.equal(second.outcome.value, 1);
  assert.deepEqual(
    result.explain.events.filter(event => event.event === 'refunded').map(event => event.payload),
    expectedReceipts.map((receipt, index) => ({ revision: index + 1, receipt, amount: [500, 450][index] })),
  );
  console.log(label + ': Jco and Wasmtime agree; component SHA-256 ' + sha256);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, label + '_sha256=' + sha256 + '\n');
  }
  return { result, sha256 };
}

// D119: a try may create only one linear memory, so that grant.memoryMb holds
// for the whole try. The WAT baseline with its memory's module instantiated a
// second time must fail every try on both engines, with the same records.
async function testSecondMemoryRefused(dir) {
  const once = '  (core instance $store (instantiate $storage))\n';
  const wat = await readFile(join(fixtures, 'receipt.wat'), 'utf8');
  assert.equal(wat.split(once).length, 2, 'receipt.wat must instantiate its storage module once');
  const twiceWat = join(dir, 'memory-twice.wat');
  await writeFile(twiceWat, wat.replace(once, once + '  (core instance $spare (instantiate $storage))\n'));
  const component = join(dir, 'memory-twice.wasm');
  runPython('compile', twiceWat, component);
  const storeDirectory = join(dir, 'memory-twice');
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: await readFile(source, 'utf8'),
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component, grant: {},
    }],
  });
  let result;
  try {
    assert.equal((await runner.send('request_refund', { order: 'T-1', amount: 500 }, { agent: 'support' })).accepted, true);
    assert.equal((await runner.send('approve', { order: 'T-1' }, { agent: 'manager' })).accepted, true);
    await runner.idle();
    assert.equal(runner.view().bindings.refund.status, 'needs a person', 'Jco must refuse the second memory');
    result = { view: runner.view(), explain: await runner.explain() };
  } finally {
    await runner.close();
  }
  for (const filename of ['events.jsonl', 'runner.json']) {
    result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
  }
  assert.deepEqual(JSON.parse(runPython('stopped', source, component)), result,
    'D119: real engines must both refuse a second memory, with the same records');
  console.log('D119: Jco and Wasmtime both refuse a second linear memory in one try.');
}

// Optional per-try boxed input log (caveat-try-inputs/0.1): Jco and Wasmtime
// must write the exact same try-inputs.jsonl bytes alongside events.jsonl and
// runner.json when recordTryInputs / record_try_inputs is enabled.
async function testTryInputsParity(dir, component) {
  const storeDirectory = join(dir, 'try-inputs');
  const runner = await openRunner({
    runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
    source: await readFile(source, 'utf8'),
    store: await fileStore(storeDirectory),
    agent: 'runner', generateKey: request => 'real-' + request.id,
    recordTryInputs: true,
    box: createJcoBox({ jco }),
    tasks: [{
      agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
      attempts: 1, timeout: 15000, component, grant: {},
    }],
  });
  let result;
  try {
    for (const [order, amount] of [['T-1', 500], ['T-1-corrected', 450]]) {
      assert.equal((await runner.send('request_refund', { order, amount }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order }, { agent: 'manager' })).accepted, true);
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed', 'Jco must settle with recordTryInputs');
    }
    result = { view: runner.view(), explain: await runner.explain() };
  } finally {
    await runner.close();
  }
  for (const filename of ['events.jsonl', 'runner.json', 'try-inputs.jsonl']) {
    result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
  }
  const pythonResult = JSON.parse(runPython('try-inputs', source, component));
  assert.deepEqual(pythonResult, result, 'try-inputs.jsonl: Jco and Wasmtime must write the exact same bytes');
  const records = Buffer.from(result['try-inputs.jsonl'], 'hex').toString('utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(records.length, 2);
  assert.equal(records[0].schema, 'caveat-try-inputs/0.1');
  assert.equal(records[0].truncated, false);
  console.log('try-inputs.jsonl: Jco and Wasmtime write the exact same bytes.');

  // Offline verify-try parity (caveat-try-verify/0.1): Jco and Wasmtime must
  // emit byte-for-byte identical JSON and formatted text on both clean and
  // tampered try-inputs.jsonl logs.
  const tryPath = join(storeDirectory, 'try-inputs.jsonl');
  const eventsPath = join(storeDirectory, 'events.jsonl');
  const rawTry = await readFile(tryPath, 'utf8');
  const rawEvents = await readFile(eventsPath, 'utf8');
  const cleanJs = await verifyTryInputs({
    box: createJcoBox({ jco }),
    tryInputs: rawTry,
    components: component,
    events: rawEvents,
  });
  assert.equal(cleanJs.ok, true, JSON.stringify(cleanJs));
  assert.equal(cleanJs.verified, 2);
  const cleanPy = JSON.parse(runPython('verify-try', component, tryPath, eventsPath));
  assert.equal(cleanPy.json, JSON.stringify(cleanJs), 'verify-try (clean): JSON must be byte-for-byte identical');
  assert.equal(cleanPy.text, formatTryVerify(cleanJs), 'verify-try (clean): formatted text must be byte-for-byte identical');

  const tamperedRecords = records.map(r => structuredClone(r));
  const firstReport = tamperedRecords[0].inputs.find(e => e.op === 'report');
  assert.ok(firstReport, 'expected a report entry in line 1');
  firstReport.payload.receipt = 'forged';
  const tamperedRaw = `${tamperedRecords.map(r => JSON.stringify(r)).join('\n')}\n`;
  const tamperedPath = join(storeDirectory, 'try-inputs-tampered.jsonl');
  await writeFile(tamperedPath, tamperedRaw);
  const tamperedJs = await verifyTryInputs({
    box: createJcoBox({ jco }),
    tryInputs: tamperedRaw,
    components: component,
    events: rawEvents,
  });
  assert.equal(tamperedJs.ok, false);
  assert.equal(tamperedJs.tries[0].reason, 'report_mismatch');
  assert.equal(tamperedJs.tries[1].status, 'verified');
  const tamperedPy = JSON.parse(runPython('verify-try', component, tamperedPath, eventsPath));
  assert.equal(tamperedPy.json, JSON.stringify(tamperedJs), 'verify-try (tampered): JSON must be byte-for-byte identical');
  assert.equal(tamperedPy.text, formatTryVerify(tamperedJs), 'verify-try (tampered): formatted text must be byte-for-byte identical');
  console.log('verify-try (caveat-try-verify/0.1): Jco and Wasmtime emit identical JSON and text on clean and tampered logs.');
}

// The WASI guest (fixtures/real-box-parity/rust-wasi) under a grant of a
// read-only and a read-write folder, the clock, random numbers and three web
// origins. Both engines start from the same folders and must write the same
// records and the same receipt, send the same requests and leave the same
// files.
const WASI_RECEIPT = [
  'env0', 'args0', 'clock1', 'slept', 'map1', 'rand16',
  'hello', 'len6', 'dir.escape.hello.txt.ports.txt.sub', 'link1', 'PermissionDenied', 'ReadOnlyFilesystem',
  'subdir1', 'readdirUncategorized',
  'big1', 'made', 'AlreadyExists', 'removed', 'opened70', 'Unsupported',
  's200.GET_0_1.hok.tnone', 's200.POST_3_1.hok.tnone', 'HttpRequestDenied', 'DestinationIpProhibited', 'DnsError',
  'dropped33.held32.HttpRequestDenied',
  // The rules WASI's reference host applies to a request's parts and to
  // fields, and what a task takes only once (D132 to D136).
  'path.000111', 'auth.000011', 'scheme.0011', 'method.01',
  'fields.InvalidSyntax.Forbidden.InvalidSyntax.ok', 'list.InvalidSyntax', 'own.Immutable.ok',
  'take.10101010', 'other.HttpProtocolError',
  'wire.s200.xbe97a.Immutable._caf_C3_A9____x_q__1__636166c3a9_61e9',
  'tcpPermissionDenied',
].join('-');
// What the server saw of the one request sent to a path other than /probe.
const WASI_SEEN = [["/caf%C3%A9/../x?q='1'", '636166c3a9', '61e9']];

async function testWasiGuest(dir, component) {
  const data = join(dir, 'wasi-data');
  const out = join(dir, 'wasi-out');
  const outside = join(dir, 'wasi-outside');
  const servers = [];
  const seen = [];
  const listen = () => new Promise(resolvePort => {
    const server = createServer((request, response) => {
      let length = 0;
      request.on('data', chunk => { length += chunk.length; });
      request.on('end', () => {
        if (request.url === '/probe') {
          response.writeHead(200, { 'content-type': 'text/plain', 'x-reply': 'ok' });
          response.end(`${request.method}:${length}:${request.headers['x-probe'] ?? '-'}`);
          return;
        }
        // Any other target: answer the target and header bytes that arrived
        // (Node reads a header one character per byte), with a header that
        // is not UTF-8 (D132, D133).
        const hex = name => Buffer.from(request.headers[name] ?? '', 'latin1').toString('hex');
        seen.push([request.url, hex('x-probe'), hex('x-latin')]);
        response.writeHead(200, { 'x-bytes': Buffer.from([0xe9, 0x7a]).toString('latin1') });
        response.end(`${request.url}|${hex('x-probe')}|${hex('x-latin')}`);
      });
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolvePort(server.address().port));
  });
  const [allowedPort, refusedPort] = [await listen(), await listen()];
  const reset = async () => {
    for (const folder of [data, out, outside]) await rm(folder, { recursive: true, force: true });
    await mkdir(join(data, 'sub'), { recursive: true });
    await mkdir(out, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(data, 'hello.txt'), 'hello\n');
    await writeFile(join(data, 'ports.txt'), `${allowedPort} ${refusedPort}\n`);
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await symlink(outside, join(data, 'escape'), 'dir');
  };
  const origins = [`http://127.0.0.1:${allowedPort}`, 'https://localhost:9', 'https://caveat-probe.invalid'];
  const dirs = [{ path: data, guest: '/data', mode: 'ro' }, { path: out, guest: '/out', mode: 'rw' }];
  const outFiles = async () => {
    const names = (await readdir(out)).sort();
    return { names, synced: await readFile(join(out, 'synced.txt'), 'utf8') };
  };
  try {
    await reset();
    const storeDirectory = join(dir, 'wasi');
    const runner = await openRunner({
      runtime: await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME),
      source: await readFile(source, 'utf8'),
      store: await fileStore(storeDirectory),
      agent: 'runner', generateKey: request => 'real-' + request.id,
      box: createJcoBox({ jco }),
      tasks: [{
        agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
        attempts: 1, timeout: 30000, component,
        grant: { dirs, http: origins, allowLoopbackHttp: true, clock: true, random: true },
      }],
    });
    let result;
    try {
      assert.equal((await runner.send('request_refund', { order: 'T-1', amount: 500 }, { agent: 'support' })).accepted, true);
      assert.equal((await runner.send('approve', { order: 'T-1' }, { agent: 'manager' })).accepted, true);
      await runner.idle();
      assert.equal(runner.view().bindings.refund.status, 'paid or failed', 'Jco must run the WASI guest to its receipt');
      result = { view: runner.view(), explain: await runner.explain() };
    } finally {
      await runner.close();
    }
    for (const filename of ['events.jsonl', 'runner.json']) {
      result[filename] = (await readFile(join(storeDirectory, filename))).toString('hex');
    }
    const receipts = result.explain.events.filter(event => event.event === 'refunded').map(event => event.payload.receipt);
    assert.deepEqual(receipts, [WASI_RECEIPT], 'Jco must give the WASI guest the expected answers');
    assert.deepEqual(seen.splice(0), WASI_SEEN, 'Jco must send the path and header bytes as the guest set them');
    const nodeFiles = await outFiles();
    assert.deepEqual(nodeFiles, { names: ['made', 'synced.txt'], synced: 'synced' });

    await reset();
    const grant = { dirs, http: origins, allow_loopback_http: true, clock: true, random: true };
    const pythonResult = JSON.parse(await runPythonAsync('wasi', source, component, JSON.stringify(grant)));
    assert.deepEqual(pythonResult, result, 'WASI: real engines must agree on records and explanations');
    assert.deepEqual(seen, WASI_SEEN, 'WASI: both engines must send the same path and header bytes');
    assert.deepEqual(await outFiles(), nodeFiles, 'WASI: both engines must leave the same files');
  } finally {
    for (const server of servers) server.close();
  }
  const sha256 = createHash('sha256').update(await readFile(component)).digest('hex');
  console.log('WASI: Jco and Wasmtime agree on files, clock, random numbers and web calls; component SHA-256 ' + sha256);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'WASI_sha256=' + sha256 + '\n');
}

const dir = await mkdtemp(join(tmpdir(), 'caveat-real-box-parity-'));
try {
  if (wasiGuest) {
    await testWasiGuest(dir, resolve(wasiGuest));
  } else if (guests.length === 0) {
    const component = join(dir, 'receipt.wasm');
    runPython('compile', join(fixtures, 'receipt.wat'), component);
    await testGuest(dir, component, 'WAT', ['real-engine-fixture', 'real-engine-fixture']);
    await testSecondMemoryRefused(dir);
    await testTryInputsParity(dir, component);
  } else {
    const receipts = ['synthetic-500', 'synthetic-450'];
    const rust = await testGuest(dir, resolve(guests[0]), 'Rust', receipts);
    const c = await testGuest(dir, resolve(guests[1]), 'C', receipts);
    assert.notEqual(rust.sha256, c.sha256, 'the two languages must supply different component bytes');
    assert.deepEqual(rust.result, c.result, 'all four runs must agree');
    console.log('Rust and C × Jco and Wasmtime: 4/4 agree on events.jsonl, runner.json, view and explain.');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
