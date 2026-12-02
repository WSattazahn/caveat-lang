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
import unittest
from typing import Any, List
from unittest import mock

REPO = pathlib.Path(__file__).resolve().parents[2]
EXAMPLES = REPO / "examples" / "tasks"


def _load_module(name: str, file_path: pathlib.Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class TestTaskRunnerExamples(unittest.TestCase):
    def test_refund_agent_python_demo(self) -> None:
        mod = _load_module("_example_refund_demo", EXAMPLES / "refund-agent" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_selective_pipeline_python_demo(self) -> None:
        mod = _load_module("_example_pipeline_demo", EXAMPLES / "selective-pipeline" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_claim_checker_python_demo(self) -> None:
        mod = _load_module("_example_claim_checker_demo", EXAMPLES / "claim-checker" / "run_demo.py")
        mod.run_demo(quiet=True)

    def test_claude_judge_disables_all_tools_and_parses_strictly(self) -> None:
        tasks_mod = _load_module("_example_claim_checker_tasks", EXAMPLES / "claim-checker" / "tasks.py")
        captured: List[List[str]] = []

        def fake_run(cmd: List[str], **_kwargs: Any) -> Any:
            captured.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0, stdout="92\n", stderr="")

        with mock.patch.object(subprocess, "run", side_effect=fake_run):
            score = tasks_mod.claude_no_tools_judge("No runtime deps.", "The package has no runtime dependencies.")

        self.assertEqual(score, 92)
        self.assertEqual(len(captured), 1)
        cmd = captured[0]
        self.assertEqual(cmd[0], "claude")
        self.assertIn("-p", cmd)
        # Explicitly verify `--tools ""` is passed so Claude has zero file/code tools.
        tools_index = cmd.index("--tools")
        self.assertEqual(cmd[tools_index + 1], "")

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
