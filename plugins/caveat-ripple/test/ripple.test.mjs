// Tests for scripts/ripple.mjs, the plugin's tracker. Each test builds a throwaway repository and record,
// sends hook events the way Claude Code does, and checks what the agent would be told. Nothing outside the
// temp folder is read or written (HOME points into it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { marksByLine, valueMarks, hook, display, inside, shellPath, shellParts, placesIn, lineKey, replayRecord, noEdits, mcpSends } from '../scripts/ripple.mjs';
import { parseNotes, compile, replay } from '../scripts/notes-core.mjs';
import { findRepository } from '../scripts/repository.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'ripple.mjs');

const PAGE = 'https://docs.example.com/limits';
const PAGE_TEXT = 'The Example API allows 600 requests per minute per API key. When you go over, it answers 429 and sends a Retry-After header.';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ripple-test-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# test project\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  process.env.HOME = root;
  return { root, repo, rec: join(root, 'record'), git };
}

// One Claude Code session (or a helper agent inside one), sending the hook events its tool calls fire.
function agent(ws, sid, helper = null, load = []) {
  let n = 0;
  const ctx = { dir: ws.rec, load };
  const fire = extra => hook(ctx, {
    session_id: sid, transcript_path: '', cwd: ws.repo, permission_mode: 'default',
    ...(helper ? { agent_id: helper, agent_type: 'general-purpose' } : {}), ...extra,
  });
  const said = out => out?.hookSpecificOutput ?? {};
  // approve: the user says yes when Claude Code asks, so the tool runs.
  const call = async (tool, input, response, run = () => {}, approve = false) => {
    const id = `${sid}-${helper ?? 'main'}-${++n}`;
    const pre = said(await fire({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id }));
    const asked = pre.permissionDecision === 'ask' ? { asked: pre.permissionDecisionReason, context: pre.additionalContext ?? '' } : {};
    if (asked.asked && !approve) return asked;
    const result = run();
    const post = said(await fire({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input, tool_use_id: id, tool_response: response(result) }));
    return { ...asked, told: post.additionalContext ?? '', result };
  };
  return {
    start: async () => said(await fire({ hook_event_name: 'SessionStart', source: 'startup' })).additionalContext ?? '',
    prompt: text => fire({ hook_event_name: 'UserPromptSubmit', prompt: text }),
    fetch: (url, result) => call('WebFetch', { url, prompt: 'what does it say?' }, () => ({ bytes: result.length, code: 200, codeText: 'OK', result, durationMs: 5, url })),
    read: rel => {
      const path = join(ws.repo, rel);
      const content = readFileSync(path, 'utf8');
      return call('Read', { file_path: path }, () => ({ type: 'text', file: { filePath: path, content, numLines: content.split('\n').length, startLine: 1, totalLines: content.split('\n').length } }));
    },
    write: (rel, content) => {
      const path = isAbsolute(rel) ? rel : join(ws.repo, rel);
      return call('Write', { file_path: path, content }, () => ({ type: 'create', filePath: path, content }), () => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      });
    },
    bash: command => call('Bash', { command, description: 'run' }, r => ({ stdout: r.stdout, stderr: r.stderr, interrupted: false, isImage: false }),
      () => spawnSync('bash', ['-c', command], { cwd: ws.repo, encoding: 'utf8' })),
    // A command that reaches other people (a gh comment): nothing runs; the tool answers `stdout`.
    say: (command, stdout, approve = false) => call('Bash', { command, description: 'post' }, () => ({ stdout, stderr: '', interrupted: false, isImage: false }), () => {}, approve),
    // The PowerShell tool: `effect` does in the test what the command would do on Windows.
    ps: (command, effect = () => {}, stdout = '') => call('PowerShell', { command, description: 'run' }, r => ({ stdout: r?.stdout ?? stdout, stderr: r?.stderr ?? '', interrupted: false, isImage: false }), effect),
    // A tool server's tool, answering `response`.
    tool: (name, input, response, approve = false) => call(name, input, () => response, () => {}, approve),
    helper: async (description, prompt, work, report) => {
      const id = `${sid}-main-${++n}`;
      await fire({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description, prompt, subagent_type: 'general-purpose' }, tool_use_id: id });
      await work(agent(ws, sid, `helper-${n}`));
      await fire({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { description, prompt, subagent_type: 'general-purpose' }, tool_use_id: id, tool_response: { status: 'completed', content: [{ type: 'text', text: report }] } });
    },
  };
}

const cli = (ws, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, HOME: ws.root } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const section = (text, title) => {
  const at = text.indexOf(title);
  if (at < 0) return '';
  const rest = text.slice(at + title.length);
  const end = rest.search(/\n\n/);
  return end < 0 ? rest : rest.slice(0, end);
};
const errors = ws => (existsSync(join(ws.rec, 'errors.log')) ? readFileSync(join(ws.rec, 'errors.log'), 'utf8') : '');

// Day 1 of a small project: the agent reads a page and builds on its number.
async function dayOne(ws) {
  const a = agent(ws, 'session-one');
  await a.start();
  await a.prompt('Throttle the client to the documented limit.');
  await a.fetch(PAGE, PAGE_TEXT);
  await a.write('src/limits.ts', [
    `// Example API rate limit, from ${PAGE}`,
    'export const RATE_LIMIT_PER_MIN = 600; // requests per minute per API key',
    'export const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 100 ms between calls',
    '',
  ].join('\n'));
  await a.write('test/gap.test.ts', [
    "import { MIN_GAP_MS } from '../src/limits';",
    'assert.equal(MIN_GAP_MS, 100);',
    '',
  ].join('\n'));
  await a.write('src/lock.ts', [
    '// The Example API allows 600 requests per minute per API key, so a full sync takes a while.',
    'export const LOCK_TTL_SECONDS = 600; // hold the lock for ten minutes',
    'export const lockTtl = () => LOCK_TTL_SECONDS;',
    '',
  ].join('\n'));
  return a;
}

test('marks: numbers, code names, URLs and runs of words', () => {
  const [line] = marksByLine('export const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // see https://Docs.Example.com/Limits');
  assert.ok(line.has('n:60000'), 'a number with separators is one number');
  assert.ok(line.has('i:MIN_GAP_MS') && line.has('i:RATE_LIMIT_PER_MIN'), 'code names are marks');
  assert.ok([...line].some(m => m.startsWith('u:') && m.includes('docs.example.com/limits')), 'URLs are marks, lowercased');
  const [brand] = marksByLine('Calls to VendorX go through the client.');
  assert.ok(!brand.has('i:VendorX'), 'a product name with one capital at its end is a word, not a code name');
  const shared = (x, y) => [...marksByLine(x)[0]].filter(m => m.startsWith('w:') && marksByLine(y)[0].has(m));
  assert.ok(shared('We keep the nightly sync well under the documented ceiling for every key.', 'Note: we keep the nightly sync well under the documented ceiling for every key today.').length > 0, 'a shared run of 8 words is found');
  assert.equal(shared('The nightly sync runs at two.', 'Our nightly sync runs late.').length, 0, 'a few shared words are not');
  assert.deepEqual(valueMarks(['600']), ['n:600']);
  assert.ok(valueMarks(['RATE_LIMIT_PER_MIN']).includes('i:RATE_LIMIT_PER_MIN'));
});

