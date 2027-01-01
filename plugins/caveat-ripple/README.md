# Caveat ripple

A Claude Code plugin that records which earlier output each change Claude makes took its content from,
with nothing for the agent to write: files read, command output, web pages, the user's prompts, helper
agents' briefs and reports, memory files, and changes from earlier sessions. The record is a Caveat notes
file kept on your machine. When something the agent relied on turns out wrong, one command lists every
line, later change, commit and message that carries it, and Claude Code asks before a commit, push or
message that would send it out again.

It is optional and separate from the [`caveat`](../caveat/README.md) plugin. Its hooks run `node`, so it
needs Node 20 or later on your PATH, and it runs on the `caveat-lang` 2.1.0 package. It has been used with
Claude Code 2.1.358 on Windows, and its tests run on Linux; it has not been tried on macOS.

## Install

```
claude plugin marketplace add WSattazahn/caveat-lang
claude plugin install caveat-ripple@caveat-lang
```

When Claude Code copies the plugin, it installs `caveat-lang` beside it from `package-lock.json`, running
no install scripts. If that install did not happen, each session starts with a line saying ripple is off
and the one command that turns it on; nothing else changes.

To try it for one session from a clone of this repository instead, run `npm ci --ignore-scripts` in this
folder, then `claude --plugin-dir /path/to/caveat-ripple`.

## What the agent gets

- At session start: one line saying ripple is on and the exact `whatif` command to run, plus anything
  that still carries a value marked wrong.
- When the user's message names a number that the files took from an outside source: which source, and
  how many lines carry it.
- `whatif`: if this page, file or command output were wrong (or one value from it), which lines state it,
  which lines use a name worked out from it, what already went out (commits, pushes, comments, messages),
  and how each change links back to it. Nothing is marked.
- `withdraw ... because WHY`: marks it wrong and prints the same list. From then on Claude Code asks the
  user before a commit, push or message that still carries it, and the agent sees the same list. After
  each one the agent is told what still carries it, including messages already sent with no correction.
  A correction sent where the wrong message went, naming the old value only to say it was wrong, goes
  without a question.
- `keep PATH:LINE because WHY`: a line the check holds that is right as it is, such as the same number
  meaning something else. It no longer holds up a commit or push, so a session with nobody to answer can
  go on, and a later change to the line is checked again.
- `reinstate ... because WHY` (a false alarm; the user is asked first when the agent runs it), `handled`
  (a message that needs no correction), `why PATH:LINE`, `sources`.

The session-start line gives the commands with their full paths, so the agent can copy them.

## Recheck before ending a turn

