"""End-to-end Python runner demonstration for examples/tasks/claim-checker.

Adapts python/examples/claim_checker.py to the Step 2 task runner:
  - The host reads RELEASE_NOTES.md outside the model and snapshots its text
    into an in-memory mapping keyed by `doc` id.
  - The judge task (keyword judge by default, or Claude with `--tools ""` via
    `--claude`) receives only that text and `report` bound to `check@N` — no
    file-reading or code-running tools.
  - When RELEASE_NOTES.md changes, the host sends `document_changed`; Caveat
    withdraws `docs@1`, reopens `approval@1` while keeping its frozen grounds,
    and runs `check@2` on the updated text.

Usage:
    python examples/tasks/claim-checker/run_demo.py            # offline keyword judge
    python examples/tasks/claim-checker/run_demo.py --claude   # Claude CLI with --tools ""
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import tempfile
from typing import Any, Dict, List

import caveat_lang as caveat

HERE = pathlib.Path(__file__).resolve().parent
PROGRAM_PATH = HERE / "claim_checker.cav"


def _load_local_tasks() -> Any:
    spec = importlib.util.spec_from_file_location("_caveat_example_claim_tasks", HERE / "tasks.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_tasks = _load_local_tasks()
CLAIM = _tasks.CLAIM
DEFAULT_TIMEOUT = _tasks.DEFAULT_TIMEOUT
JudgeFn = _tasks.JudgeFn
claude_no_tools_judge = _tasks.claude_no_tools_judge
keyword_judge = _tasks.keyword_judge
parse_judge_score = _tasks.parse_judge_score
register_claim_checker_task = _tasks.register_claim_checker_task


def run_demo(*, judge: JudgeFn = keyword_judge, timeout: float = DEFAULT_TIMEOUT, quiet: bool = False) -> None:
    def log(msg: str) -> None:
        if not quiet:
            print(msg)

    source = PROGRAM_PATH.read_text(encoding="utf-8")

    # Verify strict integer parsing rejects non-numeric / out-of-range outputs.
    assert parse_judge_score(" 90 \n") == 90
    for bad in ("90 because it says so", "105", "-1", ""):
        try:
            parse_judge_score(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(f"expected ValueError for {bad!r}")

    with tempfile.TemporaryDirectory(prefix="caveat-claim-checker-") as folder:
        workspace = pathlib.Path(folder)
        notes = workspace / "RELEASE_NOTES.md"
        store_dir = workspace / "store"
        documents: Dict[str, str] = {}

        with caveat.open_runner(source, store_dir, agent="runner") as runner:
            register_claim_checker_task(runner, claim=CLAIM, documents=documents, judge=judge, timeout=timeout)
            runner.start()

            # 1. Host reads RELEASE_NOTES.md v0.1.0 outside the model and requests check@1.
            notes.write_text("# 0.1.0\n\nThe package has no runtime dependencies.\n", encoding="utf-8")
            documents["notes-0.1.0"] = notes.read_text(encoding="utf-8")
            runner.send("request_check", {"version": 1, "doc": "notes-0.1.0"}, agent="host")
            runner.idle()

            assert runner.view()["bindings"]["check"]["status"] == "judged"
            assert runner.view()["bindings"]["approval"]["verdict"] == "approved"
            conf1 = runner.view()["bindings"]["approval"]["last_confidence"]
            log(f"v0.1.0 checked: confidence={conf1}, verdict={runner.view()['bindings']['approval']['verdict']}")

            # 2. Document changes -> host withdraws docs@1 (reopening approval@1) and requests check@2.
            notes.write_text("# 0.1.1\n\nThe package now depends on numpy at run time.\n", encoding="utf-8")
            runner.send("document_changed", {}, agent="host")
            assert runner.view()["bindings"]["approval"]["verdict"] == "reopened"

            documents["notes-0.1.1"] = notes.read_text(encoding="utf-8")
            runner.send("request_check", {"version": 2, "doc": "notes-0.1.1"}, agent="host")
            runner.idle()

            assert runner.view()["bindings"]["check"]["status"] == "judged"
            assert runner.view()["bindings"]["approval"]["verdict"] == "reopened"
            conf2 = runner.view()["bindings"]["approval"]["last_confidence"]
            log(f"v0.1.1 checked: confidence={conf2}, verdict={runner.view()['bindings']['approval']['verdict']}")

            # 3. Verify decision history retains approval@1's frozen grounds and reopening reason.
            history = caveat.decision_history(runner.snapshot(), "approval")
            assert len(history) == 1
            assert history[0]["status"] == "reopened"
            assert history[0]["reopened"] is not None
            assert "file_change" in history[0]["reopened"]["because"]
            if not quiet:
                log("Approval log:")
                for rev in history:
                    committed = rev["committed"]
                    reopened = rev["reopened"]
                    line = (
                        f"  {rev['revision']} is {rev['status']}: "
                        f"committed at #{committed['sequence']} on {', '.join(committed['because'])}"
                    )
                    if reopened:
                        line += f"; reopened at #{reopened['sequence']} because of {', '.join(reopened['because'])}"
                    log(line)

        # 4. Replay events.jsonl on a fresh session (no tasks) and explain — proves Wall Rule 5.
        raw_lines = [line for line in (store_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if line]
        replay_events: List[Dict[str, Any]] = []
        with caveat.open(source) as replay_session:
            for line in raw_lines:
                record = json.loads(line)
                outcome = replay_session.dispatch(
                    record["event"],
                    record.get("payload"),
                    agent=record.get("agent"),
                )
                assert isinstance(outcome, caveat.Accepted), f"replay rejected {record}: {outcome}"
                replay_events.append(
                    {
                        "sequence": outcome.snapshot["sequence"],
                        "event": record["event"],
                        "payload": record.get("payload"),
                        "agent": record.get("agent"),
                        "outcome": "accepted",
                        "effects": outcome.snapshot.get("last_effects", []),
                    }
                )
            replayed = caveat.explain(replay_session.snapshot(), events=replay_events)
        assert len(replayed["events"]) == 7


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Claim checker as a Caveat runner task (no file/code tools).")
    parser.add_argument("--claude", action="store_true", help='judge with Claude via `claude -p --tools ""`')
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help="attempt and subprocess timeout in seconds (default: 30)",
    )
    args = parser.parse_args()
    run_demo(judge=claude_no_tools_judge if args.claude else keyword_judge, timeout=args.timeout)
