"""End-to-end Python runner demonstration for examples/tasks/refund-agent.

Exercises the same three live runner scenarios as run_demo.mjs:
  1. Time-out followed by a late receipt (stale try report refused; ops settlement)
  2. Restart while a started request is no longer waiting (reopened via flag_fraud)
  3. Task payload that names another request (Wall Rule 2 refusal, record unchanged)
"""

from __future__ import annotations

import importlib.util
import pathlib
import tempfile
import threading
import time
from typing import Any, List

import caveat_lang as caveat

HERE = pathlib.Path(__file__).resolve().parent
PROGRAM_PATH = HERE / "refund.cav"


def _load_local_tasks() -> Any:
    spec = importlib.util.spec_from_file_location("_caveat_example_refund_tasks", HERE / "tasks.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_tasks = _load_local_tasks()
MockPayments = _tasks.MockPayments
register_refund_tasks = _tasks.register_refund_tasks


def run_demo(*, quiet: bool = False) -> None:
    def log(msg: str) -> None:
        if not quiet:
            print(msg)

    source = PROGRAM_PATH.read_text(encoding="utf-8")

    # 1. Time-out followed by a late receipt.
    with tempfile.TemporaryDirectory(prefix="caveat-refund-demo-") as tmp:
        stale_reply: List[Any] = []
        try_done = threading.Event()

        def slow_pay(request: caveat.TaskRequest, report: Any) -> None:
            assert request.signal.wait(timeout=2.0), "timed-out try did not signal abort"
            stale_reply.append(report("refunded", {"receipt": "re_stale_try", "amount": request.value}))
            try_done.set()

        with caveat.open_runner(
            source,
            tmp,
            agent="runner",
            generate_key=lambda _ctx: "rk_timeout_demo",
            tasks=[
                {
                    "agent": "payments",
                    "answers": "refund",
                    "start": "refund_started",
                    "stop": "refund_stopped",
                    "attempts": 1,
                    "timeout": 0.04,
                    "perform": slow_pay,
                    "lookup": lambda _req, _rep: None,
                }
            ],
        ) as runner:
            runner.send("request_refund", {"order": "T-1", "amount": 500}, agent="support")
            runner.send("approve", {"order": "T-1"}, agent="manager")
            runner.idle()
            assert try_done.wait(timeout=2.0), "timed-out worker did not finish"
            assert stale_reply and stale_reply[0]["accepted"] is False
            assert runner.view()["bindings"]["refund"]["status"] == "needs a person"
            assert len(runner.needs_attention()) == 1
            assert runner.needs_attention()[0]["reason"] == "stopped"

            settled = runner.send("refunded", {"revision": 1, "receipt": "re_late_ops", "amount": 500}, agent="ops")
            assert settled["accepted"] is True
            assert runner.view()["bindings"]["refund"]["status"] == "paid or failed"
            assert runner.needs_attention() == ()
            log("[1/3] Time-out followed by late receipt: stale try report refused; ops settled refund@1 after stop.")

    # 2. Restart while a started request is no longer waiting.
    with tempfile.TemporaryDirectory(prefix="caveat-refund-demo-") as tmp:
        with caveat.open_host(source, tmp, log=True) as host:
            host.send("request_refund", {"order": "K-4", "amount": 440}, agent="support")
            host.send("approve", {"order": "K-4"}, agent="manager")
            host.send("refund_started", {"revision": 1, "key": "rk_restart_demo"}, agent="runner")
            host.send("flag_fraud", {"order": "K-4"}, agent="fraud")

        perform_calls = 0
        lookup_keys: List[str] = []

        def never_perform(_req: caveat.TaskRequest, _rep: Any) -> None:
            nonlocal perform_calls
            perform_calls += 1

        with caveat.open_runner(
            source,
            tmp,
            agent="runner",
            tasks=[
                {
                    "agent": "payments",
                    "answers": "refund",
                    "start": "refund_started",
                    "stop": "refund_stopped",
                    "attempts": 3,
                    "timeout": 5.0,
                    "perform": never_perform,
                    "lookup": lambda req, _rep: lookup_keys.append(req.key),
                }
            ],
        ) as runner:
            runner.idle()
            assert perform_calls == 0
            assert lookup_keys == ["rk_restart_demo"]
            assert len(runner.needs_attention()) == 1
            assert runner.needs_attention()[0]["reason"] == "stopped"
            assert runner.needs_attention()[0]["waiting"] is False
            log("[2/3] Restart on reopened request: perform skipped (0 calls), lookup ran once with recorded key, stopped cleanly.")

    # 3. Payload naming another request (Wall Rule 2) + happy path via @runner.task decorator.
    with tempfile.TemporaryDirectory(prefix="caveat-refund-demo-") as tmp:
        store_path = pathlib.Path(tmp)
        payments = MockPayments()
        wrong_replies: List[Any] = []

        with caveat.open_runner(source, store_path, agent="runner") as runner:
            @runner.task(
                agent="payments",
                answers="refund",
                start="refund_started",
                stop="refund_stopped",
                attempts=2,
                timeout=5.0,
            )
            def pay(request: caveat.TaskRequest, report: Any) -> None:
                before = (store_path / "events.jsonl").read_bytes()
                reply = report("refunded", {"revision": request.revision + 1, "receipt": "re_wrong", "amount": request.value})
                after = (store_path / "events.jsonl").read_bytes()
                assert reply["accepted"] is False
                assert reply["rejection"]["origin"] == "input"
                assert reply["rejection"]["code"] == "payload_invalid"
                assert before == after
                wrong_replies.append(reply)
                ticket = next((g for g in request.grounds if g.name.startswith("tickets@")), None)
                order = ticket.note if ticket and ticket.note is not None else f"rev-{request.revision}"
                paid = payments.refund(order=order, amount=request.value, idempotency_key=request.key, signal=request.signal)
                report("refunded", {"receipt": paid["id"], "amount": paid["amount"]})

            runner.start()
            runner.send("request_refund", {"order": "A-18", "amount": 15}, agent="support")
            runner.send("approve", {"order": "A-18"}, agent="manager")
            runner.idle()

            assert len(wrong_replies) == 1
            assert payments.calls == 1
            assert next(iter(payments.by_key.values()))["order"] == "A-18"
            assert runner.view()["bindings"]["refund"]["status"] == "paid or failed"
            assert len(runner.explain()["events"]) == 4
            log("[3/3] Payload naming another request: refused as input/payload_invalid without changing events.jsonl; valid report settled refund@1.")

        # Also verify the reusable decorator module register_refund_tasks works end-to-end.
        with tempfile.TemporaryDirectory(prefix="caveat-refund-reg-") as tmp2:
            payments2 = MockPayments()
            with caveat.open_runner(source, tmp2, agent="runner") as runner2:
                register_refund_tasks(runner2, payments2)
                runner2.start()
                runner2.send("request_refund", {"order": "A-19", "amount": 25}, agent="support")
                runner2.send("approve", {"order": "A-19"}, agent="manager")
                runner2.idle()
                assert payments2.calls == 1
                assert runner2.view()["bindings"]["refund"]["status"] == "paid or failed"


if __name__ == "__main__":
    run_demo()
