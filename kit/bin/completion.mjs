// Local completion check for one Caveat program, a sibling suite and a delivered file.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultRuntimeDirectory, loadRuntimeFromDirectory } from '../lib/node.mjs';
import { runRipple, validateRipple } from '../lib/ripple.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const schema = 'caveat-completion/0.1';
const usage = `caveat-lang completion demo [--json]
caveat-lang completion propose PROGRAM.cav ARTIFACT SCENARIO_ID ...
caveat-lang completion <check|watch> RECEIPT.json [--approved SCOPE] [--ledger PLAN.json --fact ID] [--json]
Use caveat-lang guide completion for scope, approval and exit status details.`;

const policy = `scene "Recheck a local test receipt before claiming completion.";

evidence receipt from "the supplied test and delivery receipt";
evidence verification from "the current strict checks and input hashes";
evidence delivery from "reading back the delivered bytes";
evidence approval from "the scope supplied by the caller";
readings grants from approval limit 1;
identifiers limit 2;
decisions checked limit 1;
decisions ready limit 1;

event record;
event grant scope id;
event inspect tests_ok min 0 max 1, artifact_ok min 0 max 1;
event decide scope id;

on record reveal receipt;
on record commit checked because enough using qualified(1, receipt);
on grant sample grants = scope;
on inspect reveal verification;
on inspect reveal delivery;
on inspect when tests_ok == 0 withdraw receipt because verification;
on inspect when tests_ok == 1 and artifact_ok == 0 withdraw receipt because delivery;
on inspect when tests_ok == 0 reopen checked because verification;
on inspect when tests_ok == 1 and artifact_ok == 0 reopen checked because delivery;
on decide when observed(verification) and observed(delivery) and committed(checked) and not reopened(checked)
  commit ready because enough using qualified(1, receipt) + qualified(1, verification) + qualified(1, delivery)
    permitted by latest(grants) for scope;

bind result.status = "held";
bind result.status = "reopened" when reopened(checked);
bind result.status = "ready" when committed(ready);`;

function validateInputs({ program, artifact, required }) {
  if (typeof program !== 'string' || !path.isAbsolute(program) || !program.endsWith('.cav')
      || typeof artifact !== 'string' || !path.isAbsolute(artifact)
      || !Array.isArray(required) || !required.length || new Set(required).size !== required.length
      || required.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('Expected one .cav, a delivered file and distinct, nonempty scenario IDs.');
  }
}

// Bind supplied paths and bytes. The scope does not identify an inode or symlink target.
function scopeOf({ program, artifact, required, sourceSha256, suiteSha256, artifactSha256, runtimeSha256 }) {
  return hash(JSON.stringify({ schema, program, artifact, required, sourceSha256, suiteSha256, artifactSha256, runtimeSha256 }));
}

function parseReceipt(file) {
  const receipt = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  validateInputs(receipt);
  if (receipt.schema !== schema || Object.keys(receipt).length !== 9
      || ![receipt.sourceSha256, receipt.suiteSha256, receipt.artifactSha256, receipt.runtimeSha256].every(isDigest)
      || receipt.scope !== scopeOf(receipt)) throw new Error('Incomplete or altered receipt. Run propose again.');
  return receipt;
}

async function observe({ program, artifact, required }, runtime, verify) {
  const suite = program.slice(0, -4) + '.scenarios.json';
  const observed = { runtimeSha256: runtime.identity.reactiveWasmSha256 };
  const problems = [];
  let passed = 0;
  let strict = false;
  try {
    const suiteBytes = readFileSync(suite);
    observed.suiteSha256 = hash(suiteBytes);
    observed.sourceSha256 = hash(readFileSync(program));
    const doc = JSON.parse(suiteBytes.toString('utf8'));
    const { status, report } = await verify(program, runtime);
    const target = report.programs?.find(p => path.resolve(p.program) === program);
    const file = report.scenarios?.files?.find(f => path.resolve(f.file) === suite);
    passed = file?.passed ?? 0;
    strict = status === 0 && report.schema === 'caveat-verify/0.1' && report.ok === true
      && report.strict === true && report.uncovered?.length === 0 && file?.failed === 0
      && target?.loads === true && target.bundle === false && target.scenarios > 0
      && report.runtime?.reactiveWasmSha256 === observed.runtimeSha256;
    if (!strict) problems.push('Strict verification failed. Run caveat verify --strict --json on the program.');
    // Aggregate coverage can be green while one required scenario ran on a different copy.
    for (const id of required) {
      const scenario = doc.scenarios.find(s => s.id === id);
      const source = scenario?.source ?? doc.source;
      if (!scenario || !file?.scenarios.some(s => s.id === id && s.pass === true)) {
        problems.push(`Required scenario ${id} is missing or failed.`);
      } else if (realpathSync.native(path.resolve(path.dirname(suite), source)) !== realpathSync.native(program)
          || file.sources[source] !== observed.sourceSha256) {
        problems.push(`${id} tested ${source}. Point it at ${path.basename(program)} and rerun.`);
      }
    }
    if (hash(readFileSync(suite)) !== observed.suiteSha256 || hash(readFileSync(program)) !== observed.sourceSha256) {
      problems.push('Program or suite changed during verification. Rerun on a stable copy.');
    }
  } catch (error) {
    problems.push(`Cannot verify inputs: ${error.message}`);
  }
  let artifactError;
  try {
    observed.artifactSha256 = hash(readFileSync(artifact));
  } catch (error) {
    artifactError = `Cannot read delivered file: ${error.message}`;
  }
  return { observed, strict, passed, problems, artifactError };
}