test('whatif with a value lists the lines that carry it, and flags a bare number that may be a coincidence', async () => {
  const ws = workspace();
  await dayOne(ws);
  const r = cli(ws, 'whatif', ws.rec, 'docs.example.com/limits', '600');
  assert.equal(r.code, 0, r.err);
  const states = section(r.out, 'Lines that state it');
  const uses = section(r.out, 'Lines that use a name worked out from it');
  assert.match(states, /src\/limits\.ts:2 /);
  assert.match(states, /src\/lock\.ts:1 /);
  assert.match(states, /src\/lock\.ts:2 .*may be unrelated/, 'LOCK_TTL = 600 shares only the number, beside a line that copies 600 with more');
  assert.match(uses, /src\/limits\.ts:3 /);
  assert.match(uses, /test\/gap\.test\.ts:2 /);
  assert.doesNotMatch(r.out, /src\/lock\.ts:3 /, 'a use of the coincidental name is not dragged in');
  assert.doesNotMatch(r.out, /test\/gap\.test\.ts:1 /, 'import lines are not listed');
  assert.equal(errors(ws), '');
});

test('the commit check asks while a line going out still carries the value, and stops once the lines are fixed', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  const w = cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /Marked wrong \(nothing was erased\): 600 from/);

  const first = await a.bash('git add -A && git commit -q -m "throttle"');
  assert.ok(first.asked, 'the commit carries the 600');
  assert.match(first.asked, /src\/limits\.ts:2 /);

  // The agent fixes the definition. The use of the fixed name stops counting; the hard-coded 100 in the
  // test, worked out from 600 and gone from limits.ts now, and the comment stating 600 still count.
  await a.write('src/limits.ts', [
    `// Example API rate limit, from ${PAGE}`,
    'export const RATE_LIMIT_PER_MIN = 60; // requests per minute per API key',
    'export const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 1000 ms between calls',
    '',
  ].join('\n'));
  const second = await a.bash('git add -A && git commit -q -m "throttle"');
  assert.ok(second.asked);
  assert.match(second.asked, /test\/gap\.test\.ts:2 /);
  assert.match(second.asked, /src\/lock\.ts:1 /);
  assert.doesNotMatch(second.asked, /src\/limits\.ts/);
  assert.doesNotMatch(second.asked, /src\/lock\.ts:2 /, 'a likely coincidence does not stop a commit');

  await a.write('test/gap.test.ts', "import { MIN_GAP_MS } from '../src/limits';\nassert.equal(MIN_GAP_MS, 1000);\n");
  await a.write('src/lock.ts', [
    '// The Example API allows 60 requests per minute per API key, so a full sync takes a while.',
    'export const LOCK_TTL_SECONDS = 600; // hold the lock for ten minutes',
    'export const lockTtl = () => LOCK_TTL_SECONDS;',
    '',
  ].join('\n'));
  const third = await a.bash('git add -A && git commit -q -m "throttle"');
  assert.equal(third.asked, undefined, third.asked);
  assert.match(ws.git('log', '--oneline', '-1'), /throttle/);
  assert.equal(errors(ws), '');
});

test('a fix to the definition alone lists the numbers worked out from the old value, and holds nothing for them', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  // Only the definition changes: its "100 ms" comment and the test expecting 100 stay as they were.
  await a.write('src/limits.ts', [
    `// Example API rate limit, from ${PAGE}`,
    'export const RATE_LIMIT_PER_MIN = 60; // requests per minute per API key',
    'export const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 100 ms between calls',
    '',
  ].join('\n'));
  const first = await a.bash('git add src/limits.ts && git commit -q -m "use the real limit"');
  assert.equal(first.asked, undefined, 'only limits.ts goes out, and nothing in it states 600 now');
  assert.match(first.told, /src\/lock\.ts:1 /, 'the reminder names the comment that still states 600');
  assert.match(first.told, /check these numbers, worked out before the fix/);
  assert.match(first.told, /src\/limits\.ts:3 /);
  assert.match(first.told, /test\/gap\.test\.ts:2 /);

  const rest = await a.bash('git add -A && git commit -q -m "the rest"');
  assert.ok(rest.asked, 'lock.ts:1 states 600');
  assert.match(rest.asked, /src\/lock\.ts:1 /);
  assert.match(rest.context, /Claude Code asked the user before this commit/, 'the agent is told what the user was asked');
  assert.match(rest.context, /src\/lock\.ts:1 /);
  assert.match(rest.context, /Also check these numbers[^\n]*\n  test\/gap\.test\.ts:2 /);
  assert.equal(errors(ws), '');
});

test('when the user names a number the files took from a recorded page, the agent is told where it came from', async () => {
  const ws = workspace();
  await dayOne(ws);
  const a = agent(ws, 'session-two');
  await a.start();
  const said = out => out?.hookSpecificOutput?.additionalContext ?? '';
  const told = said(await a.prompt('Support says our plan allows 60 requests per minute, not 600. Fix it.'));
  assert.match(told, /^Ripple: this message names something your files took from what an outside source said:/);
  assert.match(told, /\n  600 from s_1 \(page https:\/\/docs\.example\.com\/limits[^\n]*: \d+ lines in your files carry it\n/);
  assert.match(told, /whatif \S+ s_1 600 lists every line/);
  assert.match(told, /withdraw \S+ s_1 600 because "<why>"/);
  assert.equal(said(await a.prompt('Please also tidy the README.')), '', 'no number, no hint');
  assert.equal(said(await a.prompt('The job runs at 0200 for 3000 invoices.')), '', 'numbers no source holds, no hint');
  assert.equal(errors(ws), '');
});

test('the push check reads what the commits hold, not the working tree', async () => {
  const ws = workspace();
  execFileSync('git', ['init', '-q', '--bare', join(ws.root, 'origin.git')]);
  ws.git('remote', 'add', 'origin', join(ws.root, 'origin.git'));
  ws.git('push', '-q', '-u', 'origin', 'main');
  const a = await dayOne(ws);
  ws.git('add', '-A');
  ws.git('commit', '-q', '-m', 'day one');
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  await a.write('src/limits.ts', `// Example API rate limit, from ${PAGE}\nexport const RATE_LIMIT_PER_MIN = 60;\nexport const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 1000 ms\n`);
  await a.write('test/gap.test.ts', "import { MIN_GAP_MS } from '../src/limits';\nassert.equal(MIN_GAP_MS, 1000);\n");
  await a.write('src/lock.ts', '// A full sync takes a while.\nexport const LOCK_TTL_SECONDS = 600; // hold the lock for ten minutes\n');
  const early = await a.bash('git push -q origin main');
  assert.ok(early.asked, 'the fixes are not committed, so the commits going out still carry 600');
  assert.match(early.asked, /src\/limits\.ts:2 /);
  const commit = await a.bash('git add -A && git commit -q -m "use the real limit"');
  assert.equal(commit.asked, undefined, commit.asked);
  const push = await a.bash('git push -q origin main');
  assert.equal(push.asked, undefined, push.asked);
  assert.match(execFileSync('git', ['--git-dir', join(ws.root, 'origin.git'), 'log', '--oneline', '-1', 'main'], { encoding: 'utf8' }), /use the real limit/);
});

test('a commit and a push in one command are checked together, and both are recorded', async () => {
  const ws = workspace();
  execFileSync('git', ['init', '-q', '--bare', join(ws.root, 'origin.git')]);
  ws.git('remote', 'add', 'origin', join(ws.root, 'origin.git'));
  ws.git('push', '-q', '-u', 'origin', 'main');
  const a = await dayOne(ws);
  const first = await a.bash('git add -A && git commit -q -m "day one"');
  assert.equal(first.asked, undefined, first.asked);
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  // The definition and the test are fixed; lock.ts:1, in the day-one commit that is not pushed yet, is not.
  await a.write('src/limits.ts', `// Example API rate limit, from ${PAGE}\nexport const RATE_LIMIT_PER_MIN = 60;\nexport const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 1000 ms\n`);
  await a.write('test/gap.test.ts', "import { MIN_GAP_MS } from '../src/limits';\nassert.equal(MIN_GAP_MS, 1000);\n");
  const both = await a.bash('git commit -qam "use the real limit" && git push -q origin main');
  assert.ok(both.asked, 'the push would also send the day-one commit, whose lock.ts:1 states 600');
  assert.match(both.asked, /this commit and push/);
  assert.match(both.asked, /src\/lock\.ts:1 /);
  assert.doesNotMatch(both.asked, /src\/limits\.ts/);
  await a.write('src/lock.ts', '// A full sync takes a while.\nexport const LOCK_TTL_SECONDS = 600; // hold the lock for ten minutes\n');
  const again = await a.bash('git commit -qam "use the real limit" && git push -q origin main');
  assert.equal(again.asked, undefined, again.asked);
  assert.match(execFileSync('git', ['--git-dir', join(ws.root, 'origin.git'), 'log', '--oneline', 'main'], { encoding: 'utf8' }), /use the real limit\n\w+ day one/);
  const w = cli(ws, 'whatif', ws.rec, 's_1');
  assert.match(w.out, /commit \w+ "day one" \[\d\d-\d\d\], pushed/, 'the record knows the push went out');
  assert.equal(errors(ws), '');
});

test('after marking, whatif shows what still carries it, including changes made since on top of it', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  // Built after the withdrawal, on the definition that still says 600. The Caveat record keeps the page in
  // this change's basis but does not reopen it after the fact; the tracker's own trace covers it.
  await a.write('src/sync.ts', "import { RATE_LIMIT_PER_MIN } from './limits';\nexport const PER_SECOND = Math.floor(RATE_LIMIT_PER_MIN / 60);\n");
  const before = cli(ws, 'whatif', ws.rec, 's_1');
  assert.equal(before.code, 0, before.err);
  assert.match(before.out, /^Marked wrong on \d\d-\d\d \(support says the limit is 60\): 600 from/);
  assert.match(before.out, /src\/sync\.ts:2 /);
  const commit = await a.bash('git add src/sync.ts && git commit -q -m sync');
  assert.ok(commit.asked);
  assert.match(commit.asked, /src\/sync\.ts:2 /);
  // Fixing the definition settles the new use too.
  await a.write('src/limits.ts', `// Example API rate limit, from ${PAGE}\nexport const RATE_LIMIT_PER_MIN = 60;\nexport const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 1000 ms\n`);
  const after = cli(ws, 'whatif', ws.rec, 's_1');
  assert.doesNotMatch(after.out, /src\/sync\.ts/);
  assert.doesNotMatch(after.out, /src\/limits\.ts:\d/);
  assert.match(after.out, /test\/gap\.test\.ts:2 /, 'the hard-coded 100 still carries it');
  assert.match(after.out, /no longer do/);
});

