import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { snapshotBundle } from './snapshots.mjs';
import { checkTask, encodeTask } from './check.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

async function main() {
  const [mode, taskFile, programFile, output, wasmTools, targetDir, snapshotFile, ...extra] = process.argv.slice(2);
  assert(extra.length === 0 && taskFile?.endsWith('.cavtask') && programFile?.endsWith('.cav') &&
    ((mode === 'check' && !output) || (mode === 'build' && output && wasmTools)),
  'usage: node experiments/task-language/task.mjs check TASK.cavtask PROGRAM.cav\n'
  + '       node experiments/task-language/task.mjs build TASK.cavtask PROGRAM.cav OUT_DIR WASM_TOOLS [CARGO_TARGET_DIR] [SNAPSHOT_JSON]');
  const taskSource = await readFile(taskFile, 'utf8');
  const source = await readFile(programFile, 'utf8');
  const runtime = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
  const task = checkTask(taskSource, basename(programFile), runtime.interface(source));
  const report = {
    status: 'checked', taskSha256: sha(taskSource), programSha256: sha(source), agent: task.agent, abilities: [],
  };
  if (mode === 'check') return report;
  const usesSnapshots = [task.perform, task.lookup].flat().some(op => op[0] === 'snapshot-score');
  if (usesSnapshots !== Boolean(snapshotFile)) throw new Error('supply a snapshot bundle exactly when the task scores snapshots');
  const snapshots = snapshotFile ? snapshotBundle(await readFile(snapshotFile)) : [];
  const out = resolve(output);
  // Fail closed instead of reusing a stale artifact after a failed build.
  await mkdir(out);
  const ir = join(out, 'task.ir');
  await writeFile(ir, encodeTask(task), 'utf8');
  const snapshotIr = join(out, 'snapshots.ir');
  await writeFile(snapshotIr, snapshots.map(({ version, id, text }) => [version, id, text].join('\t')).join('\n'), 'utf8');
  const target = targetDir ? resolve(targetDir) : join(out, 'target');
  const manifest = fileURLToPath(new URL('./interpreter/Cargo.toml', import.meta.url));
  function run(command, argv, capture = false) {
    const result = spawnSync(command, argv, {
      encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      env: { ...process.env, CAVEAT_TASK_IR: ir, CAVEAT_SNAPSHOT_IR: snapshotIr }, windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(command + ' failed');
    return result.stdout;
  }
  run('cargo', ['build', '--manifest-path', manifest, '--locked', '--release',
    '--target', 'wasm32-unknown-unknown', '--target-dir', target]);
  const component = join(out, 'task.wasm');
  run(wasmTools, ['component', 'new',
    join(target, 'wasm32-unknown-unknown', 'release', 'caveat_task_experiment.wasm'),
    '-o', component]);
  const imports = run(wasmTools, ['component', 'wit', component], true)
    .split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('import '));
  assert.deepEqual(imports, ['import caveat:task/host@0.1.0;']);
  return { ...report, status: 'built', snapshots: snapshots.map(({ version, id }) => ({ version, id })), componentSha256: sha(await readFile(component)) };
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
