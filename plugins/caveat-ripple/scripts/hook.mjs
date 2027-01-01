#!/usr/bin/env node
// The plugin's hook. Claude Code runs it on SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and
// PostToolUseFailure and optionally checks Stop, with the event as JSON on stdin. It keeps one record per repository in the
// plugin's data folder (never in the repository), names the memory files Claude Code loads at session
// start so that ripple follows edits to them, and hands tracking events to ripple.mjs.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

// The launcher's environment selects a trusted local CLI and receipt. Never
// run a command from a project file or infer approval from the receipt.
function checkReceipt(place, env, uncovered) {
  const { CAVEAT_RIPPLE_CLI: cli, CAVEAT_RIPPLE_RECEIPT: file, CAVEAT_RIPPLE_APPROVED_SCOPE: scope } = env;
  if (!isAbsolute(cli || '') || !isAbsolute(file || '')) {
    return 'Set CAVEAT_RIPPLE_CLI and CAVEAT_RIPPLE_RECEIPT to absolute paths in the trusted launcher.';
  }
  if (scope && !/^[0-9a-f]{64}$/.test(scope)) return 'The separately approved scope is invalid.';
  const { CAVEAT_RIPPLE_LEDGER: ledger, CAVEAT_RIPPLE_FACT: fact } = env;
  if ((ledger !== undefined || fact !== undefined) && (!isAbsolute(ledger || '') || !/^[a-z][a-z0-9_]{0,47}$/.test(fact || ''))) {
    return 'Supply an absolute CAVEAT_RIPPLE_LEDGER path together with a CAVEAT_RIPPLE_FACT ID.';
  }
  const invalid = 'Completion could not be verified. Check the local CLI and receipt with completion check.';
  try {
    const args = [cli, 'completion', 'check', file, ...(scope ? ['--approved', scope] : []),
      ...(ledger ? ['--ledger', ledger, '--fact', fact] : []), '--json'];
    const result = spawnSync(process.execPath, args, {
      cwd: dirname(cli), encoding: 'utf8', windowsHide: true, timeout: 40_000, maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error || result.signal || ![0, 1].includes(result.status)) return invalid;
    const report = JSON.parse(result.stdout);
    if (result.status === 1 && report.status === 'held') return 'Completion held. Obtain separate reviewer approval for this exact delivery.';
    if (result.status === 1 && report.status === 'reopened') {
      const changed = ['source', 'suite', 'artifact', 'runtime'].filter(name =>
        report.receipt?.[name + 'Sha256'] !== report.observed?.[name + 'Sha256']);
      const ids = report.reconsideration?.affected ?? [];
      const redo = ids.length ? ` Revisit decisions ${ids.slice(0, 10).join(', ')}${ids.length > 10 ? ' and others' : ''}.` : '';
      return `Completion reopened. Recheck ${changed.join(', ') || 'required scenarios and the delivered file'} against the reviewed receipt.${redo}`;
    }
    if (result.status !== 0 || report.status !== 'ready' || !scope || report.approved !== scope ||
        report.receipt?.scope !== scope || report.strict !== true ||
        !Array.isArray(report.problems) || report.problems.length !== 0) return invalid;
    // Repository records are shared by worktrees. Delivery receipts are not.
    const path = relative(realpathSync.native(place.start), realpathSync.native(report.receipt.program));
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return 'The checked program belongs to another project or worktree.';
    return uncovered(report.receipt.program);
  } catch { return invalid; }
}

async function stop(input, env) {
  const checking = ['RECEIPT', 'APPROVED_SCOPE', 'LEDGER', 'FACT'].some(key => env['CAVEAT_RIPPLE_' + key] !== undefined);
  if (!checking && env.CAVEAT_RIPPLE_STOP !== '1') return;
  const warnings = [];
  try {
    const place = placeOf(input, env);
    const ripple = await import('./ripple.mjs');
    const ctx = { dir: recordDir(place, env) };
    if (checking) warnings.push(checkReceipt(place, env, program =>
      ripple.uncoveredEdits(ctx, String(input.session_id ?? 'unknown'), place.start, program)));
    warnings.push(await ripple.pendingReview(ctx));
  } catch { warnings.push('Ripple could not check pending corrections. Review the local record.'); }
  const details = warnings.filter(Boolean).join(' ');
  if (!details) return;
  const reason = `Ripple: ${details} Fix the issue or report the outstanding check explicitly. Do not claim completion.`;
  // A second continuation can cause a loop. Recheck but only warn the user on retry.
  const feedback = input.stop_hook_active === false ? { decision: 'block', reason } : { systemMessage: reason };
  process.stdout.write(`${JSON.stringify(feedback)}\n`);
}

// One event. ripple.mjs prints what Claude Code should read, and notes its own failures.
async function run(text, env = process.env) {
  let input;
  try { input = JSON.parse(text); } catch { return; }
  if (!input || typeof input !== 'object') return;
  if (input.hook_event_name === 'Stop') return stop(input, env);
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