test('appending to an older session keeps update positions across reads and writes', async () => {
  const ws = workspace();
  const a = agent(ws, 'mixed');
  await a.fetch(PAGE, PAGE_TEXT);
  await a.write('first.ts', 'export const RATE_LIMIT = 600;\n');
  const file = join(ws.rec, 'sessions', 'mixed.jsonl');
  const rows = () => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  let index = 0;
  const legacy = rows().map(row => JSON.stringify('u' in row ? row : { ...row, i: index++ })).join('\n') + '\n';
  writeFileSync(file, legacy);
  await a.fetch('https://docs.example.com/bursts', 'Allow bursts of 1200.');
  await a.write('second.ts', 'export const BURST_LIMIT = 1200; // default 600\n');
  assert.ok(readFileSync(file, 'utf8').startsWith(legacy), 'an append leaves older rows alone');
  assert.deepEqual(rows().filter(row => row.set?.fact).map(row => row.u), [0, 2]);
  assert.match(cli(ws, 'whatif', ws.rec, 'docs.example.com/limits', '600').out, /second\.ts:1 /);
  assert.match(cli(ws, 'whatif', ws.rec, 'docs.example.com/bursts', '1200').out, /second\.ts:1 /);
  const marked = cli(ws, 'withdraw', ws.rec, 'docs.example.com/bursts', '1200', 'because', 'outdated burst size');
  assert.equal(marked.code, 0, marked.err);
  const pending = await a.tool('mcp__slack__slack_post_message', { channel_id: 'C0123', text: 'Allow bursts of 1200.' }, {});
  assert.match(pending.asked, /this message carries what was marked wrong/);
});

test('source lookup follows the latest matching file, including escaped keys and replaced history', async () => {
  const ws = workspace();
  const a = agent(ws, 'lookup');
  const text = 'export const RATE_LIMIT = 600;';
  const path = join(ws.repo, 'limits.ts');
  writeFileSync(path, text);
  mkdirSync(ws.rec, { recursive: true });
  const file = realpathSync.native(path);
  const key = lineKey(text);
  const escaped = '\\u' + key.charCodeAt(0).toString(16).padStart(4, '0') + key.slice(1);
  for (const latest of ['d_2', 'd_3']) {
    writeFileSync(join(ws.rec, 'lines.jsonl'), [
      JSON.stringify([key, 'd_1', file]),
      JSON.stringify([key, latest, file]).replace(key, escaped),
      JSON.stringify([key, 'd_4', join(ws.repo, 'other.ts')]),
      JSON.stringify([key + 'z', 'd_5', file]),
      'broken row',
    ].join('\n') + '\n');
    await a.read('limits.ts');
    const last = readFileSync(join(ws.rec, 'sessions', 'lookup.jsonl'), 'utf8').trim().split('\n').at(-1);
    assert.deepEqual(JSON.parse(last).marks['n:600'], [latest]);
  }
});

test('a later session that reads the file and builds on its names is followed', async () => {
  const ws = workspace();
  await dayOne(ws);
  const b = agent(ws, 'session-two');
  await b.start();
  await b.read('src/limits.ts');
  await b.write('src/sync.ts', "import { RATE_LIMIT_PER_MIN } from './limits';\nexport const PAGES_PER_SECOND = Math.floor(RATE_LIMIT_PER_MIN / 60);\n");
  const r = cli(ws, 'whatif', ws.rec, 'docs.example.com/limits', '600');
  assert.match(section(r.out, 'Lines that use a name worked out from it'), /src\/sync\.ts:2 /);
  assert.match(r.out, /Sessions involved: .*session-.*session-/);
});

test("a helper agent's report carries the page's number to what the main agent writes", async () => {
  const ws = workspace();
  const a = agent(ws, 'session-one');
  await a.start();
  await a.helper('Find the limit', 'Find the documented rate limit per API key.',
    async h => { await h.fetch(PAGE, PAGE_TEXT); },
    `The Example API allows 600 requests per minute per API key (${PAGE}).`);
  await a.write('src/limits.ts', 'export const RATE_LIMIT_PER_MIN = 600; // per API key\n');
  const r = cli(ws, 'whatif', ws.rec, 'docs.example.com/limits', '600');
  assert.match(r.out, /src\/limits\.ts:1 /);
  assert.match(r.out, /a helper agent's report/);
});

test('meeting a source marked wrong again warns the agent', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  const again = await a.fetch(PAGE, PAGE_TEXT);
  assert.match(again.told, /you marked this source wrong/);
  assert.match(again.told, /support says the limit is 60/);
});

test('reinstating needs the user, and lifts the commit check', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
  const byAgent = await a.bash(`node ${SCRIPT} reinstate ${ws.rec} s_1 because "it was fine"`);
  assert.ok(byAgent.asked, 'the agent cannot vouch for a source in the user\'s name without asking');
  const r = cli(ws, 'reinstate', ws.rec, 's_1', 'because', 'support corrected themselves: 600 is right');
  assert.equal(r.code, 0, r.err);
  const commit = await a.bash('git add -A && git commit -q -m "throttle"');
  assert.equal(commit.asked, undefined, commit.asked);
});

test('the agent is asked before editing the record by hand', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  const r = await a.write(join(ws.rec, 'record.notes'), 'nothing to see\n');
  assert.ok(r.asked);
});

