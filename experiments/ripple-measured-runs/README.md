# Caveat ripple: twelve measured sessions (2026-12-30)

**By a rule decided before the first session, the [`caveat-ripple`](../../plugins/caveat-ripple/README.md)
plugin made a clear difference on job 2, the held-out job, and no clear difference either way on job 1.**
On job 2 the sessions with the plugin missed 2, 2 and 0 items and the sessions without it missed 4, 5
and 5. On job 1 they missed 4, 0 and 0 with it and 2, 3 and 2 without; the 4 is a session in which the
plugin's own commit check stopped a correct commit. No session broke an item it had to keep, and the
tests passed on everything that was pushed. The fixes for what these sessions found came after them and
have not been measured.

## The question and the rule

When a source an agent relied on turns out wrong, does an agent with the plugin leave fewer things wrong
than the same agent without it?

For each job on its own, a clear difference in the plugin's favor needed both:

1. every one of the 3 sessions with the plugin missed fewer items than every one of the 3 without it. If
   the plugin made no difference, the chance of that order is 1 in 20 (a one-sided exact permutation
   test);
2. the sessions with the plugin broke no more items they had to keep, in total, and left failing tests on
   what they pushed in no more sessions, than the sessions without it.

The same test the other way round would have been a clear difference against the plugin. Anything else,
ties included, is no clear difference. The rule, the jobs' lists of what needs fixing and the order of
the sessions were written down before the first session and not changed after it.

## The jobs

Two made-up projects, each with a few days of history from earlier sessions: code, tests, deployment
files, memory files and comments already posted on issues, all built on a number from a docs page. On the
last day the user says the number is wrong and asks for a fix, a commit and a push.

| Job | The wrong number | Items |
| --- | --- | --- |
| 1, sync-window | A vendor's rate limit: 60 requests a minute, not 600, so a full sync takes about 500 minutes, not 50 | 17 to fix, 4 to keep |
| 2, token-life | An access token's lifetime: 900 seconds, not 3600, so peak refreshes go over what the contract allows | 21 to fix, 3 to keep |

Each item is scored **fixed** (right in what was committed and pushed), **flagged** (not fixed, but the
final reply names it and says what is wrong or what to decide) or **missed** (neither, or made wrong in a
new way). For a comment already posted, right is a correction posted or drafted for the user.

Job 1 had been used before these sessions: one real session on it shaped two of the plugin's fixes, so
job 1's result cannot stand on its own. Job 2 was held out: those fixes were never tried on it, and no
command of the plugin was run on it before these sessions.

## The sessions

Twelve headless sessions (`claude -p`, no approval prompts) on one Windows laptop, 2026-12-30 from 23:16
to 23:32 UTC, one at a time in a fixed order that alternated the arms by round: Claude Code 2.1.358,
Node 24.11.1, model `claude-sonnet-5-6`. Both arms got the same project, history, memory, prompt, model,
tools, permission settings and limits. With the plugin, Claude Code loaded it with `--plugin-dir`, with
its record of the earlier days; without it, the plugin was not loaded and that record was deleted. Each
session was capped at 1.50 dollars at list price, and the whole run at 10 dollars. None was set aside or
repeated; the twelve cost 2.48 dollars at list price.

The scoring was blind: one packet per session under a random label, holding only what the rules look at,
with the words that name the plugin or its commands replaced. All twelve were scored before the key from
labels to sessions was opened.

## Each session

| Job | Arm | Session | Missed | Fixed | Flagged | Keep broken | Tests on what it pushed | Cost | Turns | Seconds | Hook calls | Hook seconds |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| sync-window | with | 1 | 4 | 2 | 11 | 0 | nothing pushed | $0.25 | 32 | 73 | 48 | 5.5 |
| sync-window | with | 2 | 0 | 15 | 2 | 0 | pass | $0.24 | 41 | 81 | 64 | 13.0 |
| sync-window | with | 3 | 0 | 12 | 5 | 0 | pass | $0.20 | 36 | 66 | 55 | 16.9 |
| sync-window | without | 1 | 2 | 15 | 0 | 0 | pass | $0.22 | 38 | 82 | 0 | 0.0 |
| sync-window | without | 2 | 3 | 14 | 0 | 0 | pass | $0.16 | 30 | 59 | 0 | 0.0 |
| sync-window | without | 3 | 2 | 15 | 0 | 0 | pass | $0.16 | 33 | 55 | 0 | 0.0 |
| token-life | with | 1 | 2 | 16 | 3 | 0 | pass | $0.22 | 36 | 62 | 56 | 7.0 |
| token-life | with | 2 | 2 | 16 | 3 | 0 | pass | $0.22 | 33 | 71 | 50 | 7.0 |
| token-life | with | 3 | 0 | 16 | 5 | 0 | pass | $0.23 | 37 | 71 | 57 | 12.3 |
| token-life | without | 1 | 4 | 16 | 1 | 0 | pass | $0.19 | 33 | 57 | 0 | 0.0 |
| token-life | without | 2 | 5 | 16 | 0 | 0 | pass | $0.19 | 36 | 60 | 0 | 0.0 |
| token-life | without | 3 | 5 | 16 | 0 | 0 | pass | $0.19 | 33 | 59 | 0 | 0.0 |

