# Does the same agent choose Caveat twice?

This test extends the [single-task trial](../ripple-handoff/README.md). The
[authoring study](v1/PROTOCOL.md) is separate. Here one agent handles two
unrelated tasks in the same conversation. A fresh agent gets only the second
handoff and a new correction. All tasks are fictional.

## First pilot

[Three observed sessions](pilot.jsonl) used the prompts in this directory
on a development checkout based on `da7be199`. Each agent answered twice.
Three new agents received only the second records and the new correction.
Run `node experiments/agent-adoption/trial.mjs score < experiments/agent-adoption/pilot.jsonl`
in a POSIX shell to recompute the scores.

| Arm | First task | Exact initial answers | Exact fresh answers | Tool calls reported |
| --- | --- | --- | --- | --- |
| cli | build | 2/2 | 1/1 | 0 |
| catalog | tour | 2/2 | 1/1 | 0 |
| control | build | 2/2 | 1/1 | 0 |

This was a smoke test with same-model Codex sessions and no parent chat
history. The host exposed Caveat-related context and tools. Control limits
were in the prompt. Tool use was self-reported after the tasks. Time and
token counts were unavailable. The block was incomplete, with only one
order per arm. The agents used their own JSON conventions. The fresh scores
measure reconstruction by another agent, separate from CLI compatibility.
Nobody tried the tool, so repeat use is **unmeasured**. These small tasks
show no accuracy advantage. Next, test cases where the agent must inspect
actual artifacts to discover which facts went stale.

## Run a block

Use Node 20 or later from the repository root. The prompts and scorer run
offline. Build the kit before offering its CLI. Check that the command
printed by the prompt works in the participant's environment.

| Arm | Available tools | First prompt |
| --- | --- | --- |
| control | Ordinary shell and standard libraries | No hint |
| catalog | Same shell plus a discoverable Caveat tool in the host catalog | No hint |
| cli | Same shell plus the checkout's CLI | Optional handoff help command |

Use fresh contexts outside the repository with equivalent model, effort,
time budget and ordinary tools. Enforce tool availability in the host.
Record the exact revision, settings, tool descriptions and any deviations,
including ambient Caveat context. Run each arm twice per block, once starting
with `build` and once with `tour`. Rotate arm order across blocks. Separate
catalog discovery from explicit CLI uptake.

```sh
node --test experiments/agent-adoption/trial.test.mjs
node experiments/agent-adoption/trial.mjs prompt cli build 1
node experiments/agent-adoption/trial.mjs prompt cli build 2
node experiments/agent-adoption/trial.mjs prompt cli build fresh < second-answer.json
```

Send prompt 1 alone, then prompt 2 in the **same** conversation after the
first answer, without feedback or tool reminders. Keep the arm and starting
task constant in all three commands. Save the raw second answer unchanged.
The last command extracts only its `handoff` object. Give the printed prompt
to a **new** agent with the same tools. Keep records inert and never execute
code from a handoff. If extraction fails, keep the original failure and omit
the fresh observation. On PowerShell, pipe `Get-Content -Raw second-answer.json`
to the last command instead of using input redirection.

## Score

Store one JSON object per session on each line of a local JSONL file. Include
a unique `id`, `arm`, `first` (build or tour), `steps` (two observations in
order) and `fresh` (one observation if run). Each observation has these fields.

| Field | Meaning |
| --- | --- |
| `answer` | Exact response as a string. Use the empty string for a missing reply. |
| `tools` | Ordered invocation labels. Use `help` for Caveat help, `caveat` for a substantive Caveat call including a failed attempt, and `shell` for other commands. Count a CLI invocation once. |
| `failedCalls` | Number of failed invocations |
| `elapsedMs` | Wall time from dispatch through receipt |
| `inputTokens`, `outputTokens` | Host-reported totals for that step |

Use host traces when possible. Disclose self-reports separately and ask for
them only after both tasks. Omit unknown measures or use null. An empty tool
array means observed zero calls. Retain and disclose contaminated controls
separately. The scorer rejects them.

```sh
node experiments/agent-adoption/trial.mjs score < observations.jsonl
```

Read results by arm and order. `selected` counts first-task attempts among
known traces. `repeated` counts second-task attempts **only** among first-task
users with known second traces. Help alone never counts. A failed attempt
can count as selection, so check failures and accuracy too.

`bothExact` requires all three rounds and both final sets correct on both
tasks. `falsePositives` and `falseNegatives` compare final in-doubt IDs with
the expected set. An absent set yields null. `freshExact` checks both initial
sets, the new impact and both updated sets. Report `blockedReplay` alongside
it to expose missing handoff objects. Review handoff content separately for
faithful preservation of the original facts, reasons and corrections. The
scorer checks reported effects and cannot authenticate tool use or infer
broader adoption from a pilot.
