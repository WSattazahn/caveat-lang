"""Task runner for Caveat programs (spec/caveat-runner-0.1.md, from 1.7.0).

Built on the persisting host with ``log=True`` and the single-writer lock on.
Pure: performs no direct filesystem, network, subprocess or environment I/O;
all persistence goes through the supplied ``Store``.
"""

from __future__ import annotations

import json
import math
import re
import threading
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Literal, Optional, Set, Tuple, Union

from . import RunnerError
from ._box import (
    TRY_VERIFY_SCHEMA,
    _format_try_error_record,
    create_wasmtime_box,
    format_try_verify,
    parse_try_inputs,
    verify_try_inputs,
)
from ._box_policy import (
    COMPONENT_WORLD,
    HOST_INTERFACE,
    inspect_component,
    is_allowed_component_import,
    is_blocked_ip,
    validate_task_component,
)
from ._explain import explain as compute_explain
from ._explain import undo_list as compute_undo_list
from ._host import Host, ScopedHost, open_host, source_digest
from ._json import format_payload, js_show
from ._store import Store, StoreInput, random_key, resolve_store

RUNNER_STATE_SCHEMA = "caveat-runner-state/0.1"
# Why a try or lookup ended without an answer (D122): it raised, it ran past the
# task's timeout, or it returned without an accepted answer.
_FAILURE_REASONS = frozenset(("error", "timed_out", "no_answer"))
RUN_SCHEMA = "caveat-run/0.1"
TRY_INPUTS_SCHEMA = "caveat-try-inputs/0.1"

_HEX_SHA256 = re.compile(r"^[a-f0-9]{64}$")
_DEFAULT_ATTEMPTS = 1
_DEFAULT_TIMEOUT_S = 30.0
_DEFAULT_FLUSH_RETRY_S = 0.01
_MAX_RECORDED_EVENTS_PER_TRY = 256
_MAX_RECORDED_BYTES_PER_TRY = 262_144
_MAX_INLINE_BYTES_PER_CALL = 65_536

RunnerErrorKind = Literal["config", "store", "source", "agent", "fatal", "closed", "aborted", "unknown"]
JsonObject = Dict[str, Any]
ReportFn = Callable[[str, Optional[Mapping[str, object]]], JsonObject]
TaskFn = Callable[["TaskRequest", ReportFn], Any]
KeyGenerator = Callable[[Mapping[str, Any]], str]
ErrorHandler = Callable[[Mapping[str, Any]], Any]


class _FrozenMapping(Mapping[str, Any]):
    """Read-only mapping view that refuses all item mutation."""

    __slots__ = ("_data",)

    def __init__(self, data: Dict[str, Any]) -> None:
        self._data = data

    def __getitem__(self, key: str) -> Any:
        return self._data[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._data)

    def __len__(self) -> int:
        return len(self._data)

    def __repr__(self) -> str:
        return repr(self._data)

    def __eq__(self, other: object) -> bool:
        if isinstance(other, _FrozenMapping):
            return self._data == other._data
        if isinstance(other, Mapping):
            return self._data == dict(other)
        return NotImplemented


def _deep_freeze(value: Any) -> Any:
    if isinstance(value, dict):
        return _FrozenMapping({k: _deep_freeze(v) for k, v in value.items()})
    if isinstance(value, list):
        return tuple(_deep_freeze(v) for v in value)
    return value


def _deep_clone(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_positive_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def _default_generate_key(_context: Mapping[str, Any]) -> str:
    return random_key()


@dataclass(frozen=True)
class TaskGround:
    """One ground of a request revision, with reading value and note when present."""

    name: str
    value: Optional[float]
    note: Optional[str]


@dataclass(frozen=True)
class TaskRequest:
    """Read-only request handed to ``perform`` and ``lookup``.

    Exposes no session, host, store, runtime or save.
    """

    id: str
    series: str
    revision: int
    key: str
    value: Optional[float]
    grounds: Tuple[TaskGround, ...]
    signal: threading.Event
    waiting: Callable[[], bool]
    view: Mapping[str, Any]


@dataclass(frozen=True)
class TaskSummary:
    """Read-only summary of one registered task."""

    agent: str
    answers: str
    start: str
    stop: str
    attempts: int
    timeout: float


@dataclass
class _ValidatedTask:
    agent: str
    answers: str
    start: str
    stop: str
    attempts: int
    timeout: float
    kind: Literal["host", "component"]
    perform: Optional[TaskFn]
    lookup: Optional[TaskFn]
    component: Any
    grant: Optional[Mapping[str, Any]]
    prepared: Any
    sends: Tuple[str, ...]
    allowed_events: frozenset[str]


class TaskHandle:
    """Returned by ``@runner.task(...)``; attaches an optional ``@fn.lookup`` callback."""

    def __init__(self, runner: Runner, task: _ValidatedTask, fn: TaskFn) -> None:
        self._runner = runner
        self._task = task
        self._fn = fn

    def __call__(self, request: TaskRequest, report: ReportFn) -> Any:
        return self._fn(request, report)

    def lookup(self, fn: TaskFn) -> TaskFn:
        """Register the give-up ``lookup(request, report)`` callback for this task."""
        self._runner._attach_lookup(self._task, fn)
        return fn


def _empty_runner_state(digest: str) -> JsonObject:
    return {"schema": RUNNER_STATE_SCHEMA, "source_sha256": digest, "requests": {}}


def _parse_rejection_record(value: Any, label: str, req_id: str) -> JsonObject:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("origin"), str)
        or not isinstance(value.get("code"), str)
        or not isinstance(value.get("message"), str)
    ):
        raise RunnerError("store", f"the stored runner state {label} for {req_id} is malformed")
    return {
        "origin": value["origin"],
        "code": value["code"],
        "message": value["message"],
    }


def _parse_runner_state(text: str, expected_digest: str) -> JsonObject:
    try:
        state = json.loads(text)
    except ValueError:
        raise RunnerError("store", "the stored runner state is not JSON") from None
    if not isinstance(state, dict) or state.get("schema") != RUNNER_STATE_SCHEMA:
        raise RunnerError("store", f"the stored runner state is not {RUNNER_STATE_SCHEMA}")
    digest = state.get("source_sha256")
    if not isinstance(digest, str) or not _HEX_SHA256.match(digest):
        raise RunnerError("store", "the stored runner state names no valid source_sha256")
    if digest != expected_digest:
        raise RunnerError(
            "source",
            f"the runner state was made under source {digest}, not this source {expected_digest}",
        )
    requests = state.get("requests")
    if not isinstance(requests, dict):
        raise RunnerError("store", "the stored runner state requests must be an object")
    normalized: Dict[str, JsonObject] = {}
    for req_id, entry in requests.items():
        if (
            not isinstance(req_id, str)
            or not isinstance(entry, dict)
            or not _is_int(entry.get("attempts"))
            or entry["attempts"] < 0
            or not isinstance(entry.get("lookup_called"), bool)
        ):
            raise RunnerError("store", f"the stored runner state for {req_id} is malformed")
        item: JsonObject = {"attempts": entry["attempts"], "lookup_called": entry["lookup_called"]}
        if entry.get("refused_start") is not None:
            item["refused_start"] = _parse_rejection_record(entry["refused_start"], "refused_start", req_id)
        if entry.get("refused_stop") is not None:
            item["refused_stop"] = _parse_rejection_record(entry["refused_stop"], "refused_stop", req_id)
        if "refused_reports" in entry:
            raw_reports = entry["refused_reports"]
            if not isinstance(raw_reports, list):
                raise RunnerError("store", f"the stored runner state refused_reports for {req_id} is malformed")
            parsed_reports: List[JsonObject] = []
            for rec in raw_reports:
                if (
                    not isinstance(rec, dict)
                    or not isinstance(rec.get("event"), str)
                    or not isinstance(rec.get("payload"), dict)
                ):
                    raise RunnerError("store", f"a stored refused report for {req_id} is malformed")
                parsed_reports.append(
                    {
                        "event": rec["event"],
                        "payload": _deep_clone(rec["payload"]),
                        "rejection": _parse_rejection_record(rec.get("rejection"), "refused_reports", req_id),
                    }
                )
            item["refused_reports"] = parsed_reports
        if "failures" in entry:
            raw_failures = entry["failures"]
            if not isinstance(raw_failures, list):
                raise RunnerError("store", f"the stored runner state failures for {req_id} is malformed")
            parsed_failures: List[JsonObject] = []
            for rec in raw_failures:
                step = rec.get("step") if isinstance(rec, dict) else None
                if (
                    not isinstance(rec, dict)
                    or rec.get("reason") not in _FAILURE_REASONS
                    or not (
                        "attempt" not in rec
                        if step == "lookup"
                        else step == "perform" and _is_int(rec.get("attempt")) and rec["attempt"] >= 1
                    )
                ):
                    raise RunnerError("store", f"a stored failure for {req_id} is malformed")
                parsed_failures.append(
                    {"step": "perform", "attempt": rec["attempt"], "reason": rec["reason"]}
                    if step == "perform"
                    else {"step": "lookup", "reason": rec["reason"]}
                )
            item["failures"] = parsed_failures
        normalized[req_id] = item
    return {"schema": RUNNER_STATE_SCHEMA, "source_sha256": expected_digest, "requests": normalized}


def _ensure_entry(state: JsonObject, req_id: str) -> JsonObject:
    requests: Dict[str, JsonObject] = state["requests"]
    if req_id not in requests:
        requests[req_id] = {"attempts": 0, "lookup_called": False}
    return requests[req_id]