async function propose(runtime, program, artifact, required, verify) {
  const inputs = { program: path.resolve(program), artifact: path.resolve(artifact), required };
  validateInputs(inputs);
  const { observed, problems, artifactError } = await observe(inputs, runtime, verify);
  if (artifactError) problems.push(artifactError);
  if (problems.length) throw new Error(problems.join(' '));
  const receipt = { schema, ...inputs, ...observed };
  return { ...receipt, scope: scopeOf(receipt) };
}

async function check(runtime, receipt, approved, verify) {
  if (approved !== undefined && !isDigest(approved)) throw new Error('Approval must be a 64-character lowercase SHA-256 scope.');
  const { observed, strict, passed, problems, artifactError } = await observe(receipt, runtime, verify);
  for (const key of ['sourceSha256', 'suiteSha256', 'runtimeSha256']) {
    if (receipt[key] !== observed[key]) problems.push(`${key} changed. Restore the input or request review of a fresh receipt.`);
  }
  const testsOk = problems.length === 0;
  const artifactOk = observed.artifactSha256 === receipt.artifactSha256;
  if (!artifactOk) problems.push(artifactError ?? 'Delivered file differs from the receipt. Check the destination and build.');
  const session = runtime.open(policy);
  try {
    const send = (event, payload) => {
      const result = session.dispatch(event, payload);
      if (result.outcome === 'accepted') return;
      if (event === 'decide' && result.origin === 'policy' && result.code === 'not_permitted') {
        problems.push('Supply approval for this exact scope before claiming completion.');
      } else throw new Error(result.message);
    };
    send('record');
    if (approved) send('grant', { scope: approved });
    send('inspect', { tests_ok: Number(testsOk), artifact_ok: Number(artifactOk) });
    send('decide', { scope: receipt.scope });
    const { bindings, decision_journal, commitment_grounds, withdrawals, commitment_permissions } = session.snapshot();
    if (bindings.result.status === 'ready' && (problems.length || approved !== receipt.scope
        || !commitment_permissions?.['ready@1'])) throw new Error('Inconsistent completion evidence.');
    return {
      status: bindings.result.status, receipt, approved: approved ?? null, observed, strict, passed, problems,
      decision_journal, commitment_grounds, withdrawals, commitment_permissions,
    };
  } finally {
    session.close();
  }
}

