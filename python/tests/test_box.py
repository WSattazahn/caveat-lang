"""Step 3 Python capability-boxed WebAssembly task runner tests
(caveat_lang._box, create_wasmtime_box, docs/design/boxed-tasks.md).
"""

from __future__ import annotations

import http.server
import importlib.util
import json
import os
import pathlib
import re
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any, Callable, Dict, List, Optional, Tuple

import caveat_lang as caveat
from caveat_lang._box import (
    _run_wasmtime_in_child,
    execute_granted_http,
    validate_protected_dirs,
)
from caveat_lang._box_policy import (
    COMPONENT_WORLD,
    HOST_INTERFACE,
    is_loopback_ip,
    normalize_grant,
    normalize_http_origin,
)

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
PKG_DIR = pathlib.Path(caveat.__file__).resolve().parent

REFUND_PROGRAM = """
claim refund_due;
evidence ticket from "the support ticket";
evidence manager from "a manager's go-ahead";
evidence runner_log from "the task runner";
evidence provider from "the payment provider";
evidence provider_error from "the payment provider's error";
evidence ping_note from "concurrent app ping";
readings tickets from ticket limit 16;
readings approvals from manager limit 16;
readings starts from runner_log limit 16;
readings stops from runner_log limit 16;
readings receipts from provider limit 16;
readings failures from provider_error limit 16;
decisions refund limit 16;
identifiers limit 256;
state pending = 0;
state asked = 0;
state started = 0;
state stopped = 0;
state pings = 0;

agent support sends request_refund, ping;
agent manager sends approve;
agent runner sends refund_started, refund_stopped;
agent payments sends refunded, refund_failed;

event request_refund order id, amount min 0 max 10000;
event approve order id;
event ping;
event refund_started revision min 1 max 16, key id;
event refund_stopped revision min 1 max 16;
event refunded revision min 1 max 16, receipt id;
event refund_failed revision min 1 max 16;

on ping set pings = pings + 1;
on request_refund when committed(refund) and not reopened(refund) and not resolved(refund)
    reject "A refund is still waiting for its answer.";
on request_refund sample tickets = amount supports refund_due noting order;
on request_refund set pending = order;
on request_refund set asked = 1;
on approve when asked == 0 reject "There is no new ticket to approve.";
on approve sample approvals = order;
on approve commit refund because enough using latest(tickets)
    permitted by latest(approvals) for pending;
on approve set asked = 0;

on refund_started when not committed(refund) or reopened(refund) or resolved(refund)
    reject "No refund is waiting to be paid.";
on refund_started when revision != history_count(refund) reject "This is not the current refund.";
on refund_started when started == revision reject "This refund has already started.";
on refund_started sample starts = revision noting key;
on refund_started set started = revision;
on refund_stopped when resolved(revision(refund, revision)) reject "This refund is already answered.";
on refund_stopped sample stops = revision;
on refund_stopped when revision == history_count(refund) set stopped = revision;

on refunded sample receipts = revision noting receipt;
on refunded resolve revision(refund, revision) = 1 because latest(receipts);
on refund_failed sample failures = 1;
on refund_failed resolve revision(refund, revision) = 0 because latest(failures);

bind refund.status = if(not committed(refund), "none",
    if(reopened(refund), "reopened", if(resolved(refund), "paid or failed",
        if(stopped == history_count(refund), "needs a person", "asked"))));
bind refund.pings = pings;
"""


# ------------------------------------------------------------------ Component Model binary builder


def _u32_leb(n: int) -> bytes:
    out = bytearray()
    v = n & 0xFFFFFFFF
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            b |= 0x80
        out.append(b)
        if not v:
            break
    return bytes(out)


def _encode_name(text: str, tag: int = 0x00) -> bytes:
    raw = text.encode("utf-8")
    return bytes([tag]) + _u32_leb(len(raw)) + raw


def _section(sec_id: int, payload: bytes) -> bytes:
    return bytes([sec_id]) + _u32_leb(len(payload)) + payload


def build_component_binary(
    *,
    imports: Tuple[str | Tuple[str, bytes], ...] = (HOST_INTERFACE,),
    exports: Tuple[str, ...] = ("perform", "lookup"),
    tag: str = "default",
    extra_custom_bytes: int = 0,
) -> bytes:
    parts = bytearray(b"\x00asm\x0d\x00\x01\x00")
    if imports:
        body = bytearray(_u32_leb(len(imports)))
        for imp in imports:
            name, desc = (imp, b"\x05\x00") if isinstance(imp, str) else imp
            name_tag = 0x01 if ":" in name else 0x00
            body.extend(_encode_name(name, name_tag))
            body.extend(desc)
        parts.extend(_section(10, bytes(body)))
    if exports:
        body = bytearray(_u32_leb(len(exports)))
        for idx, name in enumerate(exports):
            body.extend(_encode_name(name, 0x00))
            body.append(0x01)  # func sort
            body.extend(_u32_leb(idx))
            body.append(0x00)  # no explicit extern desc
        parts.extend(_section(11, bytes(body)))
    custom_name = b"caveat-test-tag"
    tag_bytes = tag.encode("utf-8")
    pad = b"\x00" * extra_custom_bytes
    parts.extend(_section(0, _u32_leb(len(custom_name)) + custom_name + tag_bytes + pad))
    return bytes(parts)


CORE_WASM_MODULE = b"\x00asm\x01\x00\x00\x00"


def write_test_engine_module(directory: pathlib.Path, mod_name: str, body: str) -> Any:
    """Write a small importable adapter module for isolated child-process tests."""
    mod_file = directory / f"{mod_name}.py"
    mod_file.write_text(body, encoding="utf-8")
    spec = importlib.util.spec_from_file_location(mod_name, mod_file)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_http_server(handler_fn: Callable[[http.server.BaseHTTPRequestHandler], None]) -> Tuple[int, str, Callable[[], None]]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            handler_fn(self)

        def do_POST(self) -> None:  # noqa: N802
            handler_fn(self)

        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

    server = _ThreadedHTTPServer(("127.0.0.1", 0), Handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def close() -> None:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)

    return port, f"http://127.0.0.1:{port}", close