def _validate_revision_param(event_info: JsonObject, series: JsonObject, role: str) -> None:
    params = event_info.get("parameters") or []
    param = next((p for p in params if p.get("name") == "revision"), None)
    if param is None or param.get("type") != "number":
        raise RunnerError("config", f"{role} event {event_info['name']} must declare a numeric revision parameter")
    pmin = param.get("min")
    pmax = param.get("max")
    limit = series["limit"]
    numeric = isinstance(pmin, (int, float)) and isinstance(pmax, (int, float))
    # A window series numbers its requests without end, so the maximum is the
    # most requests it can ever answer; one no higher than the window stops the
    # series the first time its window would turn over (D120).
    if series.get("window") is True:
        if not (numeric and pmin <= 1 and pmax > limit):
            raise RunnerError(
                "config",
                f"{role} event {event_info['name']}'s revision parameter ({js_show(pmin)}..{js_show(pmax)}) "
                f"must allow 1..{limit + 1} or more for window series {series['name']}: "
                "a window series numbers its requests without end, so this maximum is the most "
                "requests it can ever answer (declare a high one, such as 1000000000000)",
            )
        return
    if not (numeric and pmin <= 1 and pmax >= limit):
        raise RunnerError(
            "config",
            f"{role} event {event_info['name']}'s revision parameter ({js_show(pmin)}..{js_show(pmax)}) "
            f"must allow 1..{limit} for series {series['name']}",
        )


class _InterfaceIndex:
    """Pre-indexed ``caveat-interface/0.1`` tables for validating runner and task declarations."""

    def __init__(self, iface: JsonObject, runner_agent: str) -> None:
        if not isinstance(runner_agent, str) or not runner_agent:
            raise RunnerError("config", "runner agent must be a non-empty string")
        self.runner_agent = runner_agent
        self.agents: Dict[str, JsonObject] = {a["name"]: a for a in (iface.get("agents") or [])}
        self.events: Dict[str, JsonObject] = {e["name"]: e for e in (iface.get("events") or [])}
        self.decisions: Dict[str, JsonObject] = {d["name"]: d for d in (iface.get("decisions") or [])}
        self.senders_by_event: Dict[str, List[str]] = {}
        for agent_decl in iface.get("agents") or []:
            for event_name in agent_decl.get("sends") or []:
                self.senders_by_event.setdefault(event_name, []).append(agent_decl["name"])
        runner_decl = self.agents.get(runner_agent)
        if runner_decl is None:
            raise RunnerError("config", f"runner agent {runner_agent} is not declared in the program")
        self.runner_sends: Set[str] = set(runner_decl.get("sends") or [])
        self.used_task_agents: Set[str] = set()
        self.used_series: Set[str] = set()
        self.used_runner_events: Set[str] = set()

    def validate_task(
        self,
        *,
        agent: Any,
        answers: Any,
        start: Any,
        stop: Any,
        attempts: Any = _DEFAULT_ATTEMPTS,
        timeout: Any = _DEFAULT_TIMEOUT_S,
        perform: Any = None,
        lookup: Any = None,
        component: Any = None,
        grant: Any = None,
        has_box: bool = False,
        label: str = "task",
    ) -> _ValidatedTask:
        if not isinstance(agent, str) or not agent:
            raise RunnerError("config", f"{label}.agent must be a non-empty string")
        if not isinstance(answers, str) or not answers:
            raise RunnerError("config", f"{label}.answers must be a non-empty string")
        if not isinstance(start, str) or not start:
            raise RunnerError("config", f"{label}.start must be a non-empty string")
        if not isinstance(stop, str) or not stop:
            raise RunnerError("config", f"{label}.stop must be a non-empty string")

        has_perform = perform is not None
        has_component = component is not None
        if has_perform and has_component:
            raise RunnerError("config", f"{label} cannot specify both perform and component")
        if not has_perform and not has_component:
            raise RunnerError("config", f"{label} must specify either a callable perform or a component")
        if has_perform:
            if not callable(perform):
                raise RunnerError("config", f"{label}.perform must be callable")
            if lookup is not None and not callable(lookup):
                raise RunnerError("config", f"{label}.lookup must be callable")
            if grant is not None:
                raise RunnerError("config", f"{label}.grant is only allowed on component tasks")
        else:
            if not isinstance(component, (str, bytes, bytearray, memoryview)) and not hasattr(component, "__fspath__"):
                raise RunnerError("config", f"{label}.component must be a .wasm path or bytes")
            if lookup is not None:
                raise RunnerError(
                    "config",
                    f"{label}.lookup cannot be supplied on a component task; the component exports lookup itself",
                )
            if not has_box:
                raise RunnerError(
                    "config",
                    f"{label} uses a component and requires the box option (from create_wasmtime_box)",
                )

        if not _is_int(attempts) or attempts < 1:
            raise RunnerError("config", f"{label}.attempts must be a positive integer")
        if not _is_finite_positive_number(timeout):
            raise RunnerError("config", f"{label}.timeout must be a positive finite number")
        if agent == self.runner_agent:
            raise RunnerError("config", f"task agent {agent} cannot be the runner's own agent")
        if agent in self.used_task_agents:
            raise RunnerError("config", f"more than one task uses agent {agent}")

        agent_decl = self.agents.get(agent)
        if agent_decl is None:
            raise RunnerError("config", f"task agent {agent} is not declared in the program")
        sends_list = list(agent_decl.get("sends") or [])
        if not sends_list:
            raise RunnerError("config", f"task agent {agent} sends no events")

        series = self.decisions.get(answers)
        if series is None:
            raise RunnerError("config", f"answers {answers} is not a decision series of the program")
        if answers in self.used_series:
            raise RunnerError("config", f"more than one task answers series {answers}")

        for event_name in sends_list:
            event_info = self.events.get(event_name)
            if event_info is None:
                raise RunnerError("config", f"event {event_name} sent by {agent} is not declared")
            _validate_revision_param(event_info, series, f"task {agent}")

        if start == stop:
            raise RunnerError("config", f"task for {answers} cannot use {start} as both start and stop")

        for role, event_name in (("start", start), ("stop", stop)):
            if event_name not in self.runner_sends:
                raise RunnerError(
                    "config", f"{role} event {event_name} must be in runner agent {self.runner_agent}'s sends list"
                )
            senders = self.senders_by_event.get(event_name) or []
            if senders != [self.runner_agent]:
                raise RunnerError("config", f"{role} event {event_name} must be sent by runner agent {self.runner_agent} alone")
            if event_name in self.used_runner_events:
                raise RunnerError("config", f"{role} event {event_name} is already used by another task")
            event_info = self.events.get(event_name)
            if event_info is None:
                raise RunnerError("config", f"{role} event {event_name} is not declared")
            _validate_revision_param(event_info, series, role)
            params = event_info.get("parameters") or []
            if role == "start":
                key_param = next((p for p in params if p.get("name") == "key"), None)
                if key_param is None or key_param.get("type") != "id":
                    raise RunnerError("config", f"start event {event_name} must declare a key parameter of type id")
                extra = next((p for p in params if p.get("name") not in ("revision", "key")), None)
                if extra is not None:
                    raise RunnerError(
                        "config",
                        f"start event {event_name} has unsupported parameter {extra['name']}; "
                        "only revision and key are allowed",
                    )
            else:
                extra = next((p for p in params if p.get("name") != "revision"), None)
                if extra is not None:
                    raise RunnerError(
                        "config",
                        f"stop event {event_name} has unsupported parameter {extra['name']}; "
                        "only revision is allowed",
                    )

        # Commit reservations only after every check passes.
        self.used_task_agents.add(agent)
        self.used_series.add(answers)
        self.used_runner_events.add(start)
        self.used_runner_events.add(stop)
        return _ValidatedTask(
            agent=agent,
            answers=answers,
            start=start,
            stop=stop,
            attempts=int(attempts),
            timeout=float(timeout),
            kind="component" if has_component else "host",
            perform=perform if has_perform else None,
            lookup=lookup if has_perform else None,
            component=component if has_component else None,
            grant=grant if has_component else None,
            prepared=None,
            sends=tuple(sends_list),
            allowed_events=frozenset(sends_list),
        )


def _build_request_grounds(snapshot: JsonObject, req_id: str) -> Tuple[TaskGround, ...]:
    evidence_names = (snapshot.get("commitment_grounds") or {}).get(req_id, {}).get("evidence") or []
    reading_by_id: Dict[str, JsonObject] = {}
    for stream in (snapshot.get("reading_streams") or {}).values():
        for occ in stream.get("occurrences") or []:
            reading_by_id[occ["id"]] = occ
    grounds: List[TaskGround] = []
    for name in evidence_names:
        occ = reading_by_id.get(name)
        grounds.append(
            TaskGround(
                name=name,
                value=occ["value"] if occ is not None else None,
                note=occ.get("note") if occ is not None else None,
            )
        )
    return tuple(grounds)


def _parse_revision_ordinal(req_id: str, series: str) -> Optional[int]:
    prefix = f"{series}@"
    if not req_id.startswith(prefix):
        return None
    suffix = req_id[len(prefix) :]
    if not suffix.isdigit():
        return None
    num = int(suffix)
    return num if num >= 1 else None


def _wrap_starter_error(error: BaseException) -> BaseException:
    from . import StarterError

    if isinstance(error, StarterError):
        kind = error.kind if error.kind in ("config", "store", "source", "agent", "fatal", "closed", "unknown") else "store"
        return RunnerError(kind, str(error))  # type: ignore[arg-type]
    return error


