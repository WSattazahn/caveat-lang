#!/usr/bin/env node
// caveat test [--runtime <dir>] [--defaults <1|2>] [--json] <file.scenarios.json>...
// caveat explain [--runtime <dir>] [--defaults <1|2>] [--json] [--brief] [--current] [--later-caveats] [--lineage-notes] [--trusted] <program.cav> [<events.jsonl>]
// caveat dependents [--runtime <dir>] [--defaults <1|2>] [--json] <program.cav> <name> [<events.jsonl>]
// caveat review [--runtime <dir>] [--defaults <1|2>] [--json] <program.cav> <revision> <events.jsonl>
// caveat review [--runtime <dir>] [--defaults <1|2>] [--json] [--summary] --all <directory>
// caveat find [--runtime <dir>] [--defaults <1|2>] [--json] <directory> <word>...
// caveat undo-list [--runtime <dir>] [--defaults <1|2>] [--json] <program.cav> <events.jsonl>
// caveat validate [--runtime <dir>] [--json] <program.cav>
// caveat check [--runtime <dir>] [--json] [--strict] [--unused] [--names] [--records [--save <save.json>]] [--withdrawals] [--caveat-2] <program.cav>
// caveat verify [--runtime <dir>] [--defaults <1|2>] [--json] [--strict] [--withdrawals] [--caveat-2] <program.cav | file.scenarios.json>...
// caveat types [--runtime <dir>] [--json | --python] [--from <module>] <program.cav>
// caveat replay [--runtime <dir>] [--defaults <1|2>] <program.cav> <events.jsonl>
// caveat serve [--runtime <dir>] [--defaults <1|2>] [--state <file>] [--log <file>] [--http <port>] <program.cav>
// caveat run [--runtime <dir>] [--defaults <1|2>] [--tasks <module>] [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]... --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>
// caveat verify-try [--json] [--timeout <ms>] [--events <events.jsonl>] [--id <rev>] [--agent <name>] [--component <file.wasm> | --component <agent>=<file.wasm>]... [--store <dir> | <try-inputs.jsonl>]
// caveat init [<directory>]
// caveat guide [<topic>]
// caveat lookup [--json] [<topic-or-term>...]
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultRuntimeDirectory, loadRuntimeFromDirectory } from '../lib/node.mjs';
import { withDefaults } from '../lib/session.mjs';
import { formatFileReport, parseScenarioFile, report, runScenarioFile } from '../lib/scenarios.mjs';
import { dependents, explain, formatDependents, formatExplanation, formatUndoList, parseEvents, undoList } from '../lib/explain.mjs';
import { formatReview } from '../lib/review.mjs';
import { findDecisions, formatConsulted, formatFound, formatSummary, reviewLedgers, reviewWithConsulted, summarizeLedgers } from '../lib/ledgers.mjs';
import { createServer } from '../lib/serve.mjs';
import { createRunServer, openRunner, RUN_SCHEMA, RunnerError } from '../lib/run.mjs';
import { fileStore } from '../lib/starter-node.mjs';
import { CHECK_SCHEMA, formatCheck } from '../lib/check.mjs';
import { declarations, pythonDeclarations } from '../lib/types.mjs';
import { doctor, formatDoctor } from '../lib/doctor.mjs';
import { runAgentDemo, formatAgentDemo, runRippleDemo, formatRippleDemo } from '../lib/demo.mjs';
import { runRipple } from '../lib/ripple.mjs';
import { checkHandoffKeys, runHandoff, help as handoffHelp, schema as handoffSchema } from './ripple-handoff.mjs';
import { serveMcp } from '../lib/mcp.mjs';
import { describeValidation, hasBindingMarker } from '../lib/authoring.mjs';

const RIPPLE_HELP = `ripple reads JSON arguments from a file or stdin. No .cav file is needed.
  handoff     Keep your IDs and replay corrections. See ripple handoff --help.
  record      {"entries":[{"kind":"fact","id":"ci","text":"CI passed"},
               {"kind":"decision","id":"ship","text":"Ship","because":["ci"]}]}
  record      {"ledger":[...]} replays a saved ledger including withdrawals
  replay      pipe the full JSON report or its ledger array to inspect it again
  what-if     {"ledger":[...],"fact":"ci"} previews without editing the ledger
  reconsider  {"ledger":[...],"fact":"ci","reason":"Tested the wrong copy"}
affected lists decisions newly reopened by this call. reopened lists all
outstanding decisions. Replaying a preview shows the original state.
Keep the returned ledger for the next call. No files are written. Set
"brief":true in the arguments to omit repeated decision details. Use --json
for compact output. With stream, send one {"operation":"caveat_record",
"arguments":{...}} request per line on stdin, using caveat_record,
caveat_what_if or caveat_reconsider. Each line is independent, runtime reused.
Limit 1 MiB per request. Exit 0 on success, 1 for any failed request, 2 for
usage or runtime setup errors. See caveat-lang guide mcp for field details.`;

const USAGE = `CAVEAT Language — Programs that remember why.

Usage:
  caveat-lang test [--runtime <dir>] [--defaults <1|2>] [--json] <file.scenarios.json>...
  caveat-lang explain [--runtime <dir>] [--defaults <1|2>] [--json] [--brief] [--current]
                      [--later-caveats] [--lineage-notes] [--trusted] <program.cav> [<events.jsonl>]
  caveat-lang dependents [--runtime <dir>] [--defaults <1|2>] [--json]
                         <program.cav> <name> [<events.jsonl>]
  caveat-lang review [--runtime <dir>] [--defaults <1|2>] [--json]
                     <program.cav> <revision> <events.jsonl>
  caveat-lang review [--runtime <dir>] [--defaults <1|2>] [--json] [--summary] --all <directory>
  caveat-lang find [--runtime <dir>] [--defaults <1|2>] [--json] <directory> <word>...
  caveat-lang undo-list [--runtime <dir>] [--defaults <1|2>] [--json] <program.cav> <events.jsonl>
  caveat-lang validate [--runtime <dir>] [--json] <program.cav>
  caveat-lang check [--runtime <dir>] [--json] [--strict] [--unused] [--names]
                    [--records [--save <save.json>]] [--withdrawals] [--caveat-2]
                    <program.cav>
  caveat-lang verify [--runtime <dir>] [--defaults <1|2>] [--json] [--strict]
                     [--withdrawals] [--caveat-2]
                     <program.cav | file.scenarios.json>...
  caveat-lang types [--runtime <dir>] [--json | --python] [--from <module>] <program.cav>
  caveat-lang replay [--runtime <dir>] [--defaults <1|2>] <program.cav> <events.jsonl>
  caveat-lang serve [--runtime <dir>] [--defaults <1|2>] [--state <file>] [--log <file>]
                    [--http <port>] [--allow-restore] [--allow-drain-archive] [--allow-close]
                    <program.cav>
  caveat-lang run [--runtime <dir>] [--defaults <1|2>] [--tasks <module>]
                  [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]...
                  [--grant-http <agent>=<origin>]...
                  [--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>]...
                  [--grant-clock <agent>]... [--grant-random <agent>]...
                  [--allow-loopback-http <agent>]...
                  [--record-try-inputs] [--record-try-error-messages]
                  --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>
  caveat-lang verify-try [--json] [--timeout <ms>] [--events <events.jsonl>]
                         [--id <rev>] [--agent <name>]
                         [--component <file.wasm> | --component <agent>=<file.wasm>]...
                         [--store <dir> | <try-inputs.jsonl>]
  caveat-lang init [<directory>]
  caveat-lang guide [<topic>]
  caveat-lang lookup [--json] [<topic-or-term>...]
  caveat-lang doctor [--runtime <dir>] [--json]
  caveat-lang demo agent [--runtime <dir>] [--json]
  caveat-lang demo ripple [--runtime <dir>] [--json]
  caveat-lang demo correction [--runtime <dir>] [--json]
  caveat-lang completion <demo|propose|check|watch> [arguments] [--json]
  caveat-lang ripple <record|what-if|reconsider|replay|handoff> [request.json|-] [--runtime <dir>] [--json]
  caveat-lang ripple stream [--runtime <dir>]
  caveat-lang mcp [--runtime <dir>]
  caveat-lang --version

Both caveat-lang and caveat invoke this CLI. Prefer caveat-lang when other
packages also install a command named caveat.

test runs Caveat scenario files (spec/caveat-scenarios-0.1.md). It first
runs check on each program they name and prints any warnings with the run;
warnings do not stop it.
  Exit status: 0 every scenario passed, 1 a scenario failed, 2 a file was
  invalid or could not be run (nothing runs).

explain sends the events, one JSON object per line such as
{"event": "read", "payload": {"value": 17}}, then shows each decision with what
it rests on and its history, the evidence and its caveats, and why each
displayed value is what it is. Refused events are listed and change nothing.
With --later-caveats it also lists current caveat names on grounds absent
from that revision's frozen grounds and retained caveats. This is not every
qualification: names already recorded elsewhere in the revision, take-backs,
withdrawals and departed grounds are omitted.
With --lineage-notes, evidence a decision could have been influenced by only
because the revision before it rested on it is marked "(D@1 rested on it)".
With --trusted it ends with the evidence that decisions in force rest on or
could have been influenced by, each with its source and the event that
observed it: what the host supplied and Caveat did not check.
  Exit status: 0 explained, 1 an event failed fatally (the explanation is of
  the session before it), 2 the program or events file could not be used.

dependents sends the events the same way, then shows what rests on one piece
of evidence, reading stream or caveat: the decisions and values based on it or
that it could have influenced, the decision changes it caused, and the
displayed values that cite it. Exit status as for explain; 2 also when the
program declares no such name.

review sends the events the same way, then replays them without the events
that observed a revision's grounds and control (such as evidence its guard
read), alone and together, and says which evidence it was decided on
decisively, which only changed its value, and which of its retained caveats
an outcome says came true (spec/caveat-review-0.1.md). It never changes a session or judges the
decision. Exit status as for explain; 2 also when there is no such revision.

review --all reviews every revision with an outcome, or that consulted a past
review, in every ledger under a directory: each NAME.cav beside NAME.events.jsonl, and a directory holding one
.cav and events.jsonl. With --json it prints one JSON object per line. Evidence
whose source is "caveat-review:<program sha256>#<revision>" records a past
review the program consulted; a review lists it, and --all says whether the
directory holds that ledger and what its review says came true
(spec/caveat-ledger-sets-0.1.md). --summary counts recorded outcomes by exact
caveat and evidence names, pooling equal names across programs without
establishing source identity; with --json it is the last line.
Exit status: 0 reviewed, 1 an event failed fatally, 2 the
directory holds no ledger or a ledger could not be used.

find searches the same ledgers for past decisions: every revision, with or
without an outcome, whose decision, program path, evidence, evidence sources,
claims, caveats or retention reasons contain every word given (ignoring case).
It shows each with its value, whether it is still in force, what it rests on,
what changed it, how it turned out, and where each word matched
(spec/caveat-find-0.1.md). It reads the records and changes nothing. Exit
status as for review --all; 0 also when nothing matched.

undo-list sends the events the same way, then lists every decision revision,
current or past, whose grounds hold withdrawn evidence: in force first, then
reopened, then superseded (spec/caveat-untrusted-sources-0.1.md). It reopens
nothing. Exit status as for explain.

validate loads a program and lists its events, histories and displayed values.
  Exit status: 0 it loads, 2 it does not.

check loads a program and reports patterns worth a second look, each with a
code, a line and a suggestion (spec/caveat-check-0.1.md). Warnings are advice,
not errors. A comment "# caveat check: allow CODE" on the line above silences
one where the pattern is intended. Exit status: 0 it loads, whatever it found;
1 with --strict when there is a warning; 2 it does not load. --unused also
reports a claim, evidence, caveat or state that nothing else names (C007), such
as one left behind by a rewrite. --names also reports a commit whose name is
one or two edits from a declared decision series (C012), which loads and runs
as a separate plain commitment. --records also reports each rule, procedure or
binding that reads a decision's record in a program that qualifies evidence
(C008): from 1.1 a later qualify of the evidence the record lists reaches a
value set that way. With --save it also restores the save and reports each
value it holds without such a caveat (C009), as a 1.0.x runtime saved it; 2
when the save does not restore. --withdrawals also reports each commit that
reads something the program can withdraw without asking whether it is
withdrawn (C010), and each decision committed on such a source that no rule
reopens when it is withdrawn (C011). --caveat-2 also reports what the program
leaves unsaid that Caveat 2.0 decides otherwise than 1.x: rules with a route
where the program does not declare "work skips other routes;" (C014), an
irreversible series declared without strict (C015), and a call of min or max
outside a function body (C016). A program that gets none of the three reads
the same under both.

types prints TypeScript declarations for a program: each event's payload, the
displayed values and their types, and its state, cue, decision, stream,
evidence, caveat and claim names, read from its interface
(spec/caveat-interface-0.1.md). With --python it prints Python typing
declarations (CPython 3.9+, standard library only) for use with caveat_lang.
With --json it prints the interface itself.
Save the output as a .d.ts or .py file beside the host code. Exit status: 0 printed,
2 the program does not load.

replay sends the events and prints one JSON record per line: the initial
snapshot, then each event's outcome, with the snapshot after each accepted
event. Exit status: 0 replayed, 1 an event failed fatally (its record is last),
2 the program or events file could not be used.

serve keeps one session of the program open and answers requests on standard
input, one JSON object per line, with one JSON object per line on standard
output (spec/caveat-serve-0.1.md). With --http <port> (0..65535; 0 chooses an
ephemeral port), it answers one request per POST / on 127.0.0.1 instead, prints
the URL and secret bearer token on its ready line, refuses non-loopback Host
headers, any Origin header and non-JSON requests, and leaves restore,
drainArchive and close off unless --allow-restore, --allow-drain-archive or
--allow-close enables them. With --state, it starts from the file when
one exists and rewrites it after every accepted event and every restore, so a
host that stops and starts again loses nothing and keeps no save logic of its
own; the file holds the compact save where the runtime has one.
--restore-module-bindings chooses scoped or legacy-hold-capture for an older
--state save and records the choice in that file before accepting requests.
With --log, each accepted event appends one synced JSON line to the file in
events.jsonl format (directly readable by caveat review and caveat explain); on
restart the log is replayed (and verified against --state when both are given),
and the restore operation is disabled.
Exit status:
0 closed, 1 a fatal outcome ended the session or the state/log file could not be
written, 2 the program does not load, the state or log file cannot be used, the
HTTP listener cannot bind, or the runtime failed restoring it.

run opens the program on a log-backed, single-writer store (--store) and runs
JavaScript task functions exported by --tasks beside the ledger
(spec/caveat-runner-0.1.md). It accepts application events over standard input
(one JSON object per line) or loopback HTTP (--http <port>), refusing the
runner's agent and every task's agent, and never accepting restore or
drainArchive. Exit status:
0 closed cleanly, 1 a fatal session or store error ended the runner, 2 invalid
arguments, program/task module failed to load or validate, store locked or
corrupt, or HTTP listener failed to bind.

verify-try replays boxed WebAssembly tries from try-inputs.jsonl strictly
offline inside an isolated worker (no network, host directories, host clock or
host randomness) using the recorded inputs and confirms the component produces
the same calls, reports and outcome (caveat-try-verify/0.1,
spec/caveat-runner-0.1.md). With --store, it reads <dir>/try-inputs.jsonl and
also cross-checks accepted reports against <dir>/events.jsonl when present.
Exit status: 0 every checked try verified, 1 at least one try mismatched or
was unreplayable (truncated log/input bytes or timed_out/closed outcome), 2
invalid arguments, missing/invalid file or missing @bytecodealliance/jco.

doctor checks Node, package/runtime identity, a real test session and PATH
command ownership. It inspects other executables without running them.
  Exit status: 0 no failed check (warnings may remain), 1 a check failed.

demo agent runs a fixed evidence/correction/reassessment example in memory.
Its illustrative inputs are supplied, not independently verified. Output shows
actual decision grounds and preserved history. It writes no files.
  Exit status: 0 demonstrated, 1 demonstration failed, 2 runtime unavailable.

demo ripple runs a coding agent's six linked decisions in memory, withdraws
one fact they rest on, and shows which decisions Caveat reopened (even several
steps away), which still stand and why, with the commands that do the same on
the shipped files. Illustrative inputs; it writes no files. Exit status as for
demo agent.

completion checks required cases on the edited program and reads the delivered
bytes. Use completion --help or guide completion for automatic rechecking.

demo correction shows what to revisit when tests covered the wrong copy.
It uses illustrative data in memory. Exit status as for demo agent.

${RIPPLE_HELP}

mcp serves seven authoring tools and three Ripple tools over stdio using
MCP 2026-07-28 or 2025-11-25. It runs each call in a fresh subprocess with no
persistent session or file access. stdout contains protocol messages only.

init writes the getting-started program, its scenarios and an events file
into a directory (default: the current one). It refuses to overwrite a file.

guide prints a short first page for learning Caveat: what it is, the loop for
writing a program and the topics. guide <topic> prints that topic's document,
read from this package's own files; it needs no runtime and no network.
  Exit status: 0 printed, 2 no such topic or its document could not be read.

lookup searches the package's language reference (declarations, effects,
expressions, built-in functions, refusal codes and common mistakes) offline
without loading the runtime. Pass no arguments to list categories, a category
such as functions or codes, or any symbol/term such as commit or history_count.
  Exit status: 0 matched, 2 nothing matched or reference could not be read.

verify runs check (--unused --names) and scenario tests in one runtime load.
Pass .cav files (auto-running a sibling NAME.scenarios.json when present) and/or
.scenarios.json files. Fails if any listed program has no scenario coverage when
scenarios run, or under --strict when there is any unsuppressed check warning or
uncovered program.
  Exit status: 0 clean and all scenarios passed, 1 a scenario failed, a program
  lacked scenario coverage, or a warning failed under --strict, 2 load failure
  or invalid file.

  --runtime <dir>  directory holding caveat_runtime.js and caveat_runtime_bg.wasm
  --defaults <1|2> (test, verify, explain, dependents, review, find, undo-list,
                   replay, serve, run) the defaults each session the command opens
                   reads its program under: 1 for Caveat 1's, as every 1.x
                   release reads it, or 2 for Caveat 2's
                   (spec/caveat-defaults-0.1.md). Name the ones a record of
                   events was accepted under to read it as it was first read.
                   Without it a session has the runtime's own. A session that
                   serve or run continues from a state file or a store keeps
                   the defaults it has
  --state <file>   (serve) the session's save: read on start, rewritten on change
  --log <file>     (serve) append-only JSONL event log for caveat review / explain
  --restore-module-bindings <scoped|legacy-hold-capture>
                   (serve) choose the interpretation of an existing --state save
  --http <port>    (serve, run) answer one request per POST / on 127.0.0.1:<port>
  --allow-restore  (serve, with --http) enable the restore operation over HTTP
  --allow-drain-archive
                   (serve, with --http) enable drainArchive over HTTP
  --allow-close    (serve, run, with --http) enable the close operation over HTTP
  --tasks <module> (run) ES module exporting { agent, tasks } for the runner
  --component <agent>:<answers>:<start>:<stop>=<file.wasm>
                   (run, repeatable) add a boxed WebAssembly Component task
  --grant-http <agent>=<origin>
                   (run, repeatable) allow a boxed component to reach an origin
  --grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>
                   (run, repeatable) mount a confined directory for a boxed component
  --grant-clock <agent>
                   (run, repeatable) grant wall and monotonic clocks to a boxed component
  --grant-random <agent>
                   (run, repeatable) grant wasi:random to a boxed component
  --allow-loopback-http <agent>
                   (run, repeatable) allow explicit 127.0.0.1 / [::1] plain HTTP origins for a boxed component
  --record-try-inputs
                   (run) record each boxed try's request, ability inputs, waiting checks and reports in try-inputs.jsonl beside the store
  --record-try-error-messages
                   (run) also record bounded, best-effort-redacted exception text as error_detail on failed tries (requires --record-try-inputs; redaction is best-effort and cannot catch unlabeled secrets)
  --events <file>  (verify-try) cross-check accepted reports against an events.jsonl file
  --id <rev>       (verify-try) verify only tries for one revision id (such as check@2)
  --timeout <ms>   (verify-try) per-try offline replay timeout in milliseconds (default 30000)
  --store <dir>    (run, verify-try) directory for the log-backed store and runner state
  --agent <name>   (run, verify-try) override the runner's agent (run) or filter tries by agent (verify-try)
  --json           print the machine report instead of text
  --strict         (check, verify) exit 1 when there is a warning
  --unused         (check, verify) also report claims, evidence, caveats and states
                   that nothing else in the program names (always on in verify)
  --names          (check, verify) also report a commit that misspells a declared
                   decision series (always on in verify)
  --records        (check) also report reads of a decision's record that a
                   later qualify reaches from 1.1
  --save <file>    (check, with --records) also report the values that save
                   holds without such a caveat
  --withdrawals    (check, verify) also report commits on sources the program can
                   withdraw that nothing guards or reopens
  --caveat-2       (check, verify) also report what the program leaves unsaid that
                   Caveat 2.0 decides otherwise than 1.x
  --brief          (explain) emit compact caveat-explain-brief/0.1 JSON
                   (requires --json; drops repeated hashes, observed_by and
                   empty defaults; keeps the first observing event/sequence per
                   evidence ID without payloads, plus reading notes on evidence[])
  --current        (explain) keep only each series's current revision and
                   referenced evidence (requires --brief)
  --later-caveats  (explain) show live caveat names on grounds absent from
                   each decision's frozen grounds and retained caveats
  --lineage-notes  (explain) mark lineage evidence that came with the
                   revision before
  --trusted        (explain) list the evidence decisions in force rest on,
                   which Caveat took on trust
  --python         (types) print Python typing declarations instead of TypeScript
  --from <module>  (types) where the declarations import TypedSession from
                   (default caveat-lang/types)`;

