#!/usr/bin/env node
// The plugin's hook. Claude Code runs it on SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and
// PostToolUseFailure, with the event as JSON on stdin. It keeps one record per repository in the
// plugin's data folder (never in the repository), names the memory files Claude Code loads at session
// start so that ripple follows edits to them, and hands the event to ripple.mjs. It never stops the
// agent's work: a failure is one line on stderr and in errors.log beside the record.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRepository } from './repository.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = dirname(dirname(SCRIPT));

const home = path => (path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
const json = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const git = (args, cwd) => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch { return ''; }
};
// One spelling for one folder: links resolved, letter case as on disk (Windows folders ignore case).
const canonical = path => { try { return realpathSync.native(path); } catch { return resolve(path); } };

// The repository's main folder: every worktree and subfolder of one repository shares one record.
// Read from the repository's files when they are ordinary; git is asked only otherwise.
export function repositoryOf(dir, env = process.env) {
  const found = findRepository(dir, env);
  if (found === null) return null;
  if (found) return canonical(basename(found.common) === '.git' ? dirname(found.common) : found.top);
  const common = git(['rev-parse', '--git-common-dir'], dir);
  if (!common) return null;
  const full = resolve(dir, common);
  return canonical(basename(full) === '.git' ? dirname(full) : git(['rev-parse', '--show-toplevel'], dir) || dir);
}

// The session's project folder (where it started; a cd later does not move it), its repository's main
// folder, and the folder the event came from. Worked out once per event.
export function placeOf(input, env = process.env) {
  const cwd = resolve(input?.cwd || process.cwd());
  const start = resolve(env.CLAUDE_PROJECT_DIR || cwd);
  return { cwd, start, repo: repositoryOf(start, env) ?? canonical(start) };
}

// The plugin's data folder, which Claude Code keeps across updates (or CAVEAT_RIPPLE_DATA when set).
export function dataDir(env = process.env) {
  const chosen = env.CAVEAT_RIPPLE_DATA || env.CLAUDE_PLUGIN_DATA;
  return chosen ? resolve(home(chosen)) : join(homedir(), '.caveat-ripple');
}

// Where this project's record is kept: in the data folder, under the repository's name and a hash of
// its path.
export function recordDir(place, env = process.env) {
  const data = dataDir(env);
  const name = basename(place.repo).replace(/[^\w.-]/g, '-').slice(0, 40) || 'folder';
  return join(data, 'records', `${name}-${createHash('sha256').update(place.repo.replace(/\\/g, '/')).digest('hex').slice(0, 12)}`);
}

// Claude Code names a project's folder under ~/.claude/projects/ from the project's path, every
// character other than a letter or digit turned into "-" (Claude Code 2.1.358).
export const folderName = path => path.replace(/[^a-zA-Z0-9]/g, '-');

// This project's auto memory folder, or null when auto memory is off. The same rules as the memory
// lineage add-on: an override, the off switch, the settings a hook can read (local, project, user),
// a custom folder, then the folder Claude Code names after the repository.
export function memoryFolder(input, place, env = process.env) {
  if (env.CAVEAT_RIPPLE_MEMORY_DIR) return resolve(home(env.CAVEAT_RIPPLE_MEMORY_DIR));
  if (/^(1|true|yes)$/i.test(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? '')) return null;
  const config = resolve(home(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')));
  const { cwd, start, repo } = place;
  const files = [...new Set([start, repo])].flatMap(dir => [join(dir, '.claude', 'settings.local.json'), join(dir, '.claude', 'settings.json')]);
  let enabled;
  let custom;
  for (const settings of [...files, join(config, 'settings.json')].map(json)) {
    if (!settings || typeof settings !== 'object') continue;
    if (enabled === undefined && typeof settings.autoMemoryEnabled === 'boolean') enabled = settings.autoMemoryEnabled;
    if (custom === undefined && typeof settings.autoMemoryDirectory === 'string') custom = settings.autoMemoryDirectory;
  }
  if (enabled === false) return null;
  if (custom && (custom.startsWith('~/') || isAbsolute(custom))) return resolve(home(custom));
  const projects = join(config, 'projects');
  if (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME) return join(projects, env.CLAUDE_CODE_PROJECT_DIR_NAME, 'memory');
  const transcripts = input?.transcript_path ? dirname(resolve(input.transcript_path)) : null;
  if (transcripts && dirname(transcripts) === projects && ![cwd, start, repo].some(dir => folderName(dir) === basename(transcripts))) return join(transcripts, 'memory');
  return join(projects, folderName(repo), 'memory');
}

// The memory files Claude Code loads at session start, beside the repository's CLAUDE.md and AGENTS.md
// that ripple reads anyway: the user's CLAUDE.md, the project's .claude/CLAUDE.md and CLAUDE.local.md,
// and the auto memory index. Files that do not exist are skipped.
export function loadList(input, place, env = process.env) {
  const config = resolve(home(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')));
  const memory = memoryFolder(input, place, env);
  return [join(config, 'CLAUDE.md'), join(place.repo, '.claude', 'CLAUDE.md'), join(place.repo, 'CLAUDE.local.md'), ...(memory ? [join(memory, 'MEMORY.md')] : [])];
}

const quoted = path => {
  const p = path.replace(/\\/g, '/');
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
};
function missing(error) {
  return error?.code === 'ERR_MODULE_NOT_FOUND' && /caveat-lang/.test(String(error.message))
    ? `Caveat ripple is off: its runtime (caveat-lang 2.1.0) is not installed beside it. To turn it on, run once: cd ${quoted(ROOT)} && npm ci --ignore-scripts`
    : `Caveat ripple is off: it could not start (${String(error?.message ?? error).split('\n')[0].slice(0, 200)}).`;
}

// One event. ripple.mjs prints what Claude Code should read, and notes its own failures.
async function run(text, env = process.env) {
  let input;
  try { input = JSON.parse(text); } catch { return; }
  if (!input || typeof input !== 'object') return;
  // Each hook call is a new process: where Node can (22.1 and later), ripple's compiled code is kept in
  // the data folder for the next call.
  try { nodeModule.enableCompileCache?.(join(dataDir(env), 'compile-cache')); } catch { /* the cache is optional */ }
  let ripple;
  try { ripple = await import('./ripple.mjs'); } catch (error) {
    if (input.hook_event_name === 'SessionStart') process.stdout.write(`${JSON.stringify({ systemMessage: missing(error) })}\n`);
    return;
  }
  const place = placeOf(input, env);
  const load = loadList(input, place, env).flatMap(file => ['--load', file]);
  await ripple.main(['hook', '--record', recordDir(place, env), ...load], () => text);
}

const startedHere = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SCRIPT);
if (startedHere) {
  let text = '';
  try { text = readFileSync(0, 'utf8'); } catch { /* no event */ }
  try { await run(text); } catch (error) { console.error(`caveat ripple: ${error?.message ?? error}`); }
  process.exitCode = 0;
}
