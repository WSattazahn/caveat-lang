# Hosted Caveat MCP server

The `caveat-lang` MCP tools (`caveat_validate`, `caveat_check`, `caveat_test`,
`caveat_explain`, `caveat_dependents`, `caveat_dispatch`, `caveat_find`,
`caveat_record`, `caveat_what_if`, `caveat_reconsider`) over Streamable HTTP
run as a Cloudflare Worker at `https://caveat-mcp.waltersattazahn.workers.dev/mcp`. ChatGPT and
Codex reach it through the Caveat plugin (`plugins/caveat/.codex-plugin/mcp.json`).

It serves the published npm package, pinned in `package.json`, not this
checkout: its tools, schemas, argument checks, operations and WebAssembly
runtime are the package's own files. Answers match `npx caveat-lang mcp` over
stdio (with hosted-specific onboarding text and the scenario-step cap in tool descriptions);
`test/handler.test.mjs` checks schemas and results side by side, and
`test/worker.test.mjs` runs the bundled Worker in local workerd.

## How it differs from stdio

- Stateless HTTP: each POST carries one JSON-RPC message and gets one JSON
  response. There is no session ID, no server-to-client stream (GET answers
  405) and no batching. Tools can be listed and called without `initialize`.
- `initialize` answers with the version the client asks for when it is
  2025-11-25, 2025-06-18 or 2025-03-26, else 2025-11-25. 2026-07-28 requests
  carry their version in `_meta`, as over stdio.
- Every call opens a fresh session, but the WebAssembly instance lives as long
  as the isolate. The call that traps it reports a runtime error; the next call
  gets a fresh instance (`src/runtime-loader.mjs`). The package's glue keeps its
  instance in module state, so `scripts/runtime-factory.mjs` wraps it into
  `src/generated/runtime-factory.mjs`, which every build and `npm test`
  regenerate from the pinned package.
- Limits: 4 MiB per request and response, the package's argument limits, and
  60 requests a minute per IP address in each Cloudflare location (a rate
  limiting binding, best effort). `caveat_test` runs at most 16 scenario steps
  per call, counting repeated sends (`testSteps` in `src/worker.mjs`), to stay
  within the free plan's CPU; a larger call gets a `limit` error suggesting
  smaller calls, `caveat_explain` for long histories, or the local server, and
  the hosted `caveat_test` description states the cap. Cloudflare stops a call
  that runs out of CPU.
- OpenAI's portal verifies the domain by fetching
  `/.well-known/openai-apps-challenge`. The Worker serves the token from the
  `OPENAI_APPS_CHALLENGE` secret (`npx wrangler secret put OPENAI_APPS_CHALLENGE`)
  and answers 404 while it is unset.
- Submitted source, events, saves, prompts and reports are not stored or logged. Content-free usage metrics and temporary Cloudflare request metadata logs are described below; see `web/plugin-privacy.html` and
  `web/plugin-terms.html`.

## First use for agents

Both MCP discovery profiles return a short explanation of when Caveat is useful
and a copyable `caveat_explain` request. The explain tool description repeats
it for clients that only expose tools/list. The fictional example reopens a
museum loan decision when its catalog evidence is withdrawn, without reopening
a cleaning decision based on independent evidence. This is a one-shot
illustration, not a domain policy or a claim that real evidence is correct.
Reopening requires an authored rule. See
[`src/onboarding.mjs`](src/onboarding.mjs) for the exact example that the
local Worker test loads and executes from the actual MCP responses.

## Record and correct decisions

The [verified npm package](../docs/releases/v2.2.0-npm-publication.json) pinned
here supplies ten tools. The Worker deploys separately. Check `initialize`
and `tools/list` on the endpoint before relying on the new tools.