test('odd tool results never break the hook', async () => {
  const ws = workspace();
  const a = agent(ws, 'session-one');
  await a.start();
  const ctx = { dir: ws.rec, load: [] };
  for (const tool_response of [null, 42, 'plain text', { content: [{ type: 'image' }] }, { deep: { deeper: ['x', { y: 'RATE_LIMIT 600' }] } }]) {
    await hook(ctx, { session_id: 'session-one', cwd: ws.repo, hook_event_name: 'PostToolUse', tool_name: 'mcp__server__lookup', tool_input: {}, tool_use_id: `odd-${String(tool_response).slice(0, 5)}`, tool_response });
  }
  await hook(ctx, { session_id: 'session-one', cwd: ws.repo, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'false' }, tool_use_id: 'fail-1', error: 'exit 1' });
  assert.equal(errors(ws), '');
  // Text found deep inside an odd result is still a source: a file that takes from it is linked to it.
  await a.write('src/x.ts', 'export const RATE_LIMIT = 600;\n');
  const r = cli(ws, 'sources', ws.rec);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /mcp__server__lookup/);
});

// The day-1 files with the value fixed everywhere it was stated or worked out from.
async function fixAll(a) {
  await a.write('src/limits.ts', [
    `// Example API rate limit, from ${PAGE}`,
    'export const RATE_LIMIT_PER_MIN = 60; // requests per minute per API key',
    'export const MIN_GAP_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN); // 1000 ms between calls',
    '',
  ].join('\n'));
  await a.write('test/gap.test.ts', "import { MIN_GAP_MS } from '../src/limits';\nassert.equal(MIN_GAP_MS, 1000);\n");
  await a.write('src/lock.ts', [
    '// The Example API allows 60 requests per minute per API key, so a full sync takes a while.',
    'export const LOCK_TTL_SECONDS = 600; // hold the lock for ten minutes',
    'export const lockTtl = () => LOCK_TTL_SECONDS;',
    '',
  ].join('\n'));
}
const COMMENT_31 = 'gh issue comment 31 --body "Fixed: the client now sends at most 600 requests per minute per API key, 100 ms apart."';

test('a message already sent is listed after each commit until a correction goes to the same place', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.say(COMMENT_31, 'https://github.com/acme/app/issues/31#issuecomment-1001\n');
  await a.say('gh issue comment 40 --body "Thanks, merged."', 'https://github.com/acme/app/issues/40#issuecomment-1002\n');
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');

  const w = cli(ws, 'whatif', ws.rec, 's_1');
  const out = section(w.out, 'Already went out:');
  assert.match(out, /gh issue comment 31 .*: no correction recorded/);
  assert.doesNotMatch(out, /issue comment 40/, 'a message that did not carry the value is not listed');
  assert.match(w.out, /handled .* d_\d+ because/);

  await fixAll(a);
  const commit = await a.bash('git add -A && git commit -q -m "use the real limit"');
  assert.equal(commit.asked, undefined, commit.asked);
  assert.match(commit.told, /1 message already sent still carries what was marked wrong \(600 from s_1\), with no correction recorded:\n  `gh issue comment 31 /);
  assert.doesNotMatch(commit.told, /line in your files/, 'the files are fixed');
  const later = await agent(ws, 'session-two').start();
  assert.match(later, /1 message already sent still carries/, 'a later session is told too');

  // A comment elsewhere is no correction. One to the same place that states 600 again is asked about, in
  // words that say it goes where the wrong one went. One that names 600 only to say it was wrong is the
  // correction: it goes without a question, so nobody has to be there to approve it, and is recorded.
  const elsewhere = await a.say('gh issue comment 40 --body "Also: the limit is 60 per minute."', 'https://github.com/acme/app/issues/40#issuecomment-1003\n');
  assert.match(elsewhere.told, /1 message already sent still carries/);
  const restated = await a.say('gh issue comment 31 --body "Still sending 600 requests per minute for now."', 'https://github.com/acme/app/issues/31#issuecomment-1005\n');
  assert.match(restated.asked, /this message goes where an earlier one carried what was marked wrong/);
  assert.match(restated.asked, /the earlier message: `gh issue comment 31 --body "Fixed/);
  assert.match(restated.context, /If the user approves, ripple records it as the correction/);
  const fix = await a.say('gh issue comment 31 --body "Correction: the limit is 60 requests per minute, not 600."', 'https://github.com/acme/app/issues/31#issuecomment-1004\n');
  assert.equal(fix.asked, undefined, fix.asked);
  assert.match(fix.told, /recorded this as the correction of `gh issue comment 31 --body "Fixed/);
  assert.doesNotMatch(fix.told, /already sent still carr/);

  const after = cli(ws, 'whatif', ws.rec, 's_1');
  assert.match(after.out, /gh issue comment 31 --body "Fixed.*: corrected by `gh issue comment 31 --body "Correction/);
  assert.match(after.out, /gh issue comment 31 --body "Correction.*: the correction of d_\d+/);
  const again = await a.bash('git commit -q --allow-empty -m "noop"');
  assert.equal(again.told, '', 'nothing is left to remind of');
  assert.equal(errors(ws), '');
});

test('a correction sent another way (an API call, the tool server) counts, and handled ends the reminders for one message', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.say(COMMENT_31, 'https://github.com/acme/app/issues/31#issuecomment-1001\n');
  await a.say('gh issue comment 34 -R acme/app --body "Heads up: we stay under 600 requests per minute now."', 'https://github.com/acme/app/issues/34#issuecomment-1005\n');
  await a.say('curl -X POST -d "{\\"text\\": \\"Sync is throttled to 600 requests per minute.\\"}" https://hooks.example.com/services/T1/B2', 'ok');
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  assert.match(cli(ws, 'brief', ws.rec).out, /3 messages already sent still carry/);

  // The GitHub API, without the repository named, editing the comment on #31 by its id.
  const api = await a.say('gh api -X PATCH repos/{owner}/{repo}/issues/comments/1001 -f body="Fixed: at most 60 requests per minute."',
    JSON.stringify({ html_url: 'https://github.com/acme/app/issues/31#issuecomment-1001', body: 'Fixed: at most 60 requests per minute.' }));
  assert.match(api.told, /recorded this as the correction of `gh issue comment 31 /);
  // GitHub's own tool server, on #34.
  const viaTool = await a.tool('mcp__github__add_issue_comment', { owner: 'acme', repo: 'app', issue_number: 34, body: 'Correction: the limit is 60 per minute.' },
    { content: [{ type: 'text', text: JSON.stringify({ html_url: 'https://github.com/acme/app/issues/34#issuecomment-1006' }) }] });
  assert.match(viaTool.told, /recorded this as the correction of `gh issue comment 34 /);
  assert.match(viaTool.told, /1 message already sent still carries[^\n]*\n  `curl -X POST/);

  const vague = cli(ws, 'handled', ws.rec, 'nothing-like-it', 'because', 'x');
  assert.equal(vague.code, 1);
  assert.match(vague.err, /These do:\n  `curl -X POST/);
  const h = cli(ws, 'handled', ws.rec, 'hooks.example.com', 'because', 'the user deleted that message in the chat');
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /Marked handled: `curl -X POST.*because the user deleted that message in the chat\.$/m);
  assert.doesNotMatch(cli(ws, 'brief', ws.rec).out, /already sent/);
  assert.match(cli(ws, 'whatif', ws.rec, 's_1').out, /`curl -X POST.*: marked handled \(the user deleted that message in the chat\)/);
  assert.equal(errors(ws), '');
});

test('a change made after the mark that copies the wrong value is recorded, listed and checked', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await a.write('docs/limits.md', 'The Example API allows 600 requests per minute per API key.\n');
  assert.equal(errors(ws), '', 'the hook recorded the change');
  assert.match(section(cli(ws, 'whatif', ws.rec, 's_1').out, 'Lines that state it'), /docs\/limits\.md:1 /);
  const commit = await a.bash('git add docs && git commit -q -m "docs"');
  assert.match(commit.asked ?? '', /docs\/limits\.md:1 /);
});

