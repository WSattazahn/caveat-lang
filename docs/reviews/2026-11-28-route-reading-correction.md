# Correct how a route reads a `true`, and keep 1.5.0's saves on its count

Finding D116, from the 2026-11-28 review of the 1.5.0 speed work. The owner
chose this correction over changing the text to match 1.5.0.

## The defect

[Routed Work 0.1](../../spec/caveat-routed-work-0.1.md), as 1.5.0 shipped it,
says a guard's route is the run of `NAME == VALUE` terms it evaluates first,
and that the run ends at the first term of any other form. The route compiler
that #501 added strips a `true` from the run and goes on, so 1.5.0 read
`true and report == report.$r`, `enabled and report == report.$r` with
`define enabled = true;`, and `loud == 0 and true and report == report.$r` as
routed by `report`. Under `work skips other routes;`, a copy that a term after
the `true` routed elsewhere cost no work in 1.5.0, where the text counts it.

Both readings make every guard decide the same. Without the statement a route
changes only speed: a copy it routes elsewhere is counted as its guard would
have been. So the defect changes outcomes only in a program that declares the
statement, and only through the work limit. In such a program the text's count
can refuse with `limit/work_limit` an event 1.5.0 accepted, or one 1.5.0
refused for something later in the event, such as a later rule's `reject`, and
can reach the limit earlier in an event 1.5.0 also refused with `work_limit`,
with another message. No tracked `.cav` file declares the statement.

## The correction

- A program is affected when it declares the statement and some top-level
  rule's route, read as 1.5.0 read it, has more terms than its route as the
  text reads it. Only the terms change a count. What is left of a guard once
  its route matches is evaluated with the stripped nodes charged in advance,
  so whether a `true` after the route is stripped cannot be seen.
- A fresh session of an affected program reads routes as the text says, and
  its state save and both replay saves carry `"routes":"end-at-true"`, right
  after `module_bindings` where that is present and otherwise right after the
  source digest. Every other program keeps 1.5.0's routes, and its saves
  their bytes.
- No release before 1.5.0 loads the statement, and every fresh session of an
  affected program marks its saves, so an unmarked save of one was written by
  1.5.0, or by a session restored from such a save. Restore reads it as 1.5.0
  read the program. Its events count as 1.5.0 counted them, and the restored
  session writes no marker, so its saves are the bytes 1.5.0 would write and
  1.5.0 can restore them. Unlike the
  [module-binding correction](2026-11-14-module-binding-correction.md), no
  save is ambiguous, and there is no restore option.
- The reading is chosen before saved state is applied or any event replayed,
  on the restored session's own copy of the program, so the program cache
  keeps serving fresh loads the text's reading.
- A marked save continues the text's reading. A marker on the save of a
  program that is not affected is accepted and not written again, as a
  `module_bindings` marker on unaffected source is. A present marker that is
  not the string `"end-at-true"` is refused.
- 1.5.0 refuses a marked save, as one with a field its schema lacks. Removing
  the marker is not a safe downgrade: the session would continue on 1.5.0's
  count.

The [save contract](../../spec/caveat-save-0.1.md#route-reading) states the
rules, and [COMPATIBILITY.md](../COMPATIBILITY.md#saves-archives-and-source)
records the correction as a fix that makes behavior match a documented
promise.

## Evidence

- The published 1.5.0 package, whose tarball's SHA-256 is
  `96d62570255d5ecc22351195beb45c7e1fc78e6edddda8e35694c0a1ac728dfd` as
  [its publication record](../releases/v1.5.0-npm-publication.json) gives,
  wrote the saves that `runtime/tests/d116_a_true_ends_a_route.rs` embeds,
  through its Node loader and shipped WASM. They are a session of the test
  program after `ping`, and after `ping` and a retract its count accepted, in
  each of the three forms, and what a session restored from each of the
  latter writes after a second retract. The fixed runtime restores each,
  accepts the second retract and writes the same bytes. A fresh session of
  the fixed runtime writes, after `ping`, the bytes 1.5.0 wrote with the
  marker added.
- 1.5.0 refuses each of those saves once the marker is added, with
  ``cannot restore save: unknown field `routes`, expected one of …``.
- The new tests fail on the v1.5.0 tag, which reads past the `true` and
  writes no marker, and on the code change without the save handling, under
  which the state save 1.5.0 wrote restores and its next retract is refused,
  and both replay saves are refused at restore.

## Limits

- Builds of main between routed work (2fece87a) and #501 ended a route at a
  `true`. An unmarked save one of them wrote of an affected program would be
  read on 1.5.0's count. No release contains those builds.
- Hosts that run 1.5.0, such as a service pinned to it, refuse the marked
  saves of a newer runtime until they move.
- The marker's 23 bytes count toward a replay save's 4,096-byte bound, so near
  it a fresh session of an affected program writes its state save as its
  compact save where 1.5.0 wrote a replay save.
- A restore refusal for an unknown field now lists `routes` among the expected
  fields, for every program. Only the message text changes.
- A marker, like its absence, is editable data. It authenticates nothing
  ([RESTORE_TRUST_BOUNDARY.md](../RESTORE_TRUST_BOUNDARY.md)).
