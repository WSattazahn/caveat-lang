// Tests for the plugin's launcher. Each test runs scripts/hook.mjs as its own process, the way Claude
// Code runs a plugin hook, with HOME, CLAUDE_CONFIG_DIR and CLAUDE_PLUGIN_DATA inside a temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nodeModule from 'node:module';
import { folderName } from '../scripts/hook.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = join(ROOT, 'scripts', 'hook.mjs');

function setup() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ripple-plugin-')));
  const repo = join(tmp, 'app');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: tmp } });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), '# app\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  // The Claude Code session running these tests may have its own settings in the environment; drop them.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE_CODE_|^CLAUDE_PROJECT_DIR$|^CAVEAT_RIPPLE_/.test(k)));
  Object.assign(env, { HOME: tmp, USERPROFILE: tmp, CLAUDE_CONFIG_DIR: join(tmp, '.claude'), CLAUDE_PLUGIN_DATA: join(tmp, 'data'), CLAUDE_PROJECT_DIR: repo });
  let n = 0;
  // Claude Code sets CLAUDE_PROJECT_DIR to the folder the session started in.
  const fire = (event, extra = {}, cwd = repo, hook = HOOK, more = {}) => {
    const input = JSON.stringify({ session_id: 'session-1', transcript_path: '', cwd, permission_mode: 'default', hook_event_name: event, ...extra });
    const r = spawnSync(process.execPath, [hook], { input, encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: cwd, ...more } });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
  };
  const tool = (name, input, response, run = () => {}) => {
    const id = `t${++n}`;
    const pre = fire('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id }).out;
    if (pre?.hookSpecificOutput?.permissionDecision === 'ask') return { asked: pre.hookSpecificOutput.permissionDecisionReason };
    run();
    return { told: fire('PostToolUse', { tool_name: name, tool_input: input, tool_use_id: id, tool_response: response }).out?.hookSpecificOutput?.additionalContext ?? '' };
  };
  const records = () => (existsSync(join(tmp, 'data', 'records')) ? readdirSync(join(tmp, 'data', 'records')) : []);
  return { tmp, repo, git, env, fire, tool, records };
}

test('the hooks file runs the launcher on every event ripple uses, for the tools it follows', () => {
  const { hooks } = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const entries of Object.values(hooks)) for (const h of entries.flatMap(e => e.hooks)) assert.equal(h.command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs"');
  const pre = new RegExp(`^(${hooks.PreToolUse[0].matcher})$`);
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'Agent', 'mcp__slack__slack_post_message']) assert.ok(pre.test(t), t);
  assert.equal(hooks.PostToolUse[0].matcher, '*');
});

