"""End-to-end Python runner demonstration for examples/tasks/selective-pipeline.

Proves that retracting a bad prices batch reopens and reruns ONLY price_cleaner
and report_publisher — rate_cleaner runs once and is NEVER rerun.
"""

from __future__ import annotations

import importlib.util
import pathlib
import tempfile
from typing import Any

import caveat_lang as caveat

HERE = pathlib.Path(__file__).resolve().parent
PROGRAM_PATH = HERE / "pipeline.cav"


def _load_local_tasks() -> Any:
    spec = importlib.util.spec_from_file_location("_caveat_example_pipeline_tasks", HERE / "tasks.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


register_pipeline_tasks = _load_local_tasks().register_pipeline_tasks


def run_demo(*, quiet: bool = False) -> None:
    def log(msg: str) -> None:
        if not quiet:
            print(msg)

    source = PROGRAM_PATH.read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="caveat-pipeline-demo-") as tmp:
        with caveat.open_runner(source, tmp, agent="runner") as runner:
            counts = register_pipeline_tasks(runner)
            runner.start()

            # Initial run: ingest prices (100) and rates (200 -> 2.00x) -> publish total 200.
            runner.send("ingest_prices", {"batch": "P-1", "raw_cents": 100}, agent="feeds")
            runner.send("ingest_rates", {"batch": "R-1", "raw_bps": 200}, agent="feeds")
            runner.idle()

            assert counts == {"prices": 1, "rates": 1, "publish": 1}
            assert runner.view()["bindings"]["pipeline"]["report"] == "done"
            assert runner.view()["bindings"]["pipeline"]["last_total"] == 200

            # Dependents of raw_prices include clean_prices@1 and publish_report@1, NOT clean_rates@1.
            deps = runner.dependents("raw_prices")
            dep_ids = sorted(d["id"] for d in deps["decisions"])
            assert dep_ids == ["clean_prices@1", "publish_report@1"]

            # QA retracts bad prices batch P-1: clean_prices and publish_report reopen; clean_rates stays done.
            runner.send("retract_prices", {}, agent="qa")
            runner.idle()
            assert runner.view()["bindings"]["pipeline"]["prices"] == "reopened"
            assert runner.view()["bindings"]["pipeline"]["rates"] == "done"
            assert runner.view()["bindings"]["pipeline"]["report"] == "reopened"

            # Corrected prices batch P-2 (120) arrives: ONLY price_cleaner and report_publisher rerun!
            runner.send("ingest_prices", {"batch": "P-2", "raw_cents": 120}, agent="feeds")
            runner.idle()

            assert counts == {"prices": 2, "rates": 1, "publish": 2}
            assert runner.view()["bindings"]["pipeline"]["prices"] == "done"
            assert runner.view()["bindings"]["pipeline"]["rates"] == "done"
            assert runner.view()["bindings"]["pipeline"]["report"] == "done"
            assert runner.view()["bindings"]["pipeline"]["last_total"] == 240

            # Verify publish_report@2 rests on cleaned_prices@2 + reused cleaned_rates@1.
            snap = runner.snapshot()
            pub2_grounds = sorted(snap["commitment_grounds"]["publish_report@2"]["evidence"])
            assert pub2_grounds == ["cleaned_prices@2", "cleaned_rates@1", "raw_prices@2", "raw_rates@1"]

            log(
                f"Selective pipeline OK: counts={counts}, "
                f"last_total={runner.view()['bindings']['pipeline']['last_total']} "
                "(rate_cleaner skipped on prices fix)."
            )


if __name__ == "__main__":
    run_demo()