// The positional arguments each command takes, as [fewest, most].
const COMMANDS = {
  test: [1, Infinity, 'name at least one scenario file'],
  explain: [1, 2, 'name a program and, optionally, an events file'],
  dependents: [2, 3, 'name a program, the evidence, stream or caveat to ask about and, optionally, an events file'],
  review: [3, 3, 'name a program, a revision such as choose@1 and an events file'],
  find: [2, Infinity, 'name a directory of ledgers and at least one word to find'],
  'undo-list': [2, 2, 'name a program and an events file'],
  validate: [1, 1, 'name one program'],
  check: [1, 1, 'name one program'],
  verify: [1, Infinity, 'name at least one program (.cav) or scenario file (.scenarios.json)'],
  types: [1, 1, 'name one program'],
  replay: [2, 2, 'name a program and an events file'],
  serve: [1, 1, 'name one program'],
  run: [1, 1, 'name one program'],
  'verify-try': [0, 1, 'name at most one try-inputs.jsonl file'],
  init: [0, 1, 'name at most one directory'],
  guide: [0, 1, 'name at most one topic; caveat-lang guide lists them'],
  lookup: [0, Infinity, 'pass a category or search term; caveat-lang lookup lists categories'],
  doctor: [0, 0, 'doctor takes no positional arguments'],
  mcp: [0, 0, 'mcp takes no positional arguments'],
  demo: [1, 1, 'name the demonstration: agent or ripple or correction'],
  ripple: [1, 2, 'use ripple record, what-if, reconsider, replay, handoff or stream'],
};

// The commands that open sessions of a program a host names and send them
// events: --defaults chooses what those sessions read the program under.
const OPENING = ['test', 'verify', 'explain', 'dependents', 'review', 'find', 'undo-list', 'replay', 'serve', 'run'];

// Which command takes each option, as parseArguments reads them.
const OPTIONS = ['--json', '--python', '--all', '--summary', '--strict', '--unused', '--names', '--records', '--save', '--from', '--state', '--log', '--restore-module-bindings', '--http', '--allow-restore', '--allow-drain-archive', '--allow-close', '--tasks', '--component', '--grant-http', '--grant-dir', '--grant-clock', '--grant-random', '--allow-loopback-http', '--record-try-inputs', '--record-try-error-messages', '--events', '--id', '--timeout', '--store', '--agent', '--runtime', '--defaults', '--withdrawals', '--caveat-2', '--later-caveats', '--lineage-notes', '--trusted', '--brief', '--current'];
function optionFor(option, command) {
  return ({
    '--json': !['replay', 'serve', 'run', 'init', 'mcp', 'guide'].includes(command),
    '--python': command === 'types',
    '--all': command === 'review', '--summary': command === 'review', '--strict': command === 'check' || command === 'verify', '--unused': command === 'check' || command === 'verify', '--names': command === 'check' || command === 'verify', '--records': command === 'check', '--save': command === 'check',
    '--from': command === 'types', '--state': command === 'serve', '--log': command === 'serve', '--restore-module-bindings': command === 'serve', '--http': command === 'serve' || command === 'run', '--allow-restore': command === 'serve', '--allow-drain-archive': command === 'serve', '--allow-close': command === 'serve' || command === 'run', '--tasks': command === 'run', '--component': command === 'run' || command === 'verify-try', '--grant-http': command === 'run', '--grant-dir': command === 'run', '--grant-clock': command === 'run', '--grant-random': command === 'run', '--allow-loopback-http': command === 'run', '--record-try-inputs': command === 'run', '--record-try-error-messages': command === 'run', '--events': command === 'verify-try', '--id': command === 'verify-try', '--timeout': command === 'verify-try', '--store': command === 'run' || command === 'verify-try', '--agent': command === 'run' || command === 'verify-try', '--runtime': !['init', 'verify-try', 'guide', 'lookup'].includes(command),
    '--defaults': OPENING.includes(command),
    '--withdrawals': command === 'check' || command === 'verify', '--caveat-2': command === 'check' || command === 'verify', '--later-caveats': command === 'explain', '--lineage-notes': command === 'explain', '--trusted': command === 'explain',
    '--brief': command === 'explain', '--current': command === 'explain',
  })[option];
}

