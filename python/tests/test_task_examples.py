"""Automated Python verification for the three Step 2 task runner examples:
  1. examples/tasks/refund-agent
  2. examples/tasks/selective-pipeline
  3. examples/tasks/claim-checker
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any, List
from unittest import mock

import caveat_lang as caveat

REPO = pathlib.Path(__file__).resolve().parents[2]
EXAMPLES = REPO / "examples" / "tasks"


def _load_module(name: str, file_path: pathlib.Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _observe_refund_refusals(tasks: Any, runner: Any, payments: Any, directory: str, **options: Any) -> List[Any]:
    """Observe the real callbacks without altering their inputs or report handle."""
    refusals: List[Any] = []
    task = runner.task
    events = pathlib.Path(directory) / "events.jsonl"

    def observe(phase: str, callback: Any) -> Any:
        def invoke(request: Any, report: Any) -> Any:
            before = runner.snapshot()
            events_before = events.read_bytes()
            reports: List[Any] = []

            def forward(event: str, payload: Any) -> Any:
                reports.append((event, payload))
                return report(event, payload)

            try:
                return callback(request, forward)
            except Exception as exc:
                refusals.append({
                    "phase": phase, "request": request.id, "error": str(exc), "reports": reports,
                    "before": before, "after": runner.snapshot(),
                    "events_before": events_before, "events_after": events.read_bytes(),
                })
                raise

        return invoke

    def attach(**config: Any) -> Any:
        register = task(**config)

        def decorate(callback: Any) -> Any:
            handle = register(observe("perform", callback))

            class ObservedHandle:
                def lookup(self, lookup: Any) -> Any:
                    return handle.lookup(observe("lookup", lookup))

            return ObservedHandle()

        return decorate

    with mock.patch.object(runner, "task", side_effect=attach):
        tasks.register_refund_tasks(runner, payments, **options)
    return refusals


class TestTaskRunnerExamples(unittest.TestCase):
    def test_refund_agent_python_demo(self) -> None:
        mod = _load_module("_example_refund_demo", EXAMPLES / "refund-agent" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_refund_agent_reports_provider_amount_and_reconciles(self) -> None:
        tasks = _load_module("_example_refund_amount", EXAMPLES / "refund-agent" / "tasks.py")
        source = (EXAMPLES / "refund-agent" / "refund.cav").read_text(encoding="utf-8")
        for method in ("perform", "lookup"):
            with self.subTest(method=method), tempfile.TemporaryDirectory(prefix="caveat-refund-amount-") as directory:
                class StalePayments(tasks.MockPayments):
                    verify_stale_amount = False

                    def refund(self, **kwargs: Any) -> Any:
                        paid = super().refund(**kwargs)
                        if paid["amount"] == 450:
                            if method == "lookup":
                                raise TimeoutError("the synthetic response was lost; recover by lookup")
                            self.verify_stale_amount = True
                            return {**paid, "amount": 500}
                        return paid

                    def find_by_key(self, key: str) -> Any:
                        paid = super().find_by_key(key)
                        if paid and paid["amount"] == 450 and (method == "lookup" or self.verify_stale_amount):
                            self.verify_stale_amount = False
                            return {**paid, "amount": 500}
                        return paid

                payments = StalePayments()
                with caveat.open_runner(source, directory, agent="runner",
                                        generate_key=lambda request: "amount-" + request["id"]) as runner:
                    tasks.register_refund_tasks(runner, payments, attempts=1)
                    runner.start()
                    for order, amount in [("original", 500), ("corrected", 450)]:
                        self.assertTrue(runner.send("request_refund", {"order": order, "amount": amount}, agent="support")["accepted"])
                        self.assertTrue(runner.send("approve", {"order": order}, agent="manager")["accepted"])
                        runner.idle()
                    state = json.loads((pathlib.Path(directory) / "runner.json").read_text(encoding="utf-8"))
                    refusals = state["requests"]["refund@2"]["refused_reports"]
                    self.assertEqual(len(refusals), 1)
                    self.assertEqual(refusals[0]["payload"]["amount"], 500)
                    self.assertEqual(refusals[0]["rejection"], {
                        "origin": "policy", "code": "reject",
                        "message": "The reported amount does not match this refund's approval.",
                    })
                    if method == "lookup":
                        pending = runner.snapshot()
                        self.assertIsNone(pending["decision_series"]["refund"]["revisions"][1].get("outcome"))
                        self.assertEqual(len(pending["reading_streams"]["receipts"]["occurrences"]), 1)
                        self.assertEqual(runner.view()["bindings"]["refund"]["status"], "needs a person")
                        paid = tasks.MockPayments.find_by_key(payments, "amount-refund@2")
                        self.assertTrue(runner.send("refunded", {
                            "revision": 2, "receipt": paid["id"], "amount": paid["amount"],
                        }, agent="ops")["accepted"])
                    self.assertEqual([
                        {"revision": event["payload"]["revision"], "amount": event["payload"]["amount"]}
                        for event in runner.explain()["events"] if event["event"] == "refunded"
                    ], [{"revision": 1, "amount": 500}, {"revision": 2, "amount": 450}])
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
                    self.assertEqual(payments.calls, 2)

    def test_refund_provider_records_are_detached_from_callers(self) -> None:
        tasks = _load_module("_example_refund_detached", EXAMPLES / "refund-agent" / "tasks.py")
        payments = tasks.MockPayments()
        args = {"order": "order-a", "amount": 450, "idempotency_key": "key-a", "signal": threading.Event()}
        first = payments.refund(**args)
        original = dict(first)
        first.update({"id": "forged", "amount": 500, "order": "other"})
        self.assertEqual(payments.refund(**args), original)
        found = payments.find_by_key("key-a")
        found["id"] = "forged-lookup"
        inspection = payments.by_key
        inspection["key-a"]["paid"] = False
        inspection["invented"] = dict(first)
        self.assertEqual(payments.find_by_key("key-a"), original)
        self.assertEqual(payments.by_key, {"key-a": original})

    def test_refund_borrowed_receipt_is_refused_then_reconciled_on_same_ledger(self) -> None:
        tasks = _load_module("_example_refund_receipt", EXAMPLES / "refund-agent" / "tasks.py")
        source = (EXAMPLES / "refund-agent" / "refund.cav").read_text(encoding="utf-8")

        class BorrowedReceipt(tasks.MockPayments):
            first_id = None
            proposed = None

            def __init__(self) -> None:
                super().__init__()
                self.lookup_keys: List[str] = []

            def refund(self, **kwargs: Any) -> Any:
                paid = super().refund(**kwargs)
                if self.first_id is None:
                    self.first_id = paid["id"]
                    return paid
                self.proposed = {**paid, "id": self.first_id}
                return self.proposed

            def find_by_key(self, key: str) -> Any:
                self.lookup_keys.append(key)
                paid = super().find_by_key(key)
                if self.proposed is not None:
                    # A shared response must not conceal its stale ID by being
                    # changed during the independent provider lookup.
                    self.proposed["id"] = paid["id"]
                return paid

        with tempfile.TemporaryDirectory(prefix="caveat-refund-receipt-") as directory:
            payments = BorrowedReceipt()
            with caveat.open_runner(source, directory, agent="runner",
                                    generate_key=lambda request: "receipt-" + request["id"]) as runner:
                refusals = _observe_refund_refusals(tasks, runner, payments, directory, attempts=1)
                runner.start()
                for order in ("order-a", "order-b"):
                    self.assertTrue(runner.send("request_refund", {"order": order, "amount": 450}, agent="support")["accepted"])
                    self.assertTrue(runner.send("approve", {"order": order}, agent="manager")["accepted"])
                    runner.idle()
                self.assertEqual(len(refusals), 1)
                refusal = refusals[0]
                self.assertEqual((refusal["phase"], refusal["request"]), ("perform", "refund@2"))
                self.assertEqual(refusal["error"], "Payment provider record does not match this refund report.")
                self.assertEqual(refusal["reports"], [])
                self.assertEqual(refusal["before"], refusal["after"])
                self.assertEqual(refusal["events_before"], refusal["events_after"])
                self.assertIsNone(refusal["after"]["decision_series"]["refund"]["revisions"][1].get("outcome"))
                self.assertEqual(len(refusal["after"]["reading_streams"]["receipts"]["occurrences"]), 1)
                self.assertEqual([
                    event["payload"] for event in runner.explain()["events"] if event["event"] == "refunded"
                ], [
                    {"revision": 1, "amount": 450, "receipt": "re_receipt-refund@1"},
                    {"revision": 2, "amount": 450, "receipt": "re_receipt-refund@2"},
                ])
                self.assertEqual(payments.lookup_keys, ["receipt-refund@1", "receipt-refund@2", "receipt-refund@2"])
                self.assertEqual(payments.calls, 2)
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

    def test_refund_untrusted_provider_records_leave_the_request_unresolved(self) -> None:
        tasks = _load_module("_example_refund_unverified", EXAMPLES / "refund-agent" / "tasks.py")
        source = (EXAMPLES / "refund-agent" / "refund.cav").read_text(encoding="utf-8")

        def unavailable(_paid: Any) -> Any:
            raise ConnectionError("the provider record is unavailable")

        cases = {
            "missing": lambda paid: None,
            "unavailable": unavailable,
            "unpaid": lambda paid: {**paid, "paid": False},
            "wrong-order-same-amount": lambda paid: {**paid, "order": "another-order"},
            "blank-id": lambda paid: {**paid, "id": " "},
            "ambiguous-status": lambda paid: {**paid, "declined": True},
            "boolean-amount": lambda paid: {**paid, "amount": True},
            "nonfinite-amount": lambda paid: {**paid, "amount": float("nan")},
            "missing-id": lambda paid: {key: value for key, value in paid.items() if key != "id"},
            "decline-with-wrong-amount": lambda paid: {**paid, "paid": False, "declined": True, "id": None, "amount": 500},
        }
        for name, corrupt in cases.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory(prefix="caveat-refund-unverified-") as directory:
                class UntrustedRecord(tasks.MockPayments):
                    def refund(self, **kwargs: Any) -> Any:
                        paid = super().refund(**kwargs)
                        return corrupt(paid) if name == "decline-with-wrong-amount" else paid

                    def find_by_key(self, key: str) -> Any:
                        return corrupt(super().find_by_key(key))

                payments = UntrustedRecord()
                with caveat.open_runner(source, directory, agent="runner") as runner:
                    refusals = _observe_refund_refusals(tasks, runner, payments, directory, attempts=1)
                    runner.start()
                    self.assertTrue(runner.send("request_refund", {"order": "this-order", "amount": 450}, agent="support")["accepted"])
                    self.assertTrue(runner.send("approve", {"order": "this-order"}, agent="manager")["accepted"])
                    runner.idle()
                    self.assertEqual(len(refusals), 1 if name == "missing" else 2)
                    for refusal in refusals:
                        self.assertEqual(refusal["error"], (
                            "the provider record is unavailable" if name == "unavailable"
                            else "Payment provider record does not match this refund report."
                        ))
                        self.assertEqual(refusal["reports"], [])
                        self.assertEqual(refusal["before"], refusal["after"])
                        self.assertEqual(refusal["events_before"], refusal["events_after"])
                    snapshot = runner.snapshot()
                    self.assertIsNone(snapshot["decision_series"]["refund"]["revisions"][0].get("outcome"))
                    self.assertEqual(snapshot["reading_streams"]["receipts"]["occurrences"], [])
                    self.assertEqual(snapshot["reading_streams"]["failures"]["occurrences"], [])
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "needs a person")
                    self.assertEqual(payments.calls, 1)

    def test_refund_lookup_reconciles_definite_paid_and_declined_records(self) -> None:
        tasks = _load_module("_example_refund_lookup", EXAMPLES / "refund-agent" / "tasks.py")
        source = (EXAMPLES / "refund-agent" / "refund.cav").read_text(encoding="utf-8")
        for kind in ("paid-lost", "declined-lost", "paid-timeout"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(prefix="caveat-refund-lookup-") as directory:
                class LostResponse(tasks.MockPayments):
                    def refund(self, **kwargs: Any) -> Any:
                        super().refund(**kwargs)
                        raise TimeoutError("the provider response was lost")

                payments = (
                    tasks.MockPayments(should_timeout=lambda _ctx: True, record_on_timeout=True)
                    if kind == "paid-timeout" else LostResponse(should_decline=lambda _ctx: kind == "declined-lost")
                )
                with caveat.open_runner(source, directory, agent="runner") as runner:
                    tasks.register_refund_tasks(runner, payments, attempts=1, timeout=0.05)
                    runner.start()
                    self.assertTrue(runner.send("request_refund", {"order": "lookup-order", "amount": 450}, agent="support")["accepted"])
                    self.assertTrue(runner.send("approve", {"order": "lookup-order"}, agent="manager")["accepted"])
                    runner.idle()
                    snapshot = runner.snapshot()
                    self.assertEqual(snapshot["decision_series"]["refund"]["revisions"][0]["outcome"]["value"], 0 if kind == "declined-lost" else 1)
                    self.assertEqual(len(snapshot["reading_streams"]["receipts"]["occurrences"]), 0 if kind == "declined-lost" else 1)
                    self.assertEqual(len(snapshot["reading_streams"]["failures"]["occurrences"]), 1 if kind == "declined-lost" else 0)
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
                    self.assertEqual(payments.calls, 1)

    def test_refund_claimed_decline_requires_matching_provider_evidence(self) -> None:
        tasks = _load_module("_example_refund_claimed_decline", EXAMPLES / "refund-agent" / "tasks.py")
        source = (EXAMPLES / "refund-agent" / "refund.cav").read_text(encoding="utf-8")

        class ClaimedDecline(tasks.MockPayments):
            def refund(self, **kwargs: Any) -> Any:
                paid = super().refund(**kwargs)
                return {**paid, "paid": False, "declined": True, "id": None}

        with tempfile.TemporaryDirectory(prefix="caveat-refund-decline-") as directory:
            payments = ClaimedDecline()
            with caveat.open_runner(source, directory, agent="runner") as runner:
                refusals = _observe_refund_refusals(tasks, runner, payments, directory, attempts=1)
                runner.start()
                self.assertTrue(runner.send("request_refund", {"order": "paid-order", "amount": 450}, agent="support")["accepted"])
                self.assertTrue(runner.send("approve", {"order": "paid-order"}, agent="manager")["accepted"])
                runner.idle()
                self.assertEqual(len(refusals), 1)
                refusal = refusals[0]
                self.assertEqual(refusal["error"], "Payment provider record does not match this refund report.")
                self.assertEqual(refusal["reports"], [])
                self.assertEqual(refusal["before"], refusal["after"])
                self.assertEqual(refusal["events_before"], refusal["events_after"])
                snapshot = runner.snapshot()
                self.assertEqual(snapshot["decision_series"]["refund"]["revisions"][0]["outcome"]["value"], 1)
                self.assertEqual(snapshot["reading_streams"]["failures"]["occurrences"], [])
                self.assertEqual(len(snapshot["reading_streams"]["receipts"]["occurrences"]), 1)
                self.assertEqual(payments.calls, 1)

    def test_selective_pipeline_python_demo(self) -> None:
        mod = _load_module("_example_pipeline_demo", EXAMPLES / "selective-pipeline" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_claim_checker_python_demo(self) -> None:
        mod = _load_module("_example_claim_checker_demo", EXAMPLES / "claim-checker" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_claude_judge_disables_all_tools_and_parses_strictly(self) -> None:
        tasks_mod = _load_module("_example_claim_checker_tasks", EXAMPLES / "claim-checker" / "tasks.py")
        captured: List[List[str]] = []

        class FakePopen:
            def __init__(self, cmd: List[str], **_kwargs: Any) -> None:
                captured.append(list(cmd))
                self.returncode: int = 0

            def poll(self) -> int:
                return self.returncode

            def communicate(self) -> Any:
                return ("92\n", "")

            def terminate(self) -> None:
                return None

            def kill(self) -> None:
                return None

            def wait(self, timeout: Any = None) -> int:
                _ = timeout
                return self.returncode

        with mock.patch.object(subprocess, "Popen", side_effect=FakePopen):
            score = tasks_mod.claude_no_tools_judge("No runtime deps.", "The package has no runtime dependencies.")

        self.assertEqual(score, 92)
        self.assertEqual(len(captured), 1)
        cmd = captured[0]
        self.assertEqual(cmd[0], "claude")
        self.assertIn("-p", cmd)
        # Explicitly verify `--tools ""` is passed so Claude has zero file/code tools.
        tools_index = cmd.index("--tools")
        self.assertEqual(cmd[tools_index + 1], "")

    def test_claude_subprocess_terminated_on_runner_timeout_and_reopen(self) -> None:
        tasks_mod = _load_module("_example_claim_checker_tasks_slow", EXAMPLES / "claim-checker" / "tasks.py")
        source = (EXAMPLES / "claim-checker" / "claim_checker.cav").read_text(encoding="utf-8")
        real_popen = subprocess.Popen

        # 1. Slow child process is terminated promptly when runner attempt timeout fires.
        with tempfile.TemporaryDirectory(prefix="caveat-slow-claude-timeout-") as tmp:
            spawned: List[subprocess.Popen[str]] = []

            def spy_popen(*args: Any, **kwargs: Any) -> subprocess.Popen[str]:
                proc = real_popen(*args, **kwargs)
                spawned.append(proc)
                return proc

            slow_cmd = [sys.executable, "-c", "import time; time.sleep(30); print(90)"]

            def slow_judge(claim: str, text: str, *, signal: Any = None, timeout: float = 0.25) -> int:
                return tasks_mod.claude_no_tools_judge(
                    claim,
                    text,
                    signal=signal,
                    timeout=timeout,
                    command=slow_cmd,
                )

            started_at = time.monotonic()
            with mock.patch.object(subprocess, "Popen", side_effect=spy_popen):
                with caveat.open_runner(source, tmp, agent="runner") as runner:
                    tasks_mod.register_claim_checker_task(
                        runner,
                        documents={"notes-slow": "The package has no runtime dependencies."},
                        judge=slow_judge,
                        attempts=1,
                        timeout=0.25,
                    )
                    runner.start()
                    runner.send("request_check", {"version": 1, "doc": "notes-slow"}, agent="host")
                    runner.idle()
                    elapsed = time.monotonic() - started_at
                    self.assertLess(elapsed, 5.0, f"slow subprocess outlived attempt timeout ({elapsed:.2f}s)")
                    self.assertEqual(len(spawned), 1)
                    spawned[0].wait(timeout=2.0)
                    self.assertIsNotNone(spawned[0].poll(), "child process must be terminated after timeout")
                    self.assertEqual(runner.view()["bindings"]["check"]["status"], "needs a person")
                    self.assertEqual(runner.needs_attention()[0]["reason"], "stopped")

        # 2. Slow child process is cancelled promptly via request.signal when document_changed reopens check@1.
        with tempfile.TemporaryDirectory(prefix="caveat-slow-claude-cancel-") as tmp:
            marker = pathlib.Path(tmp) / "child_started.txt"
            spawned2: List[subprocess.Popen[str]] = []

            def spy_popen2(*args: Any, **kwargs: Any) -> subprocess.Popen[str]:
                proc = real_popen(*args, **kwargs)
                spawned2.append(proc)
                return proc

            slow_cmd2 = [
                sys.executable,
                "-c",
                f"import pathlib, time; pathlib.Path({str(marker)!r}).write_text('started'); time.sleep(30); print(90)",
            ]

            def slow_judge2(claim: str, text: str, *, signal: Any = None, timeout: float = 10.0) -> int:
                return tasks_mod.claude_no_tools_judge(
                    claim,
                    text,
                    signal=signal,
                    timeout=timeout,
                    command=slow_cmd2,
                )

            with mock.patch.object(subprocess, "Popen", side_effect=spy_popen2):
                with caveat.open_runner(source, tmp, agent="runner") as runner:
                    tasks_mod.register_claim_checker_task(
                        runner,
                        documents={"notes-cancel": "The package has no runtime dependencies."},
                        judge=slow_judge2,
                        attempts=1,
                        timeout=10.0,
                    )
                    runner.start()
                    runner.send("request_check", {"version": 1, "doc": "notes-cancel"}, agent="host")
                    deadline = time.monotonic() + 5.0
                    while not marker.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertTrue(marker.exists(), "slow child subprocess did not start in time")

                    cancel_start = time.monotonic()
                    runner.send("document_changed", {}, agent="host")
                    runner.idle()
                    cancel_elapsed = time.monotonic() - cancel_start
                    self.assertLess(cancel_elapsed, 5.0, f"cancellation took too long ({cancel_elapsed:.2f}s)")
                    self.assertEqual(len(spawned2), 1)
                    spawned2[0].wait(timeout=2.0)
                    self.assertIsNotNone(spawned2[0].poll(), "child process must be terminated on cancellation")
                    self.assertEqual(runner.view()["bindings"]["check"]["status"], "reopened")
                    self.assertEqual(runner.view()["bindings"]["approval"]["verdict"], "none")

    def test_python_cli_runs_all_three_example_task_modules_over_stdio(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-task-examples-") as tmp:
            base = pathlib.Path(tmp)

            # 1. refund-agent
            refund_stdin = "\n".join(
                [
                    json.dumps({"id": 1, "op": "dispatch", "event": "request_refund", "agent": "support", "payload": {"order": "PY-1", "amount": 85}}),
                    json.dumps({"id": 2, "op": "dispatch", "event": "approve", "agent": "manager", "payload": {"order": "PY-1"}}),
                    json.dumps({"id": 3, "op": "idle"}),
                    json.dumps({"id": 4, "op": "view"}),
                    json.dumps({"id": 5, "op": "close"}),
                ]
            ) + "\n"
            res = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "caveat_lang",
                    "run",
                    "--tasks",
                    str(EXAMPLES / "refund-agent" / "tasks.py"),
                    "--store",
                    str(base / "refund"),
                    str(EXAMPLES / "refund-agent" / "refund.cav"),
                ],
                input=refund_stdin,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            lines = [json.loads(line) for line in res.stdout.strip().splitlines()]
            self.assertTrue(lines[0]["ready"])
            self.assertEqual(lines[3]["sequence"], 4)
            self.assertEqual(lines[4]["view"]["bindings"]["refund"]["status"], "paid or failed")

            # 2. selective-pipeline
            pipe_stdin = "\n".join(
                [
                    json.dumps({"id": 1, "op": "dispatch", "event": "ingest_prices", "agent": "feeds", "payload": {"batch": "P-1", "raw_cents": 100}}),
                    json.dumps({"id": 2, "op": "dispatch", "event": "ingest_rates", "agent": "feeds", "payload": {"batch": "R-1", "raw_bps": 200}}),
                    json.dumps({"id": 3, "op": "idle"}),
                    json.dumps({"id": 4, "op": "dispatch", "event": "retract_prices", "agent": "qa"}),
                    json.dumps({"id": 5, "op": "dispatch", "event": "ingest_prices", "agent": "feeds", "payload": {"batch": "P-2", "raw_cents": 120}}),
                    json.dumps({"id": 6, "op": "idle"}),
                    json.dumps({"id": 7, "op": "view"}),
                    json.dumps({"id": 8, "op": "close"}),
                ]
            ) + "\n"
            res = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "caveat_lang",
                    "run",
                    "--tasks",
                    str(EXAMPLES / "selective-pipeline" / "tasks.py"),
                    "--store",
                    str(base / "pipeline"),
                    str(EXAMPLES / "selective-pipeline" / "pipeline.cav"),
                ],
                input=pipe_stdin,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            lines = [json.loads(line) for line in res.stdout.strip().splitlines()]
            self.assertTrue(lines[0]["ready"])
            self.assertEqual(lines[7]["view"]["bindings"]["pipeline"]["report"], "done")
            self.assertEqual(lines[7]["view"]["bindings"]["pipeline"]["last_total"], 240)

            # 3. claim-checker
            claim_stdin = "\n".join(
                [
                    json.dumps({"id": 1, "op": "dispatch", "event": "request_check", "agent": "host", "payload": {"version": 1, "doc": "notes-0.1.0"}}),
                    json.dumps({"id": 2, "op": "idle"}),
                    json.dumps({"id": 3, "op": "dispatch", "event": "document_changed", "agent": "host"}),
                    json.dumps({"id": 4, "op": "dispatch", "event": "request_check", "agent": "host", "payload": {"version": 2, "doc": "notes-0.1.1"}}),
                    json.dumps({"id": 5, "op": "idle"}),
                    json.dumps({"id": 6, "op": "view"}),
                    json.dumps({"id": 7, "op": "close"}),
                ]
            ) + "\n"
            res = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "caveat_lang",
                    "run",
                    "--tasks",
                    str(EXAMPLES / "claim-checker" / "tasks.py"),
                    "--store",
                    str(base / "claim"),
                    str(EXAMPLES / "claim-checker" / "claim_checker.cav"),
                ],
                input=claim_stdin,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            lines = [json.loads(line) for line in res.stdout.strip().splitlines()]
            self.assertTrue(lines[0]["ready"])
            self.assertEqual(lines[6]["view"]["bindings"]["check"]["status"], "judged")
            self.assertEqual(lines[6]["view"]["bindings"]["approval"]["verdict"], "reopened")
            self.assertEqual(lines[6]["view"]["bindings"]["approval"]["last_confidence"], 10)


if __name__ == "__main__":
    unittest.main()
