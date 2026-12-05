"""Python task module for examples/tasks/refund-agent/refund.cav.

Usable directly with:
    python -m caveat_lang run --tasks examples/tasks/refund-agent/tasks.py \
        --store /tmp/refund-store examples/tasks/refund-agent/refund.cav
"""

from __future__ import annotations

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
        self.by_key: Dict[str, Dict[str, Any]] = {}
        self.calls: int = 0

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
            if idempotency_key in self.by_key:
                return self.by_key[idempotency_key]
        ctx = {"order": order, "amount": amount, "idempotency_key": idempotency_key, "attempt": attempt}
        if self._should_timeout(ctx):
            if self._record_on_timeout:
                with self._lock:
                    self.by_key[idempotency_key] = {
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
            self.by_key[idempotency_key] = result
        return result

    def find_by_key(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            return self.by_key.get(idempotency_key)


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
        ticket_ground = next((g for g in request.grounds if g.name.startswith("tickets@")), None)
        order = ticket_ground.note if ticket_ground and ticket_ground.note is not None else f"rev-{request.revision}"
        result = payments.refund(
            order=order,
            amount=request.value,
            idempotency_key=request.key,
            signal=request.signal,
        )
        if result["declined"]:
            report("refund_failed", {})
            return
        report("refunded", {"receipt": result["id"], "amount": result["amount"]})

    @pay.lookup
    def find(request: caveat.TaskRequest, report: Any) -> None:
        found = payments.find_by_key(request.key)
        if found and found["paid"]:
            report("refunded", {"receipt": found["id"], "amount": found["amount"]})


def register(runner: caveat.Runner) -> None:
    """Default CLI entry point for `python -m caveat_lang run --tasks ...`."""
    register_refund_tasks(runner, MockPayments())