// "; did you mean X?" for the candidate one or two edits from a mistyped
// word, or nothing.
function nearest(word, candidates) {
  const distance = (a, b) => {
    const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) rows[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
    return rows[a.length][b.length];
  };
  const limit = word.replace(/^--/, '').length >= 5 ? 2 : 1;
  const best = candidates.map(candidate => [distance(word, candidate), candidate]).filter(([d]) => d <= limit).sort((a, b) => a[0] - b[0])[0];
  return best ? `; did you mean ${best[1]}?` : '';
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if ((command === '--version' || command === '-v' || command === 'version') && rest.length === 0) return { command: 'version' };
  if (!command || command === 'help' || command === '--help' || command === '-h') return { command: 'help' };
  if (!Object.hasOwn(COMMANDS, command)) return { error: `unknown command ${command}${nearest(command, [...Object.keys(COMMANDS), 'help', 'version'])}` };
  const options = { command, files: [], all: false, summary: false, json: false, python: false, strict: false, unused: false, names: false, records: false, withdrawals: false, caveat2: false, laterCaveats: false, lineageNotes: false, trusted: false, brief: false, current: false, save: null, runtime: null, defaults: null, from: null, state: null, log: null, restoreModuleBindings: null, http: null, httpAllow: [], tasks: null, components: [], grantHttp: [], grantDirs: [], grantClock: [], grantRandom: [], allowLoopbackHttp: [], recordTryInputs: false, recordTryErrorMessages: false, events: null, id: null, timeout: 30_000, store: null, agent: null };
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index];
    if (argument === '--json' && !['replay', 'serve', 'run', 'init', 'mcp', 'guide'].includes(command)) options.json = true;
    else if (argument === '--python' && command === 'types') options.python = true;
    else if (argument === '--all' && command === 'review') options.all = true;
    else if (argument === '--summary' && command === 'review') options.summary = true;
    else if (argument === '--strict' && (command === 'check' || command === 'verify')) options.strict = true;
    else if (argument === '--unused' && (command === 'check' || command === 'verify')) options.unused = true;
    else if (argument === '--names' && (command === 'check' || command === 'verify')) options.names = true;
    else if (argument === '--records' && command === 'check') options.records = true;
    else if (argument === '--withdrawals' && (command === 'check' || command === 'verify')) options.withdrawals = true;
    else if (argument === '--caveat-2' && (command === 'check' || command === 'verify')) options.caveat2 = true;
    else if (argument === '--later-caveats' && command === 'explain') options.laterCaveats = true;
    else if (argument === '--lineage-notes' && command === 'explain') options.lineageNotes = true;
    else if (argument === '--trusted' && command === 'explain') options.trusted = true;
    else if (argument === '--brief' && command === 'explain') options.brief = true;
    else if (argument === '--current' && command === 'explain') options.current = true;
    else if (argument === '--save' && command === 'check') {
      options.save = rest[++index];
      if (!options.save) return { error: '--save needs a save file' };
    }
    else if (argument === '--from' && command === 'types') {
      options.from = rest[++index];
      if (!options.from) return { error: '--from needs a module specifier' };
    }
    else if (argument === '--state' && command === 'serve') {
      options.state = rest[++index];
      if (!options.state) return { error: '--state needs a file' };
    }
    else if (argument === '--log' && command === 'serve') {
      options.log = rest[++index];
      if (!options.log) return { error: '--log needs a file' };
    }
    else if (argument === '--restore-module-bindings' && command === 'serve') {
      options.restoreModuleBindings = rest[++index];
      if (!['scoped', 'legacy-hold-capture'].includes(options.restoreModuleBindings)) {
        return { error: '--restore-module-bindings needs scoped or legacy-hold-capture' };
      }
    }
    else if (argument === '--http' && (command === 'serve' || command === 'run')) {
      const raw = rest[++index];
      if (raw === undefined || !/^(?:0|[1-9]\d*)$/.test(raw) || Number(raw) > 65535) {
        return { error: '--http needs a port between 0 and 65535' };
      }
      options.http = Number(raw);
    }
    else if (argument === '--allow-restore' && command === 'serve') options.httpAllow.push('restore');
    else if (argument === '--allow-drain-archive' && command === 'serve') options.httpAllow.push('drainArchive');
    else if (argument === '--allow-close' && (command === 'serve' || command === 'run')) options.httpAllow.push('close');
    else if (argument === '--tasks' && command === 'run') {
      options.tasks = rest[++index];
      if (!options.tasks) return { error: '--tasks needs a JavaScript module file' };
    }
    else if (argument === '--component' && (command === 'run' || command === 'verify-try')) {
      const value = rest[++index];
      if (!value) {
        return { error: command === 'run' ? '--component needs <agent>:<answers>:<start>:<stop>=<file.wasm>' : '--component needs <file.wasm> or <agent>=<file.wasm>' };
      }
      options.components.push(value);
    }
    else if (argument === '--grant-http' && command === 'run') {
      const value = rest[++index];
      if (!value) return { error: '--grant-http needs <agent>=<origin>' };
      options.grantHttp.push(value);
    }
    else if (argument === '--grant-dir' && command === 'run') {
      const value = rest[++index];
      if (!value) return { error: '--grant-dir needs <agent>=<ro|rw>:<host_dir>:<guest_dir>' };
      options.grantDirs.push(value);
    }
    else if (argument === '--grant-clock' && command === 'run') {
      const value = rest[++index];
      if (!value) return { error: '--grant-clock needs an agent name' };
      options.grantClock.push(value);
    }
    else if (argument === '--grant-random' && command === 'run') {
      const value = rest[++index];
      if (!value) return { error: '--grant-random needs an agent name' };
      options.grantRandom.push(value);
    }
    else if (argument === '--allow-loopback-http' && command === 'run') {
      const value = rest[++index];
      if (!value) return { error: '--allow-loopback-http needs an agent name' };
      options.allowLoopbackHttp.push(value);
    }
    else if (argument === '--record-try-inputs' && command === 'run') {
      options.recordTryInputs = true;
    }
    else if (argument === '--record-try-error-messages' && command === 'run') {
      options.recordTryErrorMessages = true;
    }
    else if (argument === '--events' && command === 'verify-try') {
      options.events = rest[++index];
      if (!options.events) return { error: '--events needs an events.jsonl file' };
    }
    else if (argument === '--id' && command === 'verify-try') {
      options.id = rest[++index];
      if (!options.id) return { error: '--id needs a revision id' };
    }
    else if (argument === '--timeout' && command === 'verify-try') {
      const raw = rest[++index];
      if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return { error: '--timeout needs a positive integer in milliseconds' };
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed)) return { error: '--timeout is too large' };
      options.timeout = parsed;
    }
    else if (argument === '--store' && (command === 'run' || command === 'verify-try')) {
      options.store = rest[++index];
      if (!options.store) return { error: '--store needs a directory' };
    }
    else if (argument === '--agent' && (command === 'run' || command === 'verify-try')) {
      options.agent = rest[++index];
      if (!options.agent) return { error: '--agent needs an agent name' };
    }
    else if (argument === '--runtime' && !['init', 'verify-try', 'guide', 'lookup'].includes(command)) {
      options.runtime = rest[++index];
      if (!options.runtime) return { error: '--runtime needs a directory' };
    }
    else if (argument === '--defaults' && OPENING.includes(command)) {
      const raw = rest[++index];
      if (raw !== '1' && raw !== '2') return { error: '--defaults needs 1 or 2' };
      options.defaults = Number(raw);
    } else if (argument.startsWith('--')) return { error: `unknown option ${argument} for ${command}${nearest(argument, OPTIONS.filter(option => optionFor(option, command)))}` };
    else options.files.push(argument);
  }
  const [fewest, most, message] = options.all ? [1, 1, 'name one directory of ledgers with --all'] : COMMANDS[command];
  if (options.files.length < fewest || options.files.length > most) return { error: message };
  if (options.save && !options.records) return { error: '--save is read with --records' };
  if (options.summary && !options.all) return { error: '--summary is read with --all' };
  if (options.restoreModuleBindings !== null && options.state === null) return { error: '--restore-module-bindings requires --state' };
  if (options.httpAllow.length > 0 && options.http === null) {
    const flag = { restore: '--allow-restore', drainArchive: '--allow-drain-archive', close: '--allow-close' }[options.httpAllow[0]];
    return { error: `${flag} requires --http` };
  }
  if (options.log !== null && options.httpAllow.includes('restore')) return { error: '--log cannot be combined with --allow-restore' };
  if (options.log !== null && path.resolve(options.log) === path.resolve(options.files[0])) {
    return { error: '--log must not name the program file' };
  }
  if (options.log !== null && options.state !== null && path.resolve(options.log) === path.resolve(options.state)) {
    return { error: '--log and --state must be different files' };
  }
  if (options.brief && !options.json) return { error: '--brief requires --json' };
  if (options.current && !options.brief) return { error: '--current requires --brief' };
  if (options.trusted && options.brief) return { error: '--trusted cannot be combined with --brief' };
  if (options.python && options.json) return { error: '--python and --json cannot be used together' };
  if (options.python && options.from !== null) return { error: '--from is for TypeScript declarations, not --python' };
  if (options.recordTryErrorMessages && !options.recordTryInputs) {
    return { error: '--record-try-error-messages requires --record-try-inputs' };
  }
  if (command === 'run' && ((!options.tasks && options.components.length === 0) || !options.store)) {
    return { error: 'run requires --store <dir> and either --tasks <module> or --component <agent>:<answers>:<start>:<stop>=<file.wasm>' };
  }
  if (command === 'verify-try') {
    if (options.store !== null && options.files.length > 0) {
      return { error: 'verify-try takes either --store <dir> or <try-inputs.jsonl>, not both' };
    }
    if (options.store === null && options.files.length === 0) {
      return { error: 'verify-try requires --store <dir> or <try-inputs.jsonl>' };
    }
    if (options.components.length === 0) {
      return { error: 'verify-try requires at least one --component <file.wasm> or <agent>=<file.wasm>' };
    }
  }
  return options;
}

// The runtime as --defaults asks for it: every session the command opens
// from it reads its program under those defaults
// (spec/caveat-defaults-0.1.md). Throws where the runtime opens no session
// under them, before the command reads anything as they would have.
function asked(runtime, options) {
  if (options.defaults === null || options.defaults === undefined) return runtime;
  if (options.defaults > runtime.defaults) {
    throw new Error(`--defaults ${options.defaults}: this runtime reads a program under Caveat ${runtime.defaults}'s defaults and opens no session under Caveat ${options.defaults}'s`);
  }
  return withDefaults(runtime, options.defaults);
}

async function loadRuntime(options) {
  let runtime;
  try { runtime = await loadRuntimeFromDirectory(options.runtime ?? defaultRuntimeDirectory()); } catch (error) {
    console.error(`cannot load the Caveat runtime: ${error.message}`);
    return null;
  }
  try { return asked(runtime, options); } catch (error) {
    console.error(error.message);
    return null;
  }
}

// Reads the program and, when named, the events file. Null after reporting
// why either cannot be used.
async function readInputs(program, eventsFile) {
  let source;
  try { source = await readFile(program, 'utf8'); } catch (error) { console.error(`cannot read ${program}: ${error.message}`); return null; }
  let events = [];
  if (eventsFile) {
    try {
      const text = await readFile(eventsFile, 'utf8');
      events = parseEvents(text);
      // parseEvents skips blank lines; keep each event's line in the file.
      const lines = text.split(/\r?\n/).flatMap((line, index) => (line.trim() ? [index + 1] : []));
      events.forEach((event, index) => { event.line = lines[index]; });
    } catch (error) { console.error(`INVALID ${eventsFile}: ${error.message}`); return null; }
  }
  return { source, events };
}

// Sends the events in order. A fatal outcome ends the session, and the result
// describes the session before it.
function sendAll(session, events, each = () => {}) {
  const sent = [];
  const archive = [];
  let snapshot = session.snapshot();
  const initialSnapshot = { observations: snapshot.observations, relations: snapshot.relations };
  for (const { event, payload, agent, line } of events) {
    // An event an agent sent keeps its agent (spec/caveat-agents-0.1.md).
    const from = agent === undefined ? {} : { agent };
    try {
      const { snapshot: after, ...outcome } = agent === undefined
        ? session.dispatch(event, payload)
        : session.dispatch(event, payload, from);
      sent.push({ event, payload, ...from, outcome,
        ...(outcome.outcome === 'accepted' ? { sequence: after.sequence, effects: after.effects } : {}) });
      if (outcome.outcome === 'accepted') {
        snapshot = after;
        for (const item of session.drainArchive()) archive.push(item);
      }
      each({ event, payload, line, outcome, snapshot: outcome.outcome === 'accepted' ? after : null });
    } catch (error) {
      const outcome = { outcome: 'fatal', kind: error.kind ?? null, message: error.message };
      sent.push({ event, payload, ...from, outcome });
      each({ event, payload, line, outcome, snapshot: null });
      return { sent, snapshot, initialSnapshot, archive, failed: true };
    }
  }
  session.close();
  return { sent, snapshot, initialSnapshot, archive, failed: false };
}

async function openProgram(options, program, eventsFile) {
  const inputs = await readInputs(program, eventsFile);
  if (!inputs) return null;
  const runtime = await loadRuntime(options);
  if (!runtime) return null;
  try { return { ...inputs, runtime, session: runtime.open(inputs.source) }; } catch (error) {
    console.error(`${program} does not load: ${error.message}`);
    return null;
  }
}

async function explainProgram(options) {
  const [program, eventsFile] = options.files;
  const opened = await openProgram(options, program, eventsFile);
  if (!opened) return 2;
  const { sent, snapshot, initialSnapshot, archive, failed } = sendAll(opened.session, opened.events);
  const result = explain(snapshot, sent, {
    archive, initialSnapshot,
    laterCaveats: options.laterCaveats,
    lineageNotes: options.lineageNotes,
    trusted: options.trusted,
    ...(options.brief ? { brief: true, currentOnly: options.current } : {}),
  });
  if (options.json) console.log(options.brief ? JSON.stringify({ program, ...result }) : JSON.stringify({ program, ...result }, null, 2));
  else {
    console.log(formatExplanation(result, path.basename(program)));
    if (failed) console.log(`\nEvent ${sent.length} failed; the explanation above is of the session before it.`);
  }
  return failed ? 1 : 0;
}

async function dependentsOf(options) {
  const [program, subject, eventsFile] = options.files;
  const opened = await openProgram(options, program, eventsFile);
  if (!opened) return 2;
  const { sent, snapshot, archive, failed } = sendAll(opened.session, opened.events);
  let result;
  try { result = dependents(snapshot, subject, { archive }); } catch (error) { console.error(error.message); return 2; }
  const events = sent.map(({ event, payload, agent, outcome }) => ({ event, payload, ...(agent === undefined ? {} : { agent }), outcome }));
  if (options.json) console.log(JSON.stringify({ program, events, ...result }, null, 2));
  else {
    console.log(formatDependents(result, path.basename(program), sent.length));
    if (failed) console.log(`\nEvent ${sent.length} failed; the answer above is about the session before it.`);
  }
  return failed ? 1 : 0;
}

async function undoListOf(options) {
  const [program, eventsFile] = options.files;
  const opened = await openProgram(options, program, eventsFile);
  if (!opened) return 2;
  const { sent, snapshot, failed } = sendAll(opened.session, opened.events);
  const result = undoList(snapshot);
  const events = sent.map(({ event, payload, agent, outcome }) => ({ event, payload, ...(agent === undefined ? {} : { agent }), outcome }));
  if (options.json) console.log(JSON.stringify({ program, events, ...result }, null, 2));
  else {
    console.log(formatUndoList(result, path.basename(program), sent.length));
    if (failed) console.log(`\nEvent ${sent.length} failed; the list above is of the session before it.`);
  }
  return failed ? 1 : 0;
}

async function reviewOf(options) {
  if (options.all) return reviewAll(options);
  const [program, revision, eventsFile] = options.files;
  const opened = await openProgram(options, program, eventsFile);
  if (!opened) return 2;
  opened.session.close();
  let result;
  try { result = reviewWithConsulted(() => opened.runtime.open(opened.source), opened.events, revision); } catch (error) { console.error(error.message); return 2; }
  const failed = result.fatal !== null;
  if (options.json) console.log(JSON.stringify({ program, ...result }, null, 2));
  else {
    console.log([formatReview(result, path.basename(program)), ...formatConsulted(result.consulted)].join('\n'));
    if (failed) console.log('\nAn event failed; the review above is of the session before it.');
  }
  return failed ? 1 : 0;
}

// The ledgers under `directory`, sorted by path: NAME.cav beside
// NAME.events.jsonl, and a directory's only .cav beside events.jsonl.
// Dot directories and node_modules are skipped.
async function findLedgers(directory) {
  const found = [];
  const walk = async dir => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    const programs = [...names].filter(name => name.endsWith('.cav'));
    for (const name of programs) {
      const events = `${name.slice(0, -4)}.events.jsonl`;
      if (names.has(events)) found.push({ program: path.join(dir, name), events_file: path.join(dir, events) });
      else if (programs.length === 1 && names.has('events.jsonl')) found.push({ program: path.join(dir, name), events_file: path.join(dir, 'events.jsonl') });
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') await walk(path.join(dir, entry.name));
    }
  };
  await walk(directory);
  return found;
}

// The ledgers under `directory` with their sources and events, and the
// runtime; null after reporting why they cannot be read.
async function readLedgers(options, directory) {
  let found;
  try { found = await findLedgers(directory); } catch (error) { console.error(`cannot read ${directory}: ${error.message}`); return null; }
  if (!found.length) { console.error(`${directory} holds no ledger: name NAME.cav beside NAME.events.jsonl`); return null; }
  const runtime = await loadRuntime(options);
  if (!runtime) return null;
  const ledgers = [];
  let unusable = false;
  for (const item of found) {
    const inputs = await readInputs(item.program, item.events_file);
    if (!inputs) { unusable = true; continue; }
    ledgers.push({
      ...item,
      source: inputs.source,
      events: inputs.events.map(({ event, payload, agent }) => ({ event, payload, ...(agent === undefined ? {} : { agent }) })),
    });
  }
  return { runtime, ledgers, unusable };
}

