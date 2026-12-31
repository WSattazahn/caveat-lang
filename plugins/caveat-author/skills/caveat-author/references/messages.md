# Messages and what to write

Search this page for a few words of what you see. Names in a message are your
program's own, so search for the words around them. Each message here was
checked against the current release by `npm run test:author-skill`. The most common come first.

## The program does not load

| Seen | Cause | Write |
|---|---|---|
| `cannot parse statement: caveat NAME; its form is …` | A caveat needs its consequence. | `caveat NAME consequence material;` (the message lists the levels) |
| `-- does not start a comment (comments start with # or //)` | `--` is not a comment. | `#` or `//` |
| `NAME must name a declared caveat …; did you mean …?` | A misspelled name. | Copy the name from its declaration. |
| ``no event `NAME` is declared in this part, so the block cannot tell whether it names a …`` | An `on` rule names an event that isn't declared, often a typo. | Copy the name from the `event` line. |
| `unknown commit reason citing` | `commit` needs its reason kind before `using` or `citing`. | `commit D because enough citing …` (or `budget`, `deadline`) |
| `invalid reactive effect: …; its form is …` | An effect inside `on` or `proc` is missing a keyword (such as `because` or `with`). | Follow the form printed in the error, or run `caveat-lang lookup <effect>`. |
| `unknown source function NAME …; did you mean …?` | A misspelled or guessed built-in (such as `count` instead of `history_count`). | Use the suggested built-in, or run `caveat-lang lookup functions`. |
| `state NAME initializer must be numeric; state holds numbers only` | A `state` was initialized with text. | State holds numbers only; use `bind` for text or `id` parameters with `noting`. |
| `commit citing NAME: NAME is declared evidence, which is not an expression` | `citing` takes expressions, and evidence is not one. | `citing qualified(1, NAME)` |
| `decisions D reopened by: NAME must name a declared reading stream` | `reopened by` lists reading streams (`readings S from E …`), not evidence. | List the stream, or reopen with a rule: `on EVENT reopen D because NAME;` |
| `event parameter must be NAME min NUMBER max NUMBER, NAME kind KIND, NAME in NAME..., or NAME id` | Every event parameter needs a type. | `event go x min 0 max 10;` |

## A scenario fails

Each failure line names the scenario, the step and what happened. A `send`
step that is refused fails unless the step says `"rejected"`.

| Seen | Cause | Write |
|---|---|---|
| `expected acceptance; got evaluation/decision_in_force "… must be explicitly reopened before revision"` | A second `commit` while a decision is in force. | Reopen it first with a rule (`reopen D because E`), or refuse the repeat: `on decide when committed(D) and not reopened(D) reject "Already decided.";`. If the refusal is what the task wants, add `"rejected"` to the step. |
| `expected acceptance; got policy/reject "MESSAGE"` | One of your own `reject` rules fired. | If the scenario is right, the rule's `when` is too broad. If the rule is right, the step should say `"rejected": "MESSAGE"`. |
| `expected acceptance; got input/payload_invalid "… does not accept VALUE; expected one of …"` | The payload is outside the parameter's type. | Fix the payload, or add the value to the `in` list if the task allows it. |
| `expected acceptance; got evaluation/unobserved_evidence "… with unobserved evidence NAME"` | The rule reads evidence that no event has revealed yet. | Send the event that reveals it first, or guard the rule. |
| `expected acceptance; got limit/history_limit "… reached its history limit N"` | A stream or series is full. | Expect it in the scenario if the task has a bound. Raise the `limit` only if the task needs more; a raised limit grows every save. |
| `/PATH expected "A", actual "B"` | The program decided differently. | Run `explain` on the same events and read what the decision rests on. |
| `/PATH expected …, actual (absent)` | The path names nothing in the snapshot, often a typo in a name. | Run `replay` on one or two events and copy the path from its output. |

## Warnings from `check`

A warning is advice, and the program still runs. Read it before you silence it.

| Seen | Cause | Write |
|---|---|---|
| ``C012 near-miss-commitment: `commit NAME` makes a plain commitment named …, which is not the decision series …`` | A misspelled series in `commit`. | Copy the series' name. |
| ``C002 no-reopening-path: `D` is decided on readings from `S`, and no reopening path was detected`` | Nothing can reopen the decision, so later readings never change it. | `decisions D limit N reopened by S;`, a rule that reopens it, or, if it really stays fixed, the `allow` line the warning prints. |

## The command line

| Seen | Cause | Write |
|---|---|---|
| `--brief requires --json` | `explain --brief` only shapes JSON output. | `explain --json --brief PROGRAM EVENTS`, or plain `explain` to read it yourself |
