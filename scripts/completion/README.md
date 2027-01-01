# Can I say this delivery passed?

In 2.2.0 the installed command is `caveat-lang completion`. It includes
[automatic rechecking and downstream decisions](../../kit/docs/COMPLETION.md).
The development entry point below invokes the same CLI.

Run from a checkout with the reactive runtime built (`npm run build`). The demo uses a temporary directory and simulated approval.

```sh
node scripts/completion/check.mjs demo
node scripts/completion/check.mjs demo --json
node --test scripts/completion/check.test.mjs
```

The demo changes the umbrella threshold from 50 to 99. The forecast in U01 is 70, so U01 would now fail on the edited program. U02 checks rejected events and can still pass.

| Where U01 and U02 run | Cases passed | `verify --strict` | Completion |
| --- | ---: | --- | --- |
| Both on the reviewed program before the edit | 2 | Passes | Ready |
| Both on the old copy after the edit | 2 | Fails | Reopened |
| U01 on the old copy, U02 on the edited program | 2 | Passes | Reopened |

The middle row reproduces the [coverage test from #642](../../kit/test/verify-command.test.mjs). The last row shows why an agent might also require **which scenario ran on which file**. Even a fresh proposal fails if U01 targets a different copy with identical bytes.

## Check one real delivery

1. Pick one local `.cav` program with a sibling `.scenarios.json`, the file at its intended delivery path and the required scenario IDs. Save the proposal separately from those inputs. This example assumes your output already exists at `out/report.txt`.
2. Have the reviewer inspect the paths, required cases and SHA-256 digests, including the actual delivery against the intended output. Retain the approved `scope` separately. Never auto-approve whatever a new proposal prints.
3. Supply that approved scope when checking. Replace `APPROVED_SCOPE` with the reviewed value. Omitting approval exercises the held path.

```sh
node scripts/completion/check.mjs propose kit/templates/umbrella.cav out/report.txt U01 U02 > receipt.json
node scripts/completion/check.mjs check receipt.json --json
node scripts/completion/check.mjs check receipt.json --approved APPROVED_SCOPE --json
```

For Windows PowerShell 5.1, save the JSON as UTF-8 to avoid a UTF-16 receipt.

```powershell
node scripts/completion/check.mjs propose kit/templates/umbrella.cav out/report.txt U01 U02 | Set-Content -Encoding utf8 receipt.json
```

Use **check** as the gate. Exit 0 means `ready`, 1 means `held` or `reopened`, and 2 means invalid input or a tool error. A successful `propose` only produces a receipt. A successful `demo` means the expected outcomes were reproduced.

Each check reruns the repository CLI with `verify --strict --json`. It matches each required ID, its effective source path and the verifier’s source digest. It compares the program, suite, runtime WASM and delivered file against the receipt, including a fresh read of the delivered bytes. The scope binds those digests, absolute input paths and required IDs.

The Caveat policy reconstructs `checked@1` from the supplied receipt. A mismatch withdraws that evidence and reopens the claim. The JSON preserves the original grounds, journal, observed digests and repair suggestions. With matching evidence, Caveat grants `ready@1` only for the approved scope. Permission stays separate from grounds.

Use trusted local files on a stable checkout. The receipt binds paths and
file contents. Replacing a file or retargeting a link to identical bytes at
the same supplied path does not change the scope. This check cannot authenticate the reviewer, prove build provenance, assess the adequacy of the chosen cases or detect changes after readback. It keeps no persistent approval history. Recheck before relying on the result. Approval covers only this local completion claim and gives no permission to send, publish, deploy or merge.
