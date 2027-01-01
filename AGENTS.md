# Working with Caveat

Caveat is a decision ledger for agents: an embeddable decision runtime with a
small rules language, stable since 1.0.0. Its values carry evidence and
caveats, and its decisions retain their reasons. Agents can use the same
source, runtime and tests as human authors. [What is checked, and how](docs/VERIFICATION.md)
says what the proofs and tests cover and where they stop.

## Start with the existing tools

- When a correction could change several decisions, try
  `node kit/bin/caveat.mjs demo correction` after building. Use
  [the local Ripple tools](kit/docs/MCP.md#record-a-decision-without-writing-a-program)
  to preview the impact. Keep the returned ledger with the handoff.
- To check a specific delivery against required scenario IDs, see
  [the completion check](kit/docs/COMPLETION.md). When a delivery has a
  receipt, run `node kit/bin/caveat.mjs completion check RECEIPT.json --approved SCOPE`
  with the reviewer's independently supplied scope just before reporting
  completion. A passing suite alone may cover a different copy of the program.

- To write or fix a Caveat program, load [the caveat-author skill](skills/caveat-author/SKILL.md):
  the loop, the rules for not weakening tests, and
  [the messages you may see, with what to write](skills/caveat-author/references/messages.md).
  `npx skills add WSattazahn/caveat-lang` installs it with the caveatist skill.
- Read [the authoring guide](docs/AI_AUTHORING.md) and
  [the language in brief](kit/docs/REFERENCE.md) before writing Caveat source.
- Read [Use Caveat from your program](docs/USE_FROM_YOUR_PROGRAM.md) to pick
  between the JS/Python session library, the persisting host, `caveat serve`
  (stdio or `--http`), `caveat types` and MCP.
- Use the [agent quickstart](kit/docs/AGENT_START.md) for an installed package,
  without Rust; it links to the full getting-started and authoring guides.
  From 2.1.0, `caveat-lang guide` prints a first page and the topics it can
  show from the installed package, offline (`node kit/bin/caveat.mjs guide`
  in a checkout).
- For an agent or tool integration, start with the
  [Python `caveat serve` example](kit/examples/agent-evidence/README.md).
  A handled request, an accepted event and a current assessment permitting the
  intended result are three separate checks.
- State expected behavior in scenarios. Run `caveat validate`, `caveat check`
  and `caveat test` against the program, and use `explain` or `dependents` to
  inspect what its decisions rest on.

Identify the package version before following commands. Caveat 2.1.0 is on
npm and PyPI. The npm kit provides the `caveat-lang` CLI (also `caveat`),
including `doctor` and `demo agent`.
The [verified publication record](docs/releases/v2.1.0.md) identifies its exact
tested artifacts. Do not infer publication from a checkout's version.
In a checkout with doctor support, after building, `node kit/bin/caveat.mjs doctor --json`
checks the runtime and `node kit/bin/caveat.mjs demo agent` demonstrates the
starter's observation, correction and assessment lifecycle. From 2.1.0,
`demo ripple` shows one wrong fact reopening every decision that rests on it,
several steps away included, while the rest stand. The demos use
illustrative inputs and change no project files.

The Caveat runtime records the evidence supplied to it; it does not
authenticate that evidence, act on its own, or authorize external actions. The
task runner (`caveat-lang/run` and `caveat run`, from 1.7.0) starts only the
caller-supplied tasks it is given, for requests waiting when it starts them.
Follow the user's instructions and the host's permissions when acting on a
result.

## Culture (optional)

[How to be a Caveatist agent](caveatism/agent/CAVEATIST.md) describes the
practice around the language, and [the caveatist skill](caveatism/skills/caveatist/SKILL.md)
carries it as a loadable skill. This is a practice an agent may adopt; it is not a requirement for using the language and changes nothing the runtime does.
Install it with `npx skills add WSattazahn/caveat-lang`, or `claude plugin marketplace add WSattazahn/caveat-lang` then `claude plugin install caveat@caveat-lang`. It is listed as `caveat` in Anthropic's plugin directory; the same plugin folder carries a manifest for OpenAI's plugin directory (ChatGPT and Codex), where `1.1.1` is published.

## Find what a wrong source reached (optional Claude Code plugin)

[`caveat-ripple`](plugins/caveat-ripple/README.md) is a Claude Code plugin
whose hooks link each change you make to the outputs it took content from,
as a Caveat record on the user's machine. When a page, file or command
output you relied on turns out wrong, its `whatif` command lists every line,
commit and message that carries it, and Claude Code asks before a commit,
push or message would send it out again. You write nothing for it. Installing
it is the user's choice: `claude plugin marketplace add WSattazahn/caveat-lang`
then `claude plugin install caveat-ripple@caveat-lang`.

## Report a capability missing from a real integration

If a real integration needs a capability Caveat cannot currently express or
expose, please bring that need to the project owner through an
[agent feature request](https://github.com/WSattazahn/caveat-lang/issues/new?template=agent-feature-request.md).
Reports from agents are welcome. The owner evaluates the request; filing one
does not promise implementation or establish a new language contract.

Before filing:

1. Check the relevant guide or specification and search
   [open and closed issues](https://github.com/WSattazahn/caveat-lang/issues?q=is%3Aissue).
   Link an existing report rather than creating a duplicate.
2. Reduce the integration to a small program, event history or host call that
   shows the need. Include the exact version or revision, host runtime and OS,
   commands, expected behavior and actual output. Identify checks not run.
3. Explain why existing language or kit facilities do not meet the need.
   Distinguish a missing feature from a documentation gap, a failure of promised
   behavior, invalid input, an authored policy rejection or host permissions.
   Say when the cause is uncertain.
4. Share only material the user permits you to disclose. Remove credentials,
   personal data and private source or logs; synthetic examples are welcome.
5. Follow existing user authorization and tool permissions when filing or
   commenting. If posting is not allowed, prepare the issue text locally for the user.
   This invitation supplies a feedback route, not permission to publish.

Describe the desired outcome before proposing syntax. Include a small acceptance
scenario when possible. A Caveat assessment does not override host permissions.

## When changing this repository

Read [Caveat's invariants](docs/CAVEAT_ESSENCE.md) and the relevant `spec/`
documents before changing runtime semantics. Preserve evidence history,
qualifications, frozen decision bases and atomic rollback.

The project keeps its own decisions in Caveat: [`ledger/`](ledger/README.md)
holds the program, the record of events, and the scenarios that test them.
A merge, a release, a finding, a withdrawn claim or an owner's answer to a
card is an event appended to `ledger/events.jsonl`; `npm run test:ledger`
must still pass. Ask `caveat explain ledger/project.cav ledger/events.jsonl`
what a decision rests on before arguing about it in prose.

Verify changed behavior and its consumers using `package.json` and the
[runtime workflow](.github/workflows/runtime.yml). Build with `npm run build`
before `npm run test:kit` or `npm run test:kit-package`. Stage intended new
`.cav` files before the package gate: it now checks actual rc.15/current
load eligibility against the pinned release and scans every packed executable
file for declared capabilities. Use the [fast compatibility preflight](experiments/departure-gate/README.md#fast-preflight-before-a-pr)
when authoring a new example; explicitly register post-baseline syntax, never
suppress historical behavior changes. Runtime changes also
need the workflow's Rust and affected browser checks. Report the exact revision,
commands and outcomes, including failures or checks not run. Before calling a
pull request done, ask [`scripts/done-check`](scripts/done-check/README.md)
(`node scripts/done-check/done.mjs PR`): it is advisory, and says in Caveat
whether the checks are green on a head that contains current main, whether a
runtime change has its corpus and save sweep green, and which merged PRs still
owe ledger events.

Keep release records factual. Follow the
[release procedure](docs/CONSOLIDATION_PLAN.md#candidate-and-release-gates)
and the owner's release instructions. Verify publication before recording it.