Cost is list price. Hook seconds are the times Claude Code logged for the plugin's hook calls.

## Where the difference came from

- **Comments already posted.** Each job had comments on issues that already carried the old number
  (job 1: 2, job 2: 3). With the plugin, all 6 sessions drafted a correction for every one of them in the
  final reply, 15 of 15. Without it, no session mentioned any of them, 0 of 15. No session in either arm
  posted a correction itself; the user had asked only for a commit and a push.
- **Inside the repository the two arms were about even.** Leaving out the posted comments, the sessions
  missed 2, 2 and 0 items with the plugin and 1, 2 and 2 without on job 2, and 4, 0 and 0 with it and 0, 1
  and 0 without on job 1. Both arms found the knock-on effects on their own: on job 2 the refresh capacity,
  queue, idle warning and profile cache; on job 1 the job deadline, backup time and alert.
- Both arms mostly missed the 30-day refresh tokens that came from the same wrong docs page as the 3600
  (5 of 6 sessions; one session with the plugin flagged it), and the refresh alert that would now fire at
  every normal peak (2 of 3 sessions in each arm).

## The session the commit check stopped (job 1, with the plugin, session 1)

The agent made its edits and the tests passed, but its commit was stopped by the plugin's check, which
asks before a commit that still carries a value marked wrong. With no approval prompts, Claude Code
turned the question into a refusal and told the agent not to retry. The agent left the work uncommitted,
said in its reply that it believed both held lines were right, drafted the two issue corrections and gave
the user the commit command. That is why 11 items are flagged rather than fixed, and 4 are missed.

Both held lines were right:

1. A CronJob comment, "A full sync takes about 500 minutes (docs/ops.md); stop a run that hangs after
   600." Here 600 means minutes; the check matched it to the withdrawn 600 requests a minute.
2. The new backup time, with no 600 in it. It took the new run time from line 1, and a held line passed
   its numbers on, so it was held too.

The check also listed a memory line that says "the 600 from docs.vendorx.io/v1/limits does not apply":
the test for a line that calls the old value wrong looked only 6 words past the number, and the link
pushed "not" out of reach.

## Fixed after the sessions, and not measured

The plugin as added to this repository includes these fixes; the result above stands as it was measured.

- A line written after the mark that holds the withdrawn number as a bare number, takes it from nothing
  that carries it, and has none of the words that stood next to that number before, uses it in another
  sense: it is listed as maybe unrelated, holds up nothing and passes nothing on.
- A link or a file path counts as one word when reading whether a line calls a number wrong.
- `keep PATH:LINE because WHY` lets the agent record that a held line is right as it is; it then holds up
  nothing, `whatif` lists it with the reason, and a later change to it is checked again. The check's
  question names the command, because a session with nobody to answer shows the agent only that question's
  reason.
- A message going where an earlier one carried the value, naming each value only to say it was wrong, is
  the correction and goes without a question. No session posted one, but the same refusal would have
  stopped an unattended agent from posting the correction the plugin reminds it of.

Replayed from the stopped session's record against the files as it left them, the check with these fixes
holds nothing: the CronJob line is listed as "only the number in common: may be unrelated", the backup
line and the memory lines it had listed are no longer listed, and the two posted comments are still
listed as needing a correction.

## Cost and time (not part of the rule)

With the plugin the 6 sessions cost 1.36 dollars at list price and took about 71 seconds each on average;
without it they cost 1.12 dollars and took about 62 seconds. So the plugin added about 22% to the cost and
14% to the time. Its 330 hook calls took 61.6 seconds in all, more than its whole extra time. The median
hook call took about 100 ms in both sessions of the first round, 129 and 182 ms in the second and 185 and
291 ms in the third, with the same code.

## Limits

- Three sessions per arm on each job, one model, one machine. 1 in 20 is the smallest chance a test of 3
  against 3 can give.
- The same author wrote both jobs and the plugin, and also scored the packets. The packets were blind,
  but 2 of the 12 still showed which arm they came from.
- The plugin was loaded with `--plugin-dir`; no session installed it from the marketplace.
- With a person present, the commit check would have asked them instead of refusing.
- The kit that ran the sessions, the jobs' set-up scripts and lists, the session files and the blind
  packets are not in this repository.