class _HostActor:
    """Single dedicated owner thread for a thread-affine ``Host`` and ``Session``."""

    def __init__(self, opener: Callable[[], Host]) -> None:
        self._cond = threading.Condition()
        self._queue: List[Tuple[Callable[[Host], Any], List[Any], List[Optional[BaseException]], threading.Event]] = []
        self._stopped = False
        self._host: Optional[Host] = None
        ready = threading.Event()
        open_error: List[Optional[BaseException]] = [None]

        def loop() -> None:
            try:
                host = opener()
                self._host = host
            except BaseException as error:  # noqa: BLE001
                open_error[0] = error
                ready.set()
                return
            ready.set()
            while True:
                with self._cond:
                    while not self._queue and not self._stopped:
                        self._cond.wait()
                    if not self._queue and self._stopped:
                        return
                    fn, box, err_box, done = self._queue.pop(0)
                try:
                    box.append(fn(host))
                except BaseException as error:  # noqa: BLE001
                    err_box[0] = error
                finally:
                    done.set()

        self._thread = threading.Thread(target=loop, name="caveat-runner-host", daemon=True)
        self._thread.start()
        ready.wait()
        if open_error[0] is not None:
            self._thread.join(timeout=2.0)
            raise open_error[0]

    def call(self, fn: Callable[[Host], Any]) -> Any:
        box: List[Any] = []
        err_box: List[Optional[BaseException]] = [None]
        done = threading.Event()
        with self._cond:
            if self._stopped:
                raise RunnerError("closed", "the runner is closed")
            self._queue.append((fn, box, err_box, done))
            self._cond.notify()
        done.wait()
        if err_box[0] is not None:
            raise err_box[0]
        return box[0]

    def stop(self) -> None:
        try:
            self.call(lambda host: host.close())
        except RunnerError:
            pass
        with self._cond:
            self._stopped = True
            self._cond.notify_all()
        if self._thread.is_alive():
            self._thread.join(timeout=5.0)


def _sanitize_grant_for_record(grant: Any) -> JsonObject:
    if grant is None:
        return {"http": [], "dirs": [], "clock": False, "random": False, "memory_mb": 64}
    if isinstance(grant, Mapping):
        raw_http = grant.get("http") or ()
        raw_dirs = grant.get("dirs") or ()
        clock = bool(grant.get("clock", False))
        rand = bool(grant.get("random", False))
        memory_mb = int(grant.get("memory_mb", grant.get("memoryMb", 64)))
    else:
        raw_http = getattr(grant, "http", ()) or ()
        raw_dirs = getattr(grant, "dirs", ()) or ()
        clock = bool(getattr(grant, "clock", False))
        rand = bool(getattr(grant, "random", False))
        memory_mb = int(getattr(grant, "memory_mb", 64))
    http_list = [h if isinstance(h, str) else getattr(h, "origin", str(h)) for h in raw_http]
    dirs_list = [
        {"guest": d["guest"], "mode": d["mode"]} if isinstance(d, Mapping) else {"guest": d.guest, "mode": d.mode}
        for d in raw_dirs
    ]
    return {"http": http_list, "dirs": dirs_list, "clock": clock, "random": rand, "memory_mb": memory_mb}


class _TryInputRecorder:
    """Bounded per-try recorder for boxed task inputs (caveat-try-inputs/0.1)."""

    def __init__(self) -> None:
        self._items: List[JsonObject] = []
        self._omitted: int = 0
        self._used_bytes: int = 0
        self._pending_inline_bytes: int = 0
        self._truncated: bool = False

    @staticmethod
    def _dump_json(value: Any) -> str:
        try:
            return format_payload(value, ValueError)
        except ValueError:
            return json.dumps(value, separators=(",", ":"), ensure_ascii=False)

    @classmethod
    def _json_utf8_bytes(cls, value: Any) -> int:
        return len(cls._dump_json(value).encode("utf-8"))

    def record(self, entry: Mapping[str, Any]) -> None:
        self._pending_inline_bytes = 0
        if len(self._items) >= _MAX_RECORDED_EVENTS_PER_TRY:
            self._omitted += 1
            self._truncated = True
            return
        # A smaller call may still fit after an omission. Number retained entries.
        recorded: JsonObject = {"seq": len(self._items) + 1}
        recorded.update(entry)
        entry_bytes = self._json_utf8_bytes(recorded) + (1 if self._items else 0)
        if self._used_bytes + entry_bytes > _MAX_RECORDED_BYTES_PER_TRY:
            self._omitted += 1
            self._truncated = True
            return
        # Outgoing request bytes are compared by length and digest.
        if entry.get("bytes_truncated") or (
            isinstance(entry.get("response_body"), Mapping) and entry["response_body"].get("bytes_truncated")
        ):
            self._truncated = True
        self._used_bytes += entry_bytes
        self._items.append(recorded)

    def consume_bytes(self, wanted: int) -> int:
        n = max(0, int(wanted))
        avail = max(0, _MAX_RECORDED_BYTES_PER_TRY - self._used_bytes - self._pending_inline_bytes - 512)
        take = min(n, _MAX_INLINE_BYTES_PER_CALL, avail)
        self._pending_inline_bytes += take
        return take

    def finish(self, meta: Mapping[str, Any]) -> JsonObject:
        def build() -> JsonObject:
            out: JsonObject = {"schema": TRY_INPUTS_SCHEMA}
            out.update(meta)
            out["inputs"] = self._items
            out["truncated"] = self._truncated
            if self._omitted > 0:
                out["omitted_events"] = self._omitted
            return out

        out = build()
        while self._items and self._json_utf8_bytes(out) > _MAX_RECORDED_BYTES_PER_TRY:
            self._items.pop()
            self._omitted += 1
            self._truncated = True
            out = build()
        return out


