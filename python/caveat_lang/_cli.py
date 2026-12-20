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

from ._box import format_try_verify, load_default_wasmtime_box, verify_try_inputs
from ._http import http_listen_error, start_http_server
from ._store import file_store, read_text_file
from .run import RUN_SCHEMA, RunnerError, create_run_server, open_runner

_AGENT_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_POS_INT_RE = re.compile(r"^[1-9]\d*$")
_MAX_SAFE_INT = (1 << 53) - 1

USAGE = """CAVEAT Language for Python — task runner

Usage:
  python -m caveat_lang run [--defaults <1|2>] [--tasks <module_or_file>]
                            [--component <agent>:<answers>:<start>:<stop>=<file.wasm>]...
                            [--grant-http <agent>=<origin>]...
                            [--grant-dir <agent>=<ro|rw>:<host_dir>:<guest_dir>]...
                            [--grant-clock <agent>]... [--grant-random <agent>]...
                            [--allow-loopback-http <agent>]...
                            [--record-try-inputs] [--record-try-error-messages]
                            --store <dir> [--agent <name>] [--http <port>] [--allow-close] <program.cav>
  python -m caveat_lang verify-try [--json] [--timeout <ms>] [--events <events.jsonl>]
                                   [--id <rev>] [--agent <name>]
                                   [--component <file.wasm> | --component <agent>=<file.wasm>]...
                                   [--store <dir> | <try-inputs.jsonl>]

  --defaults <1|2>  (run) the defaults a new store's session reads its program
                    under: 1 for Caveat 1's, as every 1.x release reads it, or
                    2 for Caveat 2's (spec/caveat-defaults-0.1.md). Without it
                    the session has this release's own. A session resumed from
                    the store keeps the defaults it has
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


def _parse_verify_args(argv: Sequence[str]) -> Dict[str, Any]:
    options: Dict[str, Any] = {
        "command": "verify-try",
        "help": False,
        "json": False,
        "timeout": 30_000,
        "events": None,
        "id": None,
        "agent": None,
        "store": None,
        "components": [],
        "files": [],
    }
    index = 1
    while index < len(argv):
        arg = argv[index]
        if arg in ("-h", "--help"):
            options["help"] = True
            return options
        if arg == "--json":
            options["json"] = True
            index += 1
        elif arg == "--timeout":
            if index + 1 >= len(argv) or not _POS_INT_RE.fullmatch(argv[index + 1]):
                raise ValueError("--timeout needs a positive integer in milliseconds")
            parsed = int(argv[index + 1])
            if parsed > _MAX_SAFE_INT:
                raise ValueError("--timeout is too large")
            options["timeout"] = parsed
            index += 2
        elif arg == "--events":
            if index + 1 >= len(argv) or not argv[index + 1]:
                raise ValueError("--events needs an events.jsonl file")
            options["events"] = argv[index + 1]
            index += 2
        elif arg == "--id":
            if index + 1 >= len(argv) or not argv[index + 1]:
                raise ValueError("--id needs a revision id")
            options["id"] = argv[index + 1]
            index += 2
        elif arg == "--agent":
            if index + 1 >= len(argv) or not argv[index + 1]:
                raise ValueError("--agent needs an agent name")
            options["agent"] = argv[index + 1]
            index += 2
        elif arg == "--store":
            if index + 1 >= len(argv) or not argv[index + 1]:
                raise ValueError("--store needs a directory")
            options["store"] = argv[index + 1]
            index += 2
        elif arg == "--component":
            if index + 1 >= len(argv) or not argv[index + 1]:
                raise ValueError("--component needs <file.wasm> or <agent>=<file.wasm>")
            options["components"].append(argv[index + 1])
            index += 2
        elif arg.startswith("-"):
            raise ValueError(f"unknown option {arg} for verify-try")
        else:
            options["files"].append(arg)
            index += 1
    if len(options["files"]) > 1:
        raise ValueError("verify-try: name at most one try-inputs.jsonl file")
    if options["store"] is not None and options["files"]:
        raise ValueError("verify-try takes either --store <dir> or <try-inputs.jsonl>, not both")
    if options["store"] is None and not options["files"]:
        raise ValueError("verify-try requires --store <dir> or <try-inputs.jsonl>")
    if not options["components"]:
        raise ValueError("verify-try requires at least one --component <file.wasm> or <agent>=<file.wasm>")
    return options


def _parse_verify_components(raw_components: Sequence[str]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    default_component: Optional[str] = None
    for spec in raw_components:
        eq = spec.find("=")
        prefix = spec[:eq] if eq > 0 else ""
        if eq > 0 and _AGENT_NAME_RE.fullmatch(prefix):
            file_path = spec[eq + 1 :]
            if not file_path:
                raise ValueError(f"--component {spec}: missing file path")
            if prefix in mapping:
                raise ValueError(f"duplicate --component for agent {prefix}")
            mapping[prefix] = file_path
        else:
            if default_component is not None:
                raise ValueError("pass at most one unnamed --component; use <agent>=<file.wasm> for multiple agents")
            default_component = spec
    if default_component is not None:
        mapping["*"] = default_component
    return mapping


def _run_verify_try(options: Dict[str, Any]) -> int:
    try:
        components = _parse_verify_components(options["components"])
    except ValueError as error:
        sys.stderr.write(f"{error}\n")
        return 2
    try_file = (
        str(pathlib.Path(options["store"]) / "try-inputs.jsonl")
        if options["store"] is not None
        else str(options["files"][0])
    )
    try:
        try_inputs = read_text_file(try_file)
    except BaseException as error:  # noqa: BLE001
        sys.stderr.write(f"cannot read {try_file}: {error}\n")
        return 2
    events: Optional[str] = None
    events_file: Optional[str] = None
    if options["events"] is not None:
        events_file = str(options["events"])
    elif options["store"] is not None:
        candidate = pathlib.Path(options["store"]) / "events.jsonl"
        if candidate.exists():
            events_file = str(candidate)
    if events_file is not None:
        try:
            events = read_text_file(events_file)
        except BaseException as error:  # noqa: BLE001
            sys.stderr.write(f"cannot read {events_file}: {error}\n")
            return 2
    try:
        box = load_default_wasmtime_box()
        result = verify_try_inputs(
            box=box,
            try_inputs=try_inputs,
            components=components,
            events=events,
            id=options["id"],
            agent=options["agent"],
            timeout=float(options["timeout"]) / 1000.0,
        )
    except BaseException as error:  # noqa: BLE001
        sys.stderr.write(f"{error}\n")
        return 2
    if options["json"]:
        _write_json(result)
    else:
        sys.stdout.write(format_try_verify(result) + "\n")
        sys.stdout.flush()
    return 0 if result["ok"] else 1


def _parse_args(argv: Sequence[str]) -> Dict[str, Any]:
    if not argv or argv[0] in ("-h", "--help", "help"):
        return {"help": True}
    if argv[0] == "verify-try":
        return _parse_verify_args(argv)
    if argv[0] != "run":
        raise ValueError(f"unknown command {argv[0]!r}; expected 'run' or 'verify-try'")
    options: Dict[str, Any] = {
        "command": "run",
        "help": False,
        "tasks": None,
        "components": [],
        "grant_http": [],
        "grant_dirs": [],
        "grant_clock": [],
        "grant_random": [],
        "allow_loopback_http": [],
        "record_try_inputs": False,
        "record_try_error_messages": False,
        "store": None,
        "agent": None,
        "http": None,
        "allow_close": False,
        "defaults": None,
        "files": [],
    }
    index = 1
    while index < len(argv):
        arg = argv[index]
        if arg in ("-h", "--help"):
            options["help"] = True
            return options
        if arg == "--defaults":
            if index + 1 >= len(argv) or argv[index + 1] not in ("1", "2"):
                raise ValueError("--defaults needs 1 or 2")
            options["defaults"] = int(argv[index + 1])
            index += 2
        elif arg == "--tasks":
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
        elif arg == "--record-try-error-messages":
            options["record_try_error_messages"] = True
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
    if options["record_try_error_messages"] and not options["record_try_inputs"]:
        raise ValueError("--record-try-error-messages requires --record-try-inputs")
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
    from . import DEFAULTS, __version__

    raw_args: List[str] = list(sys.argv[1:] if argv is None else argv)
    try:
        options = _parse_args(raw_args)
    except ValueError as error:
        sys.stderr.write(f"{error}\n")
        return 2
    if options["help"]:
        sys.stdout.write(USAGE)
        return 0
    if options.get("command") == "verify-try":
        return _run_verify_try(options)

    program = str(options["files"][0])
    try:
        source = read_text_file(program)
    except BaseException as error:  # noqa: BLE001
        return _fail_ready("read", f"cannot read {program}: {error}")

    # As `caveat run` reports a runtime that opens no session under the
    # defaults asked for, before anything else is loaded.
    asked_defaults: Optional[int] = options["defaults"]
    if asked_defaults is not None and asked_defaults > DEFAULTS:
        return _fail_ready(
            "runtime",
            f"--defaults {asked_defaults}: this runtime reads a program under Caveat {DEFAULTS}'s defaults "
            f"and opens no session under Caveat {asked_defaults}'s",
        )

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
                record_try_error_messages=bool(options["record_try_error_messages"]),
                on_error=_write_run_failure,
                defaults=options["defaults"],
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
                record_try_error_messages=bool(options["record_try_error_messages"]),
                on_error=_write_run_failure,
                defaults=options["defaults"],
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
