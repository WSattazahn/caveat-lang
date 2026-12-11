"""Run the same synthetic refund component under the actual Wasmtime host."""
import json
import pathlib
import sys
import tempfile

import caveat_lang as caveat
import wasmtime


def recorded_receipts(snapshot):
    return [{"revision": int(reading["value"]), "receipt": reading["note"]}
            for reading in snapshot["reading_streams"]["receipts"]["occurrences"]]


class ObservedTask:
    """Observe the real report boundary without replacing the component or host."""

    def __init__(self, task, observe):
        self.task = task
        self.observe = observe

    def run_perform(self, request, hooks):
        def report(event, payload):
            return self.observe(request, hooks["report"], event, payload)
        self.task.run_perform(request, {**hooks, "report": report})

    def run_lookup(self, request, hooks):
        self.task.run_lookup(request, hooks)

    def dispose(self):
        self.task.dispose()


class ObservedBox:
    def __init__(self, box, observe):
        self.box = box
        self.engine = box.engine
        self.observe = observe

    def prepare_task(self, **kwargs):
        return ObservedTask(self.box.prepare_task(**kwargs), self.observe)


def main():
    mode, source, target, *rest = sys.argv[1:]
    if mode == "compile":
        wat = pathlib.Path(source).read_text(encoding="utf-8")
        pathlib.Path(target).write_bytes(wasmtime.wat2wasm(wat))
        return
    if mode not in ("run", "checked-run", "checked-try-inputs", "checked-refund-trial", "stopped", "wasi", "try-inputs"):
        raise ValueError(f"unknown test mode: {mode}")
    # "stopped" runs one order whose every try must fail (D119's second memory).
    # "wasi" runs one order of the WASI guest under the grant given as JSON.
    orders = [("T-1", 500)] if mode in ("stopped", "wasi") else [("T-1", 500), ("T-1-corrected", 450)]
    expected = "needs a person" if mode == "stopped" else "paid or failed"
    grant = json.loads(rest[0]) if mode == "wasi" else {}

    record_try_inputs = mode in ("try-inputs", "checked-try-inputs")
    trial = mode == "checked-refund-trial"
    if mode in ("checked-run", "checked-try-inputs", "checked-refund-trial"):
        sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3] / "experiments" / "task-language"))
        from checked_task import checked_component, read_utf8
        program = read_utf8(source)
        target = checked_component(target, program, "payments")
    else:
        program = pathlib.Path(source).read_bytes().decode("utf-8")

    with tempfile.TemporaryDirectory(prefix="caveat-real-engine-py-") as directory:
        observations = {}
        box = caveat.create_wasmtime_box(wasmtime)

        def observe(request, report, event, payload):
            before = runner.snapshot()
            log_path = pathlib.Path(directory) / "events.jsonl"
            before_log = log_path.read_bytes()
            reply = report(event, payload)
            if event == "refunded" and reply.get("accepted") is False:
                after = runner.snapshot()
                revision = next(item for item in after["decision_series"]["refund"]["revisions"] if item["id"] == request["id"])
                receipts = after["reading_streams"]["receipts"]["occurrences"]
                unresolved = revision.get("outcome") is None and not any(
                    reading["value"] == request["revision"] for reading in receipts)
                observations.update({
                    "refusal": reply["rejection"],
                    "rejectedReport": {**payload, "revision": request["revision"]},
                    "unchangedOnRefusal": {
                        "snapshot": before == after,
                        "journal": before["decision_journal"] == after["decision_journal"],
                        "events": before_log == log_path.read_bytes(),
                        "receipts": before["reading_streams"]["receipts"] == after["reading_streams"]["receipts"],
                    },
                    "unresolvedRevision": request["revision"] if unresolved else None,
                })
            return reply

        if trial:
            box = ObservedBox(box, observe)
        with caveat.open_runner(
            program,
            directory,
            agent="runner",
            generate_key=lambda request: "real-" + request["id"],
            record_try_inputs=record_try_inputs,
            box=box,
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
                if not (trial and observations):
                    assert runner.view()["bindings"]["refund"]["status"] == expected, runner.explain()
            if trial and observations:
                assert all(observations["unchangedOnRefusal"].values()), observations
                assert observations["unresolvedRevision"] == 2, observations
                observations["recordedBeforeRecovery"] = recorded_receipts(runner.snapshot())
                observations["statusBeforeRecovery"] = runner.view()["bindings"]["refund"]["status"]
                explanation = runner.explain()
                observations["stopEvents"] = [event["payload"] for event in explanation["events"]
                                              if event["event"] == "refund_stopped"]
                second = next(series for series in explanation["decisions"] if series["name"] == "refund")["revisions"][1]
                assert second.get("outcome") is None, explanation
                assert observations["recordedBeforeRecovery"] == [{"revision": 1, "receipt": "synthetic-500"}], observations
                assert observations["statusBeforeRecovery"] == "needs a person", observations
                assert observations["stopEvents"] == [{"revision": 2}], observations
                recovery = runner.send("refunded", {"revision": 2, "amount": 450, "receipt": "synthetic-450"}, agent="ops")
                assert recovery["accepted"], recovery
                observations["recovery"] = {
                    "agent": "ops", "runtime": "accepted", "sameLedger": True,
                    "recorded": recorded_receipts(runner.snapshot()),
                }
                assert observations["recovery"]["recorded"] == [
                    {"revision": 1, "receipt": "synthetic-500"}, {"revision": 2, "receipt": "synthetic-450"}], observations
                assert runner.view()["bindings"]["refund"]["status"] == "paid or failed"
            result = {"view": runner.view(), "explain": runner.explain()}
            if trial:
                result["observations"] = observations
        filenames = ("events.jsonl", "runner.json", "try-inputs.jsonl") if record_try_inputs else ("events.jsonl", "runner.json")
        for filename in filenames:
            result[filename] = (pathlib.Path(directory) / filename).read_bytes().hex()
        print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
