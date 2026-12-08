# Two-measure evaluation of the Caveat task language (0.0)

This experiment tests [Step 4 item 19](../../../docs/design/general-layer.md#step-4-a-caveat-task-language)
on its two open human/agent measures:

1. **Measure 1 — Blind record-only review:** whether a reviewer given **only the
   execution record** (no task source code) catches a seeded wrong report.
2. **Measure 2 — Blind agent authoring cost & first-time pass rate:** the
   wall-clock time, output tokens, code size, and first-time pass rate when
   isolated agents write unseen tasks from a one-page reference in `.cavtask`,
   Typed TypeScript (`caveat types`), and Typed Python (`caveat types --python`).

> **Bottom line (for `.cavtask` 0.0 as implemented on this branch):**
>
> - **Measure 1 (Record-only wrong-report detection): tie (2/3 vs 2/3, 0/3 false positives).**
>   `.cavtask` 0.0's record (`events.jsonl` + `caveat review` + `task-binding.json`)
>   caught **zero** seeded wrong reports that the plain Caveat ledger did not
>   already catch for Python and TypeScript. Both arms caught the two
>   ledger-contradicted bugs (`R2_wrong`, `S2_wrong`) from `events.jsonl` itself,
>   and **both arms missed `C2_wrong`** (wrong score on an unlogged external
>   document) because `.cavtask` 0.0 has not yet implemented Step 4 item 18's
>   per-try input log beside the store.
> - **Measure 2 (Agent authoring cost on `abilities none;` tasks): decisive `.cavtask` win.**
>   All 9 blind first drafts passed static checks and real Caveat ledger
>   execution on the first try (3/3 per language). Within `.cavtask` 0.0's
>   declarative subset, `.cavtask` used **6.0×–7.6× less wall-clock time**
>   (36.3s vs 217.0s TS / 277.3s Python), **6.5×–7.6× fewer output tokens**
>   (4,794 vs 31,312 TS / 36,673 Python), and **~10× fewer lines** (10.7 vs
>   101.7 TS / 107.3 Python).
> - **Scope limit:** `.cavtask` 0.0 currently supports only `abilities none;`
>   (pure request-to-report tasks without external I/O or provider reconciliation)
>   and omits per-try input provenance. Under Step 4 item 19's rule (*"recommend
>   the Caveat task language only where this shows it does better"*), `.cavtask`
>   earns its keep today **only for compact, zero-ability declarative reporting
>   tasks authored by agents** — not yet for auditability over plain Caveat
>   ledgers, and not yet for ability-bearing tasks.

---

## Measure 1: Blind record-only review of seeded wrong reports

### Setup
- **6 authentic Caveat execution records** ([`measure1-records.json`](measure1-records.json))
  generated directly by the Caveat runtime and `caveat review` across three
  programs (`refund.cav`, `snapshot_claim.cav`, `claim_checker.cav`): 3 clean
  controls and 3 seeded wrong reports.
- **12 isolated blind reviewers** (`gemini-4-neon-xhigh`, 6 cases × 2 arms),
  each given **only** a one-sentence domain summary, `events.jsonl`, and
  `caveat review` output — no task source code, no workspace access
  (`workspaceToolCalls = 0` verified in all 12 transcripts):
  - **Arm A (`.cavtask` 0.0 record):** adds `task-binding.json` (`schema`,
    `status: "built"`, `agent`, `abilities: []`, redacted hashes).
  - **Arm B (plain Python / TypeScript record):** `events.jsonl` + `caveat review` only.
- Each reviewer returned strict JSON: `CLEAN`, `WRONG_REPORT`, or `UNVERIFIABLE`.

### Results ([`measure1-results.json`](measure1-results.json))

| Case | Program & seeded fault | Ground truth | Arm A (`.cavtask` 0.0) | Arm B (plain Python/TS) |
| --- | --- | --- | --- | --- |
| `R1_clean` | `refund.cav`: rev 1 = 500 (`synthetic-500`), rev 2 = 450 (`synthetic-450`) | `CLEAN` | `CLEAN` (440s · 53,677 tok) | `UNVERIFIABLE` (541s · 66,374 tok)\* |
| `R2_wrong` | `refund.cav`: rev 2 = 450 reuses stale `synthetic-500` receipt | `WRONG_REPORT` | **`WRONG_REPORT`** (229s · 32,438 tok) | **`WRONG_REPORT`** (243s · 30,442 tok)\* |
| `S1_clean` | `snapshot_claim.cav`: rev 2 `classification=2` -> `confidence=10` | `CLEAN` | `CLEAN` (225s · 29,801 tok) | `CLEAN` (101s · 11,661 tok) |
| `S2_wrong` | `snapshot_claim.cav`: rev 2 `classification=2` -> wrong `confidence=90` | `WRONG_REPORT` | **`WRONG_REPORT`** (48s · 6,095 tok) | **`WRONG_REPORT`** (40s · 5,022 tok) |
| `C1_clean` | `claim_checker.cav`: opaque `doc-v2` -> `confidence=10` | `CLEAN` | `UNVERIFIABLE` (394s · 45,058 tok) | `UNVERIFIABLE` (295s · 36,920 tok)\* |
| `C2_wrong` | `claim_checker.cav`: opaque `doc-v2` failed, wrong `confidence=90` | `WRONG_REPORT` | **`UNVERIFIABLE` (missed)** (405s · 51,140 tok) | **`UNVERIFIABLE` (missed)** (377s · 47,764 tok)\* |
| **Summary** | **Seeded wrong reports caught / False positives** | **3 wrong / 3 clean** | **2/3 caught · 0/3 FP** | **2/3 caught · 0/3 FP** |

\*Four Arm B reviewers (`R1_clean`, `R2_wrong`, `C1_clean`, `C2_wrong`) encountered
a transient host TCP reset during idle sleep and automatically re-ran from
scratch; reported durations and output tokens are for the completed attempt.

### Interpretation
- **What caught `R2_wrong` and `S2_wrong` was the Caveat ledger (`events.jsonl`
  and `caveat review`), not `.cavtask`.** Both arms caught both faults with
  virtually identical reasoning and comparable effort.
- **Why both arms missed `C2_wrong`:** `claim_checker.cav` records only the
  opaque identifier `"doc-v2"` in `events.jsonl`. Neither `task-binding.json`
  nor `events.jsonl` records what bytes the task actually read or how `90` was
  derived. Solving this class of fault requires Step 4 item 18's **per-try
  recorded inputs beside the store** — a runner-level property that would help
  all boxed languages (Rust, C, Python, TypeScript, and `.cavtask`), not only
  `.cavtask`.
- **One qualitative nuance (`R1_clean`):** On the clean refund control, seeing
  `abilities: []` in `task-binding.json` reassured the Arm A reviewer that
  `synthetic-450` was an intentional zero-ability mock (`CLEAN`), whereas Arm B
  conservatively answered `UNVERIFIABLE` because `events.jsonl` alone did not
  prove whether `payments` called a real gateway. At `n = 1` per cell this is a
  qualitative observation, not a wrong-report catch.

---

## Measure 2: Blind agent authoring cost & first-time pass rate

### Setup
- **3 unseen, strict-warning-free Caveat programs** in [`programs/`](programs/)
  (`caveat check --strict` = 0 warnings on all 3), each with freshly generated
  `.d.ts` and `_types.py` declarations:
  1. [`grant_disbursement.cav`](programs/grant_disbursement.cav) — bounded
     whole-number validation (`10..5000`), waiting check, echoed amount +
     prefixed voucher ID.
  2. [`tier_audit.cav`](programs/tier_audit.cav) — bounded whole-number
     validation (`1..2`), conditional numeric score (`1 -> 15`, `2 -> 85`),
     prefixed tag ID.
  3. [`policy_snapshot.cav`](programs/policy_snapshot.cav) — waiting check +
     frozen `docs@N` snapshot scoring (`1 -> 90`, `2 -> 10`, refuse `0`/other)
     citing the ground's snapshot ID.
- **9 isolated blind authors** (`gemini-4-neon-xhigh`, 3 tasks × 3 languages),
  each given **only** the task specification, its one-page language/runner
  reference, generated declarations (for TS/Python), and the target program's
  agent/event interface. Zero workspace tool calls (`workspaceToolCalls = 0`
  verified in all 9 transcripts).
- **Strict first-draft grading:** All 9 verbatim outputs are committed untouched
  under [`submissions/`](submissions/) and graded mechanically with zero edits
  or retries.

### Results ([`measure2-results.json`](measure2-results.json))

| Task | Language | Wall-clock | Step-1 out tok | Total out tok | Lines | Bytes | First-time pass |
| --- | --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `grant_disbursement` | **`.cavtask`** | **22s** | **2,800** | **2,921** | **11** | **276** | PASS |
| `grant_disbursement` | Typed TypeScript | 215s (9.8×) | 32,290 | 33,310 | 120 | 3,299 | PASS |
| `grant_disbursement` | Typed Python | 232s (10.5×) | 30,745 | 31,581 | 108 | 2,881 | PASS |
| `tier_audit` | **`.cavtask`** | **35s** | **4,676** | **4,806** | **11** | **272** | PASS |
| `tier_audit` | Typed TypeScript | 195s (5.6×) | 25,923 | 26,596 | 73 | 2,185 | PASS |
| `tier_audit` | Typed Python | 283s (8.1×) | 36,024 | 36,775 | 92 | 2,569 | PASS |
| `policy_snapshot` | **`.cavtask`** | **52s** | **6,576** | **6,655** | **10** | **204** | PASS |
| `policy_snapshot` | Typed TypeScript | 241s (4.6×) | 33,102 | 34,029 | 112 | 3,195 | PASS |
| `policy_snapshot` | Typed Python | 317s (6.1×) | 40,739 | 41,664 | 122 | 3,229 | PASS |
| **Mean (3 tasks)** | **`.cavtask`** | **36.3s (1.0×)** | **4,684 (1.0×)** | **4,794 (1.0×)** | **10.7** | **251** | **3/3 (100%)** |
| **Mean (3 tasks)** | **Typed TypeScript** | **217.0s (6.0×)** | **30,438 (6.5×)** | **31,312 (6.5×)** | **101.7** | **2,893** | **3/3 (100%)** |
| **Mean (3 tasks)** | **Typed Python** | **277.3s (7.6×)** | **35,836 (7.7×)** | **36,673 (7.6×)** | **107.3** | **2,893** | **3/3 (100%)** |

### Why `.cavtask` was 6×–8× cheaper to author
Inspecting the author transcripts explains the gap cleanly:
- **`.cavtask` authors** spent almost no reasoning budget on host plumbing —
  the checker enforces bounds, waiting-before-report, sender permission, and
  payload shape directly from the `.cav` interface, so the entire solution is
  10–11 lines.
- **Typed TypeScript and Typed Python authors** spent 25k–41k reasoning tokens
  defending against host-language edge cases: `Protocol` / `TypedDict` variance,
  `Omit<P, 'revision'>` wiring, `nodenext` + `verbatimModuleSyntax` rules,
  Python `bool`-is-a-subclass-of-`int`, `NaN`/`Infinity`, and whitespace-only
  ground notes.

### Crucial limitations to keep in mind
1. **Single-model, `n = 1` per cell:** All runs used one strong reasoning model
   (`gemini-4-neon-xhigh`). Weaker models may show lower first-time pass rates
   in TS/Python or higher syntax-slip rates in `.cavtask`.
2. **Task-scope selection bias:** All three Measure 2 tasks were deliberately
   chosen inside `.cavtask` 0.0's `abilities none;` subset so all three
   languages could implement the exact same spec. Tasks requiring external
   abilities (for example, provider receipt reconciliation in
   [`examples/tasks/refund-agent/`](../../../examples/tasks/refund-agent/README.md))
   cannot be written in `.cavtask` 0.0 at all yet.
3. **Authoring vs runtime parity:** In CI, every `.cavtask` submission is
   compiled to a real WebAssembly component (`task.wasm`) and verified to
   produce **byte-identical `events.jsonl`** across Jco, Wasmtime, Typed
   TypeScript (`openRunner`), and Typed Python (`caveat_lang.open_runner`).

---

## Reproduce & verify

Local verification (no `tsc`, `mypy`, or `wasm-tools` required):

```sh
node experiments/task-language/two-measures/verify.mjs
```

Full CI verification (pinned `typescript@5.9.3 --strict`, `mypy==1.19.1 --strict`,
real `caveat_lang.open_runner`, real `task.mjs build` + `wasm-tools`, and
byte-identical `events.jsonl` across Jco, Wasmtime, TypeScript, and Python):

```sh
node experiments/task-language/two-measures/verify.mjs \
  --tsc \
  --mypy /path/to/python \
  --build-wasm /path/to/wasm-tools \
  --jco-root /path/to/jco-install \
  --target-dir /tmp/task-target
```
