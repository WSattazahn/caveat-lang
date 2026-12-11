# A first real task (JavaScript, from 1.7.0)

The curator of a fictional museum needs 11 exhibit labels. A local layout
task counts the sheets, using four labels per sheet. The example never prints
or orders anything; it has no network calls, engine dependencies or external
effects. Its only writes are the runner's files in a new local store.

After installing Caveat as in [Getting started](../../docs/GETTING_STARTED.md),
run from the project that contains the installed package:

```sh
node node_modules/caveat-lang/examples/task-runner/run.mjs label-demo-store
```

If you have the original 1.7.0 release, which shipped the runner but not this
example, copy this example folder into that project as `task-runner` and run
`node task-runner/run.mjs label-demo-store` instead. This uses the already
installed runner. Supply a new directory name on each run, and optionally a
whole label count from 1 to 1000 after the directory name.

The JSON result includes `labels: 11`, `sheets: 3`, `events: 3`, `attempts: 1`,
`restartUnchanged: true` and `replayMatches: true`, plus the two separate grounds
and exact runtime identity.

- [labels.cav](labels.cav) commits `layout@1` with the curator's count as
  `label_counts@1`. It declares the task's answer and checks the count.
- [tasks.mjs](tasks.mjs) is caller-supplied, **trusted JavaScript**. It takes
  the frozen requested value, calculates the sheet count, and calls
  `report('layout_counted', { sheets })`. The runner stamps the revision;
  the accepted answer resolves it with `sheet_counts@1` as the outcome's
  reason, leaving the request's original grounds intact.
- [run.mjs](run.mjs) invokes the installed `caveat-lang run` CLI over standard
  input/output, verifies the three recorded events, closes and reopens the
  same store, checks that no new task attempt or event was recorded, and
  replays the event log through `caveat-lang explain` without loading task code.
  It does not mistake a ready line or exit code alone for completed work.

The store stays on disk for inspection. From the same project:

```sh
npx --no-install caveat-lang explain node_modules/caveat-lang/examples/task-runner/labels.cav label-demo-store/events.jsonl
```

For a copied example, use `task-runner/labels.cav` instead of the path inside
`node_modules`. The [scenarios](labels.scenarios.json) also specify the
program's expected record for a supplied answer and for a stopped request
that needs a person. Run them with `caveat-lang test`; scenarios replay
supplied events and do not actually execute task code.

The example establishes one local JavaScript task lifecycle, not that
external evidence is authentic or that external work is authorized.
JavaScript task modules run as trusted code with the host's process access.
Boxed WebAssembly tasks separately need a caller-installed component engine
(such as Jco); this example needs neither Jco nor Wasmtime. See
[Runner 0.1](../../../spec/caveat-runner-0.1.md).
