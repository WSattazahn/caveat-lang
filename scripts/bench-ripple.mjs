// Measure what a host sees, including parsing, isolated session replay and
// piping a reply back. Sample one request at a time, with no fixed CI budget.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';

const cli = fileURLToPath(new URL('../kit/bin/caveat.mjs', import.meta.url));
const samples = 40;
const request = size => {
  const ledger = [{ kind: 'fact', id: 'a', text: 'Tests passed' }, { kind: 'fact', id: 'b', text: 'Manual reviewed' }];
  for (let i = 2; i < size; i++) {
    const parent = i < 4 ? (i === 2 ? 'a' : 'b') : 'd' + (i - 2);
    ledger.push({ kind: 'decision', id: 'd' + i, text: 'Step ' + i, because: [parent] });
  }
  return { operation: 'caveat_what_if', arguments: { ledger, fact: 'a' } };
};
const elapsed = start => Math.round(100 * (performance.now() - start)) / 100;
const started = performance.now();
const worker = spawn(process.execPath, [cli, 'ripple', 'stream'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
const exited = once(worker, 'close');
const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
async function ask(data, start = performance.now()) {
  worker.stdin.write(JSON.stringify(data) + '\n');
  const line = (await lines.next()).value;
  assert.ok(line, 'unexpected end of Ripple stream');
  const result = JSON.parse(line);
  const ms = elapsed(start);
  assert.equal(result.error, undefined);
  const ledger = data.arguments.ledger;
  const expected = ledger.slice(2).filter((_, i) => i % 2 === 0).map(row => row.id);
  assert.deepEqual(result.affected, expected);
  assert.deepEqual(result.standing, ledger.slice(2).filter((_, i) => i % 2).map(row => row.id));
  assert.deepEqual(result.ledger, ledger);
  return { ms, bytes: Buffer.byteLength(line) };
}

try {
  const cold = await ask(request(6), started);
  const warm = [];
  for (const size of [6, 32, 80]) {
    const data = request(size);
    const { bytes } = await ask(data);
    const times = [];
    for (let i = 0; i < samples; i++) {
      data.arguments.ledger[0].text = 'Test run ' + i;
      times.push((await ask(data)).ms);
    }
    times.sort((a, b) => a - b);
    const rank = p => times[Math.ceil(p * samples) - 1];
    warm.push({ entries: size, samples, p50Ms: rank(0.5), p95Ms: rank(0.95), responseBytes: bytes });
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, cold6Ms: cold.ms, warm }, null, 2));
} finally {
  worker.stdin.end();
  const [code] = await exited;
  assert.equal(code, 0);
}