test('Stop is opt-in, takes paths only from the launcher and warns rather than looping on a retry', () => {
  const p = setup();
  const input = { stop_hook_active: false };
  const marker = join(p.tmp, 'unexpected.txt');
  const script = join(p.repo, 'command.mjs');
  writeFileSync(script, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'unexpected');`);
  const fakeEnv = { CAVEAT_RIPPLE_CLI: script, CAVEAT_RIPPLE_RECEIPT: join(p.tmp, 'receipt.json') };
  mkdirSync(join(p.repo, '.claude'));
  writeFileSync(join(p.repo, '.claude', 'settings.json'), JSON.stringify({ env: fakeEnv }));
  assert.equal(p.fire('Stop', { ...input, ...fakeEnv }).out, null);
  assert.deepEqual(p.records(), []);
  const bad = { ...fakeEnv, CAVEAT_RIPPLE_CLI: './command.mjs' };
  assert.equal(p.fire('Stop', input, p.repo, HOOK, bad).out.decision, 'block');
  assert.equal(existsSync(marker), false);
  for (const extra of [{ stop_hook_active: true }, {}]) {
    const warning = p.fire('Stop', extra, p.repo, HOOK, bad).out;
    assert.equal(warning.decision, undefined);
    assert.match(warning.systemMessage, /absolute paths/);
  }
});

function delivery() {
  const p = setup();
  const kit = join(ROOT, '..', '..', 'kit');
  const cli = join(kit, 'bin', 'caveat.mjs');
  const source = join(p.repo, 'umbrella.cav');
  const artifact = join(p.tmp, 'file & result.bin');
  const receipt = join(p.tmp, 'scope & receipt.json');
  for (const name of ['umbrella.cav', 'umbrella.scenarios.json']) cpSync(join(kit, 'templates', name), join(p.repo, name));
  writeFileSync(artifact, 'reviewed');
  const proposal = execFileSync(process.execPath, [cli, 'completion', 'propose', source, artifact, 'U01', 'U02'], { encoding: 'utf8' });
  writeFileSync(receipt, proposal);
  const config = { CAVEAT_RIPPLE_CLI: cli, CAVEAT_RIPPLE_RECEIPT: receipt };
  return { p, config, proposal, source, receipt, artifact };
}

test('Stop rechecks the delivered bytes and reports only the decisions affected by a changed input', () => {
  const { p, config, proposal, source, receipt, artifact } = delivery();
  const stop = (more, active = false) => p.fire('Stop', { stop_hook_active: active }, p.repo, HOOK, { ...config, ...more }).out;
  assert.match(stop({}).reason, /held/);
  assert.match(stop({ CAVEAT_RIPPLE_APPROVED_SCOPE: '0'.repeat(64) }).reason, /held/);
  config.CAVEAT_RIPPLE_APPROVED_SCOPE = JSON.parse(proposal).scope; // Stand in for the reviewer.
  assert.equal(stop({}), null);
  assert.match(stop({ CLAUDE_PROJECT_DIR: join(p.repo, 'src') }).reason, /another project/);
  assert.match(stop({ CAVEAT_RIPPLE_RECEIPT: join(p.tmp, 'absent.json') }).reason, /could not be verified/);
  const ledger = join(p.tmp, 'ledger.json');
  writeFileSync(ledger, JSON.stringify([
    { kind: 'fact', id: 'tests', text: 'Checked' },
    { kind: 'decision', id: 'accept', text: 'Accept', because: ['tests'] },
    { kind: 'decision', id: 'report', text: 'Report', because: ['accept'] },
    { kind: 'fact', id: 'docs', text: 'Documentation reviewed' },
    { kind: 'decision', id: 'print_manual', text: 'Print', because: ['docs'] },
  ]));
  config.CAVEAT_RIPPLE_LEDGER = ledger;
  assert.match(stop({}).reason, /CAVEAT_RIPPLE_FACT/);
  config.CAVEAT_RIPPLE_FACT = 'tests';
  writeFileSync(artifact, 'changed');
  const blocked = stop({});
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /reopened.*artifact.*accept, report/);
  assert.doesNotMatch(blocked.reason, /print_manual/);
  assert.match(stop({}, true).systemMessage, /reopened/);
  writeFileSync(artifact, 'reviewed');
  assert.equal(stop({}, true), null);
  writeFileSync(source, readFileSync(source, 'utf8') + '\n');
  assert.match(stop({}).reason, /reopened.*source/);
  assert.equal(readFileSync(receipt, 'utf8'), proposal);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).length, 5);
});

test('Stop does not extend a passing receipt to another program or sibling suite edited this session', () => {
  const { p, config, proposal } = delivery();
  Object.assign(p.env, config, { CAVEAT_RIPPLE_APPROVED_SCOPE: JSON.parse(proposal).scope });
  const stop = (sid = 'session-1') => p.fire('Stop', { stop_hook_active: false, session_id: sid }).out;
  const write = (file, text) => p.tool('Write', { file_path: file, content: text }, { filePath: file }, () => writeFileSync(file, text));
  const other = join(p.repo, 'src', 'b.cav');
  const suite = join(p.repo, 'src', 'b.scenarios.json');
  writeFileSync(other, 'x');
  writeFileSync(suite, '{}');
  p.git('add', 'src');
  p.git('commit', '-q', '-m', 'another program');
  write(other, 'x');
  write(join(p.repo, 'README.md'), 'edited docs');
  write(join(p.repo, 'raw.scenarios.json'), '{}'); // no corresponding program
  assert.equal(stop(), null);
  write(other, 'y');
  const warning = stop();
  assert.equal(warning.decision, 'block');
  assert.match(warning.reason, /covers only .*umbrella.cav.*src\/b\.cav/);
  assert.doesNotMatch(warning.reason, /README|raw\.scenarios/);
  assert.equal(stop('another-session'), null);
  writeFileSync(other, 'x'); // Reverted outside the hooks.
  assert.equal(stop(), null);
  write(suite, '[]');
  assert.match(stop().reason, /src\/b\.scenarios\.json/);
  write(suite, '{}');
  assert.equal(stop(), null);
  p.tool('PowerShell', { command: 'Remove-Item -LiteralPath src/b.cav' }, {}, () => unlinkSync(other));
  assert.match(stop().reason, /src\/b\.cav/);
  writeFileSync(other, 'x');
  assert.equal(stop(), null);
  const second = join(p.tmp, 'worktree');
  p.git('worktree', 'add', '-q', second, '-b', 'sibling');
  const file = join(second, 'src', 'b.cav');
  const fields = { tool_use_id: 'linked', tool_name: 'Write', tool_input: { file_path: file, content: 'z' } };
  p.fire('PreToolUse', fields, second);
  writeFileSync(file, 'z');
  p.fire('PostToolUse', { ...fields, tool_response: { filePath: file } }, second);
  assert.equal(stop(), null);
});

test('Stop reads the live files for prior withdrawals even when no delivery is configured', () => {
  const p = setup();
  const stop = () => p.fire('Stop', { stop_hook_active: false }, p.repo, HOOK, { CAVEAT_RIPPLE_STOP: '1' }).out;
  assert.equal(stop(), null);
  p.fire('SessionStart', { source: 'startup' });
  const page = 'https://docs.example.com/limits';
  p.tool('WebFetch', { url: page, prompt: 'limit?' }, { result: 'The Example API allows 600 requests per minute per API key.', code: 200, url: page });
  const file = join(p.repo, 'src', 'limits.ts');
  const content = 'export const RATE_LIMIT_PER_MIN = 600; // requests per minute per API key\n';
  p.tool('Write', { file_path: file, content }, { type: 'create', filePath: file, content }, () => writeFileSync(file, content));
  const record = join(p.tmp, 'data', 'records', p.records()[0]);
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'ripple.mjs'), 'withdraw', record, 's_1', '600', 'because', 'support says 60'], { env: p.env });
  const warning = stop();
  assert.equal(warning.decision, 'block');
  assert.match(warning.reason, /Review 1 line linked to withdrawn evidence.*s_1/);
  assert.doesNotMatch(warning.reason, /RATE_LIMIT_PER_MIN/);
  writeFileSync(file, content.replace('600', '60'));
  assert.equal(stop(), null);
});

test('the manifest, package.json and the lockfile agree, so a marketplace install gets the runtime the launcher names', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.name, 'caveat-ripple');
  assert.equal(manifest.version, pkg.version);
  // Claude Code installs a copied plugin's packages only from a lockfile of version 2 or 3 that lists the
  // same dependencies as package.json, each a registry package pinned to an exact version, with no overrides.
  assert.ok([2, 3].includes(lock.lockfileVersion), `lockfileVersion ${lock.lockfileVersion}`);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.equal(pkg.overrides, undefined);
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, name);
    const entry = lock.packages[`node_modules/${name}`];
    assert.equal(entry?.version, version, name);
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, name);
    assert.ok(entry.integrity, name);
  }
  // The launcher's message for a missing runtime names the version package.json pins.
  assert.ok(readFileSync(HOOK, 'utf8').includes(`(caveat-lang ${pkg.dependencies['caveat-lang']})`));
  // In this repository, its marketplace lists this folder under the manifest's name.
  const market = join(ROOT, '..', '..', '.claude-plugin', 'marketplace.json');
  if (existsSync(market)) {
    const entry = JSON.parse(readFileSync(market, 'utf8')).plugins.find(p => p.name === manifest.name);
    assert.equal(entry?.source, './plugins/caveat-ripple');
  }
});

test('one record per repository, in the data folder, whichever folder or worktree the session is in', () => {
  const p = setup();
  p.fire('SessionStart', { source: 'startup' });
  p.fire('SessionStart', { source: 'startup' }, join(p.repo, 'src'));
  p.git('worktree', 'add', '-q', join(p.tmp, 'app-fix'), '-b', 'fix');
  p.fire('SessionStart', { source: 'startup' }, join(p.tmp, 'app-fix'));
  assert.deepEqual(p.records().map(r => r.replace(/-[0-9a-f]{12}$/, '-HASH')), ['app-HASH']);
  assert.equal(p.git('status', '--porcelain'), '', 'nothing is written into the repository');
  // CAVEAT_RIPPLE_DATA keeps the records somewhere else, for instance to keep them when the plugin is
  // installed another way (each way has its own data folder).
  const elsewhere = join(p.tmp, 'kept');
  p.fire('SessionStart', { source: 'startup' }, join(p.repo, 'src'), HOOK, { CAVEAT_RIPPLE_DATA: elsewhere });
  assert.deepEqual(readdirSync(join(elsewhere, 'records')), p.records());
});

test('reading and editing a file start no git process: the repository is read from its files', { skip: process.platform === 'win32' }, () => {
  const p = setup();
  const bin = join(p.tmp, 'bin');
  mkdirSync(bin);
  const log = join(p.tmp, 'git-calls.log');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const path = `${bin}:${p.env.PATH}`;
  const file = join(p.repo, 'src', 'limits.ts');
  writeFileSync(file, 'export const LIMIT = 600;\n');
  p.fire('SessionStart', { source: 'startup' });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const before = calls();
  p.fire('PostToolUse', { tool_name: 'Read', tool_input: { file_path: file }, tool_use_id: 'r1', tool_response: { type: 'text', file: { filePath: file, content: 'export const LIMIT = 600;\n' } } }, p.repo, HOOK, { PATH: path });
  p.fire('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file, old_string: '600', new_string: '60' }, tool_use_id: 'e1' }, p.repo, HOOK, { PATH: path });
  writeFileSync(file, 'export const LIMIT = 60;\n');
  p.fire('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file, old_string: '600', new_string: '60' }, tool_use_id: 'e1', tool_response: { filePath: file } }, join(p.repo, 'src'), HOOK, { PATH: path });
  assert.equal(calls().slice(before.length), '');
  // The shim does see git when ripple needs it: a shell command is checked against git status.
  p.fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'sed -i s/60/61/ src/limits.ts' }, tool_use_id: 'b1' }, p.repo, HOOK, { PATH: path });
  assert.match(calls(), /^status /m);
});

test("ripple's compiled code is kept in the data folder for the next hook call, where Node can", { skip: !nodeModule.enableCompileCache }, () => {
  const p = setup();
  p.fire('SessionStart', { source: 'startup' });
  assert.ok(readdirSync(join(p.tmp, 'data', 'compile-cache')).length > 0);
});

test('a session through the plugin: a change is linked to the page it took from, and a commit carrying it is checked', () => {
  const p = setup();
  const brief = p.fire('SessionStart', { source: 'startup' }).out.hookSpecificOutput.additionalContext;
  const [, command] = /run: (node \S+ whatif \S+)/.exec(brief) ?? [];
  assert.ok(command, brief);
  const page = 'https://docs.example.com/limits';
  p.tool('WebFetch', { url: page, prompt: 'limit?' }, { result: 'The Example API allows 600 requests per minute per API key.', code: 200, url: page });
  const file = join(p.repo, 'src', 'limits.ts');
  const content = 'export const RATE_LIMIT_PER_MIN = 600; // requests per minute per API key\n';
  p.tool('Write', { file_path: file, content }, { type: 'create', filePath: file, content }, () => writeFileSync(file, content));
  // The command the brief gave, with withdraw in place of whatif.
  const [script, record] = command.split(' ').slice(1, 4).filter((_, i) => i !== 1);
  const marked = spawnSync(process.execPath, [script, 'withdraw', record, 's_1', '600', 'because', 'support says 60'], { encoding: 'utf8', env: p.env });
  assert.equal(marked.status, 0, marked.stderr);
  assert.match(marked.stdout, /src\/limits\.ts:1 /);
  const commit = p.tool('Bash', { command: 'git add -A && git commit -q -m limits' }, { stdout: '', stderr: '' });
  assert.match(commit.asked ?? '', /^Ripple: this commit carries what was marked wrong:[\s\S]*src\/limits\.ts:1 /);
  assert.equal(existsSync(join(record, 'errors.log')), false);
});

test("the memory index Claude Code loads is a source, so a value copied from it is followed", () => {
  const p = setup();
  const memory = join(p.tmp, '.claude', 'projects', folderName(p.repo), 'memory');
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, 'MEMORY.md'), '- The vendor allows 600 requests per minute per API key (from their docs).\n');
  p.fire('SessionStart', { source: 'startup' });
  const file = join(p.repo, 'src', 'limits.ts');
  const content = 'export const RATE_LIMIT_PER_MIN = 600; // requests per minute per API key\n';
  p.tool('Write', { file_path: file, content }, { type: 'create', filePath: file, content }, () => writeFileSync(file, content));
  const [record] = p.records();
  const script = join(ROOT, 'scripts', 'ripple.mjs');
  const dir = join(p.tmp, 'data', 'records', record);
  // Search the full description because the sources display clips long memory paths on Windows.
  const sources = spawnSync(process.execPath, [script, 'sources', dir, 'MEMORY.md as loaded at the start of session'], { encoding: 'utf8', env: p.env });
  assert.equal(sources.status, 0, sources.stderr);
  assert.match(sources.stdout, /s_1:/);
  const w = spawnSync(process.execPath, [script, 'whatif', dir, 'MEMORY.md', '600'], { encoding: 'utf8', env: p.env });
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /src\/limits\.ts:1 /);
});

test('without its runtime the plugin says how to turn it on at session start, and stays quiet otherwise', () => {
  const p = setup();
  const bare = join(p.tmp, 'bare-plugin');
  cpSync(join(ROOT, 'scripts'), join(bare, 'scripts'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(bare, 'package.json'));
  const start = p.fire('SessionStart', { source: 'startup' }, p.repo, join(bare, 'scripts', 'hook.mjs'));
  assert.match(start.out.systemMessage, /^Caveat ripple is off: its runtime \(caveat-lang 2\.1\.0\) is not installed beside it\. To turn it on, run once: cd \S+bare-plugin && npm ci --ignore-scripts$/);
  const pre = p.fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, tool_use_id: 'x1' }, p.repo, join(bare, 'scripts', 'hook.mjs'));
  assert.equal(pre.out, null);
  assert.deepEqual(p.records(), []);
});