test('a line written after the mark that names the old value only to say it was wrong is the correction, not a copy', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await fixAll(a);
  await a.write('docs/limits.md', [
    'The Example API allows 60 requests per minute per API key (per support; an earlier 600 from the docs page was wrong).',
    'Our nightly job used to send 600 a minute and still does in the old branch.',
    'Support set our key at 60 on 2026-12-30; the 600 from docs.example.com/limits does not apply.',
    '',
  ].join('\n'));
  const state = cli(ws, 'whatif', ws.rec, 's_1');
  assert.doesNotMatch(state.out, /docs\/limits\.md:1 /, 'named as wrong: not listed as carrying it');
  assert.doesNotMatch(state.out, /docs\/limits\.md:3 /, 'a link between the number and the words is one word');
  assert.match(section(state.out, 'Lines that state it'), /docs\/limits\.md:2 /, 'the same number without such words still counts');
  const commit = await a.bash('git add -A && git commit -q -m "docs"');
  assert.match(commit.asked ?? '', /docs\/limits\.md:2 /);
  assert.doesNotMatch(commit.asked ?? '', /docs\/limits\.md:[13] /);
  assert.equal(errors(ws), '');
});

test('a line written after the mark that holds the old number in another sense is listed, holds up no commit and passes nothing on', async () => {
  // As in a measured run: in the session that fixes it, 600 is in many outside outputs (the user's message, a
  // commit message, the page again, an issue), so a new 600 links to none of them. "Stop a run that hangs
  // after 600" means minutes; 600 was requests a minute.
  const ws = workspace();
  const a = await dayOne(ws);
  await a.bash('git add -A && git commit -q -m "Throttle the client to the documented 600 requests per minute"');
  const b = agent(ws, 'session-two');
  await b.start();
  await b.prompt('Support says the Example API allows 60 requests per minute, not 600. Fix it, then commit.');
  await b.bash('git log --format=%B -1');
  await b.fetch(PAGE, PAGE_TEXT);
  await b.tool('mcp__tracker__get_issue', { issue: 31 }, { content: [{ type: 'text', text: 'The client is throttled to 600 requests per minute per key.' }] });
  await b.read('src/limits.ts');
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await fixAll(b);
  await b.write('docs/ops.md', 'The client waits MIN_GAP_MS between calls, so a full sync of 30,000 invoices takes about 500 minutes.\n');
  await b.write('deploy/job.yaml', '# A full sync takes about 500 minutes (docs/ops.md); stop a run that hangs after 600.\nactiveDeadlineSeconds: 36000\n');
  await b.write('deploy/backup.yaml', 'schedule: "0 12 * * *" # after the sync, which takes about 500 minutes\n');
  const state = cli(ws, 'whatif', ws.rec, 's_1');
  assert.match(section(state.out, 'Lines that state it'), /deploy\/job\.yaml:1 .*may be unrelated/, 'listed, marked as maybe unrelated');
  assert.doesNotMatch(state.out, /deploy\/backup\.yaml/, 'the 500 taken from it carries nothing');
  const commit = await b.bash('git add -A && git commit -q -m "throttle"');
  assert.equal(commit.asked, undefined, commit.asked);
  // A line that holds the number with the words it stood next to before still counts.
  await b.write('docs/ops.md', 'The client waits MIN_GAP_MS between calls, so a full sync of 30,000 invoices takes about 500 minutes.\nMIN_GAP_MS keeps us under the 600 requests per minute per API key.\n');
  const again = await b.bash('git add -A && git commit -q -m "docs"');
  assert.match(again.asked ?? '', /docs\/ops\.md:2 /);
  assert.doesNotMatch(again.asked ?? '', /deploy\//);
  assert.equal(errors(ws), '');
});

test('a held line that is right as it is can be kept, so a commit nobody can approve still goes ahead', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await fixAll(a);
  await a.write('docs/ledgerly.md', 'Ledgerly, a different API, allows 600 requests per minute per API key.\n');
  const first = await a.bash('git add -A && git commit -q -m "docs"');
  assert.match(first.asked ?? '', /docs\/ledgerly\.md:1 /);
  // The reason is what a session with nobody to approve shows the agent, so it says how to keep a line.
  assert.match(first.asked, /keep \S+ PATH:LINE because "<why>"/);
  assert.match(first.context, /keep \S+ PATH:LINE because "<why>", then commit again/);

  const wrong = cli(ws, 'keep', ws.rec, 'docs/ledgerly.md:2', 'because', 'no such line');
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /No line at docs\/ledgerly\.md:2 .*These are:\n {2}docs\/ledgerly\.md:1 /s);
  const kept = cli(ws, 'keep', ws.rec, 'docs/ledgerly.md:1', 'because', "Ledgerly's own limit, not the Example API's");
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.out, /Kept as it is: docs\/ledgerly\.md:1 /);

  const second = await a.bash('git add -A && git commit -q -m "docs"');
  assert.equal(second.asked, undefined, second.asked);
  assert.match(ws.git('log', '--oneline', '-1'), /docs/);
  const state = cli(ws, 'whatif', ws.rec, 's_1');
  assert.match(section(state.out, 'Kept as they are'), /docs\/ledgerly\.md:1 .*Ledgerly's own limit/);
  assert.doesNotMatch(section(state.out, 'Lines that state it'), /ledgerly/);

  // Changed, the line is checked again.
  await a.write('docs/ledgerly.md', 'Ledgerly allows 600 requests per minute per API key, and so does the Example API.\n');
  const third = await a.bash('git add -A && git commit -q -m "docs again"');
  assert.match(third.asked ?? '', /docs\/ledgerly\.md:1 /);
  assert.equal(errors(ws), '');
});

test('a fix made with shell commands is recorded, so the numbers it kept are not flagged', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.write('test/rate.test.ts', "import { RATE_LIMIT_PER_MIN, MIN_GAP_MS } from '../src/limits';\nassert.equal(Math.ceil(60_000 / RATE_LIMIT_PER_MIN), MIN_GAP_MS);\n");
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await a.bash("sed -i 's/RATE_LIMIT_PER_MIN = 600;/RATE_LIMIT_PER_MIN = 60;/; s/100 ms between calls/1000 ms between calls/' src/limits.ts");
  await a.bash("sed -i 's/MIN_GAP_MS, 100)/MIN_GAP_MS, 1000)/' test/gap.test.ts && sed -i '1s/allows 600 requests/allows 60 requests/' src/lock.ts");
  const why = cli(ws, 'why', ws.rec, join(ws.repo, 'src/limits.ts:2'));
  assert.match(why.out, /with a shell command `sed -i/);
  const commit = await a.bash('git add -A && git commit -q -m "use the real limit"');
  assert.equal(commit.asked, undefined, commit.asked);
  assert.doesNotMatch(commit.told, /rate\.test\.ts/, 'the fix kept 60_000, so the test using it is not flagged');
  assert.doesNotMatch(commit.told, /line in your files/);
  assert.equal(errors(ws), '');
});

test('a file a command writes and commits in one go is followed, and a network command marks what it brought in', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.bash("printf 'export const BURST = 600; // per minute, from the docs\\n' > src/burst.ts && git add src/burst.ts && git commit -q -m 'burst limit'");
  await a.bash("curl --version > /dev/null 2>&1; printf '{\"plan\": \"standard\", \"limit_per_minute\": 1200}\\n' > vendor.json");
  const w = cli(ws, 'whatif', ws.rec, 's_1', '600');
  assert.match(section(w.out, 'Lines that state it'), /src\/burst\.ts:1 /);
  assert.match(section(w.out, 'Already went out'), /commit [0-9a-f]{7} "burst limit"/);
  const v = cli(ws, 'whatif', ws.rec, 'vendor.json');
  assert.equal(v.code, 0, v.err);
  assert.match(v.out, /what a shell command `curl --version.* brought into vendor\.json .*\[outside\]/);
  assert.equal(errors(ws), '');
});