Use [the JSON example](../kit/docs/MCP.md#record-a-decision-without-writing-a-program)
to try the three Ripple tools. Send facts and decisions to `caveat_record`
and keep `report.ledger`. Pass that ledger and a fact ID to `caveat_what_if`
to preview a correction. To confirm it, send the original ledger, fact ID
and reason to `caveat_reconsider`. Keep the updated ledger. Passing it to
`caveat_record` reproduces the corrected decisions in a fresh request.

To check a trusted 2.2.0 tarball locally, run this from the Worker directory.

```sh
node scripts/check-ripple-candidate.mjs /path/to/caveat-lang-2.2.0.tgz
```

This installs the tarball offline in a temporary directory with install
scripts disabled. It exercises the HTTP handler with both MCP protocol
profiles, including a preview, a withdrawal and a replay of the original
ledger. It also runs the handler's stdio comparisons and prints the tested
tarball digest. The release pin and deployment remain unchanged. The
bundled Worker runs the same Ripple probe under `npm test` against its
actual pin. A local handler pass says nothing about a deployed version or
its CPU budget.

## Usage measurement

The Worker emits a request-completed data point for each handled `/mcp`
request and an additional attempt data point for an admitted tool-call
envelope before evaluating its arguments. It classifies the parsed JSON-RPC
method, not optional MCP headers. Registry monitoring is only a self-reported
user-agent hint; it does not establish identity.

The private Analytics Engine dataset `caveat_mcp_usage` has five fixed
string dimensions: phase, method, known tool (or none/unknown), outcome, and
registry hint/unclassified. Its one number is HTTP status (0 for attempts or
exceptions). It stores no IP, session or user ID, raw header, source hash,
program, prompt, argument, report, error message or request ID. Analytics
writes are best effort and never change the tool response. The dataset uses
the event class, not a person, as its sampling key. Cloudflare retains these
data points for three months.

After deployment, run the following in the Analytics Engine SQL API with an
Account Analytics Read token kept outside the repository:

```sql
SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, blob1 AS phase, blob2 AS method,
       blob3 AS tool, blob4 AS outcome, blob5 AS client_hint,
       SUM(_sample_interval) AS count
FROM caveat_mcp_usage
WHERE timestamp > NOW() - INTERVAL '7' DAY
GROUP BY day, phase, method, tool, outcome, client_hint
ORDER BY day DESC, phase, method, tool, outcome
```

- Use only `phase = 'request'` for connection/list/discovery totals and HTTP
  reconciliation. Use `phase = 'tool_attempt'` for admitted attempts; never
  sum attempts and completions as distinct requests.
- `operation_ok` means the tool's structured exit code is zero.
  `program_failure` means a nonzero exit code (a legitimate negative
  validation or test result, not necessarily a server fault). Input/budget/
  runtime/protocol errors are separate. HTTP 200 alone is not a pass.
- Attempts without completed request rows may indicate hard termination,
  dropped metrics or sampling; compare estimates over the same time window.
- Test locally or on a separate test deployment/dataset. For deliberate live
  smoke tests, record the time window and known calls separately; an unlabelled
  call cannot be reliably attributed to an independent user. These counts do
  not estimate unique people, active installations, or intent.
- Invocation logs stay on (owner's decision, 2026-12-14; the rollout plan had
  turned them off on December 15). Cloudflare keeps them for up to seven days.
  Restrict access to logs because Cloudflare request metadata can include IPs
  and headers. A downloaded export stays private, is reduced to summaries
  without IP addresses or headers, and is then deleted, as the privacy notice
  says. Do not put raw records into reports. Change the Wrangler config and the
  privacy notice in the same PR. Analytics Engine remains enabled independently.

See [Cloudflare Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/get-started/)
and its [sampling guidance](https://developers.cloudflare.com/analytics/analytics-engine/sampling/).
The free allowance is 100,000 data points per day; a handled request writes
one, or two for an admitted tool call. A sustained increase in load or
sampling is a reason to review usage and limits.

## Free plan fit

The free plan allows 3 MB compressed script and 10 ms CPU per request.

- Bundle: 5,594 KiB, 1,473 KiB gzip (`npm run check` dry run on `caveat-lang@2.2.0` with Wrangler 4.151.1 on Windows).
- Local timings (`npm run measure`, 2.1.0 on Node 22.24.0, Linux):
  warm median times for validate, check, explain and dependents were under
  1 ms each for the starter program. For its two scenarios (12 steps),
  `caveat_test` took 2.55 ms at the median and 3.35 ms at the 95th percentile.
  The first calls to `caveat_check` and `caveat_test` took 6.0 ms and 33.3 ms
  respectively. These elapsed times vary by machine. Check the Cloudflare
  dashboard for actual Worker CPU usage, especially for cold starts and
  larger scenario files.

## Commands

```
npm ci
npm test
npm run measure
npm run check       # bundle without deploying
npx wrangler deploy # needs wrangler login on the owner's account
```

After publication, run `npm run sync:runtime` here to align the two Worker
manifests with the verified npm receipt for the checkout's kit version.
The command checks the version, tag, registry URL and SHA-512 integrity.
It stops before editing either pin if the receipt is missing or the package
dependency metadata changed. Review the diff, run `npm ci`, `npm test`
and `npm run check`. The local Worker tests cover selective
reopening and evidence reinstatement. They also check that a save returned
with a brief, current-only explanation restores the full decision history.
Deployment is separate.
After deployment, verify the hosted version and call all ten tools under
both supported discovery profiles. Check the reported runtime revision,
WebAssembly digest, exit codes and results. Confirm that preview preserves
the original ledger and replay preserves the correction. Record the times
and number of test calls separately from usage as described in the
[release procedure](../docs/CONSOLIDATION_PLAN.md#distribution-closeout).