class Runner:
    """Task runner backed by a log-enabled persisting host and ``runner.json``."""

    def __init__(
        self,
        *,
        source: str,
        store: Store,
        agent: str,
        iface_index: _InterfaceIndex,
        initial_tasks: List[_ValidatedTask],
        generate_key: KeyGenerator,
        module_bindings: Optional[Literal["scoped", "legacy-hold-capture"]],
        flush_retry_delay: float,
        autostart: bool,
        box: Any = None,
        protected_paths: Optional[Dict[str, Any]] = None,
        record_try_inputs: bool = False,
        record_try_error_messages: bool = False,
        on_error: Optional[ErrorHandler] = None,
        defaults: Optional[Literal[1, 2]] = None,
    ) -> None:
        self._source = source
        self._on_error = on_error
        self._record_try_inputs = record_try_inputs
        self._record_try_error_messages = record_try_error_messages
        self._store = store
        self._agent = agent
        self._digest = source_digest(source)
        self._iface_index = iface_index
        self._generate_key = generate_key
        self._flush_retry_delay = flush_retry_delay
        self._box = box
        self._protected_paths: Dict[str, Any] = dict(protected_paths or {})

        self._tasks: List[_ValidatedTask] = list(initial_tasks)
        self._task_by_series: Dict[str, _ValidatedTask] = {}
        self._task_by_start: Dict[str, _ValidatedTask] = {}
        self._task_by_stop: Dict[str, _ValidatedTask] = {}
        self._task_agents: Set[str] = set()
        self._task_scopes: Dict[str, ScopedHost] = {}

        # Open Host on its dedicated owner thread so Session thread-affinity always holds.
        try:
            self._actor = _HostActor(
                lambda: open_host(source, store, log=True, module_bindings=module_bindings, defaults=defaults)
            )
        except BaseException as error:
            raise _wrap_starter_error(error) from None

        self._runner_state: JsonObject = _empty_runner_state(self._digest)
        self._started_requests: Dict[str, str] = {}
        self._stopped_requests: Set[str] = set()
        self._log_records: List[JsonObject] = []

        try:
            raw_state = store.read_runner_state()  # type: ignore[attr-defined]
            self._runner_state = (
                _empty_runner_state(self._digest)
                if raw_state is None
                else _parse_runner_state(raw_state, self._digest)
            )
            lines = store.read_log()  # type: ignore[attr-defined]
            if not isinstance(lines, list):
                raise RunnerError("store", "store.read_log() did not return a list of lines")
            host_seq = int(self._actor.call(lambda host: host.sequence))
            if len(lines) != host_seq:
                raise RunnerError(
                    "store", f"the event log has {len(lines)} line(s), which does not match sequence {host_seq}"
                )
            self._log_records = [json.loads(line) for line in lines]
        except BaseException as error:
            self._actor.stop()
            raise _wrap_starter_error(error) from None

        self._state_write_lock = threading.Lock()
        self._try_input_lock = threading.Lock()
        self._cond = threading.Condition()
        self._close_event = threading.Event()
        self._closing = False
        self._closed = False
        self._started = False
        self._schedule_running = False
        self._schedule_pending = False
        self._active_workers: Dict[str, threading.Thread] = {}
        self._running_signals: Dict[str, Set[threading.Event]] = {}
        self._open_report_closers: Set[Callable[[], None]] = set()
        self._state_write_failed: Set[str] = set()

        for task in self._tasks:
            self._index_task(task)

        if autostart:
            self.start()

    def _index_task(self, task: _ValidatedTask) -> None:
        self._task_by_series[task.answers] = task
        self._task_by_start[task.start] = task
        self._task_by_stop[task.stop] = task
        self._task_agents.add(task.agent)
        scope = self._actor.call(lambda host: host.scope(task.sends, agent=task.agent))
        self._task_scopes[task.answers] = scope
        # Reconstruct prior starts and stops for this task from the replayed event log.
        for rec in self._log_records:
            if rec.get("agent") != self._agent:
                continue
            payload = rec.get("payload") or {}
            rev = payload.get("revision")
            if rec.get("event") == task.start and _is_int(rev) and isinstance(payload.get("key"), str):
                req_id = f"{task.answers}@{rev}"
                if req_id not in self._started_requests:
                    self._started_requests[req_id] = payload["key"]
            elif rec.get("event") == task.stop and _is_int(rev):
                self._stopped_requests.add(f"{task.answers}@{rev}")

    def __enter__(self) -> Runner:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _usable(self) -> None:
        if self._closed or self._closing:
            raise RunnerError("closed", "the runner is closed")
        host_state = self._actor.call(lambda host: host.state)
        if host_state != "open":
            raise RunnerError("fatal", "the session is unusable; open the runner again from its store")

    @property
    def state(self) -> str:
        if self._closed:
            return "closed"
        return str(self._actor.call(lambda host: host.state))

    @property
    def agent(self) -> str:
        return self._agent

    @property
    def tasks(self) -> Tuple[TaskSummary, ...]:
        return tuple(
            TaskSummary(
                agent=t.agent,
                answers=t.answers,
                start=t.start,
                stop=t.stop,
                attempts=t.attempts,
                timeout=t.timeout,
            )
            for t in self._tasks
        )

    @property
    def source_sha256(self) -> str:
        return self._digest

    @property
    def sequence(self) -> int:
        return int(self._actor.call(lambda host: host.sequence))

    @property
    def durable(self) -> bool:
        return bool(self._actor.call(lambda host: host.durable))

    def task(
        self,
        *,
        agent: str,
        answers: str,
        start: str,
        stop: str,
        attempts: int = _DEFAULT_ATTEMPTS,
        timeout: float = _DEFAULT_TIMEOUT_S,
    ) -> Callable[[TaskFn], TaskHandle]:
        """Decorator registering a task on an unstarted runner (see ``@pay.lookup``)."""

        def decorator(fn: TaskFn) -> TaskHandle:
            with self._cond:
                if self._closed or self._closing:
                    raise RunnerError("closed", "the runner is closed")
                if self._started:
                    raise RunnerError("config", "cannot register a task after the runner has started")
                validated = self._iface_index.validate_task(
                    agent=agent,
                    answers=answers,
                    start=start,
                    stop=stop,
                    attempts=attempts,
                    timeout=timeout,
                    perform=fn,
                    lookup=None,
                    label=f"task({agent})",
                )
                self._tasks.append(validated)
                self._index_task(validated)
            return TaskHandle(self, validated, fn)

        return decorator

    def component_task(
        self,
        *,
        agent: str,
        answers: str,
        start: str,
        stop: str,
        component: Any,
        grant: Optional[Mapping[str, Any]] = None,
        attempts: int = _DEFAULT_ATTEMPTS,
        timeout: float = _DEFAULT_TIMEOUT_S,
    ) -> None:
        """Register a Step 3 capability-boxed WebAssembly Component task on an unstarted runner."""
        with self._cond:
            if self._closed or self._closing:
                raise RunnerError("closed", "the runner is closed")
            if self._started:
                raise RunnerError("config", "cannot register a task after the runner has started")
            validated = self._iface_index.validate_task(
                agent=agent,
                answers=answers,
                start=start,
                stop=stop,
                attempts=attempts,
                timeout=timeout,
                component=component,
                grant=grant,
                has_box=self._box is not None,
                label=f"component_task({agent})",
            )
            merged_protected = dict(self._protected_paths)
            comp_paths = list(merged_protected.get("components") or ())
            if isinstance(component, str) or hasattr(component, "__fspath__"):
                comp_paths.append(component)
            merged_protected["components"] = comp_paths
            try:
                prepared = self._box.prepare_task(
                    agent=validated.agent,
                    answers=validated.answers,
                    component=validated.component,
                    grant=validated.grant,
                    protected_paths=merged_protected,
                )
            except BaseException:
                # Roll back interface reservations if component preparation failed.
                self._iface_index.used_task_agents.discard(validated.agent)
                self._iface_index.used_series.discard(validated.answers)
                self._iface_index.used_runner_events.discard(validated.start)
                self._iface_index.used_runner_events.discard(validated.stop)
                raise
            validated.prepared = prepared
            self._protected_paths["components"] = comp_paths
            self._tasks.append(validated)
            self._index_task(validated)

    def _attach_lookup(self, task: _ValidatedTask, fn: TaskFn) -> None:
        if not callable(fn):
            raise RunnerError("config", "lookup must be callable")
        with self._cond:
            if self._closed or self._closing:
                raise RunnerError("closed", "the runner is closed")
            if self._started:
                raise RunnerError("config", "cannot register lookup after the runner has started")
            if task.lookup is not None:
                raise RunnerError("config", f"task {task.agent} already has a lookup callback")
            task.lookup = fn

    def start(self) -> None:
        """Start scheduling waiting and resumable requests."""
        with self._cond:
            if self._closed or self._closing:
                raise RunnerError("closed", "the runner is closed")
            if self._started:
                return
            self._started = True
        self._kick_schedule()

    def _mutate_runner_state(self, mutator: Callable[[JsonObject], None]) -> None:
        with self._state_write_lock:
            draft = _deep_clone(self._runner_state)
            mutator(draft)
            text = json.dumps(draft, separators=(",", ":"), ensure_ascii=False)
            self._store.write_runner_state(text)  # type: ignore[attr-defined]
            self._runner_state = draft

    def _is_request_waiting(self, series: str, req_id: str) -> bool:
        if self._closed or self._closing:
            return False
        try:
            return bool(self._actor.call(lambda host: host.state == "open" and host.waiting_request(series) == req_id))
        except BaseException:  # noqa: BLE001
            return False

    def _find_revision_in_snapshot(self, snapshot: JsonObject, series: str, req_id: str) -> Optional[JsonObject]:
        revs = (snapshot.get("decision_series") or {}).get(series, {}).get("revisions") or []
        return next((rev for rev in revs if rev.get("id") == req_id), None)

    def _is_request_resolved(self, series: str, req_id: str) -> bool:
        if self._closed:
            return False
        try:
            snap = self._actor.call(lambda host: host.snapshot() if host.state == "open" else None)
            if snap is None:
                return False
            rev = self._find_revision_in_snapshot(snap, series, req_id)
            return rev is not None and "outcome" in rev
        except BaseException:  # noqa: BLE001
            return False

    def _check_signals(self) -> None:
        with self._cond:
            items = [(req_id, list(signals)) for req_id, signals in self._running_signals.items()]
        for req_id, signals in items:
            at = req_id.rfind("@")
            series = req_id[:at] if at > 0 else ""
            if not self._is_request_waiting(series, req_id):
                for sig in signals:
                    sig.set()

    def _ensure_durable(self) -> bool:
        while not self._closing and not self._closed:
            state, durable = self._actor.call(lambda host: (host.state, host.durable))
            if state != "open":
                return False
            if durable:
                return True
            flushed = self._actor.call(lambda host: host.flush())
            if flushed.get("durable"):
                return True
            if self._closing or self._closed:
                return False
            if self._close_event.wait(timeout=self._flush_retry_delay):
                return False
        return False

    def _build_task_request(
        self, task: _ValidatedTask, req_id: str, revision: int, key: str, signal: threading.Event
    ) -> TaskRequest:
        snapshot, view = self._actor.call(lambda host: (host.snapshot(), host.view()))
        value = (snapshot.get("commitment_bases") or {}).get(req_id, {}).get("value")
        grounds = _build_request_grounds(snapshot, req_id)
        frozen_view = _deep_freeze(_deep_clone(view))
        return TaskRequest(
            id=req_id,
            series=task.answers,
            revision=revision,
            key=key,
            value=value,
            grounds=grounds,
            signal=signal,
            waiting=lambda: self._is_request_waiting(task.answers, req_id),
            view=frozen_view,
        )

    def _make_try_report(
        self, task: _ValidatedTask, req_id: str, revision: int, tracker: Dict[str, int]
    ) -> Tuple[ReportFn, Callable[[], None]]:
        from . import CaveatError, PayloadError

        scope = self._task_scopes[task.answers]
        try_lock = threading.Lock()
        try_closed = False

        def close_report() -> None:
            nonlocal try_closed
            with try_lock:
                try_closed = True

        def report(event: str, payload: Optional[Mapping[str, object]] = None) -> JsonObject:
            with try_lock:
                if try_closed or self._closing or self._closed:
                    durable = False if self._closed else self.durable
                    return {
                        "handled": False,
                        "accepted": False,
                        "durable": durable,
                        "error": {"kind": "closed", "message": "this try is closed"},
                    }
            if not isinstance(event, str) or not event:
                return {
                    "handled": False,
                    "accepted": False,
                    "durable": self.durable,
                    "error": {"kind": "payload", "message": "event must be a non-empty string"},
                }
            if event not in task.allowed_events:
                durable, seq = self._actor.call(lambda host: (host.durable, host.sequence))
                return {
                    "handled": True,
                    "accepted": False,
                    "durable": durable,
                    "rejection": {
                        "origin": "input",
                        "code": "unknown_event",
                        "message": f"{event} is not in {task.agent}'s sends list: {', '.join(task.sends)}",
                    },
                    "sequence": seq,
                }
            raw_payload = {} if payload is None else payload
            if not isinstance(raw_payload, Mapping):
                return {
                    "handled": False,
                    "accepted": False,
                    "durable": self.durable,
                    "error": {"kind": "payload", "message": "payload must be a mapping"},
                }
            if "revision" in raw_payload:
                named = raw_payload["revision"]
                if isinstance(named, bool) or named != revision:
                    durable, seq = self._actor.call(lambda host: (host.durable, host.sequence))
                    return {
                        "handled": True,
                        "accepted": False,
                        "durable": durable,
                        "rejection": {
                            "origin": "input",
                            "code": "payload_invalid",
                            "message": f"report for {req_id} cannot name revision {named}",
                        },
                        "sequence": seq,
                    }
            final_payload: Dict[str, Any] = dict(raw_payload)
            final_payload["revision"] = revision
            try:
                serialized_payload = format_payload(final_payload, PayloadError)
            except CaveatError as error:
                return {
                    "handled": False,
                    "accepted": False,
                    "durable": self.durable,
                    "error": {"kind": error.kind, "message": str(error)},
                }

            # Re-check right before touching the host in case timeout/close won the race.
            with try_lock:
                if try_closed or self._closing or self._closed:
                    durable = False if self._closed else self.durable
                    return {
                        "handled": False,
                        "accepted": False,
                        "durable": durable,
                        "error": {"kind": "closed", "message": "this try is closed"},
                    }

            result: JsonObject = self._actor.call(lambda _host: scope.send(event, final_payload))
            if result.get("accepted"):
                if not result.get("durable"):
                    self._ensure_durable()
                tracker["accepted_answer"] = True
                self._check_signals()
                self._kick_schedule()
                return {**result, "durable": self.durable}
            if result.get("handled") and not result.get("accepted"):
                rej = result["rejection"]
                if rej.get("origin") == "evaluation" and rej.get("code") == "already_resolved":
                    tracker["already_resolved"] = True
                else:
                    tracker["report_refused"] = True
                    tracker["refusals"] = tracker.get("refusals", 0) + 1
                    try:
                        parsed_payload = json.loads(serialized_payload)

                        def record_refusal(draft: JsonObject) -> None:
                            entry = _ensure_entry(draft, req_id)
                            reports = entry.setdefault("refused_reports", [])
                            reports.append(
                                {
                                    "event": event,
                                    "payload": parsed_payload,
                                    "rejection": {
                                        "origin": rej["origin"],
                                        "code": rej["code"],
                                        "message": rej["message"],
                                    },
                                }
                            )

                        self._mutate_runner_state(record_refusal)
                    except BaseException:  # noqa: BLE001
                        pass
            return result

        return report, close_report

    def _invoke_with_timeout(
        self,
        task: _ValidatedTask,
        req_id: str,
        revision: int,
        key: str,
        fn_or_mode: Any,
        tracker: Dict[str, int],
        *,
        require_waiting: bool = False,
        attempt: Optional[int] = None,
    ) -> Tuple[str, Optional[BaseException]]:
        """Run one try or lookup; say how it ended: returned, error, timed_out or closed."""
        signal = threading.Event()
        with self._cond:
            self._running_signals.setdefault(req_id, set()).add(signal)
        ended: List[Tuple[str, Optional[BaseException]]] = []
        ended_lock = threading.Lock()
        try_recorder = _TryInputRecorder() if (self._record_try_inputs and task.kind == "component") else None
        recorded_box_request: Optional[JsonObject] = None

        def settle(outcome: str, error: Optional[BaseException] = None) -> None:
            # The first way the try ends wins, as in the JavaScript runner's race.
            with ended_lock:
                if not ended:
                    ended.append((outcome, error))

        try:
            if require_waiting and not self._is_request_waiting(task.answers, req_id):
                signal.set()
                return ("returned", None)
            report, close_report = self._make_try_report(task, req_id, revision, tracker)
            with self._cond:
                self._open_report_closers.add(close_report)
            try:
                if require_waiting and not self._is_request_waiting(task.answers, req_id):
                    close_report()
                    signal.set()
                    return ("returned", None)
                done = threading.Event()

                if task.kind == "component":
                    snapshot = self._actor.call(lambda host: host.snapshot())
                    value = ((snapshot.get("commitment_bases") or {}).get(req_id) or {}).get("value")
                    grounds = _build_request_grounds(snapshot, req_id)
                    box_request: JsonObject = {
                        "id": req_id,
                        "revision": revision,
                        "key": key,
                        "value": value,
                        "grounds": [{"name": g.name, "value": g.value, "note": g.note} for g in grounds],
                    }
                    recorded_box_request = box_request
                    hooks: JsonObject = {
                        "signal": signal,
                        "waiting": lambda: self._is_request_waiting(task.answers, req_id),
                        "report": report,
                        "timeout": task.timeout,
                    }
                    if try_recorder is not None:
                        hooks["try_recorder"] = try_recorder

                    def run_try() -> None:
                        try:
                            if fn_or_mode == "lookup":
                                task.prepared.run_lookup(box_request, hooks)
                            else:
                                task.prepared.run_perform(box_request, hooks)
                            settle("returned")
                        except BaseException as error:  # noqa: BLE001
                            settle("error", error)
                        finally:
                            close_report()
                            done.set()
                else:
                    request = self._build_task_request(task, req_id, revision, key, signal)

                    def run_try() -> None:
                        try:
                            fn_or_mode(request, report)
                            settle("returned")
                        except BaseException as error:  # noqa: BLE001
                            # A task that raises reports nothing; retries or lookup/stop follow.
                            settle("error", error)
                        finally:
                            close_report()
                            done.set()

                try_thread = threading.Thread(
                    target=run_try, name=f"caveat-task-{task.agent}-{revision}", daemon=True
                )
                try_thread.start()
                if self._close_event.is_set():
                    settle("closed")
                    close_report()
                    signal.set()
                else:
                    stop_timer = threading.Event()

                    def on_close_watcher() -> None:
                        if self._close_event.wait(timeout=task.timeout):
                            if not done.is_set():
                                settle("closed")
                                close_report()
                                signal.set()
                                done.set()
                        elif not stop_timer.is_set() and not done.is_set():
                            settle("timed_out")
                            close_report()
                            signal.set()
                            done.set()

                    watcher = threading.Thread(
                        target=on_close_watcher, name=f"caveat-timeout-{task.agent}-{revision}", daemon=True
                    )
                    watcher.start()
                    done.wait()
                    stop_timer.set()
                if task.kind == "component" and try_thread.is_alive():
                    try_thread.join(timeout=2.0)
            finally:
                close_report()
                with self._cond:
                    self._open_report_closers.discard(close_report)
                if try_recorder is not None and recorded_box_request is not None:
                    with ended_lock:
                        outcome_name, outcome_error = ended[0] if ended else ("returned", None)
                    step_name = "lookup" if fn_or_mode == "lookup" else "perform"
                    prepared_grant = getattr(task.prepared, "grant", task.grant)
                    meta: JsonObject = {
                        "id": req_id,
                        "series": task.answers,
                        "revision": revision,
                        "key": key,
                        "agent": task.agent,
                        "step": step_name,
                    }
                    if step_name == "perform":
                        meta["attempt"] = attempt
                    meta["component_sha256"] = getattr(task.prepared, "component_sha256", None)
                    meta["grant"] = _sanitize_grant_for_record(prepared_grant)
                    meta["request"] = recorded_box_request
                    meta["outcome"] = outcome_name
                    if outcome_name == "error":
                        scrub_dirs: Sequence[Any] = ()
                        if self._record_try_error_messages:
                            raw_grant_dirs = (
                                (prepared_grant.get("dirs") or ())
                                if isinstance(prepared_grant, Mapping)
                                else (getattr(prepared_grant, "dirs", ()) or ())
                            )
                            resolved_dirs = getattr(task.prepared, "_resolved_dirs", ()) or ()
                            scrub_dirs = (*resolved_dirs, *raw_grant_dirs)
                        meta.update(
                            _format_try_error_record(
                                outcome_error,
                                include_message=self._record_try_error_messages,
                                dirs=scrub_dirs,
                            )
                        )
                    line = _TryInputRecorder._dump_json(try_recorder.finish(meta))
                    try:
                        with self._try_input_lock:
                            self._store.append_try_input(line)  # type: ignore[attr-defined]
                    except BaseException as error:  # noqa: BLE001
                        self._report_error({
                            "step": "try_inputs",
                            "id": req_id,
                            "series": task.answers,
                            "revision": revision,
                            "error": error,
                        })
        finally:
            with self._cond:
                sig_set = self._running_signals.get(req_id)
                if sig_set is not None:
                    sig_set.discard(signal)
                    if not sig_set:
                        self._running_signals.pop(req_id, None)
        with ended_lock:
            return ended[0] if ended else ("returned", None)

    def _report_error(self, info: JsonObject) -> None:
        if self._on_error is None:
            return
        try:
            self._on_error(info)
        except BaseException:  # noqa: BLE001
            pass  # an on_error that raises changes nothing

    def _note_failure(
        self,
        task: _ValidatedTask,
        req_id: str,
        revision: int,
        step: str,
        attempt: Optional[int],
        tried: Tuple[str, Optional[BaseException]],
        refusals_before: int,
        tracker: Dict[str, int],
    ) -> None:
        """Record why a try or lookup ended without an answer, in runner.json and through on_error (D122).

        Nothing is recorded when the runner closed the try, when a perform try's
        request is no longer waiting, or when the program refused one of the
        try's reports (refused_reports already says why).
        """
        outcome, error = tried
        if outcome == "closed" or self._closing or self._closed:
            return
        if self._actor.call(lambda host: host.state) != "open":
            return
        if tracker.get("refusals", 0) > refusals_before:
            return
        if step == "perform" and not self._is_request_waiting(task.answers, req_id):
            return
        reason = "error" if outcome == "error" else "timed_out" if outcome == "timed_out" else "no_answer"
        failure: JsonObject = (
            {"step": step, "attempt": attempt, "reason": reason}
            if step == "perform"
            else {"step": step, "reason": reason}
        )
        try:
            def record_failure(draft: JsonObject) -> None:
                item = _ensure_entry(draft, req_id)
                item.setdefault("failures", []).append(dict(failure))

            self._mutate_runner_state(record_failure)
        except BaseException:  # noqa: BLE001
            pass  # runner state write failed; the failure is still reported below
        self._report_error({**failure, "id": req_id, "series": task.answers, "revision": revision, "error": error})

    def _run_request_worker(self, task: _ValidatedTask, req_id: str, revision: int, key: str) -> bool:
        tracker: Dict[str, int] = {"accepted_answer": False, "already_resolved": False, "report_refused": False}

        def has_answer() -> bool:
            return bool(
                tracker["accepted_answer"]
                or tracker["already_resolved"]
                or self._is_request_resolved(task.answers, req_id)
            )

        # 1. Perform loop while still waiting and attempts remain.
        while not self._closing and not self._closed:
            if self._actor.call(lambda host: host.state) != "open":
                return True
            if has_answer():
                return True
            entry = (self._runner_state.get("requests") or {}).get(req_id)
            attempts_so_far = int(entry["attempts"]) if entry is not None else 0
            lookup_done = bool(entry["lookup_called"]) if entry is not None else False
            prior_refused = bool(entry.get("refused_reports")) if entry is not None else False
            if (
                not self._is_request_waiting(task.answers, req_id)
                or attempts_so_far >= task.attempts
                or lookup_done
                or prior_refused
                or tracker["report_refused"]
            ):
                break
            try:
                def bump_attempt(draft: JsonObject) -> None:
                    item = _ensure_entry(draft, req_id)
                    item["attempts"] += 1

                self._mutate_runner_state(bump_attempt)
            except BaseException:  # noqa: BLE001
                # Could not persist try count; do not invoke task unrecorded or tight-loop.
                with self._cond:
                    self._state_write_failed.add(req_id)
                return False
            if self._closing or self._closed or self._actor.call(lambda host: host.state) != "open":
                return True
            if has_answer():
                return True
            if not self._is_request_waiting(task.answers, req_id):
                break
            refusals_before = tracker.get("refusals", 0)
            tried = self._invoke_with_timeout(
                task,
                req_id,
                revision,
                key,
                "perform" if task.kind == "component" else task.perform,
                tracker,
                require_waiting=True,
                attempt=attempts_so_far + 1,
            )
            if has_answer():
                return True
            self._note_failure(task, req_id, revision, "perform", attempts_so_far + 1, tried, refusals_before, tracker)
            if tracker["report_refused"]:
                break

        if self._closing or self._closed or self._actor.call(lambda host: host.state) != "open":
            return True
        if has_answer():
            return True

        # 2. Give-up path: lookup (at most once) then stop.
        before_lookup = (self._runner_state.get("requests") or {}).get(req_id)
        has_lookup = True if task.kind == "component" else (task.lookup is not None)
        if has_lookup and not (before_lookup is not None and before_lookup.get("lookup_called")):
            try:
                def mark_lookup(draft: JsonObject) -> None:
                    item = _ensure_entry(draft, req_id)
                    item["lookup_called"] = True

                self._mutate_runner_state(mark_lookup)
            except BaseException:  # noqa: BLE001
                with self._cond:
                    self._state_write_failed.add(req_id)
                return False
            if self._closing or self._closed or self._actor.call(lambda host: host.state) != "open":
                return True
            if has_answer():
                return True
            refusals_before = tracker.get("refusals", 0)
            looked = self._invoke_with_timeout(
                task, req_id, revision, key, "lookup" if task.kind == "component" else task.lookup, tracker
            )
            if has_answer():
                return True
            self._note_failure(task, req_id, revision, "lookup", None, looked, refusals_before, tracker)

        if self._closing or self._closed or self._actor.call(lambda host: host.state) != "open":
            return True
        entry_after = (self._runner_state.get("requests") or {}).get(req_id)
        if has_answer() or req_id in self._stopped_requests or (entry_after is not None and entry_after.get("refused_stop")):
            return True

        stop_result: JsonObject = self._actor.call(
            lambda host: host.send(task.stop, {"revision": revision}, agent=self._agent)
        )
        if stop_result.get("accepted"):
            self._stopped_requests.add(req_id)
            if not stop_result.get("durable"):
                self._ensure_durable()
            self._check_signals()
            self._kick_schedule()
        elif stop_result.get("handled") and not stop_result.get("accepted"):
            if not self._is_request_resolved(task.answers, req_id):
                rej = stop_result["rejection"]
                try:
                    def record_refused_stop(draft: JsonObject) -> None:
                        item = _ensure_entry(draft, req_id)
                        item["refused_stop"] = {
                            "origin": rej["origin"],
                            "code": rej["code"],
                            "message": rej["message"],
                        }

                    self._mutate_runner_state(record_refused_stop)
                except BaseException:  # noqa: BLE001
                    pass
        return True

    def _spawn_worker(self, task: _ValidatedTask, req_id: str, revision: int, key: str) -> None:
        with self._cond:
            if req_id in self._active_workers or self._closing or self._closed:
                return

            def worker_main() -> None:
                should_reschedule = True
                try:
                    should_reschedule = self._run_request_worker(task, req_id, revision, key)
                except BaseException:  # noqa: BLE001
                    pass
                finally:
                    kick = False
                    with self._cond:
                        self._active_workers.pop(req_id, None)
                        if should_reschedule and not self._closing and not self._closed:
                            kick = True
                        self._cond.notify_all()
                    if kick:
                        self._kick_schedule()

            thread = threading.Thread(
                target=worker_main, name=f"caveat-worker-{task.answers}-{revision}", daemon=True
            )
            self._active_workers[req_id] = thread
            thread.start()

    def _schedule_pass(self) -> None:
        if self._closing or self._closed:
            return
        self._check_signals()
        if not self._ensure_durable():
            return
        if self._closing or self._closed:
            return

        snapshot: JsonObject = self._actor.call(lambda host: host.snapshot())

        # Case A: Resume or finish any already-started, unanswered, unstopped held revisions.
        for req_id, key in list(self._started_requests.items()):
            with self._cond:
                already_active = req_id in self._active_workers or req_id in self._state_write_failed
            if already_active or req_id in self._stopped_requests:
                continue
            at = req_id.rfind("@")
            if at < 1:
                continue
            series = req_id[:at]
            task = self._task_by_series.get(series)
            if task is None:
                continue
            rev = self._find_revision_in_snapshot(snapshot, series, req_id)
            if rev is None or "outcome" in rev:
                continue
            entry = (self._runner_state.get("requests") or {}).get(req_id)
            if entry is not None and entry.get("refused_stop"):
                continue
            self._spawn_worker(task, req_id, int(rev["ordinal"]), key)

        # Case B: Start any current waiting revision not yet started or start-refused.
        for task in list(self._tasks):
            if self._closing or self._closed:
                return
            waiting_id = self._actor.call(lambda host, s=task.answers: host.waiting_request(s))
            if not waiting_id:
                continue
            with self._cond:
                already_active = waiting_id in self._active_workers
            if waiting_id in self._started_requests or already_active:
                continue
            entry = (self._runner_state.get("requests") or {}).get(waiting_id)
            if entry is not None and entry.get("refused_start"):
                continue
            revision = _parse_revision_ordinal(waiting_id, task.answers)
            if revision is None:
                continue
            try:
                key = str(self._generate_key({"series": task.answers, "revision": revision, "id": waiting_id}))
            except Exception as error:  # noqa: BLE001
                # A key generator that raises skips this request, not the pass; the
                # next accepted send, flush or finished try tries again (D122).
                self._report_error(
                    {"step": "key", "id": waiting_id, "series": task.answers, "revision": revision, "error": error}
                )
                continue
            start_result: JsonObject = self._actor.call(
                lambda host, ev=task.start, rev=revision, k=key: host.send(
                    ev, {"revision": rev, "key": k}, agent=self._agent
                )
            )
            if not start_result.get("handled"):
                continue
            if not start_result.get("accepted"):
                rej = start_result["rejection"]
                try:
                    def record_refused_start(draft: JsonObject, r_id: str = waiting_id, r: JsonObject = rej) -> None:
                        item = _ensure_entry(draft, r_id)
                        item["refused_start"] = {
                            "origin": r["origin"],
                            "code": r["code"],
                            "message": r["message"],
                        }

                    self._mutate_runner_state(record_refused_start)
                except BaseException:  # noqa: BLE001
                    pass
                continue
            self._started_requests[waiting_id] = key
            start_durable = True if start_result.get("durable") else self._ensure_durable()
            if not start_durable or self._closing or self._closed:
                return
            self._spawn_worker(task, waiting_id, revision, key)

    def _kick_schedule(self) -> None:
        with self._cond:
            if not self._started or self._closing or self._closed:
                return
            self._schedule_pending = True
            if self._schedule_running:
                return
            self._schedule_running = True

        def schedule_loop() -> None:
            try:
                while True:
                    with self._cond:
                        if not self._schedule_pending or self._closing or self._closed:
                            return
                        self._schedule_pending = False
                    self._schedule_pass()
            except BaseException:  # noqa: BLE001
                pass
            finally:
                with self._cond:
                    self._schedule_running = False
                    self._cond.notify_all()

        thread = threading.Thread(target=schedule_loop, name="caveat-runner-schedule", daemon=True)
        thread.start()

    def send(
        self,
        event: str,
        payload: Optional[Mapping[str, object]] = None,
        *,
        agent: Optional[str] = None,
    ) -> JsonObject:
        """Send an application event; refuses the runner's agent and every task's agent."""
        self._usable()
        if agent is not None and (not isinstance(agent, str) or not agent):
            raise TypeError("agent must be a non-empty string")
        if not self._started:
            self.start()
        if agent == self._agent:
            durable, seq = self._actor.call(lambda host: (host.durable, host.sequence))
            return {
                "handled": True,
                "accepted": False,
                "durable": durable,
                "rejection": {
                    "origin": "input",
                    "code": "wrong_agent",
                    "message": f"agent {self._agent} is reserved for the runner",
                },
                "sequence": seq,
            }
        if agent is not None and agent in self._task_agents:
            durable, seq = self._actor.call(lambda host: (host.durable, host.sequence))
            return {
                "handled": True,
                "accepted": False,
                "durable": durable,
                "rejection": {
                    "origin": "input",
                    "code": "wrong_agent",
                    "message": f"agent {agent} is reserved for its task",
                },
                "sequence": seq,
            }
        result: JsonObject = self._actor.call(lambda host: host.send(event, payload, agent=agent))
        if result.get("accepted"):
            self._check_signals()
            self._kick_schedule()
        return result

    def flush(self) -> JsonObject:
        self._usable()
        if not self._started:
            self.start()
        with self._cond:
            self._state_write_failed.clear()
        result: JsonObject = self._actor.call(lambda host: host.flush())
        if result.get("durable"):
            self._kick_schedule()
        return result

    def view(self) -> JsonObject:
        self._usable()
        return dict(self._actor.call(lambda host: host.view()))

    def snapshot(self) -> JsonObject:
        self._usable()
        return dict(self._actor.call(lambda host: host.snapshot()))

    def resync(self, client_sequence: Optional[int]) -> JsonObject:
        self._usable()
        if client_sequence is None:
            return {"resync": True, "sequence": self.sequence, "view": self.view()}
        return dict(self._actor.call(lambda host: host.resync(client_sequence)))

    def assessment(self, decision: str) -> JsonObject:
        self._usable()
        try:
            return dict(self._actor.call(lambda host: host.assessment(decision)))
        except BaseException as error:
            raise _wrap_starter_error(error) from None

    def permits(self, decision: str) -> bool:
        self._usable()
        try:
            return bool(self._actor.call(lambda host: host.permits(decision)))
        except BaseException as error:
            raise _wrap_starter_error(error) from None

    def waiting_request(self, series: str) -> Optional[str]:
        self._usable()
        try:
            return self._actor.call(lambda host: host.waiting_request(series))
        except BaseException as error:
            raise _wrap_starter_error(error) from None

    def history(self, decision: str) -> List[JsonObject]:
        self._usable()
        try:
            return list(self._actor.call(lambda host: host.history(decision)))
        except BaseException as error:
            raise _wrap_starter_error(error) from None

    def dependents(self, name: str, *, archive: Optional[Sequence[JsonObject]] = None) -> JsonObject:
        self._usable()
        try:
            return dict(self._actor.call(lambda host: host.dependents(name, archive=archive)))
        except BaseException as error:
            raise _wrap_starter_error(error) from None

    def archive(self) -> List[JsonObject]:
        self._usable()
        return list(self._actor.call(lambda host: host.archive()))

    def explain(self) -> JsonObject:
        """Explain the current ledger by replaying ``events.jsonl`` without tasks."""
        from . import Rejected
        from . import open as open_session

        self._usable()
        if not self.durable:
            flushed = self._actor.call(lambda host: host.flush())
            if not flushed.get("durable"):
                raise RunnerError("store", "cannot explain while the event log has unflushed events")
        lines = self._store.read_log()  # type: ignore[attr-defined]
        sent: List[JsonObject] = []
        archive: List[JsonObject] = []
        # Read as the runner's session reads the program: a store that a
        # release with other defaults began keeps that release's reading.
        defaults = self._actor.call(lambda host: host.defaults)
        with open_session(self._source, defaults=defaults) as session:
            snapshot = session.snapshot()
            for line in lines:
                rec = json.loads(line)
                event_name = rec["event"]
                payload = rec.get("payload") or {}
                agent = rec.get("agent")
                outcome_obj = session.dispatch(event_name, payload, agent=agent)
                if isinstance(outcome_obj, Rejected):
                    outcome: JsonObject = {
                        "schema": "caveat-dispatch/0.1",
                        "outcome": "rejected",
                        "origin": outcome_obj.origin,
                        "code": outcome_obj.code,
                        "message": outcome_obj.message,
                    }
                    entry: JsonObject = {"event": event_name, "payload": payload, "outcome": outcome}
                    if agent is not None:
                        entry["agent"] = agent
                    sent.append(entry)
                else:
                    after = outcome_obj.snapshot
                    snapshot = after
                    archive.extend(session.drain_archive())
                    entry = {
                        "event": event_name,
                        "payload": payload,
                        "outcome": {"schema": "caveat-dispatch/0.1", "outcome": "accepted"},
                        "sequence": after["sequence"],
                        "effects": after["effects"],
                    }
                    if agent is not None:
                        entry["agent"] = agent
                    sent.append(entry)
        return compute_explain(snapshot, sent, archive=archive)

    def needs_attention(self) -> Tuple[JsonObject, ...]:
        """Requests requiring human settlement (stopped, start_refused or stop_refused)."""
        self._usable()
        snapshot = self._actor.call(lambda host: host.snapshot())
        items: List[JsonObject] = []
        requests_map = self._runner_state.get("requests") or {}
        for task in self._tasks:
            series_obj = (snapshot.get("decision_series") or {}).get(task.answers)
            if not series_obj:
                continue
            waiting_id = self._actor.call(lambda host, s=task.answers: host.waiting_request(s))
            for rev in series_obj.get("revisions") or []:
                if "outcome" in rev:
                    continue
                req_id = rev["id"]
                entry = requests_map.get(req_id)
                waiting = waiting_id == req_id
                if req_id in self._stopped_requests:
                    items.append(
                        {
                            "id": req_id,
                            "series": task.answers,
                            "revision": int(rev["ordinal"]),
                            "reason": "stopped",
                            "key": self._started_requests.get(req_id),
                            "waiting": waiting,
                            "refused_reports": _deep_clone(entry.get("refused_reports", [])) if entry else [],
                            "failures": _deep_clone(entry.get("failures", [])) if entry else [],
                        }
                    )
                elif entry is not None and entry.get("refused_stop"):
                    items.append(
                        {
                            "id": req_id,
                            "series": task.answers,
                            "revision": int(rev["ordinal"]),
                            "reason": "stop_refused",
                            "key": self._started_requests.get(req_id),
                            "waiting": waiting,
                            "refused_stop": dict(entry["refused_stop"]),
                            "refused_reports": _deep_clone(entry.get("refused_reports", [])),
                            "failures": _deep_clone(entry.get("failures", [])),
                        }
                    )
                elif entry is not None and entry.get("refused_start") and waiting:
                    items.append(
                        {
                            "id": req_id,
                            "series": task.answers,
                            "revision": int(rev["ordinal"]),
                            "reason": "start_refused",
                            "key": None,
                            "waiting": True,
                            "refused_start": dict(entry["refused_start"]),
                            "refused_reports": [],
                            "failures": _deep_clone(entry.get("failures", [])),
                        }
                    )
        return tuple(items)

    def idle(self, timeout: Optional[float] = None) -> bool:
        """Wait until all triggered starts, tries, lookups and stops have settled.

        Returns ``True`` once they have (or the runner is closing). ``timeout``
        bounds the whole wait in seconds: ``False`` means it passed first and
        work is still running (D124).
        """
        if not self._closed and not self._closing and not self._started:
            self.start()
        with self._cond:
            return self._cond.wait_for(
                lambda: bool(
                    self._closing
                    or self._closed
                    or not (self._schedule_running or self._schedule_pending or self._active_workers)
                ),
                timeout,
            )

    def close(self) -> None:
        """Abort active tries, wait for workers to unwind, and release ``store.lock``."""
        with self._cond:
            if self._closed:
                return
            self._closing = True
            self._schedule_pending = False
            self._close_event.set()
            signals = [sig for sig_set in self._running_signals.values() for sig in sig_set]
            closers = list(self._open_report_closers)
            self._cond.notify_all()
        for closer in closers:
            closer()
        for sig in signals:
            sig.set()
        with self._cond:
            for _ in range(100):
                if not self._schedule_running and not self._active_workers:
                    break
                self._cond.wait(timeout=0.05)
        with self._cond:
            threads = list(self._active_workers.values())
        for thread in threads:
            thread.join(timeout=2.0)
        with self._state_write_lock:
            pass
        self._closed = True
        for task in self._tasks:
            if task.prepared is not None and callable(getattr(task.prepared, "dispose", None)):
                try:
                    task.prepared.dispose()
                except BaseException:  # noqa: BLE001
                    pass
        self._actor.stop()