class TestPythonBoxedRunner(unittest.TestCase):
    # ------------------------------------------------------------------ 1. WIT contract

    def test_wit_contract_matches_design_note(self) -> None:
        wit_path = REPO_ROOT / "spec" / "wit" / "caveat-task-0.1.0.wit"
        wit_text = wit_path.read_text(encoding="utf-8")
        self.assertIn("package caveat:task@0.1.0;", wit_text)
        self.assertIn("use host.{request};", wit_text)
        self.assertIn("export perform: func(req: request) -> result<_, string>;", wit_text)
        self.assertIn("export lookup: func(req: request) -> result<_, string>;", wit_text)

        design = (REPO_ROOT / "docs" / "design" / "boxed-tasks.md").read_text(encoding="utf-8")
        match = re.search(r"```wit\r?\n([\s\S]*?)```", design)
        self.assertIsNotNone(match)
        assert match is not None
        self.assertEqual(match.group(1).replace("\r\n", "\n").strip(), wit_text.replace("\r\n", "\n").strip())

    # ------------------------------------------------------------------ 2. Inspection & startup checks

    def test_compiled_request_type_is_not_a_capability(self) -> None:
        request = ("request", b"\x03\x00\x00")
        info = caveat.validate_task_component(build_component_binary(imports=(HOST_INTERFACE, request)))
        self.assertEqual((info.imports[1].name, info.imports[1].kind, info.imports[1].type_bound),
                         ("request", "type", "eq"))
        for imports in (
            (request,),
            (HOST_INTERFACE, request, request),
            (HOST_INTERFACE, ("other-record", request[1])),
            (HOST_INTERFACE, "request"),
            (HOST_INTERFACE, ("request", b"\x03\x01")),  # subresource
            (HOST_INTERFACE, ("request", b"\x01\x00")),  # function
        ):
            with self.subTest(imports=imports), self.assertRaisesRegex(caveat.RunnerError, "disallowed interface"):
                caveat.validate_task_component(build_component_binary(imports=imports))

    def test_component_inspection_and_startup_validation(self) -> None:
        valid = build_component_binary(
            imports=(
                HOST_INTERFACE,
                "wasi:cli/environment@0.2.2",
                "wasi:http/outgoing-handler@0.2.2",
                "wasi:filesystem/preopens@0.2.2",
                "wasi:sockets/tcp@0.2.2",
            )
        )
        info = caveat.validate_task_component(valid)
        self.assertEqual(info.world, COMPONENT_WORLD)
        self.assertEqual(len(info.imports), 5)
        self.assertEqual([e.name for e in info.exports], ["perform", "lookup"])

        self.assertTrue(caveat.is_allowed_component_import(HOST_INTERFACE))
        self.assertTrue(caveat.is_allowed_component_import("wasi:http/outgoing-handler@0.2.6"))
        self.assertFalse(caveat.is_allowed_component_import("wasi:http/outgoing-handler@0.3.0"))
        self.assertFalse(caveat.is_allowed_component_import("wasi:nn/graph@0.2.0"))
        self.assertFalse(caveat.is_allowed_component_import("evil:shell/exec@0.1.0"))
        self.assertFalse(caveat.is_allowed_component_import("wasi:cli/environment"))

        with self.assertRaises(caveat.RunnerError) as ctx:
            caveat.inspect_component(CORE_WASM_MODULE)
        self.assertEqual(ctx.exception.kind, "config")
        self.assertIn("core WebAssembly module", str(ctx.exception))

        with self.assertRaises(caveat.RunnerError):
            caveat.inspect_component(b"\x00asm")

        no_lookup = build_component_binary(exports=("perform",))
        with self.assertRaises(caveat.RunnerError) as ctx2:
            caveat.validate_task_component(no_lookup)
        self.assertIn("lookup", str(ctx2.exception))

        # Disallowed import fails open_runner BEFORE touching engine or store.
        evil = build_component_binary(imports=(HOST_INTERFACE, "evil:host/shell@0.1.0"))
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-") as tmp:
            tmp_path = pathlib.Path(tmp)
            store_dir = tmp_path / "store"
            eng = write_test_engine_module(
                tmp_path,
                "_spy_engine",
                "called = False\n"
                "def validate_component(_b):\n"
                "    global called\n"
                "    called = True\n"
                "def run_component(*_a): pass\n",
            )
            box = caveat.create_wasmtime_box(eng)
            with self.assertRaises(caveat.RunnerError) as err:
                caveat.open_runner(
                    REFUND_PROGRAM,
                    store_dir,
                    agent="runner",
                    box=box,
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "component": evil,
                        }
                    ],
                )
            self.assertEqual(err.exception.kind, "config")
            self.assertIn("evil:host/shell@0.1.0", str(err.exception))
            self.assertFalse(eng.called)
            self.assertFalse((store_dir / "events.jsonl").exists())
            self.assertFalse((store_dir / "checkpoint.json").exists())
            self.assertFalse((store_dir / "runner.json").exists())

            # Oversized component fails before engine.
            big = build_component_binary(extra_custom_bytes=2048)
            with self.assertRaises(caveat.RunnerError) as big_err:
                caveat.validate_task_component(big, max_component_bytes=512)
            self.assertIn("max_component_bytes", str(big_err.exception))

            # Slow prepare_timeout fails before touching store.
            slow_eng = write_test_engine_module(
                tmp_path,
                "_slow_engine",
                "import time\n"
                "def validate_component(_b): time.sleep(2.0)\n"
                "def run_component(*_a): pass\n",
            )
            with self.assertRaises(caveat.RunnerError) as slow_err:
                caveat.open_runner(
                    REFUND_PROGRAM,
                    store_dir,
                    agent="runner",
                    box=caveat.create_wasmtime_box(slow_eng, prepare_timeout=0.05),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "component": valid,
                        }
                    ],
                )
            self.assertIn("timed out", str(slow_err.exception))

            # Mutually exclusive options and missing box.
            for bad_task, needle in (
                ({"component": valid}, "box"),
                ({"perform": lambda _r, _rep: None, "grant": {"clock": True}}, "grant"),
                ({"perform": lambda _r, _rep: None, "component": valid}, "both perform and component"),
            ):
                with self.assertRaises(caveat.RunnerError) as bad_err:
                    caveat.open_runner(
                        REFUND_PROGRAM,
                        store_dir,
                        agent="runner",
                        box=box if "both" in needle else None,
                        tasks=[
                            {
                                "agent": "payments",
                                "answers": "refund",
                                "start": "refund_started",
                                "stop": "refund_stopped",
                                **bad_task,
                            }
                        ],
                    )
                self.assertIn(needle, str(bad_err.exception))

    # ------------------------------------------------------------------ 3. Protected-path exclusions

    def test_protected_path_exclusions_on_grant_dirs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-prot-") as tmp:
            root = pathlib.Path(tmp)
            store_dir = root / "store"
            store_sub = store_dir / "nested"
            comp_dir = root / "comp"
            prog_dir = root / "prog"
            tasks_dir = root / "tasks"
            ok_data = root / "data"
            link_store = root / "link-to-store"

            for d in (store_sub, comp_dir, prog_dir, tasks_dir, ok_data):
                d.mkdir(parents=True, exist_ok=True)
            comp_file = comp_dir / "pay.wasm"
            prog_file = prog_dir / "refund.cav"
            tasks_file = tasks_dir / "tasks.py"
            comp_file.write_bytes(build_component_binary(tag="noop"))
            prog_file.write_text(REFUND_PROGRAM, encoding="utf-8")
            tasks_file.write_text("tasks = []\n", encoding="utf-8")

            symlink_ok = False
            try:
                os.symlink(str(store_dir), str(link_store), target_is_directory=True)
                symlink_ok = True
            except OSError:
                symlink_ok = False

            eng = write_test_engine_module(root, "_noop_eng", "def run_component(*_a): pass\n")
            box = caveat.create_wasmtime_box(eng)
            protected = {"program": str(prog_file), "tasks": str(tasks_file)}

            forbidden = [
                ("store direct", store_dir),
                ("store parent", root),
                ("store child", store_sub),
                ("component dir", comp_dir),
                ("program dir", prog_dir),
                ("tasks dir", tasks_dir),
                ("caveat_lang package dir", PKG_DIR),
            ]
            if symlink_ok:
                forbidden.append(("store symlink", link_store))

            for label, target in forbidden:
                with self.assertRaises(caveat.RunnerError, msg=f"{label} ({target}) must fail") as err:
                    caveat.open_runner(
                        REFUND_PROGRAM,
                        store_dir,
                        agent="runner",
                        box=box,
                        protected_paths=protected,
                        tasks=[
                            {
                                "agent": "payments",
                                "answers": "refund",
                                "start": "refund_started",
                                "stop": "refund_stopped",
                                "component": str(comp_file),
                                "grant": {"dirs": [{"path": str(target), "guest": "/mnt", "mode": "ro"}]},
                            }
                        ],
                    )
                self.assertEqual(err.exception.kind, "config")
                self.assertIn("overlaps", str(err.exception))

            allowed = validate_protected_dirs(
                normalize_grant({"dirs": [{"path": str(ok_data), "guest": "/data", "mode": "ro"}]}).dirs,
                {"store": str(store_dir), "program": str(prog_file), "tasks": str(tasks_file), "components": [str(comp_file)]},
            )
            self.assertEqual(len(allowed), 1)
            self.assertEqual(allowed[0].guest, "/data")

    # ------------------------------------------------------------------ 4. HTTP origin, SSRF & DNS pinning

    def test_http_origin_ssrf_and_dns_pinning(self) -> None:
        for ip in (
            "127.0.0.1", "10.0.0.1", "172.16.5.1", "192.168.1.5", "169.254.169.254",
            "0.0.0.0", "224.0.0.1", "::", "::1", "fc00::1", "fe80::1",
            "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::169.254.169.254",
            "2002:7f00:1::", "not-an-ip",
        ):
            self.assertTrue(caveat.is_blocked_ip(ip), ip)
        self.assertFalse(caveat.is_blocked_ip("93.184.216.34"))
        self.assertFalse(caveat.is_blocked_ip("2606:2800:220:1:248:1893:25c8:1946"))
        self.assertTrue(is_loopback_ip("127.0.0.1"))
        self.assertTrue(is_loopback_ip("::1"))
        self.assertFalse(is_loopback_ip("127.0.0.2"))

        self.assertEqual(normalize_http_origin("api.payments.example").origin, "https://api.payments.example")
        for bad, loopback in (
            ("http://127.0.0.1:8080", False),
            ("http://example.com:8080", True),
            ("http://localhost:8080", True),
            ("http://127.0.0.1", True),
            ("https://*.example.com", False),
            ("https://user:pass@example.com", False),
            ("https://example.com/path", False),
            ("https://169.254.169.254", False),
            ("https://127.0.0.1", False),
        ):
            with self.assertRaises(caveat.RunnerError, msg=bad):
                normalize_http_origin(bad, allow_loopback_http=loopback)

        self.assertEqual(
            normalize_http_origin("http://127.0.0.1:4567", allow_loopback_http=True).origin,
            "http://127.0.0.1:4567",
        )

        grant = normalize_grant({"http": ["https://api.payments.example"]})
        meta = execute_granted_http(
            {"method": "GET", "url": "https://api.payments.example/charge"},
            grant,
            lookup_fn=lambda _h: [("169.254.169.254", 2)],
        )
        self.assertEqual(meta, {"ok": False, "error_tag": "destination-ip-prohibited"})

        mixed = execute_granted_http(
            {"method": "GET", "url": "https://api.payments.example/charge"},
            grant,
            lookup_fn=lambda _h: [("93.184.216.34", 2), ("10.0.0.5", 2)],
        )
        self.assertEqual(mixed, {"ok": False, "error_tag": "destination-ip-prohibited"})

    # ------------------------------------------------------------------ 5. Boxed HTTP allowlist, 302 redirect & zero env

    def test_boxed_http_allowlist_302_redirect_and_zero_env_in_child_process(self) -> None:
        port_b_hits = [0]

        def handle_b(req: http.server.BaseHTTPRequestHandler) -> None:
            port_b_hits[0] += 1
            req.send_response(200)
            req.end_headers()
            req.wfile.write(b"SECRET_FROM_B")

        port_b, origin_b, close_b = start_http_server(handle_b)

        def handle_a(req: http.server.BaseHTTPRequestHandler) -> None:
            if req.path == "/pay":
                body = json.dumps({"receipt": "re_py_port_a"}).encode("utf-8")
                req.send_response(200)
                req.send_header("Content-Type", "application/json")
                req.send_header("Content-Length", str(len(body)))
                req.end_headers()
                req.wfile.write(body)
                return
            if req.path == "/redirect-to-b":
                req.send_response(302)
                req.send_header("Location", f"{origin_b}/secret")
                req.send_header("Content-Length", "0")
                req.end_headers()
                return
            if req.path == "/oversized":
                payload = b"A" * (16 * 1024)
                req.send_response(200)
                req.send_header("Content-Length", str(len(payload)))
                req.end_headers()
                req.wfile.write(payload)
                return
            req.send_response(404)
            req.end_headers()

        port_a, origin_a, close_a = start_http_server(handle_a)
        prev_secret = os.environ.get("CAVEAT_HOST_SECRET")
        os.environ["CAVEAT_HOST_SECRET"] = "top-secret-token"
        try:
            with tempfile.TemporaryDirectory(prefix="caveat-py-box-http-") as tmp:
                tmp_path = pathlib.Path(tmp)
                eng = write_test_engine_module(
                    tmp_path,
                    "_http_confinement_eng",
                    f"""
import json, os

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode != "perform":
        return
    # 1. Host secret absent from child env AND WASI env/clock/random/sockets denied.
    assert "CAVEAT_HOST_SECRET" not in os.environ, "host secret leaked into child env"
    assert bridge.wasi_env() == []
    assert bridge.wasi_args() == []
    assert bridge.wasi_wall_clock_now() == (0, 0)
    assert bridge.wasi_monotonic_clock_now() == 0
    assert bridge.wasi_insecure_seed() == (0, 0)
    try:
        bridge.wasi_random_bytes(8)
        raise AssertionError("random must be denied")
    except PermissionError:
        pass
    try:
        bridge.wasi_sockets_denied()
        raise AssertionError("sockets must be denied")
    except PermissionError:
        pass

    # 2. Granted PORT_A succeeds.
    ok_a = bridge.wasi_http_request("GET", "{origin_a}/pay")
    assert ok_a["ok"] is True and ok_a["status"] == 200, ok_a
    receipt = json.loads(ok_a["body"].decode("utf-8"))["receipt"]

    # 3. Ungranted PORT_B is denied.
    deny_b = bridge.wasi_http_request("GET", "{origin_b}/secret")
    assert deny_b["ok"] is False and deny_b["error_tag"] == "HTTP-request-denied", deny_b

    # 4. 302 redirect from PORT_A to PORT_B is NOT auto-followed; following Location is denied.
    redir = bridge.wasi_http_request("GET", "{origin_a}/redirect-to-b")
    assert redir["ok"] is True and redir["status"] == 302, redir
    follow = bridge.wasi_http_request("GET", "{origin_b}/secret")
    assert follow["ok"] is False and follow["error_tag"] == "HTTP-request-denied", follow

    # 5. Response body past max_http_bytes fails.
    over = bridge.wasi_http_request("GET", "{origin_a}/oversized")
    assert over["ok"] is False and over["error_tag"] == "HTTP-response-body-size", over

    reply = bridge.report("refunded", json.dumps({{"receipt": receipt}}))
    assert reply["tag"] == "accepted", reply
""",
                )
                comp = build_component_binary(
                    imports=(
                        HOST_INTERFACE,
                        "wasi:cli/environment@0.2.2",
                        "wasi:http/outgoing-handler@0.2.2",
                    )
                )
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    tmp_path / "store",
                    agent="runner",
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "attempts": 1,
                            "timeout": 5.0,
                            "component": comp,
                            "grant": {
                                "http": [origin_a],
                                "allow_loopback_http": True,
                                "max_http_bytes": 4096,
                            },
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "H-1", "amount": 120}, agent="support")
                    runner.send("approve", {"order": "H-1"}, agent="manager")
                    runner.idle()
                    self.assertEqual(port_b_hits[0], 0, "ungranted PORT_B must never be hit")
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
                    explained = runner.explain()
                    self.assertEqual(len(explained["events"]), 4)
                    self.assertEqual(explained["events"][3]["payload"]["receipt"], "re_py_port_a")
        finally:
            if prev_secret is None:
                os.environ.pop("CAVEAT_HOST_SECRET", None)
            else:
                os.environ["CAVEAT_HOST_SECRET"] = prev_secret
            close_a()
            close_b()

    # ------------------------------------------------------------------ 6. Timeout preemption (CPU loop & hung HTTP) + concurrent send

    def test_infinite_cpu_loop_killed_and_retried_without_blocking_concurrent_send(self) -> None:
        seen_keys: List[str] = []

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            key = req.path.split("key=", 1)[1] if "key=" in req.path else ""
            seen_keys.append(key)
            body = json.dumps({"attempt": len(seen_keys)}).encode("utf-8")
            req.send_response(200)
            req.send_header("Content-Length", str(len(body)))
            req.end_headers()
            req.wfile.write(body)

        _port, origin, close_srv = start_http_server(handle)
        try:
            with tempfile.TemporaryDirectory(prefix="caveat-py-box-loop-") as tmp:
                tmp_path = pathlib.Path(tmp)
                eng = write_test_engine_module(
                    tmp_path,
                    "_cpu_loop_eng",
                    f"""
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode != "perform":
        return
    res = bridge.wasi_http_request("GET", "{origin}/try?key=" + req["key"])
    attempt = json.loads(res["body"].decode("utf-8"))["attempt"]
    if attempt == 1:
        # Tight infinite CPU loop inside isolated child process: killed on timeout.
        while True:
            pass
    bridge.report("refunded", json.dumps({{"receipt": f"re_after_loop_{{attempt}}"}}))
""",
                )
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    tmp_path / "store",
                    agent="runner",
                    generate_key=lambda _ctx: "rk_same_loop_key",
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "attempts": 2,
                            "timeout": 0.8,
                            "component": build_component_binary(
                                imports=(HOST_INTERFACE, "wasi:http/outgoing-handler@0.2.2")
                            ),
                            "grant": {"http": [origin], "allow_loopback_http": True},
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "L-1", "amount": 80}, agent="support")
                    runner.send("approve", {"order": "L-1"}, agent="manager")
                    # Concurrent send while child spins.
                    ping = runner.send("ping", {}, agent="support")
                    self.assertTrue(ping["accepted"])
                    self.assertEqual(runner.view()["bindings"]["refund"]["pings"], 1)
                    runner.idle()
                    self.assertEqual(seen_keys, ["rk_same_loop_key", "rk_same_loop_key"])
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
        finally:
            close_srv()

    def test_hung_http_aborted_and_child_killed_on_timeout_with_concurrent_send(self) -> None:
        seen_keys: List[str] = []
        release_hung = threading.Event()

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            key = req.path.split("key=", 1)[1] if "key=" in req.path else ""
            seen_keys.append(key)
            if len(seen_keys) == 1:
                release_hung.wait(timeout=5.0)
                return
            body = json.dumps({"receipt": "re_hung_retry_ok"}).encode("utf-8")
            req.send_response(200)
            req.send_header("Content-Length", str(len(body)))
            req.end_headers()
            req.wfile.write(body)

        _port, origin, close_srv = start_http_server(handle)
        try:
            with tempfile.TemporaryDirectory(prefix="caveat-py-box-hung-") as tmp:
                tmp_path = pathlib.Path(tmp)
                eng = write_test_engine_module(
                    tmp_path,
                    "_hung_http_eng",
                    f"""
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode != "perform":
        return
    res = bridge.wasi_http_request("GET", "{origin}/pay?key=" + req["key"])
    if not res.get("ok"):
        return
    receipt = json.loads(res["body"].decode("utf-8"))["receipt"]
    bridge.report("refunded", json.dumps({{"receipt": receipt}}))
""",
                )
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    tmp_path / "store",
                    agent="runner",
                    generate_key=lambda _ctx: "rk_same_hung_key",
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "attempts": 2,
                            "timeout": 0.8,
                            "component": build_component_binary(
                                imports=(HOST_INTERFACE, "wasi:http/outgoing-handler@0.2.2")
                            ),
                            "grant": {"http": [origin], "allow_loopback_http": True},
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "HUNG-1", "amount": 45}, agent="support")
                    runner.send("approve", {"order": "HUNG-1"}, agent="manager")
                    ping = runner.send("ping", {}, agent="support")
                    self.assertTrue(ping["accepted"])
                    runner.idle()
                    self.assertEqual(seen_keys, ["rk_same_hung_key", "rk_same_hung_key"])
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
        finally:
            release_hung.set()
            close_srv()

    # ------------------------------------------------------------------ 7. Child crash/OOM containment & report cap

    def test_child_crash_containment_and_oversized_report_refusal(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-crash-") as tmp:
            tmp_path = pathlib.Path(tmp)
            eng = write_test_engine_module(
                tmp_path,
                "_crash_eng",
                """
import json, os

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode == "perform":
        # Oversized report payload refused cleanly without touching store.
        refused = bridge.report("refunded", json.dumps({"receipt": "x" * 2048}))
        assert refused["tag"] == "refused" and refused["val"]["code"] == "payload_invalid", refused
        # Simulate abrupt OS OOM-kill / native crash of the child process.
        os._exit(137)
    # Lookup runs after child crash; parent runner stayed completely alive!
    reply = bridge.report("refunded", json.dumps({"receipt": "re_after_child_crash"}))
    assert reply["tag"] == "accepted", reply
""",
            )
            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp_path / "store",
                agent="runner",
                box=caveat.create_wasmtime_box(eng, max_report_bytes=256),
                tasks=[
                    {
                        "agent": "payments",
                        "answers": "refund",
                        "start": "refund_started",
                        "stop": "refund_stopped",
                        "attempts": 1,
                        "timeout": 5.0,
                        "component": build_component_binary(),
                    }
                ],
            ) as runner:
                runner.send("request_refund", {"order": "C-1", "amount": 25}, agent="support")
                runner.send("approve", {"order": "C-1"}, agent="manager")
                runner.idle()
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

    # ------------------------------------------------------------------ 8. Wall Rules 1, 2, 5 & 6 + component_task()

    def test_wall_rules_hostile_reports_leave_events_log_unchanged_and_component_task_api(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-wall-") as tmp:
            tmp_path = pathlib.Path(tmp)
            store_dir = tmp_path / "store"
            eng = write_test_engine_module(
                tmp_path,
                "_wall_eng",
                """
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode == "perform":
        assert bridge.waiting() is True
        r1 = bridge.report("approve", json.dumps({"order": "FORGED"}))
        assert r1["tag"] == "refused" and r1["val"]["origin"] == "input" and r1["val"]["code"] == "unknown_event", r1
        r2 = bridge.report("refunded", json.dumps({"revision": req["revision"] + 1, "receipt": "re_wrong"}))
        assert r2["tag"] == "refused" and r2["val"]["origin"] == "input" and r2["val"]["code"] == "payload_invalid", r2
        r3 = bridge.report("refunded", "{not-json")
        assert r3["tag"] == "refused" and r3["val"]["code"] == "payload_invalid", r3
        r4 = bridge.report("refunded", "[1,2,3]")
        assert r4["tag"] == "refused" and r4["val"]["code"] == "payload_invalid", r4
        return
    # lookup returns without reporting -> runner sends stop and needs_attention lists refund@1
""",
            )
            with caveat.open_runner(
                REFUND_PROGRAM,
                store_dir,
                agent="runner",
                generate_key=lambda _ctx: "rk_wall_py",
                box=caveat.create_wasmtime_box(eng),
            ) as runner:
                runner.component_task(
                    agent="payments",
                    answers="refund",
                    start="refund_started",
                    stop="refund_stopped",
                    attempts=1,
                    timeout=5.0,
                    component=build_component_binary(),
                )
                runner.start()
                runner.send("request_refund", {"order": "W-1", "amount": 35}, agent="support")
                runner.send("approve", {"order": "W-1"}, agent="manager")
                runner.idle()
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "needs a person")
                self.assertEqual(len(runner.needs_attention()), 1)
                self.assertEqual(runner.needs_attention()[0]["reason"], "stopped")
                lines = [
                    json.loads(line)
                    for line in (store_dir / "events.jsonl").read_text(encoding="utf-8").strip().splitlines()
                ]
                self.assertEqual(
                    [line["event"] for line in lines],
                    ["request_refund", "approve", "refund_started", "refund_stopped"],
                )

    # ------------------------------------------------------------------ 9. Confined filesystem (ro, rw, traversal, symlink)

    def test_confined_filesystem_ro_rw_traversal_and_symlink_escape(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-fs-") as tmp:
            root = pathlib.Path(tmp)
            outside = root / "outside"
            ro_dir = root / "ro-data"
            rw_dir = root / "rw-data"
            for d in (outside, ro_dir, rw_dir):
                d.mkdir()
            secret = outside / "secret.txt"
            secret.write_text("TOP_SECRET", encoding="utf-8")
            (ro_dir / "hello.txt").write_text("re_from_py_ro", encoding="utf-8")

            symlink_ok = False
            try:
                os.symlink(str(secret), str(ro_dir / "escape-link.txt"))
                symlink_ok = True
            except OSError:
                symlink_ok = False

            eng = write_test_engine_module(
                root,
                "_fs_eng",
                f"""
import json

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode != "perform":
        return
    preopens = {{guest: (idx, m) for idx, guest, m in bridge.wasi_fs_preopens()}}
    ro_idx, _ = preopens["/ro"]
    rw_idx, _ = preopens["/rw"]

    opened = bridge.wasi_fs_open(ro_idx, "hello.txt")
    assert opened["ok"] is True, opened
    read_res = bridge.wasi_fs_read(opened["fd"], 0, 1024)
    bridge.wasi_fs_close(opened["fd"])
    text = read_res["bytes"].decode("utf-8")
    assert text == "re_from_py_ro", text

    ro_write = bridge.wasi_fs_open(ro_idx, "nope.txt", create=True, write=True)
    assert ro_write["ok"] is False and ro_write["error_code"] == "read-only", ro_write

    trav = bridge.wasi_fs_open(ro_idx, "../outside/secret.txt")
    assert trav["ok"] is False and trav["error_code"] == "not-permitted", trav

    if {symlink_ok!r}:
        sym = bridge.wasi_fs_open(ro_idx, "escape-link.txt")
        assert sym["ok"] is False and sym["error_code"] == "not-permitted", sym

    out = bridge.wasi_fs_open(rw_idx, "receipt.txt", create=True, truncate=True, write=True)
    assert out["ok"] is True, out
    w = bridge.wasi_fs_write(out["fd"], 0, b"written-py-ok")
    assert w["ok"] is True and w["written"] == 13, w
    bridge.wasi_fs_close(out["fd"])

    reply = bridge.report("refunded", json.dumps({{"receipt": text}}))
    assert reply["tag"] == "accepted", reply
""",
            )
            with caveat.open_runner(
                REFUND_PROGRAM,
                root / "store",
                agent="runner",
                box=caveat.create_wasmtime_box(eng),
                tasks=[
                    {
                        "agent": "payments",
                        "answers": "refund",
                        "start": "refund_started",
                        "stop": "refund_stopped",
                        "attempts": 1,
                        "timeout": 5.0,
                        "component": build_component_binary(
                            imports=(HOST_INTERFACE, "wasi:filesystem/preopens@0.2.2")
                        ),
                        "grant": {
                            "dirs": [
                                {"path": str(ro_dir), "guest": "/ro", "mode": "ro"},
                                {"path": str(rw_dir), "guest": "/rw", "mode": "rw"},
                            ]
                        },
                    }
                ],
            ) as runner:
                runner.send("request_refund", {"order": "FS-1", "amount": 12}, agent="support")
                runner.send("approve", {"order": "FS-1"}, agent="manager")
                runner.idle()
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
                self.assertEqual((rw_dir / "receipt.txt").read_text(encoding="utf-8"), "written-py-ok")

    # ------------------------------------------------------------------ 10. Wasmtime engine config/limits/epoch wiring

    def test_wasmtime_engine_configuration_and_epoch_limits_wiring(self) -> None:
        recorded: Dict[str, Any] = {}

        class StubConfig:
            def __init__(self) -> None:
                self.epoch_interruption = False
                self.wasm_component_model = False
                recorded["config"] = self

        class StubEngine:
            def __init__(self, cfg: StubConfig) -> None:
                self.cfg = cfg
                self.epochs = 0
                recorded["engine"] = self

            def increment_epoch(self) -> None:
                self.epochs += 1

        class StubWasiConfig:
            def __init__(self) -> None:
                self.argv: List[str] = ["inherited"]
                self.env: List[Tuple[str, str]] = [("SECRET", "1")]
                recorded["wasi"] = self

        class StubStore:
            def __init__(self, eng: StubEngine) -> None:
                self.eng = eng
                self.limits: Dict[str, Any] = {}
                self.deadline: Optional[int] = None
                self.wasi: Optional[StubWasiConfig] = None
                recorded["store"] = self

            def set_limits(self, **kwargs: Any) -> None:
                self.limits = kwargs

            def set_epoch_deadline(self, ticks: int) -> None:
                self.deadline = ticks

            def set_wasi(self, cfg: StubWasiConfig) -> None:
                self.wasi = cfg

        class StubLinkerSub:
            def __init__(self, name: str) -> None:
                self.name = name
                self.funcs: Dict[str, Any] = {}

            def __enter__(self) -> StubLinkerSub:
                return self

            def __exit__(self, *_a: Any) -> None:
                return None

            def add_func(self, name: str, fn: Any) -> None:
                self.funcs[name] = fn

        class StubRoot:
            def __init__(self) -> None:
                self.instances: Dict[str, StubLinkerSub] = {}

            def __enter__(self) -> StubRoot:
                return self

            def __exit__(self, *_a: Any) -> None:
                return None

            def add_instance(self, name: str) -> StubLinkerSub:
                sub = StubLinkerSub(name)
                self.instances[name] = sub
                return sub

        class StubInstance:
            def __init__(self, host_funcs: Dict[str, Any]) -> None:
                self._host_funcs = host_funcs

            def get_func(self, _store: StubStore, name: str) -> Any:
                def call(store: StubStore, req: Dict[str, Any]) -> None:
                    recorded["called_mode"] = name
                    recorded["called_req"] = req
                    recorded["waiting_val"] = self._host_funcs["waiting"](store)
                    recorded["report_val"] = self._host_funcs["report"](
                        store, "refunded", json.dumps({"receipt": "re_wasmtime_stub"})
                    )

                return call

        class StubLinker:
            def __init__(self, _eng: StubEngine) -> None:
                self._root = StubRoot()
                recorded["linker"] = self

            def root(self) -> StubRoot:
                return self._root

            def instantiate(self, _store: StubStore, _comp: Any) -> StubInstance:
                return StubInstance(self._root.instances[HOST_INTERFACE].funcs)

        class StubComponent:
            def __init__(self, _eng: StubEngine, data: bytes) -> None:
                self.data = data

        class StubComponentNS:
            Component = StubComponent
            Linker = StubLinker

        class StubWasmtime:
            __name__ = "_stub_wasmtime"
            Config = StubConfig
            Engine = StubEngine
            Store = StubStore
            WasiConfig = StubWasiConfig
            component = StubComponentNS

        class FakeBridge:
            def waiting(self) -> bool:
                return True

            def report(self, event: str, payload_json: str) -> Dict[str, Any]:
                recorded["bridge_report"] = (event, payload_json)
                return {"tag": "accepted"}

        _run_wasmtime_in_child(
            StubWasmtime,
            build_component_binary(),
            "perform",
            {"id": "refund@1", "revision": 1, "key": "rk_1", "value": 42.0, "grounds": []},
            FakeBridge(),  # type: ignore[arg-type]
            {"memory_mb": 32},
            5.0,
        )
        self.assertTrue(recorded["config"].epoch_interruption)
        self.assertEqual(recorded["store"].limits["memory_size"], 32 * 1024 * 1024)
        self.assertEqual(recorded["store"].deadline, 1)
        self.assertEqual(recorded["wasi"].argv, [])
        self.assertEqual(recorded["wasi"].env, [])
        self.assertEqual(recorded["called_mode"], "perform")
        self.assertEqual(recorded["waiting_val"], True)
        self.assertEqual(recorded["report_val"], {"tag": "accepted"})

    def test_D119_component_that_defines_more_than_one_memory_is_refused_at_startup(self) -> None:
        def core_module_defining_memories(count: int) -> bytes:
            payload = _u32_leb(count) + b"\x00\x01" * count
            return b"\x00asm\x01\x00\x00\x00" + _section(5, payload)

        def core_name(text: str) -> bytes:
            raw = text.encode("utf-8")
            return _u32_leb(len(raw)) + raw

        importing = b"\x00asm\x01\x00\x00\x00" + _section(
            2, b"\x01" + core_name("env") + core_name("memory") + b"\x02\x00\x01"
        )
        base = build_component_binary()
        one_memory = _section(1, core_module_defining_memories(1))

        self.assertEqual(caveat.validate_task_component(base + one_memory).world, COMPONENT_WORLD)
        self.assertEqual(
            caveat.validate_task_component(base + one_memory + _section(1, importing)).world, COMPONENT_WORLD
        )
        with self.assertRaisesRegex(
            caveat.RunnerError,
            "component defines 2 linear memories; a boxed task may define only one, "
            "so that its memory limit holds for the whole try",
        ):
            caveat.validate_task_component(base + one_memory + one_memory)
        nested = _section(4, b"\x00asm\x0d\x00\x01\x00" + one_memory)
        with self.assertRaisesRegex(caveat.RunnerError, "component defines 2 linear memories"):
            caveat.validate_task_component(base + one_memory + nested)
        with self.assertRaisesRegex(caveat.RunnerError, "component defines 2 linear memories"):
            caveat.validate_task_component(base + _section(1, core_module_defining_memories(2)))
        with self.assertRaisesRegex(caveat.RunnerError, "core module without the WebAssembly header"):
            caveat.validate_task_component(base + _section(1, b"\x01\x02\x03\x04\x01\x00\x00\x00"))

    def test_D119_wasmtime_store_gives_a_try_one_memory_capped_at_memory_mb(self) -> None:
        recorded: Dict[str, Any] = {}

        class Stop(Exception):
            pass

        class StubConfig:
            epoch_interruption = False

        class StubEngine:
            def __init__(self, _cfg: Any) -> None:
                pass

        class StubStore:
            def __init__(self, _engine: Any) -> None:
                pass

            def set_limits(self, **kwargs: Any) -> None:
                recorded.update(kwargs)
                raise Stop()

        class StubWasmtime:
            __name__ = "_stub_wasmtime_d119"
            Config = StubConfig
            Engine = StubEngine
            Store = StubStore

        with self.assertRaises(Stop):
            _run_wasmtime_in_child(
                StubWasmtime,
                build_component_binary(),
                "perform",
                {"id": "refund@1", "revision": 1, "key": "rk_1", "value": 42.0, "grounds": []},
                None,  # type: ignore[arg-type]
                {"memory_mb": 8},
                5.0,
            )
        # Wasmtime caps each memory's size, so a try may create only one memory.
        self.assertEqual(recorded["memories"], 1)
        self.assertEqual(recorded["memory_size"], 8 * 1024 * 1024)

    def test_D117_wasmtime_engine_refuses_components_that_import_wasi_at_startup(self) -> None:
        class StubConfig:
            epoch_interruption = False
            wasm_component_model = False

        class StubEngine:
            def __init__(self, _cfg: Any) -> None:
                pass

        class StubStore:
            pass

        class StubComponent:
            def __init__(self, _eng: Any, data: bytes) -> None:
                self.data = data

        class StubLinker:
            pass

        class StubComponentNS:
            Component = StubComponent
            Linker = StubLinker

        class StubWasmtime:
            __name__ = "_stub_wasmtime_d117"
            Config = StubConfig
            Engine = StubEngine
            Store = StubStore
            component = StubComponentNS

        wasmtime_box = caveat.create_wasmtime_box(StubWasmtime)
        host_only = build_component_binary()
        wasi = build_component_binary(
            imports=(HOST_INTERFACE, "wasi:cli/environment@0.2.2", "wasi:filesystem/preopens@0.2.2")
        )

        # A component that uses only Caveat's host interface still prepares.
        prepared = wasmtime_box.prepare_task(agent="payments", answers="refund", component=host_only)
        prepared.dispose()

        # One that imports WASI is refused at startup, naming what it asked for.
        with self.assertRaises(caveat.RunnerError) as caught:
            wasmtime_box.prepare_task(agent="payments", answers="refund", component=wasi)
        self.assertEqual(caught.exception.kind, "config")
        message = str(caught.exception)
        self.assertIn("wasi:cli/environment@0.2.2", message)
        self.assertIn("wasi:filesystem/preopens@0.2.2", message)
        self.assertIn("Node runner", message)

        # So open_runner fails before it touches the store.
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-d117-") as tmp:
            store_dir = pathlib.Path(tmp) / "store"
            with self.assertRaises(caveat.RunnerError) as opened:
                caveat.open_runner(
                    REFUND_PROGRAM,
                    caveat.file_store(store_dir),
                    agent="runner",
                    box=wasmtime_box,
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "attempts": 1,
                            "timeout": 5.0,
                            "component": wasi,
                        }
                    ],
                )
            self.assertEqual(opened.exception.kind, "config")
            self.assertFalse((store_dir / "events.jsonl").exists())

        # An engine adapter that supplies run_component provides its own host.
        class AdapterEngine:
            __name__ = "_stub_adapter_d117"

            @staticmethod
            def run_component(*_args: Any) -> None:
                return None

        adapter_box = caveat.create_wasmtime_box(AdapterEngine)
        adapter_box.prepare_task(agent="payments", answers="refund", component=wasi).dispose()

    # ------------------------------------------------------------------ 11. CLI `python -m caveat_lang run` boxed tasks

    def test_cli_boxed_component_missing_wasmtime_and_tasks_with_box(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-cli-") as tmp:
            root = pathlib.Path(tmp)
            prog = root / "refund.cav"
            comp = root / "pay.wasm"
            prog.write_text(REFUND_PROGRAM, encoding="utf-8")
            comp.write_bytes(build_component_binary())

            # Case A: --component without wasmtime installed -> exit 2 with actionable message
            if importlib.util.find_spec("wasmtime") is None:
                res = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "caveat_lang",
                        "run",
                        "--agent",
                        "runner",
                        "--component",
                        f"payments:refund:refund_started:refund_stopped={comp}",
                        "--store",
                        str(root / "store-no-wasmtime"),
                        str(prog),
                    ],
                    input="",
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
                ready = json.loads(res.stdout.strip())
                self.assertIs(ready["ready"], False)
                self.assertEqual(ready["error"]["kind"], "config")
                self.assertIn("wasmtime", ready["error"]["message"])

            # Case B: --tasks exporting {agent, box, tasks} runs boxed component over stdio
            write_test_engine_module(
                root,
                "_cli_box_eng",
                """
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode == "perform":
        bridge.report("refunded", json.dumps({"receipt": f"re_py_cli_{req['revision']}"}))
""",
            )
            tasks_mod = root / "boxed_tasks.py"
            tasks_mod.write_text(
                f"""
import sys
sys.path.insert(0, {str(root)!r})
import _cli_box_eng
import caveat_lang as caveat

agent = "runner"
box = caveat.create_wasmtime_box(_cli_box_eng)
tasks = [{{
    "agent": "payments",
    "answers": "refund",
    "start": "refund_started",
    "stop": "refund_stopped",
    "component": {str(comp)!r},
}}]
""",
                encoding="utf-8",
            )
            stdin_lines = "\n".join(
                [
                    json.dumps({"id": 1, "op": "dispatch", "event": "request_refund", "payload": {"order": "CLI-1", "amount": 19}, "agent": "support"}),
                    json.dumps({"id": 2, "op": "dispatch", "event": "approve", "payload": {"order": "CLI-1"}, "agent": "manager"}),
                    json.dumps({"id": 3, "op": "idle"}),
                    json.dumps({"id": 4, "op": "view"}),
                    json.dumps({"id": 5, "op": "close"}),
                ]
            ) + "\n"
            ran = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "caveat_lang",
                    "run",
                    "--tasks",
                    str(tasks_mod),
                    "--store",
                    str(root / "store-with-box"),
                    str(prog),
                ],
                input=stdin_lines,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
            out_lines = [json.loads(line) for line in ran.stdout.strip().splitlines()]
            self.assertIs(out_lines[0]["ready"], True)
            view_line = next(item for item in out_lines if item.get("id") == 4)
            self.assertEqual(view_line["view"]["bindings"]["refund"]["status"], "paid or failed")

    # ------------------------------------------------------------------ 12. Shared JS/Python parity fixture (boxed)

    def test_shared_runner_parity_fixture_boxed_matches_step2_and_node_bytes(self) -> None:
        fixture_path = REPO_ROOT / "tests" / "fixtures" / "runner-parity" / "refund.fixture.json"
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))

        def run_boxed_python_case(case: Dict[str, Any]) -> Dict[str, Any]:
            source = fixture["programs"][case["program"]]
            with tempfile.TemporaryDirectory(prefix="caveat-py-box-parity-") as tmp:
                root = pathlib.Path(tmp)
                store_dir = root / "store"
                state_dir = root / "script-state"
                state_dir.mkdir()
                (state_dir / "script.json").write_text(json.dumps(case["script"]), encoding="utf-8")

                eng = write_test_engine_module(
                    root,
                    "_parity_eng",
                    """
import json

def run_component(_bytes, mode, req, bridge, _grant):
    preopens = {guest: idx for idx, guest, _m in bridge.wasi_fs_preopens()}
    idx = preopens["/state"]
    sf = bridge.wasi_fs_open(idx, "script.json")
    script = json.loads(bridge.wasi_fs_read(sf["fd"], 0, 65536)["bytes"].decode("utf-8"))
    bridge.wasi_fs_close(sf["fd"])
    entry = script.get(req["id"]) or {}

    if mode == "perform":
        counter_name = f"count_{req['revision']}.txt"
        cf = bridge.wasi_fs_open(idx, counter_name)
        count = 0
        if cf.get("ok"):
            raw = bridge.wasi_fs_read(cf["fd"], 0, 64)["bytes"].decode("utf-8").strip()
            count = int(raw) if raw else 0
            bridge.wasi_fs_close(cf["fd"])
        wf = bridge.wasi_fs_open(idx, counter_name, create=True, truncate=True, write=True)
        bridge.wasi_fs_write(wf["fd"], 0, str(count + 1).encode("utf-8"))
        bridge.wasi_fs_close(wf["fd"])
        actions = entry.get("perform") or []
        act = actions[count] if count < len(actions) else {"action": "noop"}
    else:
        act = entry.get("lookup") or {"action": "noop"}

    if act["action"] == "throw":
        raise RuntimeError(act.get("message", "boom"))
    if act["action"] == "report":
        bridge.report(act["event"], json.dumps(act.get("payload") or {}))
""",
                )
                comp = build_component_binary(
                    imports=(HOST_INTERFACE, "wasi:filesystem/preopens@0.2.2")
                )
                box = caveat.create_wasmtime_box(eng)

                def open_one() -> caveat.Runner:
                    return caveat.open_runner(
                        source,
                        store_dir,
                        agent="runner",
                        generate_key=lambda ctx: case["keys"][ctx["id"]],
                        box=box,
                        tasks=[
                            {
                                "agent": "payments",
                                "answers": "refund",
                                "start": "refund_started",
                                "stop": "refund_stopped",
                                "attempts": case["attempts"],
                                "timeout": 5.0,
                                "component": comp,
                                "grant": {"dirs": [{"path": str(state_dir), "guest": "/state", "mode": "rw"}]},
                            }
                        ],
                    )

                runner = open_one()
                try:
                    for step in case["steps"]:
                        op = step["op"]
                        if op == "send":
                            runner.send(step["event"], step.get("payload", {}), agent=step["agent"])
                        elif op == "idle":
                            runner.idle()
                        elif op == "reopen":
                            runner.close()
                            runner = open_one()
                    runner.idle()
                    return {
                        "events": (store_dir / "events.jsonl").read_text(encoding="utf-8"),
                        "runner_state": json.loads((store_dir / "runner.json").read_text(encoding="utf-8")),
                        "snapshot": runner.snapshot(),
                        "view": runner.view(),
                        "explain": runner.explain(),
                    }
                finally:
                    runner.close()

        def run_step2_python_case(case: Dict[str, Any]) -> Dict[str, Any]:
            source = fixture["programs"][case["program"]]
            counts: Dict[str, int] = {}

            def perform(req: caveat.TaskRequest, report: Any) -> None:
                idx = counts.get(req.id, 0)
                counts[req.id] = idx + 1
                actions = (case["script"].get(req.id) or {}).get("perform") or []
                act = actions[idx] if idx < len(actions) else {"action": "noop"}
                if act["action"] == "throw":
                    raise RuntimeError(act.get("message", "boom"))
                if act["action"] == "report":
                    report(act["event"], act.get("payload") or {})

            def lookup(req: caveat.TaskRequest, report: Any) -> None:
                act = (case["script"].get(req.id) or {}).get("lookup") or {"action": "noop"}
                if act["action"] == "throw":
                    raise RuntimeError(act.get("message", "boom"))
                if act["action"] == "report":
                    report(act["event"], act.get("payload") or {})

            with tempfile.TemporaryDirectory(prefix="caveat-py-step2-parity-") as tmp:
                store_dir = pathlib.Path(tmp) / "store"

                def open_one() -> caveat.Runner:
                    return caveat.open_runner(
                        source,
                        store_dir,
                        agent="runner",
                        generate_key=lambda ctx: case["keys"][ctx["id"]],
                        tasks=[
                            {
                                "agent": "payments",
                                "answers": "refund",
                                "start": "refund_started",
                                "stop": "refund_stopped",
                                "attempts": case["attempts"],
                                "timeout": 5.0,
                                "perform": perform,
                                "lookup": lookup,
                            }
                        ],
                    )

                runner = open_one()
                try:
                    for step in case["steps"]:
                        op = step["op"]
                        if op == "send":
                            runner.send(step["event"], step.get("payload", {}), agent=step["agent"])
                        elif op == "idle":
                            runner.idle()
                        elif op == "reopen":
                            runner.close()
                            runner = open_one()
                    runner.idle()
                    return {
                        "events": (store_dir / "events.jsonl").read_text(encoding="utf-8"),
                        "runner_state": json.loads((store_dir / "runner.json").read_text(encoding="utf-8")),
                        "snapshot": runner.snapshot(),
                        "view": runner.view(),
                        "explain": runner.explain(),
                    }
                finally:
                    runner.close()

        # Also compare against Node's boxed runner (caveat-lang/box) when the built JS runtime exists!
        js_runtime_wasm = REPO_ROOT / "dist" / "pkg-reactive" / "caveat_runtime_bg.wasm"
        js_results: Optional[Dict[str, Any]] = None
        if js_runtime_wasm.exists():
            kit_node_url = (REPO_ROOT / "kit" / "lib" / "node.mjs").as_uri()
            kit_box_url = (REPO_ROOT / "kit" / "lib" / "box-node.mjs").as_uri()
            kit_run_url = (REPO_ROOT / "kit" / "lib" / "run.mjs").as_uri()
            kit_starter_url = (REPO_ROOT / "kit" / "lib" / "starter-node.mjs").as_uri()
            node_script = (
                """
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadRuntimeFromDirectory } from '__KIT_NODE_URL__';
import { createJcoBox, HOST_INTERFACE } from '__KIT_BOX_URL__';
import { openRunner } from '__KIT_RUN_URL__';
import { fileStore } from '__KIT_STARTER_URL__';

function u32(n) { const o = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; }
function nm(s, t = 0) { const b = Buffer.from(s, 'utf8'); return [t, ...u32(b.length), ...b]; }
function sec(id, p) { return [id, ...u32(p.length), ...p]; }
const comp = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00,
  ...sec(10, [...u32(2), ...nm(HOST_INTERFACE, 1), 5, 0, ...nm('wasi:filesystem/preopens@0.2.2', 1), 5, 0]),
  ...sec(11, [...u32(2), ...nm('perform', 0), 1, 0, 0, ...nm('lookup', 0), 1, 1, 0]),
]);
const glue = `
  export async function instantiate(_getCoreModule, imports) {
    const host = imports['caveat:task/host@0.1.0'];
    const preopens = imports['wasi:filesystem/preopens@0.2.2'];
    function run(mode, req) {
      const dir = preopens.getDirectories()[0][0];
      const sf = dir.openAt({}, 'script.json', {}, { read: true });
      const [sBytes] = sf.read(65536n, 0n);
      sf.close();
      const script = JSON.parse(new TextDecoder().decode(sBytes));
      const entry = script[req.id] || {};
      let act;
      if (mode === 'perform') {
        const cname = 'count_' + Number(req.revision) + '.txt';
        let count = 0;
        try {
          const cf = dir.openAt({}, cname, {}, { read: true });
          const [cb] = cf.read(64n, 0n);
          cf.close();
          const txt = new TextDecoder().decode(cb).trim();
          count = txt ? Number(txt) : 0;
        } catch {}
        const wf = dir.openAt({}, cname, { create: true, truncate: true }, { write: true });
        wf.write(new TextEncoder().encode(String(count + 1)), 0n);
        wf.close();
        const actions = entry.perform || [];
        act = count < actions.length ? actions[count] : { action: 'noop' };
      } else {
        act = entry.lookup || { action: 'noop' };
      }
      if (act.action === 'throw') throw new Error(act.message || 'boom');
      if (act.action === 'report') host.report(act.event, JSON.stringify(act.payload || {}));
    }
    return { perform(req) { run('perform', req); }, lookup(req) { run('lookup', req); } };
  }
`;

const runtime = await loadRuntimeFromDirectory();
const fixture = JSON.parse(await readFile('tests/fixtures/runner-parity/refund.fixture.json', 'utf8'));
const box = createJcoBox({ jco: { transpile: () => ({ files: new Map([['task.js', glue]]), imports: [HOST_INTERFACE, 'wasi:filesystem/preopens@0.2.2'] }) } });
const out = {};
for (const c of fixture.cases) {
  const dir = await mkdtemp(path.join(tmpdir(), 'caveat-js-box-parity-'));
  try {
    const storeDir = path.join(dir, 'store');
    const stateDir = path.join(dir, 'state');
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, 'script.json'), JSON.stringify(c.script));
    const source = fixture.programs[c.program];
    const openOne = async () => openRunner({
      runtime, source, store: await fileStore(storeDir), agent: 'runner', box,
      generateKey: ({ id }) => c.keys[id],
      tasks: [{
        agent: 'payments', answers: 'refund', start: 'refund_started', stop: 'refund_stopped',
        attempts: c.attempts, timeout: 5000, component: comp,
        grant: { dirs: [{ path: stateDir, guest: '/state', mode: 'rw' }] },
      }],
    });
    let runner = await openOne();
    try {
      for (const step of c.steps) {
        if (step.op === 'send') await runner.send(step.event, step.payload ?? {}, { agent: step.agent });
        else if (step.op === 'idle') await runner.idle();
        else if (step.op === 'reopen') { await runner.close(); runner = await openOne(); }
      }
      await runner.idle();
      out[c.id] = {
        events: await readFile(path.join(storeDir, 'events.jsonl'), 'utf8'),
        runner_state: JSON.parse(await readFile(path.join(storeDir, 'runner.json'), 'utf8')),
        snapshot: runner.snapshot(),
        view: runner.view(),
        explain: await runner.explain(),
      };
    } finally { await runner.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
process.stdout.write(JSON.stringify(out));
"""
                .replace("__KIT_NODE_URL__", kit_node_url)
                .replace("__KIT_BOX_URL__", kit_box_url)
                .replace("__KIT_RUN_URL__", kit_run_url)
                .replace("__KIT_STARTER_URL__", kit_starter_url)
            )
            with tempfile.TemporaryDirectory(prefix="caveat-js-box-driver-") as driver_tmp:
                driver_path = pathlib.Path(driver_tmp) / "driver.mjs"
                driver_path.write_text(node_script, encoding="utf-8")
                ran_node = subprocess.run(
                    ["node", str(driver_path)],
                    cwd=str(REPO_ROOT),
                    text=True,
                    capture_output=True,
                    check=False,
                )
            self.assertEqual(ran_node.returncode, 0, ran_node.stderr)
            js_results = json.loads(ran_node.stdout)

        for case in fixture["cases"]:
            py_boxed = run_boxed_python_case(case)
            py_step2 = run_step2_python_case(case)
            self.assertEqual(py_boxed["events"], py_step2["events"], f"{case['id']} events.jsonl vs step2")
            self.assertEqual(py_boxed["runner_state"], py_step2["runner_state"], f"{case['id']} runner.json vs step2")
            self.assertEqual(py_boxed["snapshot"], py_step2["snapshot"], f"{case['id']} snapshot vs step2")
            self.assertEqual(py_boxed["view"], py_step2["view"], f"{case['id']} view vs step2")
            self.assertEqual(py_boxed["explain"], py_step2["explain"], f"{case['id']} explain vs step2")

            if js_results is not None:
                js_boxed = js_results[case["id"]]
                self.assertEqual(py_boxed["events"], js_boxed["events"], f"{case['id']} events.jsonl Python vs Node boxed")
                self.assertEqual(py_boxed["runner_state"], js_boxed["runner_state"], f"{case['id']} runner.json Python vs Node boxed")
                self.assertEqual(py_boxed["snapshot"], js_boxed["snapshot"], f"{case['id']} snapshot Python vs Node boxed")
                self.assertEqual(py_boxed["view"], js_boxed["view"], f"{case['id']} view Python vs Node boxed")
                self.assertEqual(py_boxed["explain"], js_boxed["explain"], f"{case['id']} explain Python vs Node boxed")


if __name__ == "__main__":
    unittest.main()
