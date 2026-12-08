from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, Callable, Dict, Optional, Protocol, Sequence

if TYPE_CHECKING:
    from grant_disbursement_types import (
        AgentName,
        DecisionName,
        DisbursementSentPayload,
    )


class TaskGround(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def note(self) -> Optional[str]: ...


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
        self,
        *,
        agent: str,
        answers: str,
        start: str,
        stop: str,
    ) -> TaskDecorator: ...


agent: AgentName = "runner"

_MIN_AMOUNT = 10
_MAX_AMOUNT = 5000


def _parse_amount(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(
            f"grant amount must be a finite whole number in {_MIN_AMOUNT}..{_MAX_AMOUNT}, got {value!r}"
        )
    if isinstance(value, int):
        amount = value
    else:
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError(
                f"grant amount must be a finite whole number in {_MIN_AMOUNT}..{_MAX_AMOUNT}, got {value!r}"
            )
        amount = int(value)
    if amount < _MIN_AMOUNT or amount > _MAX_AMOUNT:
        raise ValueError(
            f"grant amount must be in {_MIN_AMOUNT}..{_MAX_AMOUNT}, got {value!r}"
        )
    return amount


def register(runner: Runner) -> None:
    task_agent: AgentName = "treasury"
    decision: DecisionName = "grant"

    @runner.task(
        agent=task_agent,
        answers=decision,
        start="disbursement_started",
        stop="disbursement_stopped",
    )
    def perform(request: TaskRequest, report: ReportFn) -> None:
        amount = _parse_amount(request.value)
        if not request.waiting():
            raise RuntimeError("request is no longer waiting")
        payload: DisbursementSentPayload = {
            "revision": request.revision,
            "amount": amount,
            "voucher": f"voucher-{amount}",
        }
        fields: Dict[str, Any] = {
            key: value for key, value in payload.items() if key != "revision"
        }
        report("disbursement_sent", fields)

    @perform.lookup
    def lookup(request: TaskRequest, report: ReportFn) -> None:
        raise RuntimeError("no lookup")
