// Run with node test/bench-hooks.mjs from the plugin. No model calls or existing records.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { placeOf, recordDir } from '../scripts/hook.mjs';
import { hook, lineKey } from '../scripts/ripple.mjs';

const launcher = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ripple-bench-')));
const env = { ...process.env, CLAUDE_CONFIG_DIR: root, CLAUDE_PROJECT_DIR: root, CAVEAT_RIPPLE_DATA: root };
const path = join(root, 'limits.txt');
const content = 'The Example API allows 600 requests per minute per key.';
const input = {
  session_id: 'bench', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Read',
  tool_input: { file_path: path }, tool_response: { type: 'text', file: { filePath: path, content } },
};
const dir = recordDir(placeOf(input, env), env);
const history = join(dir, 'sessions', 'bench.jsonl');
const launch = () => {
  const child = spawnSync(process.execPath, [launcher], { cwd: root, input: JSON.stringify(input), encoding: 'utf8', env });
  assert.equal(child.status, 0, child.error?.message);
  assert.equal(child.stderr, '');
};

async function median(run, n, initial, origin) {
  const times = [];
  for (let i = 0; i <= n; i++) {
    writeFileSync(history, initial);
    const start = performance.now();
    await run();
    if (i) times.push(performance.now() - start); // Discard one warm-up per fixture.
    const appended = readFileSync(history).subarray(initial.length).toString().trim();
    const node = JSON.parse(appended);
    assert.equal(node.kind, 'read');
    assert.deepEqual(node.marks['n:600'], [origin]);
  }
  return times.sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(2);
}

try {
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  writeFileSync(path, content);
  console.log(process.platform, process.version, 'PostToolUse Read median ms, 64 marks per prior read');
  console.log('prior reads | indexed lines | hook (21) | new process (11)');
  for (const [reads, lines] of [[0, 0], [100, 0], [800, 0], [800, 16000]]) {
    const initial = Buffer.from(Array.from({ length: reads }, (_, i) => {
      const marks = Object.fromEntries(Array.from({ length: 64 }, (_, j) => [`n:${1000 + 64 * i + j}`, ['#']]));
      return JSON.stringify({ kind: 'read', desc: 'prior read', id: `file:${path}`, marks, i }) + '\n';
    }).join(''));
    writeFileSync(join(dir, 'lines.jsonl'), Array.from({ length: lines }, (_, i) =>
      JSON.stringify([lineKey(i ? `const previous = ${i};` : content), `d_${i + 1}`, path]) + '\n').join(''));
    const origin = lines ? 'd_1' : '#';
    console.log([reads, lines, await median(() => hook({ dir }, input), 21, initial, origin), await median(launch, 11, initial, origin)].join(' | '));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
