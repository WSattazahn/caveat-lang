# Caveat Task draft 0.0 (not a compatibility promise)

**Status:** not part of the [compatibility commitment](../docs/COMPATIBILITY.md#what-is-not-stable); experimental and not shipped.

A task file has the three headers below, then exactly one `perform` and
one `lookup` block in that order. The only ability declaration is
`abilities none;` (no network, files, clock or randomness). The checker
reads an explicitly supplied Caveat program with the named basename. A task
file cannot pick a file to read. A runnable build must use the checker.

```text
program "refund.cav";
agent payments;
abilities none;
perform {
  require whole request.value between 0 and 10000;
  require waiting;
  report refunded { receipt: "synthetic-" + text(request.value) };
}
lookup {
  fail "no lookup";
}
```

Statements occupy one line; blank lines and full-line `#` comments are
ignored. Task source is at most 8192 UTF-8 bytes and each body has at most 16
statements. Identifiers are ASCII letters, digits and underscores (first
character a letter or underscore). Strings are ASCII without control
characters, quotes or escapes; ID literals and prefixes use letters, digits,
underscores and hyphens. A block terminates with one `report` or `fail`;
no statement follows it. Either block can explicitly fail. A `report` is
permitted only after `require waiting;` in that block.

`require whole request.value between MIN and MAX;` checks a present,
finite whole number in the inclusive range. Bounds are decimal integers
between 0 and 10000. Missing value, an invalid number, a no-longer-waiting
request, and a refused report return an error. `text(request.value)` writes
the guarded whole number in base ten, without leading zeroes. In this draft,
a report writes one field other than the runner-owned revision. For an ID
field, use a literal or a prefix plus the guarded number. For a number field,
use `if(request.value == MATCH, YES, NO)` with nonnegative decimal integers
of at most five digits. The comparison must follow a whole-number guard,
both branches must be reachable, and both return values must fit the
program's declared field bounds. A task cannot read files at runtime.
The checker rejects any missing or extra field, wrong type, unknown event,
or event that the declared agent cannot send. The runner supplies the
required numeric `revision`; the task cannot assign it. On report
acceptance the block returns success; on refusal it returns the refusal's
message. No loops, user functions, capabilities or arbitrary expressions.

## Frozen document input experiment

A snapshot task can report a numeric confidence and an ID using
`{ confidence: score(snapshot), snapshot: snapshot.id }`. The host
reads bounded data outside the box and supplies the fact in the request:
0 means unknown, 1 means explicitly none, and 2 means explicitly present.
The task refuses 0 or any other value, reads the matching `docs@N` ground,
and sends 90 or 10 alongside that ground's content fingerprint. The checker
validates both scores against the ledger field's bounds and embeds them as
operands. The Wasm interpreter reads those operands instead of selecting
its own score constants. The synthetic adapter recognizes only its two exact
structured statements, not arbitrary prose. No document text is embedded or
passed to the guest.

The build writes `task-binding.json` beside `task.wasm`. Both
experimental loaders require a trusted copy of that record and verify
the program hash, agent and exact Wasm bytes before handing it to an engine.
The existing plain Wasm loading API is not changed.
