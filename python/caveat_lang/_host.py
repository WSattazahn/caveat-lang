"""Persisting host for Python (mirror of kit/lib/starter.mjs).

Keeps handled, accepted, durable and the current assessment apart. Persists
through a ``Store`` (``file_store``, ``memory_store``, a directory path, or a
custom store) using the exact file formats and single-writer lock of Node's
``caveat-lang/starter`` and ``caveat-lang/starter/node``.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from collections.abc import Iterable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Tuple

from ._explain import dependents as compute_dependents
from ._json import format_payload
from ._store import Store, StoreInput, resolve_store

if TYPE_CHECKING:
    from . import Defaults, JsonObject, ModuleBindings, Payload, Session, SessionState, StarterError

CHECKPOINT_SCHEMA = "caveat-starter-checkpoint/0.1"
LOG_CHECKPOINT_SCHEMA = "caveat-starter-log-checkpoint/0.1"
_HEX_SHA256 = re.compile(r"^[a-f0-9]{64}$")


def source_digest(source: str) -> str:
    """SHA-256 hex digest of the exact UTF-8 source text, as checkpoints record it."""
    if not isinstance(source, str):
        raise TypeError("source must be text (str)")
    return hashlib.sha256(source.encode("utf-8")).hexdigest()


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _chunk_digest(entries: List[JsonObject]) -> str:
    from . import PayloadError

    return _sha256_text(format_payload(entries, PayloadError))


def _log_digest(lines: Sequence[str], count: int) -> str:
    if count == 0:
        return _sha256_text("")
    return _sha256_text("\n".join(lines[:count]) + "\n")


def _format_log_line(event: str, payload: Optional[Payload], agent: Optional[str]) -> str:
    from . import PayloadError

    raw = {} if payload is None else payload
    if not isinstance(raw, Mapping):
        raise PayloadError("payload must be a mapping")
    normalized = json.loads(format_payload(raw, PayloadError))
    if not isinstance(normalized, dict):
        raise PayloadError("payload must be a JSON object")
    record: Dict[str, Any] = {"event": event, "payload": normalized}
    if agent is not None:
        record["agent"] = agent
    return format_payload(record, PayloadError)


def _is_nonneg_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _valid_chunk(chunk: Any) -> bool:
    if not isinstance(chunk, dict):
        return False
    entries = chunk.get("entries")
    sha = chunk.get("sha256")
    return (
        _is_nonneg_int(chunk.get("number"))
        and _is_nonneg_int(chunk.get("sequence"))
        and isinstance(entries, list)
        and isinstance(sha, str)
        and sha == _chunk_digest(entries)
    )


def _event_list(events: Iterable[str]) -> Tuple[str, ...]:
    if isinstance(events, (str, bytes)) or not isinstance(events, Iterable):
        raise TypeError("events must be an iterable of event names")
    seen: set[str] = set()
    ordered: List[str] = []
    for name in events:
        if not isinstance(name, str) or not name:
            raise TypeError("each event must be a non-empty string")
        if name in seen:
            raise TypeError(f"duplicate event {name}")
        seen.add(name)
        ordered.append(name)
    return tuple(ordered)


def _check_agent(agent: Optional[str]) -> Optional[str]:
    if agent is not None and (not isinstance(agent, str) or not agent):
        raise TypeError("agent must be a non-empty string")
    return agent


def _names_module_bindings(save: str) -> bool:
    try:
        parsed = json.loads(save)
    except ValueError:
        return False
    return isinstance(parsed, dict) and "module_bindings" in parsed


def _make_starter_error(kind: str, message: str) -> StarterError:
    from . import StarterError

    return StarterError(kind, message)


def _parse_log_line(line: str, number: int) -> Tuple[str, JsonObject, Optional[str]]:
    try:
        record = json.loads(line)
    except ValueError as error:
        raise _make_starter_error("store", f"the event log line {number} is not JSON: {error}") from None
    if not isinstance(record, dict):
        raise _make_starter_error("store", f"the event log line {number} must be a JSON object")
    for key in record:
        if key not in ("event", "payload", "agent"):
            raise _make_starter_error("store", f"the event log line {number} has unknown field {key}")
    event_name = record.get("event")
    if not isinstance(event_name, str) or not event_name:
        raise _make_starter_error("store", f"the event log line {number} must name an event")
    payload = record.get("payload", {})
    if "payload" in record and not isinstance(payload, dict):
        raise _make_starter_error("store", f"the event log line {number} payload must be an object")
    agent = record.get("agent")
    if "agent" in record and (not isinstance(agent, str) or not agent):
        raise _make_starter_error("store", f"the event log line {number} agent must be a non-empty string")
    return event_name, payload, agent


def _parse_checkpoint(text: str, *, log: bool = False) -> JsonObject:
    try:
        checkpoint = json.loads(text)
    except ValueError:
        raise _make_starter_error("store", "the stored checkpoint is not JSON") from None
    expected_schema = LOG_CHECKPOINT_SCHEMA if log else CHECKPOINT_SCHEMA
    if not isinstance(checkpoint, dict) or checkpoint.get("schema") != expected_schema:
        raise _make_starter_error("store", f"the stored checkpoint is not {expected_schema}")
    pending = checkpoint.get("pending")
    if (
        not isinstance(checkpoint.get("save"), str)
        or not isinstance(checkpoint.get("source_sha256"), str)
        or not _is_nonneg_int(checkpoint.get("sequence"))
        or not _is_nonneg_int(checkpoint.get("next_chunk"))
        or not isinstance(pending, list)
        or not all(_valid_chunk(chunk) for chunk in pending)
    ):
        raise _make_starter_error("store", "the stored checkpoint is malformed")
    if log:
        digest = checkpoint.get("log_sha256")
        if not isinstance(digest, str) or not _HEX_SHA256.match(digest):
            raise _make_starter_error("store", "the stored checkpoint names no valid log_sha256 digest")
    return checkpoint


def _settle_chunks(chunks: Sequence[JsonObject]) -> List[JsonObject]:
    by_number: Dict[int, JsonObject] = {}
    for chunk in chunks:
        if not _valid_chunk(chunk):
            raise _make_starter_error("store", "the stored archive holds a malformed chunk")
        number = int(chunk["number"])
        earlier = by_number.get(number)
        if earlier is not None and earlier["sha256"] != chunk["sha256"]:
            raise _make_starter_error("store", f"the stored archive holds two different chunks numbered {number}")
        by_number[number] = chunk
    return [by_number[number] for number in sorted(by_number)]


class ScopedHost:
    """A handle on a ``Host`` restricted to one list of events and optional agent."""

    def __init__(self, host: Host, events: Iterable[str], *, agent: Optional[str] = None) -> None:
        _check_agent(agent)
        self._host = host
        self._events = _event_list(events)
        self._allowed = frozenset(self._events)
        self._agent = agent

    @property
    def events(self) -> Tuple[str, ...]:
        return self._events

    @property
    def agent(self) -> Optional[str]:
        return self._agent

    @property
    def state(self) -> SessionState:
        return self._host.state

    @property
    def source_sha256(self) -> str:
        return self._host.source_sha256

    @property
    def sequence(self) -> int:
        return self._host.sequence

    @property
    def durable(self) -> bool:
        return self._host.durable

    def send(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        agent: Optional[str] = None,
    ) -> JsonObject:
        from . import CaveatError, PayloadError

        _check_agent(agent)
        if agent is not None and agent != self._agent:
            if self._agent is None:
                raise TypeError("this scope sends as no agent")
            raise TypeError(f"this scope sends as {self._agent}")
        with self._host._lock:
            self._host._usable()
            if not isinstance(event, str) or not event:
                raise TypeError("event must be a non-empty string")
            try:
                raw = {} if payload is None else payload
                if not isinstance(raw, Mapping):
                    raise PayloadError("payload must be a mapping")
                format_payload(raw, PayloadError)
            except CaveatError as error:
                return {
                    "handled": False,
                    "accepted": False,
                    "durable": self._host.durable,
                    "error": {"kind": error.kind, "message": str(error)},
                }
            if event not in self._allowed:
                return {
                    "handled": True,
                    "accepted": False,
                    "durable": self._host.durable,
                    "rejection": {
                        "origin": "input",
                        "code": "unknown_event",
                        "message": f"{event} is not one of this scope's events: {', '.join(self._events)}",
                    },
                    "sequence": self._host.sequence,
                }
            return self._host._send_locked(event, payload, self._agent)

    def view(self) -> JsonObject:
        return self._host.view()

    def snapshot(self) -> JsonObject:
        return self._host.snapshot()

    def resync(self, client_sequence: int) -> JsonObject:
        return self._host.resync(client_sequence)

    def assessment(self, decision: str) -> JsonObject:
        return self._host.assessment(decision)

    def permits(self, decision: str) -> bool:
        return self._host.permits(decision)

    def waiting_request(self, series: str) -> Optional[str]:
        return self._host.waiting_request(series)

    def history(self, decision: str) -> List[JsonObject]:
        return self._host.history(decision)

    def dependents(self, name: str, *, archive: Optional[Sequence[JsonObject]] = None) -> JsonObject:
        return self._host.dependents(name, archive=archive)

    def archive(self) -> List[JsonObject]:
        return self._host.archive()


class Host:
    """One program's session behind a persisting host (created by ``open_host``)."""

    def __init__(
        self,
        *,
        store: Store,
        session: Session,
        digest: str,
        next_chunk: int,
        pending: List[JsonObject],
        durable_sequence: Optional[int],
        log: bool = False,
        log_lines: Optional[List[str]] = None,
        logged_sequence: int = 0,
        read_log: Optional[Callable[[], List[str]]] = None,
        append_log: Optional[Callable[[str], None]] = None,
        unlock: Optional[Callable[[], None]] = None,
    ) -> None:
        self._store = store
        self._session = session
        self._digest = digest
        self._next_chunk = next_chunk
        self._pending = list(pending)
        self._durable_sequence = durable_sequence
        self._sequence: int = int(session.view()["sequence"])
        self._log = log
        self._log_lines: List[str] = list(log_lines or [])
        self._logged_sequence = logged_sequence
        self._read_log = read_log
        self._append_log = append_log
        self._unlogged: List[Tuple[int, str]] = []
        self._need_log_check = False
        self._unlock = unlock
        self._state: SessionState = "open"
        self._lock = threading.RLock()

    def __enter__(self) -> Host:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    @property
    def state(self) -> SessionState:
        return self._session.state if self._state == "open" else self._state

    @property
    def source_sha256(self) -> str:
        return self._digest

    @property
    def sequence(self) -> int:
        return self._sequence

    @property
    def durable(self) -> bool:
        if self._log:
            return self._logged_sequence == self._sequence
        return self._durable_sequence == self._sequence

    @property
    def pending_chunks(self) -> int:
        return len(self._pending)

    @property
    def defaults(self) -> Defaults:
        """The session's ``defaults``: what to ask ``open`` for, to read the program as the host's session does.

        A new store's session has the defaults ``open_host`` was asked for, or
        this release's own, and a session opened from a checkpoint keeps
        those its save names (spec/caveat-defaults-0.1.md).
        """
        with self._lock:
            self._usable()
            return self._session.defaults

    def _usable(self) -> None:
        if self._state == "closed":
            raise _make_starter_error("closed", "the host is closed")
        if self._session.state != "open":
            raise _make_starter_error("fatal", "the session is unusable; open the host again from its store")

    def _send_locked(self, event: str, payload: Optional[Payload], agent: Optional[str]) -> JsonObject:
        from . import CaveatError, Rejected

        self._usable()
        try:
            outcome = self._session.dispatch_view(event, payload, agent=agent)
        except CaveatError as error:
            return {
                "handled": False,
                "accepted": False,
                "durable": self.durable,
                "error": {"kind": error.kind, "message": str(error)},
            }
        if isinstance(outcome, Rejected):
            return {
                "handled": True,
                "accepted": False,
                "durable": self.durable,
                "rejection": {
                    "origin": outcome.origin,
                    "code": outcome.code,
                    "message": outcome.message,
                },
                "sequence": self.sequence,
            }
        self._sequence = int(outcome.view["sequence"])
        if self._log:
            self._unlogged.append((self._sequence, _format_log_line(event, payload, agent)))
        persisted = self._checkpoint()
        return {
            "handled": True,
            "accepted": True,
            **persisted,
            "view": outcome.view,
            "sequence": self._sequence,
        }

    def send(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        agent: Optional[str] = None,
    ) -> JsonObject:
        """Send one event, persist it through the store, and report handled/accepted/durable."""
        _check_agent(agent)
        with self._lock:
            return self._send_locked(event, payload, agent)

    def scope(self, events: Iterable[str], *, agent: Optional[str] = None) -> ScopedHost:
        """A handle on this host restricted to ``events``, optionally sending as ``agent``."""
        return ScopedHost(self, events, agent=agent)

    def flush(self) -> JsonObject:
        """Retry an event log append, checkpoint write or archive append that failed."""
        with self._lock:
            self._usable()
            return self._checkpoint()

    def _checkpoint(self) -> JsonObject:
        from . import PayloadError, __version__

        entries = self._session.drain_archive()
        if entries:
            self._pending.append(
                {
                    "number": self._next_chunk,
                    "sequence": self._sequence,
                    "sha256": _chunk_digest(entries),
                    "entries": entries,
                }
            )
            self._next_chunk += 1

        sequence = self._sequence
        if self._log and self._unlogged:
            try:
                assert self._read_log is not None and self._append_log is not None
                if self._need_log_check:
                    existing = self._read_log()
                    if not isinstance(existing, list):
                        raise RuntimeError("store.read_log() did not return a list of lines")
                    if len(existing) < self._logged_sequence:
                        raise RuntimeError(
                            f"event log has {len(existing)} line(s), fewer than logged sequence {self._logged_sequence}"
                        )
                    while self._unlogged and len(existing) >= self._unlogged[0][0]:
                        next_seq, next_line = self._unlogged[0]
                        if existing[next_seq - 1] != next_line:
                            raise RuntimeError(f"event log line {next_seq} differs from the pending event")
                        self._log_lines.append(next_line)
                        self._logged_sequence = next_seq
                        self._unlogged.pop(0)
                while self._unlogged:
                    next_seq, next_line = self._unlogged[0]
                    self._append_log(next_line)
                    self._log_lines.append(next_line)
                    self._logged_sequence = next_seq
                    self._unlogged.pop(0)
                self._need_log_check = False
            except Exception as error:
                self._need_log_check = True
                return {"durable": False, "archived": False, "store_error": str(error)}

        if self._durable_sequence != sequence:
            save_text = self._session.save(compact=True)
            if self._log:
                checkpoint: JsonObject = {
                    "schema": LOG_CHECKPOINT_SCHEMA,
                    "source_sha256": self._digest,
                    "runtime": {"python": __version__},
                    "sequence": sequence,
                    "log_sha256": _log_digest(self._log_lines, sequence),
                    "save": save_text,
                    "next_chunk": self._next_chunk,
                    "pending": self._pending,
                }
            else:
                checkpoint = {
                    "schema": CHECKPOINT_SCHEMA,
                    "source_sha256": self._digest,
                    "runtime": {"python": __version__},
                    "sequence": sequence,
                    "save": save_text,
                    "next_chunk": self._next_chunk,
                    "pending": self._pending,
                }
            try:
                self._store.write_checkpoint(format_payload(checkpoint, PayloadError))
            except Exception as error:
                return {"durable": self._log, "archived": False, "store_error": str(error)}
            self._durable_sequence = sequence

        if not self._pending:
            return {"durable": True, "archived": True}
        appending = list(self._pending)
        try:
            self._store.append_chunks(appending)
        except Exception as error:
            return {"durable": True, "archived": False, "store_error": str(error)}
        appended_ids = {id(chunk) for chunk in appending}
        self._pending = [chunk for chunk in self._pending if id(chunk) not in appended_ids]
        return {"durable": True, "archived": True}

    def view(self) -> JsonObject:
        with self._lock:
            self._usable()
            return self._session.view()

    def snapshot(self) -> JsonObject:
        with self._lock:
            self._usable()
            return self._session.snapshot()

    def resync(self, client_sequence: int) -> JsonObject:
        view = self.view()
        if client_sequence == view["sequence"]:
            return {"resync": False, "sequence": view["sequence"]}
        return {"resync": True, "sequence": view["sequence"], "view": view}

    def assessment(self, decision: str) -> JsonObject:
        """Current assessment of one decision from the current view."""
        view = self.view()
        series = (view.get("decision_series") or {}).get(decision)
        if not series:
            raise _make_starter_error("unknown", f"{decision} is not a decision of the program")
        current = series.get("current")
        if current is None:
            return {"decision": decision, "status": "none", "sequence": view["sequence"], "revision": None}
        commitment = next((item for item in view["commitments"] if item.get("action") == current), None)
        status = "in_force" if commitment is not None and commitment.get("open") is False else "reopened"
        result: JsonObject = {
            "decision": decision,
            "status": status,
            "sequence": view["sequence"],
            "revision": current,
            "source_sha256": self._digest,
        }
        entry = None
        for item in reversed(view["decision_journal"]):
            if item.get("commitment") == current:
                entry = item
                break
        if entry is not None:
            change: JsonObject = {
                "change": entry["change"],
                "sequence": entry["sequence"],
                "event": entry["event"],
                "because": list(entry["because"]),
                "caveats": list(entry["caveats"]),
            }
            for field in ("value", "permitted_by", "outcome"):
                if field in entry:
                    change[field] = entry[field]
            materialized = entry.get("materialized")
            if materialized:
                change["materialized"] = list(materialized)
            result["change"] = change
        return result

    def permits(self, decision: str) -> bool:
        """True only while ``decision`` is in force in the current view."""
        return bool(self.assessment(decision)["status"] == "in_force")

    def waiting_request(self, series: str) -> Optional[str]:
        """Current revision of ``series`` when committed, not reopened and not resolved; else None."""
        view = self.view()
        record = (view.get("decision_series") or {}).get(series)
        if not record:
            raise _make_starter_error("unknown", f"{series} is not a decision of the program")
        current = record.get("current")
        if current is None:
            return None
        commitment = next((item for item in view["commitments"] if item.get("action") == current), None)
        if commitment is None or commitment.get("open") is not False:
            return None
        revision = next((item for item in record["revisions"] if item.get("id") == current), None)
        if revision is not None and "outcome" not in revision:
            return str(current)
        return None

    def history(self, decision: str) -> List[JsonObject]:
        """Every revision of ``decision`` in the current view, oldest first."""
        from . import decision_history

        view = self.view()
        if not (view.get("decision_series") or {}).get(decision):
            raise _make_starter_error("unknown", f"{decision} is not a decision of the program")
        return decision_history(view, decision)

    def dependents(self, name: str, *, archive: Optional[Sequence[JsonObject]] = None) -> JsonObject:
        """Everything in the current snapshot resting on ``name`` (evidence, stream or caveat)."""
        snapshot = self.snapshot()
        try:
            return compute_dependents(snapshot, name, archive=archive)
        except KeyError as error:
            message = error.args[0] if error.args else str(error)
            raise _make_starter_error("unknown", str(message)) from None

    def archive(self) -> List[JsonObject]:
        """Every archive item stored in chunk order, followed by any pending chunks."""
        with self._lock:
            stored = _settle_chunks(self._store.read_chunks())
            numbers = {int(chunk["number"]) for chunk in stored}
            chunks = [*stored, *[chunk for chunk in self._pending if int(chunk["number"]) not in numbers]]
            items: List[JsonObject] = []
            for chunk in chunks:
                items.extend(chunk["entries"])
            return items

    def close(self) -> None:
        with self._lock:
            if self._state == "closed":
                return
            self._state = "closed"
            self._session.close()
            unlock = self._unlock
            self._unlock = None
            try:
                if unlock is not None:
                    unlock()
            finally:
                close_store = getattr(self._store, "close", None)
                if callable(close_store):
                    close_store()


