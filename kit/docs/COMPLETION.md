# Check the files behind a completion claim

Run `caveat-lang completion demo` to see a test suite pass while its critical
scenario checks an old copy of the program. Use `caveat-lang completion --help`
for the commands. These commands use local files and are separate from MCP.

## One delivery

1. Choose the edited program, its sibling `NAME.scenarios.json` suite, the
   file at the intended delivery path, and every scenario ID that must run on
   the edited program. Use a stable checkout and trusted local files.
2. Propose a receipt. Store the JSON in a separate file. Inspect the required
   IDs, paths, delivered file and digests. An independent reviewer or host
   must retain the exact approved `scope` separately.
3. Run the check at the moment the agent wants to say it is finished. Use the
   scope from the reviewer. Never approve the output of a new proposal
   automatically. An agent able to supply its own approval can approve itself.

```sh
caveat-lang completion propose umbrella.cav out/report.txt U01 U02 > receipt.json
caveat-lang completion check receipt.json --json
caveat-lang completion check receipt.json --approved APPROVED_SCOPE --json
```

Replace `APPROVED_SCOPE` with the reviewed value. In Windows PowerShell 5.1
pipe the proposal to `Set-Content -Encoding utf8 receipt.json` to save UTF-8.

| Check outcome | Exit | Meaning |
| --- | ---: | --- |
| ready | 0 | Required cases passed on this program. Paths, bytes and the supplied approval match. |
| held | 1 | The check needs approval for the exact scope. |
| reopened | 1 | Verification or a file changed. Inspect `problems` before claiming success. |
| error | 2 | Invalid arguments, unreadable receipt or tool failure. |

Only a successful `check` establishes readiness. A successful `propose`
returns the material to review. The UI or host controls permission to act.
Caveat does not authenticate the caller, prove how an artifact was built,
or grant permission to send, deploy, merge or publish it.

## Automatic reconsideration

```sh
caveat-lang completion watch receipt.json --approved APPROVED_SCOPE --json
```

The watcher checks immediately and then periodically. It prints one JSON
object per line when the assessment changes. Stop with Ctrl+C. It reads
the same receipt throughout the run. Start a new watch for a new receipt.
Recheck immediately before acting because short-lived changes between
observations can be missed.

For downstream decisions, save the report from `caveat-lang ripple record`.
Choose the fact that says the original verification is valid. Supply the
ledger file and that fact ID to either `check` or `watch`.

```sh
caveat-lang completion watch receipt.json --approved APPROVED_SCOPE --ledger plan.json --fact tested --json
```

When a check reopens, `reconsideration.affected` identifies the decisions
newly reopened by the failed verification. The returned ledger includes a
withdrawal. The input ledger and receipt remain unchanged. The watcher
evaluates each observation against the original plan, so keep the corrected
ledger separately for handoff. A return to matching bytes never edits an
existing handoff. Approval alone cannot repair a failed test.

The check runs strict verification and checks each named scenario's source
path and digest. The receipt binds absolute program and artifact paths and the
program, suite, artifact and runtime WASM contents. It cannot distinguish a
replacement or retargeted link with identical bytes at the same supplied
path. It does not assess whether the required cases are sufficient.
