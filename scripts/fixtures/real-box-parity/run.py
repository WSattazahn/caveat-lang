"""Run the same synthetic refund component under the actual Wasmtime host."""
import json
import pathlib
import sys
import tempfile

import caveat_lang as caveat
import wasmtime


def main():
    mode, source, target = sys.argv[1:]
    if mode == "compile":
        wat = pathlib.Path(source).read_text(encoding="utf-8")
        pathlib.Path(target).write_bytes(wasmtime.wat2wasm(wat))
        return
    if mode not in ("run", "stopped"):
        raise ValueError(f"unknown test mode: {mode}")
    # "stopped" runs one order whose every try must fail (D119's second memory).
    orders = [("T-1", 500), ("T-1-corrected", 450)] if mode == "run" else [("T-1", 500)]
    expected = "paid or failed" if mode == "run" else "needs a person"

    with tempfile.TemporaryDirectory(prefix="caveat-real-engine-py-") as directory:
        with caveat.open_runner(
            pathlib.Path(source).read_text(encoding="utf-8"),
            directory,
            agent="runner",
            generate_key=lambda request: "real-" + request["id"],
            box=caveat.create_wasmtime_box(wasmtime),
            tasks=[{
                "agent": "payments", "answers": "refund", "start": "refund_started",
                "stop": "refund_stopped", "attempts": 1, "timeout": 15000,
                "component": target, "grant": {},
            }],
        ) as runner:
            for order, amount in orders:
                assert runner.send("request_refund", {"order": order, "amount": amount}, agent="support")["accepted"]
                assert runner.send("approve", {"order": order}, agent="manager")["accepted"]
                runner.idle(25)
                assert runner.view()["bindings"]["refund"]["status"] == expected, runner.explain()
            result = {"view": runner.view(), "explain": runner.explain()}
        for filename in ("events.jsonl", "runner.json"):
            result[filename] = (pathlib.Path(directory) / filename).read_bytes().hex()
        print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
