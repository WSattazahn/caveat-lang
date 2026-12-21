# CAVEAT Serve 0.1

**Status:** stable from 1.0.0 under the [compatibility commitment](../docs/COMPATIBILITY.md); until then a prerelease may still change it.

`caveat serve PROGRAM` keeps one session of a program open and answers
requests, so that a hook, a test harness or a program in another language can
send events and ask why without writing JavaScript. It speaks JSON lines: one
request per line on standard input, one response per line on standard output.
The session follows [Dispatch outcomes 0.1](caveat-dispatch-0.1.md).

## Starting

The first line the server writes says whether the program loaded:

```json
{"schema":"caveat-serve/0.1","ready":true,"program":"umbrella.cav","runtime":{"reactiveWasmSha256":"…"}}
```

If it does not load, the line is
`{"schema":"caveat-serve/0.1","ready":false,"error":{"kind":"load","message":"…"}}`
and the server exits with status 2.

Started with `--state FILE`, the line also carries
`"state":{"path":"FILE","restored":true}`, where `restored` says whether the
session came from the file (see "State file"). A file that is not a save of the
program, or one that cannot be read or written, is reported the same way with
`"kind":"state"`, and the server exits with status 2 without serving. An
unmarked file of a bundle is read as the releases that could have written it
read the bundle ([Save 0.1](caveat-save-0.1.md#module-binding-interpretation)),
which a fresh session may not load: where the fresh load fails otherwise than
the file's restore did, the restore's error is reported, with `"kind":"state"`.
When the runtime fails while restoring the file, as when the save is too large
for its memory, the line has `"kind":"fatal"` and the runtime's error, and the
server exits with status 2 without serving.

Started with `--log FILE`, the ready line also carries
`"log":{"path":"FILE","events":N}`, where `N` is the number of accepted events
already present in `FILE` when the server starts (see "Event log"). A log file
that cannot be read, parsed, written, replayed, or reconciled with `--state` is
reported with `"kind":"log"` (or `"kind":"fatal"` when replay traps the
runtime), and the server exits with status 2 without serving.

## Requests

A request is a JSON object with an `op`, an optional `id` of any JSON value,
and the fields its operation takes. Any other field is an error. Blank lines
are skipped.

| `op` | Fields | Result fields |
| --- | --- | --- |
| `dispatch` | `event`, optional `payload` object, optional `agent` (the 1.4 draft [Agents 0.1](caveat-agents-0.1.md)), optional `snapshot: true`, optional `view: true` | `outcome` (`accepted` or `rejected`), `origin`, `code` and `message` when rejected, `sequence`, and `snapshot` and `view` when asked for |
| `snapshot` | | `snapshot` |
| `view` | | `view`: the [View 0.1](caveat-view-0.1.md) of the session, what a display needs without the snapshot's graph |
| `drainArchive` | | `archive`: departed record entries and provenance nodes; empties the session's pending archive |
| `undrained` | | `undrained`: the number of pending archive items (records plus provenance nodes) |
| `explain` | optional `archive`: array of archive item objects | `report`: the `caveat-explain/0.1` report of the session, listing the events sent since it opened or was restored |
| `dependents` | `of`: evidence, a reading stream or a caveat; optional `archive`: array of archive item objects | `report`: the `caveat-dependents/0.1` report of what rests on it |
| `undoList` (from 1.10.0) | | `report`: the `caveat-undo/0.1` report of the session ([Untrusted Sources 0.1](caveat-untrusted-sources-0.1.md), section 3): every held revision, current or past, whose grounds hold withdrawn evidence. Read-only. Before 1.10.0 the op is a request error. |
| `save` | optional `compact: true` | `save`: the text of the session's save; with `compact: true`, its compact save ([Replay Save 0.1](caveat-replay-save-0.1.md)) |
| `restore` | `save`: text from `save`; optional `moduleBindings`: `"scoped"` or `"legacy-hold-capture"` | `sequence`. The restored session replaces the current one. |
| `close` | | none. The server then exits with status 0. |

## Responses

The optional restore selection is for
[ambiguous historical module saves](caveat-save-0.1.md#module-binding-interpretation).
It applies only to that request and cannot override a conflicting saved
marker. Invalid options or a refused restore leave the current session
unchanged. The library's `createServer({ restore, restoreOptions })` accepts
the same `moduleBindings` choice inside `restoreOptions` for initial restore.

Every response echoes the request's `id`, or `null` when the request could not
be read.

```json
{"id":1,"ok":true,"outcome":"accepted","sequence":1}
{"id":2,"ok":true,"outcome":"rejected","origin":"input","code":"bound_exceeded","message":"chance must be finite and in 0..100","sequence":1}
{"id":3,"ok":false,"error":{"kind":"request","message":"dispatch has no field extra"}}
```

A refused event is a successful request: `ok` is true and the outcome says
what refused it. The session is unchanged, as for every rejection.

`ok` is false in two cases:

- `kind: "request"`: the line was not a valid request. Examples are text that
  is not JSON, an unknown `op`, a missing or extra field, a payload that is
  not an object or holds a number JSON cannot carry, a name `dependents` does
  not know, or a save `restore` cannot use. Nothing changes, and the server
  keeps serving.
- any other kind, usually `fatal`: the session failed and cannot be used. The
  server writes the response and exits with status 1. A host that wants to go
  on starts a new server and can `restore` its last save.

When standard input ends without `close`, the server closes the session and
exits with status 0.

## Host-owned archive (rc.16)

The host periodically calls `drainArchive` and stores the returned items
together beside its saves. Proof nodes may refer to items from earlier drains.
The server keeps no extra archive copy. Draining changes neither the snapshot
nor the save; `undrained` and all explanation requests are read-only. A restored
session starts with an empty pending archive, because saves contain compact
provenance roots, not the host's archived records or proof graph.

For exact departed membership, pass the accumulated archive to `explain` or
`dependents`. The array is used only for that request and is not retained by the
server. An omitted archive or an incomplete, conflicting or corrupt graph
produces explicitly conservative marker summaries. Complete reconstruction
requires the marker's hash-consistent graph and matching record entries; it
does not authenticate the historical evidence. See
[Departure 0.1](caveat-departure-0.1.md). A supplied archive that is not an array
of objects is a request error and changes nothing.

## State file

`caveat serve --state FILE PROGRAM` keeps the session in `FILE`, so a host
that stops and starts again loses nothing and writes no save logic of its own.

- On start, when `FILE` exists, the session is restored from it, as a `restore`
  request would; the ready line says `restored: true`. When it does not exist,
  the session opens fresh and the file is written at once, so it exists before
  the first event.
- After every accepted event and every `restore` request, the file is replaced
  with the session's save: the compact save ([Replay Save 0.1](caveat-replay-save-0.1.md))
  where the runtime has one, else the state save. A refused event, a request
  error and every read-only request leave it as it is. The new text is written
  beside the file and renamed over it, so a stop between the two leaves the
  earlier save in place.
- When the file cannot be written after an accepted event, the response to that
  request is `{"id":…,"ok":false,"error":{"kind":"state","message":"…"}}`
  instead of the acceptance, and the server exits with status 1. The session
  took the event but the file still holds the session before it, so the host
  sends the event again after restarting.

The file is the host's: nothing else reads or writes it, and the host may copy
it or pass it to `restore` elsewhere.

For an unmarked historical file that requires a choice, start with
`caveat serve --state FILE --restore-module-bindings scoped PROGRAM`,
or select `legacy-hold-capture` when that is its known history. Started
without the flag, the server reports such a file with `"kind":"state"` and a
message naming the flag, and exits with status 2 without serving. The flag
requires `serve`, `--state` and an existing state file. A successful
explicit restore atomically checkpoints the marked save before the ready
line, even without a new event. A refused restore leaves the file unchanged.
Later starts use the saved marker without the flag.

## Defaults

From 1.10.0, `caveat serve --defaults 1 PROGRAM` opens the session under
Caveat 1's defaults, as every 1.x release opens it, whatever the runtime's
own are ([Defaults 0.1](caveat-defaults-0.1.md#asking-for-the-defaults), Caveat
2.0's from 2.0.0-rc.1). `--defaults 2` asks for Caveat 2's. A runtime that
opens no session under the defaults asked for cannot serve: as for a
`--runtime` directory that holds no runtime, the command writes one line to
standard error and exits with status 2, with no ready line.

The option chooses for a session the server opens fresh. A session restored
from `--state FILE` keeps the defaults its save names, and a `restore`
request likewise. A server started without the option answers byte for byte
as before.

## Event log

`caveat serve --log FILE PROGRAM` keeps an append-only event log of accepted
events in `events.jsonl` format, so `caveat review`, `caveat review --all`,
`caveat explain`, `caveat dependents`, `caveat undo-list` and `caveat replay`
can read a `serve` session's full history directly. It combines with
`--state FILE` and `--http PORT`, and must name a different file than both
`PROGRAM` and `--state`.

- **Format.** Each accepted `dispatch` appends one LF-terminated, synced JSON
  line holding only `event`, `payload` (normalized as `payloadText` does) and
  optional `agent` — the exact format written by the starter host's
  `{ log: true }` store. Refused events, malformed requests, read-only
  operations, `close` and fatal outcomes write nothing to the log.
- **`restore` is disabled.** Because an in-place `restore` replaces the session
  with arbitrary history that would not match the append-only log, `--log`
  cannot be combined with `--allow-restore`, and a `restore` request is refused
  with `ok: false`, `error.kind: "request"`, leaving the session and log
  unchanged.
- **Starting and crash recovery.**
  - If `FILE` does not exist and there is no non-zero `--state` file, the server
    creates an empty `FILE` (verifying writability before the ready line) and
    reports `"log":{"path":"FILE","events":0}`.
  - If `FILE` exists, every complete non-blank line is validated first (blank
    lines are ignored, as in `caveat review`). A missing-LF trailing line is
    kept if it is a complete valid log entry, refused without modifying `FILE`
    if it is non-log text or non-log JSON, and truncated only if every
    preceding line parses, replays and reconciles with `--state` and the tail
    is a partial `{"event":"…` write from an interrupted append. A file that
    fails any check is refused with `"kind":"log"` and left byte-for-byte
    untouched.
  - Without an existing `--state` file, every line is replayed onto the fresh
    session before the ready line (every logged event must be accepted).
  - With an existing `--state` file at sequence `S`, `FILE` must exist and hold
    at least `S` events; replaying its first `S` events in a fresh session must
    produce the exact state save restored from `--state`. That session is
    opened under the restored session's [defaults](#defaults), so a state
    file and a log that an earlier release wrote still agree. Any complete lines
    past `S` (from a stop after logging an event and before updating `--state`)
    are replayed onto the session and `--state` is rewritten before the ready
    line.
- **Write ordering and failure.** On an accepted `dispatch`, the server appends
  and syncs `--log` first, then rewrites `--state` (if given). If writing the
  log fails, the response is
  `{"id":…,"ok":false,"error":{"kind":"log","message":"…"}}` (HTTP `500` over
  `--http`), `--state` is not rewritten, and the server exits with status 1. If
  logging succeeds and writing `--state` fails, the server answers with
  `"kind":"state"` and exits with status 1; restarting with both `--state` and
  `--log` replays the logged event and heals `--state`.

A server started without `--log` touches no log file and answers byte for byte
as before.

## Local HTTP

`caveat serve --http PORT PROGRAM` carries the same requests and responses over
local HTTP, one request per `POST /`, so a program in another language or a
shell script can call Caveat without driving standard input and output. `PORT`
is an integer from `0` to `65535`; `0` asks the operating system for an
ephemeral port. It combines with `--state FILE`, `--log FILE` and
`--restore-module-bindings`.

- **Loopback and secret token.** The listener binds `127.0.0.1` only. On start
  it generates a random secret bearer token and writes the single ready line on
  standard output with an added `"http"` object:

  ```json
  {"schema":"caveat-serve/0.1","ready":true,"program":"umbrella.cav","runtime":{"reactiveWasmSha256":"…"},"http":{"url":"http://127.0.0.1:54321","host":"127.0.0.1","port":54321,"token":"…","disabled":["restore","drainArchive","close"]}}
  ```

  If the listener cannot bind, the ready line is
  `{"schema":"caveat-serve/0.1","ready":false,"error":{"kind":"http","message":"…"}}`
  and the server exits with status 2 without serving. After writing the ready
  line, the server does not read standard input (closing standard input does
  not stop it) and writes no further lines to standard output.

- **Request checks.** Every HTTP request is checked before touching the
  session:
  - `Host` must name the loopback listener (`127.0.0.1:PORT`, `localhost:PORT`,
    case-insensitively, or `[::1]:PORT`; the port may be omitted only when
    `PORT` is `80`). A missing or other `Host` is refused with HTTP `403`.
  - Any request carrying an `Origin` header is refused with HTTP `403`. The
    server never sends CORS headers.
  - `Authorization` must be `Bearer <token>` matching the ready line's token
    (checked in constant time). A missing or wrong token is refused with HTTP
    `401` (`WWW-Authenticate: Bearer`). Whoever holds the token is the host and
    may name any `agent` on `dispatch` requests, as on standard input.
  - The method must be `POST` (other methods: HTTP `405` with `Allow: POST`)
    and the request target must be `/` (other paths: HTTP `404`).
  - `Content-Type` must have media type `application/json` (parameters such as
    `; charset=utf-8` are allowed; missing or other: HTTP `415`).
  - The body must be valid UTF-8 holding one JSON object (empty, non-JSON or
    non-object bodies are refused with HTTP `400` and `kind: "request"`).

- **Operations disabled by default.** `restore`, `drainArchive` and `close` are
  off over HTTP unless enabled at start with `--allow-restore`,
  `--allow-drain-archive` and `--allow-close` respectively. Those flags require
  `serve` and `--http`. The ready line's `http.disabled` array lists the
  operations that remain off. Sending a disabled operation is refused with HTTP
  `403` and `{"id":…,"ok":false,"error":{"kind":"request","message":"…"}}`,
  leaving the session unchanged and the server running.

- **Responses and status codes.** Requests are executed in order, one at a
  time. Every HTTP response carries `Content-Type: application/json;
  charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
  and a Serve 0.1 response object as its body:
  - `200`: `ok: true` (including a rejected event).
  - `400`: `ok: false` with `error.kind` `"request"` (malformed body or Serve
    0.1 request error).
  - `401`: missing or invalid bearer token.
  - `403`: disallowed `Host`, present `Origin`, or disabled operation.
  - `404`: request path other than `/`.
  - `405`: method other than `POST`.
  - `415`: `Content-Type` other than `application/json`.
  - `500`: fatal session error or `--log`/`--state` write failure (`ok: false`,
    `error.kind` `"fatal"`, `"log"`, `"state"`, or another non-`"request"` error).
  - `503`: request arrived after shutdown began (`ok: false`, `error.kind`
    `"closed"`).

- **Ending the listener.**
  - When `close` is enabled and received, the server writes the HTTP `200`
    response (`{"id":…,"ok":true}`), closes the listener and session, and exits
    with status `0`.
  - When a request ends fatally or a `--log`/`--state` write fails, the server writes
    the HTTP `500` error response, closes the listener and session, and exits
    with status `1`.
  - On `SIGINT` or `SIGTERM`, the server stops accepting new connections,
    finishes any request already running, closes the listener and session, and
    exits with status `0`.

A server started without `--http` binds no socket and answers on standard
input and output byte for byte as before.

## Limits

One server holds one session of one program. Requests are answered in order,
one at a time. The `explain` report's event list covers only this server's
requests since the session opened or was last restored. Windowed snapshots
retain live records and compact departed summaries; exact departed history
requires the archive kept by the host.

A `restore` takes a state save of any size, as the runtime does
([Save 0.1](caveat-save-0.1.md)); a restore that runs out of memory is fatal,
not a request error, and so is restoring the state file at start (see
"Starting"). A host that passes on saves from a party it does not trust bounds
their size first.

## Changes

- 2026-12-20 (for 1.10.0): `--defaults <1|2>` opens the session under the
  defaults it names ([Defaults 0.1](caveat-defaults-0.1.md#asking-for-the-defaults)),
  and the check of `--log` against `--state` replays the log under the
  restored session's defaults. Additive: every 1.x session has Caveat 1's
  defaults, so a server started without the option, or with `--defaults 1`,
  answers byte for byte as before. Tests: `kit/test/defaults.test.mjs`.
- 2026-12-07: `--log FILE` keeps an append-only, synced JSONL event log of
  accepted `dispatch` events (`{ event, payload, [agent] }`) directly readable
  by `caveat review` and `caveat explain`, replays and reconciles with `--state`
  on restart, and disables `restore` while active. Additive: a server started
  without `--log` answers byte for byte as before. Tests: `kit/test/serve.test.mjs`.

- 2026-11-30: `--http PORT` carries Serve 0.1 over a loopback-only HTTP
  listener with a secret bearer token on the ready line, `Host`, `Origin` and
  JSON checks, and `restore`, `drainArchive` and `close` off unless
  `--allow-restore`, `--allow-drain-archive` or `--allow-close` turns them on.
  Additive: a server started without `--http` answers byte for byte as before.
  Tests: `kit/test/serve.test.mjs`.

- 2026-11-14 (D096): a state file that does not restore, of a bundle a fresh
  session does not load, is reported with `"kind":"state"` and the restore's
  error where the restore failed otherwise than the fresh load. An unmarked
  file of a bundle that only releases from 1.2.0 to 1.4.1 loaded is read as
  they read it, so the fresh load's refusal said nothing about the file; it
  was reported with `"kind":"load"` and the fresh load's error. Tests:
  `kit/test/serve.test.mjs`.

- 2026-11-08 (D070): `restore` takes a state save of any size, as the runtime
  now does; a save longer than 16 MiB was a request error. A `restore` request
  that runs out of memory is fatal, and the server exits with status 1. A
  state file whose restore at start fails the runtime, as when it runs out of
  memory, is reported on the first line with `"kind":"fatal"` and the
  runtime's error, and the server exits with status 2 as for any file it
  cannot start from. The first line said `"kind":"load"` and "this runtime
  instance trapped; load a fresh one" for such a file, and `"kind":"state"`
  for a state file longer than 16 MiB.

- 2026-10-18: `view` request, and `view: true` on `dispatch`, for a display
  that does not need the snapshot; `--state FILE` keeps the session in a file
  across runs. Both additive: a server started without `--state` answers as
  before, byte for byte. Tests: `kit/test/serve.test.mjs`.
