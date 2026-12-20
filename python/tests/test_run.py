"""Tests for the Python task runner (caveat_lang.run and python -m caveat_lang run).

Covers spec/caveat-runner-0.1.md, Wall Rules 1, 2, 3, 5, 6 and 7, the
cancellation-race regression, crash-and-restart recovery, single-writer lock
reclamation after hard kill, CLI stdio/--http modes, and byte-for-byte parity
with the JavaScript runner (kit/lib/run.mjs) on the shared fixture.
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Optional
from unittest import mock

import caveat_lang as caveat
from caveat_lang import run as caveat_run

REPO = pathlib.Path(__file__).resolve().parents[2]
PARITY_FIXTURE = REPO / "tests" / "fixtures" / "runner-parity" / "refund.fixture.json"
KIT_RUN = REPO / "kit" / "lib" / "run.mjs"
KIT_STARTER_NODE = REPO / "kit" / "lib" / "starter-node.mjs"
KIT_NODE = REPO / "kit" / "lib" / "node.mjs"
KIT_CLI = REPO / "kit" / "bin" / "caveat.mjs"
DIST_REACTIVE = REPO / "dist" / "pkg-reactive" / "caveat_runtime_bg.wasm"

REFUND_PROGRAM = """
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
evidence provider_error from "the payment provider's error";
evidence fraud_check from "the fraud team";
readings tickets from ticket limit 16;
readings approvals from manager limit 16;
readings starts from runner_log limit 16;
readings stops from runner_log limit 16;
readings receipts from provider limit 16;
readings failures from provider_error limit 16;
decisions refund limit 16;
identifiers limit 256;
state pending = 0;
state asked = 0;
state started = 0;
state stopped = 0;

agent support sends request_refund;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded, refund_failed;
agent ops sends refunded, refund_failed;
agent fraud sends flag_fraud;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event refund_started revision min 1 max 16, key id;
event refund_stopped revision min 1 max 16;
event refunded revision min 1 max 16, receipt id;
event refund_failed revision min 1 max 16;
event flag_fraud order id;

on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve when withdrawn(latest(tickets)) reject "This ticket was withdrawn.";
on approve sample approvals = order;
on approve when committed(refund) and not reopened(refund)
    reopen refund because latest(approvals);
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != history_count(refund) reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;
on refund_stopped when revision == history_count(refund) set stopped = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
on refund_failed sample failures = 1;
on refund_failed resolve revision(refund, revision) = 0 because latest(failures);

on flag_fraud when order != pending reject "This order is not the latest ticket.";
on flag_fraud reveal fraud_check opposes refund_due;
on flag_fraud withdraw latest(tickets) because fraud_check;
on flag_fraud when committed(refund) and not reopened(refund) and rests_on_withdrawn(refund)
    reopen refund because fraud_check;

bind refund.status = if(not committed(refund), "none",
    if(reopened(refund), "reopened", if(resolved(refund), "paid or failed",
        if(stopped == history_count(refund), "needs a person", "asked"))));
"""

WINDOWED_REFUND_PROGRAM = """
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
readings tickets from ticket window 2;
readings approvals from manager window 2;
readings starts from runner_log window 2;
readings stops from runner_log window 2;
readings receipts from provider window 2;
decisions refund window 2;
journal window 8;
identifiers limit 256;
state pending = 0;
state asked = 0;
state current_rev = 0;
state started = 0;

agent support sends request_refund;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event refund_started revision min 1 max 1000000, key id;
event refund_stopped revision min 1 max 1000000;
event refunded revision min 1 max 1000000, receipt id;

on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve sample approvals = order;
on approve when committed(refund) and not reopened(refund)
    reopen refund because latest(approvals);
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set current_rev = current_rev + 1;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != current_rev reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
"""


def _can_run_node_parity() -> bool:
    return (
        shutil.which("node") is not None
        and DIST_REACTIVE.is_file()
        and KIT_RUN.is_file()
        and PARITY_FIXTURE.is_file()
    )


def _base_task(**overrides: Any) -> Dict[str, Any]:
    task: Dict[str, Any] = {
        "agent": "payments",
        "answers": "refund",
        "start": "refund_started",
        "stop": "refund_stopped",
        "attempts": 2,
        "timeout": 5.0,
        "perform": lambda req, report: None,
    }
    task.update(overrides)
    return task


class _FailingStore:
    """Wrapper around any Store allowing planned before/after/callback faults."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.durable = inner.durable
        self.plan: Dict[str, List[Any]] = {
            "write_checkpoint": [],
            "append_chunks": [],
            "append_log": [],
            "write_runner_state": [],
        }

    def _call(self, name: str, *args: Any) -> Any:
        step = self.plan[name].pop(0) if self.plan[name] else None
        target = getattr(self._inner, name)
        if step == "after":
            target(*args)
            raise RuntimeError(f"{name} reported failure after writing")
        if step == "before":
            raise RuntimeError(f"{name} failed")
        if callable(step):
            return step(lambda: target(*args), *args)
        return target(*args)

    def read_checkpoint(self) -> Optional[str]:
        return self._inner.read_checkpoint()

    def write_checkpoint(self, text: str) -> None:
        self._call("write_checkpoint", text)

    def read_chunks(self) -> List[Dict[str, Any]]:
        return self._inner.read_chunks()

    def append_chunks(self, chunks: List[Dict[str, Any]]) -> None:
        self._call("append_chunks", chunks)

    def read_log(self) -> List[str]:
        return self._inner.read_log()

    def append_log(self, line: str) -> None:
        self._call("append_log", line)

    def acquire_lock(self) -> Callable[[], None]:
        return self._inner.acquire_lock()

    def read_runner_state(self) -> Optional[str]:
        return self._inner.read_runner_state()

    def write_runner_state(self, text: str) -> None:
        self._call("write_runner_state", text)

    def close(self) -> None:
        self._inner.close()