async function reviewAll(options) {
  const [directory] = options.files;
  const read = await readLedgers(options, directory);
  if (!read) return 2;
  const { runtime, ledgers } = read;
  let { unusable } = read;
  const entries = reviewLedgers(source => runtime.open(source), ledgers);
  for (const entry of entries) {
    if (entry.error) { unusable = true; console.error(`${entry.program} does not load: ${entry.error}`); continue; }
    if (options.json) console.log(JSON.stringify(entry));
    else console.log([formatReview(entry, entry.program), ...formatConsulted(entry.consulted), ''].join('\n'));
  }
  const reviewed = entries.filter(entry => !entry.error);
  if (options.summary) {
    const summary = summarizeLedgers(entries);
    if (options.json) console.log(JSON.stringify(summary));
    else for (const line of formatSummary(summary)) console.log(line);
  }
  if (!options.json) console.log(`${reviewed.length} revision${reviewed.length === 1 ? '' : 's'} reviewed in ${ledgers.length} ledger${ledgers.length === 1 ? '' : 's'}.`);
  if (unusable) return 2;
  return reviewed.some(entry => entry.fatal !== null) ? 1 : 0;
}

async function findIn(options) {
  const [directory, ...words] = options.files;
  const read = await readLedgers(options, directory);
  if (!read) return 2;
  // Words match a program's path under the directory, not the directory's own.
  const ledgers = read.ledgers.map(item => ({ ...item, name: path.relative(directory, item.program) }));
  const report = findDecisions(source => read.runtime.open(source), ledgers, words.join(' '));
  for (const entry of report.searched) if (entry.error) console.error(`${entry.program} does not load: ${entry.error}`);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(formatFound(report));
    for (const entry of report.searched) {
      if (entry.fatal) console.log(`\nIn ${entry.program}, event ${entry.fatal.index + 1} failed; its decisions above are of the session before it.`);
    }
  }
  if (read.unusable || report.searched.some(entry => entry.error)) return 2;
  return report.searched.some(entry => entry.fatal) ? 1 : 0;
}

// As the source declares it: `target kind mushroom`, `sort in glowcap
// duskcap` (spec/caveat-typed-parameters-0.1.md), `commit id`
// (spec/caveat-identifiers-0.1.md) or `value 0..100`.
function describeParameter(parameter) {
  const { entity, member, identifier } = parameter.domain ?? {};
  if (entity) return `${parameter.name} kind ${entity.kind}`;
  if (member) return `${parameter.name} in ${member.members.join(' ')}`;
  if (identifier) return `${parameter.name} id`;
  return `${parameter.name} ${parameter.min}..${parameter.max}`;
}

async function validateProgram(options) {
  const [program] = options.files;
  const inputs = await readInputs(program);
  if (!inputs) return 2;
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  let session;
  try { session = runtime.open(inputs.source); } catch (error) {
    if (options.json) console.log(JSON.stringify({ schema: 'caveat-validate/0.1', program, loads: false, error: error.message }, null, 2));
    else console.error(`${program} does not load: ${error.message}`);
    return 2;
  }
  const snapshot = session.snapshot();
  session.close();
  const result = describeValidation(snapshot, program);
  if (options.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  const joined = items => (items.length ? items.join(', ') : 'none');
  console.log([
    `${path.basename(program)} loads.`,
    `  events: ${joined(result.events.map(event => (event.parameters?.length
      ? `${event.name} (${event.parameters.map(describeParameter).join(', ')})` : event.name)))}`,
    `  reading streams: ${joined(Object.entries(result.reading_streams).map(([name, stream]) => `${name} from ${stream.from}, ${stream.window ? 'window' : 'limit'} ${stream.limit}`))}`,
    `  decision series: ${joined(Object.entries(result.decision_series).map(([name, series]) => `${name}, limit ${series.limit}`))}`,
    `  displayed: ${joined(result.displayed)}`,
  ].join('\n'));
  return 0;
}

async function checkProgram(options) {
  const [program] = options.files;
  const inputs = await readInputs(program);
  if (!inputs) return 2;
  const refuse = message => {
    if (options.json) console.log(JSON.stringify({ schema: CHECK_SCHEMA, program, loads: false, error: message }, null, 2));
    else console.error(`${program} ${message}`);
    return 2;
  };
  if (inputs.source.startsWith('#caveat-bundle')) return refuse('is a bundle; check reads a single-file program');
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  let save;
  if (options.save) {
    try { save = await readFile(options.save, 'utf8'); } catch (error) { console.error(`cannot read ${options.save}: ${error.message}`); return 2; }
  }
  const asked = { unused: options.unused, ...(options.names ? { names: true } : {}), ...(options.records ? { records: true } : {}), ...(options.withdrawals ? { withdrawals: true } : {}), ...(options.caveat2 ? { caveat2: true } : {}), ...(save !== undefined ? { save } : {}) };
  let report;
  try { report = runtime.check(inputs.source, asked); } catch (error) {
    if (error.kind !== 'restore') return refuse(`does not load: ${error.message}`);
    if (options.json) console.log(JSON.stringify({ schema: CHECK_SCHEMA, program, loads: true, save: options.save, error: error.message }, null, 2));
    else console.error(`${options.save} does not restore with ${program}: ${error.message}`);
    return 2;
  }
  if (options.json) {
    const { schema, diagnostics, suppressed } = report;
    console.log(JSON.stringify({ schema, program, loads: true, strict: options.strict, diagnostics, suppressed }, null, 2));
  } else console.log(formatCheck(report, path.basename(program)));
  return options.strict && report.diagnostics.length ? 1 : 0;
}

async function typesOf(options) {
  const [program] = options.files;
  const inputs = await readInputs(program);
  if (!inputs) return 2;
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  let programInterface;
  try { programInterface = runtime.interface(inputs.source); } catch (error) {
    console.error(`${program} does not load: ${error.message}`);
    return 2;
  }
  if (options.json) console.log(JSON.stringify(programInterface, null, 2));
  else if (options.python) process.stdout.write(pythonDeclarations(programInterface, { program: path.basename(program) }));
  else process.stdout.write(declarations(programInterface, { program: path.basename(program), ...(options.from ? { from: options.from } : {}) }));
  return 0;
}

async function replayProgram(options) {
  const [program, eventsFile] = options.files;
  const opened = await openProgram(options, program, eventsFile);
  if (!opened) return 2;
  const write = record => console.log(JSON.stringify(record));
  const initial = opened.session.snapshot();
  write({ record: 'initial', sequence: initial.sequence, snapshot: initial });
  // A refused event leaves the sequence where it was.
  let sequence = initial.sequence;
  const { failed } = sendAll(opened.session, opened.events, ({ event, payload, line, outcome, snapshot }) => {
    if (outcome.outcome === 'fatal') { write({ record: 'fatal', line, event, payload, kind: outcome.kind, message: outcome.message }); return; }
    const { schema: _schema, ...result } = outcome;
    if (snapshot) sequence = snapshot.sequence;
    write({ record: 'event', line, event, payload, ...result, sequence, ...(snapshot ? { snapshot } : {}) });
  });
  return failed ? 1 : 0;
}

// The state file is replaced whole: the new text is written beside it and
// renamed over it, so a stop between the two leaves the earlier save in place.
async function writeState(file, text) {
  const partial = `${file}.${process.pid}.partial`;
  await writeFile(partial, text);
  await rename(partial, file);
}

// Event-log helpers for `caveat serve --log`: LF-terminated JSONL lines matching
// starter's events.jsonl (`{ event, payload, [agent] }`), synced on append and
// mended on startup when a crash left a torn trailing line without LF.
function parseServeLogLine(line, number) {
  let record;
  try { record = JSON.parse(line); } catch (error) {
    throw new Error(`line ${number} is not JSON: ${error.message}`);
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`line ${number} must be a JSON object`);
  }
  for (const key of Object.keys(record)) {
    if (key !== 'event' && key !== 'payload' && key !== 'agent') {
      throw new Error(`line ${number} has unknown field ${key}`);
    }
  }
  if (typeof record.event !== 'string' || !record.event) {
    throw new Error(`line ${number} must name an event`);
  }
  if ('payload' in record && (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload))) {
    throw new Error(`line ${number} payload must be an object`);
  }
  if ('agent' in record && (typeof record.agent !== 'string' || !record.agent)) {
    throw new Error(`line ${number} agent must be a non-empty string`);
  }
  return {
    event: record.event,
    payload: record.payload ?? {},
    ...(record.agent === undefined ? {} : { agent: record.agent }),
  };
}

const SERVE_LOG_PREFIX = '{"event":"';

function isTornServeLogTail(text) {
  return text.length < SERVE_LOG_PREFIX.length
    ? SERVE_LOG_PREFIX.startsWith(text)
    : text.startsWith(SERVE_LOG_PREFIX);
}

// Read-only inspection of an existing --log file: validates every complete
// non-blank line and checks any missing-LF tail BEFORE modifying disk.
// Never truncates or mutates a file that is not a valid Caveat event log.
async function inspectServeLog(file) {
  const bytes = await readFile(file);
  const complete = bytes.lastIndexOf(0x0a) + 1;
  const events = [];
  let lineCount = 0;
  if (complete > 0) {
    const lines = bytes.subarray(0, complete - 1).toString('utf8').split('\n');
    lineCount = lines.length;
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index].trim()) continue;
      events.push(parseServeLogLine(lines[index], index + 1));
    }
  }
  let truncateTo = null;
  let needsNewline = false;
  if (complete < bytes.length) {
    const tailNumber = lineCount + 1;
    const tailText = bytes.subarray(complete).toString('utf8');
    if (!tailText.trim()) {
      needsNewline = true;
    } else {
      let jsonError = null;
      try { JSON.parse(tailText); } catch (error) { jsonError = error; }
      if (jsonError === null) {
        // Complete JSON without trailing LF: valid log line is kept; non-log JSON is refused untouched.
        events.push(parseServeLogLine(tailText, tailNumber));
        needsNewline = true;
      } else if (isTornServeLogTail(tailText)) {
        // Genuine partial append from appendServeLogLine; defer truncation until replay/state checks pass.
        truncateTo = complete;
      } else {
        throw new Error(`line ${tailNumber} is not JSON: ${jsonError.message}`);
      }
    }
  }
  return { events, truncateTo, needsNewline };
}

