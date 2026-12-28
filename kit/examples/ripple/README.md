# One wrong fact, several decisions

A coding agent upgrading a library records three facts (what the docs say,
what the user said, a CI result) and six decisions. Some decisions are built
on others: `merge_pr` reads `keep_connect_calls`, which reads `upgrade_to_v3`,
which reads the docs. Then the docs fact turns out wrong.

```sh
npx --no-install caveat-lang demo ripple
caveat-lang dependents plan.cav docs_say plan.events.jsonl
caveat-lang explain plan.cav plan.events.jsonl
caveat-lang test plan.scenarios.json
```

Caveat reopens `upgrade_to_v3`, `keep_connect_calls`, `write_changelog` and
`merge_pr`, three steps from the fact it never read. `drop_node18` and
`use_builtin_fetch` stand: nothing they rest on was withdrawn.

How the program gets there:

- Each fact is a reading from named evidence (`sample docs_say = 1 supports
  keeps_connect`).
- A decision built on another reads it with `latest(...)` in its `using`
  expression, so its grounds carry that decision's grounds too.
- `fact_wrong` reveals the correction, withdraws the fact and reopens each
  decision for which `rests_on_withdrawn` is true. The program lists no
  decisions per fact; the grounds decide.
- `status.NAME` reads `stands` or `redo`.

The scenarios check all three wrong facts. To use the same shape for your own
work, record each fact you rely on as evidence and build each decision on what
it read. `caveat-lang guide card` covers the rest. The inputs here are
illustrative. Caveat records supplied evidence and authored policy; it does
not establish that either is true.