def open_host(
    source: str,
    store: StoreInput,
    *,
    module_bindings: Optional[ModuleBindings] = None,
    log: bool = False,
    defaults: Optional[Defaults] = None,
) -> Host:
    """Open ``source`` from ``store``'s checkpoint, or fresh when empty.

    ``store`` may be a ``FileStore``, ``MemoryStore``, any object implementing
    ``Store``, or a directory path (opened via ``file_store``). With
    ``log=True``, the host keeps ``events.jsonl`` beside a
    ``caveat-starter-log-checkpoint/0.1`` checkpoint, verifies ``log_sha256``
    on open, replays any lines past the checkpoint, and holds ``store.lock``
    until ``close()``.

    ``defaults`` names the defaults an empty store's session is opened under,
    as ``open`` takes it (``1`` or ``2``). A session opened from a checkpoint
    keeps the defaults its save names.
    """
    from . import _asked_defaults
    from . import open as open_session
    from . import restore as restore_session

    if not isinstance(source, str):
        raise TypeError("source must be text (str)")
    if module_bindings is not None and module_bindings not in ("scoped", "legacy-hold-capture"):
        raise ValueError('module_bindings must be "scoped" or "legacy-hold-capture"')
    if not isinstance(log, bool):
        raise TypeError("log must be a bool")
    asked = _asked_defaults(defaults)

    resolved = resolve_store(store)
    digest = source_digest(source)

    unlock: Optional[Callable[[], None]] = None
    read_log_fn: Optional[Callable[[], List[str]]] = None
    append_log_fn: Optional[Callable[[str], None]] = None
    if log:
        raw_read_log = getattr(resolved, "read_log", None)
        raw_append_log = getattr(resolved, "append_log", None)
        raw_acquire_lock = getattr(resolved, "acquire_lock", None)
        if not (callable(raw_read_log) and callable(raw_append_log) and callable(raw_acquire_lock)):
            raise _make_starter_error(
                "store", "this store does not support the event log (missing read_log, append_log or acquire_lock)"
            )
        read_log_fn = raw_read_log
        append_log_fn = raw_append_log
        unlock = raw_acquire_lock()

    session: Optional[Session] = None
    try:
        text = resolved.read_checkpoint()
        if text is None:
            if module_bindings is not None:
                raise _make_starter_error(
                    "store", "module_bindings names how to read a checkpoint, and the store holds none"
                )
            if log:
                assert read_log_fn is not None
                existing_log = read_log_fn()
                if not isinstance(existing_log, list):
                    raise _make_starter_error("store", "store.read_log() did not return a list of lines")
                if existing_log:
                    raise _make_starter_error("store", "the store holds an event log without a checkpoint")
            session = open_session(source, defaults=asked)
            host = Host(
                store=resolved,
                session=session,
                digest=digest,
                next_chunk=0,
                pending=[],
                durable_sequence=None,
                log=log,
                log_lines=[],
                logged_sequence=0,
                read_log=read_log_fn,
                append_log=append_log_fn,
                unlock=unlock,
            )
            first = host.flush()
            if "store_error" in first:
                raise _make_starter_error("store", f"the first checkpoint was not written: {first['store_error']}")
            unlock = None
            session = None
            return host

        checkpoint = _parse_checkpoint(text, log=log)
        if checkpoint["source_sha256"] != digest:
            raise _make_starter_error(
                "source",
                f"the checkpoint was made under source {checkpoint['source_sha256']}, not this source {digest}",
            )
        stored = _settle_chunks(resolved.read_chunks())
        next_chunk = int(checkpoint["next_chunk"])
        ahead = next((chunk for chunk in stored if int(chunk["number"]) >= next_chunk), None)
        if ahead is not None:
            raise _make_starter_error(
                "store",
                f"the archive holds chunk {ahead['number']}, which the checkpoint does not know; "
                "the store mixes two histories",
            )
        stored_by_number = {int(chunk["number"]): chunk for chunk in stored}
        for chunk in checkpoint["pending"]:
            same = stored_by_number.get(int(chunk["number"]))
            if same is not None and same["sha256"] != chunk["sha256"]:
                raise _make_starter_error("store", f"archive chunk {chunk['number']} differs from the checkpoint's")

        log_lines: List[str] = []
        parsed_tail: List[Tuple[str, JsonObject, Optional[str]]] = []
        checkpoint_seq = int(checkpoint["sequence"])
        if log:
            assert read_log_fn is not None
            raw_lines = read_log_fn()
            if not isinstance(raw_lines, list):
                raise _make_starter_error("store", "store.read_log() did not return a list of lines")
            parsed = [_parse_log_line(line, index + 1) for index, line in enumerate(raw_lines)]
            if len(raw_lines) < checkpoint_seq:
                raise _make_starter_error(
                    "store",
                    f"the event log has {len(raw_lines)} line(s), fewer than checkpoint sequence {checkpoint_seq}",
                )
            if _log_digest(raw_lines, checkpoint_seq) != checkpoint["log_sha256"]:
                raise _make_starter_error("store", "the event log digest does not match the checkpoint")
            log_lines = list(raw_lines)
            parsed_tail = parsed[checkpoint_seq:]

        session = restore_session(source, checkpoint["save"], module_bindings=module_bindings)
        naming = module_bindings is not None and not _names_module_bindings(checkpoint["save"])
        appended = set(stored_by_number)
        pending = [chunk for chunk in checkpoint["pending"] if int(chunk["number"]) not in appended]

        from . import Rejected

        for offset, (event_name, payload, agent) in enumerate(parsed_tail):
            line_number = checkpoint_seq + offset + 1
            try:
                outcome = session.dispatch_view(event_name, payload, agent=agent)
            except Exception as error:
                raise _make_starter_error(
                    "store", f"replaying event log line {line_number} ({event_name}) failed: {error}"
                ) from None
            if isinstance(outcome, Rejected):
                raise _make_starter_error(
                    "store",
                    f"replaying event log line {line_number} ({event_name}) was refused "
                    f"({outcome.origin}/{outcome.code}): {outcome.message}",
                )
            entries = session.drain_archive()
            if entries:
                pending.append(
                    {
                        "number": next_chunk,
                        "sequence": int(outcome.view["sequence"]),
                        "sha256": _chunk_digest(entries),
                        "entries": entries,
                    }
                )
                next_chunk += 1

        replayed = len(parsed_tail) > 0
        host = Host(
            store=resolved,
            session=session,
            digest=digest,
            next_chunk=next_chunk,
            pending=pending,
            durable_sequence=None if (naming or replayed) else checkpoint_seq,
            log=log,
            log_lines=log_lines,
            logged_sequence=len(log_lines) if log else 0,
            read_log=read_log_fn,
            append_log=append_log_fn,
            unlock=unlock,
        )
        opened = host.flush()
        if naming and "store_error" in opened:
            raise _make_starter_error(
                "store",
                f"the checkpoint naming module bindings {module_bindings} was not written: {opened['store_error']}",
            )
        unlock = None
        session = None
        return host
    except BaseException:
        if session is not None:
            try:
                session.close()
            except Exception:
                pass
        if unlock is not None:
            try:
                unlock()
            except Exception:
                pass
        raise
