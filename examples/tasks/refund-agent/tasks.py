"""Python task module for examples/tasks/refund-agent/refund.cav.

Usable directly with:
    python -m caveat_lang run --tasks examples/tasks/refund-agent/tasks.py \
        --store /tmp/refund-store examples/tasks/refund-agent/refund.cav
"""

from __future__ import annotations

import math
import threading
from typing import Any, Callable, Dict, Optional

import caveat_lang as caveat

agent = "runner"


class MockPayments:
    """In-memory idempotent payment provider keyed by request.key."""

    def __init__(
        self,
        *,
        should_timeout: Optional[Callable[[Dict[str, Any]], bool]] = None,
        should_decline: Optional[Callable[[Dict[str, Any]], bool]] = None,
        record_on_timeout: bool = False,
    ) -> None:
        self._should_timeout = should_timeout or (lambda _ctx: False)
        self._should_decline = should_decline or (lambda _ctx: False)
        self._record_on_timeout = record_on_timeout
        self._lock = threading.Lock()
        self._by_key: Dict[str, Dict[str, Any]] = {}
        self.calls: int = 0

    @property
    def by_key(self) -> Dict[str, Dict[str, Any]]:
        """A detached inspection copy; callers cannot change provider records."""
        with self._lock:
            return {key: dict(record) for key, record in self._by_key.items()}

    def refund(
        self,
        *,
        order: str,
        amount: float,
        idempotency_key: str,
        signal: threading.Event,
    ) -> Dict[str, Any]:
        with self._lock:
            self.calls += 1
            attempt = self.calls
            if idempotency_key in self._by_key:
                return dict(self._by_key[idempotency_key])
        ctx = {"order": order, "amount": amount, "idempotency_key": idempotency_key, "attempt": attempt}
        if self._should_timeout(ctx):
            if self._record_on_timeout:
                with self._lock:
                    self._by_key[idempotency_key] = {
                        "paid": True,
                        "declined": False,
                        "id": f"re_{idempotency_key}",
                        "order": order,
                        "amount": amount,
                    }
            signal.wait(timeout=5.0)
            raise TimeoutError("payment provider timed out")
        declined = bool(self._should_decline(ctx))
        result = (
            {"paid": False, "declined": True, "id": None, "order": order, "amount": amount}
            if declined
            else {"paid": True, "declined": False, "id": f"re_{idempotency_key}", "order": order, "amount": amount}
        )
        with self._lock:
            self._by_key[idempotency_key] = result
        return dict(result)

    def find_by_key(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            record = self._by_key.get(idempotency_key)
            return dict(record) if record is not None else None


_RECORD_MISMATCH = "Payment provider record does not match this refund report."


def _refund_order(request: caveat.TaskRequest) -> str:
    tickets = [ground for ground in request.grounds if ground.name.startswith("tickets@")]
    if len(tickets) != 1 or not isinstance(tickets[0].note, str) or not tickets[0].note.strip():
        raise ValueError(_RECORD_MISMATCH)
    return tickets[0].note


def _checked_record(value: Any, order: str) -> Dict[str, Any]:
    if not isinstance(value, dict) or not {"paid", "declined", "id", "order", "amount"} <= value.keys():
        raise ValueError(_RECORD_MISMATCH)
    # Copy before the next provider call. The required fields are primitives,
    # and a later lookup must not be able to mutate this proposed result.
    record = dict(value)
    amount = record["amount"]
    try:
        finite_amount = isinstance(amount, (int, float)) and not isinstance(amount, bool) and math.isfinite(amount)
    except OverflowError:
        finite_amount = False
    paid = record["paid"] is True and record["declined"] is False
    declined = record["paid"] is False and record["declined"] is True
    valid_id = (
        isinstance(record["id"], str) and bool(record["id"].strip())
        if paid else record["id"] is None
    )
    if not finite_amount or not isinstance(record["order"], str) or record["order"] != order or not (paid or declined) or not valid_id:
        raise ValueError(_RECORD_MISMATCH)
    return record


def _report_record(record: Dict[str, Any], request: caveat.TaskRequest, report: Any) -> None:
    if record["declined"]:
        # A failure report has no amount field for the Caveat program to check.
        if record["amount"] != request.value:
            raise ValueError(_RECORD_MISMATCH)
        report("refund_failed", {})
        return
    # The existing Caveat policy checks this provider amount against approval.
    report("refunded", {"receipt": record["id"], "amount": record["amount"]})


def register_refund_tasks(
    runner: caveat.Runner,
    payments: MockPayments,
    *,
    attempts: int = 2,
    timeout: float = 5.0,
) -> None:
    @runner.task(
        agent="payments",
        answers="refund",
        start="refund_started",
        stop="refund_stopped",
        attempts=attempts,
        timeout=timeout,
    )
    def pay(request: caveat.TaskRequest, report: Any) -> None:
        if not request.waiting():
            return
        order = _refund_order(request)
        result = _checked_record(payments.refund(
            order=order,
            amount=request.value,
            idempotency_key=request.key,
            signal=request.signal,
        ), order)
        # The host trusts this by-key provider read, not an assertion supplied
        # by the task's response. The runner owns request.key.
        found = _checked_record(payments.find_by_key(request.key), order)
        if any(result[field] != found[field] for field in ("paid", "declined", "id", "order", "amount")):
            raise ValueError(_RECORD_MISMATCH)
        _report_record(result, request, report)

    @pay.lookup
    def find(request: caveat.TaskRequest, report: Any) -> None:
        found = payments.find_by_key(request.key)
        if found is not None:
            _report_record(_checked_record(found, _refund_order(request)), request, report)


def register(runner: caveat.Runner) -> None:
    """Default CLI entry point for `python -m caveat_lang run --tasks ...`."""
    register_refund_tasks(runner, MockPayments())
