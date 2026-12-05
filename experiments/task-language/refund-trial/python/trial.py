"""Measure the four Python refund cases using the generated interface and native ledger."""
import argparse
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
    "stale-value": ('f"synthetic-{value:g}"', '"synthetic-500"'),
}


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


def run_refunds(source, module, typed):
    refusal = None
    with typed(caveat_lang.open(source)) as session:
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
            before = session.snapshot_text()
            result = module.report_refund(session, revision, value)
            if not result.accepted:
                assert session.snapshot_text() == before, "The refused report changed the ledger."
                refusal = {"origin": result.origin, "code": result.code, "message": result.message}
                break
        final = session.snapshot()
        receipts = final["reading_streams"]["receipts"]["occurrences"]
        commits = [r for r in final["decision_journal"] if r["change"] == "committed" and r["decision"] == "refund"]
        report = [{"revision": int(r["value"]), "receipt": r["note"]} for r in receipts]
        approved_amounts = [r["value"] for r in commits]
        assert approved_amounts == [500, 450][:len(commits)], approved_amounts
        resolutions = [r for r in final["decision_journal"] if r["change"] == "resolved"]
        resolved = [{"commitment": r["commitment"], "because": r["because"]} for r in resolutions]
        assert [receipt["id"] for receipt in receipts] == [f"receipts@{r['revision']}" for r in report]
        assert resolved == [{"commitment": f"refund@{r['revision']}", "because": [f"receipts@{r['revision']}"]}
                            for r in report], resolved
        result = {"runtime": "rejected" if refusal else "accepted", "recorded": report,
                  "approvedAmounts": approved_amounts, "resolved": resolved}
        if refusal:
            result["refusal"] = refusal
        return result


def run(repo):
    import importlib.metadata

    version = importlib.metadata.version("mypy")
    if version != MYPY_VERSION:
        raise RuntimeError(f"Install the trial's pinned checker: mypy=={MYPY_VERSION} (found {version}).")
    program = repo / "examples/tasks/refund-agent/refund.cav"
    source = program.read_bytes().decode("utf-8")
    author = (HERE / "refund.py").read_text(encoding="utf-8")
    expected = [{"revision": 1, "receipt": "synthetic-500"}, {"revision": 2, "receipt": "synthetic-450"}]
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
                if checked.returncode == 1:
                    assert edit is not None, ("The clean control failed type checking.", checked.stdout, checked.stderr)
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
                    runtime = run_refunds(source, load_module(path.stem, path), typed)
                    row.update({"static": "accepted", **runtime,
                                "matchesExpected": runtime["runtime"] == "accepted" and runtime["recorded"] == expected})
                    if case == "correct":
                        assert row["matchesExpected"], row
                    if case == "stale-value" and runtime["runtime"] == "accepted":
                        assert runtime["recorded"] == [expected[0], {"revision": 2, "receipt": "synthetic-500"}], row
                rows.append(row)
        finally:
            sys.path.pop(0)
    return {"arm": "typed Python", "mypy": version, "python": sys.version.split()[0],
            "caveatLang": importlib.metadata.version("caveat-lang"), "results": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True, help="Caveat repository root")
    args = parser.parse_args()
    print(json.dumps(run(args.repo.resolve()), indent=2))