def open_runner(
    source: str,
    store: StoreInput,
    *,
    agent: str,
    tasks: Optional[Iterable[Mapping[str, Any]]] = None,
    generate_key: Optional[KeyGenerator] = None,
    module_bindings: Optional[Literal["scoped", "legacy-hold-capture"]] = None,
    flush_retry_delay: float = _DEFAULT_FLUSH_RETRY_S,
    box: Any = None,
    protected_paths: Optional[Mapping[str, Any]] = None,
    record_try_inputs: bool = False,
    record_try_error_messages: bool = False,
    on_error: Optional[ErrorHandler] = None,
    defaults: Optional[Literal[1, 2]] = None,
) -> Runner:
    """Open a Caveat task runner on ``store`` with the event log and single-writer lock.

    Pass ``tasks=[...]`` to validate and begin scheduling immediately, or omit
    ``tasks`` to register handlers via ``@runner.task(...)`` / ``runner.component_task(...)``.

    ``defaults`` names the defaults an empty store's session is opened under,
    as ``open`` takes it (``1`` or ``2``; spec/caveat-defaults-0.1.md). A
    session resumed from the store's checkpoint keeps the defaults it has.
    """
    from . import _asked_defaults, interface

    if not isinstance(source, str):
        raise TypeError("source must be text (str)")
    if store is None:
        raise TypeError("store is required")
    asked_defaults = _asked_defaults(defaults)
    if generate_key is not None and not callable(generate_key):
        raise TypeError("generate_key must be callable")
    if on_error is not None and not callable(on_error):
        raise TypeError("on_error must be callable")
    if not isinstance(record_try_inputs, bool):
        raise RunnerError("config", "record_try_inputs must be a bool")
    if not isinstance(record_try_error_messages, bool):
        raise RunnerError("config", "record_try_error_messages must be a bool")
    if record_try_error_messages and not record_try_inputs:
        raise RunnerError("config", "record_try_error_messages requires record_try_inputs=True")
    if (
        not isinstance(flush_retry_delay, (int, float))
        or isinstance(flush_retry_delay, bool)
        or not math.isfinite(flush_retry_delay)
        or flush_retry_delay < 0
    ):
        raise TypeError("flush_retry_delay must be a non-negative finite number")
    if box is not None and not callable(getattr(box, "prepare_task", None)):
        raise RunnerError("config", "box must be a TaskBox created by create_wasmtime_box")
    if protected_paths is not None and not isinstance(protected_paths, Mapping):
        raise RunnerError("config", "protected_paths must be a mapping")

    resolved = resolve_store(store)
    required_methods = ("read_log", "append_log", "acquire_lock", "read_runner_state", "write_runner_state")
    if not all(callable(getattr(resolved, name, None)) for name in required_methods):
        raise RunnerError(
            "store",
            "this store does not support the task runner "
            "(missing read_log, append_log, acquire_lock, read_runner_state or write_runner_state)",
        )
    if record_try_inputs and not callable(getattr(resolved, "append_try_input", None)):
        raise RunnerError("store", "this store does not support record_try_inputs (missing append_try_input)")

    iface = interface(source)
    iface_index = _InterfaceIndex(iface, agent)
    validated: List[_ValidatedTask] = []
    if tasks is not None:
        if isinstance(tasks, (str, bytes)) or not isinstance(tasks, Iterable):
            raise RunnerError("config", "tasks must be a sequence of task definitions")
        for index, raw in enumerate(tasks):
            if not isinstance(raw, Mapping):
                raise RunnerError("config", f"tasks[{index}] must be a mapping")
            validated.append(
                iface_index.validate_task(
                    agent=raw.get("agent"),
                    answers=raw.get("answers"),
                    start=raw.get("start"),
                    stop=raw.get("stop"),
                    attempts=raw.get("attempts", _DEFAULT_ATTEMPTS),
                    timeout=raw.get("timeout", _DEFAULT_TIMEOUT_S),
                    perform=raw.get("perform"),
                    lookup=raw.get("lookup"),
                    component=raw.get("component"),
                    grant=raw.get("grant"),
                    has_box=box is not None,
                    label=f"tasks[{index}]",
                )
            )

    # Prepare and validate every boxed WebAssembly component and grant BEFORE
    # opening, locking or writing the store.
    store_dir = getattr(resolved, "directory", None)
    all_component_paths: List[Any] = [
        t.component
        for t in validated
        if t.kind == "component" and (isinstance(t.component, str) or hasattr(t.component, "__fspath__"))
    ]
    merged_protected: Dict[str, Any] = {
        "store": str(store_dir) if store_dir is not None else ((protected_paths or {}).get("store")),
        "program": (protected_paths or {}).get("program"),
        "tasks": (protected_paths or {}).get("tasks"),
        "components": all_component_paths + list((protected_paths or {}).get("components") or ()),
        "extra": list((protected_paths or {}).get("extra") or ()),
    }

    prepared_list: List[Any] = []

    def _dispose_prepared() -> None:
        for item in prepared_list:
            if callable(getattr(item, "dispose", None)):
                try:
                    item.dispose()
                except BaseException:  # noqa: BLE001
                    pass

    try:
        for task in validated:
            if task.kind == "component":
                prepared = box.prepare_task(
                    agent=task.agent,
                    answers=task.answers,
                    component=task.component,
                    grant=task.grant,
                    protected_paths=merged_protected,
                )
                task.prepared = prepared
                prepared_list.append(prepared)
    except BaseException:
        _dispose_prepared()
        raise

    try:
        return Runner(
            source=source,
            store=resolved,
            agent=agent,
            iface_index=iface_index,
            initial_tasks=validated,
            generate_key=_default_generate_key if generate_key is None else generate_key,
            module_bindings=module_bindings,
            flush_retry_delay=float(flush_retry_delay),
            autostart=tasks is not None,
            box=box,
            protected_paths=merged_protected,
            record_try_inputs=record_try_inputs,
            record_try_error_messages=record_try_error_messages,
            on_error=on_error,
            defaults=asked_defaults,
        )
    except BaseException:
        _dispose_prepared()
        raise


