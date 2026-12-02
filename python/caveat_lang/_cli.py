"""Command-line entry point for ``python -m caveat_lang run`` (spec/caveat-runner-0.1.md).

This is the only module in ``caveat_lang`` that dynamically loads caller-supplied
Python task modules (``--tasks``).
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import pathlib
import signal
import sys
from collections.abc import Sequence
from typing import Any, Dict, List, Optional

from ._http import http_listen_error, start_http_server
from ._store import file_store, read_text_file
from .run import RUN_SCHEMA, RunnerError, create_run_server, open_runner

USAGE = """CAVEAT Language for Python — task runner (1.7 draft)

Usage:
  python -m caveat_lang run --tasks <module_or_file> --store <dir>
                            [--agent <name>] [--http <port>] [--allow-close] <program.cav>
"""


def _write_json(value: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(value, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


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
    if not options["tasks"]:
        raise ValueError("run requires --tasks <module_or_file>")
    if not options["store"]:
        raise ValueError("run requires --store <dir>")
    if len(options["files"]) != 1:
        raise ValueError("run requires exactly one <program.cav> file")
    if options["allow_close"] and options["http"] is None:
        raise ValueError("--allow-close applies only with --http")
    return options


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

    try:
        tasks_module = _load_tasks_module(str(options["tasks"]))
    except BaseException as error:  # noqa: BLE001
        return _fail_ready("config", f"cannot load tasks module {options['tasks']}: {error}")

    agent = options["agent"] if options["agent"] is not None else getattr(tasks_module, "agent", None)
    if not isinstance(agent, str) or not agent:
        return _fail_ready("config", f"{options['tasks']} must export agent (or pass --agent <name>)")

    register_fn = getattr(tasks_module, "register", None)
    raw_tasks = getattr(tasks_module, "tasks", None)
    generate_key = getattr(tasks_module, "generate_key", None)
    if generate_key is not None and not callable(generate_key):
        return _fail_ready("config", f"{options['tasks']}.generate_key must be callable")

    if raw_tasks is None and not callable(register_fn):
        return _fail_ready("config", f"{options['tasks']} must export a tasks sequence or a register(runner) function")

    try:
        store = file_store(str(options["store"]))
    except BaseException as error:  # noqa: BLE001
        return _fail_ready("store", f"cannot open store {options['store']}: {error}")

    try:
        if raw_tasks is not None:
            runner = open_runner(
                source,
                store,
                agent=agent,
                tasks=raw_tasks,
                generate_key=generate_key,
            )
        else:
            runner = open_runner(
                source,
                store,
                agent=agent,
                tasks=None,
                generate_key=generate_key,
            )
            try:
                assert callable(register_fn)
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
