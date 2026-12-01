"""Handing a session from one agent to another (mirror of kit/lib/handoff.mjs).

``scope_session`` gives an agent a session handle that refuses every event
outside its allowed list and records the accepted events it sent;
``replay_onto`` sends one agent's accepted events to another session and
reports each one that no longer applies. Neither changes what the program
means.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, Callable, List, Optional, Tuple, TypeVar, Union

from ._json import format_payload

if TYPE_CHECKING:
    from . import (
        Accepted,
        AcceptedDelta,
        AcceptedView,
        JsonObject,
        Payload,
        Rejected,
        Session,
        SessionState,
        ViewField,
        ViewSchema,
    )

_Outcome = TypeVar("_Outcome")


def _copy_payload(payload: Optional[Payload]) -> JsonObject:
    """Validate and clone a payload through the same JSON encoding Session uses."""
    from . import PayloadError

    raw = {} if payload is None else payload
    if not isinstance(raw, Mapping):
        raise PayloadError("payload must be a mapping")
    parsed = json.loads(format_payload(raw, PayloadError))
    if not isinstance(parsed, dict):
        raise PayloadError("payload must be a JSON object")
    return parsed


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


class ScopedSession:
    """A session restricted to one list of event names and optional agent."""

    def __init__(self, session: Session, events: Iterable[str], *, agent: Optional[str] = None) -> None:
        if not hasattr(session, "dispatch") or not callable(session.dispatch):
            raise TypeError("session must be a Session")
        if agent is not None and (not isinstance(agent, str) or not agent):
            raise TypeError("agent must be a non-empty string")
        self._session = session
        self._events = _event_list(events)
        self._allowed = frozenset(self._events)
        self._agent = agent
        self._accepted: List[Tuple[str, JsonObject]] = []

    @property
    def events(self) -> Tuple[str, ...]:
        return self._events

    @property
    def agent(self) -> Optional[str]:
        return self._agent

    @property
    def state(self) -> SessionState:
        return self._session.state

    @property
    def accepted(self) -> List[JsonObject]:
        """Fresh copy of the events this scope sent that were accepted, in order."""
        out: List[JsonObject] = []
        for event_name, payload in self._accepted:
            cloned: JsonObject = json.loads(json.dumps(payload, ensure_ascii=False))
            entry: JsonObject = {"event": event_name, "payload": cloned}
            if self._agent is not None:
                entry["agent"] = self._agent
            out.append(entry)
        return out

    def _effective_agent(self, agent: Optional[str]) -> Optional[str]:
        if agent is not None and agent != self._agent:
            if self._agent is None:
                raise ValueError("this scope sends as no agent")
            raise ValueError(f"this scope sends as {self._agent}")
        return self._agent

    def _run(
        self,
        event: str,
        payload: Optional[Payload],
        send: Callable[[], Union[_Outcome, Rejected]],
    ) -> Union[_Outcome, Rejected]:
        from . import Rejected

        if not isinstance(event, str) or not event:
            raise ValueError("event must be a non-empty string")
        sent = _copy_payload(payload)
        if event not in self._allowed:
            return Rejected(
                origin="input",
                code="unknown_event",
                message=f"{event} is not one of this session's events: {', '.join(self._events)}",
            )
        outcome = send()
        if not isinstance(outcome, Rejected):
            self._accepted.append((event, sent))
        return outcome

    def dispatch(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        agent: Optional[str] = None,
    ) -> Union[Accepted, Rejected]:
        sender = self._effective_agent(agent)
        return self._run(event, payload, lambda: self._session.dispatch(event, payload, agent=sender))

    def dispatch_view(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        fields: Optional[Iterable[ViewField]] = None,
        agent: Optional[str] = None,
    ) -> Union[AcceptedView, Rejected]:
        sender = self._effective_agent(agent)
        return self._run(
            event,
            payload,
            lambda: self._session.dispatch_view(event, payload, fields=fields, agent=sender),
        )

    def dispatch_view_delta(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        agent: Optional[str] = None,
    ) -> Union[AcceptedDelta, Rejected]:
        sender = self._effective_agent(agent)
        return self._run(
            event,
            payload,
            lambda: self._session.dispatch_view_delta(event, payload, agent=sender),
        )

    def what_if(
        self,
        event: str,
        payload: Optional[Payload] = None,
        *,
        fields: Optional[Iterable[ViewField]] = None,
        agent: Optional[str] = None,
    ) -> Union[AcceptedView, Rejected]:
        from . import Rejected

        sender = self._effective_agent(agent)
        if not isinstance(event, str) or not event:
            raise ValueError("event must be a non-empty string")
        _copy_payload(payload)
        if event not in self._allowed:
            return Rejected(
                origin="input",
                code="unknown_event",
                message=f"{event} is not one of this session's events: {', '.join(self._events)}",
            )
        return self._session.what_if(event, payload, fields=fields, agent=sender)

    def snapshot(self) -> JsonObject:
        return self._session.snapshot()

    def snapshot_text(self) -> str:
        return self._session.snapshot_text()

    def view(self, schema: ViewSchema = "0.1") -> JsonObject:
        return self._session.view(schema=schema)

    def view_text(self, schema: ViewSchema = "0.1") -> str:
        return self._session.view_text(schema=schema)

    def save(self, *, compact: bool = False, positional: bool = False) -> str:
        return self._session.save(compact=compact, positional=positional)


def scope_session(session: Session, events: Iterable[str], *, agent: Optional[str] = None) -> ScopedSession:
    """A session for one agent: only ``events`` may be sent through it."""
    return ScopedSession(session, events, agent=agent)


def replay_onto(session: Session, events: Sequence[Mapping[str, Any]]) -> JsonObject:
    """Send each event to ``session`` in order and report accepted and conflicting entries."""
    from . import DISPATCH_SCHEMA, Rejected

    if isinstance(events, (str, bytes)) or not isinstance(events, Sequence):
        raise TypeError("events must be a sequence of {'event': ..., 'payload': ...} mappings")
    accepted: List[JsonObject] = []
    conflicts: List[JsonObject] = []
    for index, entry in enumerate(events):
        if not isinstance(entry, Mapping) or not isinstance(entry.get("event"), str):
            raise TypeError(f"events[{index}] must be a mapping with a string 'event'")
        event_name = entry["event"]
        raw_payload = entry.get("payload")
        payload = {} if raw_payload is None else raw_payload
        agent = entry.get("agent")
        if agent is not None and (not isinstance(agent, str) or not agent):
            raise TypeError(f"events[{index}].agent must be a non-empty string")
        sent_payload = _copy_payload(payload)
        outcome = session.dispatch(event_name, payload, agent=agent)
        sent: JsonObject = {"event": event_name, "payload": sent_payload}
        if agent is not None:
            sent["agent"] = agent
        if isinstance(outcome, Rejected):
            conflicts.append(
                {
                    "index": index,
                    **sent,
                    "outcome": {
                        "schema": DISPATCH_SCHEMA,
                        "outcome": "rejected",
                        "origin": outcome.origin,
                        "code": outcome.code,
                        "message": outcome.message,
                    },
                }
            )
        else:
            accepted.append(sent)
    return {"accepted": accepted, "conflicts": conflicts}