# ------------------------------------------------------------------ line protocol for `python -m caveat_lang run`

_RUN_FIELDS: Dict[str, Tuple[str, ...]] = {
    "dispatch": ("event", "payload", "agent", "snapshot", "view"),
    "view": (),
    "snapshot": (),
    "explain": (),
    "dependents": ("of",),
    "undoList": (),
    "needsAttention": (),
    "idle": (),
    "close": (),
}


class _RunRequestError(Exception):
    def __init__(self, message: str, req_id: Any = None) -> None:
        super().__init__(message)
        self.req_id = req_id


def _parse_run_request(line: str) -> JsonObject:
    try:
        request = json.loads(line)
    except ValueError as error:
        raise _RunRequestError(f"not JSON: {error}") from None
    if not isinstance(request, dict):
        raise _RunRequestError("a request must be a JSON object")
    req_id = request.get("id", None)
    op = request.get("op")
    if op == "restore":
        raise _RunRequestError(
            "restore is not allowed in caveat run; a restore would replace the record without matching event-log entries",
            req_id,
        )
    if op == "drainArchive":
        raise _RunRequestError(
            "drainArchive is not allowed in caveat run; the store already retains the archive",
            req_id,
        )
    if not isinstance(op, str) or op not in _RUN_FIELDS:
        raise _RunRequestError(f'"op" must be one of {", ".join(_RUN_FIELDS)}', req_id)
    allowed = _RUN_FIELDS[op]
    for key in request:
        if key not in ("id", "op") and key not in allowed:
            raise _RunRequestError(f"{op} has no field {key}", req_id)
    return request


