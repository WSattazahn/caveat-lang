"""Run the same synthetic refund component under the actual Wasmtime host."""
import json
import pathlib
import sys
import tempfile

import caveat_lang as caveat
import wasmtime


def main():
    mode, source, target, *rest = sys.argv[1:]
    if mode == "compile":
        wat = pathlib.Path(source).read_text(encoding="utf-8")
        pathlib.Path(target).write_bytes(wasmtime.wat2wasm(wat))
        return
    if mode == "verify-try":
        events_text = pathlib.Path(rest[0]).read_text(encoding="utf-8") if rest else None
        report = caveat.verify_try_inputs(
            box=caveat.create_wasmtime_box(wasmtime),
            try_inputs=pathlib.Path(target).read_text(encoding="utf-8"),
            components=source,
            events=events_text,
        )
        print(json.dumps({
            "json": json.dumps(report, separators=(",", ":"), ensure_ascii=False),
            "text": caveat.format_try_verify(report),
        }, ensure_ascii=True))
        return
    if mode not in ("run", "stopped", "wasi", "try-inputs"):
        raise ValueError(f"unknown test mode: {mode}")
    # "stopped" runs one order whose every try must fail (D119's second memory).
    # "wasi" runs one order of the WASI guest under the grant given as JSON.
    # "try-inputs" runs the baseline with record_try_inputs=True and returns try-inputs.jsonl bytes too.
    orders = [("T-1", 500), ("T-1-corrected", 450)] if mode in ("run", "try-inputs") else [("T-1", 500)]
    expected = "needs a person" if mode == "stopped" else "paid or failed"
    grant = json.loads(rest[0]) if mode == "wasi" else {}
    record_try_inputs = mode == "try-inputs"

    with tempfile.TemporaryDirectory(prefix="caveat-real-engine-py-") as directory:
        with caveat.open_runner(
            pathlib.Path(source).read_text(encoding="utf-8"),
            directory,
            agent="runner",
            generate_key=lambda request: "real-" + request["id"],
            record_try_inputs=record_try_inputs,
            box=caveat.create_wasmtime_box(wasmtime),
            tasks=[{
                "agent": "payments", "answers": "refund", "start": "refund_started",
                "stop": "refund_stopped", "attempts": 1, "timeout": 15000,
                "component": target, "grant": grant,
            }],
        ) as runner:
            for order, amount in orders:
                assert runner.send("request_refund", {"order": order, "amount": amount}, agent="support")["accepted"]
                assert runner.send("approve", {"order": order}, agent="manager")["accepted"]
                assert runner.idle(25), "the runner did not settle within 25 seconds"
                assert runner.view()["bindings"]["refund"]["status"] == expected, runner.explain()
            result = {"view": runner.view(), "explain": runner.explain()}
        filenames = ("events.jsonl", "runner.json", "try-inputs.jsonl") if record_try_inputs else ("events.jsonl", "runner.json")
        for filename in filenames:
            result[filename] = (pathlib.Path(directory) / filename).read_bytes().hex()
        print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
