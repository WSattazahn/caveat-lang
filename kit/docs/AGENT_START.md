# Start an agent integration

<!-- caveat-package:identity -->
Package: **`caveat-lang@2.2.0`**.
<!-- /caveat-package:identity -->

Use Caveat when your application needs to keep a decision's evidence, carry its
caveats, and reconsider it while retaining the original grounds. Supplied inputs
and authored policies remain your responsibility; a Caveat result grants no
permission to act outside the host's authorization.

**If a fact could change and you need a handoff**, check the local MCP
tool list for `caveat_record`. Use it to link decisions to facts and keep
`report.ledger`. Use `caveat_what_if` for a preview and `caveat_reconsider`
when the correction is confirmed. See [the JSON example](MCP.md#record-a-decision-without-writing-a-program).
These tools and `caveat-lang demo correction` are available from 2.2.0.
With 2.1.0, try `caveat-lang demo ripple`.

**Already have IDs such as `W` and `Win.zip`?** In a development checkout,
run `node kit/bin/caveat.mjs ripple handoff --help`. The
[compact JSON handoff](MCP.md#compact-cli-handoffs) preserves those IDs
across processes. This CLI addition is unreleased and separate from the
2.2.0 MCP tools.

**Before reporting success**, run `caveat-lang verify --strict PROGRAM.cav`
from 2.2.0. If specific scenarios must cover that exact program and a
delivered file must still match its review, use the
[completion check](COMPLETION.md) and keep the reviewer's approval
separate from the request for review.

## Choose commands for the installed version

With Node 20 or later, install the exact version this guide accompanies in an
empty directory. If you were given a verified tarball, use its path or URL in
place of the npm package specifier.

<!-- caveat-package:starter -->
```sh
npm init -y
npm install caveat-lang@2.2.0
npx --no-install caveat-lang --version
npx --no-install caveat-lang doctor
npx --no-install caveat-lang demo agent
npx --no-install caveat-lang init
npx --no-install caveat-lang test umbrella.scenarios.json
npx --no-install caveat-lang explain umbrella.cav events.jsonl
```
<!-- /caveat-package:starter -->

The two scenarios pass. The explanation retains `rain_chance@1` and its
`forecast_is_old` caveat as `umbrella@1`'s grounds after `sky` reopens it.
[Getting started](GETTING_STARTED.md) explains each file and command.

With this package installed, use its unambiguous command name, introduced in rc.7:

```sh
npx --no-install caveat-lang --version
npx --no-install caveat-lang doctor --json
npx --no-install caveat-lang demo agent
```

`doctor` checks the installed files and a synthetic runtime session and reports
PATH executable ownership. `demo agent` runs the shipped assessment program:
observe 85, assess, withdraw the reading after a correction, observe 92, assess
again. Both revisions remain inspectable and the original grounds stay frozen.
These are illustrative scores. The demo writes no files;
[CLI names](NAMES.md) explains command naming and PATH collisions.

From 2.1.0, `npx --no-install caveat-lang demo ripple` shows the case Caveat is
for: one fact behind several linked decisions turns out wrong, and Caveat
lists what to redo, including decisions several steps away, and what still
stands, with the commands to get the same answer from the shipped files.

From 2.1.0, `npx --no-install caveat-lang guide` prints a short first page and
the topics it can show, and `caveat-lang guide card` prints the authoring card.
Each topic is one of this package's own documents, so it needs no network. On
an earlier version, read the same files under `node_modules/caveat-lang/docs/`.

## Build one small, testable integration

1. Start with the [authoring card](AUTHORING_CARD.md): one tested program
   with the usual parts and the mistakes that cost the most. When the task
   has several items or streams that follow the same rules, write the rules
   once, with a `for` block or a `proc`, as the card shows, not once per item. Then read
   [Caveat on one page](REFERENCE.md) before inventing syntax. The
   [authoring guide](../../docs/AI_AUTHORING.md) covers lifecycle and
   qualification details; specifications linked there define the contracts.
2. State required outcomes in [scenarios](../../spec/caveat-scenarios-0.1.md).
   Include a refusal, a correction and an assertion that earlier grounds remain
   unchanged. `validate` answers whether source loads; `check` offers warnings;
   `test` checks the stated outcomes. They answer different questions.
   From rc.15, `test` runs `check` on each program before the first scenario
   and prints its warnings with the run. A warning does not stop the run or
   change the exit status, so read them anyway. C006 `citation-unreachable`
   reports a `because` that names something its binding never reads. At
   dispatch, that binding is refused as `evaluation/ungrounded_citation` the
   first time it supplies the shown value, which can be long after the
   program loads.
3. Use `explain PROGRAM EVENTS` to inspect exact grounds and revision history.
   Use `dependents PROGRAM NAME EVENTS` to see what relies on evidence that
   changed. Each command supports `--json`; prefix it with the executable for
   your installed version as above.
4. Start host integration with the [official Python client and assessment
   program](../examples/agent-evidence/README.md). Its `CaveatServer` and `Attempt`
   separate request handling, accepted operations and the current assessment.
   An attempt succeeds only when all required operations succeed and a fresh
   assessment permits its result. An earlier approval cannot cover a refused
   observation. Preserve those checks when adapting the example.
   A JavaScript host that keeps the session in its own process starts from
   [Keep a small host small](#keep-a-small-host-small) instead: it covers
   sending, the compact save and reading a decision's history without glue
   of your own.

A session lasts as long as the process that holds it. `caveat serve`, and so
the Python client's `CaveatServer`, keeps one session of one program until it
is closed; `caveat serve --state FILE` restores the session from the file on
start and rewrites it after every accepted event. The
[MCP authoring tools](MCP.md) keep no session state in the server (each call
starts a fresh subprocess, and one connection accepts 4,096 request IDs before
reconnecting), but from 1.5.0 **`caveat_dispatch`** continues one running
ledger across stateless calls by returning and accepting a compact save
(`report.save`), and **`caveat_find`** searches past decision records without
replaying them by hand.

Observing is separate from assessing. Reassessing requires reopening the current
revision. Withdrawal preserves the archive, and late qualification leaves prior
decision grounds and archived readings unchanged. The starter's
[qualification examples](../examples/agent-evidence/QUALIFICATION.md) show the
difference between archived readings and future values.

## Type a JavaScript or TypeScript host

`caveat types PROGRAM > program.d.ts` writes declarations from the program's
[interface](../../spec/caveat-interface-0.1.md): each event's payload
fields, each displayed value with its type, and the state, cue, decision,
reading-stream, evidence, caveat and claim names. `typed` from
`caveat-lang/types` returns the session unchanged, with those types:

```js
// @ts-check
import { typed } from 'caveat-lang/types';
/** @type {import('./program.js').Session} */
const session = typed(runtime.open(source));
session.dispatch('read', { celsius: 17 }); // a misspelled event or field fails the check
```

The declarations only add checks. A value with a condition is optional,
because a view shows it only while one of its conditions holds. An entity or
member is typed by name, though the runtime also accepts its position.
Decision, journal and grounds records keep their `string` keys. Regenerate
the file when the program changes. `--python` prints Python typing
declarations (`TypedDict`, `Literal`, `Protocol` and `typed`) for a Python
host instead of TypeScript, `--json` prints the interface itself, and
`runtime.interface(source)` returns the same thing from code.

## Keep a small host small

A host that keeps the session in its own process needs no glue of its own for
sending, saving or a decision's history:

```js
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { decisionHistory } from 'caveat-lang/session';

const runtime = await loadRuntimeFromDirectory();
const source = await readFile('program.cav', 'utf8');
const saved = undefined; // or a save the host kept from an earlier run
const session = saved ? runtime.restore(source, saved) : runtime.open(source);

const fields = ['commitments', 'decision_series', 'decision_journal'];     // only what the host reads
const outcome = session.dispatchView('read', { value: 17 }, { fields });
if (outcome.outcome !== 'accepted') throw new Error(outcome.message); // refused; nothing changed
const history = decisionHistory(outcome.view, 'heating');           // every revision, oldest first
const save = session.save({ compact: true });                      // small: a short session saves its events
```

- `session.dispatchView(event, payload, { fields })` returns the view and does
  not build the full snapshot that `dispatch` returns. `fields` names the view
  fields the host reads; here, what `decisionHistory` needs. Without it the
  whole view is built, and parts of it grow with the session. Use `dispatch`
  when the host needs the snapshot's graph. Keep the view it returns: calling
  `session.view()` afterwards builds the same view a second time.
- `session.save({ compact: true })` saves a short session as its accepted
  events, and `runtime.restore` takes it like any save. Do not construct the
  compact save yourself. Keep the exact save in host-controlled storage.
  A successful restore checks consistency with the source, not whether
  the recorded events actually happened. For an audit, retain an
  independently protected log of accepted events; replay is only as
  trustworthy as those inputs. See the
  [restore trust boundary](https://github.com/WSattazahn/caveat-lang/blob/main/docs/RESTORE_TRUST_BOUNDARY.md).
- `decisionHistory(view, name)` lists each revision of a decision: what it was
  committed on, what reopened it, and whether it is `in_force`, `reopened` or
  `superseded`. A revision whose journal entries a `journal window` retired is
  still listed, with `retired: true` and `committed: null`.
  `binding_explanations` gives each displayed value's evidence and caveats.
- Which past revisions rest on evidence withdrawn since is a join of that list
  with the snapshot's withdrawals. `rests_on_withdrawn` answers it in the
  program only for the current revision:

  ```js
  const withdrawn = new Set((session.snapshot().withdrawals ?? []).map(item => item.evidence));
  const restingOnWithdrawn = decisionHistory(session.view(), 'heating')
    .filter(revision => revision.committed?.because.some(name => withdrawn.has(name)));
  ```
- A host that must survive restarts, or keep the archive, should use the
  [integration starter](STARTER.md) instead. It checkpoints the compact save
  after every event, and `host.history(name)` returns the same list.

## When the integration needs something missing

Check the relevant guide and
[related issues](https://github.com/WSattazahn/caveat-lang/issues?q=is%3Aissue), then
prepare an [agent feature request](https://github.com/WSattazahn/caveat-lang/issues/new?template=agent-feature-request.md).
Include the exact package/build identity, minimal source and event history or
host call, command, expected and actual output, alternatives considered, and a
small acceptance check. Distinguish a missing capability from invalid input,
authored policy, a bug or host permissions. Identify what you could not verify.

Share only permitted, sanitized material. Follow the user's and host's posting
permissions; keep a local draft when posting is not authorized. The invitation
to report a need supplies a feedback route, not permission to publish it.
