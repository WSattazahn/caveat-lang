# Integration starter

`caveat-lang/starter` puts one program's session behind a host that an
application can call, persist and restart. It is for Node and browsers.
`caveat-lang/starter/node` adds a store in a directory, and the browser store
uses IndexedDB. The starter's exports are part of the
[1.x compatibility promise](https://github.com/WSattazahn/caveat-lang/blob/main/docs/COMPATIBILITY.md).

It does four things the session alone leaves to you:

- answers each send with separate facts, so a refused or unpersisted event never
  reads as success;
- checkpoints every accepted event: the save, the SHA-256 of the exact source
  text, and the runtime's identity;
- keeps every archive item the session drains until the store has written it
  (see [History integration](HISTORY.md));
- reads the current assessment of a decision from the current view.

The starter host never acts on its own: taking an external action is up to the
application, or to the task runner (`caveat-lang/run` and `caveat run`, from
1.7.0, [Runner 0.1](../../spec/caveat-runner-0.1.md)), which builds on the
log-backed starter host and starts only the caller-supplied tasks it is given,
for requests waiting when it starts them. The
[readiness example](../examples/readiness/README.md) runs a whole approval
lifecycle through a starter host.

## A host in Node

```js
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { openHost } from 'caveat-lang/starter';
import { fileStore } from 'caveat-lang/starter/node';

const runtime = await loadRuntimeFromDirectory();
const source = await readFile('assessment.cav', 'utf8');
const host = await openHost({ runtime, source, store: await fileStore('assessment-store') });

const sent = await host.send('observe', { confidence: 80 });
if (!sent.handled) console.error('not handled:', sent.error.kind, sent.error.message);
else if (!sent.accepted) console.log('refused:', sent.rejection.origin, sent.rejection.code, sent.rejection.message);
else if (!sent.durable) console.error('accepted but not stored:', sent.storeError);

if (host.permits('assessment')) {
  // The application decides what to do with an approval in force.
}
await host.close();
```

`openHost` opens the program fresh when the store is empty. Otherwise it
resumes from the store's checkpoint. A checkpoint that a release up to 1.4.1
wrote of a bundle whose modules use `hold` or `release` can need its reading
named ([Save 0.1](../../spec/caveat-save-0.1.md#module-binding-interpretation)):
pass `moduleBindings: 'scoped'` or `'legacy-hold-capture'`, and the host
writes the checkpoint again before it opens, naming it, so later opens need no
choice. If that write fails, `openHost` throws a `StarterError` of kind
`store` and the store keeps the checkpoint it had. An empty store holds no
checkpoint to read, so `openHost` refuses `moduleBindings` there, as
`caveat serve` refuses `--restore-module-bindings` without a state file.
From 1.10.0, `host.defaults` is the session's `defaults`: `1` for Caveat 1's,
as every 1.x release reads a program. A session resumed from a checkpoint
keeps the defaults it had. A new store's session has the runtime's own, or
the ones you ask for with
`openHost({ runtime: withDefaults(runtime, 1), source, store })`, where
`withDefaults` comes from `caveat-lang/session`
([Defaults 0.1](../../spec/caveat-defaults-0.1.md#asking-for-the-defaults)).
With [`caveat types`](REFERENCE.md), write
`openHost<Program>(...)`, and `send` takes only the program's events and
payloads.

In a browser, load the runtime with `loadRuntime` from `caveat-lang/session`
and pass `store: await indexedDbStore('assessment')`.

## Reading a send

A send answers each of these questions separately:

| Field | Meaning |
| --- | --- |
| `handled` | The request reached the session. False: the payload cannot be sent as JSON, or the session failed (`error.kind` is `payload` or `fatal`). Nothing changed. |
| `accepted` | The program accepted the event. False: `rejection` holds the origin, code and message ([dispatch outcomes](../../spec/caveat-dispatch-0.1.md)), and the session is unchanged. |
| `durable` | Without `log: true`: the store holds a checkpoint at the session's current sequence. With `log: true`: the event log holds every accepted event up to the session's current sequence (an event whose checkpoint write failed still comes back after a restart). Accepted but not durable means a restart would not see the event; `flush()` retries. |
| `archived` | No drained archive item is still waiting for the store (and with `log: true`, the checkpoint is also current). An item that waits is in the checkpoint, so it is not lost, and it is retried. |

`host.send(event, payload, { agent })` sends an event as a declared agent
([Agents 0.1](../../spec/caveat-agents-0.1.md)). `host.scope(sends, { agent })`
returns a handle restricted to the event names in `sends` (and optionally bound
to `agent`): sends run through the host's queue, event log, checkpoint and
archive, while any event outside `sends` is refused as `input/unknown_event`
without touching the session or store.

A decision is a separate question. `host.assessment(name)` reads the current
view. Its `status` is `none`, `in_force` or `reopened`, and it also gives the
current revision, the journal's last change to it, with grounds and caveats,
and `source_sha256`. `host.permits(name)` is true only while the decision is in
force. An approval made earlier never turns a later refused send into a
success. Read `accepted` for the operation and `permits` for the decision.

`host.waitingRequest(series)` returns the current revision (such as `refund@1`)
when it is committed, not reopened and not resolved, and `null` otherwise.
Unlike `permits`, which stays true after `resolve` records an outcome,
`waitingRequest` clears once the revision has an outcome.

`host.history(name)` lists every revision of the decision, oldest first: what
each was committed on (`committed.because`, `caveats`, `value`) and, once
reopened, what reopened it. Only the current revision is `in_force` or
`reopened`; earlier ones are `superseded`. A revision whose journal entries a
`journal window` retired is still listed, with `retired: true`. A host without
the starter gets the same list from `decisionHistory(view, name)` in
`caveat-lang/session`. `host.dependents(name)` returns the `dependents` report
from the current snapshot for one evidence item, reading stream or caveat
(passing `{ archive: await host.archive() }` when departed records should be
reconstructed).

## What the stores guarantee

Each accepted event is checkpointed before its archive items are appended. A
chunk is appended only after a checkpoint that holds it is written, so the
archive never runs ahead of the checkpoint.

- **A failed checkpoint write** returns `durable: false` and keeps every
  drained item in memory. The store still holds the previous checkpoint.
- **A failed append** returns `archived: false`. The items stay in the
  checkpoint and are appended on the next send, `flush()` or restart. An append
  that wrote and then reported failure can leave a chunk in the store twice.
  The host reads it once, and refuses two different chunks with one number.
- **A restart** resumes at the last checkpoint written. Any items it still
  holds are appended. An event accepted after that checkpoint is not in the
  session, and its send said `durable: false`, or the process stopped before
  the send returned.
- **A store whose archive is ahead of its checkpoint**, such as an older
  checkpoint copied over a newer one, is refused rather than mixed.
- **Other source text** is refused. The runtime restores a save only under the
  source it was made under, and the checkpoint names that source by SHA-256.

`fileStore(directory)` writes `checkpoint.json` through a temporary file. It
syncs that file, renames it over the old one and syncs the directory, except on
Windows, which cannot sync a directory. `archive.jsonl` gets one synced line per
chunk. Opening the store cuts off a torn last line. The kit's tests kill a
process at random points during sends, then check that the reopened store
matches a run that never stopped.

### Opt-in event log (`log: true`)

Pass `log: true` to `openHost` to keep an append-only event log (`events.jsonl`)
beside the checkpoint:

- Each accepted event appends one synced JSON line with only `event`, `payload`
  and optional `agent`, so `caveat explain` and `caveat review` read
  `events.jsonl` directly (and `caveat review --all` discovers it when placed
  beside a single `.cav` program). Line
  N is the event at sequence N from the store's first event.
- The checkpoint uses schema `caveat-starter-log-checkpoint/0.1` and records
  `log_sha256`, the SHA-256 of the LF-terminated lines `1..sequence`. Opening
  with `log: true` refuses a store without log/lock members, a checkpoint
  without `log_sha256` (such as one written without `log: true`), a log shorter
  than the checkpoint, or a digest mismatch. A host opened without `log: true`
  refuses a log-backed store by its checkpoint schema name.
- With `log: true`, an event is **durable** once its line is written to
  `events.jsonl`. Opening cuts off any torn trailing incomplete line and replays
  every complete line past the checkpoint, so an accepted event whose checkpoint
  write failed still comes back after a restart. If appending to the log fails,
  the host writes no checkpoint and re-reads the log before retrying so a line
  that landed before reporting failure is never written twice.
- A log-backed store has one writer. `fileStore` holds a lock (`store.lock`)
  backed by an ephemeral loopback (`127.0.0.1`) listener while the host is open
  and refuses a second writer in the same or another process. When the holding
  process exits or is killed, the OS closes its listener so the next opener
  reclaims the lock automatically. A host opened without `log: true` takes no
  lock.

`indexedDbStore(name)` puts the checkpoint and the chunks in IndexedDB
transactions, and asks for strict durability. How durable a completed
transaction is depends on the browser. `memoryStore()` keeps nothing past the
process (and supports `log: true` in memory for tests).

The starter does not claim more than this. A store is as durable as the disk
or browser under it. The SHA-256 values identify the source and archive chunks;
they authenticate nothing. A checkpoint after every event costs one save per
event, which grows with the session (see [History integration](HISTORY.md)).

## Resynchronizing a view

A client that keeps a copy of the view calls `host.resync(sequence)` with the
sequence it holds. The result is `{ resync: false }` while the copy is current,
and `{ resync: true, view }` when it is not. View 0.1 has no delta, so a resync
sends the whole view.

## Reading history

`await host.archive()` returns every archive item the store holds, in order,
then any items still waiting. Pass it to `explain` and `dependents` as
`{ archive }`, as [History integration](HISTORY.md) shows.
