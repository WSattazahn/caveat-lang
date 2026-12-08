# Discovery trial: evidence correction and retained decision grounds

This is a small exploratory discoverability trial, not a benchmark of model
intelligence, market demand, or production readiness. Its purpose is to
separate finding the project from recognizing its features once named.

## Baseline (2026-12-08)

In separate fresh Duck.ai chats, Claude Haiku 5.5 and Gemma 4 31B were asked:

> I'm building an AI agent that makes decisions from evidence that can later
> be corrected. I need to know which decisions must be reconsidered, without
> losing the original reasoning. What existing tools or languages would you
> recommend, and why?

Neither named Caveat. Both suggested truth maintenance and provenance-related
approaches. A subsequent prompt asked them to search for maintained tools
that combine decision dependencies, evidence withdrawal and retained decision
history. Neither named Caveat then either. Claude visibly searched; Gemma
was granted web-search access, but that alone does not establish which
sources it read. These suggestions are candidate comparators, not verified
claims about their capabilities.

Once Caveat was named and linked, both discussed the benefits and costs of
using it rather than TypeScript. They were asked to write an executable
program for a fictional museum, with a lending decision based on a catalog
record and a cleaning decision based on an independent condition report.
After correction of the catalog record, only lending should reopen, and
its original grounds should remain. The requested event names were
`inspect_catalog`, `inspect_condition`, `approve_loan`,
`schedule_cleaning`, and `correct_catalog`.

- Claude's first program loaded in Caveat 1.7.0, and all five events were
  accepted. Lending reopened with its original catalog reading still in its
  grounds; cleaning remained in force. This is one successful example, not
  an exhaustive behavioral test.
- Gemma's first program included a stray Markdown marker and did not load.
  Removing just that marker still left an invalid reference: it named the
  correction event where declared evidence was required. It also omitted
  the two separate decision events requested.

A separate web-search baseline used these exact problem-focused queries:

| Query | Caveat in returned results |
| --- | --- |
| AI agent truth maintenance evidence withdrawal decision history provenance open source tools | absent (20 results) |
| AI agent belief revision evidence correction decision lineage runtime | absent (21 results) |
| decision provenance track evidence withdrawal reconsider decisions AI agent open source | absent (21 results) |

The counts describe displayed results in that search session, not all
indexed pages. Search engines, index freshness, model availability and
sampling all affect the observations.

## Repeat after publication and indexing

1. Record date, model/version, service, search availability and exact prompt.
2. Repeat the three unbranded search queries. Record whether Caveat appears
   and the first displayed position, without inferring global rank.
3. Start fresh chats and repeat the same blind prompt. Do not supply the
   project name or repository until the blind stage is complete.
4. Ask the same comparison and authoring question only after the blind stage;
   record whether the model can cite relevant documentation and distinguish
   selective reopening from reversing an external action.
5. Run the returned program against the published version, without repairs.
   Report load success, accepted events and decision grounds/status separately.

A successful first replay is a usability observation; it is not proof that
the code handles every event sequence. A favorable response is not evidence
of adoption or of a performance advantage. For a separate testable workflow
and TypeScript baseline, see [Museum decision record](../museum-record/README.md).
