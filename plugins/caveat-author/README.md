# Caveat Author plugin

The `caveat-author` skill packaged for Claude Code: write, check and fix `.cav`
programs, scenario tests (`*.scenarios.json`) and event records using
`caveat-lang guide`, `caveat-lang check`, `caveat-lang test`,
`caveat-lang explain` and (from 2.2.0) `caveat-lang lookup` and
`caveat-lang verify`.

It is optional and separate from [`caveat`](../caveat/README.md) (the Caveatist
practice) and [`caveat-ripple`](../caveat-ripple/README.md) (the change-tracking
hooks plugin). It installs one skill and its message reference, with no hooks,
no scripts, and no network access.

## Install

```sh
claude plugin marketplace add WSattazahn/caveat-lang
claude plugin install caveat-author@caveat-lang
```

The canonical copy of the skill lives at
[`skills/caveat-author/`](../../skills/caveat-author/SKILL.md); the copy here is
byte-identical, and `npm run test:author-skill` checks that they match.
