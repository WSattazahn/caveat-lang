# Is this pull request done?

A thread used to judge by hand whether its pull request was ready to merge.
[`done.cav`](done.cav) now decides it, from what GitHub says about the pull
request, and keeps "ready" or "not ready" as a decision with what it rests on.

```
node scripts/done-check/done.mjs 327
node scripts/done-check/done.mjs 327 --explain   # what the verdict rests on
```

In a Claude session, run it with
`NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt` and no
`GITHUB_TOKEN`; elsewhere `GITHUB_TOKEN` is used when set.

| Fact | Event | Ready needs |
| --- | --- | --- |
| GitHub's comparison of main with the head | `head contains_main` | the head contains current main (nothing to merge in) |
| each check run on the head, the newest of its name | `check outcome, sweep` | `core semantics` and every named requirement succeeded. Failures, cancellations, timeouts and pending jobs block. Optional skipped or neutral jobs are excluded. |
| the files the PR changes | `files runtime` | where a file under `runtime/` or `spec/` changes, the corpus and save sweep (the `rc.15 compatibility and departure gates` job) passed on this head, or carried round 1's result over to it from a tree that differs only by the ledger lines this head adds, which the report says ([round-1 carry](../ci-reuse/README.md)) |
| PRs merged to main since the PR that last changed `ledger/events.jsonl` | `ledger owed` | nothing: owed events never block, but a ready verdict carries the `ledger_owed` caveat and the script names the PRs |

## Review a real PR

Run from a trusted checkout with a built kit or set `CAVEAT_GATE_KIT` to
an installed `caveat-lang` directory. Give `GITHUB_TOKEN` read access to
checks, contents and pull requests. The checker uses GitHub's Checks API.
It does not fetch or execute the contributor's code.

```sh
node scripts/done-check/done.mjs 578 --json --explain > first.json
node scripts/done-check/done.mjs 578 --previous first.json --json --strict > second.json
node scripts/done-check/done.mjs 42 --repo owner/project --require build --require "unit tests"
```

The [read-only Action](../../actions/verify-pr/README.md) exposes the same
decision to a workflow. A report includes the base and head SHAs, named
requirements, check IDs, raw conclusions, the mapping from each counted check
to its Caveat reading and the event list. Use `change.superseded` to locate
previous successes displaced by a new head, rerun or missing result. A
previous report is only for comparison. It can never satisfy a current check.

The checker reads both revisions again after gathering the evidence.
A moving PR, incomplete file list or incomplete response is an error. Renames
include the old path when determining scope. A skipped, neutral, absent or
ambiguous required result cannot establish readiness. Checks for other
revisions cannot contribute evidence. A successful round-1 carry still counts.

Other repositories supply at least one exact required check name. The
Caveat-specific sweep and project ledger are only used for this repository.
The report covers observed check runs, not legacy commit statuses, review
approvals, merge conflicts, or all branch protection rules. Name every
required job explicitly. A ready result is a snapshot and does not authorize
merging or publishing. A check name alone does not authenticate its producer.

It is advisory: it exits 0 whatever the verdict, unless `--strict` is given. Strict mode exits 1 for a held PR. Errors exit 2.
Any later fact reopens the verdict, so a session kept open across a PR's life
decides again on what it now knows. `npm run test:done-check` runs the
program's scenarios and the host's tests.

## Replay a review offline

After `npm run build`, run this example from the repository root.

```sh
node --test --test-name-pattern="a local regression" scripts/done-check/done.test.mjs
```

Two passing GitHub checks in the fixture make the PR ready. A reviewer then
sends a failed check directly to the same Caveat session. This reopens
`done@1` because of `checks@3` and preserves the original grounds. The next
decision is `not ready`. For the fix, the reviewer adds the regression test
to CI and requires it by name. Only fresh results for the new commit count.
The CLI reads GitHub checks and does not discover local test results.
