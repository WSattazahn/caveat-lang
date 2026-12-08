// Generates (or checks with --check) the authentic execution records for the
// boxed try-inputs blind record-only review test on
// examples/tasks/claim-checker/claim_checker.cav.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJcoBox, HOST_INTERFACE } from '../../kit/lib/box-node.mjs';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { openRunner } from '../../kit/lib/run.mjs';
import { fileStore } from '../../kit/lib/starter-node.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const programPath = path.join(repoRoot, 'examples', 'tasks', 'claim-checker', 'claim_checker.cav');
const cliPath = path.join(repoRoot, 'kit', 'bin', 'caveat.mjs');
const recordsRoot = path.join(here, 'records');
const checkOnly = process.argv.includes('--check');

const runtime = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
const source = await readFile(programPath, 'utf8');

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
function buildComponent(tag) {
  const imports = [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2'];
  const exports = ['perform', 'lookup'];
  const impBody = [...u32Leb(imports.length)];
  for (const name of imports) impBody.push(...encodeName(name, 0x01), 0x05, 0x00);
  const expBody = [...u32Leb(exports.length)];
  for (let i = 0; i < exports.length; i++) expBody.push(...encodeName(exports[i], 0x00), 0x01, ...u32Leb(i), 0x00);
  const customName = Buffer.from('caveat-retest', 'utf8');
  const tagBytes = Buffer.from(tag, 'utf8');
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00,
    ...section(10, impBody),
    ...section(11, expBody),
    ...section(0, [...u32Leb(customName.length), ...customName, ...tagBytes]),
  ]);
}

function makeGlue(variant) {
  return `
    export async function instantiate(_getCoreModule, imports) {
      const host = imports['caveat:task/host@0.1.0'];
      const preopens = imports['wasi:filesystem/preopens@0.2.2'];
      return {
        perform(req) {
          if (!host.waiting()) return;
          const docGround = req.grounds.find(g => g.name.startsWith('docs@'));
          const docId = docGround?.note ?? 'doc-v1';
          const [[docs]] = preopens.getDirectories();
          const filename = ${JSON.stringify(variant)} === 'stale_file' ? 'doc-v1.txt' : (docId + '.txt');
          const file = docs.openAt({}, filename, {}, { read: true });
          const [bytes] = file.read(4096n, 0n);
          file.close();
          const text = new TextDecoder().decode(bytes).toLowerCase();
          let confidence;
          if (${JSON.stringify(variant)} === 'wrong_score') {
            confidence = 90;
          } else {
            confidence = text.includes('depends on') ? 10 : (text.includes('no runtime dependencies') ? 90 : 50);
          }
          host.report('claim_judged', JSON.stringify({ confidence }));
        },
        lookup() {},
      };
    }
  `;
}

async function generateCase(name, variant) {
  const dir = await mkdtemp(path.join(tmpdir(), `caveat-try-inputs-exp-${name}-`));
  try {
    const storeDir = path.join(dir, 'store');
    const docsDir = path.join(dir, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(path.join(docsDir, 'doc-v1.txt'), 'Release 0.1.0 notes.\nThis package has no runtime dependencies.\n');
    await writeFile(path.join(docsDir, 'doc-v2.txt'), 'Release 0.1.1 notes.\nThis package now depends on libfoo 2.1 at runtime.\n');

    const glue = makeGlue(variant);
    let seq = 0;
    const runner = await openRunner({
      runtime,
      source,
      store: await fileStore(storeDir),
      agent: 'runner',
      recordTryInputs: true,
      generateKey: ({ revision }) => `check:${revision}:k${++seq}`,
      box: createJcoBox({
        jco: {
          transpile() {
            return {
              files: { 'task.js': glue },
              imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2', 'wasi:filesystem/types@0.2.2'],
            };
          },
        },
      }),
      tasks: [{
        agent: 'judge',
        answers: 'check',
        start: 'check_started',
        stop: 'check_stopped',
        attempts: 1,
        timeout: 5000,
        component: buildComponent(name),
        grant: { dirs: [{ path: docsDir, guest: '/docs', mode: 'ro' }] },
      }],
    });
    try {
      await runner.send('request_check', { version: 1, doc: 'doc-v1' }, { agent: 'host' });
      await runner.idle();
      await runner.send('document_changed', {}, { agent: 'host' });
      await runner.send('request_check', { version: 2, doc: 'doc-v2' }, { agent: 'host' });
      await runner.idle();
    } finally {
      await runner.close();
    }

    const eventsPath = path.join(storeDir, 'events.jsonl');
    const tryInputsPath = path.join(storeDir, 'try-inputs.jsonl');
    const eventsJsonl = (await readFile(eventsPath, 'utf8')).replace(/\r\n/g, '\n');
    const tryInputsJsonl = (await readFile(tryInputsPath, 'utf8')).replace(/\r\n/g, '\n');
    const reviewText = execFileSync(process.execPath, [cliPath, 'review', programPath, 'check@2', eventsPath], {
      encoding: 'utf8',
    }).replace(/\r\n/g, '\n');

    return {
      'events.jsonl': eventsJsonl,
      'review.txt': reviewText,
      'try-inputs.jsonl': tryInputsJsonl,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const cases = [
  ['C1_clean', 'clean'],
  ['C2_wrong_score', 'wrong_score'],
  ['C2_stale_file', 'stale_file'],
];

for (const [name, variant] of cases) {
  const files = await generateCase(name, variant);
  const caseDir = path.join(recordsRoot, name);
  if (checkOnly) {
    for (const [fileName, expected] of Object.entries(files)) {
      const actual = (await readFile(path.join(caseDir, fileName), 'utf8')).replace(/\r\n/g, '\n');
      assert.equal(actual, expected, `${name}/${fileName} differs from generated output`);
    }
  } else {
    await mkdir(caseDir, { recursive: true });
    for (const [fileName, content] of Object.entries(files)) {
      await writeFile(path.join(caseDir, fileName), content);
    }
  }
}

console.log(checkOnly ? 'All committed records match generated output.' : 'Generated records under ' + recordsRoot);
