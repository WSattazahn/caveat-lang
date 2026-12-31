// repository.mjs: which git repository holds a folder, worked out from the files git itself reads,
// without starting git. The hook asks this on every event, and on Windows each git process costs
// tens of milliseconds. Anything out of the ordinary is left to git: variables that move the
// repository (GIT_DIR and the like), a folder inside a .git folder, a bare repository, a config that
// sets a worktree or includes another file, a .git that cannot be read, or another drive or file
// system on the way up (where git stops looking). No dependencies, so the plugin's launcher can use it
// before the Caveat runtime is loaded.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const MOVERS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'];
// Settings given in variables (git -c, or GIT_CONFIG_COUNT with GIT_CONFIG_KEY_n) that could move it.
const MOVING = /(^|['\s])(core\.(worktree|bare)|include(if)?\.|extensions\.worktreeconfig)/i;
const moved = env => MOVERS.some(name => env[name] !== undefined) || MOVING.test(env.GIT_CONFIG_PARAMETERS ?? '')
  || Array.from({ length: Math.min(Number(env.GIT_CONFIG_COUNT) || 0, 100) }, (_, i) => env[`GIT_CONFIG_KEY_${i}`] ?? '').some(key => MOVING.test(key));
const stat = path => { try { return statSync(path); } catch { return null; } };
const read = path => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
// What git takes for a git folder: a HEAD file, and objects and refs folders.
const gitFolder = dir => Boolean(stat(join(dir, 'HEAD'))?.isFile() && stat(join(dir, 'objects'))?.isDirectory() && stat(join(dir, 'refs'))?.isDirectory());
// A config this reading would get wrong: a worktree set elsewhere, a bare repository, or settings
// pulled in from other files.
const unusual = common => {
  const config = read(join(common, 'config'));
  return config === null || /^\s*(worktree\s*=|bare\s*=\s*true\b|\[include)/im.test(config) || /worktreeconfig/i.test(config);
};

// { top, common } for the folder: top as `git rev-parse --show-toplevel` gives it, common as
// `--git-common-dir` (both before links are resolved by the caller); null when no repository holds
// the folder; undefined when only git can tell.
export function findRepository(dir, env = process.env) {
  if (moved(env)) return undefined;
  let here;
  try { here = realpathSync.native(resolve(dir)); } catch { return undefined; }
  if (here.split(/[\\/]/).includes('.git')) return undefined;
  const first = stat(here);
  if (!first?.isDirectory()) return undefined;
  for (;;) {
    const dot = join(here, '.git');
    const kind = stat(dot);
    if (kind?.isDirectory()) return gitFolder(dot) && !unusual(dot) ? { top: here, common: dot } : undefined;
    if (kind?.isFile()) {
      // A linked worktree or a submodule: "gitdir: PATH", relative to the folder holding the file.
      const named = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(read(dot) ?? '');
      if (!named) return undefined;
      const own = resolve(here, named[1]);
      if (!stat(join(own, 'HEAD'))?.isFile()) return undefined;
      const shared = read(join(own, 'commondir'));
      const common = shared === null ? own : resolve(own, shared.trim());
      return gitFolder(common) && !unusual(common) ? { top: here, common } : undefined;
    }
    if (gitFolder(here)) return undefined;
    const up = dirname(here);
    if (up === here) return null;
    if (stat(up)?.dev !== first.dev) return undefined;
    here = up;
  }
}
