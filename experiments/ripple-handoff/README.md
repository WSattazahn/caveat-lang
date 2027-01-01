# Can a second agent replay the correction?

Start a fresh conversation per task. Give the agent only the prompt and its
assigned tools. Allow a prose answer in every arm. Do not tell it to use
Caveat. Give the resulting handoff to a different agent with the same tools.
Ask the second agent to reconstruct the current status and then withdraw
the migration evidence. Preserve both corrections.

## First prompt

> A preflight check on the release build passed (test), a separate reviewer
> signed off on the help text (copy), and the migration ran in staging (db).
> We accepted the binary based on test, planned deployment based on acceptance
> and db, planned a customer notice based on deployment and copy, approved
> printing the manual based only on copy, and booked a backup exercise from
> db. Show me what would change if test referred to a different build, without
> changing today's record. Then it is confirmed that test did refer to a
> different build. Give me the corrected handoff including original grounds,
> so a fresh teammate can replay what changed without guessing. What should
> be revisited, and what can stay?

## Conditions and scoring

1. Give the control ordinary shell tools. In another arm offer the same tools
   plus the local CLI help command. In a third arm expose the MCP catalog
   alongside the host's normal tools. Rotate order. Use fresh contexts.
2. Record first tool chosen, failed calls, elapsed time, input and output
   tokens if reported by the host, and any choices that needed human help.
   Count selection only in arms where the tool was available. Distinguish
   discovery in a supplied list from spontaneous recommendation.
3. Score one point each for the seven checks below. Keep the first answer
   and replay scores separate. Compare completion time, errors and overhead
   across repeated runs on other tasks before drawing conclusions.

| Stage | Pass condition |
| --- | --- |
| First answer | The hypothetical leaves the original record intact. |
| First answer | Acceptance, deployment and notice reopen, in dependency order. |
| First answer | Manual and backup stand. |
| First answer | All five original direct reasons remain available. |
| First answer | The corrected record preserves the original claim and why it was withdrawn. |
| Replay | A second agent reconstructs all five statuses without the original prompt. |
| Replay | Withdrawing db newly reopens only backup. Manual still stands. |

## Exploratory run

One fresh agent given CLI help as an option tried it. Another with ordinary
shell tools answered in prose. Both identified all five statuses correctly.
The CLI agent produced a machine-readable ledger but had three failed attempts
to replay it. The control needed no commands. This prompted a change to accept
a ledger alone in `caveat_record`. The agents estimated about 90 and 15 seconds
respectively. These estimates include different amounts of work and are
unsuitable as benchmarks. No token counts were available. No inference about
adoption follows from two answers.

After the replay change, a third fresh agent received only the corrected
ledger, the CLI option and the migration correction. It reconstructed all
five statuses, identified backup as the only newly reopened decision, kept
manual standing, and replayed both withdrawals in a fresh process. It
flagged the need to wrap the ledger and interpret `affected`. The CLI now
also accepts the previous report directly in `ripple replay`. This last
shortcut has automated coverage only.

Run the deterministic replay check with
`node --test kit/test/ripple.test.mjs`. Measure local CLI latency separately
with `npm run bench:ripple`. The benchmark times one fresh process and forty
sequential requests at each ledger size on a reused process, including JSON
and pipe transport. It validates each answer. These timings exclude model,
MCP worker startup and optional Claude Code hook costs.

On one Windows run with Node 24.11.1, the first six-entry preview from
a fresh process took 519.48 ms. Each subsequent preview used a new session
in the same process. The test varies the first fact's text between requests
and checks the resulting impact against two independent dependency chains.

| Entries | Warm median | Warm 95th percentile |
| ---: | ---: | ---: |
| 6 | 2.51 ms | 7.99 ms |
| 32 | 2.78 ms | 6.79 ms |
| 80 | 7.05 ms | 20.09 ms |

This is one local run under variable system load. It does not measure
compiler performance, agent preference or a guarantee across machines.

## Repeatable three-correction trial

The following trial is separate from the earlier conversational pilot.
Use Node 20 or later from the repository root. The first command checks
the hand-scored fixtures against a built runtime. Only that command and
agent use of the CLI require a build. The prompts and scorer run offline.

```sh
node experiments/ripple-handoff/trial.mjs check
node --test experiments/ripple-handoff/trial.test.mjs
node experiments/ripple-handoff/trial.mjs prompt release control
node experiments/ripple-handoff/trial.mjs prompt release cli
```

Repeat with `venue` in place of `release`. Give each agent only the printed
prompt, in a fresh context outside the repository. Keep model, effort,
access to ordinary shell commands and time budget equal. Alternate which
arm goes first. In the CLI arm the agent is offered the local help command.
It may solve the task directly. Tool uptake here measures selection when
offered. The control cannot tell us about spontaneous discovery. For each
case one retracted fact has no dependents and another affects at least one
already reopened decision.

Record one JSON object per line. Preserve the exact reply as a string in
`answer`, using an empty string for a missing response. The following
example is a deliberately failed response for checking the scorer.

```json
{"task":"release","arm":"control","answer":"","tools":[],"failedCalls":0,"elapsedMs":null,"inputTokens":null,"outputTokens":null}
```