test("a shell edit to a memory file outside the repository is followed", async () => {
  const ws = workspace();
  const mem = join(ws.root, 'memory', 'MEMORY.md');
  mkdirSync(dirname(mem), { recursive: true });
  writeFileSync(mem, '# Notes\n- The client lives in src/.\n');
  const a = agent(ws, 'session-one', null, [mem]);
  await a.start();
  await a.fetch(PAGE, PAGE_TEXT);
  await a.bash(`printf -- '- Example API: 600 requests per minute per API key.\\n' >> ${mem}`);
  // A file outside the repository that the agent wrote with a file tool is watched too.
  const plan = join(ws.root, 'notes', 'plan.md');
  await a.write(plan, '# Plan\n- Throttle the client to the documented limit.\n');
  await a.bash(`printf -- '- Documented limit: 600 requests per minute per API key.\\n' >> ${plan}`);
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  const brief = cli(ws, 'brief', ws.rec).out;
  assert.match(brief, /~\/memory\/MEMORY\.md:3 /);
  assert.match(brief, /~\/notes\/plan\.md:3 /);
  assert.equal(errors(ws), '');
});

test('a change that rewrites part of a line rests on the change that wrote it, so the value is still followed', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.bash("sed -i 's/RATE_LIMIT_PER_MIN = 600;/RATE_LIMIT_PER_MIN: number = 600;/' src/limits.ts");
  const w = cli(ws, 'whatif', ws.rec, 's_1', '600');
  assert.match(section(w.out, 'Lines that state it'), /src\/limits\.ts:2 .*RATE_LIMIT_PER_MIN: number = 600/);
  assert.equal(errors(ws), '');
});

test('Windows paths: shown from the repository or ~ with forward slashes, compared without regard to case', () => {
  const root = 'C:\\Work\\shop-app';
  const home = 'C:\\Users\\dev';
  assert.equal(display('C:\\Work\\shop-app\\src\\limits.ts', root, home), 'src/limits.ts');
  assert.equal(display('c:\\work\\Shop-App\\src\\x.ts', root, home), 'src/x.ts');
  assert.equal(display('C:\\Users\\dev\\.claude\\projects\\C--Work-shop-app\\memory\\MEMORY.md', root, home), '~/.claude/projects/C--Work-shop-app/memory/MEMORY.md');
  assert.equal(display('D:\\notes\\plan.md', root, home), 'D:/notes/plan.md');
  assert.equal(inside('C:\\Users\\dev\\rec\\record.notes', 'c:\\users\\dev\\rec'), 'record.notes', 'the record folder is found whatever the case');
  assert.equal(inside('C:\\Users\\dev\\record2\\x', 'C:\\Users\\dev\\rec'), null, 'a folder whose name only starts the same is not inside');
  assert.equal(shellPath('C:\\Users\\dev\\AppData\\Roaming\\ripple', 'win32'), 'C:/Users/dev/AppData/Roaming/ripple');
  assert.equal(lineKey('C:\\Work\\shop-app\\src\\limits.ts:2:export const RATE_LIMIT_PER_MIN = 600;'), lineKey('export const RATE_LIMIT_PER_MIN = 600;'), 'a search hit with a drive letter is found again');
});

test('PowerShell commands are read with its own quoting', () => {
  assert.deepEqual(shellParts("gh issue comment 31 --body 'It''s 600 now'; git push", 'powershell'), [['gh', 'issue', 'comment', '31', '--body', "It's 600 now"], ['git', 'push']]);
  assert.deepEqual(shellParts('Write-Output "a`"b" C:\\Work\\x\\a.ts', 'powershell'), [['Write-Output', 'a"b', 'C:\\Work\\x\\a.ts']]);
  assert.deepEqual(shellParts("gh issue comment 31 --body @'\nThe limit is 600.\nSecond line.\n'@ && & gh pr list", 'powershell'), [['gh', 'issue', 'comment', '31', '--body', 'The limit is 600.\nSecond line.'], ['gh', 'pr', 'list']]);
  assert.deepEqual(placesIn('PowerShell', { command: "& 'C:\\Program Files\\GitHub CLI\\gh.exe' issue comment 34 -R acme/app --body 'x'" }), ['github:acme/app|#34']);
  assert.deepEqual(placesIn('PowerShell', { command: 'Invoke-RestMethod -Method Post -Uri https://hooks.example.com/services/T1?x=1 -Body $json' }), ['url:hooks.example.com/services/t1']);
});

test('the PowerShell tool is followed like Bash: edits, messages and the commit check', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  const posted = await a.ps("gh issue comment 31 --body 'We now send at most 600 requests per minute per API key.'", () => {}, 'https://github.com/acme/app/issues/31#issuecomment-1001\n');
  assert.equal(posted.asked, undefined);
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  const blocked = await a.ps('git add -A; git commit -q -m "throttle"');
  assert.match(blocked.asked ?? '', /src\/limits\.ts:2 /, 'the commit check reads PowerShell commands too');
  // (Get-Content ...) -replace ... | Set-Content ... rewrites the file; here the test does the same.
  const fix = (rel, from, to) => () => writeFileSync(join(ws.repo, rel), readFileSync(join(ws.repo, rel), 'utf8').replace(from, to));
  await a.ps("(Get-Content src/limits.ts) -replace '= 600;', '= 60;' -replace '100 ms', '1000 ms' | Set-Content src/limits.ts", () => { fix('src/limits.ts', '= 600;', '= 60;')(); fix('src/limits.ts', '100 ms', '1000 ms')(); });
  await a.ps("(Get-Content test/gap.test.ts) -replace 'MIN_GAP_MS, 100\\)', 'MIN_GAP_MS, 1000)' | Set-Content test/gap.test.ts", fix('test/gap.test.ts', 'MIN_GAP_MS, 100)', 'MIN_GAP_MS, 1000)'));
  await a.ps("(Get-Content src/lock.ts) -replace 'allows 600 requests', 'allows 60 requests' | Set-Content src/lock.ts", fix('src/lock.ts', 'allows 600 requests', 'allows 60 requests'));
  assert.match(cli(ws, 'why', ws.rec, join(ws.repo, 'src/limits.ts:2')).out, /with a shell command `\(Get-Content src\/limits\.ts\)/);
  const commit = await a.ps('git add -A; git commit -q -m "use the real limit"', () => execFileSync('bash', ['-c', 'git add -A && git commit -q -m "use the real limit"'], { cwd: ws.repo }));
  assert.equal(commit.asked, undefined, commit.asked);
  assert.match(commit.told, /1 message already sent still carries[^\n]*\n  `gh issue comment 31 /);
  assert.equal(errors(ws), '');
});

