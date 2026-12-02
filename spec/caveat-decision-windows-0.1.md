# CAVEAT Decision Series Windows 0.1 — letting old revisions retire and depart

**Status:** not part of the [compatibility commitment](../docs/COMPATIBILITY.md#what-is-not-stable); it may change in any release. Proposed for 1.7 and not implemented: it becomes stable when a 1.x release ships it. It adds to
[Windows 0.1](caveat-windows-0.1.md),
[Lineage Compaction 0.1](caveat-lineage-compaction-0.1.md),
[Departure 0.1](caveat-departure-0.1.md),
[Withdrawal Collection 0.1](caveat-withdrawal-collection-0.1.md),
[Past Revisions 0.1](caveat-past-revisions-0.1.md),
[Outcomes 0.1](caveat-outcomes-0.1.md),
[Foreclosure 0.2](caveat-foreclosure-0.2.md),
[Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md),
[Interface 0.1](caveat-interface-0.1.md) and
[Save 0.1](caveat-save-0.1.md); it changes no program that loads today.

[Windows 0.1](caveat-windows-0.1.md) lets a reading stream, renewable evidence
or the decision journal declare a sliding `window N` so old records retire and,
under [Departure 0.1](caveat-departure-0.1.md), leave the session for the host
archive. Decision series were left with `limit N` alone (`N` at most 256)
because revision lineage had no compaction rule in rc.15. Lineage compaction
and departure have been stable since 1.0.0, but decision series still refuse
new revisions once `limit N` fills.

In [the general-layer design](../docs/design/general-layer.md), a task runner
treats each committed revision of a decision series (`refund@1`, `refund@2`, …)
as a request. Without a series window, a ledger can answer at most 256 requests
ever (Limit 5 of that design), after which every new commit is refused as
`limit/history_limit`. This profile adds `decisions NAME window N` so superseded
revisions retire and depart by the same rule as windowed streams and journals:

```caveat
readings tickets from ticket window 16;
readings approvals from manager window 16;
readings receipts from provider window 16;
decisions refund window 16;
journal window 64;
identifiers limit 65536;
state current_refund = 0;

event refund_started revision min 1 max 1000000000000, key id;
event refunded revision min 1 max 1000000000000, receipt id;
```

Once `refund@17` commits, `refund@1` retires from the live window while
`refund@2` through `refund@17` remain live and addressable. Once `refund@1`'s
decision journal entries retire from `journal window 64`, `refund@1` departs
into the host archive, releasing its pins on `approvals@1` and `receipts@1` so
those retired readings depart in the same event.

This specification settles PR 12 before PR 9 (the JavaScript task runner)
merges, so the runner's promised API fits the request form it chooses
([general-layer PR order](../docs/design/general-layer.md#pull-requests-in-order)).

## 1. Syntax and load rules

```text
decisions NAME window N [forecloses ACTION, ACTION, …] [reopened by TRIGGER, TRIGGER, …];
```

`window N` stands in place of `limit N`. `TRIGGER` is as in
[Reopening Triggers 0.1](caveat-reopening-triggers-0.1.md) and
[Changed Triggers 0.1](caveat-changed-triggers-0.1.md). `forecloses` is as in
[Foreclosure 0.2](caveat-foreclosure-0.2.md) (reversible foreclosure while the
current revision is in force).

- `N` must be a whole number in `1..256` (`MAX_HISTORY_LIMIT`), and counts
  toward the program's declared history capacity sum of `1,024`
  (`MAX_DECLARED_HISTORY_CAPACITY`), alongside `readings` and `decisions ...
  limit` declarations.
- `window` is read only in the position right after `decisions NAME`, so it
  reserves nothing: `decisions window limit 4;` and `decisions window window 4;`
  both load. In a draft 0.5 module bundle ([Caveat 0.5](caveat-0.5-draft.md)),
  the linker protects `window` in this position by position, as it protects
  `window` in `readings`, `renewable` and `journal`, while keeping historical
  linking for bundles that only earlier releases could load (D088).
- A procedure taking a `NAME decisions` parameter
  ([Procedure Symbols 0.1](caveat-procedure-symbols-0.1.md)) accepts a windowed
  series, just as a `NAME readings` parameter accepts a windowed stream.
- A windowed series may be held and released ([Holds 0.1](caveat-holds-0.1.md)):
  holds apply to the current revision, which never retires.

These do not load:

| Source | Message |
| --- | --- |
| `decisions NAME window 0;` or `window 257;` | `history NAME window must be in 1..256` |
| total `readings` + `decisions` capacities above `1,024` | `declared history capacity exceeds 1024` |
| `decisions NAME window N irreversible …;` | `an irreversible series cannot have a window: decisions NAME limit 1 irreversible` |
| `decisions NAME window N strict …;` | `strict follows irreversible: decisions NAME limit 1 irreversible strict` |
| `decisions journal window N;` beside `journal window M;` | `a windowed history named journal cannot share a program with journal window` |
| `decisions NAME limit N window M;` or both words | `decisions expects NAME limit CAPACITY …` (existing syntax error) |

An irreversible series holds at most one revision and cannot commit a second
one after reopening ([Foreclosure 0.1](caveat-foreclosure-0.1.md)), so a window
has no meaning on it. A declaration without `window` keeps every existing load
rule and error message byte for byte.

## 2. Retirement and numbering

A windowed decision series keeps its newest `N` revisions live.

- **Held-record ceiling.** Before a `commit` appends a new revision to a
  windowed series `D`, the runtime checks held capacity: if `D` already holds
  `65,536` revisions (`MAX_WINDOWED_RECORDS`, live and retired combined), the
  event is refused as `limit/history_limit` (`D holds its 65536 records, live
  and retired`), matching `readings ... window N`. No new refusal code is added.
- **Monotonic numbering.** A series' first revision is `D@1` (ordinal `1`).
  Each later revision takes ordinal `newest_ordinal + 1` (one past the ordinal
  of the last entry in `decision_series[D].revisions`, never
  `revisions.len() + 1`). Departed revision numbers are never reused. Because
  `N >= 1`, once a series has committed its first revision its `revisions` list
  is never empty, so its newest ordinal is always present.
- **Retiring the oldest live revision.** When a `commit` of `D` succeeds all
  commit checks (foreclosure, capacity, predecessor reopened, permission,
  `using`/`citing`, retention reasons and `once` checks) and `D` already has
  `N` live revisions, the oldest live revision `D@R` retires before `D@(M+1)`
  is appended:
  1. `D@R` is added to `retired` with the current event's `sequence`.
  2. The effect `{"kind": "retire", "history": "D", "record": "D@R"}` is
     emitted before the new revision's `commit` effect (matching `readings ...
     window N`, which emits `retire` before `sample`).
  3. `D@R` is queued as a departure candidate for the end of the event.
  4. If `D` is read through `revision(D, …)`
     ([Past Revisions 0.1](caveat-past-revisions-0.1.md),
     [In Basis 0.1](caveat-in-basis-0.1.md)), `D@R` releases its grounds'
     own-evidence pins upon retirement: retired revisions are no longer
     addressable through `revision(D, …)` (section 3), so `revision(D, …)` pins
     at most `N` live revisions' grounds. For a series not read through
     `revision(D, …)`, `D@R`'s grounds pins were already released when
     `D@(R+1)` superseded it.
- **The current revision never retires.** Since `N >= 1`, the newly committed
  revision is always live. Even when `N == 1`, `D@K` must already be reopened
  before `D@(K+1)` can commit, so `D@K` retires only as `D@(K+1)` supersedes it
  and becomes the new current revision. A revision `on_hold` is always current
  and never retires.
- **Record-owned pins stay while held.** While a retired revision `D@R` remains
  held in the session, it keeps its pins on its `commitment_permissions` grant,
  its `retention_reasons` evidence and its `outcome.because` evidence, so every
  record still present in a save remains observed and restorable. Those pins
  release when `D@R` departs (section 4).

## 3. Reading a windowed series

Every operation on a decision series' **current** revision works unchanged,
because the current revision is always live. Operations over a series' history
or by revision number read only **live** revisions, matching
[Windows 0.1](caveat-windows-0.1.md),
[Earlier Occurrence 0.1](caveat-earlier-occurrence-0.1.md) and
[Reading Index 0.1](caveat-reading-index-0.1.md):

| Form | Behavior on `decisions D window N;` |
| --- | --- |
| `committed(D)`, `reopened(D)`, `on_hold(D)` | Unchanged (reads current revision). |
| `rests_on_withdrawn(D)`, `permission_withdrawn(D)` | Unchanged (reads current revision's grounds or permission grant). |
| `in_basis(D, REF)` | Unchanged (reads current revision's grounds). |
| `resolved(D)`, `outcome(D)` | Unchanged (reads current revision's outcome). |
| `latest(D)`, `grounds_of(D)` | Unchanged (reads current revision's value and basis or grounds). |
| `history_count(D)` | Count of **live** revisions in the window (`0..=N`), merging the bases of those live revisions. |
| `history_at(D, I)` | `I`th **live** revision (`0` is oldest live, `history_count(D) - 1` is current); out-of-range refuses as `evaluation/expression`. |
| `fold_history(D, INIT, FN)` | Folds over the **live** revisions in order, oldest live to current. |
| `revision(D, K)` | Matches the **live** revision whose cumulative ordinal is `K` (`D@K`). A retired or departed revision, a non-integer, `K < 1`, or `K` past the newest ordinal names no live revision. |

Consequences for `revision(D, K)` once `D@K` has retired:

- `rests_on_withdrawn(revision(D, K))`, `in_basis(revision(D, K), REF)` and
  `resolved(revision(D, K))` evaluate to `false` without refusing the event.
- `outcome(revision(D, K))` refuses the event as `evaluation/expression` (as for
  a revision that does not exist or has no outcome).
- `resolve revision(D, K) = V because E …` refuses the event as
  `evaluation/not_committed` (`cannot resolve D: it has no revision K`). A
  program that accepts late answers up to `N` newer requests back declares
  `decisions D window N;` with `N` large enough for that lag.

**Live count vs. cumulative revision number.** `history_count(D)` counts the
live revisions (at most `N`), just as `history_count(STREAM)` counts live
readings in [Windows 0.1](caveat-windows-0.1.md). Once `D@(N+1)` commits,
`history_count(D)` stays `N`, while the current revision's ordinal is `N + 1`.
A program whose rules check an event's `revision` parameter against the current
revision tracks the cumulative count in a `state` incremented in the commit
rule (whose default upper bound is `1e12`), as shown in the example at the top.

## 4. Departure, pins and collection

At the end of an accepted event, inside the event's atomic transaction, a
retired revision `D@K` of a windowed decision series departs once nothing pins
it.

### What pins a retired revision

A retired revision `D@K` is pinned by, and only by:

1. **A live decision journal entry whose `commitment` is `D@K`.** Every live
   (non-retired) entry in `decision_journal` pins its `commitment` alongside
   its `because` and `permitted_by` records. When an entry retires under
   `journal window M`, it releases its pin on `entry.commitment` at the same
   moment it releases its pins on `because` and `permitted_by`.
   - Without `journal window`, every journal entry stays live, so retired
     revisions stay pinned in the session: the series still commits past `N`
     (up to `65,536` held revisions) and `history_count`/`history_at`/`revision`
     still read only the `N` live revisions, while `explain` and restore keep
     every journal entry paired with its revision.
   - With `journal window M`, once `D@K`'s journal entries have retired, `D@K`
     is unpinned and departs.
2. **A current `once` retention reason.** In a program that writes `retaining C
   because once E` ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md)),
   a retired revision `D@K` whose `retention_reasons` names the **current**
   occurrence of an evidence `E` that any rule or procedure names with `once`
   stays pinned while that occurrence remains current.
   - When `E` is renewed to a newer occurrence, the pin releases and `D@K` is
     queued as a departure candidate.
   - If `E` is not renewable, its single occurrence stays current for the
     session, pinning at most the one revision that spent it (bounded by the
     source).
   - This preserves `Untrusted Sources 0.1`'s guarantee that a spent `once`
     occurrence never becomes unspent through departure.

No provenance pin (`state` grounds, `commitment` grounds, scheduled
qualification, or withdrawal reason) can name `D@K`, because `D@K` is a
commitment node, not evidence.

### Cascade and removal

When an unpinned retired revision `D@K` joins the departing batch:

1. **Pin cascade.** `D@K` releases the pins it held on evidence records:
   - `commitment_permissions[D@K].grant`, if present;
   - every evidence occurrence in `retention_reasons[D@K]`, if present;
   - every evidence occurrence in `D@K.outcome.because`, if present.

   Any retired evidence record whose pin count drops to zero joins the
   departure candidates and departs in the **same event**, as one atomic batch.
2. **What leaves the session.** `D@K` is removed from:
   - `decision_series[D].revisions`;
   - the graph (`NodeKind::Commitment` node `D@K`, its `symbols` entry, and all
     incident `retains`, `relies_on` and `reopens` edges);
   - `commitment_bases`, `commitment_grounds`, `commitment_permissions`,
     `retention_reasons`, `evidence_order`, `reopening_qualifications` and any
     `predicate_qualifications` entries keyed by `D@K`;
   - `retired`;
   - the withdrawal collector's holder indexes for `D@K`.
3. **Effect order.** Each departing revision emits
   `{"kind": "depart", "history": "D", "record": "D@K"}`, ordered globally with
   all other departing records by `(history, number)`, after every non-departure
   effect of the event ([Departure 0.1](caveat-departure-0.1.md)). If any later
   step of the event fails, everything rolls back atomically, including the
   undrained archive.

### Relation to Lineage Compaction 0.1

[Lineage Compaction 0.1](caveat-lineage-compaction-0.1.md#series-revisions-and-the-journal)
anticipated that a later revision's basis might hold a departure marker for the
series itself (`trust@1` to `@200`). In Caveat's actual graph and provenance
model, a commitment name `D@K` is never an evidence node and never enters any
`Provenance.evidence` set: when `D@(K+1)` commits, its basis inherits `D@K`'s
evidence names and caveats (and those compact under their own evidence
histories' markers when those evidence records depart), not the name `D@K`.

Accordingly, **no provenance ever holds a departure marker for a decision
series**, just as no provenance holds a departure marker for `journal`.
Departing `D@K` compacts no provenance in the session and records `holders: []`
in its archive entry.

### Interaction with Withdrawal Collection 0.1

[Withdrawal Collection 0.1](caveat-withdrawal-collection-0.1.md) rule 1 stands
unchanged: a decision revision is not evidence, cannot be withdrawn and is never
added by collection (`C`). When a retired revision `D@K` departs ordinarily in
`D0`, removing its basis, grounds, outcome lineage, reopening qualification and
`reopens` edges drops its conservative vetoes in the collector, and releasing
its permission, retention-reason and outcome pins seeds collection for any
unreachable withdrawal cycles those pins or vetoes were retaining, in the same
departure batch.

## 5. The archive entry

Each departed decision revision appends one `ArchiveEntry` to the host-drained
archive ([Departure 0.1](caveat-departure-0.1.md#the-archive)), with one new
optional field `decision` (absent for reading, renewal and journal entries, so
existing archive entries are byte for byte unchanged):

```json
{
  "record": "refund@1",
  "history": "refund",
  "number": 1,
  "retired_at": 51,
  "departed_at": 67,
  "relations": [
    ["refund@1", "relies_on", "tickets@1"],
    ["approvals@2", "reopens", "refund@1"]
  ],
  "qualifications": {
    "reopening": { "evidence": ["approvals@2"], "caveats": [] }
  },
  "decision": {
    "revision": {
      "id": "refund@1",
      "previous": null,
      "ordinal": 1,
      "sequence": 2,
      "event": "approve",
      "outcome": { "value": 1, "because": ["receipts@1"], "sequence": 5, "event": "refunded", "lineage": { "evidence": ["receipts@1"], "caveats": [] } }
    },
    "basis": { "value": 900, "provenance": { "evidence": ["approvals@1", "tickets@1"], "caveats": [] } },
    "grounds": { "evidence": ["tickets@1"], "caveats": [] },
    "permission": { "grant": "approvals@1", "for_value": 1 },
    "reason": "enough",
    "open": true
  },
  "holders": []
}
```

Fields of `decision`:

| Field | Meaning |
| --- | --- |
| `revision` | The `DecisionRevision` record (`id`, `previous`, `ordinal`, `sequence`, `event`, and `outcome` when present). |
| `basis` | The commitment's frozen `CommitmentBasis` (`value`, `provenance`, and `thresholds` when present), as compacted at departure. |
| `grounds` | The commitment's frozen grounds (`Provenance`), as compacted at departure. |
| `evidence_order` | The commitment's frozen grounds observation order, omitted when empty or in name order. |
| `permission` | The `PermissionRecord`, omitted when none. |
| `retention_reasons` | The `retention_reasons` map for the revision, omitted when empty. |
| `reason` | The commitment's declared reason (`enough`, `budget` or `deadline`). |
| `open` | The commitment's graph `open` status (always `true` for a superseded revision). |

`relations` holds every `retains`, `relies_on` and `reopens` edge removed with
`D@K`, and `qualifications` holds `reopening` (and any predicate qualification
keyed by `D@K`) when present. As with every departed record, settling archive
provenance emits the source-scoped `caveat-archive-provenance/0.1` record leaf
and settles any departure markers inside `basis.provenance`, `grounds`,
`revision.outcome.lineage` and `qualifications`.

## 6. Snapshot, save, restore, interface and reports

### Snapshot and save

Neither `caveat-reactive/0.1` nor `caveat-reactive-save/0.1` adds a new field:

- `windows` already lists every windowed history; a windowed decision series'
  name appears there.
- `decision_series[D].limit` holds the window size `N` (matching
  `reading_streams[S].limit` and `renewals[E].limit`).
- `decision_series[D].revisions` holds only the revisions still held in the
  session (retired prefix followed by live window, oldest first).
- `retired` holds each retired revision still in the session (`"D@K": seq`).

Programs without `decisions NAME window N` produce byte-for-byte identical
snapshots and saves. Earlier 1.x runtimes cannot load `decisions NAME window N`,
so they never misread a save produced under it.

### Restore validation

Restore extends [Windows 0.1](caveat-windows-0.1.md#save-and-restore),
[Departure 0.1](caveat-departure-0.1.md#snapshot-view-and-save) and
[Save 0.1](caveat-save-0.1.md#restore-validation) for each windowed decision
series `D`:

1. **Capacity and ordinals.** `revisions.len() <= 65,536`
   (`MAX_WINDOWED_RECORDS`). Held revisions have strictly increasing ordinals
   `>= 1`, `revision.id == "D@{ordinal}"`, `previous == None` when
   `ordinal == 1`, and `previous == Some("D@{ordinal - 1}")` when
   `ordinal > 1`. The oldest held revision may name a departed `previous`
   revision (`ordinal - 1`) that is not in `revisions` or the graph.
   Non-windowed series keep the existing strict `1..=len` check with no gaps.
2. **Window contiguity and retirement order.** Retired revisions of `D` form a
   prefix of `revisions` with non-decreasing `retired_at` sequences, each
   satisfying `revision.sequence <= retired_at <= save.sequence`. The live
   suffix has no entry in `retired`, has contiguous ordinals ending at
   `newest`, and has length `min(newest, N)`. Gaps from departed revisions
   appear only below `oldest_live`.
3. **Unpinned retired check.** `Held::of` recognizes windowed decision series,
   so `departed` is true whenever any revision of `D` has departed (below
   `oldest_live` and absent from `revisions`). Whenever any windowed history has
   departed, every retired revision of `D` must have at least one pin (a live
   journal entry naming it, or a current-occurrence `once` pin); otherwise
   restore refuses (`retired D@K is pinned by nothing, so it would have
   departed`).
4. **No decision-series markers.** Restore refuses any provenance holding a
   `departed` marker whose `history` is a decision series.
5. **No orphaned commitment maps.** Existing restore checks already require
   every key of `commitment_bases`, `commitment_grounds`,
   `commitment_permissions`, `retention_reasons`, `evidence_order` and
   `reopening_qualifications` to be a held commitment node, and every live
   journal entry to name a held revision of its series. Because live journal
   entries pin their commitments, every valid save satisfies both checks, and a
   forged save referencing a departed revision is refused.
6. **Holds and foreclosures.** Every held revision except possibly `current`
   must be `open` in the graph (Holds 0.1, D062). Foreclosure 0.2's check over
   held revisions and journal entries applies unchanged.

As with every restore check, restore verifies that a save is possible for its
source; it never authenticates history.

### Interface (`caveat-interface/0.1`)

`decisions` entries in `caveat-interface/0.1` gain one optional boolean field,
omitted when false:

```json
{"name": "refund", "limit": 16, "window": true}
```

Programs without a windowed decision series omit `window` and keep their
`caveat-interface/0.1` output byte for byte unchanged. `readings` entries are
not altered, preserving byte identity for existing `readings ... window N`
programs.

### Explain, dependents, undo-list, views and check

- **`caveat-explain/0.1`:** a windowed series gains `"window": true` on its
  entry in `decisions`, and each retired held revision carries `retired_at` (as
  retired evidence already does). The human-readable header shows the held
  count and window size (e.g. `refund: 16 held (window 16)`) and notes
  `retired at #SEQ` on retired revisions. Given a drained archive, `explain`'s
  `archive` section includes departed decision revisions with their archived
  revision, basis, grounds, permission, outcome and relations under the same
  consistency and `authenticated: false` rules as archived readings.
- **`caveat dependents` and `caveat undo-list`:** unchanged. Held retired
  revisions still appear while in the session; departed revisions leave the
  live snapshot and appear under `archive` in `dependents` when a drained
  archive is supplied.
- **`caveat-reactive-view/0.1`, `/0.2` and `caveat-reactive-view-patch/0.1`:**
  unchanged schemas; `retire` and `depart` effects already exist in
  `EffectReport`.
- **`caveat check`:** C002 (`no-reopening-path`) still reports a windowed
  series with no reopening path, since without one it can never commit a second
  revision.

## 7. Task runner fit and the identifier ceiling (Limit 5)

This profile answers Limit 5 of
[the general-layer design](../docs/design/general-layer.md#what-the-first-version-cannot-do)
in two halves:

### Fit with the Step 2 runner (PR 9 and PR 10)

1. **Request shape unchanged.** A task still answers a decision series
   (`answers: 'refund'`), and each request is still a committed revision
   `D@K` with cumulative integer `revision: K`. Choosing decision-series windows
   first keeps the runner API sketched in
   [the runner section](../docs/design/general-layer.md#the-runner) intact and
   strictly additive. A full `Requests` profile (concurrent waiting requests
   per declaration, named request arguments, multi-request irreversible work)
   remains deferred unless the Step 2 worked examples (PR 11) demonstrate that
   Limits 1, 2 or 4 block real programs.
2. **Startup interface check on `revision` parameters.** When the runner checks
   a task against `interface()` (runner step 2):
   - For a `limit N` series (`window` absent/false), each `revision` parameter
     must accept `1..N` (`min <= 1` and `max >= N`).
   - For a `window N` series (`window: true`), the series' cumulative ordinal
     grows past `N`, so each `revision` parameter must accept `min <= 1` and at
     least `max >= N`. Programs intended for long runs declare a high bound
     (up to Caveat's numeric bound `1e12`, e.g. `revision min 1 max
     1000000000000`). If a running ledger ever reaches a `revision` parameter's
     declared `max`, the runtime refuses the start event with
     `input/bound_exceeded`, which the runner handles as a refused start.
3. **Pairing with `journal window`.** For a long-running runner ledger whose
   save must stay flat, the program declares windows on its decision series,
   its streams/renewables **and** `journal window M` (large enough that normal
   revisions' journal entries cover the active work window). Without `journal
   window`, live journal entries pin every retired revision, capping the ledger
   at `65,536` revisions instead of departing them.

### Why identifiers do not depart here, and the resulting ceiling

[Identifiers 0.1](caveat-identifiers-0.1.md) caps a session at `identifiers
limit L` (`L <= 65,536`) distinct texts and `1,048,576` bytes (`1 MiB`) of
identifier text total. This profile does **not** add identifier departure, and
instead states the exact ceiling for the runner's guide:

- **Why handles cannot soundly depart in 1.x.** In Caveat's runtime, an `id`
  parameter evaluates to an ordinary untyped `f64` handle (`1, 2, 3, …`). That
  number can be stored in any `state`, sampled into any reading, committed as a
  decision value or combined in expressions. Because handles are not a distinct
  value type, the runtime cannot tell whether a `1` stored in a state is
  identifier handle `1` or the number `1`. Deleting or reusing a handle while a
  state or reading still holds that number would silently corrupt `id_text(…)`
  or equality checks against future events. Sound identifier departure would
  require a distinct typed handle representation (a separate language design,
  not an unobtrusive window clause).
- **Exact request ceiling per ledger.**
  - **Programs without `id` parameters** (numeric values, entities, members)
    are not subject to the identifier ceiling: with `decisions ... window N`,
    windowed streams/renewables and `journal window M`, they run past any fixed
    request count with flat live save size (subject only to required reachable
    pins under [Departure 0.1](caveat-departure-0.1.md)).
  - **Programs with `id` parameters** can answer at most
    `min(floor(L / k), floor(1,048,576 / b))`
    distinct-identifier requests per ledger session, where `L <= 65,536` is the
    declared `identifiers limit`, `k` is the number of new distinct identifiers
    introduced per request, and `b` is the average total UTF-8 bytes of those
    new identifiers.
  - For the refund agent (`k = 3`: `order`, runner `key`, provider `receipt`;
    typically `b = 48..80` bytes with 16–36 byte keys), `identifiers limit
    65536` supports roughly **13,000 to 21,845 requests per ledger** (up from
    the previous hard cap of 16–256). Hosts whose workload exceeds that count
    rotate to a fresh ledger session per period or tenant while keeping prior
    stores and drained archives readable by `explain`, `dependents`, `find` and
    `review --all`.

## 8. Invariants kept

From [Caveat's invariants](../docs/CAVEAT_ESSENCE.md):

- **No decision is overwritten or rewritten.** Retiring or departing `D@K`
  never alters `D@K`'s frozen grounds, basis, outcome or journal entries; a
  departed revision moves intact into the host-drained archive.
- **Current decisions stay pinned.** The current revision (`N >= 1`) never
  retires or departs, and its own grounds stay exact and pinned.
- **No `once` confirmation is unspent.** A retired revision holding the current
  occurrence of a `once` retention reason stays pinned until that evidence
  renews.
- **Atomic rollback.** Retirement, departure, pin cascade and archive append
  all roll back cleanly on any event refusal or failure.
- **Zero change to existing programs.** Every program without `decisions NAME
  window N` produces byte-for-byte identical snapshots, saves, views,
  interfaces, archives and scenario outcomes.

## 9. Not in this profile

- **Windowed irreversible series.** Irreversible series hold one revision
  (`limit 1 irreversible`). Multi-request irreversible work belongs to a future
  `Requests` profile if Step 2 examples show the need.
- **Identifier departure.** Omitted for the handle-typing reason in section 7;
  the runner's guide reports the exact identifier ceiling and session rotation
  guidance.
- **`current_revision(SERIES)` / cumulative ordinal expression.** Programs that
  compare an event's `revision` parameter to the current revision use a `state`
  counter (section 3). An expression reading the cumulative ordinal may follow
  if authors find the counter error-prone.
- **Concurrent waiting requests per series** (Limit 1) and **multi-argument
  requests** (Limit 2). Both stay out of scope unless PR 11's worked examples
  show they are needed.

## 10. Implementation and verification plan

When PR 12 implements this specification:

1. **Runtime (`runtime/src/`):**
   - `reactive.rs`: parse `window N` on `Directive::Decisions` with the load
     checks in section 1; add the series name to `session.windows`; compute
     next ordinal from `revisions.last().map_or(1, |r| r.ordinal + 1)`; retire
     oldest live revision in `commit` (releasing grounds pins for
     `revision_series`); resolve `held_revision` and `outcome_read` by live
     ordinal instead of `revisions[k - 1]`.
   - `reactive_departure.rs` & `reactive_collector.rs`: add live-journal
     `entry.commitment` pins and current-occurrence `once` retention pins;
     depart unpinned retired revisions with pin cascade on `permission.grant`,
     `retention_reasons` and `outcome.because`, removing all revision maps,
     graph node/edges and collector owners; populate `ArchiveEntry.decision`
     and settle its provenance markers.
   - `reactive_save.rs`: update `Held::of`, `history_of_record_in`,
     `restore_retired`, `decision_series` ordinal/predecessor validation, and
     refuse decision-series departure markers.
   - `reactive_interface.rs`: emit optional `"window": true` on
     `InterfaceDecisions`.
   - `link.rs`: protect `window` after `decisions NAME` in module bundles with
     D088 historical compatibility.
2. **Kit, Python and editor (`kit/`, `python/`, `editors/vscode/`):**
   - Update `kit/lib/explain.mjs`, `kit/lib/archive.mjs`, `kit/lib/session.d.mts`,
     `python/caveat_lang/_explain.py` and `python/caveat_lang/_archive.py` for
     `window: true`, `retired_at` on revisions and archived decision revisions.
   - Confirm `editors/vscode` highlights `window` in `decisions NAME window N`.
3. **Verification gates:**
   - Unit and integration tests in `runtime/tests/decision_windows.rs`: load
     errors, retirement and monotonic numbering, `history_count`/`history_at`/
     `fold_history`/`revision(D, K)` (retired vs. live), `resolve revision(D, K)`
     refusal after retirement, journal pin release and departure cascade with
     evidence and outcomes, `once` retention pin while current and release after
     renewal, Foreclosure 0.2 and Holds 0.1 compatibility, withdrawal collection
     after revision departure, atomic rollback on refusal after departure,
     archive contents and `explain`/`dependents` reconstruction, and restore
     validation rejecting forged ordinals, gaps above `oldest_live`, unpinned
     retired revisions, decision-series markers and orphaned commitment maps.
   - **Flat-save gate:** run a windowed-series program (such as a windowed
     `boss-stance` and a windowed refund fixture without growing `id`s, paired
     with `journal window`) past 100 and 300 revisions and verify live save
     bytes stay flat apart from growing digit counts.
   - **Randomized invariant test:** seeded random histories with save/restore
     in place verifying exact equivalence of live-window queries, restore
     continuation and archive completeness.
   - **No-regression sweeps:** full `save_sweep`, `replay_save` sweep,
     departure gate against rc.15, View 0.2 delta gate, and Python differential
     test (`test_differential.py`) holding identical bytes for every existing
     program.

## Changes

- 2026-12-01: drafted as the PR 12 specification ahead of PR 9 (JavaScript task
  runner) under [the general-layer design](../docs/design/general-layer.md).
