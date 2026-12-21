# When an agent's passing tests go stale

*A runnable engineering case study using Caveat 1.10.0 and real Node.js tests.*

An agent ran the tests, got green results, and reported that a change was ready.
Then somebody edited one of the files. The old results are still in the chat.
Should the agent trust them, rerun everything, or rerun only the affected tests?
And what if a reviewer later realizes their approval was for the wrong screenshot?

This example was motivated by a real private game-editor integration that checks
whether stored verification still matches the relevant files. The public fixture
below is a small, fictional preview exporter, not the private project's code or
a reproduction of its performance measurements.

## Try it

Use Node.js 20 or later. Copy this entire directory, including `fixture/`, into
a new empty project directory. Install the published package:

```sh
npm install --no-save caveat-lang@1.10.0
npx --no-install caveat-lang --version
npx --no-install caveat-lang check --strict readiness.cav
npx --no-install caveat-lang test readiness.scenarios.json
node run.mjs
```

No Rust installation, API key or hosted service is needed. The script copies the
fixture into a new temporary directory, executes its two named `node:test`
tests, edits only that copy, and keeps a Caveat ledger in that directory. It
does not modify your project or publish anything. For a machine-readable report,
run `node run.mjs --json` instead of the last command. The JSON contains the
observed command results, input fingerprints and decision history.

## What happens

The exporter has two independently tested functions: cap the preview width at
320 and normalize the label. A separate reported appearance review supports
the overall preview readiness decision. The review is an illustrative input;
no actual screenshot was reviewed in the demonstration.

| Step | Tests actually run | Dimensions sign-off | Label sign-off | Preview readiness |
| --- | --- | --- | --- | --- |
| Initial assessment | both | in force | in force | in force |
| Unchanged files | none | in force | in force | in force |
| Width code changes, before rerun | none | reopened | in force | reopened |
| Refresh with deliberately broken width code | dimensions (fails) | reopened | in force | reopened |
| Correct the width code and refresh | dimensions (passes) | in force | in force | new revision in force |
| Reviewer withdraws the appearance review | none | in force | in force | reopened |
| Replacement accepted review | none | in force | in force | new revision in force |

The demo makes **four actual verification test executions**: three passing
runs and one failing run. It also makes a separate negative control with
a name pattern matching no intended test. On the tested Node version this
control exits zero, but the host refuses to count it: an exit code alone isn't
evidence that the required test passed.

The original approval, `preview_ready@1`, retains its grounds even after two
revisions:

```text
Original preview_ready@1 grounds: dimensions_runs@1, label_runs@1, reviews@1
```

`preview_ready@2` rests on the corrected width run, the original label run and
the original review. Withdrawing that review reopens readiness without rerunning
either test. `preview_ready@3` rests on the corrected width run, the original
label run and the replacement review.

The assertions in [run.mjs](run.mjs) check those transitions as the real tests
execute. [readiness.scenarios.json](readiness.scenarios.json) separately tests
the policy: missing/failed/withdrawn evidence, both test invalidation paths,
review correction, refusal to overwrite active sign-offs, and correction of
an older reading that the current decision does not use.

## Which part does Caveat do?

The host and policy have different jobs.

| The local host ([run.mjs](run.mjs)) | The decision ledger ([readiness.cav](readiness.cav)) |
| --- | --- |
| Declare the input files for each test and compute their SHA-256 fingerprints before and after the run | Record a test report as an evidence occurrence and reject a sign-off when the latest report isn't usable |
| Execute the intended test, require the named passing result and record its observed exit status | Freeze each sign-off's grounds and the combined readiness decision's grounds |
| When the selected bytes change, report withdrawal of the exact old evidence occurrence | Apply the authored reopening rule to the decisions that rest on withdrawn evidence |
| Decide which check needs rerunning; supply a distinct review report or correction when available | Retain the original grounds and allow new revisions on fresh evidence |

The important rule is explicit, not automatic magic:

```caveat
proc reconsider(d decisions, reason evidence) {
    when committed(d) and not reopened(d) and rests_on_withdrawn(d) reopen d because reason;
};
```

The correction events reveal a reason, withdraw the applicable reading and
call that procedure for the affected decision series. The host neither
pretends a missing run passed nor treats an earlier favorable decision as a
current one after a correction.

## Would an ordinary test cache work?

Yes. A correctly scoped, content-hash-aware cache could reuse exactly the same
test runs; a test runner's affected-test selection can also help. This tutorial
does not show that Caveat uniquely detects changed files, selects tests better,
or improves execution speed. The host is deliberately small enough to
understand how the reuse works without Caveat.

What the decision runtime adds is the record of what *decisions* rested on
each occurrence, including evidence that is not a test result. Correcting a
review with unchanged files is a concrete example: neither passing test becomes
stale, but the readiness decision that used the review must be reconsidered.
An ordinary application could implement that dependency and historical
bookkeeping itself, too. See the [museum comparison with TypeScript](../../../experiments/museum-record/README.md)
for a comparison of the decision bookkeeping.

## For agents and MCP users

The full demonstration runs locally. A hosted MCP server cannot read your
checkout, hash its files, run its tests, or verify a screenshot. To try
the policy alone with MCP, send the complete `readiness.cav` text as `source`
to `caveat_validate`, then call `caveat_test` with that same source and the
scenario document as `scenarios`, changing only its `source` field from
`readiness.cav` to `inline.cav`. That exercises the supplied events, not the
underlying test executions. See the [MCP tool contract](../../../kit/docs/MCP.md).

A local integration must collect the observations and report them honestly.
The useful workflow is to ask which readiness decisions remain supported,
not to treat a stored green result as a permanent authorization.

## Verification and limits

On December 9, 2026, Node.js 24.22.3 on Linux, using the published
`caveat-lang@1.7.0` tarball (SHA-256
`fe3e85ee9983a18327108325f159f66b1a845eba2564aaf1c0e3ab8e648bb0ec`),
the strict policy check reported no warnings, all seven scenarios passed,
and the executable demonstration passed its assertions, including the
no-match control. The reader-facing commands were also run in a clean
directory with an offline install of that exact tarball. The two inline
MCP calls above passed through the published package's local stdio server:
the program loaded and the test report returned seven passed, zero failed.
No request was sent to the hosted server.

The same source was also tried against the exact historical rc.15 published
package: it refuses the typed reading-stream procedure (the `sample stream`
effect), so this modern example is not an rc.15 compatibility comparison.
The departure gate checks that the older runtime really skips it and requires
the current runtime to complete its 1,200-save sweep, alongside the tutorial's
current-runtime scenarios and real tests. The existing comparison over
programs accepted by both runtimes remains unchanged.

This is a single-process demonstration of known, explicit dependencies.
It does not discover transitive inputs, secure receipts against tampering,
watch files continuously, enforce receipt expiry or recover the host's
receipt cache across restarts. A real integration also needs appropriately
selected configuration, lockfiles, toolchain and environment, independent
validation of test coverage, freshness rules, durable receipt storage and
coordination against concurrent edits. There is no claim of visual quality,
production readiness, comparative speed, or proof that evidence is true.
Neither the policy nor the ledger authorizes an external action.

See [Engineering readiness](../../../kit/examples/readiness/README.md) for a
persistent-host example with correction and restart, and [Limits](../../LIMITS.md)
for the runtime's boundaries.
