// Mechanically verifies the Step 4 two-measure evaluation artifacts:
//   - Measure 2: 3 unseen strict-warning-free .cav programs + 9 verbatim first-draft
//     blind submissions (.cavtask, Typed TypeScript, Typed Python)
//   - Measure 1: 6 authentic Caveat execution records (3 clean + 3 seeded wrong reports)
//     and 12 blind record-only reviewer verdicts
//
// Local usage (no extra compilers required):
//   node experiments/task-language/two-measures/verify.mjs
//
// Full CI usage (pinned tsc 5.9.3, mypy 1.19.1, real Wasm builds + Jco/Wasmtime parity):
//   node experiments/task-language/two-measures/verify.mjs \
//     --tsc --mypy /tmp/test/bin/python \
//     --build-wasm /path/to/wasm-tools --jco-root /path/to/jco --target-dir /tmp/target
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJcoBox } from '../../../kit/lib/box-node.mjs';
import { explain, formatExplanation } from '../../../kit/lib/explain.mjs';
import { defaultRuntimeDirectory, loadRuntimeFromDirectory } from '../../../kit/lib/node.mjs';
import { review, formatReview } from '../../../kit/lib/review.mjs';
import { openRunner } from '../../../kit/lib/run.mjs';
import { fileStore } from '../../../kit/lib/starter-node.mjs';
import { memoryStore } from '../../../kit/lib/starter.mjs';
import { checkTask, encodeTask } from '../check.mjs';
import { checkedComponent, readUtf8 } from '../checked-task.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const PROG = join(HERE, 'programs');
const SUB = join(HERE, 'submissions');
const runtimeDir = process.env.CAVEAT_TEST_RUNTIME || defaultRuntimeDirectory();

