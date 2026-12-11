"""Command-line entry point for ``python -m caveat_lang run`` (spec/caveat-runner-0.1.md).

This is the only module in ``caveat_lang`` that dynamically loads caller-supplied
Python task modules (``--tasks``).
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import pathlib
import re
import signal
import sys
from collections.abc import Mapping, Sequence
from typing import Any, Dict, List, Optional

from ._box import load_default_wasmtime_box
from ._http import http_listen_error, start_http_server
from ._store import file_store, read_text_file
from .run import RUN_SCHEMA, RunnerError, create_run_server, open_runner

USAGE = """CAVEAT Language for Python — task runner

Usage:
  python -m caveat_lang run [--tasks <module_or_file>]
                            [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]...
                            [--grant-http <agent>=<origin>]...
                            [--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>]...
                            [--grant-clock <agent>]... [--grant-random <agent>]...
                            [--allow-loopback-http <agent>]...
                            [--record-try-inputs]
                            --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>
"""


def _write_json(value: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(value, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _write_run_failure(info: Mapping[str, Any]) -> None:
    """One stderr line for each try, lookup or key that failed (D122), as ``caveat run`` writes it.

    A message on several lines (an engine's trap, say) is joined into one.
    """
    step = f"perform try {info['attempt']}" if info["step"] == "perform" else info["step"]
    error = info.get("error")
    detail = "" if error is None else ": " + re.sub(r"\s*[\r\n]+\s*", " ", str(error))
    sys.stderr.write(f"caveat run: {info['id']} {step} {info.get('reason') or 'error'}{detail}\n")
    sys.stderr.flush()


def _fail_ready(kind: str, message: str) -> int:
    _write_json({"schema": RUN_SCHEMA, "ready": False, "error": {"kind": kind, "message": message}})
    return 2


def _parse_port(raw: str) -> int:
    if not raw.isdigit():
        raise ValueError(f"--http expects an integer port in 0..65535, got {raw}")
    port = int(raw)
    if port < 0 or port > 65535:
        raise ValueError(f"--http expects an integer port in 0..65535, got {raw}")
    return port


def _parse_args(argv: Sequence[str]) -> Dict[str, Any]:
    if not argv or argv[0] in ("-h", "--help", "help"):
        return {"help": True}
    if argv[0] != "run":
        raise ValueError(f"unknown command {argv[0]!r}; expected 'run'")
    options: Dict[str, Any] = {
        "help": False,
        "tasks": None,
        "components": [],
        "grant_http": [],
        "grant_dirs": [],
        "grant_clock": [],
        "grant_random": [],
        "allow_loopback_http": [],
        "record_try_inputs": False,
        "store": None,
        "agent": None,
        "http": None,
        "allow_close": False,
        "files": [],
    }
    index = 1
    while index < len(argv):
        arg = argv[index]
        if arg in ("-h", "--help"):
            options["help"] = True
            return options
        if arg == "--tasks":
            if index + 1 >= len(argv):
                raise ValueError("--tasks requires a module name or .py file path")
            options["tasks"] = argv[index + 1]
            index += 2
        elif arg == "--component":
            if index + 1 >= len(argv):
                raise ValueError("--component requires <agent>:<answers>:<start>:<stop>=<file.wasm>")
            options["components"].append(argv[index + 1])
            index += 2
        elif arg == "--grant-http":
            if index + 1 >= len(argv):
                raise ValueError("--grant-http requires <agent>=<origin>")
            options["grant_http"].append(argv[index + 1])
            index += 2
        elif arg == "--grant-dir":
            if index + 1 >= len(argv):
                raise ValueError("--grant-dir requires <agent>=<ro|rw>:<host_dir>:<guest_dir>")
            options["grant_dirs"].append(argv[index + 1])
            index += 2
        elif arg == "--grant-clock":
            if index + 1 >= len(argv):
                raise ValueError("--grant-clock requires an agent name")
            options["grant_clock"].append(argv[index + 1])
            index += 2
        elif arg == "--grant-random":
            if index + 1 >= len(argv):
                raise ValueError("--grant-random requires an agent name")
            options["grant_random"].append(argv[index + 1])
            index += 2
        elif arg == "--allow-loopback-http":
            if index + 1 >= len(argv):
                raise ValueError("--allow-loopback-http requires an agent name")
            options["allow_loopback_http"].append(argv[index + 1])
            index += 2
        elif arg == "--record-try-inputs":
            options["record_try_inputs"] = True
            index += 1
        elif arg == "--store":
            if index + 1 >= len(argv):
                raise ValueError("--store requires a directory path")
            options["store"] = argv[index + 1]
            index += 2
        elif arg == "--agent":
            if index + 1 >= len(argv):
                raise ValueError("--agent requires an agent name")
            options["agent"] = argv[index + 1]
            index += 2
        elif arg == "--http":
            if index + 1 >= len(argv):
                raise ValueError("--http requires a port number (0..65535)")
            options["http"] = _parse_port(argv[index + 1])
            index += 2
        elif arg == "--allow-close":
            options["allow_close"] = True
            index += 1
        elif arg in ("--allow-restore", "--allow-drain-archive"):
            raise ValueError(f"{arg} is not allowed on caveat run; restore and drainArchive are permanently refused")
        elif arg.startswith("-"):
            raise ValueError(f"unknown option {arg}")
        else:
            options["files"].append(arg)
            index += 1
    if not options["tasks"] and not options["components"]:
        raise ValueError("run requires --tasks <module_or_file> or --component <agent>:<answers>:<start>:<stop>=<file.wasm>")
    if not options["store"]:
        raise ValueError("run requires --store <dir>")
    if len(options["files"]) != 1:
        raise ValueError("run requires exactly one <program.cav> file")
    if options["allow_close"] and options["http"] is None:
        raise ValueError("--allow-close applies only with --http")
    return options


def _parse_cli_component_tasks(options: Dict[str, Any]) -> List[Dict[str, Any]]:
    by_agent: Dict[str, Dict[str, Any]] = {}
    tasks: List[Dict[str, Any]] = []
    for raw in options["components"]:
        eq = raw.find("=")
        if eq <= 0 or eq == len(raw) - 1:
            raise RunnerError("config", f"--component {raw} must have the form <agent>:<answers>:<start>:<stop>=<file.wasm>")
        parts = raw[:eq].split(":")
        comp_file = raw[eq + 1 :]
        if len(parts) != 4 or any(not p for p in parts):
            raise RunnerError("config", f"--component {raw} must name agent:answers:start:stop before =")
        agent_name, answers, start_ev, stop_ev = parts
        if agent_name in by_agent:
            raise RunnerError("config", f"--component specifies agent {agent_name} more than once")
        entry: Dict[str, Any] = {
            "agent": agent_name,
            "answers": answers,
            "start": start_ev,
            "stop": stop_ev,
            "component": comp_file,
            "grant": {},
        }
        by_agent[agent_name] = entry
        tasks.append(entry)

    def grant_target(flag: str, agent_name: str) -> Dict[str, Any]:
        target = by_agent.get(agent_name)
        if target is None:
            raise RunnerError("config", f"{flag} names agent {agent_name}, which has no --component flag")
        return target["grant"]

    for raw in options["grant_http"]:
        eq = raw.find("=")
        if eq <= 0 or eq == len(raw) - 1:
            raise RunnerError("config", f"--grant-http {raw} must have the form <agent>=<origin>")
        grant = grant_target("--grant-http", raw[:eq])
        grant.setdefault("http", []).append(raw[eq + 1 :])

    for raw in options["grant_dirs"]:
        eq = raw.find("=")
        if eq <= 0 or eq == len(raw) - 1:
            raise RunnerError("config", f"--grant-dir {raw} must have the form <agent>=<ro|rw>:<host_dir>:<guest_dir>")
        grant = grant_target("--grant-dir", raw[:eq])
        rest = raw[eq + 1 :]
        if rest.startswith("ro:"):
            mode, pair = "ro", rest[3:]
        elif rest.startswith("rw:"):
            mode, pair = "rw", rest[3:]
        else:
            raise RunnerError("config", f"--grant-dir {raw} must start with ro: or rw: after =")
        last_colon = pair.rfind(":")
        if last_colon <= 0 or last_colon == len(pair) - 1:
            raise RunnerError("config", f"--grant-dir {raw} must separate <host_dir>:<guest_dir> with a colon")
        grant.setdefault("dirs", []).append({"path": pair[:last_colon], "guest": pair[last_colon + 1 :], "mode": mode})

    for agent_name in options["grant_clock"]:
        grant_target("--grant-clock", agent_name)["clock"] = True
    for agent_name in options["grant_random"]:
        grant_target("--grant-random", agent_name)["random"] = True
    for agent_name in options["allow_loopback_http"]:
        grant_target("--allow-loopback-http", agent_name)["allow_loopback_http"] = True
    return tasks


def _load_tasks_module(target: str) -> Any:
    candidate = pathlib.Path(target)
    if candidate.is_file() or target.endswith(".py") or "/" in target or "\\" in target:
        resolved = candidate.resolve()
        if not resolved.is_file():
            raise FileNotFoundError(f"tasks module file not found: {target}")
        spec = importlib.util.spec_from_file_location("_caveat_user_tasks", resolved)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot create module spec for {target}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    return importlib.import_module(target)


def run_cli(argv: Optional[Sequence[str]] = None) -> int:
    from . import __version__

    raw_args: List[str] = list(sys.argv[1:] if argv is None else argv)
    try:
        options = _parse_args(raw_args)
    except ValueError as error:
        sys.stderr.write(f"{error}\n")
        return 2
    if options["help"]:
        sys.stdout.write(USAGE)
        return 0

    program = str(options["files"][0])
    try:
        source = read_text_file(program)
    except BaseException as error:  # noqa: BLE001
        return _fail_ready("read", f"cannot read {program}: {error}")

    tasks_module: Any = None
    tasks_path: Optional[str] = None
    if options["tasks"] is not None:
        try:
            tasks_module = _load_tasks_module(str(options["tasks"]))
        except BaseException as error:  # noqa: BLE001
            return _fail_ready("config", f"cannot load tasks module {options['tasks']}: {error}")
        mod_file = getattr(tasks_module, "__file__", None)
        tasks_path = str(pathlib.Path(mod_file).resolve()) if isinstance(mod_file, str) and mod_file else None

    cli_component_tasks: List[Dict[str, Any]] = []
    if (
        options["components"]
        or options["grant_http"]
        or options["grant_dirs"]
        or options["grant_clock"]
        or options["grant_random"]
        or options["allow_loopback_http"]
    ):
        try:
            cli_component_tasks = _parse_cli_component_tasks(options)
        except BaseException as error:  # noqa: BLE001
            kind = error.kind if isinstance(error, RunnerError) else "config"
            return _fail_ready(str(kind), str(error))

    agent = options["agent"] if options["agent"] is not None else getattr(tasks_module, "agent", None)
    if not isinstance(agent, str) or not agent:
        return _fail_ready("config", "pass --agent <name> (or export agent from --tasks)")

    register_fn = getattr(tasks_module, "register", None) if tasks_module is not None else None
    raw_tasks = getattr(tasks_module, "tasks", None) if tasks_module is not None else None
    generate_key = getattr(tasks_module, "generate_key", None) if tasks_module is not None else None
    if generate_key is not None and not callable(generate_key):
        return _fail_ready("config", f"{options['tasks']}.generate_key must be callable")

    if tasks_module is not None and raw_tasks is None and not callable(register_fn):
        return _fail_ready("config", f"{options['tasks']} must export a tasks sequence or a register(runner) function")

    combined_tasks: Optional[List[Any]] = None
    if raw_tasks is not None or cli_component_tasks:
        combined_tasks = list(raw_tasks or ()) + cli_component_tasks

    box = getattr(tasks_module, "box", None) if tasks_module is not None else None
    has_boxed = bool(
        combined_tasks and any(isinstance(t, dict) and t.get("component") is not None for t in combined_tasks)
    )
    if has_boxed and box is None:
        try:
            box = load_default_wasmtime_box()
        except BaseException as error:  # noqa: BLE001
            kind = error.kind if isinstance(error, RunnerError) else "config"
            return _fail_ready(str(kind), str(error))

    try:
        store = file_store(str(options["store"]))
    except BaseException as error:  # noqa: BLE001
        return _fail_ready("store", f"cannot open store {options['store']}: {error}")

    protected_paths: Dict[str, Any] = {"program": str(pathlib.Path(program).resolve())}
    if tasks_path is not None:
        protected_paths["tasks"] = tasks_path

    try:
        if combined_tasks is not None and not callable(register_fn):
            runner = open_runner(
                source,
                store,
                agent=agent,
                tasks=combined_tasks,
                generate_key=generate_key,
                box=box,
                protected_paths=protected_paths,
                record_try_inputs=bool(options["record_try_inputs"]),
                on_error=_write_run_failure,
            )
        else:
            runner = open_runner(
                source,
                store,
                agent=agent,
                tasks=None,
                generate_key=generate_key,
                box=box,
                protected_paths=protected_paths,
                record_try_inputs=bool(options["record_try_inputs"]),
                on_error=_write_run_failure,
            )
            try:
                for entry in cli_component_tasks:
                    runner.component_task(
                        agent=entry["agent"],
                        answers=entry["answers"],
                        start=entry["start"],
                        stop=entry["stop"],
                        component=entry["component"],
                        grant=entry["grant"],
                    )
                if callable(register_fn):
                    register_fn(runner)
                runner.start()
            except BaseException:
                runner.close()
                raise
    except BaseException as error:  # noqa: BLE001
        kind = error.kind if isinstance(error, RunnerError) else getattr(error, "kind", "load")
        return _fail_ready(str(kind), str(error))

    server = create_run_server(
        runner,
        program=program,
        store_path=str(options["store"]),
        runtime={"package": "caveat-lang", "version": __version__, "implementation": "python"},
    )

    if options["http"] is not None:
        disabled = () if options["allow_close"] else ("close",)
        try:
            http_handle = start_http_server(server=server, port=int(options["http"]), disabled_ops=disabled)
        except BaseException as error:  # noqa: BLE001
            server.close()
            _write_json(http_listen_error(int(options["http"]), error, RUN_SCHEMA))
            return 2
        _write_json({**server.ready, "http": http_handle.info})
        return http_handle.wait()

    # Stdio JSON-lines mode.
    stopped = False
    status = 0

    def on_signal(_signum: int, _frame: Any) -> None:
        raise SystemExit(0)

    previous_handlers: Dict[int, Any] = {}
    for sig_name in ("SIGINT", "SIGTERM"):
        sig_val = getattr(signal, sig_name, None)
        if sig_val is not None:
            try:
                previous_handlers[int(sig_val)] = signal.signal(sig_val, on_signal)
            except (ValueError, OSError):
                pass

    _write_json(server.ready)
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            handled = server.handle(line)
            _write_json(handled["response"])
            exit_code = handled["exit"]
            if isinstance(exit_code, int):
                status = exit_code
                stopped = True
                break
    except SystemExit as exc:
        status = int(exc.code) if isinstance(exc.code, int) else 0
    finally:
        for sig_num, prev in previous_handlers.items():
            try:
                signal.signal(sig_num, prev)
            except (ValueError, OSError):
                pass
        if not stopped:
            server.close()
    return status


def main() -> int:
    return run_cli()
