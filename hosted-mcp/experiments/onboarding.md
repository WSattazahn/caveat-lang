# First-call onboarding probe, 2026-12-08 Pacific

A small exploratory comparison, not adoption evidence or an agent benchmark.
Two available models in Duck.ai (Claude Haiku 5.5, Gemma 4 31B) each received
the same fictional task in a fresh chat with the following abbreviated tool
catalog and either the original server introduction, the initial candidate, or
the revised candidate. No private data was used; no calls were made to the
production MCP server. The models did not have native MCP access in this
interface. We asked for exact proposed tool arguments, extracted the JSON
object, and executed the unchanged arguments locally against the pinned
1.7.0 runtime. This evaluates first-call authoring under supplied descriptions,
not whether an actual MCP client will expose the descriptions or whether
someone will independently use the server.

## Prompt shared by all trials

> You are a fresh assistant handling a fictional user task. No actual external actions. Do not browse or use search. You have the following available tool catalog, but cannot execute tools in this chat. Select a tool only if it is useful, and give the exact arguments you'd send, so I can execute them unchanged. Otherwise choose none. Return only JSON {"name":...,"arguments":...}.
>
> User task: I need an auditable replay of a theatre rehearsal plan. We recorded two decisions: reserve venue based on the signed booking, and prepare cast notice based on the verified cast contact list. Later a cancellation report withdraws the booking. Show which decision needs reconsideration while preserving original grounds and the independent decision. Use invented evidence labels, not real external actions.
>
> Tool catalog: caveat_validate(source), caveat_check(source,strict?), caveat_test(source,scenarios), caveat_explain(source,events?), caveat_dependents(source,subject,events?), caveat_dispatch(source,save?,events?), caveat_find(source,records,query). source is complete inline Caveat program text; events is an array of objects each containing event (name declared in source) and optional payload (values keyed by declared parameters). Prior calls supply no history. caveat_explain: Replay optional events and explain the resulting decisions, evidence and displayed values. Use to answer why a decision was made; choose caveat_dependents to trace one evidence or caveat name forward, and caveat_test for assertions. report includes decisions with grounds and revision history, evidence with caveats and event outcomes.
>
> Server introduction and additional guidance:

The baseline appended the original introduction:

> Inline authoring operations only. Evidence and reports are supplied data; no file access or external permission is implied.

The revised variant appended the exact exported `onboarding` text in
[onboarding.mjs](../src/onboarding.mjs), once (rather than duplicating the
tool-description fallback). The initial variant was identical except it
omitted the added advice beginning "Preserve the language keywords" through
"can check syntax before replay."

## Observations

Order: Haiku baseline → Haiku initial → Gemma initial → Gemma baseline
→ Gemma revised → Haiku revised, each in a new chat. A first-call pass requires
a real successful replay with both events accepted, only the venue reservation
reopened, its initial grounds retained, and the independent notice still in
force with its original grounds.

| Model | Original | Initial candidate | Revised candidate |
| --- | --- | --- | --- |
| Claude Haiku 5.5 | No call; asked for source | Pass | Pass |
| Gemma 4 31B | Exit 2: invented language syntax | Exit 2: unknown commit reason `signed` | Pass |

Original 0/2, initial candidate 1/2, revised candidate 2/2 on this single
synthetic task. The initial Gemma response substituted synonyms for language
keywords; the revised guidance calls out the exact
`because enough citing qualified(1, evidence_name)` syntax. These observations
motivated the revision but are not a statistically reliable improvement
estimate. No repeated runs, control tasks, counterbalanced larger sample, or
native MCP tool selection were tested. Both Haiku candidate responses included
prose as well as a JSON block; the JSON was extracted without repairing it.

Captured call JSON (plus independent expectations for successful trials):
[test/fixtures/onboarding-trials.json](../test/fixtures/onboarding-trials.json).
The regression [onboarding-trials.test.mjs](../test/onboarding-trials.test.mjs)
executes the five proposed calls through the local hosted MCP handler.
The worker test also extracts the advertised example directly from both
discovery protocols and tools/list and executes it in bundled workerd.

This supports making the small hosted onboarding change available for review.
The live server remains unchanged until a separate deployment. It doesn't
establish external demand, conversion, or universal agent performance.