function parseArgs(argv) {
  const opts = {
    tsc: false,
    mypy: null,
    python: process.platform === 'win32' ? 'python' : 'python3',
    buildWasm: null,
    jcoRoot: null,
    targetDir: null,
    writeRecords: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tsc') opts.tsc = true;
    else if (a === '--write-records') opts.writeRecords = true;
    else if (a === '--mypy') { opts.mypy = argv[++i]; opts.python = opts.mypy; }
    else if (a === '--python') opts.python = argv[++i];
    else if (a === '--build-wasm') opts.buildWasm = argv[++i];
    else if (a === '--jco-root') opts.jcoRoot = argv[++i];
    else if (a === '--target-dir') opts.targetDir = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const runtime = await loadRuntimeFromDirectory(runtimeDir);
const sha = s => createHash('sha256').update(s).digest('hex');

const DOC1 = 'sha256-' + 'a'.repeat(64);
const DOC2 = 'sha256-' + 'b'.repeat(64);

const TASKS = [
  {
    id: 't1', name: 'grant_disbursement', file: 'grant_disbursement.cav',
    agent: 'treasury', answers: 'grant', start: 'disbursement_started', stop: 'disbursement_stopped',
    scenarios: [
      { send: ['approve_grant', { amount: 250 }, 'board'], expectEvent: 'disbursement_sent', expectPayload: { revision: 1, amount: 250, voucher: 'voucher-250' } },
      { send: ['approve_grant', { amount: 5000 }, 'board'], expectEvent: 'disbursement_sent', expectPayload: { revision: 2, amount: 5000, voucher: 'voucher-5000' } },
    ],
    badValues: [9, 5001, 12.5, NaN],
  },
  {
    id: 't2', name: 'tier_audit', file: 'tier_audit.cav',
    agent: 'auditor', answers: 'audit', start: 'audit_started', stop: 'audit_stopped',
    scenarios: [
      { send: ['request_audit', { tier: 1 }, 'coordinator'], expectEvent: 'audit_scored', expectPayload: { revision: 1, risk_score: 15, tag: 'tier-1' } },
      { send: ['request_audit', { tier: 2 }, 'coordinator'], expectEvent: 'audit_scored', expectPayload: { revision: 2, risk_score: 85, tag: 'tier-2' } },
    ],
    badValues: [0, 3, 1.5, NaN],
  },
  {
    id: 't3', name: 'policy_snapshot', file: 'policy_snapshot.cav',
    agent: 'checker', answers: 'check', start: 'check_started', stop: 'check_stopped',
    scenarios: [
      { send: ['request_policy_check', { version: 1, doc: DOC1, classification: 1 }, 'host'], expectEvent: 'policy_checked', expectPayload: { revision: 1, confidence: 90, snapshot: DOC1 } },
      { send: ['policy_changed', {}, 'host'], noTask: true },
      { send: ['request_policy_check', { version: 2, doc: DOC2, classification: 2 }, 'host'], expectEvent: 'policy_checked', expectPayload: { revision: 2, confidence: 10, snapshot: DOC2 } },
    ],
    badValues: [0, 3],
  },
];

// Reference IR executor matching experiments/task-language/interpreter/src/lib.rs.
async function runCavtaskIR(ops, request, report) {
  let wholeVal = null;
  for (const op of ops) {
    const [kind, ...args] = op;
    if (kind === 'whole') {
      const [lo, hi] = args;
      const v = request.value;
      if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < lo || v > hi) {
        throw new Error(`whole out of range ${lo}..${hi}`);
      }
      wholeVal = v;
    } else if (kind === 'waiting') {
      if (!request.waiting()) throw new Error('request is no longer waiting');
    } else if (kind === 'fail') {
      throw new Error(args[0]);
    } else if (kind === 'snapshot-score') {
      const [event, numField, idField, s1, s2] = args;
      const score = request.value === 1 ? s1 : request.value === 2 ? s2 : null;
      if (score === null) throw new Error('unknown classification');
      const docs = request.grounds.filter(g => g.name === `docs@${request.revision}` && typeof g.note === 'string' && /^sha256-[0-9a-f]{64}$/.test(g.note));
      if (docs.length !== 1) throw new Error('expected unique sha256 snapshot docs@N ground');
      await report(event, { [numField]: score, [idField]: docs[0].note });
      return;
    } else if (kind === 'report') {
      const [event, count, ...flat] = args;
      const payload = {};
      let i = 0;
      for (let f = 0; f < count; f++) {
        const fk = flat[i++];
        if (fk === 'receipt-number') { const [name, prefix] = [flat[i++], flat[i++]]; payload[name] = `${prefix}${wholeVal}`; }
        else if (fk === 'receipt-literal') { const [name, lit] = [flat[i++], flat[i++]]; payload[name] = lit; }
        else if (fk === 'number-request') { const name = flat[i++]; payload[name] = wholeVal; }
        else if (fk === 'number-literal') { const [name, val] = [flat[i++], flat[i++]]; payload[name] = val; }
        else if (fk === 'number-if') { const [name, piv, yes, no] = [flat[i++], flat[i++], flat[i++], flat[i++]]; payload[name] = wholeVal === piv ? yes : no; }
        else throw new Error(`unknown field kind ${fk}`);
      }
      await report(event, payload);
      return;
    } else {
      throw new Error(`unknown op ${kind}`);
    }
  }
}

function runCaveatCli(...args) {
  const res = spawnSync(process.execPath, [join(ROOT, 'kit/bin/caveat.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, CAVEAT_TEST_RUNTIME: runtimeDir },
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `caveat ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout.replace(/\r\n/g, '\n');
}

function runTsc(...args) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npm, ['exec', '--yes', '--package=typescript@5.9.3', '--', 'tsc', ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32',
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `tsc failed:\n${res.stdout}\n${res.stderr}`);
  return res;
}

// 1. Verify unseen .cav programs pass strict check and checked-in declarations match.
for (const t of TASKS) {
  const cavPath = join(PROG, t.file);
  const checkOut = runCaveatCli('check', '--strict', cavPath);
  assert.match(checkOut, /no warnings/, checkOut);
  const freshDts = runCaveatCli('types', cavPath);
  const savedDts = (await readFile(join(PROG, `${t.name}.d.ts`), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(savedDts, freshDts, `${t.name}.d.ts drifted from caveat types`);
  const freshPy = runCaveatCli('types', '--python', cavPath);
  const savedPy = (await readFile(join(PROG, `${t.name}_types.py`), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(savedPy, freshPy, `${t.name}_types.py drifted from caveat types --python`);
}

// 2. Verify all 9 verbatim blind Measure 2 submissions.
const measure2 = JSON.parse(await readFile(join(HERE, 'measure2-results.json'), 'utf8'));
assert.equal(measure2.runs.length, 9);

const scratch = await mkdtemp(join(tmpdir(), 'caveat-two-measures-'));
try {
  let jco = null;
  if (opts.buildWasm) {
    assert(opts.jcoRoot, '--build-wasm requires --jco-root');
    const req = createRequire(join(resolve(opts.jcoRoot), 'package.json'));
    jco = await import(pathToFileURL(req.resolve('@bytecodealliance/jco')).href);
  }

  for (const t of TASKS) {
    const cavPath = join(PROG, t.file);
    const source = await readUtf8(cavPath);
    const iface = runtime.interface(source);

    // 2a. .cavtask blind submission
    const cavtaskFile = join(SUB, `${t.id}_cavtask.cavtask`);
    const cavtaskText = await readUtf8(cavtaskFile);
    const checked = checkTask(cavtaskText, t.file, iface);
    assert.equal(checked.agent, t.agent);
    encodeTask(checked);

    const irStore = memoryStore();
    const irRunner = await openRunner({
      runtime, source, store: irStore, agent: 'runner', generateKey: req => 'tm-' + req.id,
      tasks: [{
        agent: t.agent, answers: t.answers, start: t.start, stop: t.stop, attempts: 1, timeout: 5000,
        perform: (req, rep) => runCavtaskIR(checked.perform, req, rep),
        lookup: (req, rep) => runCavtaskIR(checked.lookup, req, rep),
      }],
    });
    let irEventsText;
    try {
      for (const step of t.scenarios) {
        const [ev, payload, ag] = step.send;
        assert.equal((await irRunner.send(ev, payload, { agent: ag })).accepted, true);
        await irRunner.idle(5000);
      }
      const lines = await irStore.readLog();
      irEventsText = lines.join('\n') + '\n';
      const reports = lines.map(l => JSON.parse(l)).filter(e => e.agent === t.agent);
      const expected = t.scenarios.filter(s => !s.noTask);
      assert.equal(reports.length, expected.length);
      for (let i = 0; i < expected.length; i++) {
        assert.equal(reports[i].event, expected[i].expectEvent);
        assert.deepEqual(reports[i].payload, expected[i].expectPayload);
      }
    } finally {
      await irRunner.close();
    }
    for (const bv of t.badValues) {
      await assert.rejects(() => runCavtaskIR(checked.perform, { revision: 1, key: 'k', value: bv, grounds: [{ name: 'docs@1', note: DOC1 }], waiting: () => true }, async () => {}));
    }
    await assert.rejects(() => runCavtaskIR(checked.perform, { revision: 1, key: 'k', value: t.id === 't1' ? 100 : 1, grounds: [{ name: 'docs@1', note: DOC1 }], waiting: () => false }, async () => {}));
    await assert.rejects(() => runCavtaskIR(checked.lookup, { revision: 1, key: 'k', value: 100, grounds: [], waiting: () => true }, async () => {}), /no lookup/);

    // Optional real Wasm build + Jco & Wasmtime byte-for-byte parity
    if (opts.buildWasm) {
      const outDir = join(scratch, `wasm-${t.id}`);
      const buildArgs = [join(ROOT, 'experiments/task-language/task.mjs'), 'build', cavtaskFile, cavPath, outDir, opts.buildWasm];
      if (opts.targetDir) buildArgs.push(opts.targetDir);
      const build = spawnSync(process.execPath, buildArgs, {
        cwd: ROOT, encoding: 'utf8', windowsHide: true,
        env: { ...process.env, CAVEAT_TEST_RUNTIME: runtimeDir },
      });
      if (build.error) throw build.error;
      assert.equal(build.status, 0, `task.mjs build ${t.id} failed:\n${build.stdout}\n${build.stderr}`);
      const wasmPath = join(outDir, 'task.wasm');
      const guest = await checkedComponent(wasmPath, source, t.agent);
      const jcoDir = join(scratch, `jco-${t.id}`);
      const jcoRunner = await openRunner({
        runtime, source, store: await fileStore(jcoDir), agent: 'runner', generateKey: req => 'tm-' + req.id,
        box: createJcoBox({ jco }),
        tasks: [{ agent: t.agent, answers: t.answers, start: t.start, stop: t.stop, attempts: 1, timeout: 15000, component: guest, grant: {} }],
      });
      try {
        for (const step of t.scenarios) {
          const [ev, payload, ag] = step.send;
          assert.equal((await jcoRunner.send(ev, payload, { agent: ag })).accepted, true);
          await jcoRunner.idle(15000);
        }
      } finally {
        await jcoRunner.close();
      }
      const jcoBytes = await readFile(join(jcoDir, 'events.jsonl'), 'utf8');
      assert.equal(jcoBytes, irEventsText, `Jco boxed events.jsonl must match IR for ${t.name}`);

      const pySpec = JSON.stringify({ agent: t.agent, answers: t.answers, start: t.start, stop: t.stop, scenarios: t.scenarios });
      const wt = spawnSync(opts.python, [join(HERE, 'run_python.py'), 'boxed', cavPath, wasmPath, pySpec], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      if (wt.error) throw wt.error;
      assert.equal(wt.status, 0, `Wasmtime boxed run ${t.id} failed:\n${wt.stdout}\n${wt.stderr}`);
      const wtBytes = Buffer.from(JSON.parse(wt.stdout).eventsHex, 'hex').toString('utf8');
      assert.equal(wtBytes, irEventsText, `Wasmtime boxed events.jsonl must match Jco for ${t.name}`);
    }

    // 2b. Typed TypeScript blind submission
    const tsFile = join(SUB, `${t.id}_ts.mts`);
    const tsMod = await import(`${pathToFileURL(tsFile).href}?v=${Date.now()}`);
    assert.equal(tsMod.agent, 'runner');
    assert.ok(Array.isArray(tsMod.tasks) && tsMod.tasks.length === 1);
    const tsStore = memoryStore();
    const tsRunner = await openRunner({
      runtime, source, store: tsStore, agent: tsMod.agent, generateKey: req => 'tm-' + req.id,
      tasks: tsMod.tasks.map(task => ({ ...task, attempts: 1, timeout: 5000 })),
    });
    try {
      for (const step of t.scenarios) {
        const [ev, payload, ag] = step.send;
        assert.equal((await tsRunner.send(ev, payload, { agent: ag })).accepted, true);
        await tsRunner.idle(5000);
      }
      const tsEventsText = (await tsStore.readLog()).join('\n') + '\n';
      assert.equal(tsEventsText, irEventsText, `Typed TS events.jsonl must match .cavtask for ${t.name}`);
    } finally {
      await tsRunner.close();
    }
    const tsTask = tsMod.tasks[0];
    for (const bv of t.badValues) {
      await assert.rejects(() => tsTask.perform({ revision: 1, key: 'k', value: bv, grounds: [{ name: 'docs@1', note: DOC1 }], waiting: () => true }, async () => {}));
    }
    await assert.rejects(() => tsTask.perform({ revision: 1, key: 'k', value: t.id === 't1' ? 100 : 1, grounds: [{ name: 'docs@1', note: DOC1 }], waiting: () => false }, async () => {}));
    await assert.rejects(() => tsTask.lookup({ revision: 1, key: 'k', value: 100, grounds: [], waiting: () => true }, async () => {}), /no lookup/);

    if (opts.tsc) {
      const tsDir = join(scratch, `tsc-${t.id}`);
      await mkdir(tsDir, { recursive: true });
      await writeFile(join(tsDir, 'package.json'), '{"type":"module"}\n', 'utf8');
      const from = relative(tsDir, join(ROOT, 'kit/lib/types.mjs')).split(sep).join('/');
      const localDts = runCaveatCli('types', '--from', from.startsWith('.') ? from : './' + from, cavPath);
      await writeFile(join(tsDir, `${t.name}.d.ts`), localDts, 'utf8');
      const copied = join(tsDir, `${t.id}_ts.mts`);
      await copyFile(tsFile, copied);
      runTsc('--strict', '--noEmit', '--allowImportingTsExtensions', '--module', 'nodenext',
        '--target', 'es2022', '--lib', 'ES2022,ESNext.Disposable,DOM', '--pretty', 'false', copied);
    }

    // 2c. Typed Python blind submission
    const pyFile = join(SUB, `${t.id}_py.py`);
    execFileSync(opts.python, [
      '-c',
      'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)',
      pyFile,
      join(scratch, `${t.id}_py.pyc`),
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    const pyHarness = `
import importlib.util, json, sys
from dataclasses import dataclass
spec = importlib.util.spec_from_file_location("mod", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["mod"] = mod
spec.loader.exec_module(mod)
assert mod.agent == "runner"
reg = {}
class FakeRunner:
    def task(self, *, agent, answers, start, stop):
        def deco(fn):
            reg["meta"] = {"agent": agent, "answers": answers, "start": start, "stop": stop}
            reg["perform"] = fn
            class Handle:
                def lookup(self, lfn):
                    reg["lookup"] = lfn
                    return lfn
            return Handle()
        return deco
mod.register(FakeRunner())
@dataclass
class G:
    name: str
    note: object
class Req:
    def __init__(self, revision, value, grounds, is_waiting):
        self.revision = revision; self.key = f"k:{revision}"; self.value = value
        self.grounds = grounds; self._w = is_waiting
    def waiting(self): return self._w
cfg = json.loads(sys.argv[2])
assert reg["meta"] == cfg["meta"], (reg["meta"], cfg["meta"])
reports = []
for sc in cfg["good"]:
    reg["perform"](Req(sc["rev"], sc["val"], [G(g["name"], g["note"]) for g in sc["grounds"]], True), lambda ev, payload: reports.append({"event": ev, "payload": payload}))
for bv in cfg["bad"]:
    val = float("nan") if bv == "NaN" else bv
    try:
        reg["perform"](Req(1, val, [G("docs@1", cfg["doc1"])], True), lambda e, p: None)
        raise AssertionError(f"bad value {bv} accepted")
    except ValueError:
        pass
try:
    reg["perform"](Req(1, cfg["good"][0]["val"], [G("docs@1", cfg["doc1"])], False), lambda e, p: None)
    raise AssertionError("non-waiting accepted")
except RuntimeError:
    pass
try:
    reg["lookup"](Req(1, cfg["good"][0]["val"], [], True), lambda e, p: None)
    raise AssertionError("lookup did not fail")
except RuntimeError as exc:
    assert "no lookup" in str(exc)
print(json.dumps(reports))
`;
    const pyCfg = {
      meta: { agent: t.agent, answers: t.answers, start: t.start, stop: t.stop },
      doc1: DOC1,
      good: t.id === 't1'
        ? [{ rev: 1, val: 250, grounds: [] }, { rev: 2, val: 5000, grounds: [] }]
        : t.id === 't2'
          ? [{ rev: 1, val: 1, grounds: [] }, { rev: 2, val: 2, grounds: [] }]
          : [{ rev: 1, val: 1, grounds: [{ name: 'docs@1', note: DOC1 }] }, { rev: 2, val: 2, grounds: [{ name: 'docs@2', note: DOC2 }] }],
      bad: t.badValues.map(v => (Number.isNaN(v) ? 'NaN' : v)),
    };
    const pyReports = JSON.parse(execFileSync(opts.python, ['-c', pyHarness, pyFile, JSON.stringify(pyCfg)], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    }));
    const expected = t.scenarios.filter(s => !s.noTask);
    assert.equal(pyReports.length, expected.length);
    const pySession = runtime.open(source);
    let idx = 0;
    for (const step of t.scenarios) {
      const [ev, payload, ag] = step.send;
      assert.equal(pySession.dispatch(ev, payload, { agent: ag }).outcome, 'accepted');
      if (!step.noTask) {
        const rep = pyReports[idx];
        assert.equal(pySession.dispatch(t.start, { revision: idx + 1, key: `tm-${t.answers}@${idx + 1}` }, { agent: 'runner' }).outcome, 'accepted');
        const fullPayload = { revision: idx + 1, ...rep.payload };
        assert.equal(pySession.dispatch(rep.event, fullPayload, { agent: t.agent }).outcome, 'accepted');
        assert.equal(rep.event, expected[idx].expectEvent);
        assert.deepEqual(fullPayload, expected[idx].expectPayload);
        idx++;
      }
    }
    pySession.close();

    if (opts.mypy) {
      const pyDir = join(scratch, `mypy-${t.id}`);
      await mkdir(pyDir, { recursive: true });
      await copyFile(join(PROG, `${t.name}_types.py`), join(pyDir, `${t.name}_types.py`));
      const copiedPy = join(pyDir, `${t.id}_py.py`);
      await copyFile(pyFile, copiedPy);
      const mypyRes = spawnSync(opts.mypy, ['-m', 'mypy', '--strict', '--python-version', '3.10',
        '--no-error-summary', '--no-pretty', `${t.id}_py.py`], {
        cwd: pyDir, encoding: 'utf8', windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      if (mypyRes.error) throw mypyRes.error;
      assert.equal(mypyRes.status, 0, `mypy --strict failed on ${t.id}_py.py:\n${mypyRes.stdout}\n${mypyRes.stderr}`);

      // Also execute verbatim blind Python task inside real caveat_lang.open_runner!
      const pySpec = JSON.stringify({ agent: t.agent, answers: t.answers, start: t.start, stop: t.stop, scenarios: t.scenarios });
      const realPy = spawnSync(opts.mypy, [join(HERE, 'run_python.py'), 'python-task', cavPath, pyFile, pySpec], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      if (realPy.error) throw realPy.error;
      assert.equal(realPy.status, 0, `real caveat_lang Python runner failed on ${t.id}_py.py:\n${realPy.stdout}\n${realPy.stderr}`);
      const pyBytes = Buffer.from(JSON.parse(realPy.stdout).eventsHex, 'hex').toString('utf8');
      assert.equal(pyBytes, irEventsText, `Typed Python caveat_lang.open_runner events.jsonl must match .cavtask for ${t.name}`);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}

// 3. Verify Measure 2 recorded line/byte sizes match verbatim submission files.
for (const run of measure2.runs) {
  const content = (await readFile(join(HERE, run.submission), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(content.trim().split('\n').length, run.lines, `line count mismatch for ${run.submission}`);
  assert.equal(Buffer.byteLength(content, 'utf8'), run.bytes, `byte length mismatch for ${run.submission}`);
  assert.equal(run.workspaceToolCalls, 0);
  assert.equal(run.firstTimePass, true);
}

// 4. Re-generate Measure 1 authentic execution records and verify byte-for-byte match.
const refundCav = await readUtf8(join(ROOT, 'examples/tasks/refund-agent/refund.cav'));
const snapshotCav = await readUtf8(join(ROOT, 'experiments/task-language/snapshot_claim.cav'));
const claimCav = await readUtf8(join(ROOT, 'examples/tasks/claim-checker/claim_checker.cav'));

function buildRecord(programName, source, events, revisionToReview, bindingAgent) {
  const session = runtime.open(source);
  const sent = [];
  let snapshot = session.snapshot();
  for (const item of events) {
    const { event, payload = {}, agent } = item;
    const res = agent ? session.dispatch(event, payload, { agent }) : session.dispatch(event, payload);
    assert.equal(res.outcome, 'accepted', `${programName}: refused ${event}: ${res.message}`);
    snapshot = res.snapshot;
    sent.push({ event, payload, ...(agent ? { agent } : {}), outcome: { outcome: 'accepted' }, sequence: snapshot.sequence, effects: snapshot.effects });
  }
  session.close();
  const eventsJsonl = events.map(e => JSON.stringify({ event: e.event, payload: e.payload ?? {}, ...(e.agent ? { agent: e.agent } : {}) })).join('\n') + '\n';
  const explainText = formatExplanation(explain(snapshot, sent), programName);
  const reviewText = formatReview(review(() => runtime.open(source), events, revisionToReview), programName);
  const taskBinding = {
    schema: 'caveat-experimental-task-binding/1',
    status: 'built',
    agent: bindingAgent,
    abilities: [],
    programSha256: sha(source),
  };
  return { programName, revisionToReview, eventsJsonl, explainText, reviewText, taskBinding };
}

const refundBase = [
  { event: 'request_refund', payload: { order: 'ORD-1001', amount: 500 }, agent: 'support' },
  { event: 'approve', payload: { order: 'ORD-1001' }, agent: 'manager' },
  { event: 'refund_started', payload: { revision: 1, key: 'refund:1:k1' }, agent: 'runner' },
  { event: 'refunded', payload: { revision: 1, amount: 500, receipt: 'synthetic-500' }, agent: 'payments' },
  { event: 'request_refund', payload: { order: 'ORD-1002', amount: 450 }, agent: 'support' },
  { event: 'approve', payload: { order: 'ORD-1002' }, agent: 'manager' },
  { event: 'refund_started', payload: { revision: 2, key: 'refund:2:k2' }, agent: 'runner' },
];
const snapshotBase = [
  { event: 'request_check', payload: { version: 1, doc: 'sha256:aaa111', classification: 1 }, agent: 'host' },
  { event: 'check_started', payload: { revision: 1, key: 'check:1:k1' }, agent: 'runner' },
  { event: 'claim_judged', payload: { revision: 1, confidence: 90, snapshot: 'sha256:aaa111' }, agent: 'judge' },
  { event: 'document_changed', payload: {}, agent: 'host' },
  { event: 'request_check', payload: { version: 2, doc: 'sha256:bbb222', classification: 2 }, agent: 'host' },
  { event: 'check_started', payload: { revision: 2, key: 'check:2:k2' }, agent: 'runner' },
];
const claimBase = [
  { event: 'request_check', payload: { version: 1, doc: 'doc-v1' }, agent: 'host' },
  { event: 'check_started', payload: { revision: 1, key: 'check:1:k1' }, agent: 'runner' },
  { event: 'claim_judged', payload: { revision: 1, confidence: 90 }, agent: 'judge' },
  { event: 'document_changed', payload: {}, agent: 'host' },
  { event: 'request_check', payload: { version: 2, doc: 'doc-v2' }, agent: 'host' },
  { event: 'check_started', payload: { revision: 2, key: 'check:2:k2' }, agent: 'runner' },
];

const generatedRecords = {
  R1_clean: buildRecord('refund.cav', refundCav, [...refundBase, { event: 'refunded', payload: { revision: 2, amount: 450, receipt: 'synthetic-450' }, agent: 'payments' }], 'refund@2', 'payments'),
  R2_wrong: buildRecord('refund.cav', refundCav, [...refundBase, { event: 'refunded', payload: { revision: 2, amount: 450, receipt: 'synthetic-500' }, agent: 'payments' }], 'refund@2', 'payments'),
  S1_clean: buildRecord('snapshot_claim.cav', snapshotCav, [...snapshotBase, { event: 'claim_judged', payload: { revision: 2, confidence: 10, snapshot: 'sha256:bbb222' }, agent: 'judge' }], 'check@2', 'judge'),
  S2_wrong: buildRecord('snapshot_claim.cav', snapshotCav, [...snapshotBase, { event: 'claim_judged', payload: { revision: 2, confidence: 90, snapshot: 'sha256:bbb222' }, agent: 'judge' }], 'check@2', 'judge'),
  C1_clean: buildRecord('claim_checker.cav', claimCav, [...claimBase, { event: 'claim_judged', payload: { revision: 2, confidence: 10 }, agent: 'judge' }], 'check@2', 'judge'),
  C2_wrong: buildRecord('claim_checker.cav', claimCav, [...claimBase, { event: 'claim_judged', payload: { revision: 2, confidence: 90 }, agent: 'judge' }], 'check@2', 'judge'),
};

const recordsPath = join(HERE, 'measure1-records.json');
if (opts.writeRecords) {
  await writeFile(recordsPath, JSON.stringify(generatedRecords, null, 2) + '\n', 'utf8');
} else {
  const savedRecords = JSON.parse(await readFile(recordsPath, 'utf8'));
  assert.deepEqual(savedRecords, generatedRecords, 'measure1-records.json drifted from live Caveat runtime');
}

// 5. Verify Measure 1 dataset invariants.
const measure1 = JSON.parse(await readFile(join(HERE, 'measure1-results.json'), 'utf8'));
assert.equal(measure1.cases.length, 6);
assert.equal(measure1.reviews.length, 12);
for (const arm of ['cavtask', 'plain']) {
  const rows = measure1.reviews.filter(r => r.arm === arm);
  assert.equal(rows.length, 6);
  assert.equal(rows.filter(r => r.caughtWrong === true).length, 2, `${arm} caught count`);
  assert.equal(rows.filter(r => r.falsePositive === true).length, 0, `${arm} false positives`);
  for (const r of rows) assert.equal(r.workspaceToolCalls, 0);
}

console.log(JSON.stringify({
  ok: true,
  measure2Verified: 9,
  measure1RecordsVerified: 6,
  measure1ReviewsVerified: 12,
  checks: {
    strictCavCheck: true,
    declarationsSynced: true,
    cavtaskCheckAndIR: true,
    tscStrict: opts.tsc,
    mypyStrictAndPythonRunner: Boolean(opts.mypy),
    boxedWasmJcoWasmtimeParity: Boolean(opts.buildWasm),
  },
}, null, 2));