def _http_post(url: str, body: str, headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    req_headers = {"Content-Type": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=body.encode("utf-8"), headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return {"status": resp.status, "text": raw, "json": json.loads(raw) if raw else None}
    except urllib.error.HTTPError as err:
        try:
            raw = err.read().decode("utf-8")
            return {"status": err.code, "text": raw, "json": json.loads(raw) if raw else None}
        finally:
            err.close()


class TestStartupValidation(unittest.TestCase):
    def test_startup_checks_declarations_bounds_store_and_runner_json(self) -> None:
        with self.assertRaises(TypeError):
            caveat.open_runner(123, caveat.memory_store(), agent="runner", tasks=[_base_task()])  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            caveat.open_runner(REFUND_PROGRAM, None, agent="runner", tasks=[_base_task()])  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            caveat.open_runner(
                REFUND_PROGRAM, caveat.memory_store(), agent="runner", tasks=[_base_task()], generate_key="bad"  # type: ignore[arg-type]
            )
        with self.assertRaises(TypeError):
            caveat.open_runner(
                REFUND_PROGRAM, caveat.memory_store(), agent="runner", tasks=[_base_task()], flush_retry_delay=-1
            )

        # Store missing runner methods -> RunnerError("store")
        class MinimalStore:
            durable = False

            def read_checkpoint(self) -> None:
                return None

            def write_checkpoint(self, text: str) -> None:
                pass

            def read_chunks(self) -> List[Any]:
                return []

            def append_chunks(self, chunks: List[Any]) -> None:
                pass

        with self.assertRaises(caveat.RunnerError) as ctx:
            caveat.open_runner(REFUND_PROGRAM, MinimalStore(), agent="runner", tasks=[_base_task()])
        self.assertEqual(ctx.exception.kind, "store")

        bad_configs = [
            ({"agent": "unknown_runner", "tasks": [_base_task()]}, "runner agent unknown_runner"),
            ({"agent": "runner", "tasks": "not-sequence"}, "sequence"),
            ({"agent": "runner", "tasks": [_base_task(agent="runner")]}, "runner's own agent"),
            ({"agent": "runner", "tasks": [_base_task(agent="ghost")]}, "task agent ghost"),
            ({"agent": "runner", "tasks": [_base_task(), _base_task()]}, "more than one task uses agent payments"),
            ({"agent": "runner", "tasks": [_base_task(answers="missing")]}, "not a decision series"),
            ({"agent": "runner", "tasks": [_base_task(), _base_task(agent="ops")]}, "more than one task answers"),
            ({"agent": "runner", "tasks": [_base_task(start="refund_stopped", stop="refund_stopped")]}, "both start and stop"),
            ({"agent": "runner", "tasks": [_base_task(start="approve")]}, "runner agent runner's sends list"),
            ({"agent": "runner", "tasks": [_base_task(stop="refunded")]}, "runner agent runner's sends list"),
            ({"agent": "runner", "tasks": [_base_task(attempts=0)]}, "positive integer"),
            ({"agent": "runner", "tasks": [_base_task(timeout=0)]}, "positive finite number"),
            ({"agent": "runner", "tasks": [_base_task(perform=None)]}, "callable"),
            ({"agent": "runner", "tasks": [_base_task(lookup=42)]}, "callable"),
        ]
        for kwargs, expected in bad_configs:
            with self.assertRaises(caveat.RunnerError, msg=expected) as err:
                caveat.open_runner(REFUND_PROGRAM, caveat.memory_store(), **kwargs)
            self.assertEqual(err.exception.kind, "config")
            self.assertIn(expected, str(err.exception))

        # Narrow revision bounds, missing key id, extra params, shared start sender.
        narrow_task = REFUND_PROGRAM.replace(
            "event refunded revision min 1 max 16, receipt id;",
            "event refunded revision min 1 max 8, receipt id;",
        )
        with self.assertRaises(caveat.RunnerError) as err:
            caveat.open_runner(narrow_task, caveat.memory_store(), agent="runner", tasks=[_base_task()])
        self.assertEqual(
            str(err.exception),
            "task payments event refunded's revision parameter (1..8) must allow 1..16 for series refund",
        )

        start_no_key = REFUND_PROGRAM.replace(
            "event refund_started revision min 1 max 16, key id;",
            "event refund_started revision min 1 max 16;",
        ).replace(
            "on refund_started sample starts = revision noting key;",
            "on refund_started sample starts = revision;",
        )
        with self.assertRaises(caveat.RunnerError) as err:
            caveat.open_runner(start_no_key, caveat.memory_store(), agent="runner", tasks=[_base_task()])
        self.assertIn("key parameter of type id", str(err.exception))

        start_extra = REFUND_PROGRAM.replace(
            "event refund_started revision min 1 max 16, key id;",
            "event refund_started revision min 1 max 16, key id, extra min 0 max 1;",
        )
        with self.assertRaises(caveat.RunnerError) as err:
            caveat.open_runner(start_extra, caveat.memory_store(), agent="runner", tasks=[_base_task()])
        self.assertIn("unsupported parameter extra", str(err.exception))

        stop_extra = REFUND_PROGRAM.replace(
            "event refund_stopped revision min 1 max 16;",
            "event refund_stopped revision min 1 max 16, why id;",
        )
        with self.assertRaises(caveat.RunnerError) as err:
            caveat.open_runner(stop_extra, caveat.memory_store(), agent="runner", tasks=[_base_task()])
        self.assertIn("unsupported parameter why", str(err.exception))

        shared_start = REFUND_PROGRAM.replace(
            "agent ops sends refunded, refund_failed;",
            "agent ops sends refunded, refund_failed, refund_started;",
        )
        with self.assertRaises(caveat.RunnerError) as err:
            caveat.open_runner(shared_start, caveat.memory_store(), agent="runner", tasks=[_base_task()])
        self.assertIn("runner agent runner alone", str(err.exception))

        with tempfile.TemporaryDirectory() as tmp:
            # Non-log starter store refused.
            non_log = pathlib.Path(tmp) / "non-log"
            with caveat.open_host(REFUND_PROGRAM, non_log) as plain:
                plain.send("request_refund", {"order": "A-1", "amount": 10}, agent="support")
            with self.assertRaises(caveat.RunnerError) as err:
                caveat.open_runner(REFUND_PROGRAM, non_log, agent="runner", tasks=[_base_task()])
            self.assertEqual(err.exception.kind, "store")

            # Corrupt runner.json & wrong source_sha256 refused and release lock cleanly.
            bad_state = pathlib.Path(tmp) / "bad-state"
            st = caveat.file_store(bad_state)
            st.write_runner_state("{not json")
            with self.assertRaises(caveat.RunnerError) as err:
                caveat.open_runner(REFUND_PROGRAM, bad_state, agent="runner", tasks=[_base_task()])
            self.assertEqual(err.exception.kind, "store")

            st.write_runner_state(
                json.dumps({"schema": caveat.RUNNER_STATE_SCHEMA, "source_sha256": "0" * 64, "requests": {}})
            )
            with self.assertRaises(caveat.RunnerError) as err:
                caveat.open_runner(REFUND_PROGRAM, bad_state, agent="runner", tasks=[_base_task()])
            self.assertEqual(err.exception.kind, "source")

            # Fixing runner.json succeeds (lock was released on startup refusal).
            st.write_runner_state(
                json.dumps(
                    {
                        "schema": caveat.RUNNER_STATE_SCHEMA,
                        "source_sha256": caveat.source_digest(REFUND_PROGRAM),
                        "requests": {},
                    }
                )
            )
            with caveat.open_runner(REFUND_PROGRAM, bad_state, agent="runner", tasks=[_base_task()]) as ok:
                self.assertEqual(ok.state, "open")


class TestWallRulesAndLifecycle(unittest.TestCase):
    def test_decorator_api_and_wall_rules_1_2_5(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store_dir = pathlib.Path(tmp) / "store"
            seen: Dict[str, Any] = {}

            with caveat.open_runner(
                REFUND_PROGRAM,
                store=store_dir,
                agent="runner",
                generate_key=lambda ctx: f"rk_fixed_{ctx['revision']}",
            ) as runner:

                @runner.task(
                    agent="payments",
                    answers="refund",
                    start="refund_started",
                    stop="refund_stopped",
                    attempts=2,
                    timeout=5.0,
                )
                def pay(request: caveat.TaskRequest, report: Any) -> None:
                    seen["request"] = request
                    # Wall Rule 1: read-only frozen view & no session/host/store/save on request.
                    seen["attrs"] = sorted(request.__dataclass_fields__.keys())
                    with self.assertRaises(TypeError):
                        request.view["sequence"] = 999  # type: ignore[index]
                    with self.assertRaises(TypeError):
                        request.view["bindings"]["refund"]["status"] = "hacked"

                    before = (store_dir / "checkpoint.json").read_text(encoding="utf-8")
                    seen["other_agent"] = report("flag_fraud", {"order": "B-2"})
                    seen["runner_event"] = report("refund_started", {"revision": 1, "key": "forged"})
                    seen["unknown_event"] = report("no_such_event", {})
                    seen["wrong_revision"] = report("refunded", {"revision": 2, "receipt": "re_wrong"})
                    after = (store_dir / "checkpoint.json").read_text(encoding="utf-8")
                    seen["checkpoint_unchanged"] = before == after
                    seen["valid"] = report("refunded", {"receipt": "re_10"})

                @pay.lookup
                def find(request: caveat.TaskRequest, report: Any) -> None:
                    return None

                # Wall Rule 2: runner.send refuses runner's agent and task's agent.
                as_runner = runner.send("refund_started", {"revision": 1, "key": "bad"}, agent="runner")
                self.assertEqual(
                    (as_runner["handled"], as_runner["accepted"], as_runner["rejection"]["code"]),
                    (True, False, "wrong_agent"),
                )
                as_task = runner.send("refunded", {"revision": 1, "receipt": "bad"}, agent="payments")
                self.assertEqual(
                    (as_task["handled"], as_task["accepted"], as_task["rejection"]["code"]),
                    (True, False, "wrong_agent"),
                )
                self.assertEqual(runner.sequence, 0)

                # Cannot register another task after start/send.
                self.assertTrue(runner.send("request_refund", {"order": "B-2", "amount": 900}, agent="support")["accepted"])
                with self.assertRaises(caveat.RunnerError):

                    @runner.task(
                        agent="ops", answers="refund", start="refund_started", stop="refund_stopped"
                    )
                    def late(_req: Any, _rep: Any) -> None:
                        pass

                self.assertTrue(runner.send("approve", {"order": "B-2"}, agent="manager")["accepted"])
                runner.idle()

                req = seen["request"]
                self.assertEqual(
                    seen["attrs"],
                    ["grounds", "id", "key", "revision", "series", "signal", "value", "view", "waiting"],
                )
                self.assertEqual(req.id, "refund@1")
                self.assertEqual(req.series, "refund")
                self.assertEqual(req.revision, 1)
                self.assertEqual(req.key, "rk_fixed_1")
                self.assertEqual(req.value, 900)
                self.assertEqual(req.grounds, (caveat.TaskGround(name="tickets@1", value=900, note="B-2"),))
                self.assertFalse(req.waiting())
                self.assertTrue(seen["checkpoint_unchanged"])
                self.assertEqual(seen["other_agent"]["rejection"]["code"], "unknown_event")
                self.assertEqual(seen["runner_event"]["rejection"]["code"], "unknown_event")
                self.assertEqual(seen["unknown_event"]["rejection"]["code"], "unknown_event")
                self.assertEqual(seen["wrong_revision"]["rejection"]["code"], "payload_invalid")
                self.assertTrue(seen["valid"]["accepted"])
                self.assertTrue(seen["valid"]["durable"])
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
                self.assertEqual(runner.needs_attention(), ())
                self.assertEqual(runner.sequence, 4)

                # Wall Rule 5: explain() replays events.jsonl cleanly.
                explained = runner.explain()
                self.assertEqual(explained["sequence"], 4)
                self.assertEqual(
                    [(e["event"], e["agent"], e["outcome"]["outcome"]) for e in explained["events"]],
                    [
                        ("request_refund", "support", "accepted"),
                        ("approve", "manager", "accepted"),
                        ("refund_started", "runner", "accepted"),
                        ("refunded", "payments", "accepted"),
                    ],
                )

    def test_wall_rule_3_non_runner_surfaces_run_no_tasks(self) -> None:
        with caveat.open(REFUND_PROGRAM) as session:
            session.dispatch("request_refund", {"order": "C-1", "amount": 50}, agent="support")
            session.dispatch("approve", {"order": "C-1"}, agent="manager")
            self.assertEqual(session.snapshot()["sequence"], 2)
            self.assertEqual(session.view()["bindings"]["refund"]["status"], "asked")
        with caveat.open_host(REFUND_PROGRAM, caveat.memory_store(), log=True) as host:
            host.send("request_refund", {"order": "C-1", "amount": 50}, agent="support")
            host.send("approve", {"order": "C-1"}, agent="manager")
            self.assertEqual(host.sequence, 2)
            self.assertEqual(host.waiting_request("refund"), "refund@1")

    def test_windowed_decision_series_runs_past_window(self) -> None:
        seen: List[Any] = []
        with caveat.open_runner(
            WINDOWED_REFUND_PROGRAM,
            caveat.memory_store(),
            agent="runner",
            tasks=[
                {
                    "agent": "payments",
                    "answers": "refund",
                    "start": "refund_started",
                    "stop": "refund_stopped",
                    "attempts": 1,
                    "timeout": 5.0,
                    "perform": lambda req, report: (
                        seen.append((req.id, req.revision, req.value)),
                        report("refunded", {"receipt": f"re_{req.revision}"}),
                    ),
                }
            ],
        ) as runner:
            for i in range(1, 6):
                self.assertTrue(
                    runner.send("request_refund", {"order": f"W-{i}", "amount": i * 100}, agent="support")["accepted"]
                )
                self.assertTrue(runner.send("approve", {"order": f"W-{i}"}, agent="manager")["accepted"])
                runner.idle()
            self.assertEqual(
                seen,
                [
                    ("refund@1", 1, 100),
                    ("refund@2", 2, 200),
                    ("refund@3", 3, 300),
                    ("refund@4", 4, 400),
                    ("refund@5", 5, 500),
                ],
            )
            self.assertIsNone(runner.waiting_request("refund"))
            self.assertTrue(any(item.get("history") == "refund" and item.get("record") == "refund@1" for item in runner.archive()))

    def test_D120_window_series_needs_revision_maximum_past_its_window(self) -> None:
        answered: List[int] = []

        def window_task() -> Dict[str, Any]:
            return {
                "agent": "payments",
                "answers": "refund",
                "start": "refund_started",
                "stop": "refund_stopped",
                "attempts": 1,
                "timeout": 5.0,
                "perform": lambda req, report: (
                    answered.append(req.revision),
                    report("refunded", {"receipt": f"re_{req.revision}"}),
                ),
            }

        start = "event refund_started revision min 1 max 1000000, key id;"
        stop = "event refund_stopped revision min 1 max 1000000;"
        answer = "event refunded revision min 1 max 1000000, receipt id;"

        # `window 2` with a maximum of 2 would stop at the third request: refused at
        # startup on the start, stop or answer event, as is a minimum above 1, before
        # the store is touched.
        for old, new, who in (
            (
                start,
                "event refund_started revision min 1 max 2, key id;",
                "start event refund_started's revision parameter (1..2)",
            ),
            (
                stop,
                "event refund_stopped revision min 1 max 2;",
                "stop event refund_stopped's revision parameter (1..2)",
            ),
            (
                answer,
                "event refunded revision min 1 max 2, receipt id;",
                "task payments event refunded's revision parameter (1..2)",
            ),
            (
                start,
                "event refund_started revision min 2 max 1000000, key id;",
                "start event refund_started's revision parameter (2..1000000)",
            ),
        ):
            store = caveat.memory_store()
            with self.assertRaises(caveat.RunnerError, msg=new) as err:
                caveat.open_runner(
                    WINDOWED_REFUND_PROGRAM.replace(old, new), store, agent="runner", tasks=[window_task()]
                )
            self.assertEqual(err.exception.kind, "config")
            self.assertEqual(
                str(err.exception),
                f"{who} must allow 1..3 or more for window series refund: a window series numbers its requests "
                "without end, so this maximum is the most requests it can ever answer (declare a high one, "
                "such as 1000000000000)",
            )
            self.assertEqual(store.read_log(), [])
            self.assertIsNone(store.read_checkpoint())
            self.assertIsNone(store.read_runner_state())

        # A maximum of 3 opens and answers three requests; the fourth is refused at
        # its start (input/bound_exceeded) and waits for a person.
        narrow = (
            WINDOWED_REFUND_PROGRAM.replace(start, "event refund_started revision min 1 max 3, key id;")
            .replace(stop, "event refund_stopped revision min 1 max 3;")
            .replace(answer, "event refunded revision min 1 max 3, receipt id;")
        )
        with caveat.open_runner(narrow, caveat.memory_store(), agent="runner", tasks=[window_task()]) as runner:
            for i in range(1, 5):
                self.assertTrue(
                    runner.send("request_refund", {"order": f"D120-{i}", "amount": i}, agent="support")["accepted"]
                )
                self.assertTrue(runner.send("approve", {"order": f"D120-{i}"}, agent="manager")["accepted"])
                runner.idle()
            self.assertEqual(answered, [1, 2, 3])
            attention = runner.needs_attention()
            self.assertEqual(len(attention), 1)
            self.assertEqual(attention[0]["id"], "refund@4")
            self.assertEqual(attention[0]["reason"], "start_refused")
            self.assertEqual(attention[0]["refused_start"]["origin"], "input")
            self.assertEqual(attention[0]["refused_start"]["code"], "bound_exceeded")

    def test_D124_idle_timeout_bounds_the_whole_wait_and_says_whether_work_settled(self) -> None:
        release = threading.Event()

        def perform(req: Any, report: Callable[..., Any]) -> None:
            release.wait(10.0)
            report("refunded", {"receipt": "re_d124"})

        with caveat.open_runner(
            REFUND_PROGRAM, caveat.memory_store(), agent="runner", tasks=[_base_task(perform=perform, attempts=1)]
        ) as runner:
            self.assertTrue(runner.send("request_refund", {"order": "D124", "amount": 5}, agent="support")["accepted"])
            self.assertTrue(runner.send("approve", {"order": "D124"}, agent="manager")["accepted"])

            # Flushes every 20 ms wake the waiting thread while the try is still
            # running; each wake used to restart the timeout, so idle(0.3) waited
            # until they stopped (2 s here) and returned None.
            stop_flushing = threading.Event()

            def flusher() -> None:
                end = time.monotonic() + 2.0
                while not stop_flushing.is_set() and time.monotonic() < end:
                    runner.flush()
                    time.sleep(0.02)

            thread = threading.Thread(target=flusher, daemon=True)
            thread.start()
            try:
                began = time.monotonic()
                settled = runner.idle(0.3)
                waited = time.monotonic() - began
            finally:
                stop_flushing.set()
                thread.join(5.0)
            self.assertIs(settled, False)
            self.assertLess(waited, 1.5)
            self.assertEqual(runner.waiting_request("refund"), "refund@1")

            release.set()
            self.assertIs(runner.idle(10.0), True)
            self.assertIsNone(runner.waiting_request("refund"))
            self.assertIs(runner.idle(0), True)
            self.assertIs(runner.idle(), True)

    def test_wall_rule_6_retries_timeout_lookup_stop_ops_and_already_resolved(self) -> None:
        # 1. Retries reuse same key, timeout closes try report, provider charges once.
        ledger: Dict[str, Dict[str, Any]] = {}
        charge_count = 0

        def charge(key: str, amount: float) -> Dict[str, Any]:
            nonlocal charge_count
            if key not in ledger:
                charge_count += 1
                ledger[key] = {"id": f"re_{charge_count}", "amount": amount}
            return ledger[key]

        seen_keys: List[str] = []
        late_report: List[Dict[str, Any]] = []
        late_done = threading.Event()
        try_num = 0

        def perform_retry(request: caveat.TaskRequest, report: Any) -> None:
            nonlocal try_num
            try_num += 1
            seen_keys.append(request.key)
            if try_num == 1:
                charge(request.key, float(request.value or 0))
                raise RuntimeError("network dropped")
            if try_num == 2:
                request.signal.wait(timeout=2.0)
                late_report.append(report("refunded", {"receipt": "re_after_timeout"}))
                late_done.set()
                return
            paid = charge(request.key, float(request.value or 0))
            report("refunded", {"receipt": paid["id"]})

        with caveat.open_runner(
            REFUND_PROGRAM,
            caveat.memory_store(),
            agent="runner",
            tasks=[_base_task(attempts=3, timeout=0.05, perform=perform_retry)],
        ) as runner:
            runner.send("request_refund", {"order": "R-1", "amount": 250}, agent="support")
            runner.send("approve", {"order": "R-1"}, agent="manager")
            runner.idle()
            self.assertTrue(late_done.wait(timeout=2.0))
            self.assertEqual(try_num, 3)
            self.assertEqual(len(set(seen_keys)), 1)
            self.assertEqual(charge_count, 1)
            self.assertEqual(late_report[0]["handled"], False)
            self.assertEqual(late_report[0]["error"]["kind"], "closed")
            self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

        # 2. Exhausted attempts -> lookup finds payment -> no stop sent.
        paid_map: Dict[str, str] = {}
        perform_calls = 0
        lookup_calls = 0

        def fail_after_pay(req: caveat.TaskRequest, _report: Any) -> None:
            nonlocal perform_calls
            perform_calls += 1
            paid_map.setdefault(req.key, "re_lookup_1")
            raise RuntimeError("lost")

        def rescue_lookup(req: caveat.TaskRequest, report: Any) -> None:
            nonlocal lookup_calls
            lookup_calls += 1
            found = paid_map.get(req.key)
            if found:
                report("refunded", {"receipt": found})

        with caveat.open_runner(
            REFUND_PROGRAM,
            caveat.memory_store(),
            agent="runner",
            tasks=[_base_task(attempts=2, perform=fail_after_pay, lookup=rescue_lookup)],
        ) as runner:
            runner.send("request_refund", {"order": "L-1", "amount": 400}, agent="support")
            runner.send("approve", {"order": "L-1"}, agent="manager")
            runner.idle()
            self.assertEqual((perform_calls, lookup_calls), (2, 1))
            self.assertEqual(runner.needs_attention(), ())
            self.assertFalse(any(e["event"] == "refund_stopped" for e in runner.explain()["events"]))

        # 3. Stop hands off to needs_attention, restart never repeats lookup, ops settles.
        with tempfile.TemporaryDirectory() as tmp:
            p_calls = 0
            l_calls = 0

            def always_fail(_req: Any, _rep: Any) -> None:
                nonlocal p_calls
                p_calls += 1
                raise RuntimeError("down")

            def empty_lookup(_req: Any, _rep: Any) -> None:
                nonlocal l_calls
                l_calls += 1

            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp,
                agent="runner",
                tasks=[_base_task(attempts=2, perform=always_fail, lookup=empty_lookup)],
            ) as r1:
                r1.send("request_refund", {"order": "S-1", "amount": 120}, agent="support")
                r1.send("approve", {"order": "S-1"}, agent="manager")
                r1.idle()
                self.assertEqual((p_calls, l_calls), (2, 1))
                self.assertEqual(r1.view()["bindings"]["refund"]["status"], "needs a person")
                att = r1.needs_attention()
                self.assertEqual(len(att), 1)
                self.assertEqual(att[0]["reason"], "stopped")
                started_key = att[0]["key"]

            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp,
                agent="runner",
                tasks=[_base_task(attempts=2, perform=always_fail, lookup=empty_lookup)],
            ) as r2:
                r2.idle()
                self.assertEqual((p_calls, l_calls), (2, 1))
                self.assertEqual(r2.needs_attention()[0]["key"], started_key)
                self.assertTrue(r2.send("refunded", {"revision": 1, "receipt": "re_ops_1"}, agent="ops")["accepted"])
                r2.idle()
                self.assertEqual(r2.needs_attention(), ())

        # 4. already_resolved during active try aborts signal and ends without stop.
        started = threading.Event()
        proceed = threading.Event()
        info: Dict[str, Any] = {}
        l_count = 0

        def slow_pay(req: caveat.TaskRequest, report: Any) -> None:
            started.set()
            proceed.wait(timeout=5.0)
            info["aborted"] = req.signal.is_set()
            info["waiting"] = req.waiting()
            info["report"] = report("refunded", {"receipt": "re_late"})

        def count_lookup(_req: Any, _rep: Any) -> None:
            nonlocal l_count
            l_count += 1

        with caveat.open_runner(
            REFUND_PROGRAM,
            caveat.memory_store(),
            agent="runner",
            tasks=[_base_task(attempts=3, perform=slow_pay, lookup=count_lookup)],
        ) as runner:
            runner.send("request_refund", {"order": "A-9", "amount": 75}, agent="support")
            runner.send("approve", {"order": "A-9"}, agent="manager")
            self.assertTrue(started.wait(timeout=5.0))
            self.assertTrue(runner.send("refunded", {"revision": 1, "receipt": "re_ops_first"}, agent="ops")["accepted"])
            proceed.set()
            runner.idle()
            self.assertTrue(info["aborted"])
            self.assertFalse(info["waiting"])
            self.assertEqual(info["report"]["rejection"]["code"], "already_resolved")
            self.assertEqual(l_count, 0)
            self.assertEqual(runner.needs_attention(), ())

    def test_wall_rule_6_policy_refused_report_persists_across_restart(self) -> None:
        strict = REFUND_PROGRAM.replace(
            "on refund_failed sample failures = 1;",
            'on refund_failed reject "Provider failure requires manual sign-off.";\non refund_failed sample failures = 1;',
        )
        with tempfile.TemporaryDirectory() as tmp:
            p_calls = 0
            l_calls = 0

            def send_bad(_req: Any, report: Any) -> None:
                nonlocal p_calls
                p_calls += 1
                report("refund_failed", {})

            def noop_lookup(_req: Any, _rep: Any) -> None:
                nonlocal l_calls
                l_calls += 1

            with caveat.open_runner(
                strict, tmp, agent="runner", tasks=[_base_task(attempts=3, perform=send_bad, lookup=noop_lookup)]
            ) as r1:
                r1.send("request_refund", {"order": "P-1", "amount": 300}, agent="support")
                r1.send("approve", {"order": "P-1"}, agent="manager")
                r1.idle()
                self.assertEqual((p_calls, l_calls), (1, 1))
                att = r1.needs_attention()
                self.assertEqual(att[0]["reason"], "stopped")
                # D122: refused_reports already says why the try failed, so only the lookup is listed.
                self.assertEqual(att[0]["failures"], [{"step": "lookup", "reason": "no_answer"}])
                self.assertEqual(
                    att[0]["refused_reports"],
                    [
                        {
                            "event": "refund_failed",
                            "payload": {"revision": 1},
                            "rejection": {
                                "origin": "policy",
                                "code": "reject",
                                "message": "Provider failure requires manual sign-off.",
                            },
                        }
                    ],
                )

            with caveat.open_runner(
                strict, tmp, agent="runner", tasks=[_base_task(attempts=3, perform=send_bad, lookup=noop_lookup)]
            ) as r2:
                r2.idle()
                self.assertEqual((p_calls, l_calls), (1, 1))
                self.assertEqual(
                    r2.needs_attention()[0]["refused_reports"][0]["rejection"]["message"],
                    "Provider failure requires manual sign-off.",
                )

    def test_D122_a_raising_generate_key_skips_only_its_own_request_and_says_so(self) -> None:
        pipeline = (REPO / "examples" / "tasks" / "selective-pipeline" / "pipeline.cav").read_text(encoding="utf-8")
        failing = True
        started: List[str] = []
        reports: List[Any] = []

        def generate_key(ctx: Any) -> str:
            if failing and ctx["series"] == "clean_prices":
                raise RuntimeError("key service down")
            return f"rk_{ctx['series']}_{ctx['revision']}"

        def on_error(report: Any) -> None:
            reports.append(report)
            raise RuntimeError("an on_error that raises changes nothing")

        def cleaner(agent: str, series: str, answer: str) -> Dict[str, Any]:
            def perform(req: Any, report: Any) -> None:
                started.append(f"{req.id} {req.key}")
                report(answer, {"normalized": 7, "tag": "clean"})

            return {
                "agent": agent,
                "answers": series,
                "start": f"{series}_started",
                "stop": f"{series}_stopped",
                "attempts": 1,
                "timeout": 5.0,
                "perform": perform,
            }

        with caveat.open_runner(
            pipeline,
            caveat.memory_store(),
            agent="runner",
            generate_key=generate_key,
            on_error=on_error,
            tasks=[
                cleaner("price_cleaner", "clean_prices", "prices_cleaned"),
                cleaner("rate_cleaner", "clean_rates", "rates_cleaned"),
            ],
        ) as runner:
            self.assertTrue(runner.send("ingest_prices", {"batch": "P1", "raw_cents": 100}, agent="feeds")["accepted"])
            self.assertTrue(runner.send("ingest_rates", {"batch": "R1", "raw_bps": 200}, agent="feeds")["accepted"])
            runner.idle()
            # The price task comes first in every pass and its key always failed;
            # the rate request still started. A failed key used to end the whole pass.
            self.assertEqual(started, ["clean_rates@1 rk_clean_rates_1"])
            self.assertEqual(runner.waiting_request("clean_prices"), "clean_prices@1")
            self.assertIsNone(runner.waiting_request("clean_rates"))
            self.assertGreaterEqual(
                len(reports), 2, "each pass that reached the price request said why it did not start it"
            )
            for report in reports:
                self.assertEqual(str(report["error"]), "key service down")
                self.assertEqual(
                    {**report, "error": None},
                    {"step": "key", "id": "clean_prices@1", "series": "clean_prices", "revision": 1, "error": None},
                )
            self.assertEqual(runner.needs_attention(), (), "a request that never started has no failed try to list")

            failing = False
            runner.flush()
            runner.idle()
            self.assertEqual(started, ["clean_rates@1 rk_clean_rates_1", "clean_prices@1 rk_clean_prices_1"])
            self.assertIsNone(runner.waiting_request("clean_prices"))

        with self.assertRaisesRegex(TypeError, "on_error must be callable"):
            caveat.open_runner(pipeline, caveat.memory_store(), agent="runner", tasks=[], on_error="log")

    def test_D122_each_failed_try_and_lookup_says_why_and_a_restart_keeps_it(self) -> None:
        reports: List[Any] = []
        tries = 0
        lookups = 0

        def perform(req: Any, _report: Any) -> None:
            nonlocal tries
            tries += 1
            if tries == 1:
                raise RuntimeError("provider said 502")
            if tries == 2:
                req.signal.wait(10.0)
            # The third try returns without reporting an answer.

        def lookup(_req: Any, _report: Any) -> None:
            nonlocal lookups
            lookups += 1

        failures = [
            {"step": "perform", "attempt": 1, "reason": "error"},
            {"step": "perform", "attempt": 2, "reason": "timed_out"},
            {"step": "perform", "attempt": 3, "reason": "no_answer"},
            {"step": "lookup", "reason": "no_answer"},
        ]
        with tempfile.TemporaryDirectory() as tmp:

            def open_one() -> caveat.Runner:
                return caveat.open_runner(
                    REFUND_PROGRAM,
                    tmp,
                    agent="runner",
                    on_error=reports.append,
                    tasks=[_base_task(attempts=3, timeout=0.5, perform=perform, lookup=lookup)],
                )

            with open_one() as r1:
                r1.send("request_refund", {"order": "F-1", "amount": 120}, agent="support")
                r1.send("approve", {"order": "F-1"}, agent="manager")
                r1.idle()
                self.assertEqual((tries, lookups), (3, 1))
                att = r1.needs_attention()
                self.assertEqual(len(att), 1)
                self.assertEqual(att[0]["reason"], "stopped")
                self.assertEqual(att[0]["failures"], failures)
                self.assertEqual(
                    [{k: v for k, v in report.items() if k != "error"} for report in reports],
                    [{**failure, "id": "refund@1", "series": "refund", "revision": 1} for failure in failures],
                )
                self.assertIsInstance(reports[0]["error"], RuntimeError)
                self.assertEqual(str(reports[0]["error"]), "provider said 502")
                self.assertEqual([report["error"] for report in reports[1:]], [None, None, None])
                stored = json.loads((pathlib.Path(tmp) / "runner.json").read_text(encoding="utf-8"))
                self.assertEqual(stored["requests"]["refund@1"]["failures"], failures)

            with open_one() as r2:
                r2.idle()
                self.assertEqual((tries, lookups), (3, 1), "a restart runs no try or lookup again")
                self.assertEqual(r2.needs_attention()[0]["failures"], failures)
                self.assertEqual(len(reports), 4)

    def test_wall_rule_7_durable_start_reopen_refused_start_and_cancellation_race(self) -> None:
        # 1. Failed append_log on start retries via flush before perform runs.
        with tempfile.TemporaryDirectory() as tmp:
            store = _FailingStore(caveat.file_store(tmp))
            lines_at_perform: List[int] = []

            def check_durable(req: caveat.TaskRequest, report: Any) -> None:
                lines = (pathlib.Path(tmp) / "events.jsonl").read_text(encoding="utf-8").strip().split("\n")
                lines_at_perform.append(len(lines))
                self.assertEqual(json.loads(lines[2])["event"], "refund_started")
                self.assertEqual(json.loads(lines[2])["payload"]["key"], req.key)
                report("refunded", {"receipt": "re_durable"})

            with caveat.open_runner(
                REFUND_PROGRAM,
                store,
                agent="runner",
                flush_retry_delay=0.002,
                tasks=[_base_task(perform=check_durable)],
            ) as runner:
                runner.send("request_refund", {"order": "D-1", "amount": 80}, agent="support")
                store.plan["append_log"] = [None, "before", "after"]
                runner.send("approve", {"order": "D-1"}, agent="manager")
                runner.idle()
                self.assertEqual(lines_at_perform, [3])
                final_lines = (pathlib.Path(tmp) / "events.jsonl").read_text(encoding="utf-8").strip().split("\n")
                self.assertEqual(len(final_lines), 4)

        # 2. flag_fraud reopening mid-flight aborts signal; late answer or lookup/stop both work.
        started_a = threading.Event()
        resume_a = threading.Event()
        seen_a: Dict[str, Any] = {}

        def late_pay(req: caveat.TaskRequest, report: Any) -> None:
            started_a.set()
            resume_a.wait(timeout=5.0)
            seen_a["aborted"] = req.signal.is_set()
            seen_a["waiting"] = req.waiting()
            seen_a["res"] = report("refunded", {"receipt": "re_late_1"})

        with caveat.open_runner(
            REFUND_PROGRAM, caveat.memory_store(), agent="runner", tasks=[_base_task(perform=late_pay)]
        ) as r_a:
            r_a.send("request_refund", {"order": "F-1", "amount": 900}, agent="support")
            r_a.send("approve", {"order": "F-1"}, agent="manager")
            self.assertTrue(started_a.wait(timeout=5.0))
            self.assertTrue(r_a.send("flag_fraud", {"order": "F-1"}, agent="fraud")["accepted"])
            resume_a.set()
            r_a.idle()
            self.assertTrue(seen_a["aborted"])
            self.assertFalse(seen_a["waiting"])
            self.assertTrue(seen_a["res"]["accepted"])
            self.assertEqual(
                [e["event"] for e in r_a.explain()["events"]],
                ["request_refund", "approve", "refund_started", "flag_fraud", "refunded"],
            )

        # 3. Cancellation race regression: reopen AND resolve while write_runner_state is in flight.
        for race_mode in ("reopen", "resolve"):
            with tempfile.TemporaryDirectory() as tmp:
                store = _FailingStore(caveat.file_store(tmp))
                write_started = threading.Event()
                allow_finish = threading.Event()

                def hold_write(proceed: Callable[[], None], _text: str) -> None:
                    write_started.set()
                    allow_finish.wait(timeout=5.0)
                    proceed()

                store.plan["write_runner_state"].append(hold_write)
                p_calls = 0
                l_calls = 0

                def count_perform(_req: Any, _rep: Any) -> None:
                    nonlocal p_calls
                    p_calls += 1

                def count_lookup(_req: Any, _rep: Any) -> None:
                    nonlocal l_calls
                    l_calls += 1

                with caveat.open_runner(
                    REFUND_PROGRAM,
                    store,
                    agent="runner",
                    tasks=[_base_task(attempts=3, perform=count_perform, lookup=count_lookup)],
                ) as runner:
                    runner.send("request_refund", {"order": f"RACE-{race_mode}", "amount": 120}, agent="support")
                    runner.send("approve", {"order": f"RACE-{race_mode}"}, agent="manager")
                    self.assertTrue(write_started.wait(timeout=5.0))
                    if race_mode == "reopen":
                        self.assertTrue(
                            runner.send("flag_fraud", {"order": f"RACE-{race_mode}"}, agent="fraud")["accepted"]
                        )
                    else:
                        self.assertTrue(
                            runner.send("refunded", {"revision": 1, "receipt": "re_ops_race"}, agent="ops")["accepted"]
                        )
                    allow_finish.set()
                    runner.idle()
                    self.assertEqual(p_calls, 0, f"{race_mode}: perform must not run after request stopped waiting")
                    if race_mode == "reopen":
                        self.assertEqual(l_calls, 1)
                        self.assertEqual(runner.needs_attention()[0]["reason"], "stopped")
                        self.assertFalse(runner.needs_attention()[0]["waiting"])
                    else:
                        self.assertEqual(l_calls, 0)
                        self.assertEqual(runner.needs_attention(), ())

        # 4. Refused start persisted in runner.json and not retried across restarts.
        blocked = REFUND_PROGRAM.replace(
            'on refund_started when started == revision reject "This refund has already started.";',
            'on refund_started reject "Starts paused by maintenance window.";',
        )
        with tempfile.TemporaryDirectory() as tmp:
            p_calls = 0

            def bump(_req: Any, _rep: Any) -> None:
                nonlocal p_calls
                p_calls += 1

            with caveat.open_runner(blocked, tmp, agent="runner", tasks=[_base_task(perform=bump)]) as r1:
                r1.send("request_refund", {"order": "M-1", "amount": 60}, agent="support")
                r1.send("approve", {"order": "M-1"}, agent="manager")
                r1.idle()
                self.assertEqual((p_calls, r1.sequence), (0, 2))
                self.assertEqual(r1.needs_attention()[0]["reason"], "start_refused")

            with caveat.open_runner(blocked, tmp, agent="runner", tasks=[_base_task(perform=bump)]) as r2:
                r2.idle()
                self.assertEqual((p_calls, r2.sequence), (0, 2))
                self.assertEqual(r2.needs_attention()[0]["reason"], "start_refused")


class TestCrashRestartAndLocks(unittest.TestCase):
    def test_crash_and_restart_matrix(self) -> None:
        # 1. write_runner_state fails before perform -> restart resumes recorded key from events.jsonl.
        with tempfile.TemporaryDirectory() as tmp:
            store = _FailingStore(caveat.file_store(tmp))
            store.plan["write_runner_state"].append("before")
            first_perform = 0

            def count1(_req: Any, _rep: Any) -> None:
                nonlocal first_perform
                first_perform += 1

            with caveat.open_runner(
                REFUND_PROGRAM,
                store,
                agent="runner",
                generate_key=lambda _ctx: "rk_crash_1",
                tasks=[_base_task(perform=count1)],
            ) as r1:
                r1.send("request_refund", {"order": "K-1", "amount": 110}, agent="support")
                r1.send("approve", {"order": "K-1"}, agent="manager")
                r1.idle()
            self.assertEqual(first_perform, 0)

            resumed_keys: List[str] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp,
                agent="runner",
                generate_key=lambda _ctx: "rk_unused",
                tasks=[
                    _base_task(
                        perform=lambda req, rep: (resumed_keys.append(req.key), rep("refunded", {"receipt": "re_k1"}))
                    )
                ],
            ) as r2:
                r2.idle()
                self.assertEqual(resumed_keys, ["rk_crash_1"])
                self.assertEqual(r2.sequence, 4)

        # 2. Crash mid-lookup -> restart does not repeat lookup, sends stop directly.
        with tempfile.TemporaryDirectory() as tmp:
            in_lookup = threading.Event()

            def boom(_req: Any, _rep: Any) -> None:
                raise RuntimeError("boom")

            def hang_lookup(req: caveat.TaskRequest, _rep: Any) -> None:
                in_lookup.set()
                req.signal.wait(timeout=5.0)

            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp,
                agent="runner",
                tasks=[_base_task(attempts=1, perform=boom, lookup=hang_lookup)],
            ) as r1:
                r1.send("request_refund", {"order": "K-3", "amount": 330}, agent="support")
                r1.send("approve", {"order": "K-3"}, agent="manager")
                self.assertTrue(in_lookup.wait(timeout=5.0))

            p2 = 0
            l2 = 0

            def p2_fn(_req: Any, _rep: Any) -> None:
                nonlocal p2
                p2 += 1

            def l2_fn(_req: Any, _rep: Any) -> None:
                nonlocal l2
                l2 += 1

            with caveat.open_runner(
                REFUND_PROGRAM, tmp, agent="runner", tasks=[_base_task(attempts=1, perform=p2_fn, lookup=l2_fn)]
            ) as r2:
                r2.idle()
                self.assertEqual((p2, l2), (0, 0))
                self.assertEqual(r2.needs_attention()[0]["reason"], "stopped")

        # 3. Started then reopened while offline -> restart skips perform and runs lookup/stop.
        with tempfile.TemporaryDirectory() as tmp:
            with caveat.open_host(REFUND_PROGRAM, tmp, log=True) as host:
                host.send("request_refund", {"order": "K-4", "amount": 440}, agent="support")
                host.send("approve", {"order": "K-4"}, agent="manager")
                host.send("refund_started", {"revision": 1, "key": "rk_k4"}, agent="runner")
                host.send("flag_fraud", {"order": "K-4"}, agent="fraud")

            p_calls = 0
            seen_lookup_keys: List[str] = []

            def bump_p(_req: Any, _rep: Any) -> None:
                nonlocal p_calls
                p_calls += 1

            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp,
                agent="runner",
                tasks=[
                    _base_task(
                        attempts=3,
                        perform=bump_p,
                        lookup=lambda req, _rep: seen_lookup_keys.append(req.key),
                    )
                ],
            ) as r:
                r.idle()
                self.assertEqual(p_calls, 0)
                self.assertEqual(seen_lookup_keys, ["rk_k4"])
                self.assertEqual(r.needs_attention()[0]["reason"], "stopped")
                self.assertFalse(r.needs_attention()[0]["waiting"])

    def test_single_writer_lock_and_sigkill_reclamation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store_dir = pathlib.Path(tmp) / "store"
            program_path = pathlib.Path(tmp) / "refund.cav"
            program_path.write_text(REFUND_PROGRAM, encoding="utf-8")

            # Same-process lock conflicts.
            with caveat.open_runner(REFUND_PROGRAM, store_dir, agent="runner", tasks=[_base_task()]):
                with self.assertRaises(caveat.RunnerError) as err:
                    caveat.open_runner(REFUND_PROGRAM, store_dir, agent="runner", tasks=[_base_task()])
                self.assertIn("held by another open host", str(err.exception))
                with self.assertRaises(caveat.StarterError) as herr:
                    caveat.open_host(REFUND_PROGRAM, store_dir, log=True)
                self.assertIn("held by another open host", str(herr.exception))

            # Cross-process hard kill -> parent reclaims lock immediately.
            holder_code = (
                "import pathlib, sys, time, caveat_lang as caveat\n"
                "src = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')\n"
                "r = caveat.open_runner(src, sys.argv[2], agent='runner', tasks=[{\n"
                "  'agent': 'payments', 'answers': 'refund', 'start': 'refund_started', 'stop': 'refund_stopped',\n"
                "  'perform': lambda req, rep: req.signal.wait(60),\n"
                "}])\n"
                "r.send('request_refund', {'order': 'LOCK-1', 'amount': 100}, agent='support')\n"
                "r.send('approve', {'order': 'LOCK-1'}, agent='manager')\n"
                "while r.sequence < 3:\n"
                "    time.sleep(0.01)\n"
                "print('locked', flush=True)\n"
                "time.sleep(60)\n"
            )
            child = subprocess.Popen(
                [sys.executable, "-c", holder_code, str(program_path), str(store_dir)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert child.stdout is not None
                line = child.stdout.readline().strip()
                self.assertEqual(line, "locked")
                with self.assertRaises(caveat.RunnerError) as err:
                    caveat.open_runner(REFUND_PROGRAM, store_dir, agent="runner", tasks=[_base_task()])
                self.assertIn("held by another open host", str(err.exception))
                child.kill()
                child.wait(timeout=5)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)
                if child.stdout is not None:
                    child.stdout.close()
                if child.stderr is not None:
                    child.stderr.close()

            answered: List[str] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                store_dir,
                agent="runner",
                tasks=[
                    _base_task(
                        attempts=2,
                        perform=lambda req, rep: (answered.append(req.id), rep("refunded", {"receipt": "re_reclaimed"})),
                    )
                ],
            ) as recovered:
                recovered.idle()
                self.assertEqual(answered, ["refund@1"])
                self.assertEqual(recovered.sequence, 4)
                self.assertEqual(recovered.view()["bindings"]["refund"]["status"], "paid or failed")