async function prepareServeLogForWrite(file, { truncateTo = null, needsNewline = false } = {}) {
  if (truncateTo !== null) {
    const writable = await open(file, 'r+');
    try {
      await writable.truncate(truncateTo);
      await writable.sync();
    } finally { await writable.close(); }
    return;
  }
  const handle = await open(file, 'a');
  try {
    if (needsNewline) await handle.writeFile('\n', 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
}

async function appendServeLogLine(file, entry) {
  const handle = await open(file, 'a');
  try {
    await handle.writeFile(`${JSON.stringify(entry)}\n`, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
}

// The runtime's refusal of an unmarked save that needs a binding choice.
const AMBIGUOUS_BINDINGS = 'this source has ambiguous historical module bindings';

async function serveProgram(options) {
  const [program] = options.files;
  const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const inputs = await readInputs(program);
  if (!inputs) return 2;
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  // With --state, an existing file is the save to start from.
  let restore = null;
  if (options.state !== null && existsSync(options.state)) {
    try { restore = await readFile(options.state, 'utf8'); } catch (error) {
      write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'state', message: `cannot read ${options.state}: ${error.message}` } });
      return 2;
    }
  }
  if (options.restoreModuleBindings !== null && restore === null) {
    write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'state', message: '--restore-module-bindings requires an existing --state save' } });
    return 2;
  }
  const restoreOptions = options.restoreModuleBindings === null ? undefined : { moduleBindings: options.restoreModuleBindings };
  let pendingLog = null;
  let captureLog = false;
  let server;
  try {
    server = createServer({
      runtime,
      source: inputs.source,
      program: path.basename(program),
      restore,
      restoreOptions,
      allowRestore: options.log === null,
      onAccepted: options.log === null ? null : entry => { if (captureLog) pendingLog = entry; },
    });
  } catch (error) {
    // The runtime reads the save before the program, so a program that does
    // not load is told apart by opening it fresh: that is a load error. A
    // runtime that trapped restoring the file, as when the save is too large
    // for its memory (D070), cannot open anything again: its own error
    // stands, as fatal.
    let kind = 'load';
    let message = error.message;
    if (restore !== null && runtime.trapped) kind = 'fatal';
    else if (restore !== null && (restoreOptions !== undefined || hasBindingMarker(restore))) {
      // A fresh scoped load cannot diagnose a failed historical restore.
      // Preserve the selected profile's error and leave its file untouched.
      kind = 'state';
      message = `cannot restore ${options.state}: ${error.message}`;
    } else if (restore !== null) {
      // A save of this program that older releases of both kinds could have
      // written is refused until its history is chosen: it is still a save of
      // the program.
      const needsChoice = () => `${options.state} needs --restore-module-bindings scoped or legacy-hold-capture: ${error.message}`;
      try {
        runtime.open(inputs.source).close();
        kind = 'state';
        message = error.message.includes(AMBIGUOUS_BINDINGS)
          ? needsChoice()
          : `${options.state} is not a save of ${path.basename(program)}: ${error.message}`;
      } catch (loadError) {
        // An unmarked save of a bundle can be read as the releases that could
        // have written it read the bundle, which a fresh load does not: a
        // fresh load that fails otherwise than the restore did cannot say
        // whether that reading loads, so the restore's error stands (D096).
        if (inputs.source.startsWith('#caveat-bundle') && loadError.message !== error.message) {
          kind = 'state';
          message = error.message.includes(AMBIGUOUS_BINDINGS) ? needsChoice() : `cannot restore ${options.state}: ${error.message}`;
        } else message = loadError.message;
      }
    }
    write({ schema: 'caveat-serve/0.1', ready: false, error: { kind, message } });
    return 2;
  }

  const closeServerQuietly = () => { try { server.close(); } catch { /* runtime trapped */ } };
  let loggedEvents = 0;
  let replayedPastState = false;
  let logRepair = { truncateTo: null, needsNewline: false };
  if (options.log !== null) {
    const failLog = (message, kind = 'log') => {
      closeServerQuietly();
      write({ schema: 'caveat-serve/0.1', ready: false, error: { kind, message } });
      return 2;
    };
    const logExists = existsSync(options.log);
    const restoredSeq = restore === null ? 0 : server.handle('{"op":"snapshot"}').response.snapshot.sequence;
    let existingEvents = [];
    if (logExists) {
      try {
        const inspected = await inspectServeLog(options.log);
        existingEvents = inspected.events;
        logRepair = { truncateTo: inspected.truncateTo, needsNewline: inspected.needsNewline };
      } catch (error) {
        return failLog(`cannot read ${options.log}: ${error.message}`);
      }
    } else if (restore !== null && restoredSeq > 0) {
      return failLog(`${options.log} does not exist for state file ${options.state} at sequence ${restoredSeq}`);
    }
    if (restore !== null) {
      if (existingEvents.length < restoredSeq) {
        return failLog(`${options.log} has ${existingEvents.length} event${existingEvents.length === 1 ? '' : 's'}, fewer than ${options.state} at sequence ${restoredSeq}`);
      }
      const restoredStateSave = server.handle('{"op":"save"}').response.save;
      let verify;
      try {
        // Read as the restored session reads the program: a state file a
        // release with other defaults wrote keeps that release's reading.
        verify = runtime.open(inputs.source, { defaults: server.defaults });
        for (let index = 0; index < restoredSeq; index++) {
          const { event, payload, agent } = existingEvents[index];
          const outcome = agent === undefined
            ? verify.dispatch(event, payload)
            : verify.dispatch(event, payload, { agent });
          if (outcome.outcome !== 'accepted') {
            return failLog(`${options.log} line ${index + 1} was refused during verification: ${outcome.message}`);
          }
        }
        if (verify.save() !== restoredStateSave) {
          return failLog(`${options.log} does not match ${options.state} at sequence ${restoredSeq}`);
        }
      } catch (error) {
        return failLog(`${options.log} failed verification: ${error.message}`, runtime.trapped ? 'fatal' : 'log');
      } finally {
        try { verify?.close(); } catch { /* runtime trapped */ }
      }
      for (let index = restoredSeq; index < existingEvents.length; index++) {
        const { event, payload, agent } = existingEvents[index];
        const req = agent === undefined ? { op: 'dispatch', event, payload } : { op: 'dispatch', event, payload, agent };
        const { response } = server.handle(JSON.stringify(req));
        if (!response.ok || response.outcome !== 'accepted') {
          const detail = response.ok ? response.message : response.error.message;
          const kind = !response.ok && response.error.kind === 'fatal' ? 'fatal' : 'log';
          return failLog(`${options.log} line ${index + 1} was not accepted on replay: ${detail}`, kind);
        }
        replayedPastState = true;
      }
    } else {
      for (let index = 0; index < existingEvents.length; index++) {
        const { event, payload, agent } = existingEvents[index];
        const req = agent === undefined ? { op: 'dispatch', event, payload } : { op: 'dispatch', event, payload, agent };
        const { response } = server.handle(JSON.stringify(req));
        if (!response.ok || response.outcome !== 'accepted') {
          const detail = response.ok ? response.message : response.error.message;
          const kind = !response.ok && response.error.kind === 'fatal' ? 'fatal' : 'log';
          return failLog(`${options.log} line ${index + 1} was not accepted on replay: ${detail}`, kind);
        }
      }
    }
    loggedEvents = existingEvents.length;
    captureLog = true;
  }

  const flushLog = options.log === null ? null : async () => {
    const entry = pendingLog;
    pendingLog = null;
    if (entry !== null) await appendServeLogLine(options.log, entry);
  };
  // A fresh session writes its state before the first event. Explicitly
  // selecting an older save's bindings or replaying past --state from --log
  // also checkpoints immediately before serving.
  const checkpoint = options.state === null ? null : () => writeState(options.state, server.save().text);
  const needInitialCheckpoint = checkpoint !== null && (restore === null || restoreOptions !== undefined || replayedPastState);
  const readyBase = {
    ...server.ready,
    ...(checkpoint === null ? {} : { state: { path: options.state, restored: restore !== null } }),
    ...(options.log === null ? {} : { log: { path: options.log, events: loggedEvents } }),
  };
  if (options.http !== null) {
    const { HTTP_DEFAULT_DISABLED_OPS, httpListenError, startHttpServer } = await import('../lib/serve-http.mjs');
    const disabledOps = HTTP_DEFAULT_DISABLED_OPS.filter(op => !options.httpAllow.includes(op));
    let httpServer;
    try {
      httpServer = await startHttpServer({
        server,
        port: options.http,
        disabledOps,
        checkpoint,
        statePath: options.state,
        appendLog: flushLog,
        logPath: options.log,
      });
    } catch (error) {
      closeServerQuietly();
      write(httpListenError(options.http, error));
      return 2;
    }
    if (options.log !== null) {
      try { await prepareServeLogForWrite(options.log, logRepair); } catch (error) {
        await httpServer.close(true);
        write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'log', message: `cannot write ${options.log}: ${error.message}` } });
        return 2;
      }
    }
    if (needInitialCheckpoint) {
      try { await checkpoint(); } catch (error) {
        await httpServer.close(true);
        write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'state', message: `cannot write ${options.state}: ${error.message}` } });
        return 2;
      }
    }
    write({ ...readyBase, http: httpServer.info });
    return httpServer.wait();
  }
  if (options.log !== null) {
    try { await prepareServeLogForWrite(options.log, logRepair); } catch (error) {
      closeServerQuietly();
      write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'log', message: `cannot write ${options.log}: ${error.message}` } });
      return 2;
    }
  }
  if (needInitialCheckpoint) {
    try { await checkpoint(); } catch (error) {
      closeServerQuietly();
      write({ schema: 'caveat-serve/0.1', ready: false, error: { kind: 'state', message: `cannot write ${options.state}: ${error.message}` } });
      return 2;
    }
  }
  write(readyBase);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let status = 0;
  let stopped = false;
  for await (const line of lines) {
    if (!line.trim()) continue;
    pendingLog = null;
    const { response, exit, changed } = server.handle(line);
    if (changed && flushLog !== null) {
      try { await flushLog(); } catch (error) {
        write({ id: response.id, ok: false, error: { kind: 'log', message: `cannot write ${options.log}: ${error.message}` } });
        status = 1; stopped = true; break;
      }
    }
    if (changed && checkpoint !== null) {
      // The session took the event, but the file did not: answer with that
      // instead of the acceptance and stop, so the host does not believe the
      // file is current. The file still holds the session before this event.
      try { await checkpoint(); } catch (error) {
        write({ id: response.id, ok: false, error: { kind: 'state', message: `cannot write ${options.state}: ${error.message}` } });
        status = 1; stopped = true; break;
      }
    }
    write(response);
    if (typeof exit === 'number') { status = exit; stopped = true; break; }
  }
  if (!stopped || status !== 0) closeServerQuietly();
  process.stdin.destroy();
  return status;
}

function parseCliComponentTasks(options) {
  const byAgent = new Map();
  const list = [];
  for (const raw of options.components) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new RunnerError('config', `--component ${raw} must have the form <agent>:<answers>:<start>:<stop>=<file.wasm>`);
    }
    const left = raw.slice(0, eq).split(':');
    const file = raw.slice(eq + 1);
    if (left.length !== 4 || left.some(part => !part)) {
      throw new RunnerError('config', `--component ${raw} must name agent:answers:start:stop before =`);
    }
    const [agent, answers, start, stop] = left;
    if (byAgent.has(agent)) {
      throw new RunnerError('config', `--component specifies agent ${agent} more than once`);
    }
    const entry = { agent, answers, start, stop, component: file, grant: {} };
    byAgent.set(agent, entry);
    list.push(entry);
  }

  const grantTarget = (flag, agentName) => {
    const target = byAgent.get(agentName);
    if (!target) {
      throw new RunnerError('config', `${flag} names agent ${agentName}, which has no --component flag`);
    }
    return target.grant;
  };

  for (const raw of options.grantHttp) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new RunnerError('config', `--grant-http ${raw} must have the form <agent>=<origin>`);
    }
    const grant = grantTarget('--grant-http', raw.slice(0, eq));
    grant.http ??= [];
    grant.http.push(raw.slice(eq + 1));
  }
  for (const raw of options.grantDirs) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new RunnerError('config', `--grant-dir ${raw} must have the form <agent>=<ro|rw>:<host_dir>:<guest_dir>`);
    }
    const grant = grantTarget('--grant-dir', raw.slice(0, eq));
    const rest = raw.slice(eq + 1);
    const modeMatch = /^(ro|rw):(.+)$/.exec(rest);
    if (!modeMatch) {
      throw new RunnerError('config', `--grant-dir ${raw} must start with ro: or rw: after =`);
    }
    const mode = modeMatch[1];
    const pathPair = modeMatch[2];
    const lastColon = pathPair.lastIndexOf(':');
    if (lastColon <= 0 || lastColon === pathPair.length - 1) {
      throw new RunnerError('config', `--grant-dir ${raw} must separate <host_dir>:<guest_dir> with a colon`);
    }
    grant.dirs ??= [];
    grant.dirs.push({ path: pathPair.slice(0, lastColon), guest: pathPair.slice(lastColon + 1), mode });
  }
  for (const agentName of options.grantClock) {
    grantTarget('--grant-clock', agentName).clock = true;
  }
  for (const agentName of options.grantRandom) {
    grantTarget('--grant-random', agentName).random = true;
  }
  for (const agentName of options.allowLoopbackHttp) {
    grantTarget('--allow-loopback-http', agentName).allowLoopbackHttp = true;
  }
  return list;
}

// One stderr line for each try, lookup or key that failed (D122), as
// `python -m caveat_lang run` writes it; stdout carries only the protocol. A
// message on several lines (an engine's trap, say) is joined into one.
function writeRunFailure(info) {
  const step = info.step === 'perform' ? `perform try ${info.attempt}` : info.step;
  const message = info.error === undefined || info.error === null
    ? null
    : (info.error instanceof Error ? info.error.message : String(info.error)).replace(/\s*[\r\n]+\s*/g, ' ');
  process.stderr.write(`caveat run: ${info.id} ${step} ${info.reason ?? 'error'}${message === null ? '' : `: ${message}`}\n`);
}

// `caveat run` started by npx or from a global install cannot see the
// project's packages from its own folder, so boxed tasks look for jco from the
// folder the command runs in first, then beside the kit (D125).
function resolveProjectJco(folder) {
  try {
    return createRequire(path.join(folder, 'package.json')).resolve('@bytecodealliance/jco');
  } catch {
    return null;
  }
}

async function runProgram(options) {
  const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const failReady = (kind, message) => {
    write({ schema: RUN_SCHEMA, ready: false, error: { kind, message } });
    return 2;
  };
  const [program] = options.files;
  let source;
  try { source = await readFile(program, 'utf8'); } catch (error) {
    return failReady('read', `cannot read ${program}: ${error.message}`);
  }
  let runtime;
  try { runtime = await loadRuntimeFromDirectory(options.runtime ?? defaultRuntimeDirectory()); } catch (error) {
    return failReady('runtime', `cannot load the Caveat runtime: ${error.message}`);
  }
  try { runtime = asked(runtime, options); } catch (error) {
    return failReady('runtime', error.message);
  }
  let exported = null;
  let tasks = [];
  if (options.tasks) {
    let tasksModule;
    try {
      tasksModule = await import(pathToFileURL(path.resolve(options.tasks)).href);
    } catch (error) {
      return failReady('config', `cannot load tasks module ${options.tasks}: ${error.message}`);
    }
    exported = Array.isArray(tasksModule?.tasks) ? tasksModule : tasksModule?.default;
    if (!Array.isArray(exported?.tasks)) {
      return failReady('config', `${options.tasks} must export a tasks array`);
    }
    tasks = [...exported.tasks];
  }
  if (options.components.length > 0 || options.grantHttp.length > 0 || options.grantDirs.length > 0
    || options.grantClock.length > 0 || options.grantRandom.length > 0 || options.allowLoopbackHttp.length > 0) {
    try {
      tasks = [...tasks, ...parseCliComponentTasks(options)];
    } catch (error) {
      return failReady(error instanceof RunnerError ? error.kind : 'config', String(error?.message ?? error));
    }
  }
  const agent = options.agent ?? exported?.agent;
  if (typeof agent !== 'string' || !agent) {
    return failReady('config', 'pass --agent <name> (or export agent from --tasks)');
  }

  let box = exported?.box;
  const hasBoxedTasks = tasks.some(task => task && typeof task === 'object' && task.component !== undefined);
  if (hasBoxedTasks && !box) {
    let jco;
    const projectJco = resolveProjectJco(process.cwd());
    try {
      jco = await import(projectJco ? pathToFileURL(projectJco).href : '@bytecodealliance/jco');
    } catch (error) {
      if (projectJco) {
        return failReady('config', `cannot load @bytecodealliance/jco from ${projectJco}: ${error?.message ?? error}`);
      }
      return failReady(
        'config',
        'boxed WebAssembly component tasks require @bytecodealliance/jco; install it in your project (npm install @bytecodealliance/jco) and run caveat run from that folder',
      );
    }
    const { createJcoBox } = await import('../lib/box-node.mjs');
    box = createJcoBox({ jco });
  }

  let store;
  try {
    store = await fileStore(options.store);
  } catch (error) {
    return failReady('store', `cannot open store ${options.store}: ${error.message}`);
  }
  let runner;
  try {
    runner = await openRunner({
      runtime,
      source,
      store,
      agent,
      tasks,
      ...(box !== undefined ? { box } : {}),
      protectedPaths: {
        program: path.resolve(program),
        ...(options.tasks ? { tasks: path.resolve(options.tasks) } : {}),
      },
      recordTryInputs: options.recordTryInputs,
      recordTryErrorMessages: options.recordTryErrorMessages,
      ...(typeof exported?.generateKey === 'function' ? { generateKey: exported.generateKey } : {}),
      onError: writeRunFailure,
    });
  } catch (error) {
    const kind = error instanceof RunnerError ? error.kind : (error?.kind ?? 'load');
    return failReady(kind, String(error?.message ?? error));
  }
  const server = createRunServer({
    runner,
    program: path.basename(program),
    storePath: options.store,
    runtime: runtime.identity ?? {},
  });

  if (options.http !== null) {
    const { httpListenError, startHttpServer } = await import('../lib/serve-http.mjs');
    const disabledOps = options.httpAllow.includes('close') ? [] : ['close'];
    let httpServer;
    try {
      httpServer = await startHttpServer({ server, port: options.http, disabledOps });
    } catch (error) {
      await runner.close();
      write(httpListenError(options.http, error, RUN_SCHEMA));
      return 2;
    }
    write({ ...server.ready, http: httpServer.info });
    return httpServer.wait();
  }

  write(server.ready);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let status = 0;
  let stopped = false;
  const onSignal = () => {
    stopped = true;
    lines.close();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { response, exit } = await server.handle(line);
      write(response);
      if (typeof exit === 'number') { status = exit; stopped = true; break; }
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await runner.close();
    process.stdin.destroy();
  }
  return status;
}

