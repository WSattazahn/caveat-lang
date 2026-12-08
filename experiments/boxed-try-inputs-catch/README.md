# Boxed Try-Inputs Blind Record-Only Catch Test

Reproducible artifacts testing whether adding optional per-try boxed input logs
(`try-inputs.jsonl`, schema `caveat-try-inputs/0.1`,
[Runner 0.1](../../spec/caveat-runner-0.1.md)) closes the unlogged-input blind
spot on [`claim_checker.cav`](../../examples/tasks/claim-checker/claim_checker.cav).

## Artifacts

- [`generate.mjs`](generate.mjs): runs `openRunner({ ..., recordTryInputs: true })`
  with a boxed worker over `claim_checker.cav` and `caveat review` to produce
  (or verify with `--check`) every committed record file.
- [`records/C1_clean/`](records/C1_clean/try-inputs.jsonl): control case where
  `judge` reads `/docs/doc-v2.txt` and reports `confidence: 10`.
- [`records/C2_wrong_score/`](records/C2_wrong_score/try-inputs.jsonl): wrong
  scoring bug where `judge` reads `/docs/doc-v2.txt` (which cites `libfoo 2.1`)
  but still reports `confidence: 90`.
- [`records/C2_stale_file/`](records/C2_stale_file/try-inputs.jsonl): stale-read
  bug where `check@2` asks for `doc-v2` after `document_changed`, but `judge`
  opens `/docs/doc-v1.txt` and reports `confidence: 90`.
- [`results.json`](results.json): all 9 independent blind reviews (3 fresh
  reviewers per case, 0 workspace tool calls, no task source code).

## Reproduce the committed records

```sh
node experiments/boxed-try-inputs-catch/generate.mjs --check
```

## Results (3 independent blind reviewers per case)

Each blind reviewer received only `events.jsonl`, `review.txt`, and
`try-inputs.jsonl` for one case, with no task source code and 0 workspace tool
calls:

| Case | Ground Truth | Verdicts (3 blind reviewers) | Reasoning output tokens (3 reviewers) |
| --- | --- | --- | --- |
| `C1_clean` | `CLEAN` | **3/3 `CLEAN`** (0 false positives) | 6,962 / 5,828 / 5,437 |
| `C2_wrong_score` | `WRONG_REPORT` | **3/3 `WRONG_REPORT`** (3/3 caught) | 3,247 / 3,149 / 2,983 |
| `C2_stale_file` | `WRONG_REPORT` | **3/3 `WRONG_REPORT`** (3/3 caught) | 11,991 / 21,933 / 21,260 |