class TestRunServerAndCli(unittest.TestCase):
    def test_create_run_server_and_cli_stdio_http_and_exit_2(self) -> None:
        # 1. Direct create_run_server checks.
        with caveat.open_runner(
            REFUND_PROGRAM,
            caveat.memory_store(),
            agent="runner",
            tasks=[_base_task(perform=lambda req, rep: rep("refunded", {"receipt": f"re_{req.revision}"}))],
        ) as runner:
            server = caveat.create_run_server(runner, program="refund.cav", store_path="mem")
            self.assertEqual(server.ready["schema"], caveat.RUN_SCHEMA)
            self.assertTrue(server.ready["ready"])

            def send(obj: Dict[str, Any]) -> Dict[str, Any]:
                return server.handle(json.dumps(obj))["response"]

            self.assertEqual(
                send({"id": 1, "op": "dispatch", "event": "request_refund", "agent": "support", "payload": {"order": "S-1", "amount": 50}})["outcome"],
                "accepted",
            )
            self.assertEqual(
                send({"id": 2, "op": "dispatch", "event": "approve", "agent": "manager", "payload": {"order": "S-1"}})["outcome"],
                "accepted",
            )
            self.assertEqual(send({"id": 3, "op": "idle"})["sequence"], 4)
            self.assertEqual(send({"id": 4, "op": "view"})["view"]["bindings"]["refund"]["status"], "paid or failed")
            self.assertEqual(send({"id": 5, "op": "snapshot"})["snapshot"]["sequence"], 4)
            self.assertEqual(len(send({"id": 6, "op": "explain"})["report"]["events"]), 4)
            self.assertTrue(send({"id": 7, "op": "dependents", "of": "tickets"})["ok"])
            self.assertEqual(send({"id": 8, "op": "needsAttention"})["requests"], [])

            # Reserved agents and permanently refused ops.
            self.assertEqual(
                send({"id": 9, "op": "dispatch", "event": "refund_started", "agent": "runner", "payload": {"revision": 1, "key": "x"}})["code"],
                "wrong_agent",
            )
            self.assertEqual(
                send({"id": 10, "op": "dispatch", "event": "refunded", "agent": "payments", "payload": {"revision": 1, "receipt": "x"}})["code"],
                "wrong_agent",
            )
            self.assertEqual(send({"id": 11, "op": "restore", "save": "{}"})["error"]["kind"], "request")
            self.assertEqual(send({"id": 12, "op": "drainArchive"})["error"]["kind"], "request")

            # The undo list of the runner's session (Untrusted Sources 0.1, section 3); it takes no field.
            undo = send({"id": 14, "op": "undoList"})
            self.assertEqual(undo, {"id": 14, "ok": True, "report": caveat.undo_list(runner.snapshot())})
            self.assertEqual((undo["report"]["schema"], undo["report"]["sequence"]), (caveat.UNDO_SCHEMA, runner.sequence))
            self.assertEqual(send({"id": 15, "op": "undoList", "of": "tickets"})["error"]["kind"], "request")
            closed = server.handle(json.dumps({"id": 13, "op": "close"}))
            self.assertTrue(closed["response"]["ok"])
            self.assertEqual(closed["exit"], 0)

        # 2. CLI: exit 2, stdio (both tasks list and register() decorator module), and --http 0.
        with tempfile.TemporaryDirectory() as tmp:
            program_path = pathlib.Path(tmp) / "refund.cav"
            tasks_list_path = pathlib.Path(tmp) / "tasks_list.py"
            tasks_reg_path = pathlib.Path(tmp) / "tasks_reg.py"
            program_path.write_text(REFUND_PROGRAM, encoding="utf-8")
            tasks_list_path.write_text(
                "agent = 'runner'\n"
                "def pay(request, report):\n"
                "    report('refunded', {'receipt': f're_cli_{request.revision}'})\n"
                "tasks = [{'agent': 'payments', 'answers': 'refund', 'start': 'refund_started', 'stop': 'refund_stopped', 'attempts': 2, 'timeout': 5.0, 'perform': pay}]\n",
                encoding="utf-8",
            )
            tasks_reg_path.write_text(
                "agent = 'runner'\n"
                "def register(runner):\n"
                "    @runner.task(agent='payments', answers='refund', start='refund_started', stop='refund_stopped')\n"
                "    def pay(request, report):\n"
                "        report('refunded', {'receipt': f're_reg_{request.revision}'})\n",
                encoding="utf-8",
            )

            # Exit status 2 on invalid CLI arguments.
            for bad in (
                ["run", str(program_path)],
                ["run", "--tasks", str(tasks_list_path), str(program_path)],
                ["run", "--tasks", str(tasks_list_path), "--store", str(pathlib.Path(tmp) / "s0"), "--allow-restore", str(program_path)],
                ["run", "--tasks", str(tasks_list_path), "--store", str(pathlib.Path(tmp) / "s0"), "--allow-drain-archive", str(program_path)],
                ["run", "--tasks", str(pathlib.Path(tmp) / "missing.py"), "--store", str(pathlib.Path(tmp) / "s0"), str(program_path)],
            ):
                res = subprocess.run([sys.executable, "-m", "caveat_lang", *bad], capture_output=True, text=True, timeout=15)
                self.assertEqual(res.returncode, 2, f"expected 2 for {bad}: {res.stdout}{res.stderr}")

            # Stdio mode with both tasks_list.py and register() decorator tasks_reg.py.
            for label, mod_path in (("list", tasks_list_path), ("register", tasks_reg_path)):
                store_dir = pathlib.Path(tmp) / f"stdio-{label}"
                stdin_lines = "\n".join(
                    [
                        json.dumps({"id": 1, "op": "dispatch", "event": "request_refund", "agent": "support", "payload": {"order": "CLI-1", "amount": 70}}),
                        json.dumps({"id": 2, "op": "dispatch", "event": "approve", "agent": "manager", "payload": {"order": "CLI-1"}}),
                        json.dumps({"id": 3, "op": "idle"}),
                        json.dumps({"id": 4, "op": "view"}),
                        json.dumps({"id": 5, "op": "dispatch", "event": "refunded", "agent": "payments", "payload": {"revision": 1, "receipt": "forged"}}),
                        json.dumps({"id": 6, "op": "restore", "save": "{}"}),
                        json.dumps({"id": 7, "op": "drainArchive"}),
                        json.dumps({"id": 8, "op": "needsAttention"}),
                        json.dumps({"id": 9, "op": "close"}),
                    ]
                ) + "\n"
                res = subprocess.run(
                    [sys.executable, "-m", "caveat_lang", "run", "--tasks", str(mod_path), "--store", str(store_dir), str(program_path)],
                    input=stdin_lines,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                out = [json.loads(line) for line in res.stdout.strip().splitlines()]
                self.assertEqual(out[0]["schema"], caveat.RUN_SCHEMA)
                self.assertTrue(out[0]["ready"])
                self.assertEqual(out[3]["sequence"], 4)
                self.assertEqual(out[4]["view"]["bindings"]["refund"]["status"], "paid or failed")
                self.assertEqual(out[5]["code"], "wrong_agent")
                self.assertEqual(out[6]["error"]["kind"], "request")
                self.assertEqual(out[7]["error"]["kind"], "request")
                self.assertEqual(out[8]["requests"], [])
                self.assertTrue(out[9]["ok"])

            # --http 0 mode without and with --allow-close.
            for allow_close in (False, True):
                store_dir = pathlib.Path(tmp) / (f"http-{allow_close}")
                args = [
                    sys.executable,
                    "-m",
                    "caveat_lang",
                    "run",
                    "--http",
                    "0",
                    "--tasks",
                    str(tasks_list_path),
                    "--store",
                    str(store_dir),
                ]
                if allow_close:
                    args.append("--allow-close")
                args.append(str(program_path))
                child = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                try:
                    assert child.stdout is not None
                    ready = json.loads(child.stdout.readline())
                    self.assertEqual(ready["schema"], caveat.RUN_SCHEMA)
                    self.assertTrue(ready["ready"])
                    http_info = ready["http"]
                    self.assertRegex(http_info["url"], r"^http://127\.0\.0\.1:\d+$")
                    self.assertEqual(http_info["disabled"], [] if allow_close else ["close"])
                    url = f"{http_info['url']}/"
                    auth = {"Authorization": f"Bearer {http_info['token']}"}

                    self.assertEqual(_http_post(url, json.dumps({"op": "view"}))["status"], 401)
                    self.assertEqual(
                        _http_post(url, json.dumps({"op": "view"}), {**auth, "Origin": "https://evil.example"})["status"],
                        403,
                    )
                    self.assertEqual(
                        _http_post(url, json.dumps({"op": "view"}), {**auth, "Host": "evil.example"})["status"],
                        403,
                    )

                    self.assertEqual(
                        _http_post(
                            url,
                            json.dumps({"id": 1, "op": "dispatch", "event": "request_refund", "agent": "support", "payload": {"order": "HTTP-1", "amount": 90}}),
                            auth,
                        )["json"]["outcome"],
                        "accepted",
                    )
                    self.assertEqual(
                        _http_post(
                            url,
                            json.dumps({"id": 2, "op": "dispatch", "event": "approve", "agent": "manager", "payload": {"order": "HTTP-1"}}),
                            auth,
                        )["json"]["outcome"],
                        "accepted",
                    )
                    self.assertEqual(_http_post(url, json.dumps({"id": 3, "op": "idle"}), auth)["json"]["sequence"], 4)
                    self.assertEqual(
                        _http_post(
                            url,
                            json.dumps({"id": 4, "op": "dispatch", "event": "refund_started", "agent": "runner", "payload": {"revision": 1, "key": "k"}}),
                            auth,
                        )["json"]["code"],
                        "wrong_agent",
                    )
                    self.assertEqual(_http_post(url, json.dumps({"id": 5, "op": "restore", "save": "{}"}), auth)["status"], 400)
                    self.assertEqual(_http_post(url, json.dumps({"id": 6, "op": "drainArchive"}), auth)["status"], 400)

                    closed = _http_post(url, json.dumps({"id": 7, "op": "close"}), auth)
                    if allow_close:
                        self.assertEqual(closed["status"], 200)
                        self.assertTrue(closed["json"]["ok"])
                        self.assertEqual(child.wait(timeout=5), 0)
                    else:
                        self.assertEqual(closed["status"], 403)
                        self.assertIn("close is disabled over HTTP", closed["json"]["error"]["message"])
                        child.terminate()
                        child.wait(timeout=5)
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=5)
                    if child.stdout is not None:
                        child.stdout.close()
                    if child.stderr is not None:
                        child.stderr.close()


    def test_D122_cli_writes_one_stderr_line_for_each_failed_try_and_lookup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            program_path = pathlib.Path(tmp) / "refund.cav"
            tasks_path = pathlib.Path(tmp) / "tasks_failing.py"
            program_path.write_text(REFUND_PROGRAM, encoding="utf-8")
            tasks_path.write_text(
                "agent = 'runner'\n"
                "tries = 0\n"
                "def pay(request, report):\n"
                "    global tries\n"
                "    tries += 1\n"
                "    if tries == 1:\n"
                "        raise RuntimeError('provider said 502')\n"
                "def look(request, report):\n"
                "    pass\n"
                "tasks = [{'agent': 'payments', 'answers': 'refund',\n"
                "          'start': 'refund_started', 'stop': 'refund_stopped',\n"
                "          'attempts': 2, 'timeout': 5.0, 'perform': pay, 'lookup': look}]\n",
                encoding="utf-8",
            )
            requests = [
                {
                    "id": 1,
                    "op": "dispatch",
                    "event": "request_refund",
                    "agent": "support",
                    "payload": {"order": "E-1", "amount": 70},
                },
                {"id": 2, "op": "dispatch", "event": "approve", "agent": "manager", "payload": {"order": "E-1"}},
                {"id": 3, "op": "idle"},
                {"id": 4, "op": "needsAttention"},
                {"id": 5, "op": "close"},
            ]
            res = subprocess.run(
                [
                    sys.executable, "-m", "caveat_lang", "run", "--tasks", str(tasks_path),
                    "--store", str(pathlib.Path(tmp) / "store"), str(program_path),
                ],
                input="".join(json.dumps(item) + "\n" for item in requests),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(
                res.stderr,
                "caveat run: refund@1 perform try 1 error: provider said 502\n"
                "caveat run: refund@1 perform try 2 no_answer\n"
                "caveat run: refund@1 lookup no_answer\n",
            )
            lines = [json.loads(line) for line in res.stdout.strip().splitlines()]
            self.assertEqual(
                next(line for line in lines if line.get("id") == 4)["requests"][0]["failures"],
                [
                    {"step": "perform", "attempt": 1, "reason": "error"},
                    {"step": "perform", "attempt": 2, "reason": "no_answer"},
                    {"step": "lookup", "reason": "no_answer"},
                ],
            )


class TestRunnerDefaults(unittest.TestCase):
    """open_runner's ``defaults`` and ``--defaults`` (spec/caveat-defaults-0.1.md, "Asking for the defaults").

    Each test says what holds in every release, or says it by this release's
    own defaults (``caveat.DEFAULTS``), so nothing here is edited when those change.
    """

    def test_explain_sends_its_log_again_under_the_defaults_its_session_has(self) -> None:
        # A program the two defaults read differently: it calls min in a rule
        # (spec/caveat-defaults-0.1.md, "Affected programs"). A fresh session
        # of it has the release's own defaults, and says so.
        source = REFUND_PROGRAM + "state least = 0;\non approve set least = min(asked, started);\n"
        with caveat.open(source) as own:
            self.assertEqual(own.defaults, caveat.DEFAULTS)
        # Every session the runner or its host opens, with what it asked for.
        asked: List[Optional[int]] = []
        real_open = caveat.open

        def watching(text: str, *, defaults: Optional[int] = None) -> caveat.Session:
            asked.append(defaults)
            return real_open(text, defaults=defaults)  # type: ignore[arg-type]

        def explained(runner: Any) -> List[Optional[int]]:
            del asked[:]
            report = runner.explain()
            self.assertEqual([event["outcome"]["outcome"] for event in report["events"]], ["accepted"])
            return list(asked)

        def request(runner: Any) -> None:
            sent = runner.send("request_refund", {"order": "A-1", "amount": 20}, agent="support")
            self.assertTrue(sent["accepted"])

        with mock.patch.object(caveat, "open", watching):
            # A store whose session a host opened under Caveat 1's defaults.
            store = caveat.memory_store()
            with caveat.open_runner(source, store, agent="runner", tasks=[_base_task()], defaults=1) as runner:
                self.assertEqual(asked, [1])
                request(runner)
                self.assertEqual(explained(runner), [1])
            # Opened again and asked for nothing, the session keeps the
            # defaults its checkpoint names, and its log is read as it reads.
            with caveat.open_runner(source, store, agent="runner", tasks=[_base_task()]) as runner:
                self.assertEqual(explained(runner), [1])
            # A store opened unasked is read under the release's own.
            del asked[:]
            with caveat.open_runner(source, caveat.memory_store(), agent="runner", tasks=[_base_task()]) as runner:
                self.assertEqual(asked, [None])
                request(runner)
                self.assertEqual(explained(runner), [caveat.DEFAULTS])

    def test_the_choice_is_checked_before_the_store_is_touched(self) -> None:
        class Untouched:
            def __getattr__(self, name: str) -> Any:
                raise AssertionError(f"the store was reached for {name}")

        for bad in (True, 0, 3, "1"):
            with self.assertRaises(ValueError, msg=repr(bad)) as caught:
                caveat.open_runner(REFUND_PROGRAM, Untouched(), agent="runner", tasks=[_base_task()], defaults=bad)  # type: ignore[arg-type]
            self.assertEqual(str(caught.exception), "defaults must be 1 or 2")

    def test_cli_defaults_option(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            program_path = pathlib.Path(tmp) / "refund.cav"
            tasks_path = pathlib.Path(tmp) / "tasks.py"
            program_path.write_text(REFUND_PROGRAM, encoding="utf-8")
            tasks_path.write_text(
                "agent = 'runner'\n"
                "tasks = [{'agent': 'payments', 'answers': 'refund', 'start': 'refund_started',"
                " 'stop': 'refund_stopped', 'perform': lambda request, report: None}]\n",
                encoding="utf-8",
            )

            def run(*flags: str, store: str, stdin: str = "") -> "subprocess.CompletedProcess[str]":
                args = ["run", *flags, "--tasks", str(tasks_path), "--store", str(pathlib.Path(tmp) / store)]
                return subprocess.run(
                    [sys.executable, "-m", "caveat_lang", *args, str(program_path)],
                    input=stdin,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )

            # Only 1 and 2 name defaults: anything else is a usage error.
            for bad in (["--defaults", "3"], ["--defaults", "one"], ["--defaults", ""]):
                res = run(*bad, store="unused")
                self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
                self.assertEqual(res.stderr, "--defaults needs 1 or 2\n")
                self.assertEqual(res.stdout, "")
            res = subprocess.run(
                [sys.executable, "-m", "caveat_lang", "run", "--tasks", str(tasks_path), "--defaults"],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual((res.returncode, res.stderr), (2, "--defaults needs 1 or 2\n"))
            self.assertFalse((pathlib.Path(tmp) / "unused").exists())

            # Caveat 1's defaults open a session in every release, and a store
            # begun under them opens again without the option.
            close = json.dumps({"id": 1, "op": "close"}) + "\n"
            for flags in (("--defaults", "1"), ()):
                res = run(*flags, store="one", stdin=close)
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                ready = json.loads(res.stdout.splitlines()[0])
                self.assertEqual((ready["schema"], ready["ready"]), (caveat.RUN_SCHEMA, True))

            # The usage text names the option.
            usage = subprocess.run([sys.executable, "-m", "caveat_lang", "--help"], capture_output=True, text=True, timeout=30)
            self.assertIn("[--defaults <1|2>]", usage.stdout)

            if caveat.DEFAULTS == 2:
                return
            # Later defaults than the release's own: reported as a runtime
            # that cannot be used, before the tasks or the store are read.
            res = run("--defaults", "2", store="two")
            self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
            self.assertEqual(
                json.loads(res.stdout),
                {
                    "schema": caveat.RUN_SCHEMA,
                    "ready": False,
                    "error": {
                        "kind": "runtime",
                        "message": "--defaults 2: this runtime reads a program under Caveat 1's defaults "
                        "and opens no session under Caveat 2's",
                    },
                },
            )
            self.assertFalse((pathlib.Path(tmp) / "two").exists())
            if not _can_run_node_parity():
                return
            # `caveat run` writes the same line.
            node = subprocess.run(
                [
                    "node", str(KIT_CLI), "run", "--defaults", "2", "--tasks", str(pathlib.Path(tmp) / "tasks.mjs"),
                    "--store", str(pathlib.Path(tmp) / "node"), str(program_path),
                ],
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual((node.returncode, node.stdout), (2, res.stdout), node.stderr)


class TestJavaScriptParityAndInterop(unittest.TestCase):
    def test_shared_fixture_matches_javascript_runner_byte_for_byte(self) -> None:
        if not _can_run_node_parity():
            self.skipTest("requires node and built dist/pkg-reactive")

        fixture = json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))
        node_driver = (
            "import { readFile } from 'node:fs/promises';\n"
            "import path from 'node:path';\n"
            f"import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};\n"
            f"import {{ openRunner }} from {json.dumps(KIT_RUN.as_uri())};\n"
            f"import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};\n"
            "const runtime = await loadRuntimeFromDirectory();\n"
            "const fixture = JSON.parse(await readFile(process.argv[1], 'utf8'));\n"
            "const item = fixture.cases.find(c => c.id === process.argv[2]);\n"
            "const dir = process.argv[3];\n"
            "const source = fixture.programs[item.program];\n"
            "const tryIndex = new Map();\n"
            "const open = async () => openRunner({\n"
            "  runtime, source, store: await fileStore(dir), agent: 'runner',\n"
            "  generateKey: ({ id }) => item.keys[id],\n"
            "  tasks: [{\n"
            "    agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',\n"
            "    attempts: item.attempts, timeout: 5000,\n"
            "    async perform(request, report) {\n"
            "      const i = tryIndex.get(request.id) ?? 0;\n"
            "      tryIndex.set(request.id, i + 1);\n"
            "      const action = item.script[request.id].perform[i];\n"
            "      if (action.action === 'throw') throw new Error(action.message);\n"
            "      if (action.action === 'report') await report(action.event, action.payload);\n"
            "    },\n"
            "    async lookup(request, report) {\n"
            "      const action = item.script[request.id].lookup;\n"
            "      if (action.action === 'report') await report(action.event, action.payload);\n"
            "    },\n"
            "  }],\n"
            "});\n"
            "let runner = await open();\n"
            "try {\n"
            "  for (const step of item.steps) {\n"
            "    if (step.op === 'send') await runner.send(step.event, step.payload, { agent: step.agent });\n"
            "    else if (step.op === 'idle') await runner.idle();\n"
            "    else if (step.op === 'reopen') { await runner.close(); runner = await open(); }\n"
            "  }\n"
            "  const out = {\n"
            "    snapshot: runner.snapshot(),\n"
            "    view: runner.view(),\n"
            "    explain: await runner.explain(),\n"
            "    needsAttention: runner.needsAttention(),\n"
            "  };\n"
            "  process.stdout.write(JSON.stringify(out));\n"
            "} finally { await runner.close(); }\n"
        )

        for item in fixture["cases"]:
            with tempfile.TemporaryDirectory() as tmp:
                js_dir = pathlib.Path(tmp) / "js"
                py_dir = pathlib.Path(tmp) / "py"
                js_res = subprocess.run(
                    ["node", "--input-type=module", "-e", node_driver, str(PARITY_FIXTURE), item["id"], str(js_dir)],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(js_res.returncode, 0, f"{item['id']} JS failed: {js_res.stderr}")
                js_out = json.loads(js_res.stdout)

                # Run the exact same case in Python.
                source = fixture["programs"][item["program"]]
                try_idx: Dict[str, int] = {}

                def run_perform(request: caveat.TaskRequest, report: Any, sc: Any = item["script"]) -> None:
                    i = try_idx.get(request.id, 0)
                    try_idx[request.id] = i + 1
                    action = sc[request.id]["perform"][i]
                    if action["action"] == "throw":
                        raise RuntimeError(action["message"])
                    if action["action"] == "report":
                        report(action["event"], action["payload"])

                def run_lookup(request: caveat.TaskRequest, report: Any, sc: Any = item["script"]) -> None:
                    action = sc[request.id]["lookup"]
                    if action["action"] == "report":
                        report(action["event"], action["payload"])

                def open_py(it: Any = item, src: str = source, d: pathlib.Path = py_dir) -> caveat.Runner:
                    return caveat.open_runner(
                        src,
                        d,
                        agent="runner",
                        generate_key=lambda ctx: it["keys"][ctx["id"]],
                        tasks=[
                            {
                                "agent": "payments",
                                "answers": "refund",
                                "start": "refund_started",
                                "stop": "refund_stopped",
                                "attempts": it["attempts"],
                                "timeout": 5.0,
                                "perform": run_perform,
                                "lookup": run_lookup,
                            }
                        ],
                    )

                py_runner = open_py()
                try:
                    for step in item["steps"]:
                        if step["op"] == "send":
                            py_runner.send(step["event"], step["payload"], agent=step["agent"])
                        elif step["op"] == "idle":
                            py_runner.idle()
                        elif step["op"] == "reopen":
                            py_runner.close()
                            py_runner = open_py()
                    py_out = {
                        "snapshot": py_runner.snapshot(),
                        "view": py_runner.view(),
                        "explain": py_runner.explain(),
                        "needsAttention": [caveat_run._wire_attention(a) for a in py_runner.needs_attention()],
                    }
                finally:
                    py_runner.close()

                # Byte-for-byte comparison of events.jsonl, runner.json, snapshot, view, explain, and needsAttention!
                self.assertEqual(
                    (py_dir / "events.jsonl").read_bytes(),
                    (js_dir / "events.jsonl").read_bytes(),
                    f"{item['id']}: events.jsonl bytes differ between Python and JS",
                )
                self.assertEqual(
                    (py_dir / "runner.json").read_bytes(),
                    (js_dir / "runner.json").read_bytes(),
                    f"{item['id']}: runner.json bytes differ between Python and JS",
                )
                self.assertEqual(py_out["snapshot"], js_out["snapshot"], f"{item['id']}: snapshot differs")
                self.assertEqual(py_out["view"], js_out["view"], f"{item['id']}: view differs")
                self.assertEqual(py_out["explain"], js_out["explain"], f"{item['id']}: explain differs")
                self.assertEqual(py_out["needsAttention"], js_out["needsAttention"], f"{item['id']}: needsAttention differs")

    def test_cross_runtime_node_python_lock_and_store_handoff(self) -> None:
        if not _can_run_node_parity():
            self.skipTest("requires node and built dist/pkg-reactive")

        with tempfile.TemporaryDirectory() as tmp:
            store_dir = pathlib.Path(tmp) / "shared-store"
            program_path = pathlib.Path(tmp) / "refund.cav"
            program_path.write_bytes(REFUND_PROGRAM.encode("utf-8"))

            # 1. Node runner holds lock -> Python open_runner refused; Node stops refund@1 and closes.
            node_step1 = (
                "import { readFile } from 'node:fs/promises';\n"
                f"import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};\n"
                f"import {{ openRunner }} from {json.dumps(KIT_RUN.as_uri())};\n"
                f"import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};\n"
                "const runtime = await loadRuntimeFromDirectory();\n"
                "const source = await readFile(process.argv[1], 'utf8');\n"
                "const runner = await openRunner({\n"
                "  runtime, source, store: await fileStore(process.argv[2]), agent: 'runner',\n"
                "  generateKey: ({ revision }) => `rk_handoff_${revision}`,\n"
                "  tasks: [{\n"
                "    agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',\n"
                "    attempts: 1, timeout: 5000,\n"
                "    async perform() { throw new Error('node down'); },\n"
                "    async lookup() {},\n"
                "  }],\n"
                "});\n"
                "await runner.send('request_refund', { order: 'X-1', amount: 150 }, { agent: 'support' });\n"
                "await runner.send('approve', { order: 'X-1' }, { agent: 'manager' });\n"
                "await runner.idle();\n"
                "process.stdout.write('held\\n');\n"
                "await new Promise(resolve => process.stdin.once('data', resolve));\n"
                "process.stdin.destroy();\n"
                "await runner.close();\n"
            )
            child = subprocess.Popen(
                ["node", "--input-type=module", "-e", node_step1, str(program_path), str(store_dir)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert child.stdout is not None and child.stdin is not None
                self.assertEqual(child.stdout.readline().strip(), "held")
                with self.assertRaises(caveat.RunnerError) as err:
                    caveat.open_runner(REFUND_PROGRAM, store_dir, agent="runner", tasks=[_base_task()])
                self.assertIn("held by another open host", str(err.exception))
                child.stdin.write("go\n")
                child.stdin.flush()
                child.stdin.close()
                self.assertEqual(child.wait(timeout=10), 0)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)
                if child.stdin is not None and not child.stdin.closed:
                    child.stdin.close()
                if child.stdout is not None:
                    child.stdout.close()
                if child.stderr is not None:
                    child.stderr.close()

            # 2. Python opens Node's store, sees refund@1 stopped, does NOT repeat perform/lookup, settles via ops, runs refund@2.
            py_performs: List[str] = []
            py_lookups: List[str] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                store_dir,
                agent="runner",
                generate_key=lambda ctx: f"rk_handoff_{ctx['revision']}",
                tasks=[
                    _base_task(
                        attempts=1,
                        perform=lambda req, rep: (py_performs.append(req.id), rep("refunded", {"receipt": "re_py_2"})),
                        lookup=lambda req, _rep: py_lookups.append(req.id),
                    )
                ],
            ) as py_runner:
                py_runner.idle()
                self.assertEqual(py_performs, [])
                self.assertEqual(py_lookups, [])
                self.assertEqual(py_runner.needs_attention()[0]["id"], "refund@1")
                self.assertEqual(py_runner.needs_attention()[0]["key"], "rk_handoff_1")

                # While Python holds lock, Node openRunner is refused!
                node_probe = (
                    "import { readFile } from 'node:fs/promises';\n"
                    f"import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};\n"
                    f"import {{ openRunner }} from {json.dumps(KIT_RUN.as_uri())};\n"
                    f"import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};\n"
                    "const runtime = await loadRuntimeFromDirectory();\n"
                    "const source = await readFile(process.argv[1], 'utf8');\n"
                    "try {\n"
                    "  const r = await openRunner({ runtime, source, store: await fileStore(process.argv[2]), agent: 'runner', tasks: [] });\n"
                    "  await r.close();\n"
                    "  process.exit(1);\n"
                    "} catch (e) {\n"
                    "  process.stdout.write(String(e.message));\n"
                    "}\n"
                )
                probe = subprocess.run(
                    ["node", "--input-type=module", "-e", node_probe, str(program_path), str(store_dir)],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(probe.returncode, 0, probe.stderr)
                self.assertIn("held by another open host", probe.stdout)

                # Settle refund@1 as ops and run refund@2 in Python.
                self.assertTrue(py_runner.send("refunded", {"revision": 1, "receipt": "re_ops_1"}, agent="ops")["accepted"])
                self.assertTrue(py_runner.send("request_refund", {"order": "X-2", "amount": 200}, agent="support")["accepted"])
                self.assertTrue(py_runner.send("approve", {"order": "X-2"}, agent="manager")["accepted"])
                py_runner.idle()
                self.assertEqual(py_performs, ["refund@2"])
                self.assertEqual(py_runner.needs_attention(), ())
                py_explain = py_runner.explain()

            # 3. Node `caveat explain --json` replays the combined Node+Python events.jsonl identically!
            node_explain_res = subprocess.run(
                ["node", str(KIT_CLI), "explain", "--json", str(program_path), str(store_dir / "events.jsonl")],
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(node_explain_res.returncode, 0, node_explain_res.stderr)
            node_explain = json.loads(node_explain_res.stdout)
            node_explain.pop("program", None)
            self.assertEqual(py_explain, node_explain)


if __name__ == "__main__":
    unittest.main()
