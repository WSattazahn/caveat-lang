# CAVEAT Language

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15891/badge)](https://www.bestpractices.dev/projects/15891)

**A decision ledger for agents: Caveat keeps an AI's reasons in a record you can check.**

Most programs and agents act on evidence, then lose track of *why*. Later a tool result is corrected, a memory turns out stale, or an assumption fails, and three hard questions follow: **what did this decision rest on when it was made, what else rests on that same evidence, and what needs to be reconsidered?**

Caveat is an embeddable rules language and WebAssembly runtime (Node.js, browser, MCP, Python, no npm dependencies, no Rust needed to install) built for decisions that may need taking back. Every value carries the evidence and caveats it was computed from; every committed decision freezes its exact grounds; and when evidence is withdrawn or qualified later, rules you write reopen the affected decisions without erasing history.

If you know these fields: Caveat addresses a problem shared by truth maintenance, belief revision, and decision provenance (decision lineage): what should be reconsidered when evidence is corrected? Unlike a general-purpose truth-maintenance or inference engine, Caveat keeps a committed decision separately from current evidence and uses authored policy to determine what reopens. See [Related work](docs/RELATED_WORK.md) for the connections to classical truth-maintenance systems and provenance-aware computation.

[Limits](docs/LIMITS.md) states up front what Caveat does **not** do (verify that evidence is true, sign saves, or authenticate who sent an event) and what it costs.

> **Published release `caveat-lang@2.2.0`** · [Compatibility commitment](docs/COMPATIBILITY.md)
> `caveat-lang guide` teaches Caveat from the installed package, offline, and `caveat-lang demo ripple` shows one wrong fact reopening every decision that rests on it. Coming from 1.x, run `caveat check --caveat-2` on your programs and read [Upgrading to 2.0](docs/UPGRADING_TO_2.0.md).
> [2.2.0 release record](docs/releases/v2.2.0.md) · [npm verification](https://github.com/WSattazahn/caveat-lang/actions/runs/53096682470) · [PyPI verification](https://github.com/WSattazahn/caveat-lang/actions/runs/53096686560) · [What Caveat is for (one page)](https://wsattazahn.github.io/caveat-lang/about.html)

**Try a correction with Node 20 or later.**

```sh
npx --yes --package=caveat-lang@2.2.0 caveat-lang demo correction
npx --yes --package=caveat-lang@2.2.0 caveat-lang completion demo
```

The first demo follows a test result into a claim that the fix is ready. The second actually changes a program, reruns the tests and shows how two passing scenarios can still cover the wrong copy. Use [completion checks](kit/docs/COMPLETION.md) to require the right scenario IDs and a separate approval for the delivery. Run `completion watch` while editing to hear when the evidence changes.

For a decision you might need to revisit, send facts and reasons to [the local Ripple tools](kit/docs/MCP.md#record-a-decision-without-writing-a-program). Keep the returned ledger, preview a correction and apply it only when confirmed. There is no Caveat source to write. See [the handoff trial](experiments/ripple-handoff/README.md) for the first replay failure and how a fresh agent handled the correction.

**From a built checkout** run `npm run demo:agent-release`. Two test runs
pass, then one file changes under the same name. A fresh process checks
which release decisions still stand. Try the [release demo](experiments/agent-release/README.md)
or [measure voluntary tool use](experiments/agent-adoption/README.md).
The compact handoff command in this demo is unreleased.

## When Caveat is useful

Use Caveat when decisions get revisited and someone — a user, a reviewer, or another agent — will later ask *"why was this done, and what changes now that this reading was wrong?"*

| Use case | What Caveat gives you | Example |
| --- | --- | --- |
| **Agent undo lists & tool corrections** | Withdraw a bad tool output; reopen only the actions whose frozen grounds depended on it, keeping every original reason intact | [15-minute agent undo-list tutorial](docs/tutorials/agent-undo-list/README.md) |
| **Release, deploy & approval gates** | Record test readings, named thresholds, caveats, and explicit grants (`permitted by`) separately from grounds; reopen when a check is withdrawn or ages | [Engineering readiness](kit/examples/readiness/README.md) · [Verify a PR before merge](actions/verify-pr/README.md) · [PR ledger Action](actions/pr-ledger/README.md) · [Stale test evidence](docs/tutorials/stale-test-evidence/README.md) |
| **Multi-agent handoffs** | Pass a compact save to a sub-agent, enforce foreclosures (`irreversible forecloses`), hold changes mid-task, and keep sub-agent caveats on return | [Handoff example](kit/examples/handoff/README.md) |
| **Doing the work a decision asks for** (from 1.7.0) | The task runner starts your own code for each decision waiting on work, retries it with the same key each time (so a payment service that checks the key is not charged twice), and, when retries run out, records a stop so your program can hand the request to a person; untrusted task code can run in a box that reaches only the files, clock, randomness and web sites you grant | [Task runner examples](examples/tasks/README.md) · [Runner 0.1](spec/caveat-runner-0.1.md) |
| **Auditable decision memory** | Inspect decisions with `caveat explain`, trace forward impact with `caveat dependents`, search past ledgers with `caveat find`, or step a ledger over MCP (`caveat_dispatch`, `caveat_find`) | [Project's own ledger](ledger/README.md) · [Retracted studies](kit/examples/retractions/README.md) |

**When plain code is better:** one-off actions nobody will revisit, hot inner loops (events take tens of microseconds in WebAssembly), or programs where no one will ever ask *"why?"*.

## Try it in 60 seconds

In an empty directory with Node 20 or later (no Rust installation needed):

```sh
npm init -y
npm install caveat-lang@2.2.0
```

From Python 3.9 or later, `pip install caveat-lang` installs the same runtime at the same version ([Python guide](python/README.md)).

Paste this "hello, world": one piece of evidence, one decision resting on it, and one event that withdraws the evidence and reopens the decision:

```sh
cat > hello.cav <<'CAV'
claim safe_to_ship;
evidence ci from "the CI run";
evidence rerun from "a rerun of CI";
readings tests from ci limit 2;
decisions ship limit 2;

event ci_passed;
event ci_was_wrong;

on ci_passed sample tests = 1 supports safe_to_ship;
on ci_passed commit ship because enough using latest(tests);
on ci_was_wrong reveal rerun opposes safe_to_ship;
on ci_was_wrong withdraw latest(tests) because rerun;
on ci_was_wrong reopen ship because rerun;
CAV
printf '%s\n' '{"event":"ci_passed"}' '{"event":"ci_was_wrong"}' > hello.events.jsonl
npx --no-install caveat-lang explain hello.cav hello.events.jsonl
```

Part of what it prints:

```text
    ship@1 = 1  reopened
      based on tests@1
      tests@1: observed at #1 ci_passed
      tests@1 has since been withdrawn at #2 because rerun
      #1 ci_passed: committed because tests@1
      #2 ci_was_wrong: reopened because rerun
```

The decision was reopened when the CI result it rested on was withdrawn, and it still records what it was originally based on.

To check the installation, watch a multi-revision agent lifecycle (`observe` → `assess` → `retract` → replace), or scaffold the starter project with scenarios:

```sh
npx --no-install caveat-lang doctor
npx --no-install caveat-lang demo agent
npx --no-install caveat-lang init
npx --no-install caveat-lang test umbrella.scenarios.json
npx --no-install caveat-lang explain umbrella.cav events.jsonl
```

`caveat-lang` is the unambiguous CLI command; `caveat` is supported shorthand ([CLI names](kit/docs/NAMES.md)).

## Start here

| If you want to… | Start here |
| --- | --- |
| **Understand the value in 2 minutes** | [What Caveat is for](https://wsattazahn.github.io/caveat-lang/about.html) · [Why Caveat](docs/WHY_CAVEAT.md) |
| **Compare evidence correction with TypeScript** | [Museum decision record](experiments/museum-record/README.md) |
| **Give an agent an undo list in 15 minutes** | [An agent with an undo list (tutorial)](docs/tutorials/agent-undo-list/README.md) |
| **Walk through Caveat step by step** | [Getting started](kit/docs/GETTING_STARTED.md) · [Worked example](kit/docs/WORKED_EXAMPLE.md) |
| **Connect an agent over MCP (local or hosted)** | [MCP server](#mcp-server) · [MCP setup & limits](kit/docs/MCP.md) |
| **Write `.cav` programs cleanly** | [Authoring card](kit/docs/AUTHORING_CARD.md) · [Caveat on one page](kit/docs/REFERENCE.md) · [Authoring guide](docs/AI_AUTHORING.md) |
| **Use Caveat from your program (JS, Python, HTTP, MCP)** | [Use Caveat from your program](docs/USE_FROM_YOUR_PROGRAM.md) · [Integration starter](kit/docs/STARTER.md) · [Python native package](python/README.md) · [Python `caveat serve` example](kit/examples/agent-evidence/README.md) · [Agent quickstart](kit/docs/AGENT_START.md) |
| **Use Caveat in a game** | [Caveat in a game](kit/docs/GAMES.md) · [Intel betrayal example](kit/examples/intel-betrayal/README.md) |
| **Find merges that relied on a disputed test result** | [Explore 311 real merges in a read-only simulation](https://wsattazahn.github.io/caveat-lang/pr-impact.html) |
| **Try the simulation on a public repository** | [Choose a CI check and dispute individual passes](https://wsattazahn.github.io/caveat-lang/pr-pilot.html) · [15-minute pilot guide](docs/pilot/ENGINEERING_READINESS.md) |
| **See three agents share one ledger in your browser** | [Three agents, one record](https://wsattazahn.github.io/caveat-lang/agents.html) |
| **Test withdrawal guarantees in your browser** | [Try to break this](https://wsattazahn.github.io/caveat-lang/break.html) |
| **Check what is proved, tested, and promised** | [What is checked, and how](docs/VERIFICATION.md) · [Compatibility commitment](docs/COMPATIBILITY.md) · [Limits](docs/LIMITS.md) |
| **Browse every language & kit specification** | [Documentation index](kit/docs/README.md) · [`spec/`](spec/) |
| **Report a missing capability** | [Agent feature requests](AGENTS.md#report-a-capability-missing-from-a-real-integration) |
| **See what each release changed** | [Release history](#release-history) |

### Try it with a coding agent

Give a coding agent this prompt in an empty directory:

```text
Install the caveat-lang npm package (Node 20 or later) in this empty directory,
run `npx --no-install caveat-lang demo ripple` to see how a withdrawn fact
reopens dependent decisions, then run `npx --no-install caveat-lang init`.
Read `npx --no-install caveat-lang guide card` before writing Caveat source.
In umbrella.cav, raise the rain chance needed to commit the umbrella decision
from 50 to 60. Add a scenario to umbrella.scenarios.json showing that a 55%
forecast leaves the advice at "No decision yet". Run
`npx --no-install caveat-lang check --unused --names umbrella.cav` and
`npx --no-install caveat-lang test umbrella.scenarios.json`, then run
`npx --no-install caveat-lang explain umbrella.cav events.jsonl` and tell me
what umbrella@1 rests on and why it was reopened. Change no other files.
```

The three scenarios pass, and `explain` shows `umbrella@1` still resting on `rain_chance@1` and its `forecast_is_old` caveat after `sky` reopened it. From 2.2.0 (or in a checkout via `node kit/bin/caveat.mjs`), `caveat-lang lookup <term>` searches the reference offline and `caveat-lang verify umbrella.cav` runs `check --unused --names` and sibling scenarios in one load. For Claude Code, install the authoring skill (`claude plugin install caveat-author@caveat-lang`) or the zero-writing change tracker ([`caveat-ripple`](plugins/caveat-ripple/README.md): `claude plugin install caveat-ripple@caveat-lang`) after `claude plugin marketplace add WSattazahn/caveat-lang`.

## Principles and capabilities

For the thinking behind Caveat, read [The Caveatist way](docs/WHY_CAVEAT.md#the-caveatist-way).

> Say what you know, and what it rests on.  
> Carry the caveats honestly.  
> Give uncertainty the attention its consequences deserve.  
> Act when there is enough to proceed.  
> Remember why you chose, and remain willing to choose again.

These are the project's principles, not license conditions: Caveat is MIT-licensed and using it requires adopting none of them.

- **Values carry their evidence.** Every number computed from an observation carries that evidence and its caveats through every sum, comparison, function call, and label.
- **Explanations are checked against recorded dependencies.** Anything a program shows can say *why* (`because`), and the runtime refuses a citation outside the value's recorded dependencies (`evaluation/ungrounded_citation`). That does not prove the evidence true or the explanation complete.
- **Decisions remember.** A decision freezes its grounds (and separately its grant, `permitted by`, and named `threshold`s), reopens under authored rules or triggers when evidence changes or is withdrawn, and keeps an ordered `decision_journal`.
- **Late knowledge qualifies without rewriting the past.** `qualify` and `unqualify` reach current values built on the evidence; earlier decision records keep what they knew at commit time.
- **Refusals leave no trace.** An authored `reject`, missing permission, out-of-range input, or resource-limit refusal rolls back the entire event atomically; hosts inspect structured [dispatch outcomes](spec/caveat-dispatch-0.1.md) before acting.
- **Complements platform governance.** Caveat records supplied evidence and authored policy; it does not sign saves, authenticate evidence, or authorize external actions ([threat model](docs/THREAT_MODEL.md), [restore trust boundary](docs/RESTORE_TRUST_BOUNDARY.md)). The runtime never acts; the task runner (`caveat-lang/run` and `caveat run`, from 1.7.0) starts only the caller-supplied tasks it is given, for requests waiting when it starts them.

## What Caveat makes part of the language

These mechanisms can also be implemented in a general-purpose language through application code or libraries. Caveat supplies them together as language and runtime facilities; the comparison is about what an author has to build and keep in sync, not what another language can express.

| | Caveat | In a general-purpose language |
| --- | --- | --- |
| **Explanations** | `bind label = "Could be a duskcap" when … because contradiction;` The runtime checks cited evidence and caveats against recorded dependencies. | Implement dependency tracking and citation checks, or use a library that supplies them. |
| **Caveats through computation** | `qualified(1, taste, tasted_in_dark)` carries evidence and caveats through computations that use it. | Use provenance-aware values and operations to propagate the same information. |
| **Late caveats** | `qualify taste with taste_faded;` qualifies current values built on the taste while earlier decision records retain their frozen caveats. | Track dependencies or resolve qualifications when read, and freeze decision records. |
| **Decisions that remember** | `commit`, `reopen`, `hold`/`release`, `resolve`, and decision-series revisions retain each revision's grounds and publish changes in `decision_journal`. | Implement decision records, frozen bases, and an ordered change journal. |
| **Grounds and lineage** | The runtime distinguishes a value's content grounds from its wider control lineage and enforces grounds ⊆ lineage. | Represent both kinds of dependency and enforce their relationship in code or a library. |
| **Atomic events** | `reject "already absorbed";` rolls back the event's changes to the Caveat session. | Use transactions, immutable state, or explicit rollback to publish changes atomically. |

Citation checking establishes that cited dependencies were recorded; it does not establish that supplied evidence or authored explanation prose is true, or that a citation is exhaustive.

## The evidence: the glowcap benchmark

The [glowcap benchmark](experiments/glowcap/RESULTS.md) implements the same game beat in Caveat and in TypeScript against:

- a frozen, pre-registered scenario suite;
- sixteen change requests across eight rounds (including blind rounds by fresh authors);
- seeded differential fuzz comparing accepted and rejected events, views, and save/resume behavior.

[The results file](experiments/glowcap/RESULTS.md) records every round's change cost, size, first-run passes, and verdict — including the rounds TypeScript won — and the weak spots that became Caveat's language work list. Fresh-agent authoring trials are also recorded in [`experiments/agent-authoring/`](experiments/agent-authoring/v1/RESULTS.md) ([v1](experiments/agent-authoring/v1/RESULTS.md), [v2](experiments/agent-authoring/v2/RESULTS.md), [v3](experiments/agent-authoring/v3/RESULTS.md), [v4](experiments/agent-authoring/v4/RESULTS.md)).

What Caveat costs is in [Limits](docs/LIMITS.md), and what is formally proved versus tested is in [What is checked, and how](docs/VERIFICATION.md) ([Lean model](proofs/lean/README.md)).

## A taste

```caveat
event absorb target kind mushroom, sort in glowcap duskcap;

for mushroom as $m {
    on absorb when $m_here and $m_consumed == 1 reject "already absorbed";
    on absorb when $m_here and sort == sort.glowcap
        set support = support + qualified(1, absorb_$m);
    on absorb when $m_here and sort == sort.duskcap and committed(trust)
        reopen trust because absorb_$m;
    on tick when $m_tasted_at >= 0 and now - $m_tasted_at >= 60
        qualify taste_$m with taste_faded;

    bind $m.label = "Probably a glowcap" when $m_unknown and probably_safe because support;
    bind $m.label = "Could be a duskcap — taste first" when $m_unknown and uncertain because contradiction;
};
```

Read [Why Caveat](docs/WHY_CAVEAT.md) for side-by-side TypeScript and Caveat code. To write your first program, start with the [authoring card](kit/docs/AUTHORING_CARD.md) and [authoring guide](docs/AI_AUTHORING.md).

## MCP server

The 2.2.0 npm package includes a local MCP server, `caveat-lang mcp`, with seven authoring and ledger tools and three tools for working directly with facts and decisions. It runs over stdio and needs Node 20 or later. Add it to an MCP client's configuration:

```json
{
  "mcpServers": {
    "caveat-language": {
      "command": "npx",
      "args": ["-y", "caveat-lang@2.2.0", "mcp"]
    }
  }
}
```

For hosted access, connect to `https://caveat-mcp.waltersattazahn.workers.dev/mcp` over Streamable HTTP. The [2.2.0 hosted check](docs/releases/v2.2.0-mcp-hosted.json) exercised all ten tools on both MCP profiles. The [local check](docs/releases/v2.2.0-mcp-install.json) exercised the same tools over stdio. The Worker deploys independently, so check its version and `tools/list` when you connect. See the [hosted limits and privacy terms](hosted-mcp/README.md).

| Tool | Inputs | Result |
| --- | --- | --- |
| `caveat_validate` | source | Whether the program loads and what it declares |
| `caveat_check` | source, optional strict, caveat2 | Authoring diagnostics and suppressed warnings |
| `caveat_test` | source, scenarios, optional defaults | Scenario results, invariant checks, and check warnings |
| `caveat_explain` | source, optional events, brief, currentOnly, undoList, defaults | Decisions, their exact grounds, caveats, and history |
| `caveat_dependents` | source, subject, optional events, defaults | What depends on the named evidence, stream, or caveat |
| `caveat_dispatch` (from 1.5.0) | source, optional save, moduleBindings, events, brief, currentOnly, undoList, defaults | The explanation after the events and the compact save to pass back next time |
| `caveat_find` (from 1.5.0) | source, records, query, optional defaults | Past decisions matching every word, with their grounds and whether they still stand |
| `caveat_record` | JSON entries, a ledger, or both | A ledger to keep and the current status of each decision |
| `caveat_what_if` | ledger, fact | A preview of which decisions would reopen, with the original ledger unchanged |
| `caveat_reconsider` | ledger, fact, reason | An updated ledger with the withdrawal recorded and affected decisions reopened |

From 1.9.0, `brief: true` requests a shorter explanation. Add `currentOnly: true` to focus on current revisions and the evidence they use. From 1.10.0, `undoList: true` adds the decisions that went out on evidence withdrawn later, and `caveat2: true` flags the lines Caveat 2.0 reads differently.

The first seven tools take inline Caveat source. The last three take JSON facts and decisions directly. Keep `report.ledger` between calls. The local server runs each call in a fresh subprocess with a 10-second limit. It speaks MCP `2026-07-28` and `2025-11-25`. [MCP setup and limits](kit/docs/MCP.md) covers the protocol, result format, limits, and host configs. A tool's report does not authorize an external action or authenticate its evidence.

## Interactive demos and games

Everything below runs in the browser on the WebAssembly runtime (demonstrations, not part of the npm package's compatibility promise):

- **[What Caveat is for](https://wsattazahn.github.io/caveat-lang/about.html)** — one-page overview, runnable example, and limitations.
- **[Three agents, one record](https://wsattazahn.github.io/caveat-lang/agents.html)** — three agents (`security`, `perf`, `comms`) contribute to one release ledger; withdraw one stale source and see selective reopening with live `caveat explain` and `caveat dependents` (`web/agents.cav`).
- **[Try to break this](https://wsattazahn.github.io/caveat-lang/break.html)** — one precise claim about withdrawing evidence, checked step by step against five rules in your browser.
- **[Glowcap explainer](https://wsattazahn.github.io/caveat-lang/glowcap.html)** — start with **Change what you know**: make a trust decision in one click, learn something new in a second, and see what reopened and what stayed frozen (`game/glowcap.cav`).
- **[Night Wood](https://wsattazahn.github.io/caveat-lang/)** — three small games whose rules are Caveat programs, written for the 2.0 defaults ([how each one uses the language](docs/NIGHT_WOOD.md)):
  - **[Hearsay Gorge](https://wsattazahn.github.io/caveat-lang/hearsay-gorge.html)**, a bridge puzzle: catch a bird making things up, and every plank laid on its word falls (`game/hearsay_gorge.cav`).
  - **[Doubtful Stew](https://wsattazahn.github.io/caveat-lang/doubtful-stew.html)**, a push-your-luck week of suppers: doubts go into the pot with the food, and have to be owned up to before serving (`game/doubtful_stew.cav`).
  - **[Owl on Watch](https://wsattazahn.github.io/caveat-lang/owl-on-watch.html)**, in real time: a hoot stands only as long as the look behind it is fresh (`game/owl_on_watch.cav`).

The earlier games (Trail Rescue, Light the Way, The Last Beacon, Moon Garden, Mr. Caveat and The Door) are no longer on the site. Their programs stay in [`game/`](game/), where the runtime's tests use them.

### Build and play

With `rustup` and Node.js 20 or newer installed, run from the repository root (`rust-toolchain.toml` pins the compiler and installs the WebAssembly target on first use):

```sh
cargo install wasm-bindgen-cli --version 0.2.104 --locked
npm ci
npm run build
npm run serve
```

The build also writes `dist/pkg-reactive/` (the reactive-only runtime built with `--no-default-features`, about a fifth smaller). Open `http://127.0.0.1:4173/` for the games, or `about.html` and `glowcap.html`.

To play *The Last Beacon* in a terminal without a browser:

```sh
cargo run --manifest-path runtime/Cargo.toml --bin caveat -- --game game/the_last_beacon.cav
```

### Verify

```sh
cargo test --manifest-path runtime/Cargo.toml
cargo clippy --manifest-path runtime/Cargo.toml --all-targets -- -D warnings
npm run test:kit
npm run test:ledger
npm run test:slime-glow
npx playwright install chromium
npm run test:night-wood
npm run test:night-wood-pages
```

Run `npm run build` before the Node and Playwright suites (`npm run test:kit`, `npm run test:kit-package`, `npm run test:night-wood`, `npm run test:night-wood-pages`, `npm run test:slime-glow`, `npm run test:trail-rescue`). See [developing the kit](docs/KIT_DEVELOPMENT.md) and [what is checked, and how](docs/VERIFICATION.md) for the full test matrix.

## Open questions

Problems Caveat has not solved. Each is a reason to read a record with care,
and a place where help is welcome.

- **Who said so, and is it true?** Caveat records the evidence and events a
  host supplies. It does not check that evidence is true, who sent an event,
  or that a saved history happened. Can a record carry proof of who supplied
  each piece of evidence, without making Caveat a signing service?
- **Does a record help a reviewer?** The case for Caveat is that a reviewer
  catches a bad decision sooner when its reasons are in a checkable record.
  That has not yet been shown on real decisions.
- **Can people read the record?** `explain` prints what each decision rests
  on, but the rules behind it are code. How should a record read for someone
  who will never read the program?
- **Records that read differently than they seem.** A few 1.x defaults record
  more or less than a reader expects, such as `min` resting on every value it
  compared ([threat model](docs/THREAT_MODEL.md#in-short)). The
  [2.0 list](docs/2.0-CANDIDATES.md) collects them; each needs a release that
  may change what old programs record.
- **Long histories.** Windows retire old records, but some reason chains keep
  growing, and in some programs each event costs more as the record holds
  more names ([Limits](docs/LIMITS.md)). What should a record that runs for
  years keep?
- **Many writers.** A record has one writer at a time. How should several
  agents, in several processes, share one record and still agree on its order?
- **Verified results as evidence.** A decision can rest on a Lean theorem today
  ([Lean bridge](examples/lean-bridge/README.md)). What should it record when
  a verified program's own assumptions turn out wrong?

## Release history

All releases from 1.0.0 honor the [compatibility commitment](docs/COMPATIBILITY.md): within 1.x and within 2.x a minor only adds, and every 2.x release restores the saves of 1.x and earlier 2.x releases. 1.10 gets security fixes until June 30, 2027. Full verification receipts and checksums live in [`docs/releases/`](docs/releases/).

- **2.2.0** ([release record](docs/releases/v2.2.0.md)) adds offline `lookup`, single-command `verify`, Ripple tools for correcting evidence, and `completion` checks that can catch a passing test against the wrong file.
- **2.1.0** ([release record](docs/releases/v2.1.0.md)) adds `caveat-lang guide`, which prints a first page and the package's own documents by topic, offline, and `caveat-lang demo ripple`, which shows one wrong fact reopening the decisions built on it, several steps away included. [SECURITY.md](SECURITY.md#what-caveat-can-access-and-why) says what the package can access, and why. The runtime is 2.0.0's.
- **2.0.0** ([release record](docs/releases/v2.0.0.md)) makes the four defaults 1.10.0 announced what a program and a host get where they do not say otherwise: a rule passed over by its route costs no work, an irreversible commit checks everything it read, `min` and `max` rest on the value they return, and the JavaScript kit's `dispatchView` returns the reused, read-only view. Saves from 1.x keep the 1.x reading, and `defaults: 1` asks for it. See [Upgrading to 2.0](docs/UPGRADING_TO_2.0.md).
- **2.0.0-rc.1** ([release record](docs/releases/v2.0.0-rc.1.md)) was the release candidate for 2.0.0, with the same runtime and libraries.
- **1.10.0** ([release record](docs/releases/v1.10.0.md)) announces the four defaults [Caveat 2.0 changes](docs/UPGRADING_TO_2.0.md) and adds the ways to prepare (`caveat check --caveat-2`, `--defaults 1`), `caveat explain --trusted`, the undo list through MCP, `caveat serve` and `caveat run`, and `min`, `clamp` and program functions in a `resolve` value.
- **1.9.0** ([release record](docs/releases/v1.9.0.md)) adds [Reinstatement 0.1](spec/caveat-reinstatement-0.1.md), shorter explanations in the npm CLI and MCP tools, and offline replay of recorded boxed tasks with `verify-try` in Node and Python.
- **1.8.0** ([release record](docs/releases/v1.8.0.md)) adds [Evidence Triggers 0.1](spec/caveat-evidence-triggers-0.1.md), optional event logging for `caveat serve`, optional input records for boxed tasks and a [task runner example](kit/examples/task-runner/README.md).
- **1.7.0** ([release record](docs/releases/v1.7.0.md)): adds the task runner (`caveat-lang/run`, `caveat run`, `caveat_lang.run`, `python -m caveat_lang run`), which runs caller-supplied tasks for waiting decision requests with retries, idempotency keys, `lookup` and handoff to a person; boxed WebAssembly tasks (`caveat-lang/box`, `caveat run --component`, `create_wasmtime_box`) that run untrusted task code with only the files, clock, randomness and web origins they are granted; and **Decision Series Windows 0.1** (`decisions NAME window N`), so a decision series keeps taking revisions while old ones retire and depart. Includes the review fixes D117–D138.
- **1.6.0** ([release record](docs/releases/v1.6.0.md)): promotes **Choices 0.1** (`choose`, `lowest`, `highest`) to stable; adds starter host `agent` / `scope` / `waitingRequest` / `dependents` and opt-in `events.jsonl` logging with loopback `store.lock`; adds loopback HTTP mode (`caveat serve --http PORT`), Python typing declarations (`caveat types --python`), optional `agent` on MCP event inputs, full Python package parity (`what_if`, `explain`, `dependents`, `undo_list`, `open_host`, `file_store`, `memory_store`, `scope_session`, `replay_onto` sharing Node's disk format and lock), and the [Use Caveat from your program](docs/USE_FROM_YOUR_PROGRAM.md) guide; includes all four 1.5.1 fixes (D113–D116).
- **1.5.1** ([release record](docs/releases/v1.5.1.md)): a reused view keeps a leading U+FEFF, rounds an examine cost of 2^56 or more as `JSON.parse` does, and gives each empty list its own array (D113–D115). Under `work skips other routes;`, a `true` ends a guard's route, as Routed Work 0.1 says, and saves 1.5.0 wrote keep 1.5.0's count (D116).
- **1.5.0** ([release record](docs/releases/v1.5.0.md)): adds six language profiles (`sum`/`any`/`all` across members, `grounds_of`, `sample … with` reading caveats, named `threshold`s, `work skips other routes;`, and `state … unset` / `is_set` with refusal code `evaluation/unset_state`), `caveat find` and `caveat_find`, the `caveat_dispatch` MCP tool, incremental reused views (`dispatchView(..., { reuse: true })`) with compact binary wire patching, opt-in `check` (`--withdrawals`, `--names`), `explain` (`--later-caveats`, `--lineage-notes`) and `review --all --summary` flags, and `whatIf(..., { agent })`. Delivers the module-binding correction (`moduleBindings` restore option), removes restore's 16 MiB state-save cap, fixes runtime and restore validation findings (D027–D105), and speeds up event dispatch and view patching.
- **1.4.1** ([release record](docs/releases/v1.4.1.md)): fixes `withdrawn` propagation through `committed(D)`, `reopened(D)`, and `in_basis(D, E)` (D026), and refuses oversized computed text as `limit/text_limit` instead of ending the session (D025).
- **1.4.0** ([release record](docs/releases/v1.4.0.md)): adds `agent` sender declarations, `withdraw every`, `only_if`, `carries_any`, reversible foreclosure, `irreversible strict`, `caveat review`, ledger sets (`review --all`), `session.whatIf`, `caveat-lang/handoff`, and `caveat-lang/saves`.
- **1.3.0** ([release record](docs/releases/v1.3.0.md)): adds recorded outcomes (`resolve`, `resolved`, `outcome`, `materialized`) so programs can score forecasts against what happened.
- **1.2.0** ([release record](docs/releases/v1.2.0.md)): adds nested `for` blocks, holds (`hold … because`, `release`, `on_hold`), `irreversible forecloses`, positional replay saves, and selected view fields.
- **1.1.0** ([release record](docs/releases/v1.1.0.md)): adds `citing`, `retaining … because`, neutral and noted samples, `reading(STREAM, N)`, `in_basis`, `changed` triggers, compact replay saves, and late-qualification propagation through decision reads (D015).
- **1.0.3** ([release record](docs/releases/v1.0.3.md)), **1.0.2** ([release record](docs/releases/v1.0.2.md)), **1.0.1** ([release record](docs/releases/v1.0.1.md)): patch fixes for caveat take-back and windowed departure interaction (D012–D014, D016, D018, D020).
- **1.0.0** ([release record](docs/releases/v1.0.0.md)): first stable release establishing the 1.x compatibility promise; earlier 0.1.0 release candidates (`rc.1`–`rc.20`) are archived in [`docs/releases/`](docs/releases/).

## Repository layout

- `runtime/` — Rust reference runtime (native + WebAssembly) and `runtime/prelude.cav`
- `kit/` — the `caveat-lang` npm package (CLI, Node/browser library, MCP server, starter, docs, examples, tests)
- `spec/` — versioned language, runtime, save, view, CLI, and kit specifications
- `docs/` — guides (`AI_AUTHORING.md`, `WHY_CAVEAT.md`, `LIMITS.md`, `COMPATIBILITY.md`, `VERIFICATION.md`, tutorials, release records)
- `hosted-mcp/` — Cloudflare Worker hosting the published `caveat-lang` MCP server over Streamable HTTP
- `plugins/` & `skills/` — Anthropic (Claude Code/Cowork/apps) and OpenAI (ChatGPT/Codex) Caveatist plugin & skill packaging, and [`caveat-ripple`](plugins/caveat-ripple/README.md), an optional Claude Code plugin that links each change an agent makes to what it took content from
- `python/` — native PyO3 Python bindings (`caveat_lang`) matching the npm kit byte-for-byte
- `actions/pr-ledger/` — GitHub Action tracking what merged PRs rested on in Caveat
- `editors/vscode/` — VS Code TextMate syntax-highlighting extension for `.cav` files
- `ledger/` — Caveat's own project decision ledger (`project.cav`, `events.jsonl`, scenarios)
- `proofs/lean/` — Lean 4 mathematical model and conformance theorems
- [Experimental contract runner](experiments/contract-runner/README.md) — check a JavaScript or Python implementation against a Caveat program and replay the first difference
- `examples/` & `tests/` — standalone `.cav` examples and canonical semantic tests
- `game/` & `web/` — playable browser demos, explainers, and `about.html` / `break.html`
- `scripts/` — build, packaging, release-gate, distribution-check, and verification tooling
- `caveatism/` — optional Caveatist philosophy, Archive, Atlas, canon program, and Mr. Caveat artwork

> Do not save CAVEAT by redefining it. If the computational model collapses into an existing paradigm, record the result.

## Official places to get Caveat

Caveat is published only here:

- **Source, issues and releases:** [github.com/WSattazahn/caveat-lang](https://github.com/WSattazahn/caveat-lang)
- **npm:** [`caveat-lang`](https://www.npmjs.com/package/caveat-lang)
- **PyPI:** [`caveat-lang`](https://pypi.org/project/caveat-lang/)
- **MCP Registry:** `io.github.WSattazahn/caveat-lang`, and the hosted server at `https://caveat-mcp.waltersattazahn.workers.dev/mcp`
- **Plugin directories:** the Caveatist plugin `caveat` in Anthropic's and OpenAI's plugin directories
- **Websites:** [wsattazahn.github.io/caveat-lang](https://wsattazahn.github.io/caveat-lang/) for the language, and [mrcaveat.com](https://mrcaveat.com) for Mr. Caveat
- **YouTube:** Mr. Caveat's channel [youtube.com/@MrCaveat](https://www.youtube.com/@MrCaveat)

A package, app, account or site that uses the name and is not linked from one of these places is not ours. Neither Caveat nor Mr. Caveat sells a coin or token, or asks for passwords or card details. If you find a copy that claims to be official, please [open an issue](https://github.com/WSattazahn/caveat-lang/issues). [Is this really Mr. Caveat?](https://mrcaveat.com/real/) says how to tell a fake and how to report one.

## License

Caveat's code and documentation are available under the [MIT License](LICENSE). Third-party components keep their own licenses: the Rust crates compiled into the WebAssembly runtime are listed with their notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The MIT License lets anyone copy, change and republish the code. That makes a copy allowed, not official: a fork or a repackaged copy is not this project, and the name on it does not mean we made or checked it. The official copies are the ones listed under [Official places to get Caveat](#official-places-to-get-caveat).

Report vulnerabilities privately as the [security policy](SECURITY.md) describes; the [threat model](docs/THREAT_MODEL.md) sets out the trust boundaries. [CONTRIBUTING.md](CONTRIBUTING.md) says how to report bugs and what a pull request needs.

## Meet Mr. Caveat

Mr. Caveat is a programming language that got up and started talking. He is Caveat in person: everything he says comes with a caveat, and when one of them turns out to be true, he reopens what he decided instead of pretending he was right all along. His home is [mrcaveat.com](https://mrcaveat.com), where his comics are. His videos are on YouTube: [Where I Come From](https://youtu.be/MV334ONM0tk) and [A Vampire Asks: Is It Dark Out?](https://youtu.be/_3i8lUTt2J0).

The programs in his stories are real Caveat programs, kept here and tested with every change. [Is It Dark Out?](examples/mr-caveat/README.md) is the one from his vampire story: a vampire asks four times whether it is safe to go out, and each yes is reopened when the caveat it rested on comes true. You can run it yourself.

## Culture

Caveatism is the philosophy that grew up around Mr. Caveat; it lives in [`caveatism/`](caveatism/README.md) and is culture, not a contract of the language. The [Archive](caveatism/archive/The-Caveatist-Archive-v1.2.md) and [Atlas](caveatism/atlas/The-Caveatist-Atlas-v1.0.md) are its texts, and [the canon](caveatism/canon/README.md) keeps the Archive as a Caveat program with scenarios.

![Mr. Caveat holding a fortune ticket whose fine print runs off the card](caveatism/character/mr-caveat-hero.png)