test('a record about to fill up folds its oldest decisions, and every answer stays the same', async () => {
  // The same work twice: with the usual threshold, and with one so small that the record folds again and
  // again, before the mark and after it. What whatif lists, what the commit check asks, what why says and
  // what reinstating lifts must not change.
  const run = async foldAt => {
    const keys = ['RIPPLE_FOLD_AT', 'RIPPLE_NOW', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE'];
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    // Fixed times, so both runs make the same commits.
    process.env.RIPPLE_NOW = '2026-12-30T12:00:00Z';
    process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = '2026-12-30T12:00:00Z';
    if (foldAt) process.env.RIPPLE_FOLD_AT = String(foldAt); else delete process.env.RIPPLE_FOLD_AT;
    try {
      const ws = workspace();
      // Commits can be signed here, so their hashes differ from run to run.
      const same = text => String(text).replaceAll(ws.rec, 'REC').replaceAll(ws.root, 'ROOT').replace(/\bcommit [0-9a-f]{7}\b/g, 'commit SHA');
      const a = await dayOne(ws);
      await a.say(COMMENT_31, 'https://github.com/acme/app/issues/31#issuecomment-1001\n');
      for (let i = 1; i <= 6; i += 1) await a.write(`src/part${i}.ts`, `export const PART_${i} = ${1000 + i};\n`);
      await a.bash('git add -A && git commit -q -m "first cut"');
      cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');
      await a.write('src/sync.ts', "import { RATE_LIMIT_PER_MIN } from './limits';\nexport const PER_SECOND = Math.floor(RATE_LIMIT_PER_MIN / 60);\n");
      for (let i = 7; i <= 10; i += 1) await a.write(`src/part${i}.ts`, `export const PART_${i} = ${1000 + i};\n`);
      const whatif = cli(ws, 'whatif', ws.rec, 's_1');
      assert.equal(whatif.code, 0, whatif.err);
      const gate = await a.bash('git add -A && git commit -q -m "sync"');
      const why = cli(ws, 'why', ws.rec, join(ws.repo, 'src/limits.ts:2'));
      const back = cli(ws, 'reinstate', ws.rec, 's_1', 'because', 'support corrected themselves: 600 is right');
      assert.equal(back.code, 0, back.err);
      const after = await a.bash('git add -A && git commit -q -m "sync"');
      const record = readFileSync(join(ws.rec, 'record.notes'), 'utf8');
      return {
        ws, record, whatif: same(whatif.out), asked: same(gate.asked), context: same(gate.context),
        why: same(why.out).replace(/ \((the Caveat record's count|from the record's folded history)\)/, ''),
        back: back.out, after: after.asked, errors: errors(ws),
      };
    } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  };
  const plain = await run(0);
  const folded = await run(6);
  assert.ok(!existsSync(join(plain.ws.rec, 'record-1.notes')), 'the usual threshold is far away');
  assert.ok(existsSync(join(folded.ws.rec, 'record-3.notes')), 'the small one folded the record three times or more');
  assert.ok(folded.record.split('\n').filter(l => l.startsWith('decide ')).length <= 6);
  assert.match(folded.record, /"folded":\{"d_1":/, 'the change that first took 600 was folded');
  assert.match(plain.whatif, /src\/limits\.ts:2 /);
  assert.match(plain.whatif, /src\/sync\.ts:2 /);
  assert.match(plain.whatif, /gh issue comment 31 .*: no correction recorded/);
  assert.equal(folded.whatif, plain.whatif);
  assert.match(plain.asked, /src\/sync\.ts:2 /, 'the change made after the mark is going out');
  assert.equal(folded.asked, plain.asked);
  assert.equal(folded.context, plain.context);
  assert.match(plain.why, /rests on 1 source in all/);
  assert.equal(folded.why, plain.why);
  assert.equal(folded.back, plain.back);
  assert.equal(plain.after, undefined, plain.after);
  assert.equal(folded.after, undefined, folded.after);
  assert.equal(plain.errors, '');
  assert.equal(folded.errors, '');
});

test('the record replays without a view at each step, and the runtime reports the same', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.say(COMMENT_31, 'https://github.com/acme/app/issues/31#issuecomment-1001\n');
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  await a.write('src/sync.ts', "import { RATE_LIMIT_PER_MIN } from './limits';\nexport const PER_SECOND = Math.floor(RATE_LIMIT_PER_MIN / 60);\n");
  cli(ws, 'reinstate', ws.rec, 's_1', 'because', 'support corrected themselves');
  const compiled = compile(parseNotes(readFileSync(join(ws.rec, 'record.notes'), 'utf8')));
  const fast = await replayRecord(compiled);
  const plain = await replay(compiled);
  assert.ok(fast.report.decisions.some(series => series.revisions.some(r => r.history.some(h => h.change === 'reopened'))), 'the mark reopened something');
  assert.deepEqual(fast.report, plain.report);
  assert.deepEqual(fast.snapshot, plain.snapshot);
});

test('commands that only read are not snapshotted, and a redirect is always followed', async () => {
  for (const c of ['ls src', 'cat src/limits.ts | grep -n 600', 'cd src && rg -n LIMIT . | head -5', 'git log --oneline -3 && git diff HEAD~1', 'wc -l src/*.ts']) assert.ok(noEdits(c), c);
  for (const c of ['cat a > b', 'grep x a >> b', 'echo $(rm -rf build)', 'ls `rm x`', 'cat <(date)', 'git mv a b', 'sed -i s/600/60/ src/limits.ts', 'npm test', 'ls && rm x', 'find . -delete', 'git show HEAD:README.md > notes.md']) assert.ok(!noEdits(c), c);
  assert.ok(noEdits('Get-ChildItem src | Select-String 600', 'powershell'));
  assert.ok(!noEdits("Get-Content a | Set-Content b", 'powershell'));
  assert.ok(!noEdits('Get-Content a > b', 'powershell'));
  // A git command that writes a file through a redirect is followed (it was skipped as git-only before).
  const ws = workspace();
  const a = await dayOne(ws);
  await a.bash('git add -A && git commit -q -m one');
  await a.bash('git show HEAD:src/limits.ts > src/copy.ts');
  assert.match(cli(ws, 'why', ws.rec, join(ws.repo, 'src/copy.ts:2')).out, /with a shell command `git show HEAD:src\/limits\.ts > src\/copy\.ts`/);
  assert.equal(errors(ws), '');
});

test("which tool servers' tools send: by the first verb in the name, in any spelling, and never a draft", () => {
  for (const t of ['mcp__slack__slack_post_message', 'mcp__slack__slack_reply_to_thread', 'mcp__github__add_issue_comment', 'mcp__notion__notion-create-pages',
    'mcp__mail__sendEmail', 'mcp__gmail__send_draft', 'mcp__linear__create_comment', 'mcp__github__merge_pull_request']) assert.ok(mcpSends(t), t);
  for (const t of ['mcp__github__get_comment', 'mcp__slack__slack_get_channel_history', 'mcp__slack__list_messages', 'mcp__gmail__create_draft',
    'mcp__gmail__update_draft', 'mcp__notion__notion-fetch', 'mcp__db__postgres_query', 'Write', 'mcp__docs__searchPosts']) assert.ok(!mcpSends(t), t);
});

test('a message posted to a channel through a tool server is listed, checked and corrected in that channel', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  const POST = 'mcp__slack__slack_post_message';
  const posted = await a.tool(POST, { channel_id: 'C0123', text: 'Shipped: the client now sends at most 600 requests per minute per API key.' }, { ok: true, channel: 'C0123', ts: '1700000000.000100' });
  assert.equal(posted.asked, undefined);
  // Reading the channel and drafting an email send nothing.
  await a.tool('mcp__slack__slack_get_channel_history', { channel_id: 'C0123', limit: 10 }, { messages: [{ text: 'Shipped: at most 600 requests per minute.' }] });
  await a.tool('mcp__gmail__create_draft', { to: ['ops@example.com'], subject: 'Limits', body: 'We send at most 600 requests per minute per API key.' }, { id: 'r-1' });
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');

  const w = cli(ws, 'whatif', ws.rec, 's_1');
  const out = section(w.out, 'Already went out:');
  assert.match(out, /mcp__slack__slack_post_message .*C0123.*: no correction recorded/);
  assert.doesNotMatch(out, /get_channel_history|create_draft/);

  // Elsewhere, still naming 600: checked like a commit.
  const elsewhere = await a.tool(POST, { channel_id: 'C0999', text: 'FYI the sync sends 600 requests per minute.' }, { ok: true });
  assert.match(elsewhere.asked, /^Ripple: this message carries what was marked wrong:/);
  assert.match(elsewhere.context, /Claude Code asked the user before this message/);
  // In the thread of the first post, naming 600 only to say it was wrong: the correction, sent without a
  // question and recorded as one.
  const fix = await a.tool('mcp__slack__slack_reply_to_thread', { channel_id: 'C0123', thread_ts: '1700000000.000100', text: 'Correction: the limit is 60 requests per minute, not 600.' }, { ok: true });
  assert.equal(fix.asked, undefined, fix.asked);
  assert.match(fix.told, /recorded this as the correction of mcp__slack__slack_post_message/);
  assert.match(section(cli(ws, 'whatif', ws.rec, 's_1').out, 'Already went out:'), /C0123.*: corrected by mcp__slack__slack_reply_to_thread/);
  assert.equal(errors(ws), '');
});