function parseVerifyComponents(rawComponents) {
  const map = new Map();
  let defaultComponent = null;
  for (const spec of rawComponents) {
    const eq = spec.indexOf('=');
    const prefix = eq > 0 ? spec.slice(0, eq) : '';
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
      const file = spec.slice(eq + 1);
      if (!file) throw new Error(`--component ${spec}: missing file path`);
      if (map.has(prefix)) throw new Error(`duplicate --component for agent ${prefix}`);
      map.set(prefix, file);
    } else {
      if (defaultComponent !== null) {
        throw new Error('pass at most one unnamed --component; use <agent>=<file.wasm> for multiple agents');
      }
      defaultComponent = spec;
    }
  }
  if (defaultComponent !== null) map.set('*', defaultComponent);
  return map;
}

async function verifyTryProgram(options) {
  let components;
  try { components = parseVerifyComponents(options.components); } catch (error) {
    console.error(error.message);
    return 2;
  }
  const tryFile = options.store !== null ? path.join(options.store, 'try-inputs.jsonl') : options.files[0];
  let tryInputs;
  try { tryInputs = await readFile(tryFile, 'utf8'); } catch (error) {
    console.error(`cannot read ${tryFile}: ${error.message}`);
    return 2;
  }
  let events = undefined;
  const eventsFile = options.events !== null
    ? options.events
    : (options.store !== null && existsSync(path.join(options.store, 'events.jsonl'))
      ? path.join(options.store, 'events.jsonl')
      : null);
  if (eventsFile !== null) {
    try { events = await readFile(eventsFile, 'utf8'); } catch (error) {
      console.error(`cannot read ${eventsFile}: ${error.message}`);
      return 2;
    }
  }
  let jco;
  const projectJco = resolveProjectJco(process.cwd());
  try {
    jco = await import(projectJco ? pathToFileURL(projectJco).href : '@bytecodealliance/jco');
  } catch (error) {
    if (projectJco) {
      console.error(`cannot load @bytecodealliance/jco from ${projectJco}: ${error?.message ?? error}`);
    } else {
      console.error('verify-try requires @bytecodealliance/jco; install it in your project (npm install @bytecodealliance/jco) and run caveat verify-try from that folder');
    }
    return 2;
  }
  const { createJcoBox, formatTryVerify, verifyTryInputs } = await import('../lib/box-node.mjs');
  let result;
  try {
    result = await verifyTryInputs({
      box: createJcoBox({ jco }),
      tryInputs,
      components,
      ...(events !== undefined ? { events } : {}),
      ...(options.id !== null ? { id: options.id } : {}),
      ...(options.agent !== null ? { agent: options.agent } : {}),
      timeout: options.timeout,
    });
  } catch (error) {
    console.error(String(error?.message ?? error));
    return 2;
  }
  if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else console.log(formatTryVerify(result));
  return result.ok ? 0 : 1;
}

const TEMPLATES = ['umbrella.cav', 'umbrella.scenarios.json', 'events.jsonl'];

async function init(options) {
  const directory = options.files[0] ?? '.';
  const existing = TEMPLATES.filter(name => existsSync(path.join(directory, name)));
  if (existing.length) {
    console.error(`${existing.map(name => path.join(directory, name)).join(', ')} already exist${existing.length === 1 ? 's' : ''}; nothing written`);
    return 2;
  }
  if (existsSync(directory) && !statSync(directory).isDirectory()) {
    console.error(`${directory} is a file, not a directory; give init a directory to write the starter files in`);
    return 2;
  }
  const templates = fileURLToPath(new URL('../templates/', import.meta.url));
  try {
    await mkdir(directory, { recursive: true });
    for (const name of TEMPLATES) await writeFile(path.join(directory, name), await readFile(path.join(templates, name)), { flag: 'wx' });
  } catch (error) {
    console.error(`cannot write the starter files in ${directory}: ${error.message}`);
    return 2;
  }
  const where = directory === '.' ? '' : ` in ${directory}`;
  console.log([
    `Wrote ${TEMPLATES.slice(0, -1).join(', ')} and ${TEMPLATES.at(-1)}${where}, the program from docs/GETTING_STARTED.md.`,
    'Next:',
    '  npx --no-install caveat-lang test umbrella.scenarios.json',
    '  npx --no-install caveat-lang explain umbrella.cav events.jsonl',
    '  npx --no-install caveat-lang dependents umbrella.cav sky events.jsonl',
  ].join('\n'));
  return 0;
}

async function testScenarios(options) {
  const files = [];
  let invalid = false;
  for (const file of options.files) {
    try {
      files.push({ file, doc: parseScenarioFile(await readFile(file, 'utf8')) });
    } catch (error) {
      invalid = true;
      console.error(`INVALID ${file}: ${error.message}`);
    }
  }
  if (invalid) return 2;

  const directory = options.runtime ?? defaultRuntimeDirectory();
  let runtime = await loadRuntime(options);
  if (!runtime) return 2;

  // Check each program before the first scenario (spec/caveat-scenarios-0.1.md):
  // the report prints with the run, and an error stops it; warnings run on.
  // A program that cannot be read or does not load is left to its scenarios.
  let stopped = false;
  for (const entry of files) {
    entry.checks = {};
    const names = new Set([entry.doc.source, ...entry.doc.scenarios.map(scenario => scenario.source).filter(Boolean)]);
    for (const name of names) {
      let checked;
      try {
        const source = await readFile(path.resolve(path.dirname(entry.file), name), 'utf8');
        if (source.startsWith('#caveat-bundle')) continue;
        checked = runtime.check(source);
      } catch { continue; }
      const { diagnostics, suppressed } = checked;
      entry.checks[name] = { diagnostics, suppressed };
      if (!options.json && (diagnostics.length || suppressed.length)) console.log(formatCheck(checked, name));
      if (diagnostics.some(diagnostic => diagnostic.severity === 'error')) stopped = true;
    }
  }
  if (stopped) {
    const unrun = files.map(({ file, checks }) => ({ file, sources: {}, check: checks, scenarios: [], passed: 0, failed: 0 }));
    if (options.json) console.log(JSON.stringify(report(unrun, runtime.identity), null, 2));
    console.error('check reported an error; no scenario ran');
    return 2;
  }

  const reports = [];
  for (const { file, doc, checks } of files) {
    const hashes = {};
    const readSource = async relative => {
      const text = await readFile(path.resolve(path.dirname(file), relative), 'utf8');
      hashes[relative] = createHash('sha256').update(text).digest('hex');
      return text;
    };
    const result = await runScenarioFile(doc, {
      runtime, file, readSource,
      reload: async () => { runtime = asked(await loadRuntimeFromDirectory(directory), options); return runtime; },
    });
    result.sources = hashes;
    result.check = checks;
    reports.push(result);
    if (!options.json) console.log(formatFileReport(result));
  }
  const summary = report(reports, runtime.identity);
  if (options.json) console.log(JSON.stringify(summary, null, 2));
  return summary.failed ? 1 : 0;
}

async function diagnose(options) {
  const result = await doctor({ ...(options.runtime ? { runtimeDirectory: options.runtime } : {}) });
  console.log(options.json ? JSON.stringify(result, null, 2) : formatDoctor(result));
  return result.ok ? 0 : 1;
}

// Frame requests before decoding UTF-8. Discard an oversized line up to its
// delimiter so the next request can still be answered in the same process.
async function* rippleRequests(input, stream) {
  const limit = 1024 * 1024;
  let chunks = [];
  let bytes = 0;
  function finish() {
    const value = bytes > limit ? null : Buffer.concat(chunks).toString('utf8');
    chunks = [];
    bytes = 0;
    return value;
  }
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = stream ? chunk.indexOf(10, start) : -1;
      const end = newline < 0 ? chunk.length : newline;
      bytes += end - start;
      if (bytes <= limit) chunks.push(chunk.subarray(start, end));
      if (newline >= 0) yield finish();
      start = end + 1;
    }
  }
  if (bytes || !stream) yield finish();
}

async function ripple(options) {
  const [mode, file] = options.files;
  const names = { record: 'caveat_record', replay: 'caveat_record', 'what-if': 'caveat_what_if', reconsider: 'caveat_reconsider' };
  const stream = mode === 'stream';
  if (stream ? file !== undefined : mode !== 'handoff' && !Object.hasOwn(names, mode)) {
    console.error('Use ripple record, what-if, reconsider, replay or handoff [request.json], or ripple stream on stdin.');
    return 2;
  }
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  let failed = false;
  function failure(error) {
    failed = true;
    return { schema: 'caveat-ripple/0.1', error: error.message };
  }
  try {
    const input = !file || file === '-' ? process.stdin : (await open(file, 'r')).createReadStream();
    for await (const line of rippleRequests(input, stream)) {
      let output;
      try {
        if (line === null) throw new Error('Ripple request exceeds 1 MiB');
        const data = JSON.parse(line.replace(/^\uFEFF/, ''));
        if (stream && (!data || typeof data !== 'object' || !Object.hasOwn(data, 'operation') ||
          !Object.hasOwn(data, 'arguments') || Object.keys(data).length !== 2)) {
          throw new Error('expected {operation, arguments}');
        }
        const report = mode === 'replay' && data?.schema === handoffSchema;
        const compact = mode === 'replay' && data && Object.hasOwn(data, 'facts') && !Object.hasOwn(data, 'ledger');
        if (mode === 'handoff' || report || compact) {
          checkHandoffKeys(line, data);
          output = runHandoff(runtime, report ? data.handoff : data);
        } else if (mode === 'replay') {
          // Recompute from history, even if the input is a hypothetical
          // preview or its derived statuses were edited after the call.
          const ledger = Array.isArray(data) ? data : data?.ledger;
          output = runRipple(runtime, 'caveat_record', { ledger });
        } else {
          output = stream ? runRipple(runtime, data.operation, data.arguments) : runRipple(runtime, names[mode], data);
        }
      } catch (error) { output = failure(error); }
      const json = JSON.stringify(output, null, stream || options.json ? 0 : 2);
      if (!process.stdout.write(json + '\n')) await new Promise(resolve => process.stdout.once('drain', resolve));
    }
  } catch (error) {
    console.log(JSON.stringify(failure(error)));
  }
  return failed ? 1 : 0;
}

function runCorrectionDemo(runtime) {
  const record = runRipple(runtime, 'caveat_record', { entries: [
    { kind: 'fact', id: 'tested', text: 'The passing tests covered the edited copy.' },
    { kind: 'fact', id: 'docs', text: 'A separate review checked the setup guide.' },
    { kind: 'decision', id: 'verified', text: 'Count the change as verified.', because: ['tested'] },
    { kind: 'decision', id: 'announce', text: 'Tell the user the fix is ready.', because: ['verified'] },
    { kind: 'decision', id: 'keep_guide', text: 'Keep the reviewed guide.', because: ['docs'] },
  ] });
  const correction = { ledger: record.ledger, fact: 'tested' };
  const preview = runRipple(runtime, 'caveat_what_if', correction);
  const reason = 'The test runner loaded the installed copy instead of the edited checkout.';
  const result = runRipple(runtime, 'caveat_reconsider', { ...correction, reason });
  return { schema: 'caveat-demo/0.1', demo: 'correction', reason, before: record.standing,
    preview: preview.affected, unchanged: preview.ledger.length === record.ledger.length, result };
}

function formatCorrectionDemo({ reason, before, preview, result }) {
  return [
    'The tests passed. Can we tell the user the fix is ready? (Illustrative data)',
    'Before: ' + before.join(', '),
    reason,
    'Preview only: ' + preview.join(' -> ') + ' would reopen. No record changed.',
    'Correction recorded in memory:',
    ...result.decisions.map(row => `  ${row.status.padEnd(9)} ${row.text} (based on ${row.because.join(', ')})`),
    'Next: test the edited checkout and correct the earlier report.',
    'Try your own data with caveat-lang ripple record or caveat-lang guide mcp.',
  ].join('\n');
}

async function demonstrate(options) {
  const demos = { agent: [runAgentDemo, formatAgentDemo], ripple: [runRippleDemo, formatRippleDemo], correction: [runCorrectionDemo, formatCorrectionDemo] };
  const name = options.files[0];
  if (!Object.hasOwn(demos, name)) { console.error('unknown demonstration; use demo agent or demo ripple or demo correction'); return 2; }
  const [runDemo, formatDemo] = demos[name];
  const runtime = await loadRuntime(options);
  if (!runtime) return 2;
  try {
    const result = await runDemo(runtime);
    console.log(options.json ? JSON.stringify(result, null, 2) : formatDemo(result));
    return 0;
  } catch (error) {
    if (options.json) console.log(JSON.stringify({ schema: 'caveat-demo/0.1', demo: name, error: error.message }));
    else console.error(`${name} demonstration failed: ${error.message}`);
    return 1;
  }
}

// The topics guide prints, each a document the package already carries, so
// there is no second copy to drift: the kit's own under docs/, and copies of
// repository files under docs/reference/ (kit/pack-docs.json), which a
// checkout reads from the repository itself.
const GUIDE_TOPICS = [
  ['start', 'docs/AGENT_START.md', 'install, check the install, and build one small tested integration'],
  ['card', 'docs/AUTHORING_CARD.md', 'one tested program, its scenarios and the costliest mistakes'],
  ['language', 'docs/REFERENCE.md', 'the language on one page: commands, syntax, common mistakes'],
  ['example', 'docs/WORKED_EXAMPLE.md', 'one program taken through validate, check, test and explain'],
  ['authoring', 'reference:docs/AI_AUTHORING.md', 'the authoring loop, numeric ranges, the clock, evidence that ages'],
  ['host', 'reference:docs/USE_FROM_YOUR_PROGRAM.md', 'use Caveat from JS or Python, serve, types or MCP'],
  ['tutorial', 'docs/GETTING_STARTED.md', 'a first program, explained file by file'],
  ['starter', 'docs/STARTER.md', 'a host for one program that an app can call, save and restart'],
  ['mcp', 'docs/MCP.md', 'the MCP authoring tools and their limits'],
  ['completion', 'docs/COMPLETION.md', 'verify a delivery and watch for changed evidence'],
  ['history', 'docs/HISTORY.md', 'history, departure and the host archive'],
  ['games', 'docs/GAMES.md', 'Caveat in a game'],
  ['upgrade', 'reference:docs/UPGRADING_TO_2.0.md', 'what changed in Caveat 2.0 and how to upgrade'],
  ['names', 'docs/NAMES.md', 'the caveat-lang and caveat commands; other projects named Caveat'],
  ['docs', 'docs/README.md', 'every document and specification in the package'],
];

