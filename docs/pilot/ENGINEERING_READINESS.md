# Engineering readiness pilot

If a CI check passed with the wrong configuration, which merged PRs would
you review? Ask one developer outside Caveat to try that question on a public
repository they maintain. The first pilot is free, including the optional
integration. Ask for feedback and let the volunteer decide what to share.

## First 15 minutes

After GitHub Pages deploys the [pilot page](../../web/pr-pilot.html), verify
the [live pilot](https://wsattazahn.github.io/caveat-lang/pr-pilot.html)
before inviting anyone. The developer needs no install or GitHub sign-in.

1. **Try the demo (3 minutes).** Both Cline jobs passed. The formatter checked
   [zero files on #15520](https://github.com/cline/cline/actions/runs/42035120986/job/127459956215)
   and [1,325 on #15566](https://github.com/cline/cline/actions/runs/42637133985/job/129228259974)
   after [the fix](https://github.com/cline/cline/pull/15566). Choose
   **Dispute the pass on #15520**. Only the first simulated approval should
   reopen. The file counts come from the linked logs. The decision to
   question the pass comes from the visitor. For an example with missing
   and cancelled checks, choose **Explore five saved Caveat PRs**. Disputing
   the three macOS passes flags #558, #559 and #561. PR #557 lacks a recorded
   result and the job for #560 was cancelled.
2. **Try your project (7 minutes).** Enter a public `owner/repo`. For a known
   incident, enter 1–10 comma-separated merged PR numbers. Otherwise, sample
   up to 10 merged PRs from the 100 most recently updated closed PRs across
   all target branches. Start the import and choose one check by its exact
   name and GitHub App.
3. **Compare the result (5 minutes).** Before withdrawing trust, predict
   which PRs you would revisit. Keep only the suspect passes checked, then
   choose **Dispute selected**. Use **Before** to compare. Which result surprised you?
   What evidence would you still need before acting? Would the list change
   what you review first?

The hosted page loads from GitHub Pages. Both saved examples run locally.
Choosing **Load PRs** sends the public repository name, PR numbers and
commit IDs directly to GitHub via read-only GET requests. The importer
reconstructs available GitHub Checks results on each exact PR
head before merge. Legacy commit statuses are outside its scope. **Missing
evidence leaves the PR unresolved.** An empty list cannot establish safety.

Caveat runs in the browser. The replay assumes a passing result for the
selected check supported the merge, then asks what happens if that evidence
is withdrawn. The list identifies candidates for human review. It cannot
establish why a maintainer merged a PR or change anything on GitHub.

For a standalone review copy, run `npm run build`, then
`node scripts/pack-pr-pilot.mjs`. Open `dist/Caveat-PR-Pilot.html` in a
current browser. The saved demo works offline. Only importing a public
repository or following a link needs a connection. With Chromium installed
for Playwright, `npm run test:pr-pilot-page` exercises both page formats.

## Invitation draft

Get the owner's approval for the recipient and exact message before sending.

> Would you try a free 15-minute experiment on a public repo you maintain?
> Pick a CI check and see which merged PRs you might revisit if it ran with
> the wrong settings. [Try the demo](https://wsattazahn.github.io/caveat-lang/pr-pilot.html)
> first, then try your repo. No install or sign-in. I'd like to hear what
> you would review, what the replay missed and where you got stuck.

## What to record with permission

The page has no telemetry. The developer can review and manually copy a
sanitized feedback summary generated in the browser. Keep project details
with the volunteer. Ask separately before quoting them or filing an issue.

- **Own project.** Did they import their own PRs, pick a check and finish
  the replay? If they stopped, where?
- **Usefulness.** Did the result change or confirm a review decision? Which
  PRs were missing or unexpected?
- **Repeat use.** At follow-up, did they run it again on later PRs without
  help? Ask what prompted the second run.
- **Paid interest.** Would they pay a fixed fee for the integration below?
  If so, how much? Record an unanswered question as unknown.

## Optional two-week integration

If the developer opts in, use the [published 1.10.0 release](../releases/v1.10.0.md).
Ask them to run the [readiness example](../../kit/examples/readiness/README.md)
with `caveat-lang@1.10.0`. Together, write one policy for one real approval
step, integrate the [starter](../../kit/docs/STARTER.md) in their environment
and review the outcome once. Record installation and correct integration
separately. Hosting and ongoing support are outside the pilot.

The team authenticates evidence and controls external actions. Verify
that their host checks acceptance, durability and current permission before
acting. In the example, release requires `host.permits('release')` to be true.

### Readiness checks for the packaged example

| ID | Expected behavior | Verify with |
| --- | --- | --- |
| P1 | Approval requires a passing test for the exact revision. | P01 |
| P2 | The authored policy reopens approval and names `wrong_configuration`. | P02, P04 and `run.mjs` |
| P3 | A caveat without a matching policy reopens nothing. | P03 |
| P4 | The unrelated dependency sign-off stays in force. | P02 and `run.mjs` |
| P5 | Original grounds remain readable after reopening, restart and archival. | P02 and `run.mjs` with the archive |
| P6 | Refusal changes nothing. After a checkpoint write fails, an accepted event becomes durable only when `flush()` succeeds. | `run.mjs` |
| P7 | The application revision, policy source digest, runtime and evidence have separate identities. The digest alone cannot authenticate a save. | Example README and `run.mjs --json` |
| P8 | All example inputs are illustrative and exclude personal, clinical and lending data. | Review the example files |
