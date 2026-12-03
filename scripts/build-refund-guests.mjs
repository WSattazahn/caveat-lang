// Build two independently compiled guests. Tools are supplied by the caller.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [outputArg, witBindgen, wasmTools, clang] = process.argv.slice(2);
assert(outputArg && witBindgen && wasmTools && clang,
  'usage: node scripts/build-refund-guests.mjs <output-dir> <wit-bindgen> <wasm-tools> <wasi-sdk-clang>');

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = join(root, 'scripts', 'fixtures', 'real-box-parity');
const wit = join(root, 'spec', 'wit', 'caveat-task-0.1.0.wit');
const out = resolve(outputArg);
const bindings = join(out, 'c-bindings');
const rustTarget = join(out, 'rust-target');
await mkdir(bindings, { recursive: true });

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, command + ' failed');
  return result.stdout;
}

run('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
  '--manifest-path', join(fixture, 'rust', 'Cargo.toml'), '--target-dir', rustTarget]);
run(witBindgen, ['c', '--world', 'task', '--out-dir', bindings, wit]);
const cCore = join(out, 'refund-c.core.wasm');
run(clang, ['--target=wasm32-wasip1', '-O2', '-Wall', '-Wextra', '-Werror',
  '-nostartfiles', '-Wl,--no-entry', '-Wl,--export-memory', '-I' + bindings,
  join(fixture, 'refund.c'), join(bindings, 'task.c'), join(bindings, 'task_component_type.o'),
  '-o', cCore]);

for (const [name, core] of [
  ['rust', join(rustTarget, 'wasm32-unknown-unknown', 'release', 'caveat_refund_fixture.wasm')],
  ['c', cCore],
]) {
  const component = join(out, 'refund-' + name + '.wasm');
  run(wasmTools, ['component', 'new', core, '-o', component]);
  const imports = run(wasmTools, ['component', 'wit', component], true)
    .split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('import '));
  assert.deepEqual(imports, ['import caveat:task/host@0.1.0;'], name + ' must not import WASI or other interfaces');
  console.log(name + ': compiled with only the Caveat task host import');
}
