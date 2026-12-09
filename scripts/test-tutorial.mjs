// Runs both agent tutorials and the opaque-action gate against this checkout's kit. For the undo-list
// tutorial, checks every shown command, quoted output and exercise solution;
// for stale test evidence, runs the policy scenarios and real fixture tests.
// Usage: node scripts/test-tutorial.mjs [KIT_DIRECTORY]
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const tutorial = join(root, 'docs/tutorials/agent-undo-list');
const kit = resolve(process.argv[2] ?? join(root, 'kit'));
const cli = join(kit, 'bin/caveat.mjs');

const work = mkdtempSync(join(tmpdir(), 'caveat-tutorial-'));
const failures = [];
try {
  mkdirSync(join(work, 'node_modules'));
  symlinkSync(kit, join(work, 'node_modules/caveat-lang'), 'dir');
  cpSync(tutorial, work, { recursive: true });

  const run = (command, args) => {
    try {
      return execFileSync(command, args, { cwd: work, encoding: 'utf8' });
    } catch (error) {
      failures.push(`${command} ${args.join(' ')} exited ${error.status}: ${error.stdout}${error.stderr}`);
      return '';
    }
  };

  const text = readFileSync(join(tutorial, 'README.md'), 'utf8');
  const blocks = kind => [...text.matchAll(new RegExp('```' + kind + '\\n([\\s\\S]*?)```', 'g'))].map(m => m[1]);

  // Every Caveat or agent command the tutorial shows, in order.
  let output = '';
  for (const line of blocks('sh').flatMap(block => block.split('\n')).map(l => l.trim())) {
    const caveat = line.match(/^npx --no-install caveat-lang (.+)$/);
    if (caveat) output += run(process.execPath, [cli, ...caveat[1].split(/\s+/)]);
    else if (line.startsWith('node ')) output += run(process.execPath, line.slice(5).split(/\s+/));
  }

  // Every output line the tutorial quotes appears in what the commands printed.
  for (const line of blocks('text').flatMap(block => block.split('\n'))) {
    const quoted = line.trimEnd();
    if (quoted.trim() === '' || quoted.trim() === '...') continue;
    if (!output.includes(quoted.trim())) failures.push(`quoted output not printed: ${quoted.trim()}`);
  }
  if (!output.includes('support.cav: no warnings.')) failures.push('check did not print "support.cav: no warnings."');

  // Exercise solutions.
  run(process.execPath, [cli, 'check', '--strict', 'solutions/order-correction.cav']);
  const order = run(process.execPath, [cli, 'explain', 'solutions/order-correction.cav', 'solutions/events-order.jsonl']);
  for (const expected of ['refund@1 = null  reopened', 'carrier_claim@1 = null  in force', 'apology_credit@1 = null  in force']) {
    if (!order.includes(expected)) failures.push(`exercise 2: expected "${expected}"`);
  }
  run(process.execPath, ['solutions/save-restore.mjs']);
  if (!run(process.execPath, ['solutions/save-restore.mjs']).includes('Already refunded.')) {
    failures.push('exercise 3: the restored session did not refuse a second refund');
  }
  // Run the second tutorial in its own directory, with the same built kit.
  const stale = join(work, 'stale-test-evidence');
  mkdirSync(stale);
  const staleSource = join(root, 'docs/tutorials/stale-test-evidence');
  for (const name of ['README.md', 'readiness.cav', 'readiness.scenarios.json', 'run.mjs', 'fixture']) {
    cpSync(join(staleSource, name), join(stale, name), { recursive: true });
  }
  for (const args of [
    [cli, 'validate', 'readiness.cav'],
    [cli, 'check', '--strict', 'readiness.cav'],
    [cli, 'test', 'readiness.scenarios.json'],
    ['run.mjs', '--json'],
  ]) {
    try {
      execFileSync(process.execPath, args, { cwd: stale, encoding: 'utf8' });
    } catch (error) {
      failures.push(`stale test evidence: ${args.join(' ')} exited ${error.status}: ${error.stdout}${error.stderr}`);
    }
  }
  // Exercise the independent action boundary on the same kit, without any
  // real agent, external service, or effect. The demo asserts every outcome.
  const opaque = join(work, 'opaque-action-gate');
  mkdirSync(opaque);
  const opaqueSource = join(root, 'experiments/opaque-action-gate');
  for (const name of ['gate.cav', 'gate.scenarios.json', 'run.mjs']) {
    cpSync(join(opaqueSource, name), join(opaque, name));
  }
  for (const args of [
    [cli, 'validate', 'gate.cav'],
    [cli, 'check', '--strict', 'gate.cav'],
    [cli, 'test', 'gate.scenarios.json'],
    ['run.mjs', '--json'],
  ]) {
    try {
      execFileSync(process.execPath, args, { cwd: opaque, encoding: 'utf8' });
    } catch (error) {
      failures.push(`opaque action gate: ${args.join(' ')} exited ${error.status}: ${error.stdout}${error.stderr}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('Both agent tutorials run as written.');
console.log('The opaque action gate experiment passed.');
