"""Python task module for examples/tasks/selective-pipeline/pipeline.cav.

Usable directly with:
    python -m caveat_lang run --tasks examples/tasks/selective-pipeline/tasks.py \
        --store /tmp/pipeline-store examples/tasks/selective-pipeline/pipeline.cav
"""

from __future__ import annotations

from typing import Any, Dict, Optional

import caveat_lang as caveat

agent = "runner"


def register_pipeline_tasks(
    runner: caveat.Runner,
    counts: Optional[Dict[str, int]] = None,
) -> Dict[str, int]:
    counters = counts if counts is not None else {"prices": 0, "rates": 0, "publish": 0}

    @runner.task(
        agent="price_cleaner",
        answers="clean_prices",
        start="clean_prices_started",
        stop="clean_prices_stopped",
        attempts=2,
        timeout=5.0,
    )
    def clean_prices(request: caveat.TaskRequest, report: Any) -> None:
        if not request.waiting():
            return
        counters["prices"] += 1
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
        counters["rates"] += 1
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
        counters["publish"] += 1
        price_ground = next((g for g in request.grounds if g.name.startswith("cleaned_prices@")), None)
        rate_ground = next((g for g in request.grounds if g.name.startswith("cleaned_rates@")), None)
        raw_price = next((g for g in request.grounds if g.name.startswith("raw_prices@")), None)
        raw_rate = next((g for g in request.grounds if g.name.startswith("raw_rates@")), None)
        price = price_ground.value if price_ground and price_ground.value is not None else 0.0
        rate_bps = rate_ground.value if rate_ground and rate_ground.value is not None else 100.0
        total = max(1, round((price * rate_bps) / 100.0))
        p_note = raw_price.note if raw_price and raw_price.note is not None else "p"
        r_note = raw_rate.note if raw_rate and raw_rate.note is not None else "r"
        report("report_published", {"total": total, "report_id": f"rep-{p_note}-{r_note}"})

    return counters


def register(runner: caveat.Runner) -> None:
    """Default CLI entry point for `python -m caveat_lang run --tasks ...`."""
    register_pipeline_tasks(runner)