test('an email and a page sent through tool servers with other spellings are listed, corrected by recipient, or marked handled', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.tool('mcp__mail__sendEmail', { to: ['ops@example.com', 'Lead@Example.com'], subject: 'Rate limit', body: 'The client now sends at most 600 requests per minute per API key.' }, { id: 'm-1', threadId: 't-1' });
  await a.tool('mcp__notion__notion-create-pages', { parent: { page_id: 'abc123' }, pages: [{ properties: { title: 'Sync limits' }, content: 'Sync sends at most 600 requests per minute per API key.' }] }, { pages: [{ id: 'p-1', url: 'https://www.notion.so/p-1' }] });
  cli(ws, 'withdraw', ws.rec, 's_1', '600', 'because', 'support says the limit is 60');
  const out = section(cli(ws, 'whatif', ws.rec, 's_1').out, 'Already went out:');
  assert.match(out, /mcp__mail__sendEmail .*: no correction recorded/);
  assert.match(out, /mcp__notion__notion-create-pages .*: no correction recorded/);

  // The same recipients, in another order and case: the same place.
  const fix = await a.tool('mcp__mail__sendEmail', { to: ['lead@example.com', 'ops@example.com'], subject: 'Correction: rate limit', body: 'Correction: the limit is 60 requests per minute, not 600.' }, { id: 'm-2' }, true);
  assert.match(fix.told, /recorded this as the correction of mcp__mail__sendEmail/);
  assert.match(fix.told, /1 message already sent still carries[^\n]*\n  mcp__notion__notion-create-pages/);
  const h = cli(ws, 'handled', ws.rec, 'notion', 'because', 'the page was edited by hand');
  assert.equal(h.code, 0, h.err);
  assert.doesNotMatch(cli(ws, 'brief', ws.rec).out, /already sent/);
  assert.equal(errors(ws), '');
});

test('marks: durations, times of day and estimates, but not timestamps or longer numbers', () => {
  const [line] = marksByLine('The sync starts at 02:00 UTC and takes about 50 minutes, so it is done by 3:00; retry after 1.5 h.');
  for (const m of ['t:02:00', 't:03:00', 'a:50 min', 'a:~50', 'a:1.5 h']) assert.ok(line.has(m), m);
  const [stamp] = marksByLine("assert.equal(at, '2026-12-27T12:55:00.000Z'); // 100 ms, 3600 s");
  assert.ok(![...stamp].some(m => m.startsWith('t:')), 'a timestamp is not a time of day');
  assert.ok(!stamp.has('a:100 ms') && !stamp.has('a:3600 s') && stamp.has('n:100') && stamp.has('n:3600'), 'longer numbers stay plain numbers');
});

test('a message that carries only an amount worked out from the value is listed and reminded; lines sharing only amounts never stop a commit', async () => {
  const ws = workspace();
  const a = await dayOne(ws);
  await a.write('docs/ops.md', 'At 600 requests per minute, a full sync of 30,000 invoices takes about 50 minutes. It starts at 02:00 UTC.\n');
  await a.bash('git add -A && git commit -q -m "day one"');
  // A later session works out a time from the runbook's estimate, writes it down and tells finance.
  const b = agent(ws, 'session-two');
  await b.start();
  await b.read('docs/ops.md');
  await b.write('docs/finance.md', 'Invoices are in the ledger by 03:00 UTC: the sync starts at 02:00 UTC and takes about 50 minutes.\n');
  await b.say('gh issue comment 34 --body "Scheduled: the sync starts at 02:00 UTC and takes about 50 minutes, so invoices are in by 03:00 UTC."', 'https://github.com/acme/app/issues/34#issuecomment-2001\n');
  cli(ws, 'withdraw', ws.rec, 'docs.example.com/limits', '600', 'because', 'support says the limit is 60');

  const w = cli(ws, 'whatif', ws.rec, 's_1', '600');
  assert.equal(w.code, 0, w.err);
  assert.match(section(w.out, 'Lines that share only a duration, a time of day or an estimate'), /docs\/finance\.md:1 /);
  assert.doesNotMatch(section(w.out, 'Lines that state it'), /finance\.md/);
  assert.match(section(w.out, 'Already went out:'), /gh issue comment 34 .*: no correction recorded/);

  await fixAll(b);
  await b.write('docs/ops.md', 'At 60 requests per minute, a full sync of 30,000 invoices takes about 8 hours 20 minutes. It starts at 02:00 UTC.\n');
  const commit = await b.bash('git add -A && git commit -q -m "use the real limit"');
  assert.equal(commit.asked, undefined, 'a line that shares only an amount does not stop the commit');
  assert.match(commit.told, /message already sent still carries what was marked wrong[^\n]*\n  `gh issue comment 34 /);
  const after = cli(ws, 'whatif', ws.rec, 's_1', '600');
  assert.match(section(after.out, 'Lines that share only a duration, a time of day or an estimate'), /docs\/finance\.md:1 /, 'still listed: it still says 50 minutes');
  assert.equal(errors(ws), '');
});

test('the repository is read from its files the way git finds it, and anything unusual is left to git', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ripple-repo-')));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
  const main = join(tmp, 'main');
  mkdirSync(join(main, 'src', 'deep'), { recursive: true });
  g(main, 'init', '-q', '-b', 'main');
  g(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(main, 'worktree', 'add', '-q', join(tmp, 'linked'), '-b', 'linked');
  mkdirSync(join(tmp, 'linked', 'sub'));
  g(tmp, 'init', '-q', '--separate-git-dir', join(tmp, 'store.git'), join(tmp, 'apart'));
  for (const dir of [main, join(main, 'src', 'deep'), join(tmp, 'linked', 'sub'), join(tmp, 'apart')]) {
    const found = findRepository(dir, env);
    assert.ok(found, dir);
    assert.equal(realpathSync(found.top), realpathSync(g(dir, 'rev-parse', '--show-toplevel')), dir);
    assert.equal(realpathSync(found.common), realpathSync(resolve(dir, g(dir, 'rev-parse', '--git-common-dir'))), dir);
  }
  const none = join(tmp, 'none');
  mkdirSync(none);
  assert.throws(() => g(none, 'rev-parse', '--show-toplevel'), 'the temp folder is in no repository');
  assert.ok(!findRepository(none, env), 'no repository: null, or undefined where git must say');
  // Left to git: variables or settings that move the repository, a folder inside .git, a bare repository.
  assert.equal(findRepository(main, { ...env, GIT_DIR: join(main, '.git') }), undefined);
  assert.equal(findRepository(main, { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: tmp }), undefined);
  assert.ok(findRepository(main, { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.interactive', GIT_CONFIG_VALUE_0: 'false' }), 'other settings change nothing');
  assert.equal(findRepository(join(main, '.git', 'refs'), env), undefined);
  g(tmp, 'init', '-q', '--bare', join(tmp, 'bare.git'));
  assert.equal(findRepository(join(tmp, 'bare.git'), env), undefined);
  g(join(tmp, 'apart'), 'config', 'core.worktree', join(tmp, 'apart'));
  assert.equal(findRepository(join(tmp, 'apart'), env), undefined);
});
