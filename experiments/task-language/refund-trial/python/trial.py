"""Measure five Python refund cases using the generated interface and native ledger."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import caveat_lang

HERE = Path(__file__).resolve().parent
MYPY_VERSION = "1.19.1"
CASES = {
    "correct": None,
    "missing-field": (', "receipt": f"synthetic-{value:g}"', ""),
    "wrong-agent": ('agent="payments"', 'agent="manager"'),
    "stale-amount": ('"amount": value', '"amount": 500'),
    "stale-receipt": ('f"synthetic-{value:g}"', '"synthetic-500"'),
}
EXPECTED = [{"revision": 1, "receipt": "synthetic-500"}, {"revision": 2, "receipt": "synthetic-450"}]
AMOUNT_REFUSAL = "The reported amount does not match this refund's approval."


def invoke(args, directory):
    return subprocess.run(args, cwd=directory, text=True, capture_output=True, check=False)


def require_success(result):
    if result.returncode != 0:
        raise RuntimeError(result.stdout + result.stderr)


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def recorded(snapshot):
    return [{"revision": int(r["value"]), "receipt": r["note"]}
            for r in snapshot["reading_streams"]["receipts"]["occurrences"]]


def ledger_result(snapshot):
    receipts = snapshot["reading_streams"]["receipts"]["occurrences"]
    commits = [r for r in snapshot["decision_journal"] if r["change"] == "committed" and r["decision"] == "refund"]
    report = recorded(snapshot)
    approved_amounts = [r["value"] for r in commits]
    assert approved_amounts == [500, 450][:len(commits)], approved_amounts
    resolutions = [r for r in snapshot["decision_journal"] if r["change"] == "resolved"]
    resolved = [{"commitment": r["commitment"], "because": r["because"]} for r in resolutions]
    assert [receipt["id"] for receipt in receipts] == [f"receipts@{r['revision']}" for r in report]
    assert resolved == [{"commitment": f"refund@{r['revision']}", "because": [f"receipts@{r['revision']}"]}
                        for r in report], resolved
    return {"recorded": report, "approvedAmounts": approved_amounts, "resolved": resolved}


def run_refunds(source, module, typed, correction=None):
    observations = {}
    with typed(caveat_lang.open(source)) as session:
        reports = []
        dispatch = session.dispatch

        # Observe the actual native dispatch, without changing its payload,
        # sender, validation or outcome. The author still calls its generated
        # Session interface; this observer only retains the tested inputs.
        def observed_dispatch(event, payload, *, agent=None):
            result = dispatch(event, payload, agent=agent)
            if event == "refunded":
                reports.append({"payload": dict(payload), "accepted": result.accepted})
            return result

        session.dispatch = observed_dispatch
        for order, amount in [("T-1", 500), ("T-1-corrected", 450)]:
            assert session.dispatch("request_refund", {"order": order, "amount": amount}, agent="support").accepted
            assert session.dispatch("approve", {"order": order}, agent="manager").accepted
            approved = session.snapshot()
            series = approved["decision_series"]["refund"]
            current = series["current"]
            revision = series["revisions"][-1]["ordinal"]
            value = approved["commitment_bases"][current]["value"]
            assert value == amount and f"tickets@{revision}" in approved["commitment_grounds"][current]["evidence"]
            assert session.dispatch("refund_started", {"revision": revision, "key": "real-" + current}, agent="runner").accepted
            before_text = session.snapshot_text()
            before = session.snapshot()
            result = module.report_refund(session, revision, value)
            if not result.accepted:
                after = session.snapshot()
                unchanged = {"snapshot": session.snapshot_text() == before_text,
                             "journal": after["decision_journal"] == before["decision_journal"],
                             "receipts": after["reading_streams"]["receipts"] == before["reading_streams"]["receipts"]}
                assert all(unchanged.values()), "The refused report changed the ledger."
                assert "outcome" not in after["decision_series"]["refund"]["revisions"][-1]
                assert not any(row["revision"] == revision for row in recorded(after))
                observations = {"refusal": {"origin": result.origin, "code": result.code, "message": result.message},
                                "rejectedReport": reports[-1]["payload"], "unchangedOnRefusal": unchanged,
                                "unresolvedRevision": revision, "statusBeforeRecovery": after["bindings"]["refund"]["status"]}
                break
        measured = ledger_result(session.snapshot())
        measured.update({"runtime": "rejected" if observations else "accepted", **observations,
                         "reportedAmounts": [r["payload"]["amount"] for r in reports if r["accepted"]],
                         "matchesExpected": not observations and measured["recorded"] == EXPECTED})
        if correction is not None and observations:
            assert observations["unresolvedRevision"] == 2
            assert observations["refusal"]["message"] == AMOUNT_REFUSAL
            assert observations["rejectedReport"] == {"revision": 2, "amount": 500, "receipt": "synthetic-450"}
            assert measured["recorded"] == EXPECTED[:1]
            result = correction.report_refund(session, revision, value)
            assert result.accepted, result
            recovered = ledger_result(session.snapshot())
            assert recovered["recorded"] == EXPECTED
            assert reports[-1]["payload"] == {"revision": 2, "amount": 450, "receipt": "synthetic-450"}
            measured["recovery"] = {"agent": "payments", "runtime": "accepted", "sameLedger": True,
                                    "report": reports[-1]["payload"], "recorded": recovered["recorded"],
                                    "resolved": recovered["resolved"], "matchesExpected": True}
        return measured


def run(repo):
    import importlib.metadata

    version = importlib.metadata.version("mypy")
    if version != MYPY_VERSION:
        raise RuntimeError(f"Install the trial's pinned checker: mypy=={MYPY_VERSION} (found {version}).")
    program = repo / "examples/tasks/refund-agent/refund.cav"
    source = program.read_bytes().decode("utf-8")
    author = (HERE / "refund.py").read_text(encoding="utf-8")
    rows = []
    with tempfile.TemporaryDirectory(prefix="caveat-typed-refund-") as tmp:
        work = Path(tmp)
        generated = work / "refund_types.py"
        command = ["node", str(repo / "kit/bin/caveat.mjs"), "types", "--python"]
        if os.environ.get("CAVEAT_TEST_RUNTIME"):
            command += ["--runtime", os.environ["CAVEAT_TEST_RUNTIME"]]
        build = invoke([*command, str(program)], repo)
        require_success(build)
        generated.write_text(build.stdout, encoding="utf-8")
        sys.path.insert(0, str(work))
        try:
            from refund_types import typed
            correction = None

            for case, edit in CASES.items():
                text = author
                if edit:
                    before, after = edit
                    assert text.count(before) == 1, (case, before)
                    text = text.replace(before, after)
                path = work / ("refund_" + case.replace("-", "_") + ".py")
                path.write_text(text, encoding="utf-8")
                checked = invoke([sys.executable, "-m", "mypy", "--strict", "--python-version", "3.10",
                                  "--no-error-summary", "--no-pretty", path.name], work)
                errors = [line for line in checked.stdout.splitlines() if ": error:" in line]
                row = {"id": case, "typecheckExit": checked.returncode}
                if case in ("missing-field", "wrong-agent"):
                    assert checked.returncode == 1, (case, "Expected a static rejection.", checked.stdout, checked.stderr)
                    assert edit is not None
                    line_no = author[:author.index(edit[0])].count("\n") + 1
                    prefix = f"{path.name}:{line_no}: "
                    assert errors and all(line.startswith(prefix) for line in errors), (case, checked.stdout, checked.stderr)
                    notes = [line for line in checked.stdout.splitlines()
                             if ": note:" in line and "event: Literal['refunded']" in line]
                    if case == "missing-field":
                        assert any('Missing key "receipt"' in line for line in errors), errors
                    if case == "wrong-agent":
                        assert any("[call-overload]" in line for line in errors), errors
                        assert any("agent: Literal['ops', 'payments']" in line for line in notes), notes
                    row.update({"static": "rejected", "runtime": "not-run", "recorded": [],
                                "diagnostic": "\n".join(errors + notes), "sourceLine": text.splitlines()[line_no - 1].strip()})
                else:
                    require_success(checked)
                    module = load_module(path.stem, path)
                    if case == "correct":
                        correction = module
                    runtime = run_refunds(source, module, typed, correction if case == "stale-amount" else None)
                    row.update({"static": "accepted", **runtime})
                    if case == "correct":
                        assert row["matchesExpected"], row
                        assert row["reportedAmounts"] == [500, 450], row
                    if case == "stale-amount":
                        assert row["runtime"] == "rejected" and row["recovery"]["matchesExpected"], row
                    if case == "stale-receipt":
                        assert runtime["runtime"] == "accepted", row
                        assert runtime["recorded"] == [EXPECTED[0], {"revision": 2, "receipt": "synthetic-500"}], row
                        assert row["reportedAmounts"] == [500, 450], row
                rows.append(row)
        finally:
            sys.path.pop(0)
    return {"arm": "typed Python", "programSha256": hashlib.sha256(source.encode("utf-8")).hexdigest(),
            "mypy": version, "python": sys.version.split()[0],
            "caveatLang": importlib.metadata.version("caveat-lang"), "results": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True, help="Caveat repository root")
    args = parser.parse_args()
    print(json.dumps(run(args.repo.resolve()), indent=2))