The [Claude Code Stop hook](https://code.claude.com/docs/en/hooks#stop) is
off by default. To review outstanding withdrawals, set `CAVEAT_RIPPLE_STOP=1`
in the shell launching Claude Code. Ripple then rechecks live files and
unresolved outgoing messages against the shared record at the end of each
turn. A reminder includes counts and source IDs. No receipt is needed for
this mode.

For automatic delivery checks, use a trusted local Caveat CLI that supports
`completion`. The plugin's pinned 2.1.0 dependency handles tracking only.
Build this checkout with `npm run build`, then follow the
[receipt example](../../scripts/completion/README.md) to propose a delivery
and have a reviewer check its scope. Launch a dedicated session from the
project containing the checked program. For example, in Git Bash:

```sh
CAVEAT_RIPPLE_CLI='C:/workspace/caveat-lang/kit/bin/caveat.mjs' \
CAVEAT_RIPPLE_RECEIPT='C:/reviews/receipt.json' \
CAVEAT_RIPPLE_APPROVED_SCOPE="$REVIEWED_SCOPE" \
claude --plugin-dir 'C:/workspace/caveat-lang/plugins/caveat-ripple'
```

Replace the paths with absolute paths. Supply `REVIEWED_SCOPE` separately
from the receipt after review. A missing or mismatched approval holds the
claim. The CLI checks the required scenarios, program, suite, runtime and
delivered bytes again. This mode also checks outstanding withdrawals.
To name decisions to revisit, optionally set both `CAVEAT_RIPPLE_LEDGER`
to the absolute path of a saved Ripple plan and `CAVEAT_RIPPLE_FACT` to
the fact ID whose evidence is the completion check. The hook does not
overwrite the ledger, receipt or approval.

Use trusted launch settings. The hook runs the specified CLI as a Node
script without a shell. Any settings that can change the environment can
also change that path. Use a separate session for each project and receipt.
The checked program must be under the starting project directory, even if
other worktrees share the record.

One receipt covers one program and its sibling suite. For a session launched
with `CAVEAT_RIPPLE_RECEIPT`, Ripple also checks for other edited `.cav` files
and sibling `.scenarios.json` files. It keeps initial content digests and
paths for up to 96 inputs per session and worktree in the plugin data
folder. An observed deletion counts. Returning a file to its original
contents clears the notice. Stop reads up to 1 MiB per file and 4 MiB total.
If those limits prevent confirming a reversion, the file still needs
review. Too many edits also trigger a notice. These are changes seen by the
hooks, subject to the shell tracking limits below. The notice cannot detect
work from before tracking began or prove every change was tested.

An outstanding issue or an unavailable check asks the agent to continue
once, fix the issue or report it explicitly. On a retry with
`stop_hook_active`, an unresolved issue produces only a visible warning.
This avoids endless retries. Stop can run after text has appeared, and a
host may end a turn despite a hook response. Keep `completion check` as
the actual decision point for the reviewed files. Neither a silent hook
nor a passing receipt grants permission to send, merge or publish.

## Where things are kept, and what is sent

- The record: one per repository (its worktrees and subfolders share it), in the plugin's data folder
  under `~/.claude/plugins/data/`. Nothing is written into the repository. Set `CAVEAT_RIPPLE_DATA` to
  keep the records in another folder; each way of loading the plugin (from the marketplace or with
  `--plugin-dir`) has its own data folder, so this keeps one history when you switch.
- Nothing is sent anywhere and no model is called. The hooks run `git` in your repository, on your
  machine, to see what a command changed.
- The record keeps short pieces of each tool output (numbers, names, links, quoted strings), the lines the
  agent wrote, and up to 8,000 characters of each helper agent's brief and report and of each commit or
  message sent. Keep it as private as Claude Code's own session transcripts.
- The memory files Claude Code loads at session start are sources too: `~/.claude/CLAUDE.md`, the
  repository's `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and the auto memory
  index (`MEMORY.md`). Edits to them by any tool are followed.
- `claude plugin uninstall caveat-ripple@caveat-lang` removes the plugin and, unless another installation
  of it remains, its data folder.

## Measured

Twelve headless Claude Code sessions (Claude Sonnet 5.6, one Windows laptop), 3 with and 3 without the
plugin on each of two made-up jobs in which a source turned out wrong, scored blind against lists written
before the runs. On the held-out job, every session with the plugin missed fewer items than every session
without it: 2, 2 and 0 against 4, 5 and 5. On the other job there was no clear difference: 4, 0 and 0
against 2, 3 and 2. The difference came from comments already posted with the wrong value: with the
plugin, every session drafted a correction for each of them, and without it none did. Inside the
repository the two arms were about even. Sessions with the plugin cost about 22% more and took about 14%
longer. In one session the commit check stopped a correct commit; that was fixed after the runs, and the
fixes have not been measured. [The record](../../experiments/ripple-measured-runs/README.md) has each
session, the rule decided before the runs, and the limits.

## Cost

Each hook call starts a Node process and makes no model calls. The Windows sessions above had median
hook times of 100 to 290 ms before the changes below.

Ripple now appends a read, prompt or helper message without replaying the session. Existing sessions
need no migration. A read with line keys still scans the written lines, keeping only the matching
entries. Writes and outgoing messages still use session history to trace sources. These costs and
process startup can dominate the time an agent waits.

Run `node test/bench-hooks.mjs` here to time a short `PostToolUse` Read with synthetic histories.
It reports medians for 21 calls in one process and 11 calls through the launcher, each in a fresh
process. It restores the fixture before each call, drops one warm-up per case, and checks the recorded
origin. This isolates the read path. It does not measure full sessions, git commands, approval checks
or replay of a large decision record.

Two local runs on Windows with Node 24.11.1 alternated the old code (`0e38067f`) and the new code.
With 800 prior reads and 16,000 indexed lines, the median in-process read fell from 113 to 22 ms
in one run and from 109 to 29 ms in the other. Including Node startup, those pairs were 529 to
359 ms and 896 to 595 ms. A concurrent build put the machine under load. Short histories showed
mixed results, so use the benchmark on the machine running the plugin before setting a target.

## Limits

- Shell edits are followed by comparing the files before and after the command (git's list of changed
  and new files, files changed earlier, memory files), up to 50 files a command and text files under
  1 MB. A command left running in the background, or one that changes a file git ignores and ripple has
  not seen, is missed. History commands (checkout, reset, pull, merge, ...) are not recorded as the
  agent's own changes.
- Two-digit numbers are not marks, so "10 pages a second" worked out from a limit is found only when its
  line also holds the three-digit number.
- A value restated in other words and other digits is not linked.
- A value that more than three outside outputs of a session hold (the user's message, a commit message,
  a page) is too common to link: a new line that states it is linked to none of them, and if nothing else
  ties its change to the source, the line is not followed.
- A number in a line written after the mark counts as used in another sense only when the lines that
  stated it before the mark had other words next to it. With none to compare with, it still counts.
- Lists can include lines that only pass a value along (`let nextSlot = 0`), because names are followed
  through every line.
- `whatif` on one of two sources marked wrong together lists only the changes made after the mark; name
  both, as the check does.
- `keep` is the agent's call, kept with its reason where the user can see it (`whatif` lists it); nothing
  stops an agent from keeping a line it should have fixed.
- A tool server's message is placed by its routing fields (channel, recipients, page, issue). A reply
  that names only a thread or message id is not matched to the message it answers; mark that one
  handled. Whether a tool sends is read from its name, so a tool named oddly may be missed or counted.
- In a session with nobody to answer, Claude Code turns the check's question into a refusal and the agent
  sees only the question's reason, which is why the reason names `keep`. Some Claude Code versions are
  reported not to show that reason in the approval prompt at all.
- Tool output shapes come from the hooks documentation and from real sessions. A shape not seen yet gives
  weaker links, not a crash.

## Tests

`npm test` in this folder, after `npm ci --ignore-scripts` and the repository's `npm run build`,
runs the launcher's tests (automatic completion checks, one record per
repository, a session end to end, the memory index as a source, a missing runtime) and the tracker's
tests. The repository's CI runs them on the `caveat-lang` version that `package-lock.json` pins.
