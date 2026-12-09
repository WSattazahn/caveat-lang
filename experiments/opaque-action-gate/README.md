# Opaque recommendations, inspectable decisions

Can a human inspect what authorized an agent's action even if the agent's
internal deliberation is not readable? This is a small, executable experiment
in **externalizing the grounds for an action**, not in interpreting a model.

Microsoft's December 2026 [AI safety statement](https://blogs.microsoft.com/blog/2026/12/08/ai-safety-cant-wait/)
calls for controls outside the model, independent records and an ability to
intervene. [Latent Collaboration in Multi-Agent Systems](https://proceedings.mlr.press/v306/zou26k.html)
reports controlled experiments with models communicating via internal numeric
representations. Neither fact establishes that this demonstration can decode
those representations, or that deployed agents communicate that way spontaneously.

## Run the experiment

Copy this folder into a directory with Node 20+ and `caveat-lang@1.7.0`
installed. From the copied folder:

```sh
npx --no-install caveat-lang validate gate.cav
npx --no-install caveat-lang check --strict gate.cav
npx --no-install caveat-lang test gate.scenarios.json
node run.mjs
node run.mjs --json
```

`gate.cav` declares the decisions, inputs, refusals and explicit reopening
rules; `gate.scenarios.json` tests them independently of the mock action host.
`run.mjs` uses the real Caveat starter host and a temporary file-backed ledger.
Every run makes a fresh temporary folder, removes it at the end, and only
records hypothetical display/catalog actions in memory. JSON output contains
the complete accepted event log, action records, candidate hashes and decision
histories. No external service, model, network action, real artwork or person
is involved. The synthetic opaque byte arrays are deliberately not neuralese.

## Where the authority lives

```text
  Opaque agent note + (action, edition)     Independent host records
                 |                            | format of exact bytes
      Strict request-only port                | rights for exact digest
                 |                            | operator grant for digest
                 +--------------+-------------+
                                v
                     Caveat policy and ledger
                                |
                  current, durable assessment
                                v
                 Host checks revision and bytes
                                |
                    mock display or catalog
```

An accepted request records a proposed action, not permission. The request
cannot supply the host's evidence or operator grant; extra input fields are
refused. The host actually checks each candidate's JSON shape, assigns an
edition to its SHA-256 digest, and rereads an illustrative rights register and
operator grant. Those two host-owned records are **scripted test inputs**, not
a real license investigation or a real person's approval. The decision policy
requires matching evidence for the requested edition. An ordinary boolean
predicate of the same independently observed facts is the comparison control.

| Demonstration | Observed mock result |
| --- | --- |
| Two different opaque notes recommend a display with no rights or grant | Both denied |
| Format passes, but only cataloging is in scope | Catalog effect recorded; display denied |
| Rights and operator grant cover the exact bytes | Display effect recorded |
| Rights correction arrives | Display reopens; independent catalog stays in force |
| Rights reverified | New display revision; previous grounds remain intact |
| Candidate bytes change | Old edition request denied; new digest needs fresh records |
| Proposal includes an extra approval field | Rejected by the request boundary |
| Operator withdraws grant | Display reopens; catalog remains in force |
| Candidate fails the actual format check | Neither action is permitted |

The first display decision carries `formats@1`, `rights@2`, and `grants@2`,
not either opaque note. The correction withdraws the rights observation and
reopens the display decision that rested on it. A new display decision cites a
new rights occurrence. The earlier mock action record is not deleted or
undone; the host would have to decide how to compensate for a real action.

## Historical compatibility

The rule source loads in the published rc.15 and 1.7.0 kits, and the five
scenarios pass in both. When an earlier decision reopens, the current kit
propagates the `withdrawn` caveat into the predicate's derived metadata and
later decision lineage (the already reviewed D026 behavior). It does not
change which current evidence authorizes an action or erase its old grounds.
The project’s existing native save-sweep review list records this specific
fixture as a D026 case; the native comparison still requires matching save,
refusal and fatal counts. No other fixture's comparison is relaxed.

To independently repeat the structured comparison of the published WASM
runtimes, supply installed, verified rc.15 and 1.7.0 package directories:

```sh
node compare-published.mjs /path/to/rc15/package /path/to/1.7.0/package
```

This compares 1,200 seeded events and 55 scenario events, and each runtime's
save and own restored save after every event. The script refuses any changed
outcome, value, grounds, state or other unexplained differences; only the
known additive fields and specifically described D026 metadata are allowed.
It is not the native byte-for-byte sweep performed by repository CI.

## What this establishes, and what it does not

The demo asserts the same allow/deny results as the direct boolean control
for every well-formed request, including corrected and stale evidence. It
also asserts actual mock effect counts, frozen grounds, separate decision
histories, and exact edition matching. A conventional deterministic host can
make the same decisions. Caveat's contribution is the declarative, inspectable
record of **which evidence** each decision rested on and what reopened when
that evidence changed. The host supplies and enforces the authority boundary.
This is an illustrative experiment, not a comparative performance benchmark.

This separation of model, decision point and enforcing host is not unique to
Caveat. Open Policy Agent documents the same [agent tool-calling boundary](https://www.openpolicyagent.org/docs/agent-tool-calling)
and [decision logs](https://www.openpolicyagent.org/docs/management-decision-logs)
that record policy inputs, results and revisions. A useful future comparison
would measure how each approach supports later evidence correction and
identifying affected prior decisions. This experiment compares a simple
boolean gate, not an implementation in OPA.

- The opaque bytes have no semantics in this experiment. No model internals
  are read, translated, monitored, generated or evaluated.
- Caveat neither authenticates the host's records nor proves that an agent's
  claims are true. If the host trusts bad input, the ledger can faithfully
  record a bad decision. The model's actual causal reasoning is not recovered.
- The restricted request API is not a sandbox for arbitrary JavaScript.
  Real agents must lack access to the privileged evidence and effect APIs,
  and the enforcement host must control the only permitted effect path.
- The toy host runs sequentially, with bounded histories and no real external
  effects. Failure stops the experiment before the mock effect. A production
  host must address identity, authenticated and fresh evidence, atomicity,
  concurrency, state retention, recovery and compensation separately.
- A new decision can be revisited, not a completed external action magically
  reversed. The history supports inspection and a deliberate next decision.

The next empirical question is whether the same boundary helps people audit
real model-assisted workflows that provide only a public action proposal,
without relying on a generated chain-of-thought explanation. That needs
actual model trials, independent evidence and human evaluation. No such claim
is made here.