async function demo(runtime, verify) {
  const dir = mkdtempSync(path.join(tmpdir(), 'caveat-completion-'));
  try {
    const program = path.join(dir, 'umbrella.cav');
    const suite = path.join(dir, 'umbrella.scenarios.json');
    const artifact = path.join(dir, 'delivered.txt');
    copyFileSync(path.join(kit, 'templates/umbrella.cav'), program);
    copyFileSync(path.join(kit, 'templates/umbrella.scenarios.json'), suite);
    writeFileSync(artifact, 'Reviewed delivery\n');
    const receipt = await propose(runtime, program, artifact, ['U01', 'U02'], verify);
    // Only the demo simulates an independent approver.
    const before = await check(runtime, receipt, receipt.scope, verify);
    copyFileSync(program, path.join(dir, 'old.cav'));
    writeFileSync(program, readFileSync(program, 'utf8').replace('>= 50', '>= 99'));
    const doc = JSON.parse(readFileSync(suite, 'utf8'));
    writeFileSync(suite, JSON.stringify({ ...doc, source: 'old.cav' }));
    const uncovered = await check(runtime, receipt, receipt.scope, verify);
    doc.scenarios.find(s => s.id === 'U01').source = 'old.cav';
    writeFileSync(suite, JSON.stringify(doc));
    const after = await check(runtime, receipt, receipt.scope, verify);
    if (before.status !== 'ready' || uncovered.strict || uncovered.status !== 'reopened'
        || !after.strict || after.status !== 'reopened'
        || !after.problems.some(p => p.includes('U01 tested old.cav'))) throw new Error('Unexpected demo result.');
    return { before, uncovered, after };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function describe({ status, strict, passed, problems }) {
  return [`${status} (verify --strict ${strict ? 'passed' : 'failed'}, ${passed} scenarios passed)`, ...problems].join('\n');
}

function planFor(options) {
  if (!options.ledger && !options.fact) return null;
  if (!options.ledger || !options.fact) throw new Error('Supply --ledger FILE and --fact ID together.');
  const data = JSON.parse(readFileSync(options.ledger, 'utf8').replace(/^\uFEFF/, ''));
  const input = { ledger: Array.isArray(data) ? data : data?.ledger, fact: options.fact };
  validateRipple('caveat_what_if', input);
  return input;
}

function print(result, json, watching) {
  if (json) {
    console.log(JSON.stringify(result, null, watching ? 0 : 2));
  } else {
    console.log(describe(result));
    if (result.reconsideration) {
      console.log('Newly reopened: ' + (result.reconsideration.affected.join(', ') || 'none'));
      console.log('Still standing: ' + (result.reconsideration.standing.join(', ') || 'none'));
    }
  }
}

async function monitor(runtime, options, verify) {
  const { filename, approved, watching, json } = options;
  const receipt = parseReceipt(filename);
  const plan = planFor(options);
  const wasm = path.join(defaultRuntimeDirectory(), 'caveat_runtime_bg.wasm');
  let last;
  for (;;) {
    // Keep the original receipt and plan pinned. Never follow replacement
    // receipt paths or infer that a different receipt is approved.
    if (parseReceipt(filename).scope !== receipt.scope) throw new Error('Receipt changed. Start a new check.');
    if (hash(readFileSync(wasm)) !== runtime.identity.reactiveWasmSha256) {
      throw new Error('Runtime changed. Restart with the installed runtime.');
    }
    const result = await check(runtime, receipt, approved, verify);
    if (parseReceipt(filename).scope !== receipt.scope) throw new Error('Receipt changed during verification.');
    const signature = JSON.stringify([result.status, result.observed, result.problems, result.passed]);
    if (signature !== last) {
      if (plan && result.status === 'reopened') {
        result.reconsideration = runRipple(runtime, 'caveat_reconsider', {
          ...plan, reason: 'Completion check reopened: ' + result.problems.join(' ').slice(0, 960),
        });
      }
      print(result, json, watching);
      last = signature;
    }
    if (!watching) return result.status === 'ready' ? 0 : 1;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function parseCheck(command, args, json) {
  const [filename, ...flags] = args;
  const options = { filename, watching: command === 'watch', json };
  if (!filename || filename.startsWith('--')) throw new Error(usage);
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    const value = flags[i + 1];
    if (!['--approved', '--ledger', '--fact'].includes(flag) || !value || value.startsWith('--')
      || Object.hasOwn(options, flag.slice(2))) throw new Error(usage);
    options[flag.slice(2)] = value;
  }
  return options;
}

export async function completion(argv, verify) {
  const json = argv.includes('--json');
  const [command, ...args] = argv.filter(value => value !== '--json');
  try {
    if (['help', '--help', '-h'].includes(command)) { console.log(usage); return 0; }
    const runtime = await loadRuntimeFromDirectory();
    if (command === 'demo' && !args.length) {
      const result = await demo(runtime, verify);
      console.log(json ? JSON.stringify(result, null, 2) : [
        `Reviewed files - ${describe(result.before)}`,
        `Both cases on old.cav - ${describe(result.uncovered)}`,
        `Only U01 on old.cav - ${describe(result.after)}`,
      ].join('\n\n'));
    } else if (command === 'propose' && args.length >= 3) {
      console.log(JSON.stringify(await propose(runtime, args[0], args[1], args.slice(2), verify), null, 2));
    } else if (command === 'check' || command === 'watch') {
      return await monitor(runtime, parseCheck(command, args, json), verify);
    } else throw new Error(usage);
    return 0;
  } catch (error) {
    if (json) console.log(JSON.stringify({ status: 'error', message: error.message }));
    else console.error(error.message);
    return 2;
  }
}
