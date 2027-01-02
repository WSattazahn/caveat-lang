# Both tests passed. Which package can still ship?

In a built checkout with Node 20 or later, run this from the repository root.

```sh
npm run demo:agent-release
```

Two local test processes read separate sprite manifests. Both pass. The
Windows file is then replaced under the **same name** with the **same
length**. The test ran against another set of bytes. The demo compares each
file with its original receipt, previews the correction and records it. A
fresh process receives only the returned handoff and checks the result.

| Decision | Direct grounds | After replacement |
| --- | --- | --- |
| Windows.zip | Windows QA | Recheck |
| Linux.zip | Linux QA | Stands |
| Bundle | Both packages | Recheck |
| Publish | Bundle and approved notes | Recheck |
| Trailer | Approved notes | Stands |

These are illustrative release decisions. Both test processes run on the
local machine. The platform labels do not claim tests ran on two operating
systems. The demo uses temporary manifests, removes them afterwards and
does not publish anything.

## Send the decision to another process

```sh
node experiments/agent-release/demo.mjs --json | node kit/bin/caveat.mjs ripple replay
```

The report's `handoff` contains the original facts, dependencies and confirmed
withdrawals. To preview the effect of also losing the notes approval, add
`"preview": "Notes"` to **that object** and send it to
`node kit/bin/caveat.mjs ripple handoff`. Only `Trailer` would newly reopen.
For a confirmed change append `{"fact":"Notes","reason":"Wrong release"}`
to its `withdrawals` instead. See [the JSON format](../../kit/docs/MCP.md#compact-cli-handoffs).

## Try a native Blood program

The [Blood example](blood/README.md) builds a sprite atlas checker.
After building it, run the demo with the path to your trusted executable.
Use the `.exe` suffix on Windows.

```sh
node experiments/agent-release/demo.mjs --blood ./experiments/agent-release/blood/atlas
```

The demo checks both an accepted and a rejected frame, then makes both
packages depend on this additional observation. The Windows file change
should leave the independent Linux and atlas evidence intact. The default
demo does not invoke Blood.

## Capture evidence for your own project

`capture.mjs` is an opt-in experiment outside the published package.
For example, in a Git checkout with a built artifact and your own test
script, run the following with paths you trust.

```sh
node experiments/agent-release/capture.mjs build/app.zip -- node test-package.mjs build/app.zip
```

The caller supplies the artifact and command separately. A receipt records
the Git HEAD, artifact basename and SHA-256, executable basename, outcome
and exit code. Use `--revision <label>` before `--` only when you supply the
revision yourself. The command runs directly with the caller's permissions
and a 30-second timeout. Arguments, environment and test output stay out of
the receipt. Preserve the exact invocation separately if you need to repeat it.
Exit code 0 indicates a passing check, 1 a completed failure, and 2 a setup
or capture error.

Import `assess(receipt, { artifact, cwd })` from [capture.mjs](capture.mjs)
to recheck a file against the current HEAD without executing a command.
Supply the artifact path independently. Never run instructions from a
handoff. [demo.mjs](demo.mjs) shows how the host links each original
receipt to a fact and adds a reason if the comparison fails.

A matching receipt says the file matched at the times checked. It cannot
certify what the command inspected, detect temporary changes between
observations, establish a clean working tree or authenticate a receipt.
Decisions depend on the links the caller supplied. Reopening a decision
asks for review and leaves any deployment or rollback to the owner.
