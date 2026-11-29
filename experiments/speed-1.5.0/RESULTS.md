# Speed of 1.5.0, recorded

The 1.5.0 release note said that with the view reused, an event took about
31.7 µs on the release gate and 18.3 µs on the ledger, down from about 168 µs
and 237 µs. No committed record backed those figures, and the machine they
came from is not described, so they cannot be checked. This record holds the
measurements that 1.5.1's corrected note quotes instead. Each figure names
the revision, machine and command it came from, and every measure the
benchmarks printed is kept.

Two revisions are compared:

- **Before:** `2fc26de3`, main after #498, before the last speed work: speed
  item 7 (#499) and view-patch passes 1 to 6 (#500 to #505).
- **1.5.0:** `50005f72`, the `v1.5.0` tag. Its runtime and kit are those of
  `c51b8d13`.

In short, with the view reused, an event takes 55% less time on the release
gate and 83% less on the ledger in CI. In a second, interleaved measurement
on another machine it took 57% and 82% less. Outputs and saves are unchanged
(section 2). The 11 µs target for 2027-04-30 is not met: CI measures 41.3 µs.
Seven size and memory measures are past their allowance against the
2026-10-25 baseline, as they already were before the speed work (section 1.3).

## 1. CI's `carmack` workflow

The `profile, footprint and target` job of
[`carmack.yml`](../../.github/workflows/carmack.yml) runs on every push to main.
It builds the WebAssembly runtime with `npm run build` and runs the following:

```sh
node bench/carmack/profile.mjs --runtime carmack-runtime --native runtime/target/release/examples/carmack_profile
node bench/carmack/footprint.mjs --runtime carmack-runtime
node bench/carmack/target.mjs
```

The figures below are copied from the logs of two of those runs, because
GitHub deletes logs and artifacts after a time. Both ran on GitHub's
`ubuntu-24.04` runner: Intel Xeon 6975P-C, Node v22.23.5, linux/x64.

| | Before | 1.5.0 |
| --- | --- | --- |
| Revision | `2fc26de3` | `50005f72` |
| Run | [45071432573](https://github.com/WSattazahn/caveat-lang/actions/runs/45071432573), job 137360064800 | [45536318457](https://github.com/WSattazahn/caveat-lang/actions/runs/45536318457), job 138945033229 |
| Finished (UTC) | 2026-11-22 21:25 | 2026-11-25 03:01 |

Each run measures its own revision's programs. The release gate
(`bench/carmack/programs/release-gate.cav`, 48 events x 200) is the same in
both. The ledger (`ledger/project.cav` with `ledger/events.jsonl`, x 20) had
524 events at `2fc26de3` and 540 at `50005f72`, so its two runs are close but
not identical workloads. Section 2's measurement used the same 524 events for
both revisions.

### 1.1 Time per event (`profile.mjs`)

Medians per event, in µs, with the 95th percentile in brackets:

| Workload | Measure | Before | 1.5.0 | Change |
| --- | --- | ---: | ---: | ---: |
| release-gate | WebAssembly, view reused (`dispatchView(..., { reuse: true })`) | 92.1 (154.5) | 41.3 (85) | −55.2% |
| release-gate | WebAssembly, whole view | 143.6 (258.2) | 119.3 (216.1) | −16.9% |
| release-gate | WebAssembly, dispatch alone | 33.6 | 24.2 | −28.0% |
| release-gate | Native | 68.4 | 49.8 | −27.2% |
| ledger | WebAssembly, view reused | 147.9 (263.7) | 25 (60.8) | −83.1% |
| ledger | WebAssembly, whole view | 354.4 (529.5) | 291.7 (436.5) | −17.7% |
| ledger | WebAssembly, dispatch alone | 17.6 | 13.7 | −22.2% |
| ledger | Native | 185.7 | 127.8 | −31.2% |

Native mean per event, by phase, in µs (share of the total):

| Workload | Revision | Rules | Record keeping | Transaction | Payload and view building | View JSON |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| release-gate | Before | 23.4 (34%) | 0.4 (1%) | 4.5 (6%) | 26.5 (38%) | 14.6 (21%) |
| release-gate | 1.5.0 | 18.4 (37%) | 0.2 (0%) | 2.8 (6%) | 15 (30%) | 13.8 (27%) |
| ledger | Before | 20.8 (12%) | 0.3 (0%) | 4.4 (2%) | 117.4 (66%) | 36.1 (20%) |
| ledger | 1.5.0 | 18.3 (15%) | 0.2 (0%) | 3.3 (3%) | 68.2 (55%) | 33.6 (27%) |

Saving and reopening:

| Workload | Revision | Reopen (load cache warm) | Save | Compact save | Restore | Restore from compact |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| release-gate | Before | 0 ms | 30,529 bytes, 256 µs | 282 bytes, 136.2 µs | 1.3 ms | 1.8 ms |
| release-gate | 1.5.0 | 0 ms | 30,529 bytes, 254.3 µs | 282 bytes, 128.2 µs | 1.3 ms | 1.3 ms |
| ledger | Before (524 events) | 0.1 ms | 269,212 bytes, 2075.2 µs | 2,831 bytes, 822.4 µs | 27.7 ms | 9.7 ms |
| ledger | 1.5.0 (540 events) | 0 ms | 285,904 bytes, 2134.3 µs | 2,911 bytes, 806.3 µs | 28.8 ms | 7.9 ms |

The per-event tables are in the appendix.

### 1.2 Speed target (`target.mjs`)

The target in [`bench/carmack/target.json`](../../bench/carmack/target.json)
is 11 µs per event on CI's runner, for the release gate with the view reused,
by 2027-04-30.
The two runs printed:

- Before: "Not met: 92.1 µs per event, 8.4x the target of 11 µs, with 159
  day(s) to 2027-04-30. With the whole view built fresh: 143.6 µs per event."
- 1.5.0: "Not met: 41.3 µs per event, 3.8x the target of 11 µs, with 156
  day(s) to 2027-04-30. With the whole view built fresh: 119.3 µs per event."

### 1.3 Footprint (`footprint.mjs`)

Each measure is compared with
[`bench/carmack/baseline.json`](../../bench/carmack/baseline.json), last
written on 2026-10-25. CI runs the check without `--strict`, so a measure past
its allowance is reported and does not fail the job.

| Measure | Baseline | Allowed growth | Before | | 1.5.0 | | 1.5.0 against before |
| --- | ---: | ---: | ---: | --- | ---: | --- | ---: |
| wasm_bytes | 3,626,490 | +2% | 4,939,374 | over | 5,141,745 | over | +4.1% |
| wasm_gzip_bytes | 959,364 | +2% | 1,301,620 | over | 1,360,477 | over | +4.5% |
| host_ships_gzip_bytes | 971,467 | +2% | 1,317,903 | over | 1,382,410 | over | +4.9% |
| kit_lib_bytes | 226,400 | +5% | 293,698 | over | 324,985 | over | +10.7% |
| runtime_load_ms | 29.57 | +50% | 31.69 | ok | 31.1 | ok | −1.9% |
| open_release-gate_ms | 81.62 | +50% | 70.59 | ok | 86.55 | ok | +22.6% |
| open_ledger_ms | 7.75 | +50% | 8.85 | ok | 5.08 | ok | −42.6% |
| wasm_memory_initial_bytes | 1,179,648 | +5% | 1,245,184 | over | 1,245,184 | over | 0% |
| memory_per_session_release-gate_bytes | 95,027 | +10% | 81,920 | ok | 62,259 | ok | −24.0% |
| state_save_release-gate_bytes | 30,085 | +5% | 30,529 | ok | 30,529 | ok | 0% |
| memory_per_session_ledger_bytes | 117,965 | +10% | 806,093 | over | 612,762 | over | −24.0% |
| state_save_ledger_bytes | 45,809 | +5% | 269,212 | over | 285,904 | over | +6.2% |

The same seven measures were past their allowance before the speed work and
at 1.5.0. The baseline is unchanged by this record.

## 2. A second measurement, interleaved

On 2026-11-28 a review of #499 to #505 measured the same two revisions again,
and `513fb132` (after #499) as well, on a 4-vCPU cloud machine (Intel Xeon,
2.10 GHz). Each revision was built fresh. The rounds were interleaved, and the
order rotated each round. In its tables "main" is `2fc26de3`, and "1.5.0" is
`c51b8d13`, whose runtime and kit `v1.5.0` ships. The same review found every outcome, view, patch and save
identical between the two revisions over the repository's programs. It found
4 bugs those checks could not reach, D113 to D116, which 1.5.1 fixes.

WebAssembly medians per event, in µs, from `bench/carmack/profile.mjs`. Each
revision ran its own kit and runtime over the same 524 ledger events, in 4
interleaved runs:

| Workload | Measure | main | 1.5.0 |
| --- | --- | ---: | ---: |
| Release gate | view reused (`reuse: true`) | 131.0 | 56.2 (−57.1%) |
| Release gate | whole view | 184.3 | 156.5 (−15.1%) |
| Release gate | dispatch alone | 45.7 | 32.4 (−29.1%) |
| Ledger | view reused | 196.2 | 35.8 (−81.8%) |
| Ledger | whole view | 469.3 | 392.8 (−16.3%) |
| Ledger | dispatch alone | 22.7 | 17.3 (−23.8%) |

Native mean dispatch per event, in µs (`carmack_profile` built with
`event-phase-profile`). Each figure is the median of 18 rounds, or 12 for
take-back:

| Workload | main | after #499 | 1.5.0 |
| --- | ---: | ---: | ---: |
| Release gate | 73.6 | 71.8 (−2.4%) | 48.6 (−34.0%) |
| Ledger | 157.9 | 150.7 (−4.6%) | 91.7 (−41.9%) |
| Take-back | 50.0 | 45.5 (−9.0%) | 44.9 (−10.2%) |

Callgrind instructions, median of 3 rounds (`carmack_profile`, release gate
x20, ledger x3, take-back x1):

| Workload | main 2fc26de3 | after #499 | 1.5.0 |
| --- | ---: | ---: | ---: |
| Whole transaction, release gate | 347.0M | 323.0M (−6.9%) | 245.1M (−29.4%) |
| Whole transaction, ledger | 300.0M | 285.8M (−4.7%) | 243.6M (−18.8%) |
| Whole transaction, take-back | 441.3M | 425.1M (−3.7%) | 399.6M (−9.4%) |
| Inside run_event, release gate | 302.2M | 279.2M (−7.6%) | 222.2M (−26.5%) |
| Inside run_event, ledger | 251.7M | 237.9M (−5.5%) | 213.5M (−15.2%) |
| Inside run_event, take-back | 326.3M | 313.2M (−4.0%) | 305.1M (−6.5%) |

## 3. What this changes in the 1.5.0 note

The note's figures came from a local benchmark on `c51b8d13`. Its machine is
described only as "P-core-0", and no record of it was committed. Its "before"
figures came from a 2026-10-31 measurement that was not committed either.
The same benchmark gives, with the view reused:

| Source | Release gate | Ledger | Release gate / ledger |
| --- | ---: | ---: | ---: |
| The 1.5.0 note (unrecorded) | ~31.7 µs | ~18.3 µs | 1.73 |
| CI, section 1 | 41.3 µs | 25 µs | 1.65 |
| Second measurement, section 2 | 56.2 µs | 35.8 µs | 1.57 |

Absolute figures depend on the machine. The ratio between the two workloads
is close in all three, but only CI's figures and the second measurement can
be checked against a record. 1.5.1 corrects the 1.5.0 note to quote CI's
figures and link here.

## Appendix: CI's per-event tables

Copied from the two runs' logs, as `profile.mjs` printed them.

### release-gate, before (`2fc26de3`)

| Event | Count | Wasm median µs | Wasm p95 µs | Dispatch alone µs | View µs | Reused view median µs | Native rules µs | Native record µs | Native transaction µs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| report | 3600 | 121 | 201.5 | 23.4 | 97.5 | 78 | 13.6 | 0.3 | 4.5 |
| decide | 2400 | 159.2 | 251.2 | 44.1 | 115.1 | 127.8 | 30.2 | 0.4 | 4.6 |
| flag | 1200 | 145.8 | 278.5 | 34 | 111.8 | 86.6 | 22.1 | 0.4 | 3.7 |
| unflag | 1200 | 153.5 | 242.7 | 31 | 122.4 | 83.7 | 19.2 | 0.3 | 3.9 |
| withdraw | 1200 | 194.4 | 344.4 | 66.3 | 128.1 | 126.9 | 44.4 | 0.7 | 5.5 |

### release-gate, 1.5.0 (`50005f72`)

| Event | Count | Wasm median µs | Wasm p95 µs | Dispatch alone µs | View µs | Reused view median µs | Native rules µs | Native record µs | Native transaction µs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| report | 3600 | 98.9 | 173.1 | 16.2 | 82.7 | 28.5 | 10.6 | 0.2 | 2.8 |
| decide | 2400 | 128.6 | 250.6 | 30.7 | 97.9 | 54.5 | 23.2 | 0.3 | 3.2 |
| flag | 1200 | 121.7 | 203.9 | 24.6 | 97.1 | 40.2 | 17.9 | 0.2 | 2.1 |
| unflag | 1200 | 125.7 | 207.6 | 22.3 | 103.4 | 37.1 | 15.3 | 0.2 | 2.3 |
| withdraw | 1200 | 157.1 | 258.4 | 46.6 | 110.5 | 69.5 | 35.7 | 0.2 | 2.7 |

### ledger, before (`2fc26de3`, 524 events x 20)

| Event | Count | Wasm median µs | Wasm p95 µs | Dispatch alone µs | View µs | Reused view median µs | Native rules µs | Native record µs | Native transaction µs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| infer_attribution | 20 | 123.3 | 134.6 | 60.9 | 62.4 | 218.8 | 20.9 | 1.7 | 5.6 |
| reproduce | 20 | 49.7 | 52 | 13.1 | 36.6 | 42.8 | 6.4 | 0.3 | 3 |
| rerun | 40 | 86.5 | 93.6 | 39 | 47.5 | 82.9 | 19.1 | 0.5 | 5 |
| bisect | 20 | 49.7 | 50.5 | 12.4 | 37.2 | 31.4 | 6.9 | 0.3 | 2.8 |
| approve | 3420 | 342.7 | 513 | 17.1 | 325.6 | 154.7 | 18.9 | 0.3 | 4.7 |
| decide_record_fix | 20 | 100.5 | 105.4 | 46.6 | 53.9 | 128.8 | 32.3 | 0.4 | 5.1 |
| ci_run | 3840 | 324.5 | 514.8 | 17.8 | 306.7 | 144.6 | 21.4 | 0.4 | 4.5 |
| merge | 20 | 96.3 | 109.2 | 40.2 | 56 | 111 | 29.8 | 0.4 | 4 |
| cherry_pick | 60 | 90.2 | 130.1 | 22.3 | 67.9 | 64.3 | 12 | 0.4 | 3.8 |
| ship | 60 | 144.9 | 196.2 | 57.8 | 87.1 | 150.9 | 41.4 | 0.4 | 5.1 |
| find | 1480 | 435.8 | 552.3 | 30.3 | 405.5 | 221.9 | 31.3 | 0.3 | 4.8 |
| release_build_shows | 1000 | 431.5 | 500.2 | 5.6 | 425.9 | 12.2 | 0.9 | 0.2 | 2.6 |
| review | 40 | 127.4 | 151.6 | 40.2 | 87.2 | 88 | 28.8 | 0.6 | 4.8 |
| checks_land | 20 | 75.7 | 90.6 | 11.9 | 63.8 | 31.9 | 5.7 | 0.3 | 2.4 |
| decide_scope | 20 | 130.7 | 137 | 51.4 | 79.2 | 134 | 37.5 | 0.5 | 4.7 |
| report_gaps | 20 | 99.6 | 117.4 | 14.4 | 85.2 | 22.7 | 8 | 0.3 | 2.2 |
| decide_gaps | 20 | 150.4 | 164.3 | 51.5 | 98.9 | 144.4 | 38 | 0.3 | 4.8 |
| report_latest_gap | 20 | 119.6 | 140.7 | 12.2 | 107.4 | 19.3 | 6.3 | 0.3 | 2.6 |
| decide_latest_gap | 20 | 181.4 | 207.1 | 54.8 | 126.6 | 154 | 40.1 | 0.3 | 5.4 |
| report_next | 20 | 126.4 | 137.1 | 11.2 | 115.2 | 18.3 | 5.5 | 0.3 | 2.4 |
| decide_next | 20 | 196.7 | 208.8 | 58 | 138.7 | 162.9 | 46 | 0.3 | 5.2 |
| plugin_review | 20 | 146.9 | 151 | 18.7 | 128.2 | 55.4 | 10.9 | 0.4 | 3.4 |
| publish_plugin | 20 | 208.5 | 217.2 | 61.8 | 146.7 | 171.7 | 46.6 | 0.3 | 5.2 |
| main_run | 100 | 212.3 | 292.1 | 20 | 192.3 | 97.9 | 14.9 | 0.4 | 4.3 |
| ship_minor | 100 | 322 | 427 | 90 | 232 | 270.2 | 73.9 | 0.4 | 7 |
| report_restore_size | 20 | 405.4 | 428.5 | 13.2 | 392.2 | 23.3 | 8.7 | 0.3 | 3.1 |
| decide_restore_size | 20 | 604.1 | 630.6 | 122.7 | 481.3 | 469.7 | 156.1 | 0.5 | 9.5 |

### ledger, 1.5.0 (`50005f72`, 540 events x 20)

| Event | Count | Wasm median µs | Wasm p95 µs | Dispatch alone µs | View µs | Reused view median µs | Native rules µs | Native record µs | Native transaction µs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| infer_attribution | 20 | 67.6 | 88.3 | 31.7 | 35.9 | 87.2 | 13.9 | 0.5 | 3.7 |
| reproduce | 20 | 37.1 | 53.9 | 10.6 | 26.5 | 23.7 | 5.4 | 0.2 | 2 |
| rerun | 40 | 62.9 | 77.5 | 16.6 | 46.2 | 49.6 | 15.7 | 0.2 | 3.1 |
| bisect | 20 | 36.5 | 52.7 | 9.3 | 27.2 | 13.4 | 4.7 | 0.2 | 1.8 |
| approve | 3580 | 280.1 | 429.8 | 13.1 | 267 | 24.3 | 16.7 | 0.2 | 3.5 |
| decide_record_fix | 20 | 80 | 110 | 39.7 | 40.3 | 67.5 | 28.1 | 0.2 | 3.1 |
| ci_run | 4000 | 260.9 | 432.4 | 13.9 | 247 | 24.4 | 19.2 | 0.2 | 3.5 |
| merge | 20 | 78.1 | 120 | 35.2 | 42.9 | 57.6 | 25.4 | 0.3 | 3.5 |
| cherry_pick | 60 | 73.5 | 110 | 17 | 56.5 | 22.9 | 9.4 | 0.2 | 2.5 |
| ship | 60 | 122.9 | 162.8 | 50 | 72.8 | 80.4 | 37.1 | 0.3 | 3.6 |
| find | 1480 | 359.3 | 457.3 | 26.3 | 333 | 46.4 | 27.2 | 0.2 | 3.5 |
| release_build_shows | 1000 | 346.8 | 407.9 | 3.5 | 343.3 | 3.3 | 0.6 | 0.2 | 1.4 |
| review | 40 | 115.9 | 130.7 | 36.2 | 79.7 | 51.6 | 25.1 | 0.4 | 3.8 |
| checks_land | 20 | 60.6 | 75.2 | 9.3 | 51.3 | 12.9 | 4.3 | 0.2 | 1.8 |
| decide_scope | 20 | 112.5 | 124.5 | 45.2 | 67.3 | 71 | 35 | 0.4 | 3.3 |
| report_gaps | 20 | 79.7 | 93.8 | 11.9 | 67.8 | 13 | 7 | 0.2 | 1.9 |
| decide_gaps | 20 | 126.4 | 143.5 | 46.6 | 79.8 | 71.3 | 34.9 | 0.2 | 4 |
| report_latest_gap | 20 | 97.2 | 110.2 | 9.8 | 87.5 | 10.6 | 4.6 | 0.2 | 2.1 |
| decide_latest_gap | 20 | 147.1 | 164.9 | 46.5 | 100.6 | 77.7 | 36.4 | 0.2 | 3.6 |
| report_next | 20 | 104.8 | 295 | 9.3 | 95.4 | 10 | 4.3 | 0.2 | 2.1 |
| decide_next | 20 | 161.5 | 182 | 49.5 | 112 | 76.6 | 40.5 | 0.2 | 3.7 |
| plugin_review | 20 | 118.3 | 128.9 | 14.7 | 103.5 | 21.6 | 8.8 | 0.2 | 2.5 |
| publish_plugin | 20 | 171.2 | 201.2 | 51.5 | 119.7 | 81.7 | 41.3 | 0.2 | 4.1 |
| main_run | 100 | 167.4 | 231.2 | 15 | 152.4 | 22 | 12.5 | 0.2 | 3.3 |
| ship_minor | 100 | 270.3 | 345.1 | 74.8 | 195.5 | 132.8 | 65.8 | 0.3 | 5.1 |
| report_restore_size | 20 | 336.1 | 343.1 | 10.9 | 325.2 | 12.3 | 6.3 | 0.2 | 2.3 |
| decide_restore_size | 20 | 479.2 | 503.2 | 113.4 | 365.8 | 203.2 | 113.2 | 0.3 | 6 |