function guideFile(document) {
  const kitRoot = fileURLToPath(new URL('..', import.meta.url));
  if (!document.startsWith('reference:')) return path.join(kitRoot, document);
  const file = document.slice('reference:'.length);
  const packed = path.join(kitRoot, 'docs', 'reference', file);
  return existsSync(packed) ? packed : path.join(kitRoot, '..', file);
}

async function guide(options) {
  const [topic] = options.files;
  if (topic === undefined) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const width = Math.max(...GUIDE_TOPICS.map(([name]) => name.length));
    console.log(`CAVEAT Language ${manifest.version}: the guide. Everything here is in this package.

Caveat keeps an AI's reasons in a record you can check. Values carry their
evidence and caveats, decisions keep the grounds they were made on, and the
program's rules reopen a decision when its evidence changes.

The loop for writing a program:
  1. caveat-lang init
     writes a small program, its scenarios and an events file to start from
  2. caveat-lang check PROGRAM.cav
     does it load, and is anything worth a second look?
  3. caveat-lang test FILE.scenarios.json
     does it give the outcomes you expect, written as scenarios?
  4. caveat-lang explain PROGRAM.cav EVENTS.jsonl
     after those events, what does each decision rest on?

See it work first: caveat-lang demo ripple
(one wrong fact, the decisions to redo however far away, and what still stands)
Already have facts and decisions? Try caveat-lang demo correction, then
caveat-lang ripple record with JSON. No Caveat source needed.

Before writing Caveat, read the card: caveat-lang guide card
Look up one symbol, effect or code: caveat-lang lookup <term>

Topics (caveat-lang guide TOPIC prints one):
${GUIDE_TOPICS.map(([name, , about]) => `  ${name.padEnd(width)}  ${about}`).join('\n')}

The documents are in ${path.dirname(guideFile('docs/README.md'))}.
caveat-lang help lists every command and option.`);
    return 0;
  }
  const entry = GUIDE_TOPICS.find(([name]) => name === topic);
  if (!entry) {
    console.error(`no guide topic ${topic}${nearest(topic, GUIDE_TOPICS.map(([name]) => name))}\nRun caveat-lang guide for the topics.`);
    return 2;
  }
  const file = guideFile(entry[1]);
  let text;
  try { text = await readFile(file, 'utf8'); } catch (error) {
    console.error(`cannot read the ${topic} guide: ${error.message}`);
    return 2;
  }
  console.log(`File: ${file} (its links are relative to it)\n`);
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  return 0;
}

// Offline reference lookup: parses the shipped docs/REFERENCE.md tables and
// spec/caveat-check-0.1.md warning catalog directly so entries stay in sync
// with the package docs and run without loading the WebAssembly runtime.
const LOOKUP_CATEGORIES = [
  ['commands', 'CLI commands'],
  ['declarations', 'program declarations (claim, evidence, caveat, decisions, ...)'],
  ['effects', 'rule effects inside on / proc (commit, reopen, withdraw, ...)'],
  ['expressions', 'operators, built-in functions and predicates (alias: functions)'],
  ['codes', 'dispatch rejection origins and codes (alias: refusals)'],
  ['warnings', 'caveat check warning codes (C001-C016)'],
  ['mistakes', 'common authoring mistakes'],
];

const LOOKUP_CATEGORY_ALIAS = new Map([
  ['command', 'commands'], ['commands', 'commands'],
  ['decl', 'declarations'], ['declaration', 'declarations'], ['declarations', 'declarations'],
  ['effect', 'effects'], ['effects', 'effects'], ['rule', 'effects'], ['rules', 'effects'],
  ['expr', 'expressions'], ['expression', 'expressions'], ['expressions', 'expressions'],
  ['fn', 'expressions'], ['func', 'expressions'], ['function', 'expressions'], ['functions', 'expressions'],
  ['builtin', 'expressions'], ['builtins', 'expressions'], ['predicate', 'expressions'], ['predicates', 'expressions'],
  ['code', 'codes'], ['codes', 'codes'], ['outcome', 'codes'], ['outcomes', 'codes'],
  ['refusal', 'codes'], ['refusals', 'codes'], ['error', 'codes'], ['errors', 'codes'],
  ['warn', 'warnings'], ['warning', 'warnings'], ['warnings', 'warnings'], ['check', 'warnings'],
  ['mistake', 'mistakes'], ['mistakes', 'mistakes'], ['gotcha', 'mistakes'], ['gotchas', 'mistakes'],
]);

const LOOKUP_SYMBOL_ALIAS = new Map([
  ['count', 'history_count'], ['len', 'history_count'], ['length', 'history_count'], ['size', 'history_count'],
  ['has_reading', 'has_sample'], ['latest_reading', 'latest'], ['latest_sample', 'latest'],
  ['is_committed', 'committed'], ['is_reopened', 'reopened'], ['is_resolved', 'resolved'],
  ['is_withdrawn', 'withdrawn'], ['is_observed', 'observed'], ['is_reinstated', 'reinstated'],
  ['is_on_hold', 'on_hold'], ['caveat_of', 'has_caveat'], ['has_any_caveat', 'carries_any'], ['sum_of', 'sum'],
]);

function stripMarkdownLinks(text) {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\\\|/g, '|').trim();
}

function splitMarkdownRow(line) {
  const cells = [];
  let current = '';
  let escaped = false;
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (const ch of trimmed) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function extractFunctionCallKeys(text) {
  const keys = new Set();
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    for (const fn of match[1].matchAll(/\b([a-z][a-z0-9_]*)\s*\(/gi)) keys.add(fn[1].toLowerCase());
  }
  return [...keys];
}

function hasWord(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`).test(text);
}

function extractBacktickKeys(text) {
  const keys = new Set();
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const inside = match[1].trim();
    const firstWord = /^[a-z][a-z0-9_-]*/i.exec(inside);
    if (firstWord) keys.add(firstWord[0].toLowerCase());
    for (const fn of inside.matchAll(/\b([a-z][a-z0-9_]*)\s*\(/gi)) keys.add(fn[1].toLowerCase());
    if (/^[a-z0-9_ ]+$/.test(inside)) {
      for (const word of inside.split(/\s+/)) if (word.length >= 2) keys.add(word.toLowerCase());
    }
  }
  return [...keys];
}

function parseOutcomeCodes(origin, cell) {
  const entries = [];
  let i = 0;
  while (i < cell.length) {
    const start = cell.indexOf('`', i);
    if (start < 0) break;
    const end = cell.indexOf('`', start + 1);
    if (end < 0) break;
    const code = cell.slice(start + 1, end).trim();
    i = end + 1;
    if (!/^[a-z][a-z0-9_]*$/.test(code)) continue;
    let rest = cell.slice(i);
    const ws = /^\s*/.exec(rest)[0].length;
    i += ws;
    let detail = '';
    if (cell[i] === '(') {
      let depth = 0;
      let inCode = false;
      const dStart = i + 1;
      while (i < cell.length) {
        const ch = cell[i];
        if (ch === '`') inCode = !inCode;
        else if (!inCode && ch === '(') depth += 1;
        else if (!inCode && ch === ')') {
          depth -= 1;
          if (depth === 0) {
            detail = stripMarkdownLinks(cell.slice(dStart, i));
            i += 1;
            break;
          }
        }
        i += 1;
      }
    }
    const form = `${origin}/${code}`;
    entries.push({
      section: 'codes',
      form,
      summary: detail || `${origin} refusal`,
      keys: [code.toLowerCase(), form.toLowerCase(), origin.toLowerCase()],
    });
  }
  return entries;
}

function parseReferenceEntries(markdown) {
  const sectionMap = new Map([
    ['## Commands', 'commands'],
    ['### Declarations', 'declarations'],
    ['### Rules', 'effects'],
    ['### Expressions', 'expressions'],
    ['## Outcomes', 'codes'],
    ['## Common mistakes', 'mistakes'],
  ]);
  const entries = [];
  let section = null;
  let tableHeaderSeen = false;
  let currentMistake = null;
  const flushMistake = () => {
    if (!currentMistake) return;
    const clean = stripMarkdownLinks(currentMistake.replace(/\s+/g, ' ').trim());
    const dot = clean.indexOf('. ');
    const form = dot > 0 && dot <= 72 ? clean.slice(0, dot + 1) : clean.slice(0, 72);
    entries.push({
      section: 'mistakes',
      form,
      summary: clean,
      keys: extractBacktickKeys(clean),
    });
    currentMistake = null;
  };
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{2,3}\s+/.test(line)) {
      flushMistake();
      section = sectionMap.get(line) ?? null;
      tableHeaderSeen = false;
      continue;
    }
    if (!section) continue;
    if (section === 'mistakes') {
      if (line.startsWith('- ')) {
        flushMistake();
        currentMistake = line.slice(2);
      } else if (currentMistake && line) {
        currentMistake += ` ${line}`;
      } else if (!line) {
        flushMistake();
      }
      continue;
    }
    if (!line.startsWith('|')) continue;
    const cells = splitMarkdownRow(line);
    if (cells.length < 2) continue;
    if (cells.every(cell => /^-+$/.test(cell.replace(/\s+/g, '')))) {
      tableHeaderSeen = true;
      continue;
    }
    if (!tableHeaderSeen) continue;
    const left = stripMarkdownLinks(cells[0]);
    const right = stripMarkdownLinks(cells[1]);
    if (section === 'codes') {
      const origin = left.replace(/`/g, '').trim();
      entries.push(...parseOutcomeCodes(origin, cells[1]));
      continue;
    }
    const keys = section === 'expressions'
      ? [...new Set([left.toLowerCase(), ...extractBacktickKeys(cells[1])])]
      : extractBacktickKeys(cells[0]);
    const bodyKeys = section === 'expressions'
      ? []
      : extractFunctionCallKeys(cells[1]).filter(k => !keys.includes(k));
    entries.push({
      section,
      form: left.replace(/^`|`$/g, ''),
      summary: right,
      keys,
      bodyKeys,
    });
  }
  flushMistake();
  return entries;
}

function parseCheckWarnings(markdown) {
  const entries = [];
  const lines = markdown.split(/\r?\n/);
  const headingIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{2,3}\s+/.test(lines[i])) headingIndices.push(i);
  }
  for (let h = 0; h < headingIndices.length; h++) {
    const start = headingIndices[h];
    const line = lines[start].trim();
    if (!line.startsWith('### ')) continue;
    const codes = [...line.matchAll(/(C\d{3}) `([a-z0-9-]+)`/g)];
    if (!codes.length) continue;
    const end = headingIndices[h + 1] ?? lines.length;
    const sectionLines = lines.slice(start + 1, end);

    // Collect paragraphs and markdown table rows inside this warning section.
    const paragraphs = [];
    const tableRows = new Map();
    let current = [];
    let inFence = false;
    const flush = () => {
      if (current.length) {
        paragraphs.push(current.join(' ').trim());
        current = [];
      }
    };
    for (const raw of sectionLines) {
      const trimmed = raw.trim();
      if (trimmed.startsWith('```')) {
        flush();
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (trimmed.startsWith('|')) {
        flush();
        const cells = splitMarkdownRow(trimmed);
        if (cells.length >= 2 && /^C\d{3}$/.test(cells[0])) {
          tableRows.set(cells[0], stripMarkdownLinks(cells[1]));
        }
        continue;
      }
      if (!trimmed) {
        flush();
        continue;
      }
      current.push(trimmed);
    }
    flush();

    const optInParagraph = paragraphs.find(p => p.startsWith('Reported only with '));
    const baseFlag = optInParagraph ? /`(--[a-z0-9-]+)`/.exec(optInParagraph)?.[1] ?? null : null;
    const fallback = paragraphs.find(p => !p.startsWith('**Status:**') && !p.startsWith('Reported only with ')) ?? '';

    for (const [, code, name] of codes) {
      let flag = baseFlag;
      if (optInParagraph && new RegExp(`\\b${code}\\b[^.;]*--save`).test(optInParagraph)) {
        flag = baseFlag ? `${baseFlag} --save` : '--save';
      }
      let summary = tableRows.get(code);
      if (!summary) {
        const direct = paragraphs.find(p => p.startsWith(`**${code}** `) || p.startsWith(`${code} `));
        summary = stripMarkdownLinks((direct ?? fallback).replace(/\*\*(C\d{3})\*\*/g, '$1'));
      }
      if (flag) summary = `(with ${flag}) ${summary}`;
      entries.push({
        section: 'warnings',
        form: `${code} ${name}`,
        summary,
        keys: [code.toLowerCase(), name.toLowerCase(), `${code.toLowerCase()} ${name.toLowerCase()}`],
        bodyKeys: [],
      });
    }
  }
  return entries;
}

function parseProfileCheckWarnings(markdown) {
  const entries = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^(C\d{3}) `([a-z0-9-]+)`\s*(?:\(([^)]+)\))?:\s*(.+)$/.exec(lines[i].trim());
    if (!match) continue;
    const [, code, name, qualifier, first] = match;
    const parts = [first.trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('```')) break;
      parts.push(trimmed);
    }
    const prefix = qualifier ? `(${qualifier}) ` : '';
    entries.push({
      section: 'warnings',
      form: `${code} ${name}`,
      summary: `${prefix}${stripMarkdownLinks(parts.join(' '))}`,
      keys: [code.toLowerCase(), name.toLowerCase(), `${code.toLowerCase()} ${name.toLowerCase()}`],
      bodyKeys: [],
    });
  }
  return entries;
}

