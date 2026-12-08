from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Protocol, Sequence

if TYPE_CHECKING:
    from policy_snapshot_types import AgentName, DecisionName, PolicyCheckedPayload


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
TaskHandler = Callable[[TaskRequest, ReportFn], None]


class RegisteredTask(Protocol):
    def lookup(self, fn: TaskHandler) -> object: ...


class TaskDecorator(Protocol):
    def __call__(self, fn: TaskHandler) -> RegisteredTask: ...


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

_TASK_AGENT: AgentName = "checker"
_TASK_DECISION: DecisionName = "check"
_START_EVENT = "check_started"
_STOP_EVENT = "check_stopped"
_REPORT_EVENT = "policy_checked"


def _confidence_for_classification(classification: float) -> int:
    if isinstance(classification, bool):
        raise ValueError(f"unsupported classification: {classification!r}")
    if classification == 1:
        return 90
    if classification == 2:
        return 10
    raise ValueError(f"unsupported classification: {classification!r}")


def _unique_doc_snapshot(grounds: Sequence[TaskGround]) -> str:
    snapshots: List[str] = []
    for ground in grounds:
        if not ground.name.startswith("docs@"):
            continue
        note = ground.note
        if isinstance(note, str) and note.strip() != "":
            snapshots.append(note)
    if not snapshots:
        raise ValueError("missing docs@* ground with a non-empty note")
    if len(snapshots) > 1:
        raise ValueError("ambiguous docs@* grounds with non-empty notes")
    return snapshots[0]


def _policy_checked_payload(*, confidence: int, snapshot: str) -> Dict[str, Any]:
    full_payload: PolicyCheckedPayload = {
        "revision": 1,
        "confidence": confidence,
        "snapshot": snapshot,
    }
    return {
        key: value
        for key, value in full_payload.items()
        if key != "revision"
    }


def register(runner: Runner) -> None:
    @runner.task(
        agent=_TASK_AGENT,
        answers=_TASK_DECISION,
        start=_START_EVENT,
        stop=_STOP_EVENT,
    )
    def perform(request: TaskRequest, report: ReportFn) -> None:
        if not request.waiting():
            raise RuntimeError("request is no longer waiting")
        confidence = _confidence_for_classification(request.value)
        snapshot = _unique_doc_snapshot(request.grounds)
        report(
            _REPORT_EVENT,
            _policy_checked_payload(confidence=confidence, snapshot=snapshot),
        )

    @perform.lookup
    def lookup(request: TaskRequest, report: ReportFn) -> None:
        raise RuntimeError("no lookup")
