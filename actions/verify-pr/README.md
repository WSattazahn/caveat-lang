# Verify a pull request with Caveat

Before accepting an agent's claim that a change is ready, look up the PR
number and the exact checks that matter to the project. The Action reads
GitHub's pull request, changed files, base comparison and latest check runs
and evaluates them with [the Caveat policy](../../scripts/done-check/done.cav).
It does not check out the proposed code, post comments or merge the PR.

In this repository, run [Verify PR evidence](../../.github/workflows/verify-pr.yml)
from Actions on `main`. Enter the PR number. The job summary gives the
verdict and the `pr-evidence` artifact contains the report. A green workflow
means the report was produced. Read `ready` for the decision.

## Use in another repository

Use a separate manual workflow on the default branch. Running the verifier
as a check on the same commit can make it wait for itself. Replace the
revision below with a reviewed full commit SHA and the check names with
the exact names that appear in your own repository.

```yaml
name: Verify pull request evidence
on:
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number
        required: true
        type: number
permissions:
  contents: read
  pull-requests: read
  checks: read
jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - id: decision
        uses: WSattazahn/caveat-lang/actions/verify-pr@<reviewed-commit-sha>
        with:
          pr: ${{ inputs.pr }}
          required-checks: |
            build
            unit tests
      - uses: actions/upload-artifact@v7
        with:
          name: pr-evidence
          path: ${{ steps.decision.outputs.report }}
      - if: steps.decision.outputs.ready != 'true'
        run: exit 1
```

The Action exposes `ready`, `head` and the local `report` path. Successful
execution can return `ready=false`. A failed read or invalid input fails
the step. The Action runs the released 1.7.0 kit pinned by its recorded
SHA-256. It needs Linux, Bash, Node 20 or later and access to npm and GitHub.

The JSON report names the head and base commits. Each counted check maps to
a reading in the decision's grounds. Review `runs` for missing, failed,
skipped, neutral, pending or stale checks and `carried` for prior results
that the Caveat repository's workflow explicitly reused. A supplied
`previous` path compares the current report with a previously downloaded one
from the same PR. The previous report never contributes a passing result.

For example, if a release passes its build but the required packaging job
is skipped, the verifier returns `ready=false`. After a push it reads fresh
checks for the new head and lists superseded successes under `change`.

This checks named GitHub check runs. It does not infer required checks from
branch rules, verify reviews or legacy commit statuses, or guarantee that the
code is correct. Only use the result for the exact revision inspected. The
[CLI guide](../../scripts/done-check/README.md) covers local comparison and
the additional rules for this repository.
