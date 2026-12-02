"""End-to-end Python runner demonstration for examples/tasks/selective-pipeline.

Proves that retracting a bad prices batch reopens and reruns ONLY price_cleaner
and report_publisher — rate_cleaner runs once and is NEVER rerun.
"""

from __future__ import annotations

import importlib.util
import pathlib
import tempfile
import threading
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

    # Regression: P1 starts & stalls -> retracted -> P2 (120) finishes -> late P1 answer (100)
    # lands on clean_prices@1 -> new rates batch (110) finishes -> report uses P2 (120 * 110 / 100 = 132),
    # NOT stale P1 (110), while clean_prices@1 retains its late answer 100 in history.
    with tempfile.TemporaryDirectory(prefix="caveat-pipeline-late-demo-") as tmp2:
        p1_started = threading.Event()
        with caveat.open_runner(source, tmp2, agent="runner") as runner:
            @runner.task(
                agent="price_cleaner",
                answers="clean_prices",
                start="clean_prices_started",
                stop="clean_prices_stopped",
                attempts=2,
                timeout=5.0,
            )
            def clean_prices(request: caveat.TaskRequest, report: Any) -> None:
                if request.revision == 1:
                    p1_started.set()
                    request.signal.wait(timeout=5.0)
                    return
                if not request.waiting():
                    return
                raw = next((g for g in request.grounds if g.name.startswith("raw_prices@")), None)
                batch = raw.note if raw and raw.note is not None else f"p-{request.revision}"
                assert request.value is not None
                report("prices_cleaned", {"normalized": round(request.value), "tag": f"{batch}-clean"})

            @runner.task(
                agent="rate_cleaner",
                answers="clean_rates",
                start="clean_rates_started",
                stop="clean_rates_stopped",
                attempts=2,
                timeout=5.0,
            )
            def clean_rates(request: caveat.TaskRequest, report: Any) -> None:
                if not request.waiting():
                    return
                raw = next((g for g in request.grounds if g.name.startswith("raw_rates@")), None)
                batch = raw.note if raw and raw.note is not None else f"r-{request.revision}"
                assert request.value is not None
                report("rates_cleaned", {"normalized": round(request.value), "tag": f"{batch}-clean"})

            @runner.task(
                agent="report_publisher",
                answers="publish_report",
                start="publish_started",
                stop="publish_stopped",
                attempts=2,
                timeout=5.0,
            )
            def publish_report(request: caveat.TaskRequest, report: Any) -> None:
                if not request.waiting():
                    return
                p_g = next((g for g in request.grounds if g.name.startswith("cleaned_prices@")), None)
                r_g = next((g for g in request.grounds if g.name.startswith("cleaned_rates@")), None)
                raw_p = next((g for g in request.grounds if g.name.startswith("raw_prices@")), None)
                raw_r = next((g for g in request.grounds if g.name.startswith("raw_rates@")), None)
                price = p_g.value if p_g and p_g.value is not None else 0.0
                rate = r_g.value if r_g and r_g.value is not None else 100.0
                total = max(1, round((price * rate) / 100.0))
                report("report_published", {"total": total, "report_id": f"rep-{raw_p.note if raw_p else 'p'}-{raw_r.note if raw_r else 'r'}"})

            runner.start()
            runner.send("ingest_prices", {"batch": "P-1", "raw_cents": 100}, agent="feeds")
            assert p1_started.wait(timeout=5.0)
            runner.send("retract_prices", {}, agent="qa")
            runner.send("ingest_prices", {"batch": "P-2", "raw_cents": 120}, agent="feeds")
            runner.idle()

            # Late answer for superseded P-1 (100) arrives after P-2 (120) completed.
            late = runner.send("prices_cleaned", {"revision": 1, "normalized": 100, "tag": "P-1-late"}, agent="ops")
            assert late["accepted"] is True

            # New rates batch R-1 (110) completes and triggers publish_report@1.
            runner.send("ingest_rates", {"batch": "R-1", "raw_bps": 110}, agent="feeds")
            runner.idle()

            assert runner.view()["bindings"]["pipeline"]["report"] == "done"
            assert runner.view()["bindings"]["pipeline"]["last_total"] == 132
            pub1_grounds = sorted(runner.snapshot()["commitment_grounds"]["publish_report@1"]["evidence"])
            assert pub1_grounds == ["cleaned_prices@1", "cleaned_rates@1", "raw_prices@2", "raw_rates@1"]
            price_revs = {r["id"]: r for r in runner.snapshot()["decision_series"]["clean_prices"]["revisions"]}
            assert price_revs["clean_prices@1"]["outcome"]["value"] == 100
            assert price_revs["clean_prices@1"]["outcome"]["because"] == ["late_cleaned_prices@1"]
            assert price_revs["clean_prices@2"]["outcome"]["value"] == 120
            assert price_revs["clean_prices@2"]["outcome"]["because"] == ["cleaned_prices@1"]
            log("Late-answer isolation OK: publish_report@1 computed 132 from P-2 (120 * 110 / 100) while clean_prices@1 kept late answer 100 in history.")


if __name__ == "__main__":
    run_demo()
