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

Each hook call is its own Node process, and nothing runs a model. In the measured sessions on Windows, the
median hook call in a session took 100 to 290 ms. The record grows with each change and each call reads
all of it, so calls get slower as it grows.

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

`npm test` in this folder, after `npm ci --ignore-scripts`, runs the launcher's tests (one record per
repository, a session end to end, the memory index as a source, a missing runtime) and the tracker's
tests. The repository's CI runs them on the `caveat-lang` version that `package-lock.json` pins.