def _wire_attention(item: JsonObject) -> JsonObject:
    out: JsonObject = {
        "id": item["id"],
        "series": item["series"],
        "revision": item["revision"],
        "reason": item["reason"],
        "key": item["key"],
        "waiting": item["waiting"],
    }
    if "refused_start" in item:
        out["refusedStart"] = item["refused_start"]
    if "refused_stop" in item:
        out["refusedStop"] = item["refused_stop"]
    out["refusedReports"] = item["refused_reports"]
    out["failures"] = item["failures"]
    return out


class RunServer:
    """Line-protocol adapter around a ``Runner`` for ``python -m caveat_lang run``."""

    def __init__(
        self,
        runner: Runner,
        *,
        program: Optional[str] = None,
        store_path: Optional[str] = None,
        runtime: Optional[Mapping[str, Any]] = None,
    ) -> None:
        self._runner = runner
        self.ready: JsonObject = {
            "schema": RUN_SCHEMA,
            "ready": True,
            "program": program,
            "agent": runner.agent,
            "tasks": [
                {"agent": t.agent, "answers": t.answers, "start": t.start, "stop": t.stop}
                for t in runner.tasks
            ],
            "store": {"path": store_path},
            "runtime": dict(runtime or {}),
        }

    def _run_op(self, request: JsonObject) -> JsonObject:
        op = request["op"]
        if op == "dispatch":
            event = request.get("event")
            if not isinstance(event, str) or not event:
                raise _RunRequestError('dispatch needs an "event" name', request.get("id"))
            payload = request.get("payload", {})
            if "payload" in request and not isinstance(payload, dict):
                raise _RunRequestError('"payload" must be an object', request.get("id"))
            if "snapshot" in request and not isinstance(request["snapshot"], bool):
                raise _RunRequestError('"snapshot" must be true or false', request.get("id"))
            if "view" in request and not isinstance(request["view"], bool):
                raise _RunRequestError('"view" must be true or false', request.get("id"))
            agent = request.get("agent")
            if "agent" in request and (not isinstance(agent, str) or not agent):
                raise _RunRequestError('"agent" must be a non-empty string', request.get("id"))
            sent = self._runner.send(event, payload, agent=agent)
            if not sent.get("handled"):
                err = sent["error"]
                if err.get("kind") == "payload":
                    raise _RunRequestError(str(err["message"]), request.get("id"))
                raise RunnerError(err.get("kind", "fatal"), str(err["message"]))
            if not sent.get("accepted"):
                rej = sent["rejection"]
                return {
                    "outcome": "rejected",
                    "origin": rej["origin"],
                    "code": rej["code"],
                    "message": rej["message"],
                    "sequence": sent["sequence"],
                }
            reply: JsonObject = {
                "outcome": "accepted",
                "durable": sent["durable"],
                "archived": sent["archived"],
                "sequence": sent["sequence"],
            }
            if "store_error" in sent:
                reply["storeError"] = sent["store_error"]
            if request.get("snapshot"):
                reply["snapshot"] = self._runner.snapshot()
            if request.get("view"):
                reply["view"] = sent["view"]
            return reply
        if op == "view":
            return {"view": self._runner.view()}
        if op == "snapshot":
            return {"snapshot": self._runner.snapshot()}
        if op == "explain":
            return {"report": self._runner.explain()}
        if op == "dependents":
            of = request.get("of")
            if not isinstance(of, str) or not of:
                raise _RunRequestError('dependents needs "of", a name', request.get("id"))
            archive = self._runner.archive()
            try:
                return {"report": self._runner.dependents(of, archive=archive)}
            except RunnerError as error:
                if error.kind == "unknown":
                    raise _RunRequestError(str(error), request.get("id")) from None
                raise
        # Every held revision resting on withdrawn evidence
        # (spec/caveat-untrusted-sources-0.1.md, section 3). Reads the snapshot only.
        if op == "undoList":
            return {"report": compute_undo_list(self._runner.snapshot())}
        if op == "needsAttention":
            return {"requests": [_wire_attention(item) for item in self._runner.needs_attention()]}
        if op == "idle":
            self._runner.idle()
            return {"sequence": self._runner.sequence}
        self._runner.close()
        return {}

    def handle(self, line: str) -> JsonObject:
        """Handle one JSON request line; returns ``{response, exit, changed}``."""
        from . import CaveatError

        req_id: Any = None
        try:
            request = _parse_run_request(line)
            req_id = request.get("id", None)
            result = self._run_op(request)
            changed = request["op"] == "dispatch" and result.get("outcome") == "accepted"
            exit_code = 0 if request["op"] == "close" else None
            return {"response": {"id": req_id, "ok": True, **result}, "exit": exit_code, "changed": changed}
        except _RunRequestError as error:
            return {
                "response": {
                    "id": error.req_id if error.req_id is not None else req_id,
                    "ok": False,
                    "error": {"kind": "request", "message": str(error)},
                },
                "exit": None,
                "changed": False,
            }
        except BaseException as error:  # noqa: BLE001
            kind = error.kind if isinstance(error, CaveatError) else "fatal"
            return {
                "response": {
                    "id": req_id,
                    "ok": False,
                    "error": {"kind": kind, "message": str(error)},
                },
                "exit": 1,
                "changed": False,
            }

    def close(self) -> None:
        self._runner.close()


def create_run_server(
    runner: Runner,
    *,
    program: Optional[str] = None,
    store_path: Optional[str] = None,
    runtime: Optional[Mapping[str, Any]] = None,
) -> RunServer:
    """Create a ``caveat-run/0.1`` line-protocol adapter around ``runner``."""
    if not isinstance(runner, Runner):
        raise TypeError("runner must be a Runner")
    return RunServer(runner, program=program, store_path=store_path, runtime=runtime)
