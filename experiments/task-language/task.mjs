import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { readUtf8 } from './checked-task.mjs';
import { checkTask, encodeTask } from './check.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

async function main() {
  const [mode, taskFile, programFile, output, wasmTools, targetDir, ...extra] = process.argv.slice(2);
  assert(extra.length === 0 && taskFile?.endsWith('.cavtask') && programFile?.endsWith('.cav') &&
    ((mode === 'check' && !output) || (mode === 'build' && output && wasmTools)),
  'usage: node experiments/task-language/task.mjs check TASK.cavtask PROGRAM.cav\n'
  + '       node experiments/task-language/task.mjs build TASK.cavtask PROGRAM.cav OUT_DIR WASM_TOOLS [CARGO_TARGET_DIR]');
  const taskSource = await readUtf8(taskFile);
  const source = await readUtf8(programFile);
  const runtime = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
  const task = checkTask(taskSource, basename(programFile), runtime.interface(source));
  const report = {
    status: 'checked', taskSha256: sha(taskSource), programSha256: sha(source), agent: task.agent, abilities: [],
  };
  if (mode === 'check') return report;
  const out = resolve(output);
  // Fail closed instead of reusing a stale artifact after a failed build.
  await mkdir(out);
  const ir = join(out, 'task.ir');
  await writeFile(ir, encodeTask(task), 'utf8');
  const target = targetDir ? resolve(targetDir) : join(out, 'target');
  const manifest = fileURLToPath(new URL('./interpreter/Cargo.toml', import.meta.url));
  function run(command, argv, capture = false) {
    const result = spawnSync(command, argv, {
      encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      env: { ...process.env, CAVEAT_TASK_IR: ir }, windowsHide: true,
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
  const componentSha256 = sha(await readFile(component));
  const binding = { schema: 'caveat-experimental-task-binding/1', ...report, status: 'built', componentSha256 };
  await writeFile(join(out, 'task-binding.json'), JSON.stringify(binding, null, 2) + '\n', { flag: 'wx' });
  return binding;
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
