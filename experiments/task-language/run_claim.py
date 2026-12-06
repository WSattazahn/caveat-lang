"""Compare one checked guest with the existing offline Python fixture."""
import importlib.util
import json
import pathlib
import sys
import tempfile

import caveat_lang as caveat
from checked_task import checked_component, read_utf8


def main():
    mode, source, scenario, component = sys.argv[1:]
    program = pathlib.Path(source)
    steps = json.loads(pathlib.Path(scenario).read_text(encoding="utf-8"))
    source_text = read_utf8(program)
    options = {}
    if mode == "boxed":
        import wasmtime
        options = {
            "box": caveat.create_wasmtime_box(wasmtime),
            "tasks": [dict(agent="judge", answers="check", start="check_started",
                           stop="check_stopped", attempts=1, timeout=15000,
                           component=checked_component(component, source_text, 'judge'), grant={})],
        }
    elif mode != "reference":
        raise ValueError("unknown test mode")
    with tempfile.TemporaryDirectory(prefix="caveat-claim-") as folder:
        with caveat.open_runner(
            source_text, folder, agent="runner",
            generate_key=lambda req: "claim-" + req["id"], **options,
        ) as runner:
            if mode == "reference":
                # Use the existing in-tree offline judge. Never invoke a model.
                spec = importlib.util.spec_from_file_location("claim_tasks", program.with_name("tasks.py"))
                assert spec and spec.loader
                tasks = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(tasks)
                tasks.register_claim_checker_task(runner, judge=tasks.keyword_judge, attempts=1, documents={
                    "notes-0.1.0": "The package has no runtime dependencies.",
                    "notes-0.1.1": "The package now depends on a library at run time.",
                })
                runner.start()
            views = []
            for step in steps:
                assert runner.send(step["event"], step["payload"], agent="host")["accepted"]
                assert runner.idle(25), "the runner did not settle within 25 seconds"
                view = runner.view()
                assert view["bindings"]["check"]["status"] == step["status"], runner.explain()
                assert view["bindings"]["approval"]["verdict"] == step["verdict"]
                assert view["bindings"]["approval"]["last_confidence"] == step["confidence"]
                views.append(view)
            result = {"views": views, "explain": runner.explain()}
        for filename in ("events.jsonl", "runner.json"):
            result[filename] = (pathlib.Path(folder) / filename).read_bytes().hex()
        print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
