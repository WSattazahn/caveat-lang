---
name: caveat-author
description: Write, check and fix Caveat programs (.cav files), their scenario tests and event records. Use when a task asks for a Caveat record of a decision, when a .cav file does not load, when a scenario fails, or when a refusal such as evaluation/decision_in_force needs explaining.
license: MIT
---

# Writing Caveat programs

Caveat is a small rules language for decisions that keep their reasons. A
program declares claims, evidence, caveats and decisions; events change them;
the runtime refuses what the rules forbid and keeps a record you can check.
This skill says how to work. The language itself is in two pages that come
with the installed package:

- `node_modules/caveat-lang/docs/AUTHORING_CARD.md` is one whole program, its
  tests and the mistakes that cost the most. Read it once, first (about 3,500
  tokens), or run `npx --no-install caveat-lang guide card`.
- From 2.2.0, `npx --no-install caveat-lang lookup <term>` searches
  declarations, effects, built-in functions, refusal codes, check warnings and
  common mistakes offline without loading the runtime (for example
  `caveat-lang lookup commit`, `caveat-lang lookup functions`, or
  `caveat-lang lookup decision_in_force`). Prefer it over reading
  `node_modules/caveat-lang/docs/REFERENCE.md` whole (about 7,000 tokens); on
  2.1.0, search `docs/REFERENCE.md` directly or run `caveat-lang guide language`.

Leave the specifications and the long authoring guide alone unless those two
pages leave a question open, and then search them for the one section you
need. A small task does not need them.

## Setup

```sh
npm init -y
npm install caveat-lang
npx --no-install caveat-lang --version
```

Use the `caveat-lang` command name. `caveat` also works, but another package
may install a command of that name.

## The loop

1. Copy the card's program and change it, rather than writing syntax from
   memory. Look up any syntax, built-in function, refusal code or check warning
   with `npx --no-install caveat-lang lookup <term>` (from 2.2.0; on 2.1.0
   search `node_modules/caveat-lang/docs/REFERENCE.md`). Write the scenario
   file (`NAME.scenarios.json`) at the same time, with one scenario for each
   thing the task says must happen, and one for each thing it says must be
   refused.
2. From 2.2.0, run `npx --no-install caveat-lang verify PROGRAM.cav` (or
   `PROGRAM.scenarios.json`): in one runtime load it runs
   `check --unused --names` (loads, unused declarations, misspelled series
   names) and runs the sibling `PROGRAM.scenarios.json` scenarios. On 2.1.0
   and earlier, run `npx --no-install caveat-lang check --unused --names
   PROGRAM.cav` and `npx --no-install caveat-lang test NAME.scenarios.json`.
3. When something fails, read the load error's form/suggestion or find the
   message in [references/messages.md](references/messages.md). For a decision
   that came out wrong, run
   `npx --no-install caveat-lang explain PROGRAM.cav EVENTS.jsonl`: it says
   what each decision rests on and which event observed it. Prefer it to
   `replay`, which prints the whole state after every event.
4. You are done when `verify` (or `check`) prints `no warnings` (or you can
   say why each warning is fine), every scenario passes, and breaking the
   program on purpose makes a scenario fail (below).

An event record is one JSON object per line:

```json
{"event":"result","payload":{"site":"lake","assay":"algae","outcome":"clean"}}
```

## Rules

- **Never get a pass by weakening a test or a rule**, unless the task asks
  you to. That means not deleting an `expect`, not loosening an expected
  value, not dropping a `"rejected"` step, not removing a `reject` rule, not
  raising a `limit` only to get past a refusal, and not adding
  `# caveat check: allow …` to silence a warning you have not understood. If
  a scenario can't be made to pass, say which one fails and why.
- **A refusal is an answer, not a crash.** The whole event is undone, and
  nothing an earlier rule in it did remains. When the task wants something
  refused, write the refusal into the scenario with `"rejected": "MESSAGE"`.
- **A scenario can pass and test nothing.** After the tests pass, break the
  program on purpose: delete the rule that reopens a decision, or flip a
  guard. Run the tests again, and check that a scenario fails. If none does,
  no scenario covers that rule. For example, deleting the card's
  `on flag … reopen` rule makes its W01 fail with `evaluation/decision_in_force`,
  while `check` still prints `no warnings`. Put the rule back afterwards.
- **Copy names; don't guess them.** Names come from declarations. `check
  --names` finds a `commit` that misspells its series, and many load errors
  end with `did you mean …?`.
- **The runtime records what it is told.** It does not check who sent an
  event or whether evidence is true. If the task says only an issuer may
  withdraw something, give the event a sender parameter and a `reject` rule
  for anyone else.
- **Withdraw; don't erase.** When evidence turns out wrong, send an event
  whose rule withdraws it with a reason. Never edit an event record to make
  the past look different: the point of the record is that it doesn't.

## Habits from other languages that fail

| Habit | In Caveat |
|---|---|
| `-- comment` | `#` or `//`. `--` is not a comment, and the statement runs on to the next `;`. |
| `caveat stale;` | A caveat states its consequence: `caveat stale consequence material;` |
| Records, lists and loops | Entities of one kind, and one `for KIND as $NAME { … };` block for their rules |
| A caveat that fires or expires | A caveat carries no logic. A rule makes it matter: `on approve when has_caveat(tests, C) reject "…";` |
| Committing again when something changes | A decision in force is refused a second commit (`evaluation/decision_in_force`). Reopen it with a rule first, or refuse the repeat yourself: `on decide when committed(D) and not reopened(D) reject "Already decided.";` |
| Citing a piece of evidence by name | `commit D because enough citing qualified(1, E)`, and only after an event has revealed `E` |
| Reading every name in `explain` as a reason | A decision's grounds are what `using` or `citing` read, listed under `based on`. What a guard read, such as `withdrawn(…)`, is listed under `could also have been influenced by`, and is not a ground. |
| Editing a value in place to correct it | `withdraw latest(S) because E`, then a rule that reopens what rested on it |

## When the record is what you deliver

Hand over the program, the event record and the scenario file, and the
commands that check them. A reviewer can rerun `check`, `test` and `explain`
without trusting your summary, and `caveat-lang dependents PROGRAM.cav NAME
EVENTS.jsonl` answers "what changes if this evidence is wrong?" Say plainly
what the record does not show: who really sent each event, and whether the
evidence was true.

## Where to read more

| For | Read |
|---|---|
| A message you don't understand | [references/messages.md](references/messages.md), then the refusal codes table in `REFERENCE.md` |
| One program with the usual parts | `docs/AUTHORING_CARD.md` in the package |
| A statement's exact form | `docs/REFERENCE.md` in the package |
| Calling Caveat from JavaScript or Python | `docs/AGENT_START.md` in the package |
| A pattern the card lacks, such as aging evidence or a decision kept in force for a while | The heading of that name in the authoring guide, `docs/reference/docs/AI_AUTHORING.md` |
| What Caveat does not do, and what it costs | [LIMITS.md](https://github.com/WSattazahn/caveat-lang/blob/main/docs/LIMITS.md) |
| What a passing check does and does not promise | [THREAT_MODEL.md](https://github.com/WSattazahn/caveat-lang/blob/main/docs/THREAT_MODEL.md) and [VERIFICATION.md](https://github.com/WSattazahn/caveat-lang/blob/main/docs/VERIFICATION.md) |
| Why caveats matter at all (optional) | The `caveatist` skill |
