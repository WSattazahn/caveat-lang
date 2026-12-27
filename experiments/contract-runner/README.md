# Contract runner experiment

Can a rewrite in another language preserve the original reasons for a decision?
This experiment checks a candidate implementation against a Caveat program.
It generates short event histories, compares observable state after every step,
and reruns a failing prefix in a fresh process. The command and wire format are
local to this experiment. It adds no commands to the published CLI.

## Try a language migration

From this directory use Node 20.6+ and Python 3.10+. Set PYTHON to a Python
executable path if the command on your system is not called python.
The lockfile pins the released Caveat 2.0.0 runtime. The root build is optional.

```sh
npm ci --ignore-scripts
npm test
npm run demo
```

Open `work/demo/runs.html` locally. The JavaScript and Python stewards
independently award a race from a clock reading or a photo. When the photo
is withdrawn, the original award must be reviewed even if the clock would
have picked the same winner. An audited reinstatement creates a new reading.
A later award must cite that reading and the audit.

Each implementation sees the same 13,193 histories, including the empty
history. With eight events, a depth limit of ten and accepted-prefix expansion,
the comparison includes refusals and stops extending those branches. The two
labeled histories also run at lower depth limits. See the
[contract](examples/photo/contract.json) and [rules](examples/photo/steward.cav).

The third run uses a [deliberately faulty adapter](test/stale-award.mjs)
which keeps ten points during review. The demo succeeds only if the two ports
pass and this control produces a confirmed discrepancy. It regenerates both
report files under `work/demo`. Replay the same failure against the working
Python port, then run the full check.

```sh
node cli.mjs examples/photo/contract.json --replay work/demo/failure.json -- python -B examples/photo/adapter.py
node cli.mjs examples/photo/contract.json -- python -B examples/photo/adapter.py
```

The runner can only detect differences the model and the projection describe.
A specification based on an existing implementation may preserve a mistake.
A passing finite search leaves untested inputs, external effects, timing and
model correctness open. A passing replay checks one history.

## Check your own program

A minimal contract consists of a .cav file with a `view` binding group, and an adapter executable. For instance, save this as `count.cav`.

```text
event add;
event stop;
state n = 0;
on add set n = n + 1;
on stop reject "hold";
bind view.count = n;
```

Save the following adapter as `count.py`.

```python
import json, sys
for line in sys.stdin:
    n = 0
    views = [{"result": "start", "count": n}]
    for step in json.loads(line)["events"]:
        accepted = step["event"] == "add"
        n += int(accepted)
        views.append({"result": "ok" if accepted else "hold", "count": n})
    print(json.dumps(views))
```

Run `node cli.mjs count.cav --out run.json --html run.html -- python count.py`. Change the Python increment to 2 and rerun with `--out failing-run.json` and no HTML flag to exercise a failure. After a repair, use `node cli.mjs count.cav --replay failing-run.json -- python count.py` on the report that contains the failure. Run the complete suite again after the one-history replay.

The caller supplies the executable and arguments after `--`. The runner invokes that program directly from the shell's current directory. Use trusted local programs and fixtures with no real-world side effects. A contract file cannot specify the executable. No service, telemetry or API key is needed by the runner. Diagnostics from the program belong on stderr and may be included in reports. Review them and the embedded contract source before sharing.

### Adapter protocol

- One request per stdin line, for example `{"events":[{"event":"add"},{"event":"stop"}]}`. Steps may also contain an object `payload` and an `agent` string.
- Start a fresh instance for every line. Emit one JSON array on a single stdout line. For this request, emit `[{"result":"start","count":0},{"result":"ok","count":1},{"result":"hold","count":1}]`.
- Every response starts with a view before any input. Return one more view per step. Each view contains a string `result`. Use `start`, `ok`, or the policy rejection message. Reject messages must be nonempty and distinct from start and ok.
- Flat public observations must match exactly. Object key order is immaterial. Extra and missing fields, strings versus numbers and array order matter. Send UTF-8 with unique JSON keys, finite numbers and safe integers. The runner compares decoded JSON values using Node’s JSON.parse. Duplicate keys collapse to the last value and numeric spellings can round to the same double. Signed zero compares equal to zero. Any needed numeric tolerance or conversion must be explicit in the adapter and the specification.
- The runner checks stdout structure, validates the model, and opens a fresh process to confirm a failure. A nonzero child exit, malformed output or unstable replay produces an error. The process timeout is 90 seconds per batch, with 64 MiB of input and a 128 MiB output buffer limit.

### Contract options

Pass a JSON file instead of a bare .cav file for additional settings. Relative paths in the contract resolve beside that file. [Photo Finish](examples/photo/contract.json) shows how to include recorded decision grounds. For example, a parameterized choice can look like `{"event":"add","payload":{"amount":2},"agent":"clerk"}`.

| Key | Meaning |
| --- | --- |
| program | Required path to a Caveat source file. |
| inputs | Finite array of event names or step objects, or a path to that array. Parameterless events without agent labels are inferred by name when omitted. For parameters and agents, declare concrete choices. Maximum 10,000 choices. |
| group | Binding group whose public fields become the view. Defaults to view. |
| fields | Alternative to group. Map output names to `"group.key"`, `{"binding":"group.key","nullIf":"none"}`, or `{"grounds":"decision_name"}` for sorted evidence IDs, empty before a commitment. |
| depth | Maximum generated length 1–16, default 4. |
| budget | Maximum histories 1–50,000, default 20,000, including the initial history and extra examples. |
| follow | `all` by default includes continuations after rejection. `accepted` extends only accepted prefixes. Rejected steps are still checked, but hidden changes observable only on a later retry can escape this mode. |
| examples | Optional list of objects with label and events. Give each distinct history one nonempty label. Existing histories are labeled. Others become extra tests of up to 256 steps, even past the depth limit. |
| title, summary, scope, source, domain | Optional report text. All fields are strings. The photo domain selects the camera icon. |

`--depth` and `--budget` override search settings. `--json` prints the full report. `--out` and `--html` create new files and refuse overwrites. `--replay` accepts a prior failure report or a raw event array. Reports must match the same model, projection and runtime hash. A raw array deliberately uses the current policy. Replay skips the search. An adapter may have changed.

Exit 0 means all tested observations matched. Exit 1 means a confirmed difference. Exit 2 means an error or incomplete coverage, including a truncated search, even if it also found a difference. Search is breadth-first by event count. Candidate order settles ties. The first mismatch in any returned trace counts against that history. If a report contains a witness, the runner separately replays its prefix, checking that all earlier observations and the first difference reproduce. A directed example outside the generated search can establish a shorter observed failure than other examples but cannot establish global minimality. The runner does not merge paths based on visible state. The next search layer is limited to 32 million saved-session characters.