async function lookupReference(options) {
  const file = guideFile('docs/REFERENCE.md');
  let markdown;
  try { markdown = await readFile(file, 'utf8'); } catch (error) {
    console.error(`cannot read the language reference: ${error.message}`);
    return 2;
  }
  const entries = parseReferenceEntries(markdown);
  const warnings = [];
  try {
    const checkSpec = await readFile(guideFile('reference:spec/caveat-check-0.1.md'), 'utf8');
    warnings.push(...parseCheckWarnings(checkSpec));
  } catch { /* optional if check spec is absent */ }
  try {
    const unsetSpec = await readFile(guideFile('reference:spec/caveat-unset-states-0.1.md'), 'utf8');
    for (const item of parseProfileCheckWarnings(unsetSpec)) {
      if (!warnings.some(existing => existing.form === item.form)) warnings.push(item);
    }
  } catch { /* optional if unset states spec is absent */ }
  warnings.sort((a, b) => a.form.localeCompare(b.form));
  entries.push(...warnings);
  const query = options.files.join(' ').trim();
  if (!query) {
    const counts = Object.fromEntries(LOOKUP_CATEGORIES.map(([name]) => [name, entries.filter(e => e.section === name).length]));
    if (options.json) {
      console.log(JSON.stringify({
        schema: 'caveat-lookup/0.1',
        query: '',
        categories: LOOKUP_CATEGORIES.map(([name, about]) => ({ name, count: counts[name], about })),
      }, null, 2));
      return 0;
    }
    const width = Math.max(...LOOKUP_CATEGORIES.map(([name]) => name.length));
    console.log([
      'CAVEAT Language reference lookup (offline, from docs/REFERENCE.md).',
      '',
      'Categories (caveat-lang lookup CATEGORY):',
      ...LOOKUP_CATEGORIES.map(([name, about]) => `  ${name.padEnd(width)}  (${String(counts[name]).padStart(2)}) ${about}`),
      '',
      'Examples:',
      '  caveat-lang lookup commit',
      '  caveat-lang lookup history_count',
      '  caveat-lang lookup decision_in_force',
      '  caveat-lang lookup C002',
      '  caveat-lang lookup functions',
    ].join('\n'));
    return 0;
  }

  const lower = query.toLowerCase();
  const category = LOOKUP_CATEGORY_ALIAS.get(lower);
  let matches;
  let resolvedAlias = null;
  if (category) {
    const inCategory = entries.filter(entry => entry.section === category);
    // If a singular alias also names an exact symbol/code (such as `expression`
    // naming `evaluation/expression`, or `check` naming the `check` command),
    // include those exact hits alongside the category entries.
    const exactOther = entries.filter(entry => entry.section !== category && entry.keys.includes(lower));
    matches = [...exactOther, ...inCategory];
  } else {
    const terms = lower.split(/\s+/).filter(Boolean);
    const expanded = terms.length === 1 && LOOKUP_SYMBOL_ALIAS.has(terms[0])
      ? LOOKUP_SYMBOL_ALIAS.get(terms[0])
      : null;
    if (expanded) resolvedAlias = expanded;
    const targetTerms = expanded ? [expanded] : terms;
    const single = targetTerms.length === 1 ? targetTerms[0] : null;
    const exact = single
      ? entries.filter(entry => entry.keys.includes(single))
      : [];
    const bodyExact = single
      ? entries.filter(entry => !exact.includes(entry) && (entry.bodyKeys ?? []).includes(single))
      : [];
    const prefix = single
      ? entries.filter(entry => !exact.includes(entry) && !bodyExact.includes(entry) && entry.keys.some(key => key.startsWith(single) && key !== single))
      : [];
    const inForm = entries.filter(entry => {
      const form = entry.form.toLowerCase();
      return targetTerms.every(term => hasWord(form, term));
    });
    const inAnyWord = entries.filter(entry => {
      const text = `${entry.form} ${entry.summary}`.toLowerCase();
      return targetTerms.every(term => hasWord(text, term));
    });
    const inAny = entries.filter(entry => {
      const text = `${entry.form} ${entry.summary}`.toLowerCase();
      return targetTerms.every(term => text.includes(term));
    });
    if (exact.length) {
      matches = [...exact, ...prefix];
    } else if (bodyExact.length) {
      matches = [...bodyExact, ...prefix];
    } else if (prefix.length || inForm.length) {
      matches = [...new Set([...prefix, ...inForm])];
    } else if (inAnyWord.length) {
      matches = inAnyWord;
    } else {
      matches = inAny;
    }
  }

  if (!matches.length) {
    const isWarningCode = /^c\d{3}$/.test(lower);
    const allKeys = [...new Set([
      ...LOOKUP_CATEGORIES.map(([name]) => name),
      ...LOOKUP_CATEGORY_ALIAS.keys(),
      ...entries.flatMap(entry => entry.keys),
    ])];
    const hint = isWarningCode ? '' : nearest(lower, allKeys);
    if (options.json) {
      const suggestion = hint ? [hint.replace(/^; did you mean /, '').replace(/\?$/, '')] : [];
      console.log(JSON.stringify({ schema: 'caveat-lookup/0.1', query, matches: [], suggestions: suggestion }, null, 2));
    } else if (isWarningCode) {
      console.error(`no check warning ${query.toUpperCase()} exists\nRun caveat-lang lookup warnings to list every check warning code.`);
    } else {
      console.error(`no reference entry matches ${JSON.stringify(query)}${hint}\nRun caveat-lang lookup for categories, or caveat-lang guide language for the full reference.`);
    }
    return 2;
  }

  if (options.json) {
    console.log(JSON.stringify({
      schema: 'caveat-lookup/0.1',
      query,
      ...(resolvedAlias ? { alias_for: resolvedAlias } : {}),
      matches: matches.map(({ section, form, summary }) => ({ section, form, summary })),
    }, null, 2));
    return 0;
  }
  const lines = [];
  if (resolvedAlias) lines.push(`(${query} -> ${resolvedAlias})`);
  for (const entry of matches) {
    if (entry.section === 'mistakes') lines.push(`[mistakes] ${entry.summary}`);
    else lines.push(`[${entry.section}] ${entry.form}\n  ${entry.summary}`);
  }
  console.log(lines.join('\n\n'));
  return 0;
}

// Single-load edit-check-test loop: runs check (--unused --names) on each
// program and executes scenario files (explicit or sibling NAME.scenarios.json)
// inside one WebAssembly runtime instance.
async function verifyInputs(options, suppliedRuntime, emit = value => console.log(JSON.stringify(value, null, 2))) {
  const failVerify = message => {
    if (options.json) {
      emit({
        schema: 'caveat-verify/0.1',
        ok: false,
        strict: options.strict,
        error: message,
        programs: [],
        uncovered: [],
        scenarios: { files: [], passed: 0, failed: 0 },
      });
    } else {
      console.error(message);
    }
    return 2;
  };

  const programPaths = [];
  const programSeen = new Set();
  const scenarioPaths = [];
  const scenarioSeen = new Set();
  const canonicalPath = file => {
    const resolved = path.resolve(file);
    try { return realpathSync.native(resolved); } catch {
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
  };
  const displayPath = (resolved, fallback) => {
    const rel = path.relative(process.cwd(), resolved);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : fallback;
  };
  const addProgram = (file, normalize = false, fallback = file) => {
    const resolved = canonicalPath(file);
    if (programSeen.has(resolved)) return;
    programSeen.add(resolved);
    programPaths.push({ file: normalize ? displayPath(resolved, fallback) : file, resolved });
  };
  const addScenario = file => {
    const resolved = canonicalPath(file);
    if (scenarioSeen.has(resolved)) return;
    scenarioSeen.add(resolved);
    scenarioPaths.push({ file, resolved });
  };

  for (const file of options.files) {
    if (file.endsWith('.scenarios.json') || file.endsWith('.json')) {
      addScenario(file);
    } else if (file.endsWith('.cav')) {
      addProgram(file);
      const sibling = `${file.slice(0, -4)}.scenarios.json`;
      if (existsSync(sibling)) addScenario(sibling);
    } else {
      return failVerify(`verify expects .cav programs or .scenarios.json files, not ${file}`);
    }
  }

  const parsedScenarios = [];
  const invalidMessages = [];
  for (const entry of scenarioPaths) {
    try {
      const doc = parseScenarioFile(await readFile(entry.file, 'utf8'));
      parsedScenarios.push({ ...entry, doc });
      const referenced = new Set([doc.source, ...doc.scenarios.map(scenario => scenario.source).filter(Boolean)]);
      for (const rel of referenced) {
        const resolved = path.resolve(path.dirname(entry.file), rel);
        const fallback = path.isAbsolute(entry.file) ? resolved : path.join(path.dirname(entry.file), rel);
        addProgram(resolved, true, fallback);
      }
    } catch (error) {
      invalidMessages.push(`INVALID ${entry.file}: ${error.message}`);
    }
  }
  if (invalidMessages.length) {
    if (options.json) return failVerify(invalidMessages.join('; '));
    for (const message of invalidMessages) console.error(message);
    return 2;
  }

  const directory = options.runtime ?? defaultRuntimeDirectory();
  let runtime = suppliedRuntime ?? await loadRuntime(options);
  if (!runtime) return 2;

  const checkOptions = {
    unused: true,
    names: true,
    ...(options.withdrawals ? { withdrawals: true } : {}),
    ...(options.caveat2 ? { caveat2: true } : {}),
  };
  const programReports = [];
  const checksByResolved = new Map();
  let loadFailed = false;
  let totalWarnings = 0;

  for (const entry of programPaths) {
    let source;
    try { source = await readFile(entry.file, 'utf8'); } catch (error) {
      loadFailed = true;
      programReports.push({ program: entry.file, loads: false, error: `cannot read ${entry.file}: ${error.message}` });
      if (!options.json) console.error(`cannot read ${entry.file}: ${error.message}`);
      continue;
    }
    if (source.startsWith('#caveat-bundle')) {
      try {
        const session = runtime.open(source);
        session.close();
        programReports.push({ program: entry.file, loads: true, bundle: true, diagnostics: [], suppressed: [] });
        if (!options.json) console.log(`${path.basename(entry.file)}: bundle loads (check skipped).`);
      } catch (error) {
        loadFailed = true;
        programReports.push({ program: entry.file, loads: false, bundle: true, error: error.message });
        if (!options.json) console.error(`${entry.file} does not load: ${error.message}`);
      }
      continue;
    }
    try {
      const checked = runtime.check(source, checkOptions);
      const { diagnostics, suppressed } = checked;
      checksByResolved.set(entry.resolved, { diagnostics, suppressed });
      totalWarnings += diagnostics.length;
      programReports.push({ program: entry.file, loads: true, bundle: false, diagnostics, suppressed });
      if (!options.json) console.log(formatCheck(checked, path.basename(entry.file)));
      if (diagnostics.some(diagnostic => diagnostic.severity === 'error')) loadFailed = true;
    } catch (error) {
      loadFailed = true;
      programReports.push({ program: entry.file, loads: false, bundle: false, error: error.message });
      if (!options.json) console.error(`${entry.file} does not load: ${error.message}`);
    }
  }

  if (loadFailed) {
    if (options.json) {
      emit({
        schema: 'caveat-verify/0.1',
        ok: false,
        strict: options.strict,
        runtime: runtime.identity,
        programs: programReports,
        uncovered: [],
        scenarios: { files: [], passed: 0, failed: 0 },
      });
    }
    return 2;
  }

  const scenariosByProgram = new Map();
  for (const { file, doc } of parsedScenarios) {
    for (const scenario of doc.scenarios) {
      const target = canonicalPath(path.resolve(path.dirname(file), scenario.source ?? doc.source));
      scenariosByProgram.set(target, (scenariosByProgram.get(target) ?? 0) + 1);
    }
  }
  for (let i = 0; i < programReports.length; i++) {
    programReports[i].scenarios = scenariosByProgram.get(programPaths[i].resolved) ?? 0;
  }
  const uncovered = programReports.filter(p => p.scenarios === 0).map(p => p.program);

  const scenarioReports = [];
  for (const { file, doc } of parsedScenarios) {
    const hashes = {};
    const checks = {};
    const referenced = new Set([doc.source, ...doc.scenarios.map(scenario => scenario.source).filter(Boolean)]);
    for (const rel of referenced) {
      const resolved = canonicalPath(path.resolve(path.dirname(file), rel));
      if (checksByResolved.has(resolved)) checks[rel] = checksByResolved.get(resolved);
    }
    const readSource = async relative => {
      const text = await readFile(path.resolve(path.dirname(file), relative), 'utf8');
      hashes[relative] = createHash('sha256').update(text).digest('hex');
      return text;
    };
    const result = await runScenarioFile(doc, {
      runtime, file, readSource,
      reload: async () => { runtime = asked(await loadRuntimeFromDirectory(directory), options); return runtime; },
    });
    result.sources = hashes;
    result.check = checks;
    scenarioReports.push(result);
    if (!options.json) console.log(formatFileReport(result));
  }

  const summary = report(scenarioReports, runtime.identity);
  const strictFailed = options.strict && totalWarnings > 0;
  const coverageFailed = uncovered.length > 0 && (parsedScenarios.length > 0 || options.strict);
  const ok = summary.failed === 0 && !strictFailed && !coverageFailed;
  if (options.json) {
    emit({
      schema: 'caveat-verify/0.1',
      ok,
      strict: options.strict,
      runtime: runtime.identity,
      programs: programReports,
      uncovered,
      scenarios: { files: summary.files, passed: summary.passed, failed: summary.failed },
    });
  } else {
    if (parsedScenarios.length === 0) {
      console.log(`verified ${programReports.length} program${programReports.length === 1 ? '' : 's'} (no sibling scenarios file found).`);
    }
    if (strictFailed) {
      console.error(`strict check failed: ${totalWarnings} warning${totalWarnings === 1 ? '' : 's'}.`);
    }
    if (coverageFailed) {
      const tested = programReports.filter(p => p.scenarios > 0).map(p => p.program);
      const testedNote = tested.length ? ` (scenarios ran only against ${tested.join(', ')})` : '';
      console.error(`missing scenario coverage: ${uncovered.join(', ')} had 0 scenarios run against it${testedNote}.`);
    }
  }
  return ok ? 0 : 1;
}

// Use the same checks and reports for the completion gate without starting
// a second CLI or serializing the entire verification report to stdout.
async function verifyForCompletion(program, runtime) {
  let report;
  const status = await verifyInputs({ files: [program], strict: true, json: true }, runtime, value => { report = value; });
  return { status, report };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'completion') {
    const { completion } = await import('./completion.mjs');
    return completion(argv.slice(1), verifyForCompletion);
  }
  if (argv[0] === 'ripple' && argv[1] === 'handoff' && argv.length === 3 && ['help', '--help', '-h'].includes(argv[2])) {
    console.log(handoffHelp);
    return 0;
  }
  if (argv[0] === 'ripple' && argv.length === 2 && ['help', '--help', '-h'].includes(argv[1])) {
    console.log(RIPPLE_HELP);
    return 0;
  }
  const options = parseArguments(argv);
  if (options.command === 'help') { console.log(USAGE); return 0; }
  if (options.command === 'version') {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(`CAVEAT Language ${manifest.version}`);
    return 0;
  }
  if (options.error) { console.error(`${options.error}\nRun caveat-lang help for every command and option.`); return 2; }
  const run = {
    test: testScenarios, explain: explainProgram, dependents: dependentsOf, review: reviewOf, find: findIn, 'undo-list': undoListOf,
    validate: validateProgram, check: checkProgram, verify: verifyInputs, types: typesOf, replay: replayProgram, serve: serveProgram, run: runProgram, 'verify-try': verifyTryProgram, init, guide, lookup: lookupReference, doctor: diagnose, demo: demonstrate, ripple,
    mcp: options => serveMcp({ runtimeDirectory: options.runtime ?? defaultRuntimeDirectory() }),
  }[options.command];
  return run(options);
}

process.exitCode = await main();
