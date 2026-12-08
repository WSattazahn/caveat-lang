"""Run Measure 2 blind Python submissions and boxed Wasmtime tasks against caveat_lang."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
TASK_LANG_DIR = HERE.parent
if str(TASK_LANG_DIR) not in sys.path:
    sys.path.insert(0, str(TASK_LANG_DIR))


def run_boxed(program_path: str, component_path: str, spec_json: str) -> None:
    import caveat_lang as caveat
    import wasmtime
    from checked_task import checked_component, read_utf8

    spec = json.loads(spec_json)
    source_text = read_utf8(program_path)
    guest = checked_component(component_path, source_text, spec["agent"])
    with tempfile.TemporaryDirectory(prefix="caveat-tm-wasmtime-") as folder:
        with caveat.open_runner(
            source_text,
            folder,
            agent="runner",
            generate_key=lambda req: "tm-" + req["id"],
            box=caveat.create_wasmtime_box(wasmtime),
            tasks=[
                dict(
                    agent=spec["agent"],
                    answers=spec["answers"],
                    start=spec["start"],
                    stop=spec["stop"],
                    attempts=1,
                    timeout=15000,
                    component=guest,
                    grant={},
                )
            ],
        ) as runner:
            for step in spec["scenarios"]:
                ev, payload, ag = step["send"]
                assert runner.send(ev, payload, agent=ag)["accepted"], step
                assert runner.idle(25), "runner did not settle"
        events_bytes = (pathlib.Path(folder) / "events.jsonl").read_bytes()
        print(json.dumps({"eventsHex": events_bytes.hex()}))


def run_python_task(program_path: str, task_path: str, spec_json: str) -> None:
    import caveat_lang as caveat

    spec = json.loads(spec_json)
    source_text = pathlib.Path(program_path).read_text(encoding="utf-8")
    mod_spec = importlib.util.spec_from_file_location("blind_py_task", task_path)
    assert mod_spec and mod_spec.loader
    mod = importlib.util.module_from_spec(mod_spec)
    sys.modules["blind_py_task"] = mod
    mod_spec.loader.exec_module(mod)
    assert mod.agent == "runner"

    with tempfile.TemporaryDirectory(prefix="caveat-tm-py-") as folder:
        with caveat.open_runner(
            source_text,
            folder,
            agent=mod.agent,
            generate_key=lambda req: "tm-" + req["id"],
        ) as runner:
            mod.register(runner)
            runner.start()
            for step in spec["scenarios"]:
                ev, payload, ag = step["send"]
                assert runner.send(ev, payload, agent=ag)["accepted"], step
                assert runner.idle(25), "runner did not settle"
        events_bytes = (pathlib.Path(folder) / "events.jsonl").read_bytes()
        print(json.dumps({"eventsHex": events_bytes.hex()}))


def main() -> None:
    mode = sys.argv[1]
    if mode == "boxed":
        run_boxed(sys.argv[2], sys.argv[3], sys.argv[4])
    elif mode == "python-task":
        run_python_task(sys.argv[2], sys.argv[3], sys.argv[4])
    else:
        raise ValueError(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