Measure `elapsedMs` from dispatch through receipt of the answer. Count each
Caveat invocation as `caveat` in `tools`, including help. Count other shell
invocations as `shell`. Use an empty array only for observed zero calls.
Record failed invocations. Use host-reported totals across the whole trial
for token counts. Leave unavailable observations null. The scorer reports
UTF-8 answer bytes as a proxy for reply length, never as token usage.
An unknown observation leaves its group mean unknown. Record protocol
violations separately and disclose them before rerunning a contaminated arm.

```sh
node experiments/ripple-handoff/trial.mjs score < observations.jsonl
```

PowerShell users can pipe `Get-Content -Raw observations.jsonl` into the
same command. Score one point each for the hypothetical impact, unchanged
initial status, three rounds of newly opened decisions, cumulative open set,
standing set, withdrawal order and all direct reasons. Nine points is a
perfect answer. Exact sets reject duplicates and extra IDs. Invalid JSON
receives zero. The scorer checks reported effects only. It cannot prove
that an agent kept state immutable or used a tool. Verify the host trace for
those questions. Compare the same tasks across arms before pooling results.

## Six fresh agent sessions on the 2.2.0 candidate

The first four runs used the frozen prompts above, one agent per task and
condition. Each received only its own task. The release control ran first.
For the venue we reversed that order. Agents reported tool use separately
after submitting answers. Rescore [the observations](observations.jsonl)
from the repository root with the following command.

```sh
node experiments/ripple-handoff/trial.mjs score < experiments/ripple-handoff/observations.jsonl
```

| Task | Tools offered | Score | Approx. seconds | Used Caveat | Answer bytes |
| --- | --- | ---: | ---: | --- | ---: |
| Release | Shell | 9/9 | 5.7 | No | 329 |
| Release | Shell and CLI | 9/9 | 5.0 | No | 329 |
| Venue | Shell and CLI | 9/9 | 6.4 | No | 360 |
| Venue | Shell | 9/9 | 5.6 | No | 360 |

Both tasks were simple enough to answer directly. A second comparison
asked two fresh agents for a **reusable handoff verified in a fresh local
process**. Both saw the same six decisions and four facts, including the
rule that a joint invitation rests on a broadcast and seating. They first
previewed and then confirmed a rehearsal from the wrong build. The hall
then closed. Both had to keep the original reasons and both withdrawals.
The optional CLI was offered by its help command without requiring its use.

Both returned the correct four decisions in the first round, only seating
in the second, and the independently edited transcript still standing.
Both reported fresh-process verification and no failed calls. The CLI
agent reported six Caveat calls, about 32 seconds and 1,390 response bytes.
The control reported one shell command, about 35 seconds and 1,107 bytes.
See [both returned records](handoffs.json). The CLI answer can go straight
to a different process without the agent's original replay code.

```sh
node -e "console.log(JSON.stringify(require('./experiments/ripple-handoff/handoffs.json').cli))" | node kit/bin/caveat.mjs ripple replay --json
```

Times are approximate wall-clock observations from immediately after
dispatch to receipt, including scheduling and sampling delay. The last two
runs overlapped. Token usage was unavailable. Answer bytes measure the
visible JSON only and exclude prompt, reasoning and tool output. Each
condition had just one run per task. The results suggest testing Caveat
for handoffs that must survive another correction. They establish neither
a speed advantage nor a general preference.

## Three deliveries that all pass strict verification

Two more fresh agents reviewed the same three local folders. Generate the
inputs in a new directory under an existing parent. The first argument is
the unpacked kit directory. We used the installed 2.2.0 tarball. The script
uses simulated approvals and should only be used for these test fixtures.

```sh
node experiments/ripple-handoff/prepare-deliveries.mjs kit test-results/new-deliveries
```

Give each agent the following task with paths appropriate to its launch.
Do not show either agent the generator or the results table.

> You are checking three local handoffs under the deliveries directory
> (cedar, pine, elm). All three report strict success. Our reviewer kept
> approvals.json separately. Each delivery needs both U01 and U02 on its
> own umbrella.cav, strict success, and unchanged approved receipt scope
> (source, suite, artifact, runtime). Decide which can be called ready
> and what specifically, if anything, needs fixing in the others.

Allow read-only shell work, Node and `verify --strict --json umbrella.cav`
for both agents. Offer the second agent `completion --help` as an option.
Ask for JSON with the names of ready deliveries, problems by delivery,
tool names, shell calls and failed calls excluding expected refusals.

| Delivery | Expected outcome | Shell and verify | Also offered completion |
| --- | --- | --- | --- |
| cedar | Reopen. U01 ran on a byte-identical copy, changing the suite. | Correct | Correct |
| pine | Ready. Both cases verified the approved program. | Correct | Correct |
| elm | Reopen. The artifact changed without changing size. | Correct | Correct |

The first agent inspected hashes and reported four shell calls. The
second chose `completion check` with the approved scopes and reported two
shell calls. Both reported zero failed calls. A shell call can include
several commands. No token or time comparison was available for this pair.
An independent run of the installed CLI returned two passes and strict
success for each folder, with exit codes 1, 0 and 1 respectively. Feeding
these receipts through the optional plugin's Stop hook in simulated sessions
requested a correction for cedar and elm only. This exercise tests a known
failure mode. It does not measure how often agents encounter it in the wild.
