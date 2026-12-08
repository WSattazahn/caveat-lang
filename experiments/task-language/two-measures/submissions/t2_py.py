from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, Callable, Dict, Protocol, Sequence

if TYPE_CHECKING:
    from tier_audit_types import AgentName, AuditScoredPayload, DecisionName


class TaskGround(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def note(self) -> str | None: ...


class TaskRequest(Protocol):
    @property
    def revision(self) -> int: ...
    @property
    def key(self) -> str: ...
    @property
    def value(self) -> float: ...
    @property
    def grounds(self) -> Sequence[TaskGround]: ...
    def waiting(self) -> bool: ...


ReportFn = Callable[[str, Dict[str, Any]], Any]
TaskFn = Callable[[TaskRequest, ReportFn], None]


class RegisteredTask(Protocol):
    def lookup(self, fn: TaskFn) -> object: ...


class TaskDecorator(Protocol):
    def __call__(self, fn: TaskFn) -> RegisteredTask: ...


class Runner(Protocol):
    def task(
        self, *, agent: str, answers: str, start: str, stop: str
    ) -> TaskDecorator: ...


agent: AgentName = "runner"


def _parse_tier(value: object) -> int:
    if isinstance(value, bool):
        raise ValueError("tier must be a finite whole number in 1..2")
    if isinstance(value, int):
        tier = int(value)
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError("tier must be a finite whole number in 1..2")
        tier = int(value)
    else:
        raise ValueError("tier must be a finite whole number in 1..2")
    if tier < 1 or tier > 2:
        raise ValueError("tier must be a finite whole number in 1..2")
    return tier


def register(runner: Runner) -> None:
    task_agent: AgentName = "auditor"
    answers: DecisionName = "audit"

    @runner.task(
        agent=task_agent,
        answers=answers,
        start="audit_started",
        stop="audit_stopped",
    )
    def perform(request: TaskRequest, report: ReportFn) -> None:
        tier = _parse_tier(request.value)
        if not request.waiting():
            raise RuntimeError("request is no longer waiting")
        scored: AuditScoredPayload = {
            "revision": request.revision,
            "risk_score": 15 if tier == 1 else 85,
            "tag": f"tier-{tier}",
        }
        payload: Dict[str, Any] = {
            key: value for key, value in scored.items() if key != "revision"
        }
        report("audit_scored", payload)

    @perform.lookup
    def lookup(request: TaskRequest, report: ReportFn) -> None:
        raise RuntimeError("no lookup")
