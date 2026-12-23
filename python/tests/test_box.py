"""Step 3 Python capability-boxed WebAssembly task runner tests
(caveat_lang._box, create_wasmtime_box, docs/design/boxed-tasks.md).
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import os
import pathlib
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from typing import Any, Callable, Dict, List, Optional, Tuple

import caveat_lang as caveat
from caveat_lang._box import (
    ResolvedDirGrant,
    _handle_parent_rpc,
    _prevalidate_with_wasmtime,
    _run_wasmtime_in_child,
    child_code_dirs,
    execute_granted_http,
    validate_protected_dirs,
)
from caveat_lang._box_policy import (
    COMPONENT_WORLD,
    HOST_INTERFACE,
    PROVIDED_WASI_INTERFACES,
    is_loopback_ip,
    normalize_grant,
    normalize_http_origin,
)
from caveat_lang._box_wasi import WasiHost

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
        self.assertEqual(meta, {"ok": False, "error_tag": "destination-IP-prohibited"})

        mixed = execute_granted_http(
            {"method": "GET", "url": "https://api.payments.example/charge"},
            grant,
            lookup_fn=lambda _h: [("93.184.216.34", 2), ("10.0.0.5", 2)],
        )
        self.assertEqual(mixed, {"ok": False, "error_tag": "destination-IP-prohibited"})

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
                            # The timeout includes starting the child process, which a
                            # loaded CI machine can take most of a second to do.
                            "timeout": 5.0,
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
                    # D122: runner.json says the first try ran out of time.
                    state = json.loads((tmp_path / "store" / "runner.json").read_text(encoding="utf-8"))
                    self.assertEqual(
                        state["requests"]["refund@1"]["failures"],
                        [{"step": "perform", "attempt": 1, "reason": "timed_out"}],
                    )
        finally:
            close_srv()

    def test_hung_http_aborted_and_child_killed_on_timeout_with_concurrent_send(self) -> None:
        seen_keys: List[str] = []
        release_hung = threading.Event()

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            key = req.path.split("key=", 1)[1] if "key=" in req.path else ""
            seen_keys.append(key)
            if len(seen_keys) == 1:
                release_hung.wait(timeout=60.0)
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
                            # The timeout includes starting the child process, which a
                            # loaded CI machine can take most of a second to do.
                            "timeout": 5.0,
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
                    # D122: runner.json says the first try ran out of time.
                    state = json.loads((tmp_path / "store" / "runner.json").read_text(encoding="utf-8"))
                    self.assertEqual(
                        state["requests"]["refund@1"]["failures"],
                        [{"step": "perform", "attempt": 1, "reason": "timed_out"}],
                    )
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
            reports: List[Any] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp_path / "store",
                agent="runner",
                box=caveat.create_wasmtime_box(eng, max_report_bytes=256),
                on_error=reports.append,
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
                # D122: the crashed try is recorded as an error, with why.
                stored = json.loads((tmp_path / "store" / "runner.json").read_text(encoding="utf-8"))
                self.assertEqual(
                    stored["requests"]["refund@1"]["failures"], [{"step": "perform", "attempt": 1, "reason": "error"}]
                )
                self.assertEqual(
                    [str(report["error"]) for report in reports], ["the box process stopped before the try ended"]
                )

    def test_D122_a_boxed_try_or_lookup_that_raises_is_an_error_and_on_error_gets_its_message(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-d122-") as tmp:
            tmp_path = pathlib.Path(tmp)
            eng = write_test_engine_module(
                tmp_path,
                "_d122_eng",
                """
def run_component(_bytes, mode, _req, _bridge, _grant):
    raise RuntimeError("provider said 502 in " + mode)
""",
            )
            reports: List[Any] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                tmp_path / "store",
                agent="runner",
                box=caveat.create_wasmtime_box(eng),
                on_error=reports.append,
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
                runner.send("request_refund", {"order": "D122-1", "amount": 20}, agent="support")
                runner.send("approve", {"order": "D122-1"}, agent="manager")
                runner.idle()
                # The box used to end such a try as if it had returned, so the
                # runner could not tell a crash from a task with nothing to report.
                failures = [{"step": "perform", "attempt": 1, "reason": "error"}, {"step": "lookup", "reason": "error"}]
                self.assertEqual(runner.needs_attention()[0]["failures"], failures)
                stored = json.loads((tmp_path / "store" / "runner.json").read_text(encoding="utf-8"))
                self.assertEqual(stored["requests"]["refund@1"]["failures"], failures)
                self.assertEqual(
                    [(report["step"], str(report["error"])) for report in reports],
                    [("perform", "provider said 502 in perform"), ("lookup", "provider said 502 in lookup")],
                )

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

            # The engine lives in a folder of its own: a read-write grant may
            # not overlap a folder the box child loads code from (D121).
            engine_dir = root / "engine"
            engine_dir.mkdir()
            eng = write_test_engine_module(
                engine_dir,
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
        # WASI comes from Caveat's own host (_box_wasi.py), whose files and
        # web calls cross to the parent; Wasmtime's own WASI, which would
        # reach them itself, is never configured.
        self.assertNotIn("wasi", recorded)
        self.assertIsNone(recorded["store"].wasi)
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
        self.assertIn("pip install --upgrade wasmtime", message)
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

        # An engine whose component API can define host resources gets WASI
        # from Caveat's own host (_box_wasi.py), so the component prepares.
        # Startup links that host as each try will (D138).
        class ResourceComponentType:
            @staticmethod
            def imports(_engine: Any) -> Dict[str, Any]:
                return {
                    HOST_INTERFACE: None,
                    "wasi:cli/environment@0.2.2": None,
                    "wasi:filesystem/preopens@0.2.2": None,
                }

        class ResourceComponent(StubComponent):
            type = ResourceComponentType()

        class ResourceLinker:
            def __init__(self, _engine: Any) -> None:
                self._root = _FakeLinkerRoot()

            def root(self) -> _FakeLinkerRoot:
                return self._root

            def define_unknown_imports_as_traps(self, _component: Any) -> None:
                return None

        class StubResourceType:
            @staticmethod
            def host(type_id: int) -> int:
                return type_id

        class StubResourceHost:
            @staticmethod
            def own(rep: int, type_id: int) -> Tuple[int, int]:
                return (rep, type_id)

        class ResourceComponentNS(StubComponentNS):
            Component = ResourceComponent
            Linker = ResourceLinker
            ResourceType = StubResourceType
            ResourceHost = StubResourceHost
            Variant = object
            Record = object

        class ResourceWasmtime(StubWasmtime):
            __name__ = "_stub_resource_wasmtime_d117"
            component = ResourceComponentNS

        resource_box = caveat.create_wasmtime_box(ResourceWasmtime)
        resource_box.prepare_task(agent="payments", answers="refund", component=wasi).dispose()

    # ------------------------------------------------------------------ D121. Where the box child loads its code

    def test_D121_box_child_runs_in_the_caveat_folder_and_not_the_runners(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-d121-") as tmp:
            root = pathlib.Path(tmp)
            runner_dir = root / "runner-cwd"
            engine_dir = root / "engine"
            runner_dir.mkdir()
            engine_dir.mkdir()
            # A module in the runner's working folder, where a task's earlier
            # writes or a shared checkout could have left one.
            (runner_dir / "planted_d121.py").write_text("PLANTED = True\n", encoding="utf-8")
            eng = write_test_engine_module(
                engine_dir,
                "_d121_eng",
                f"""
import importlib.util, json, os, sys

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode != "perform":
        return
    assert os.path.realpath(os.getcwd()) == os.path.realpath({str(PKG_DIR.parent)!r}), os.getcwd()
    assert importlib.util.find_spec("planted_d121") is None, "the runner's folder is on the child's path"
    assert sys.flags.no_user_site == 1, "the child loads the user's site folder"
    if sys.version_info >= (3, 11):
        assert sys.flags.safe_path, "the child puts its working folder on its path"
    reply = bridge.report("refunded", json.dumps({{"receipt": "re_d121"}}))
    assert reply["tag"] == "accepted", reply
""",
            )
            previous_cwd = os.getcwd()
            os.chdir(runner_dir)
            try:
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
                            "component": build_component_binary(),
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "D121-1", "amount": 5}, agent="support")
                    runner.send("approve", {"order": "D121-1"}, agent="manager")
                    runner.idle()
                    events = runner.explain()["events"]
                    self.assertEqual(len(events), 4, events)
                    self.assertEqual(events[3]["payload"].get("receipt"), "re_d121", events[3])
            finally:
                os.chdir(previous_cwd)

    def test_D121_read_write_grants_may_not_overlap_where_the_box_child_loads_code(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-box-d121-rw-") as tmp:
            root = pathlib.Path(tmp)
            engine_dir = root / "engine"
            engine_sub = engine_dir / "pkg"
            data_dir = root / "data"
            engine_sub.mkdir(parents=True)
            data_dir.mkdir()
            eng = write_test_engine_module(engine_dir, "_d121_rw_eng", "def run_component(*_a): pass\n")
            box = caveat.create_wasmtime_box(eng)
            comp = build_component_binary(tag="noop")

            code_dirs = child_code_dirs([str(engine_dir)])
            self.assertIn(("the folder Python loads the engine from", os.path.realpath(engine_dir)), code_dirs)
            self.assertIn(("the folder Python loads Caveat from", os.path.realpath(PKG_DIR.parent)), code_dirs)
            paths = [path for _label, path in code_dirs]
            self.assertEqual(len(paths), len(set(paths)))
            self.assertTrue(all(os.path.dirname(path) != path for path in paths))

            def open_with(target: pathlib.Path, mode: str) -> caveat.Runner:
                return caveat.open_runner(
                    REFUND_PROGRAM,
                    root / "store",
                    agent="runner",
                    box=box,
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "component": comp,
                            "grant": {"dirs": [{"path": str(target), "guest": "/mnt", "mode": mode}]},
                        }
                    ],
                )

            # The engine's folder and a folder inside it: each try's child
            # imports from there, so a task may not write there.
            for target in (engine_dir, engine_sub):
                with self.assertRaises(caveat.RunnerError, msg=str(target)) as refused:
                    open_with(target, "rw")
                self.assertEqual(refused.exception.kind, "config")
                message = str(refused.exception)
                self.assertIn("is read-write and overlaps the folder Python loads the engine from", message)
                self.assertIn("where each try's box process loads its code", message)

            # Reading there is allowed, and so is writing a folder of its own.
            with open_with(engine_dir, "ro"):
                pass
            with open_with(data_dir, "rw"):
                pass

            # The same rule holds for the Python installation's folders.
            install = [path for label, path in code_dirs if label == "the Python installation"]
            if install:
                with self.assertRaises(caveat.RunnerError):
                    validate_protected_dirs(
                        normalize_grant({"dirs": [{"path": install[0], "guest": "/py", "mode": "rw"}]}).dirs,
                        read_write_protected=code_dirs,
                    )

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

                # A folder of its own, outside the read-write grant (D121).
                engine_dir = root / "engine"
                engine_dir.mkdir()
                eng = write_test_engine_module(
                    engine_dir,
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


# ------------------------------------------------------------------ Caveat's WASI host on a stand-in engine


class _FakeVariant:
    def __init__(self, tag: str, payload: Any = None) -> None:
        self.tag = tag
        self.payload = payload


class _FakeRecord:
    pass


class _FakeHandle:
    """A resource handle as wasmtime-py's ResourceHost: ``to_host`` gives its rep and type."""

    def __init__(self, rep: int, type_id: int) -> None:
        self.rep = rep
        self.type = type_id

    def to_host(self, _store: Any) -> _FakeHandle:
        return self


class _FakeResourceType:
    @staticmethod
    def host(type_id: int) -> int:
        return type_id


class _FakeResourceHost:
    @staticmethod
    def own(rep: int, type_id: int) -> _FakeHandle:
        return _FakeHandle(rep, type_id)


class _FakeComponentNamespace:
    Variant = _FakeVariant
    Record = _FakeRecord
    ResourceType = _FakeResourceType
    ResourceHost = _FakeResourceHost


class _FakeLinkerInstance:
    def __init__(self, name: str, defined: Dict[str, Any]) -> None:
        self._name = name
        self._defined = defined

    def __enter__(self) -> _FakeLinkerInstance:
        return self

    def __exit__(self, *_exc: Any) -> None:
        return None

    def add_func(self, name: str, fn: Any) -> None:
        self._defined[f"{self._name}#{name}"] = fn

    def add_resource(self, name: str, _type_id: Any, dtor: Any) -> None:
        self._defined[f"{self._name}#{name}"] = dtor


class _FakeLinkerRoot:
    def __init__(self) -> None:
        self.defined: Dict[str, Any] = {}

    def __enter__(self) -> _FakeLinkerRoot:
        return self

    def __exit__(self, *_exc: Any) -> None:
        return None

    def add_instance(self, name: str) -> _FakeLinkerInstance:
        return _FakeLinkerInstance(name, self.defined)

    def call(self, interface: str, func: str, *args: Any) -> Any:
        return self.defined[f"{interface}#{func}"](None, *args)

    def drop(self, interface: str, resource: str, handle: _FakeHandle) -> None:
        self.defined[f"{interface}#{resource}"](None, handle.rep)


class _FakeWasiBridge:
    """The child bridge calls the WASI host makes, with the parent's 64 open files per try."""

    def __init__(self, http_reply: Optional[Dict[str, Any]] = None) -> None:
        self.open_fds: List[int] = []
        self.closed: List[int] = []
        self.next_fd = 1
        self.http_reply = http_reply or {"ok": False, "error_tag": "HTTP-request-denied"}
        self.http_calls = 0

    def wasi_fs_preopens(self) -> List[Tuple[int, str, str]]:
        return [(0, "/data", "ro")]

    def wasi_fs_open(self, _dir_index: int, rel_path: str, **_flags: Any) -> Dict[str, Any]:
        if rel_path == "folder":
            return {"ok": True, "is_dir": True, "fd": None}
        if len(self.open_fds) >= 64:
            return {"ok": False, "error_code": "too-many-links"}
        fd = self.next_fd
        self.next_fd += 1
        self.open_fds.append(fd)
        return {"ok": True, "is_dir": False, "fd": fd}

    def wasi_fs_close(self, fd: int) -> Dict[str, Any]:
        self.closed.append(fd)
        self.open_fds.remove(fd)
        return {"ok": True}

    def wasi_fs_read(self, _fd: int, _offset: int, _length: int) -> Dict[str, Any]:
        return {"ok": False, "error_code": "io"}

    def wasi_http_request(
        self, _method: str, url: str, headers: Any, _body: bytes, path: Optional[str] = None
    ) -> Dict[str, Any]:
        self.http_calls += 1
        self.last_request = {"url": url, "path": path, "headers": list(headers)}
        return dict(self.http_reply)


_FS_TYPES = "wasi:filesystem/types@0.2.2"
_FS_PREOPENS = "wasi:filesystem/preopens@0.2.2"
_IO_STREAMS = "wasi:io/streams@0.2.2"
_IO_ERROR = "wasi:io/error@0.2.2"
_HTTP_TYPES = "wasi:http/types@0.2.2"
_HTTP_HANDLER = "wasi:http/outgoing-handler@0.2.2"


class TestPythonWasiHost(unittest.TestCase):
    """Caveat's WASI 0.2 host for the Python box, called as Wasmtime would call it."""

    def host(self, bridge: _FakeWasiBridge, grant: Optional[Dict[str, Any]] = None) -> _FakeLinkerRoot:
        wasi_host = WasiHost(_FakeComponentNamespace, bridge, grant or {})
        root = _FakeLinkerRoot()
        wasi_host.define(
            root, [HOST_INTERFACE, _IO_ERROR, _IO_STREAMS, _FS_TYPES, _FS_PREOPENS, _HTTP_TYPES, _HTTP_HANDLER]
        )
        return root

    def test_the_host_defines_only_wasi_0_2_interfaces_it_provides(self) -> None:
        wasi_host = WasiHost(_FakeComponentNamespace, _FakeWasiBridge(), {})
        root = _FakeLinkerRoot()
        wasi_host.define(root, [HOST_INTERFACE, "wasi:cli/environment@0.2.0", "wasi:clocks/wall-clock@0.2.9"])
        self.assertEqual(root.call("wasi:cli/environment@0.2.0", "get-environment"), [])
        self.assertNotIn(f"{HOST_INTERFACE}#report", root.defined)
        for name in ("wasi:keyvalue/store@0.2.0", "wasi:io/streams@0.3.0", "wasi:cli/run@0.2.0"):
            with self.assertRaises(RuntimeError, msg=name) as refused:
                wasi_host.define(_FakeLinkerRoot(), [name])
            self.assertIn(f"disallowed component import {name}", str(refused.exception))

    def test_D126_the_python_wasi_host_closes_a_file_when_the_guest_drops_it(self) -> None:
        bridge = _FakeWasiBridge()
        root = self.host(bridge)
        [(folder, guest)] = root.call(_FS_PREOPENS, "get-directories")
        self.assertEqual(guest, "/data")

        opened = root.call(_FS_TYPES, "[method]descriptor.open-at", folder, set(), "hello.txt", set(), {"read"})
        self.assertIsInstance(opened, _FakeHandle)
        self.assertEqual(bridge.open_fds, [1])
        root.drop(_FS_TYPES, "descriptor", opened)
        self.assertEqual(bridge.closed, [1])
        self.assertEqual(bridge.open_fds, [])
        # A second drop of the same handle, or dropping the folder, closes nothing more.
        root.drop(_FS_TYPES, "descriptor", opened)
        root.drop(_FS_TYPES, "descriptor", folder)
        self.assertEqual(bridge.closed, [1])

        # A guest that opens and drops a file 70 times stays under the 64-file limit.
        [(folder, _guest)] = root.call(_FS_PREOPENS, "get-directories")
        for _ in range(70):
            handle = root.call(_FS_TYPES, "[method]descriptor.open-at", folder, set(), "hello.txt", set(), {"read"})
            self.assertIsInstance(handle, _FakeHandle)
            root.drop(_FS_TYPES, "descriptor", handle)
        self.assertEqual(len(bridge.closed), 71)
        self.assertEqual(bridge.open_fds, [])

        # Without the drops, the 65th open is refused, as before.
        held = [
            root.call(_FS_TYPES, "[method]descriptor.open-at", folder, set(), "hello.txt", set(), {"read"})
            for _ in range(65)
        ]
        self.assertTrue(all(isinstance(handle, _FakeHandle) for handle in held[:64]))
        self.assertEqual(held[64], "too-many-links")

    def test_D128_a_failed_stream_read_or_write_is_last_operation_failed_not_a_trap(self) -> None:
        bridge = _FakeWasiBridge()
        root = self.host(bridge)
        [(folder, _guest)] = root.call(_FS_PREOPENS, "get-directories")

        # Reading a folder as a file, as Rust's fs::read_to_string does.
        opened = root.call(_FS_TYPES, "[method]descriptor.open-at", folder, set(), "folder", set(), {"read"})
        stream = root.call(_FS_TYPES, "[method]descriptor.read-via-stream", opened, 0)
        failed = root.call(_IO_STREAMS, "[method]input-stream.blocking-read", stream, 1024)
        self.assertIsInstance(failed, _FakeHandle)
        self.assertEqual(root.call(_FS_TYPES, "filesystem-error-code", failed), "bad-descriptor")
        self.assertEqual(root.call(_IO_ERROR, "[method]error.to-debug-string", failed), "bad-descriptor")

        # A read the parent refuses.
        opened = root.call(_FS_TYPES, "[method]descriptor.open-at", folder, set(), "hello.txt", set(), {"read"})
        stream = root.call(_FS_TYPES, "[method]descriptor.read-via-stream", opened, 0)
        failed = root.call(_IO_STREAMS, "[method]input-stream.read", stream, 16)
        self.assertEqual(root.call(_FS_TYPES, "filesystem-error-code", failed), "io")

        # A write to a read-only folder's file: result<_, stream-error> is tagged.
        out = root.call(_FS_TYPES, "[method]descriptor.write-via-stream", opened, 0)
        written = root.call(_IO_STREAMS, "[method]output-stream.blocking-write-and-flush", out, b"x")
        self.assertEqual(written.tag, "err")
        self.assertEqual(root.call(_FS_TYPES, "filesystem-error-code", written.payload), "read-only")

    def send(self, root: _FakeLinkerRoot, authority: str = "127.0.0.1:9") -> Any:
        headers = root.call(_HTTP_TYPES, "[constructor]fields")
        request = root.call(_HTTP_TYPES, "[constructor]outgoing-request", headers)
        root.call(_HTTP_TYPES, "[method]outgoing-request.set-scheme", request, _FakeVariant("HTTP"))
        root.call(_HTTP_TYPES, "[method]outgoing-request.set-authority", request, authority)
        future = root.call(_HTTP_HANDLER, "handle", request, None)
        outcome = root.call(_HTTP_TYPES, "[method]future-incoming-response.get", future)
        self.assertEqual(outcome.tag, "some")
        return outcome.payload

    def test_D127_web_call_refusals_carry_the_payload_their_case_declares(self) -> None:
        grant = {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096}
        dns = self.send(self.host(_FakeWasiBridge({"ok": False, "error_tag": "DNS-error"}), grant))
        self.assertEqual(dns.tag, "DNS-error")
        self.assertIsInstance(dns.payload, _FakeRecord)
        self.assertIsNone(dns.payload.rcode)
        self.assertIsNone(getattr(dns.payload, "info-code"))

        blocked = self.send(self.host(_FakeWasiBridge({"ok": False, "error_tag": "destination-IP-prohibited"}), grant))
        self.assertEqual((blocked.tag, blocked.payload), ("destination-IP-prohibited", None))

        # With no grant.http the request never reaches the parent.
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [], "body": b""})
        denied = self.send(self.host(bridge, {}))
        self.assertEqual((denied.tag, denied.payload, bridge.http_calls), ("HTTP-request-denied", None, 0))

    def test_a_try_holds_at_most_32_unread_web_responses_as_the_node_box_does(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [["x-reply", "ok"]], "body": b"hello"})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        responses = [self.send(root) for _ in range(32)]
        self.assertTrue(all(isinstance(response, _FakeHandle) for response in responses))
        refused = self.send(root)
        self.assertEqual(refused.tag, "HTTP-request-denied")
        self.assertEqual(bridge.http_calls, 32)

        # Reading one body to its end frees a place.
        first = responses[0]
        self.assertEqual(root.call(_HTTP_TYPES, "[method]incoming-response.status", first), 200)
        headers = root.call(_HTTP_TYPES, "[method]incoming-response.headers", first)
        self.assertEqual(root.call(_HTTP_TYPES, "[method]fields.get", headers, "X-Reply"), [b"ok"])
        body = root.call(_HTTP_TYPES, "[method]incoming-response.consume", first)
        stream = root.call(_HTTP_TYPES, "[method]incoming-body.stream", body)
        self.assertEqual(root.call(_IO_STREAMS, "[method]input-stream.blocking-read", stream, 3), b"hel")
        self.assertEqual(root.call(_IO_STREAMS, "[method]input-stream.blocking-read", stream, 64), b"lo")
        self.assertIsNone(root.call(_IO_STREAMS, "[method]input-stream.blocking-read", stream, 64))
        self.assertIsInstance(self.send(root), _FakeHandle)
        self.assertEqual(bridge.http_calls, 33)


    # ------------------------------------------------------------ the fresh review (D131 to D138)

    def test_D131_startup_refuses_wasi_interfaces_the_box_does_not_provide(self) -> None:
        # Every WASI 0.2.4 interface; the box provides all but three.
        known = set(PROVIDED_WASI_INTERFACES) | {"wasi:cli/run", "wasi:clocks/timezone", "wasi:http/incoming-handler"}
        self.assertEqual(len(known), 32)
        for name in sorted(known):
            self.assertEqual(
                caveat.is_allowed_component_import(f"{name}@0.2.4"), name in PROVIDED_WASI_INTERFACES, msg=name
            )
        self.assertFalse(caveat.is_allowed_component_import("wasi:io/made-up@0.2.0"))
        for name in ("wasi:clocks/timezone@0.2.4", "wasi:cli/run@0.2.0", "wasi:http/incoming-handler@0.2.0"):
            with self.subTest(name=name), self.assertRaisesRegex(caveat.RunnerError, "disallowed interface"):
                caveat.validate_task_component(build_component_binary(imports=(HOST_INTERFACE, name)))
        # What startup allows is what the host defines.
        defined = WasiHost(_FakeComponentNamespace, _FakeWasiBridge(), {})._definers
        self.assertEqual(set(defined), set(PROVIDED_WASI_INTERFACES))

    def request(self, root: _FakeLinkerRoot, headers: Any = None) -> Any:
        if headers is None:
            headers = root.call(_HTTP_TYPES, "[constructor]fields")
        request = root.call(_HTTP_TYPES, "[constructor]outgoing-request", headers)
        root.call(_HTTP_TYPES, "[method]outgoing-request.set-scheme", request, _FakeVariant("HTTP"))
        root.call(_HTTP_TYPES, "[method]outgoing-request.set-authority", request, "127.0.0.1:9")
        return request

    def test_D132_request_parts_follow_wasi_rules_and_the_path_goes_out_as_set(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [], "body": b""})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        request = self.request(root)
        setter = "[method]outgoing-request.set-path-with-query"
        for refused in ("/a b", "/a<b", "/a`b", "/q?x=\"y\"", "/tab\there"):
            self.assertEqual(root.call(_HTTP_TYPES, setter, request, refused).tag, "err", msg=refused)
        for accepted in ("/a/../b/./c", "/a\\b", '/{"k"}', "/q^?x='y'`", "/caf\u00e9?q=\u00fc#frag", "rel"):
            self.assertEqual(root.call(_HTTP_TYPES, setter, request, accepted).tag, "ok", msg=accepted)
        set_authority = "[method]outgoing-request.set-authority"
        for authority, tag in (
            ("127.0.0.1:9/x", "err"),
            ("bad host", "err"),
            ("", "err"),
            ("a:1:2", "err"),
            ("[::1", "err"),
            ("::1]", "err"),
            ("user@", "err"),
            ("a%20b", "err"),
            ("[::1]:80", "ok"),
            ("u:p%20w@host:80", "ok"),
            ("user@127.0.0.1:9", "ok"),
        ):
            self.assertEqual(root.call(_HTTP_TYPES, set_authority, request, authority).tag, tag, msg=authority)
        set_method = "[method]outgoing-request.set-method"
        self.assertEqual(root.call(_HTTP_TYPES, set_method, request, _FakeVariant("other", "GE T")).tag, "err")
        self.assertEqual(root.call(_HTTP_TYPES, set_method, request, _FakeVariant("other", "PURGE")).tag, "ok")
        set_scheme = "[method]outgoing-request.set-scheme"
        for scheme, tag in (("ht:tp", "err"), ("a b", "err"), ("x" * 65, "err"), ("1http", "ok"), ("", "ok"), ("~", "ok")):
            self.assertEqual(root.call(_HTTP_TYPES, set_scheme, request, _FakeVariant("other", scheme)).tag, tag)

        # Only http and https are sent: any other scheme is HTTP-protocol-error.
        request = self.request(root)
        root.call(_HTTP_TYPES, set_scheme, request, _FakeVariant("other", "http"))
        calls = bridge.http_calls
        future = root.call(_HTTP_HANDLER, "handle", request, None)
        outcome = root.call(_HTTP_TYPES, "[method]future-incoming-response.get", future)
        refusal = (outcome.payload.tag, outcome.payload.payload, bridge.http_calls)
        self.assertEqual(refusal, ("HTTP-protocol-error", None, calls))

        # The origin goes as a URL, the target beside it as set, minus its
        # fragment, with bytes outside printable ASCII percent-encoded.
        for path, target in (
            ("/caf\u00e9/../x?q='1'#frag", "/caf%C3%A9/../x?q='1'"),
            ("/a\\b", "/a\\b"),
            ("rel", "/rel"),
            (None, "/"),
        ):
            request = self.request(root)
            root.call(_HTTP_TYPES, setter, request, path)
            root.call(_HTTP_HANDLER, "handle", request, None)
            self.assertEqual(bridge.last_request["url"], "http://127.0.0.1:9/")
            self.assertEqual(bridge.last_request["path"], target)

    def test_D132_the_parent_sends_the_target_it_is_given_and_refuses_one_that_is_not_printable(self) -> None:
        seen: List[str] = []

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            seen.append(req.path)
            req.send_response(200)
            req.send_header("content-length", "0")
            req.end_headers()

        port, origin, close = start_http_server(handle)
        try:
            grant = normalize_grant({"http": [origin], "allow_loopback_http": True})
            for target in ("/a/../b?x='y'", "/a\\b", "/caf%C3%A9"):
                reply = execute_granted_http({"url": f"{origin}/", "path": target}, grant, timeout=5)
                self.assertTrue(reply["ok"], reply)
            self.assertEqual(seen, ["/a/../b?x='y'", "/a\\b", "/caf%C3%A9"])
            for target in ("/a b", "/caf\u00e9", "no-slash"):
                refused = execute_granted_http({"url": f"{origin}/", "path": target}, grant, timeout=5)
                self.assertEqual(refused, {"ok": False, "error_tag": "HTTP-request-URI-invalid"}, msg=target)
            self.assertEqual(len(seen), 3)
        finally:
            close()
        self.assertNotEqual(port, 0)

    def test_D133_header_bytes_reach_the_server_and_the_guest_unchanged(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [["X-Bytes", "\u00e9z"]], "body": b""})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        headers = root.call(_HTTP_TYPES, "[constructor]fields")
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]fields.append", headers, "x-probe", b"caf\xc3\xa9"))
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]fields.append", headers, "x-latin", b"a\xe9"))
        for value in (b"a\x01b", b"a\x7f", b"a\r\nx-evil: 1"):
            refused = root.call(_HTTP_TYPES, "[method]fields.append", headers, "x-probe", value)
            self.assertEqual(refused.tag, "invalid-syntax", msg=value)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]fields.append", headers, "x-tab", b"a\tb"))
        request = self.request(root, headers)
        future = root.call(_HTTP_HANDLER, "handle", request, None)
        # Values cross to the parent one character per byte, which it sends as bytes.
        self.assertEqual(
            bridge.last_request["headers"],
            [("x-probe", "caf\u00c3\u00a9"), ("x-latin", "a\u00e9"), ("x-tab", "a\tb")],
        )
        response = root.call(_HTTP_TYPES, "[method]future-incoming-response.get", future).payload
        received = root.call(_HTTP_TYPES, "[method]incoming-response.headers", response)
        self.assertEqual(root.call(_HTTP_TYPES, "[method]fields.entries", received), [("x-bytes", b"\xe9z")])

    def test_D133_the_parent_sends_header_bytes_as_given(self) -> None:
        seen: List[bytes] = []

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            seen.append(str(req.headers.get("x-probe")).encode("latin-1"))
            req.send_response(200)
            req.send_header("x-bytes", "\u00e9z")
            req.send_header("content-length", "0")
            req.end_headers()

        _port, origin, close = start_http_server(handle)
        try:
            grant = normalize_grant({"http": [origin], "allow_loopback_http": True})
            reply = execute_granted_http(
                {"url": f"{origin}/", "path": "/h", "headers": [["x-probe", "caf\u00c3\u00a9"]]}, grant, timeout=5
            )
        finally:
            close()
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(seen, [b"caf\xc3\xa9"])
        self.assertIn(("x-bytes", "\u00e9z"), [(k.lower(), v) for k, v in reply["headers"]])

    def test_D134_a_second_take_of_a_body_or_stream_answers_err_not_a_trap(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [], "body": b"hi"})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        response = self.send(root)
        body = root.call(_HTTP_TYPES, "[method]incoming-response.consume", response)
        self.assertIsInstance(body, _FakeHandle)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]incoming-response.consume", response))
        stream = root.call(_HTTP_TYPES, "[method]incoming-body.stream", body)
        self.assertIsInstance(stream, _FakeHandle)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]incoming-body.stream", body))

        request = self.request(root)
        outgoing = root.call(_HTTP_TYPES, "[method]outgoing-request.body", request)
        self.assertIsInstance(root.call(_HTTP_TYPES, "[method]outgoing-body.write", outgoing), _FakeHandle)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]outgoing-body.write", outgoing))

    def test_D135_a_dropped_response_no_longer_counts_toward_the_32_a_try_may_hold(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [], "body": b"hello"})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        # Read for its status, then dropped: 40 calls in a row all succeed.
        for _ in range(40):
            response = self.send(root)
            self.assertIsInstance(response, _FakeHandle)
            root.drop(_HTTP_TYPES, "incoming-response", response)
        # A body taken and dropped unread, and a future dropped before its get, free theirs too.
        response = self.send(root)
        body = root.call(_HTTP_TYPES, "[method]incoming-response.consume", response)
        root.drop(_HTTP_TYPES, "incoming-response", response)
        held = [self.send(root) for _ in range(31)]
        self.assertEqual(self.send(root).tag, "HTTP-request-denied")
        root.drop(_HTTP_TYPES, "incoming-body", body)
        future = root.call(_HTTP_HANDLER, "handle", self.request(root), None)
        self.assertEqual(self.send(root).tag, "HTTP-request-denied")
        root.drop(_HTTP_TYPES, "future-incoming-response", future)
        self.assertIsInstance(self.send(root), _FakeHandle)
        self.assertEqual(len(held), 31)

    def test_D136_request_objects_follow_wasi_take_once_and_immutable_rules(self) -> None:
        bridge = _FakeWasiBridge({"ok": True, "status": 200, "headers": [["x-reply", "ok"]], "body": b""})
        root = self.host(bridge, {"http": ["http://127.0.0.1:9"], "max_http_bytes": 4096})
        request = self.request(root)
        self.assertIsInstance(root.call(_HTTP_TYPES, "[method]outgoing-request.body", request), _FakeHandle)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]outgoing-request.body", request))

        own_headers = root.call(_HTTP_TYPES, "[method]outgoing-request.headers", request)
        for call, args in (("append", ("x-late", b"1")), ("set", ("x-late", [b"1"])), ("delete", ("x-late",))):
            refused = root.call(_HTTP_TYPES, f"[method]fields.{call}", own_headers, *args)
            self.assertEqual(refused.tag, "immutable", msg=call)
        response = self.send(root)
        received = root.call(_HTTP_TYPES, "[method]incoming-response.headers", response)
        self.assertEqual(root.call(_HTTP_TYPES, "[method]fields.append", received, "x-late", b"1").tag, "immutable")
        copy = root.call(_HTTP_TYPES, "[method]fields.clone", received)
        self.assertIsNone(root.call(_HTTP_TYPES, "[method]fields.append", copy, "x-late", b"1"))

        from_list = "[static]fields.from-list"
        self.assertEqual(root.call(_HTTP_TYPES, from_list, [("bad name", b"1")]).tag, "invalid-syntax")
        self.assertEqual(root.call(_HTTP_TYPES, from_list, [("x-a", b"a\n")]).tag, "invalid-syntax")
        for forbidden in ("host", "Connection", "transfer-encoding", "upgrade", "proxy-authorization"):
            self.assertEqual(root.call(_HTTP_TYPES, from_list, [(forbidden, b"1")]).tag, "forbidden", msg=forbidden)
        made = root.call(_HTTP_TYPES, from_list, [("X-Probe", b"up")])
        self.assertEqual(root.call(_HTTP_TYPES, "[method]fields.entries", made), [("x-probe", b"up")])

    def test_D137_a_folder_opened_to_read_is_a_folder_descriptor_without_opening_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp, "sub")
            folder.mkdir()
            real = os.path.realpath(tmp)
            dirs = (ResolvedDirGrant(path=tmp, real_path=real, guest="/data", mode="ro"),)
            grant = normalize_grant({})
            real_open = os.open

            def windows_open(path: Any, flags: int, *args: Any) -> int:
                # Windows cannot os.open a folder.
                if os.path.isdir(path):
                    raise PermissionError(13, "Permission denied", str(path))
                return real_open(path, flags, *args)

            open_fds: Dict[int, Tuple[int, str, str, str]] = {}
            with unittest.mock.patch("caveat_lang._box.os.open", windows_open):
                reply = _handle_parent_rpc(
                    {"op": "fs_open", "dir_index": 0, "rel_path": "sub"},
                    hooks={},
                    grant=grant,
                    resolved_dirs=dirs,
                    open_fds=open_fds,
                    next_fd_box=[1],
                    try_cancel=threading.Event(),
                    lookup_fn=None,
                    http_timeout=5,
                )
            self.assertEqual(reply, {"ok": True, "is_dir": True, "fd": None})
            self.assertEqual(open_fds, {})

    def test_D138_startup_refuses_a_wasmtime_whose_component_api_cannot_link_the_host(self) -> None:
        class Config:
            epoch_interruption = False
            wasm_component_model = False

        class Engine:
            def __init__(self, _config: Any) -> None:
                return None

        class ComponentType:
            def imports(self, _engine: Any) -> Dict[str, Any]:
                return {HOST_INTERFACE: None, "wasi:io/error@0.2.4": None}

        class Component:
            def __init__(self, _engine: Any, _bytes: bytes) -> None:
                self.type = ComponentType()

        class NewerInstance(_FakeLinkerInstance):
            def add_resource(self, name: str, _type_id: Any, dtor: Any) -> None:
                raise TypeError("add_resource() takes 3 positional arguments but 4 were given")

        def namespace(instance_cls: Any) -> Any:
            class Root(_FakeLinkerRoot):
                def add_instance(self, name: str) -> Any:
                    return instance_cls(name, self.defined)

            class Linker:
                def __init__(self, _engine: Any) -> None:
                    return None

                def root(self) -> Root:
                    return Root()

                def define_unknown_imports_as_traps(self, _component: Any) -> None:
                    return None

            class Module:
                pass

            class Namespace(_FakeComponentNamespace):
                pass

            Namespace.Component = Component  # type: ignore[attr-defined]
            Namespace.Linker = Linker  # type: ignore[attr-defined]
            Module.Config = Config  # type: ignore[attr-defined]
            Module.Engine = Engine  # type: ignore[attr-defined]
            Module.component = Namespace  # type: ignore[attr-defined]
            return Module

        _prevalidate_with_wasmtime(namespace(_FakeLinkerInstance), b"\0asm", 5.0)
        with self.assertRaises(caveat.RunnerError) as refused:
            _prevalidate_with_wasmtime(namespace(NewerInstance), b"\0asm", 5.0)
        self.assertEqual(refused.exception.kind, "config")
        self.assertIn("cannot link Caveat's host", str(refused.exception))

    # ------------------------------------------------------------------ 12. Optional per-try boxed input log

    def test_record_try_inputs_default_off_and_validation(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-try-inputs-off-") as tmp:
            root = pathlib.Path(tmp)
            store_dir = root / "store"
            eng = write_test_engine_module(
                root,
                "_ti_off_eng",
                """
import json

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode == "perform":
        bridge.report("refunded", json.dumps({"receipt": "re_no_log"}))
""",
            )
            comp = build_component_binary(imports=(HOST_INTERFACE,), tag="py-ti-off")
            with caveat.open_runner(
                REFUND_PROGRAM,
                store_dir,
                agent="runner",
                box=caveat.create_wasmtime_box(eng),
                tasks=[
                    {
                        "agent": "payments",
                        "answers": "refund",
                        "start": "refund_started",
                        "stop": "refund_stopped",
                        "component": comp,
                    }
                ],
            ) as runner:
                runner.send("request_refund", {"order": "TI-0", "amount": 10}, agent="support")
                runner.send("approve", {"order": "TI-0"}, agent="manager")
                runner.idle()
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
            self.assertFalse((store_dir / "try-inputs.jsonl").exists())

            with self.assertRaises(caveat.RunnerError) as bad_opt:
                caveat.open_runner(
                    REFUND_PROGRAM,
                    caveat.MemoryStore(),
                    agent="runner",
                    record_try_inputs="yes",  # type: ignore[arg-type]
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "component": comp,
                        }
                    ],
                )
            self.assertEqual(bad_opt.exception.kind, "config")

            class _BareStore(caveat.MemoryStore):
                append_try_input = None  # type: ignore[assignment]

            with self.assertRaises(caveat.RunnerError) as bad_store:
                caveat.open_runner(
                    REFUND_PROGRAM,
                    _BareStore(),
                    agent="runner",
                    record_try_inputs=True,
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "component": comp,
                        }
                    ],
                )
            self.assertEqual(bad_store.exception.kind, "store")

    def test_record_try_inputs_captures_fs_http_clock_random_and_redacts_secrets(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            length = int(req.headers.get("Content-Length", "0"))
            body_in = req.rfile.read(length).decode("utf-8") if length else ""
            payload = json.dumps({"receipt": "re_py_logged", "echo": body_in}).encode("utf-8")
            req.send_response(200)
            req.send_header("Content-Type", "application/json")
            req.send_header("Set-Cookie", "sid=super-secret-cookie; HttpOnly")
            req.send_header("X-Trace", "trace-py-42")
            req.send_header("Content-Length", str(len(payload)))
            req.end_headers()
            req.wfile.write(payload)

        _port, origin, close_srv = start_http_server(handle)
        try:
            with tempfile.TemporaryDirectory(prefix="caveat-py-try-inputs-") as tmp:
                root = pathlib.Path(tmp)
                store_dir = root / "store"
                docs_dir = root / "secret-host-docs-dir"
                out_dir = root / "secret-host-out-dir"
                docs_dir.mkdir()
                out_dir.mkdir()
                doc_text = "Runtime dependencies: present (uses libfoo 2.1).\n"
                bin_bytes = b"\x00\x01\x02\xff"
                (docs_dir / "doc.txt").write_bytes(doc_text.encode("utf-8"))
                (docs_dir / "blob.bin").write_bytes(bin_bytes)

                eng_dir = root / "eng"
                eng_dir.mkdir()
                eng = write_test_engine_module(
                    eng_dir,
                    "_ti_full_eng",
                    f"""
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode == "lookup":
        bridge.report("refunded", json.dumps({{"receipt": f"re_py_lookup_{{req['revision']}}"}}))
        return
    assert bridge.waiting() is True
    bridge.wasi_fs_stat(0, "doc.txt")
    bridge.wasi_fs_readdir(0, "")
    opened = bridge.wasi_fs_open(0, "doc.txt")
    bridge.wasi_fs_read(opened["fd"], 0, 4096)
    bridge.wasi_fs_close(opened["fd"])
    b_open = bridge.wasi_fs_open(0, "blob.bin")
    bridge.wasi_fs_read(b_open["fd"], 0, 64)
    bridge.wasi_fs_close(b_open["fd"])
    w_open = bridge.wasi_fs_open(1, "note.txt", create=True, truncate=True, write=True)
    bridge.wasi_fs_write(w_open["fd"], 0, b"wrote-note")
    bridge.wasi_fs_close(w_open["fd"])

    sec, _ns = bridge.wasi_wall_clock_now()
    assert sec > 0
    assert bridge.wasi_monotonic_clock_now() > 0
    assert len(bridge.wasi_random_bytes(16)) == 16
    bridge.wasi_insecure_seed()

    res = bridge.wasi_http_request(
        "POST",
        "{origin}/",
        headers=[
            ("Authorization", "Bearer top-secret-token"),
            ("Cookie", "session=abc123"),
            ("X-Api-Key", "sk-live-secret"),
            ("X-Goog-Api-Key", "AIza-goog-header-secret"),
            ("X-Auth-Token", "tok-secret"),
            ("X-Amz-Security-Token", "amz-sec-tok"),
            ("X-Client-Secret", "cli-sec-val"),
            ("X-Session-Id", "sess-secret-99"),
            ("Idempotency-Key", "idem-visible-1"),
            ("X-Public", "visible-value"),
        ],
        body=b'{{"amount":50}}',
        path="/charge?order=TI-1&api_key=sk-url-secret&key=AIza-url-key&accessToken=tok-url-secret&sig=hmac-url-sig",
    )
    assert res["ok"] and res["status"] == 200
    # Refused report in perform, then settle in lookup.
    bridge.report("approve", json.dumps({{"order": "FORGED"}}))
""",
                )
                comp = build_component_binary(
                    imports=(
                        HOST_INTERFACE,
                        "wasi:filesystem/preopens@0.2.2",
                        "wasi:http/outgoing-handler@0.2.2",
                    ),
                    tag="py-ti-full",
                )
                expected_sha = hashlib.sha256(comp).hexdigest()
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    store_dir,
                    agent="runner",
                    generate_key=lambda _ctx: "rk_py_ti_full",
                    record_try_inputs=True,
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
                                "http": [origin],
                                "allow_loopback_http": True,
                                "clock": True,
                                "random": True,
                                "dirs": [
                                    {"path": str(docs_dir), "guest": "/docs", "mode": "ro"},
                                    {"path": str(out_dir), "guest": "/out", "mode": "rw"},
                                ],
                            },
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "TI-1", "amount": 50}, agent="support")
                    runner.send("approve", {"order": "TI-1"}, agent="manager")
                    runner.idle()
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

                raw = (store_dir / "try-inputs.jsonl").read_text(encoding="utf-8")
                for forbidden in (
                    "secret-host-docs-dir",
                    "secret-host-out-dir",
                    "top-secret-token",
                    "session=abc123",
                    "sk-live-secret",
                    "AIza-goog-header-secret",
                    "tok-secret",
                    "amz-sec-tok",
                    "cli-sec-val",
                    "sess-secret-99",
                    "super-secret-cookie",
                    "sk-url-secret",
                    "AIza-url-key",
                    "tok-url-secret",
                    "hmac-url-sig",
                ):
                    self.assertNotIn(forbidden, raw)

                records = [json.loads(line) for line in raw.strip().splitlines()]
                self.assertEqual(len(records), 2)
                perf, look = records
                self.assertEqual(perf["schema"], caveat.TRY_INPUTS_SCHEMA)
                self.assertEqual(perf["id"], "refund@1")
                self.assertEqual(perf["series"], "refund")
                self.assertEqual(perf["revision"], 1)
                self.assertEqual(perf["key"], "rk_py_ti_full")
                self.assertEqual(perf["agent"], "payments")
                self.assertEqual(perf["step"], "perform")
                self.assertEqual(perf["attempt"], 1)
                self.assertEqual(perf["component_sha256"], expected_sha)
                self.assertEqual(perf["outcome"], "returned")
                self.assertFalse(perf["truncated"])
                self.assertEqual(
                    perf["grant"],
                    {
                        "http": [origin],
                        "dirs": [{"guest": "/docs", "mode": "ro"}, {"guest": "/out", "mode": "rw"}],
                        "clock": True,
                        "random": True,
                        "memory_mb": 64,
                    },
                )

                by_op = lambda op: [e for e in perf["inputs"] if e["op"] == op]
                self.assertEqual([e["result"] for e in by_op("waiting")], [True])
                reads = by_op("fs_read")
                self.assertEqual(reads[0]["dir"], "/docs")
                self.assertEqual(reads[0]["path"], "doc.txt")
                self.assertEqual(reads[0]["utf8"], doc_text)
                self.assertEqual(reads[0]["sha256"], hashlib.sha256(doc_text.encode("utf-8")).hexdigest())
                self.assertEqual(reads[1]["path"], "blob.bin")
                self.assertNotIn("utf8", reads[1])
                self.assertEqual(reads[1]["bytes"], len(bin_bytes))

                writes = by_op("fs_write")
                self.assertEqual(writes[0]["dir"], "/out")
                self.assertEqual(writes[0]["path"], "note.txt")
                self.assertEqual(writes[0]["written"], 10)
                self.assertEqual(writes[0]["sha256"], hashlib.sha256(b"wrote-note").hexdigest())

                self.assertEqual(len(by_op("clock_wall")), 1)
                self.assertEqual(len(by_op("clock_monotonic")), 1)
                self.assertEqual(by_op("random_bytes")[0]["bytes"], 16)
                self.assertEqual(len(by_op("insecure_seed")), 1)

                http_call = by_op("http")[0]
                self.assertEqual(http_call["method"], "POST")
                self.assertEqual(
                    http_call["url"],
                    f"{origin}/charge?order=TI-1&api_key=[REDACTED]&key=[REDACTED]&accessToken=[REDACTED]&sig=[REDACTED]",
                )
                self.assertTrue(http_call["ok"])
                self.assertEqual(http_call["status"], 200)
                self.assertEqual(http_call["request_body"]["utf8"], '{"amount":50}')
                self.assertEqual(json.loads(http_call["response_body"]["utf8"])["receipt"], "re_py_logged")
                req_hdr = {k.lower(): v for k, v in http_call["request_headers"]}
                self.assertEqual(req_hdr["authorization"], "[REDACTED]")
                self.assertEqual(req_hdr["cookie"], "[REDACTED]")
                self.assertEqual(req_hdr["x-api-key"], "[REDACTED]")
                self.assertEqual(req_hdr["x-goog-api-key"], "[REDACTED]")
                self.assertEqual(req_hdr["x-auth-token"], "[REDACTED]")
                self.assertEqual(req_hdr["x-amz-security-token"], "[REDACTED]")
                self.assertEqual(req_hdr["x-client-secret"], "[REDACTED]")
                self.assertEqual(req_hdr["x-session-id"], "[REDACTED]")
                self.assertEqual(req_hdr["idempotency-key"], "idem-visible-1")
                self.assertEqual(req_hdr["x-public"], "visible-value")
                resp_hdr = {k.lower(): v for k, v in http_call["response_headers"]}
                self.assertEqual(resp_hdr["set-cookie"], "[REDACTED]")
                self.assertEqual(resp_hdr["x-trace"], "trace-py-42")

                self.assertEqual(by_op("report")[0]["outcome"], "refused")
                self.assertEqual(by_op("report")[0]["rejection"]["code"], "unknown_event")

                self.assertEqual(look["step"], "lookup")
                self.assertNotIn("attempt", look)
                self.assertEqual(len(look["inputs"]), 1)
                self.assertEqual(look["inputs"][0]["outcome"], "accepted")
                self.assertEqual(look["inputs"][0]["payload"], {"receipt": "re_py_lookup_1", "revision": 1})
        finally:
            close_srv()

    def test_record_try_inputs_caps_and_write_error_isolation(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-try-inputs-caps-") as tmp:
            root = pathlib.Path(tmp)
            docs_dir = root / "docs"
            docs_dir.mkdir()
            big_payload = "A" * (70 * 1024)
            (docs_dir / "big.txt").write_text(big_payload, encoding="utf-8")

            eng = write_test_engine_module(
                root,
                "_ti_caps_eng",
                """
import json

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode != "perform":
        return
    opened = bridge.wasi_fs_open(0, "big.txt")
    bridge.wasi_fs_read(opened["fd"], 0, 80000)
    bridge.wasi_fs_close(opened["fd"])
    for _ in range(270):
        bridge.waiting()
    bridge.report("refunded", json.dumps({"receipt": "re_py_capped"}))
""",
            )
            comp = build_component_binary(
                imports=(HOST_INTERFACE, "wasi:filesystem/preopens@0.2.2"),
                tag="py-ti-caps",
            )
            mem = caveat.MemoryStore()
            with caveat.open_runner(
                REFUND_PROGRAM,
                mem,
                agent="runner",
                record_try_inputs=True,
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
                        "grant": {"dirs": [{"path": str(docs_dir), "guest": "/docs", "mode": "ro"}]},
                    }
                ],
            ) as runner:
                runner.send("request_refund", {"order": "CAP-1", "amount": 15}, agent="support")
                runner.send("approve", {"order": "CAP-1"}, agent="manager")
                runner.idle()
                self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

            records = [json.loads(l) for l in mem.read_try_inputs()]
            self.assertEqual(len(records), 1)
            rec = records[0]
            self.assertTrue(rec["truncated"])
            self.assertEqual(len(rec["inputs"]), 256)
            self.assertGreaterEqual(rec["omitted_events"], 15)
            big_read = next(e for e in rec["inputs"] if e["op"] == "fs_read")
            self.assertEqual(big_read["bytes"], len(big_payload))
            self.assertEqual(big_read["sha256"], hashlib.sha256(big_payload.encode("utf-8")).hexdigest())
            self.assertEqual(len(big_read["utf8"]), 65536)
            self.assertTrue(big_read["bytes_truncated"])

            # Failing append_try_input triggers on_error(step="try_inputs") without breaking settlement.
            class _FailingStore(caveat.MemoryStore):
                def append_try_input(self, line: str) -> None:
                    raise OSError("disk full on try-inputs")

            errors: List[Dict[str, Any]] = []
            with caveat.open_runner(
                REFUND_PROGRAM,
                _FailingStore(),
                agent="runner",
                record_try_inputs=True,
                on_error=lambda info: errors.append(dict(info)),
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
                        "grant": {"dirs": [{"path": str(docs_dir), "guest": "/docs", "mode": "ro"}]},
                    }
                ],
            ) as runner2:
                runner2.send("request_refund", {"order": "CAP-2", "amount": 15}, agent="support")
                runner2.send("approve", {"order": "CAP-2"}, agent="manager")
                runner2.idle()
                self.assertEqual(runner2.view()["bindings"]["refund"]["status"], "paid or failed")
            self.assertEqual(len(errors), 1)
            self.assertEqual(errors[0]["step"], "try_inputs")
            self.assertEqual(errors[0]["id"], "refund@1")
            self.assertIn("disk full on try-inputs", str(errors[0]["error"]))

    def test_record_try_inputs_counts_long_urls_headers_and_paths_toward_256kib_cap(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            req.send_response(200)
            req.send_header("Content-Type", "text/plain")
            req.send_header("Content-Length", "2")
            req.end_headers()
            req.wfile.write(b"ok")

        _port, origin, close_srv = start_http_server(handle)
        try:
            with tempfile.TemporaryDirectory(prefix="caveat-py-try-inputs-meta-cap-") as tmp:
                root = pathlib.Path(tmp)
                docs_dir = root / "docs"
                docs_dir.mkdir()
                eng_dir = root / "eng"
                eng_dir.mkdir()
                eng = write_test_engine_module(
                    eng_dir,
                    "_ti_meta_cap_eng",
                    f"""
import json

def run_component(_bytes, mode, _req, bridge, _grant):
    if mode != "perform":
        return
    big_path = "p" * 4000
    for i in range(40):
        bridge.wasi_fs_stat(0, f"{{big_path}}/{{i}}")
    big_hdr = "h" * 4000
    big_query = "/q?v=" + ("x" * 6000)
    for i in range(40):
        bridge.wasi_http_request(
            "GET",
            "{origin}/",
            headers=[("X-Pad-1", big_hdr), ("X-Pad-2", big_hdr)],
            path=f"{{big_query}}&i={{i}}",
        )
    bridge.report("refunded", json.dumps({{"receipt": "re_py_bounded_meta"}}))
""",
                )
                comp = build_component_binary(
                    imports=(
                        HOST_INTERFACE,
                        "wasi:filesystem/preopens@0.2.2",
                        "wasi:http/outgoing-handler@0.2.2",
                    ),
                    tag="py-ti-meta-cap",
                )
                mem = caveat.MemoryStore()
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    mem,
                    agent="runner",
                    record_try_inputs=True,
                    box=caveat.create_wasmtime_box(eng),
                    tasks=[
                        {
                            "agent": "payments",
                            "answers": "refund",
                            "start": "refund_started",
                            "stop": "refund_stopped",
                            "attempts": 1,
                            "timeout": 10.0,
                            "component": comp,
                            "grant": {
                                "http": [origin],
                                "allow_loopback_http": True,
                                "dirs": [{"path": str(docs_dir), "guest": "/docs", "mode": "ro"}],
                            },
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "META-1", "amount": 15}, agent="support")
                    runner.send("approve", {"order": "META-1"}, agent="manager")
                    runner.idle()
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")

                raw_lines = mem.read_try_inputs()
                self.assertEqual(len(raw_lines), 1)
                line_bytes = len(raw_lines[0].encode("utf-8"))
                self.assertLessEqual(line_bytes, 262_144, f"try-inputs line ({line_bytes} bytes) exceeded 256 KiB cap")
                rec = json.loads(raw_lines[0])
                self.assertTrue(rec["truncated"])
                self.assertGreater(rec["omitted_events"], 0)
                self.assertEqual([e["seq"] for e in rec["inputs"]], list(range(1, len(rec["inputs"]) + 1)))
                report = caveat.verify_try_inputs(
                    box=caveat.create_wasmtime_box(eng), try_inputs=raw_lines[0], components=comp
                )
                self.assertEqual(report["tries"][0]["reason"], "truncated_log")
                self.assertEqual(report["tries"][0]["inputs_replayed"], 0)
        finally:
            close_srv()

    def test_record_try_inputs_error_message_redacted_and_bounded(self) -> None:
        from caveat_lang._box import (
            _TRY_ERROR_MESSAGES,
            _BoxTryError,
            _classify_try_error,
            _format_try_error,
            _format_try_error_record,
        )

        with tempfile.TemporaryDirectory(prefix="caveat-py-ti-err-") as tmp:
            root = pathlib.Path(tmp)
            docs_dir = root / "docs"
            docs_dir.mkdir()
            sibling_dir = root / "docs2"
            comp = build_component_binary(
                imports=(HOST_INTERFACE, "wasi:filesystem/preopens@0.2.2", "wasi:filesystem/types@0.2.2"),
                tag="py-ti-err",
            )

            def run_case(name: str, body: str, *, record_error_messages: bool = False, raw: bool = False) -> list:
                eng = write_test_engine_module(
                    root,
                    name,
                    f"def run_component(_bytes, mode, _req, bridge, _grant):\n"
                    f"    if mode == 'perform':\n"
                    f"        {body}\n",
                )
                mem = caveat.MemoryStore()
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    mem,
                    agent="runner",
                    record_try_inputs=True,
                    record_try_error_messages=record_error_messages,
                    on_error=lambda _info: None,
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
                            "grant": {"dirs": [{"path": str(docs_dir), "guest": "/docs", "mode": "ro"}]},
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "E1", "amount": 10}, agent="support")
                    runner.send("approve", {"order": "E1"}, agent="manager")
                    runner.idle()
                lines = list(mem.read_try_inputs())
                return lines if raw else [json.loads(line) for line in lines]

            # Default mode omits arbitrary exception text, including unlabeled secrets.
            unlabeled_secret = "FAKE_UNLABELED_SECRET_9f8e7d6c5b4a"
            default_raw = run_case(
                "_ti_err_default",
                f"bridge.waiting(); raise RuntimeError({f'unexpected parser value {unlabeled_secret}'!r})",
                raw=True,
            )[0]
            self.assertNotIn(unlabeled_secret, default_raw)
            self.assertNotIn("unexpected parser value", default_raw)
            default_rec = json.loads(default_raw)
            self.assertEqual(default_rec["outcome"], "error")
            self.assertEqual(default_rec["error_code"], "task_error")
            self.assertEqual(default_rec["error"], "boxed task failed")
            self.assertNotIn("error_detail", default_rec)
            self.assertNotIn("error_detail_truncated", default_rec)
            self.assertNotIn("error_truncated", default_rec)
            self.assertFalse(default_rec["truncated"])

            default_empty = run_case("_ti_err_default_empty", "raise RuntimeError('   \\n\\t  ')")[0]
            self.assertEqual(default_empty["outcome"], "error")
            self.assertEqual(default_empty["error_code"], "task_error")
            self.assertEqual(default_empty["error"], "boxed task failed")
            self.assertNotIn("error_detail", default_empty)
            self.assertNotIn("error_truncated", default_empty)

            stopped_rec = run_case("_ti_err_stopped", "__import__('os')._exit(1)")[0]
            self.assertEqual(stopped_rec["outcome"], "error")
            self.assertEqual(stopped_rec["error_code"], "box_stopped")
            self.assertEqual(stopped_rec["error"], "boxed task stopped unexpectedly")
            self.assertNotIn("error_detail", stopped_rec)
            self.assertNotIn("error_truncated", stopped_rec)

            # Explicit opt-in records best-effort-redacted error_detail while keeping error fixed.
            host_file = str(docs_dir / "report.txt")
            msg = (
                f"read {host_file} (keep {sibling_dir})\n"
                "GET https://alice:s3cr3t@api.example.com/v1?api_key=tok_query_key_991&ok=1#access_token=tok_frag_access_992.\r\n"
                'Authorization: Bearer eyJtok123, X-Goog-Api-Key: AIzaSecret, api_key=tok_kv_apikey_994, '
                '{"password":"tok_pw_secret_993"}, Bearer standaloneTok, key: revision'
            )
            err_recs = run_case("_ti_err_redact", f"bridge.waiting(); raise RuntimeError({msg!r})", record_error_messages=True)
            self.assertEqual([r["step"] for r in err_recs], ["perform", "lookup"])
            self.assertNotIn("error", err_recs[1])
            self.assertNotIn("error_code", err_recs[1])
            err_rec = err_recs[0]
            self.assertEqual(err_rec["outcome"], "error")
            self.assertEqual(err_rec["error_code"], "task_error")
            self.assertEqual(err_rec["error"], "boxed task failed")
            self.assertFalse(err_rec["truncated"])
            self.assertNotIn("error_detail_truncated", err_rec)
            self.assertNotIn("error_truncated", err_rec)
            self.assertIn(str(sibling_dir), err_rec["error_detail"])
            without_sibling = err_rec["error_detail"].replace(str(sibling_dir), "")
            self.assertNotIn(str(docs_dir), without_sibling)
            self.assertIn("/docs", err_rec["error_detail"])
            for secret in (
                "alice:s3cr3t",
                "tok_query_key_991",
                "tok_frag_access_992",
                "eyJtok123",
                "AIzaSecret",
                "tok_kv_apikey_994",
                "tok_pw_secret_993",
                "standaloneTok",
            ):
                self.assertNotIn(secret, without_sibling)
            self.assertIn(
                "https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&ok=1#access_token=[REDACTED].",
                err_rec["error_detail"],
            )
            self.assertIn("Authorization: Bearer [REDACTED]", err_rec["error_detail"])
            self.assertIn("X-Goog-Api-Key: [REDACTED]", err_rec["error_detail"])
            self.assertIn("api_key=[REDACTED]", err_rec["error_detail"])
            self.assertIn('"password":"[REDACTED]"', err_rec["error_detail"])
            self.assertIn("Bearer [REDACTED]", err_rec["error_detail"])
            self.assertIn("key: revision", err_rec["error_detail"])

            prefixed = (
                "Error: token=dummy_1, cause: nested: Authorization: Basic dummy_2, "
                r'details: "password":"dummy_3 with \"quotes\"", context: client.apiKey=dummy_4, code: retry'
            )
            prefixed_rec = run_case(
                "_ti_err_prefix", f"raise RuntimeError({prefixed!r})", record_error_messages=True
            )[0]
            self.assertEqual(
                prefixed_rec["error_detail"],
                "Error: token=[REDACTED], cause: nested: Authorization: Basic [REDACTED], "
                'details: "password":"[REDACTED]", context: client.apiKey=[REDACTED], code: retry',
            )
            self.assertNotIn("dummy_", json.dumps(prefixed_rec))
            self.assertNotIn("error_detail", _format_try_error_record(RuntimeError(prefixed)))
            self.assertEqual(
                _format_try_error('Error: token="' + ("1" * 40_000) + '"'),
                {"error": 'Error: token="[REDACTED]"', "error_truncated": True},
            )

            empty_rec = run_case("_ti_err_empty", "raise RuntimeError('   \\n\\t  ')", record_error_messages=True)[0]
            self.assertEqual(empty_rec["outcome"], "error")
            self.assertEqual(empty_rec["error_code"], "task_error")
            self.assertEqual(empty_rec["error"], "boxed task failed")
            self.assertNotIn("error_detail", empty_rec)
            self.assertNotIn("error_detail_truncated", empty_rec)
            self.assertNotIn("error_truncated", empty_rec)

            long_rec = run_case("_ti_err_long", "raise RuntimeError('\\U0001F680' * 300)", record_error_messages=True)[0]
            self.assertEqual(long_rec["outcome"], "error")
            self.assertEqual(long_rec["error_code"], "task_error")
            self.assertEqual(long_rec["error"], "boxed task failed")
            self.assertEqual(len(long_rec["error_detail"].encode("utf-8")), 1024)
            self.assertEqual(len(long_rec["error_detail"]), 256)
            self.assertTrue(long_rec["error_detail_truncated"])
            self.assertNotIn("error_truncated", long_rec)
            self.assertFalse(long_rec["truncated"])

            (ok_rec,) = run_case("_ti_err_ok", 'bridge.report("refunded", \'{"receipt":"re_ok"}\')', record_error_messages=True)
            self.assertEqual(ok_rec["outcome"], "returned")
            for field in ("error_code", "error", "error_detail", "error_detail_truncated", "error_truncated"):
                self.assertNotIn(field, ok_rec)

            with self.assertRaises(caveat.RunnerError) as bad_type:
                caveat.open_runner(REFUND_PROGRAM, caveat.MemoryStore(), agent="runner", record_try_inputs=True, record_try_error_messages="yes")  # type: ignore[arg-type]
            self.assertEqual(bad_type.exception.kind, "config")
            with self.assertRaises(caveat.RunnerError) as bad_combo:
                caveat.open_runner(REFUND_PROGRAM, caveat.MemoryStore(), agent="runner", record_try_error_messages=True)
            self.assertEqual(bad_combo.exception.kind, "config")

            self.assertEqual(_classify_try_error(RuntimeError("box_stopped")), "task_error")
            self.assertEqual(
                _format_try_error_record(caveat.RunnerError("aborted", unlabeled_secret)),
                {"error_code": "box_aborted", "error": _TRY_ERROR_MESSAGES["box_aborted"]},
            )
            for code, message in _TRY_ERROR_MESSAGES.items():
                self.assertEqual(
                    _format_try_error_record(_BoxTryError(unlabeled_secret, code)),
                    {"error_code": code, "error": message},
                )
            self.assertEqual(_classify_try_error(_BoxTryError("x", "bogus")), "task_error")
            clipped_default = _format_try_error_record(RuntimeError("x" * 2000))
            self.assertNotIn("error_truncated", clipped_default)
            clipped_opt_in = _format_try_error_record(RuntimeError("x" * 2000), include_message=True)
            self.assertTrue(clipped_opt_in["error_detail_truncated"])
            self.assertNotIn("error_truncated", clipped_opt_in)
            self.assertEqual(_format_try_error("bad\ud800pair\x00end"), {"error": "bad\ufffdpair end"})
            self.assertEqual(
                _format_try_error("secret=" + ("a" * 40_000)),
                {"error": "secret=[REDACTED]", "error_truncated": True},
            )
            self.assertIsNone(_format_try_error(None))

    def test_cli_run_record_try_inputs_flag(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-cli-ti-") as tmp:
            root = pathlib.Path(tmp)
            prog = root / "refund.cav"
            comp = root / "pay.wasm"
            store = root / "store"
            tasks_py = root / "tasks_mod.py"
            eng_py = root / "cli_ti_eng.py"
            prog.write_text(REFUND_PROGRAM, encoding="utf-8")
            comp.write_bytes(build_component_binary(imports=(HOST_INTERFACE,), tag="py-cli-ti"))
            eng_py.write_text(
                "import json\n"
                "def run_component(_b, mode, req, bridge, _g):\n"
                "    if mode == 'perform':\n"
                "        bridge.waiting()\n"
                "        bridge.report('refunded', json.dumps({'receipt': 're_py_cli_' + str(req['revision'])}))\n",
                encoding="utf-8",
            )
            tasks_py.write_text(
                "import importlib.util, pathlib, caveat_lang as caveat\n"
                f"spec = importlib.util.spec_from_file_location('cli_ti_eng', {str(eng_py)!r})\n"
                "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)\n"
                "agent = 'runner'\n"
                "box = caveat.create_wasmtime_box(mod)\n"
                "tasks = [{'agent': 'payments', 'answers': 'refund', 'start': 'refund_started', "
                f"'stop': 'refund_stopped', 'component': {str(comp)!r}}}]\n",
                encoding="utf-8",
            )
            stdin_lines = (
                json.dumps({"id": 1, "op": "dispatch", "event": "request_refund", "payload": {"order": "CLI-TI", "amount": 25}, "agent": "support"}) + "\n"
                + json.dumps({"id": 2, "op": "dispatch", "event": "approve", "payload": {"order": "CLI-TI"}, "agent": "manager"}) + "\n"
                + json.dumps({"id": 3, "op": "idle"}) + "\n"
                + json.dumps({"id": 4, "op": "close"}) + "\n"
            )
            proc = subprocess.run(
                [sys.executable, "-m", "caveat_lang", "run", "--record-try-inputs", "--tasks", str(tasks_py), "--store", str(store), str(prog)],
                input=stdin_lines,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            records = [json.loads(l) for l in (store / "try-inputs.jsonl").read_text(encoding="utf-8").strip().splitlines()]
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["schema"], caveat.TRY_INPUTS_SCHEMA)
            self.assertEqual(records[0]["step"], "perform")
            self.assertEqual([e["op"] for e in records[0]["inputs"]], ["waiting", "report"])
            self.assertEqual(records[0]["inputs"][1]["outcome"], "accepted")

            bad_flag = subprocess.run(
                [sys.executable, "-m", "caveat_lang", "run", "--record-try-error-messages", "--tasks", str(tasks_py), "--store", str(store), str(prog)],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(bad_flag.returncode, 2)
            self.assertIn("--record-try-error-messages requires --record-try-inputs", bad_flag.stderr)

    # ------------------------------------------------------------------ Offline try-inputs verification

    def test_verify_try_inputs_offline_full_ops_and_events(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            length = int(req.headers.get("Content-Length") or "0")
            body = req.rfile.read(length) if length > 0 else b""
            payload = json.dumps({"receipt": "re_py_verify_ok", "received": len(body)}).encode("utf-8")
            req.send_response(200)
            req.send_header("Content-Type", "application/json")
            req.send_header("Set-Cookie", "sid=secret-cookie-value")
            req.send_header("X-Trace", "trace-py-verify-1")
            req.send_header("Content-Length", str(len(payload)))
            req.end_headers()
            req.wfile.write(payload)

        _port, origin, close_srv = start_http_server(handle)
        with tempfile.TemporaryDirectory(prefix="caveat-py-verify-full-") as tmp:
            root = pathlib.Path(tmp)
            docs_dir = root / "docs"
            out_dir = root / "out"
            store_dir = root / "store"
            eng_dir = root / "eng"
            for folder in (docs_dir, out_dir, eng_dir):
                folder.mkdir()
            (docs_dir / "doc.txt").write_bytes(b"\xef\xbb\xbfhello replay\n")
            (docs_dir / "blob.bin").write_bytes(b"\x00\x01\x02\xff")

            eng = write_test_engine_module(
                eng_dir,
                "_vt_full_eng",
                f"""
import json

def run_component(_bytes, mode, req, bridge, _grant):
    if mode == "lookup":
        bridge.report("refunded", json.dumps({{"receipt": "re_py_verify_lookup_" + str(req["revision"])}}))
        return
    assert bridge.waiting() is True
    st = bridge.wasi_fs_stat(0, "doc.txt")
    assert st["ok"] and st["size"] == 16
    rd = bridge.wasi_fs_readdir(0, "")
    assert rd["ok"]
    f = bridge.wasi_fs_open(0, "doc.txt")
    r1 = bridge.wasi_fs_read(f["fd"], 0, 4096)
    assert r1["bytes"] == b"\\xef\\xbb\\xbfhello replay\\n"
    bridge.wasi_fs_close(f["fd"])
    b = bridge.wasi_fs_open(0, "blob.bin")
    r2 = bridge.wasi_fs_read(b["fd"], 0, 64)
    assert r2["bytes"] == b"\\x00\\x01\\x02\\xff"
    bridge.wasi_fs_close(b["fd"])
    assert bridge.wasi_fs_mkdir(1, "sub")["ok"]
    w = bridge.wasi_fs_open(1, "tmp.txt", create=True, truncate=True, write=True)
    assert bridge.wasi_fs_write(w["fd"], 0, b"temp-data")["written"] == 9
    bridge.wasi_fs_close(w["fd"])
    assert bridge.wasi_fs_unlink(1, "tmp.txt")["ok"]

    sec, _ns = bridge.wasi_wall_clock_now()
    assert sec > 0
    assert bridge.wasi_monotonic_clock_now() > 0
    assert len(bridge.wasi_random_bytes(16)) == 16
    bridge.wasi_insecure_seed()

    res = bridge.wasi_http_request(
        "POST",
        "{origin}/",
        headers=[("authorization", "Bearer live-secret"), ("x-public", "ok")],
        body=b"B" * 65537,
        path="/pay?order=V1&api_key=url-secret",
    )
    assert res["ok"] and res["status"] == 200
    response = json.loads(res["body"].decode("utf-8"))
    assert response["receipt"] == "re_py_verify_ok" and response["received"] == 65537
    denied = bridge.wasi_http_request("GET", "https://denied.invalid/", path="/nope")
    assert not denied["ok"]
    bridge.report("approve", json.dumps({{"order": "FORGED"}}))
""",
            )
            comp = build_component_binary(
                imports=(
                    HOST_INTERFACE,
                    "wasi:filesystem/preopens@0.2.2",
                    "wasi:http/outgoing-handler@0.2.2",
                ),
                tag="py-vt-full",
            )
            try:
                with caveat.open_runner(
                    REFUND_PROGRAM,
                    store_dir,
                    agent="runner",
                    generate_key=lambda _ctx: "rk_py_verify_all",
                    record_try_inputs=True,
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
                                "http": [origin],
                                "allow_loopback_http": True,
                                "clock": True,
                                "random": True,
                                "dirs": [
                                    {"path": str(docs_dir), "guest": "/docs", "mode": "ro"},
                                    {"path": str(out_dir), "guest": "/out", "mode": "rw"},
                                ],
                            },
                        }
                    ],
                ) as runner:
                    runner.send("request_refund", {"order": "V1", "amount": 42}, agent="support")
                    runner.send("approve", {"order": "V1"}, agent="manager")
                    runner.idle()
                    self.assertEqual(runner.view()["bindings"]["refund"]["status"], "paid or failed")
            finally:
                close_srv()

            raw_try = (store_dir / "try-inputs.jsonl").read_text(encoding="utf-8")
            raw_ev = (store_dir / "events.jsonl").read_text(encoding="utf-8")
            shutil.rmtree(docs_dir)
            shutil.rmtree(out_dir)

            def forbid_dns(_host: str) -> List[Any]:
                raise AssertionError("DNS must never be called during offline replay")

            offline_box = caveat.create_wasmtime_box(eng, lookup_fn=forbid_dns)
            perform = caveat.parse_try_inputs(raw_try)[0]["record"]
            doc = next(e for e in perform["inputs"] if e["op"] == "fs_read" and e["path"] == "doc.txt")
            self.assertEqual(doc["utf8"], "\ufeffhello replay\n")
            self.assertEqual(doc["bytes"], len(doc["utf8"].encode("utf-8")))
            post = next(e for e in perform["inputs"] if e["op"] == "http" and e["method"] == "POST")
            self.assertEqual(post["request_body"]["bytes"], 65537)
            self.assertTrue(post["request_body"]["bytes_truncated"])
            self.assertNotIn("bytes_truncated", post["response_body"])
            self.assertFalse(perform["truncated"])
            report = caveat.verify_try_inputs(
                box=offline_box,
                try_inputs=raw_try,
                components=comp,
                events=raw_ev,
            )
            self.assertEqual(report["schema"], caveat.TRY_VERIFY_SCHEMA)
            self.assertTrue(report["ok"], report)
            self.assertEqual(report["checked"], 2)
            self.assertEqual(report["verified"], 2)
            self.assertEqual(report["mismatched"], 0)
            self.assertEqual(report["unreplayable"], 0)
            self.assertTrue(report["events_checked"])
            self.assertEqual(report["tries"][0]["step"], "perform")
            self.assertEqual(report["tries"][0]["attempt"], 1)
            self.assertEqual(report["tries"][0]["recorded_outcome"], "returned")
            self.assertEqual(report["tries"][0]["replayed_outcome"], "returned")
            self.assertTrue(report["tries"][0].get("redacted_response_headers"))
            self.assertTrue(report["tries"][0]["events_matched"])
            self.assertEqual(report["tries"][1]["step"], "lookup")
            self.assertNotIn("attempt", report["tries"][1])
            self.assertTrue(report["tries"][1]["events_matched"])
            text = caveat.format_try_verify(report)
            self.assertIn(
                f"PASS refund@1 perform#1 (payments) \u2014 {report['tries'][0]['inputs_replayed']} inputs replayed, 1 report matched (events matched)",
                text,
            )
            self.assertIn("PASS refund@1 lookup (payments) \u2014 1 inputs replayed, 1 report matched (events matched)", text)
            self.assertTrue(text.endswith("Verified 2/2 tries (0 mismatched, 0 unreplayable)."))

            # Older writers also flagged the whole try when only the outgoing body was clipped.
            def legacy() -> Dict[str, Any]:
                return caveat.verify_try_inputs(box=offline_box, components=comp, try_inputs=[perform])

            perform["truncated"] = True
            self.assertEqual(legacy()["verified"], 1)
            post["response_body"]["bytes_truncated"] = True
            self.assertEqual(legacy()["tries"][0]["reason"], "truncated_log")
            del post["response_body"]["bytes_truncated"]
            post["request_body"]["sha256"] = "0" * 64
            self.assertEqual(legacy()["tries"][0]["reason"], "call_mismatch")

            # Error outcome parity: a try that originally raised verifies when replay raises identically.
            err_eng = write_test_engine_module(
                eng_dir,
                "_vt_err_eng",
                """
def run_component(_bytes, mode, _req, bridge, _grant):
    if mode == "perform":
        bridge.waiting()
        raise RuntimeError("boom during perform")
""",
            )
            err_comp = build_component_binary(imports=(HOST_INTERFACE,), tag="py-vt-err")
            mem = caveat.MemoryStore()
            with caveat.open_runner(
                REFUND_PROGRAM,
                mem,
                agent="runner",
                record_try_inputs=True,
                on_error=lambda _info: None,
                box=caveat.create_wasmtime_box(err_eng),
                tasks=[
                    {
                        "agent": "payments",
                        "answers": "refund",
                        "start": "refund_started",
                        "stop": "refund_stopped",
                        "attempts": 1,
                        "timeout": 5.0,
                        "component": err_comp,
                    }
                ],
            ) as runner:
                runner.send("request_refund", {"order": "E1", "amount": 10}, agent="support")
                runner.send("approve", {"order": "E1"}, agent="manager")
                runner.idle()
            err_lines = mem.read_try_inputs()
            err_raw = "\n".join(err_lines)
            err_first = json.loads(err_lines[0])
            self.assertEqual(err_first["error_code"], "task_error")
            self.assertEqual(err_first["error"], "boxed task failed")
            self.assertNotIn("error_detail", err_first)
            self.assertNotIn("error_detail_truncated", err_first)
            self.assertNotIn("error_truncated", err_first)
            err_rep = caveat.verify_try_inputs(
                box=caveat.create_wasmtime_box(err_eng),
                try_inputs=err_raw,
                components=err_comp,
                line=1,
            )
            self.assertTrue(err_rep["ok"])
            self.assertEqual(err_rep["tries"][0]["recorded_outcome"], "error")
            self.assertEqual(err_rep["tries"][0]["replayed_outcome"], "error")

            diff_err_eng = write_test_engine_module(
                eng_dir,
                "_vt_err_diff_eng",
                """
def run_component(_bytes, mode, _req, bridge, _grant):
    if mode == "perform":
        bridge.waiting()
        raise RuntimeError("wasm trap: different wording")
""",
            )
            diff_rep = caveat.verify_try_inputs(
                box=caveat.create_wasmtime_box(diff_err_eng),
                try_inputs=err_raw,
                components=err_comp,
                line=1,
            )
            self.assertTrue(diff_rep["ok"])
            self.assertEqual(diff_rep["tries"][0]["replayed_outcome"], "error")

            # Legacy pre-1.9.0 record carrying error_truncated still replays cleanly (read-only compatibility).
            legacy_obj = {k: v for k, v in err_first.items() if k != "error_code"}
            legacy_obj["error"] = "legacy truncated boom"
            legacy_obj["error_truncated"] = True
            legacy_rep = caveat.verify_try_inputs(
                box=caveat.create_wasmtime_box(err_eng),
                try_inputs=json.dumps(legacy_obj),
                components=err_comp,
                line=1,
            )
            self.assertTrue(legacy_rep["ok"])
            self.assertEqual(legacy_rep["tries"][0]["recorded_outcome"], "error")
            self.assertEqual(legacy_rep["tries"][0]["replayed_outcome"], "error")

    def test_verify_try_inputs_failure_and_unreplayable_modes(self) -> None:
        def sha(text: str) -> str:
            return hashlib.sha256(text.encode("utf-8")).hexdigest()

        comp = build_component_binary(
            imports=(HOST_INTERFACE, "wasi:filesystem/preopens@0.2.2", "wasi:http/outgoing-handler@0.2.2"),
            tag="py-vt-cases",
        )
        comp_sha = hashlib.sha256(comp).hexdigest()
        other_comp = build_component_binary(imports=(HOST_INTERFACE,), tag="py-vt-other")

        def base_rec(**overrides: Any) -> Dict[str, Any]:
            rec: Dict[str, Any] = {
                "schema": caveat.TRY_INPUTS_SCHEMA,
                "id": "refund@1",
                "series": "refund",
                "revision": 1,
                "key": "rk_1",
                "agent": "payments",
                "step": "perform",
                "attempt": 1,
                "component_sha256": comp_sha,
                "grant": {"http": [], "dirs": [], "clock": False, "random": False, "memory_mb": 64},
                "request": {"id": "refund@1", "revision": 1, "key": "rk_1", "value": 10, "grounds": []},
                "outcome": "returned",
                "inputs": [],
                "truncated": False,
            }
            rec.update(overrides)
            return rec

        with tempfile.TemporaryDirectory(prefix="caveat-py-verify-cases-") as tmp:
            root = pathlib.Path(tmp)
            eng = write_test_engine_module(
                root,
                "_vt_cases_dispatch_eng",
                """
import json, time

def run_component(_bytes, _mode, req, bridge, _grant):
    kind = req["key"]
    if kind == "noop":
        return
    if kind == "boom_never":
        raise RuntimeError("must not spawn")
    if kind == "wait":
        bridge.waiting()
    elif kind == "open_write":
        f = bridge.wasi_fs_open(0, "a.txt", write=True)
        bridge.wasi_fs_write(f["fd"], 0, b"abc")
        bridge.wasi_fs_close(f["fd"])
    elif kind == "post":
        bridge.wasi_http_request(
            "POST", "https://a.test/", headers=[("x-tag", "v1")], body=b"hello-world", path="/upload"
        )
    elif kind == "rand8":
        bridge.wasi_random_bytes(8)
    elif kind == "report":
        bridge.report("refunded", '{"receipt":"re_real"}')
    elif kind == "throw":
        raise RuntimeError("unexpected trap")
    elif kind == "sleep":
        time.sleep(10.0)
""",
            )
            box = caveat.create_wasmtime_box(eng)

            def run_case(key: str, *, components: Any = None, **kwargs: Any) -> Dict[str, Any]:
                events = kwargs.pop("events", None)
                line = kwargs.pop("line", None)
                timeout = kwargs.pop("timeout", 5.0)
                signal = kwargs.pop("signal", None)
                rec = base_rec(key=key, request={"id": "refund@1", "revision": 1, "key": key, "value": 10, "grounds": []}, **kwargs)
                return caveat.verify_try_inputs(
                    box=box,
                    try_inputs=[rec],
                    components=comp if components is None else components,
                    events=events,
                    line=line,
                    timeout=timeout,
                    signal=signal,
                )

            # component_sha256_mismatch (never spawns child)
            r_sha = run_case("boom_never", components=other_comp)
            self.assertFalse(r_sha["ok"])
            self.assertEqual(r_sha["tries"][0]["reason"], "component_sha256_mismatch")

            # truncated_log & non_deterministic_outcome
            r_trunc = run_case("noop", truncated=True)
            self.assertEqual(r_trunc["tries"][0]["status"], "unreplayable")
            self.assertEqual(r_trunc["tries"][0]["reason"], "truncated_log")
            self.assertIn("UNREPLAYABLE refund@1 perform#1 (payments) [truncated_log]", caveat.format_try_verify(r_trunc))
            for outcome in ("timed_out", "closed"):
                r_nd = run_case("noop", outcome=outcome)
                self.assertEqual(r_nd["tries"][0]["reason"], "non_deterministic_outcome")

            # truncated_input_bytes
            self.assertEqual(
                run_case("noop", inputs=[{"seq": 1, "op": "fs_read", "dir": "/d", "path": "a", "offset": 0, "ok": True, "eof": False, "bytes": 10, "sha256": sha("x"), "utf8": "x", "bytes_truncated": True}])["tries"][0]["reason"],
                "truncated_input_bytes",
            )
            self.assertEqual(
                run_case("noop", inputs=[{"seq": 1, "op": "random_bytes", "bytes": 10, "sha256": sha("x"), "base64": "eA==", "bytes_truncated": True}])["tries"][0]["reason"],
                "truncated_input_bytes",
            )
            self.assertEqual(
                run_case("noop", inputs=[{"seq": 1, "op": "http", "method": "GET", "url": "https://a.test/", "ok": True, "status": 200, "request_headers": [], "response_headers": [], "response_body": {"bytes": 10, "sha256": sha("x"), "utf8": "x", "bytes_truncated": True}}])["tries"][0]["reason"],
                "truncated_input_bytes",
            )

            # http.request_body.bytes_truncated: True is allowed
            http_grant = {"http": ["https://a.test"], "dirs": [], "clock": False, "random": False, "memory_mb": 64}
            r_req_trunc = run_case(
                "post",
                grant=http_grant,
                inputs=[{
                    "seq": 1, "op": "http", "method": "POST", "url": "https://a.test/upload", "ok": True, "status": 200,
                    "request_headers": [["x-tag", "v1"]],
                    "request_body": {"bytes": 11, "sha256": sha("hello-world"), "utf8": "he", "bytes_truncated": True},
                    "response_headers": [], "response_body": {"bytes": 0},
                }],
            )
            self.assertTrue(r_req_trunc["ok"], r_req_trunc)

            # corrupted_input
            for bad_inputs in (
                [{"seq": 1, "op": "fs_read", "dir": "/d", "path": "a", "offset": 0, "ok": True, "eof": False, "bytes": 3, "sha256": sha("abc"), "utf8": "xyz"}],
                [{"seq": 1, "op": "fs_read", "dir": "/d", "path": "a", "offset": 0, "ok": True, "eof": False, "bytes": 4, "sha256": sha("abc"), "utf8": "abc"}],
                [{"seq": 1, "op": "random_bytes", "bytes": 2, "sha256": sha("ab"), "base64": "not!valid"}],
                [{"seq": 1, "op": "fs_read", "dir": "/d", "path": "a", "offset": 0, "ok": True, "eof": False, "bytes": 3, "sha256": sha("\ufffd"), "utf8": "\ud800"}],
                [{"seq": 1, "op": "fs_write", "dir": "/d", "path": "a", "offset": 0, "ok": True, "written": 3, "sha256": "bad"}],
                [{"seq": 1, "op": "http", "method": "POST", "url": "https://a.test/", "ok": False, "error": "HTTP-request-denied", "request_body": {"bytes": -1, "sha256": "bad"}}],
            ):
                self.assertEqual(run_case("noop", inputs=bad_inputs)["tries"][0]["reason"], "corrupted_input")

            # call_mismatch
            r_extra = run_case("wait", inputs=[])
            self.assertEqual(r_extra["tries"][0]["reason"], "call_mismatch")
            self.assertIsNone(r_extra["tries"][0]["replayed_outcome"])
            self.assertEqual(
                run_case("wait", inputs=[{"seq": 1, "op": "fs_stat", "dir": "/d", "path": "a", "ok": False, "error": "no-entry"}])["tries"][0]["reason"],
                "call_mismatch",
            )
            dir_grant = {"http": [], "dirs": [{"guest": "/d", "mode": "rw"}], "clock": False, "random": False, "memory_mb": 64}
            self.assertEqual(
                run_case("open_write", grant=dir_grant, inputs=[{"seq": 1, "op": "fs_open", "dir": "/d", "path": "b.txt", "mode": "rw", "ok": True, "fd": 1}])["tries"][0]["reason"],
                "call_mismatch",
            )
            self.assertEqual(
                run_case("open_write", grant=dir_grant, inputs=[
                    {"seq": 1, "op": "fs_open", "dir": "/d", "path": "a.txt", "mode": "rw", "ok": True, "fd": 1},
                    {"seq": 2, "op": "fs_write", "dir": "/d", "path": "a.txt", "offset": 0, "ok": True, "written": 3, "sha256": sha("xyz")},
                    {"seq": 3, "op": "fs_close", "fd": 1, "ok": True},
                ])["tries"][0]["reason"],
                "call_mismatch",
            )
            for url, hdrs, body_txt in (
                ("https://a.test/other", [["x-tag", "v1"]], "hello-world"),
                ("https://a.test/upload", [["x-tag", "v2"]], "hello-world"),
                ("https://a.test/upload", [["x-tag", "v1"]], "other-bytes"),
            ):
                self.assertEqual(
                    run_case("post", grant=http_grant, inputs=[{
                        "seq": 1, "op": "http", "method": "POST", "url": url, "ok": True, "status": 200,
                        "request_headers": hdrs, "request_body": {"bytes": 11, "sha256": sha(body_txt)},
                        "response_headers": [], "response_body": {"bytes": 0},
                    }])["tries"][0]["reason"],
                    "call_mismatch",
                )
            rand_grant = {"http": [], "dirs": [], "clock": False, "random": True, "memory_mb": 64}
            self.assertEqual(
                run_case("rand8", grant=rand_grant, inputs=[{"seq": 1, "op": "random_bytes", "bytes": 4, "sha256": sha("1234"), "base64": base64.b64encode(b"1234").decode("ascii")}])["tries"][0]["reason"],
                "call_mismatch",
            )

            # report_mismatch, outcome_mismatch, unconsumed_inputs, replay_timeout, signal abort
            r_rep = run_case("report", inputs=[{"seq": 1, "op": "report", "event": "refunded", "payload": {"receipt": "re_forged", "revision": 1}, "outcome": "accepted"}])
            self.assertEqual(r_rep["tries"][0]["reason"], "report_mismatch")
            self.assertEqual(r_rep["tries"][0]["replayed_reports"], [{"event": "refunded", "payload": {"receipt": "re_real", "revision": 1}, "outcome": "accepted"}])
            self.assertIn("FAIL refund@1 perform#1 (payments) [report_mismatch]", caveat.format_try_verify(r_rep))

            r_out = run_case("throw", outcome="returned")
            self.assertEqual(r_out["tries"][0]["reason"], "outcome_mismatch")
            self.assertEqual(r_out["tries"][0]["replayed_outcome"], "error")

            r_unc = run_case("noop", inputs=[{"seq": 1, "op": "waiting", "result": True}])
            self.assertEqual(r_unc["tries"][0]["reason"], "unconsumed_inputs")

            r_to = run_case("sleep", timeout=0.2)
            self.assertEqual(r_to["tries"][0]["reason"], "replay_timeout")
            self.assertEqual(r_to["tries"][0]["replayed_outcome"], "timed_out")
            self.assertEqual(r_to["tries"][0]["detail"], "offline replay timed out after 200ms")

            sig = threading.Event()
            sig.set()
            with self.assertRaises(caveat.RunnerError) as ctx:
                run_case("noop", signal=sig)
            self.assertEqual(ctx.exception.kind, "aborted")

            # events_mismatch
            acc_inputs = [{"seq": 1, "op": "report", "event": "refunded", "payload": {"receipt": "re_real", "revision": 1}, "outcome": "accepted"}]
            self.assertEqual(run_case("report", inputs=acc_inputs, events="")["tries"][0]["reason"], "events_mismatch")
            self.assertEqual(
                run_case("report", inputs=acc_inputs, events=[{"event": "refunded", "agent": "payments", "payload": {"receipt": "re_other", "revision": 1}}])["tries"][0]["reason"],
                "events_mismatch",
            )
            extra_events = [
                {"event": "refund_started", "agent": "runner", "payload": {"revision": 1, "key": "report"}},
                {"event": "refunded", "agent": "payments", "payload": {"receipt": "re_real", "revision": 1}},
                {"event": "refund_failed", "agent": "payments", "payload": {"revision": 1}},
            ]
            r_extra_ev = run_case("report", inputs=acc_inputs, events=extra_events)
            self.assertEqual(r_extra_ev["tries"][0]["reason"], "events_mismatch")
            self.assertIn("unaccounted event refund_failed", r_extra_ev["tries"][0]["detail"])
            self.assertTrue(run_case("report", inputs=acc_inputs, events=extra_events, line=1)["ok"])

    def test_parse_and_verify_try_inputs_validation_and_filters(self) -> None:
        comp_a = build_component_binary(imports=(HOST_INTERFACE,), tag="py-map-a")
        comp_b = build_component_binary(imports=(HOST_INTERFACE,), tag="py-map-b")

        def mk_rec(rid: str, rev: int, agent: str, comp: bytes) -> Dict[str, Any]:
            return {
                "schema": caveat.TRY_INPUTS_SCHEMA,
                "id": rid,
                "series": "s",
                "revision": rev,
                "key": f"k{rev}",
                "agent": agent,
                "step": "perform",
                "attempt": 1,
                "component_sha256": hashlib.sha256(comp).hexdigest(),
                "grant": {"http": [], "dirs": [], "clock": False, "random": False, "memory_mb": 64},
                "request": {"id": rid, "revision": rev, "key": f"k{rev}", "value": None, "grounds": []},
                "outcome": "returned",
                "inputs": [],
                "truncated": False,
            }

        text = f"\ufeff\r\n{json.dumps(mk_rec('s@1', 1, 'a', comp_a))}\r\n\r\n{json.dumps(mk_rec('s@2', 2, 'b', comp_b))}\n"
        parsed = caveat.parse_try_inputs(text)
        self.assertEqual([p["line"] for p in parsed], [2, 4])

        with tempfile.TemporaryDirectory(prefix="caveat-py-verify-val-") as tmp:
            eng = write_test_engine_module(pathlib.Path(tmp), "_vt_val_eng", "def run_component(*_a): return None\n")
            base_box = caveat.create_wasmtime_box(eng)
            counts = {"prepare": 0, "dispose": 0}

            class _CountingBox:
                def prepare_replay(self, *, agent: str, component: Any) -> Any:
                    counts["prepare"] += 1
                    inner = base_box.prepare_replay(agent=agent, component=component)

                    class _Wrap:
                        component_sha256 = inner.component_sha256

                        def run_replay(self, *a: Any, **kw: Any) -> Any:
                            return inner.run_replay(*a, **kw)

                        def dispose(self) -> None:
                            counts["dispose"] += 1

                    return _Wrap()

            r_map = caveat.verify_try_inputs(box=_CountingBox(), try_inputs=text, components={"a": comp_a, "*": comp_b})
            self.assertTrue(r_map["ok"])
            self.assertEqual([t["line"] for t in r_map["tries"]], [2, 4])
            self.assertEqual(counts, {"prepare": 2, "dispose": 2})

            self.assertEqual([t["line"] for t in caveat.verify_try_inputs(box=base_box, try_inputs=text, components={"a": comp_a, "b": comp_b}, id="s@2")["tries"]], [4])
            self.assertEqual([t["line"] for t in caveat.verify_try_inputs(box=base_box, try_inputs=text, components={"a": comp_a}, agent="a")["tries"]], [2])
            self.assertEqual([t["line"] for t in caveat.verify_try_inputs(box=base_box, try_inputs=text, components={"b": comp_b}, line=4)["tries"]], [4])

            rec = mk_rec("s@1", 1, "a", comp_a)
            # A legacy gap must be covered by omitted_events and can never be replayed.
            with_gap = {
                **rec, "truncated": True, "omitted_events": 2,
                "inputs": [{"seq": seq, "op": "waiting", "result": True} for seq in (1, 3, 5)],
            }
            mixed = json.dumps(with_gap) + "\n" + json.dumps(rec)

            def verify_mixed(line: int) -> Dict[str, Any]:
                return caveat.verify_try_inputs(box=base_box, try_inputs=mixed, components=comp_a, line=line)

            self.assertEqual(verify_mixed(1)["tries"][0]["reason"], "truncated_log")
            self.assertEqual(verify_mixed(2)["verified"], 1)
            for override in (
                {"truncated": False}, {"omitted_events": 1}, {"omitted_events": -1}, {"omitted_events": True},
                *({"inputs": [{"seq": seq, "op": "waiting"} for seq in ids]}
                  for ids in ((1, 3, 3), (1, 3, 2), (0, 2), (1, 2.5))),
            ):
                with self.assertRaises(caveat.RunnerError):
                    caveat.parse_try_inputs(json.dumps({**with_gap, **override}))
            self.assertEqual(len(caveat.parse_try_inputs(json.dumps({**rec, "outcome": "error"}))), 1)
            self.assertEqual(
                len(caveat.parse_try_inputs(json.dumps({**rec, "outcome": "error", "error_code": "task_error", "error": "boxed task failed"}))),
                1,
            )
            self.assertEqual(
                len(caveat.parse_try_inputs(json.dumps({**rec, "outcome": "error", "error_code": "task_error", "error": "boxed task failed", "error_detail": "boom", "error_detail_truncated": True}))),
                1,
            )
            # Legacy error_truncated: accepted read-only as bool alongside error (never emitted by new writers).
            legacy_true = caveat.parse_try_inputs(json.dumps({**rec, "outcome": "error", "error": "boom", "error_truncated": True}))
            self.assertEqual(len(legacy_true), 1)
            self.assertEqual(legacy_true[0]["record"]["error"], "boom")
            self.assertIs(legacy_true[0]["record"]["error_truncated"], True)
            self.assertEqual(
                len(caveat.parse_try_inputs(json.dumps({**rec, "outcome": "error", "error": "boom", "error_truncated": False}))),
                1,
            )
            for bad_text in (
                "{not json}",
                '{"pad":"' + ("x" * (1024 * 1024)) + '"}',
                json.dumps({**rec, "schema": "wrong/0.1"}),
                json.dumps({**rec, "grant": {**rec["grant"], "memory_mb": 0}}),
                json.dumps({**rec, "grant": {**rec["grant"], "memory_mb": 4097}}),
                json.dumps({**rec, "revision": True}),
                json.dumps({**rec, "request": {**rec["request"], "revision": True}}),
                json.dumps({**rec, "inputs": [{"seq": True, "op": "waiting", "result": True}]}),
                json.dumps({**rec, "inputs": [{"seq": 1, "op": "bogus"}]}),
                json.dumps({**rec, "inputs": [{"seq": 1, "op": "report", "event": "x", "payload": {}, "outcome": "maybe"}]}),
                json.dumps({**rec, "outcome": "returned", "error_code": "task_error"}),
                json.dumps({**rec, "outcome": "error", "error_code": "unknown_code"}),
                json.dumps({**rec, "outcome": "error", "error_code": 42}),
                json.dumps({**rec, "outcome": "returned", "error": "boom"}),
                json.dumps({**rec, "outcome": "timed_out", "error": "boom"}),
                json.dumps({**rec, "outcome": "closed", "error": "boom"}),
                json.dumps({**rec, "outcome": "error", "error": ""}),
                json.dumps({**rec, "outcome": "error", "error": None}),
                json.dumps({**rec, "outcome": "error", "error": 42}),
                json.dumps({**rec, "outcome": "error", "error": "x" * 4097}),
                json.dumps({**rec, "outcome": "returned", "error_detail": "boom"}),
                json.dumps({**rec, "outcome": "error", "error_detail": ""}),
                json.dumps({**rec, "outcome": "error", "error_detail": "x" * 4097}),
                json.dumps({**rec, "outcome": "error", "error_detail_truncated": True}),
                json.dumps({**rec, "outcome": "error", "error_detail": "boom", "error_detail_truncated": "yes"}),
                json.dumps({**rec, "outcome": "error", "error_truncated": True}),
                json.dumps({**rec, "outcome": "error", "error": "boom", "error_truncated": "yes"}),
                json.dumps({**rec, "outcome": "error", "error": "boom", "error_truncated": 1}),
                json.dumps({**rec, "outcome": "error", "error": "boom", "error_truncated": None}),
                json.dumps({**rec, "outcome": "returned", "error_truncated": True}),
                json.dumps({**rec, "outcome": "returned", "error": "boom", "error_truncated": True}),
                json.dumps({**rec, "outcome": "timed_out", "error_truncated": True}),
                json.dumps({**rec, "outcome": "closed", "error_truncated": True}),
                '{"schema":"caveat-try-inputs/0.1","id":"s@1","series":"s","revision":1,"key":"k","agent":"a","step":"perform","attempt":1,"component_sha256":null,"grant":{"http":[],"dirs":[],"clock":false,"random":false,"memory_mb":64},"request":{"id":"s@1","revision":1,"key":"k","value":NaN,"grounds":[]},"outcome":"returned","inputs":[],"truncated":false}',
            ):
                with self.assertRaises(caveat.RunnerError) as ctx:
                    caveat.parse_try_inputs(bad_text)
                self.assertEqual(ctx.exception.kind, "config")

            for kw in (
                {"try_inputs": "\n\n", "components": comp_a},
                {"try_inputs": text, "components": comp_a, "id": "nope@1"},
                {"try_inputs": text, "components": {"a": comp_a}},
                {"try_inputs": text, "components": {"a": None, "b": comp_b}},
                {"try_inputs": text, "components": comp_a, "timeout": 0},
                {"try_inputs": text, "components": comp_a, "line": 0},
            ):
                with self.assertRaises(caveat.RunnerError) as ctx:
                    caveat.verify_try_inputs(box=base_box, **kw)
                self.assertEqual(ctx.exception.kind, "config")

            c1_path = REPO_ROOT / "experiments" / "boxed-try-inputs-catch" / "records" / "C1_clean" / "try-inputs.jsonl"
            c1_raw = c1_path.read_text(encoding="utf-8")
            self.assertEqual(len(caveat.parse_try_inputs(c1_raw)), 2)

    def test_cli_verify_try(self) -> None:
        from caveat_lang._cli import run_cli

        with tempfile.TemporaryDirectory(prefix="caveat-py-cli-vt-") as tmp:
            root = pathlib.Path(tmp)
            store = root / "store"
            store.mkdir()
            comp = root / "pay.wasm"
            other = root / "other.wasm"
            comp_bytes = build_component_binary(imports=(HOST_INTERFACE,), tag="py-cli-vt")
            comp.write_bytes(comp_bytes)
            other.write_bytes(build_component_binary(imports=(HOST_INTERFACE,), tag="py-cli-vt-other"))
            eng = write_test_engine_module(
                root,
                "_vt_cli_eng",
                "import json\ndef run_component(_b, _m, _r, bridge, _g):\n    bridge.report('refunded', json.dumps({'receipt': 're_py_cli_v1'}))\n",
            )
            box = caveat.create_wasmtime_box(eng)
            record = {
                "schema": caveat.TRY_INPUTS_SCHEMA,
                "id": "refund@1",
                "series": "refund",
                "revision": 1,
                "key": "rk_cli",
                "agent": "payments",
                "step": "perform",
                "attempt": 1,
                "component_sha256": hashlib.sha256(comp_bytes).hexdigest(),
                "grant": {"http": [], "dirs": [], "clock": False, "random": False, "memory_mb": 64},
                "request": {"id": "refund@1", "revision": 1, "key": "rk_cli", "value": 10, "grounds": []},
                "outcome": "returned",
                "inputs": [{"seq": 1, "op": "report", "event": "refunded", "payload": {"receipt": "re_py_cli_v1", "revision": 1}, "outcome": "accepted"}],
                "truncated": False,
            }
            try_path = store / "try-inputs.jsonl"
            ev_path = store / "events.jsonl"
            try_path.write_text(json.dumps(record) + "\n", encoding="utf-8")
            ev_path.write_text(json.dumps({"event": "refunded", "agent": "payments", "payload": {"receipt": "re_py_cli_v1", "revision": 1}}) + "\n", encoding="utf-8")

            def invoke(args: List[str]) -> Tuple[int, str, str]:
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = run_cli(args)
                return code, out.getvalue(), err.getvalue()

            with unittest.mock.patch("caveat_lang._cli.load_default_wasmtime_box", return_value=box):
                code, out, err = invoke(["verify-try", "--json", "--store", str(store), "--component", str(comp)])
                self.assertEqual(code, 0, out + err)
                parsed = json.loads(out.strip())
                self.assertTrue(parsed["ok"])
                self.assertTrue(parsed["events_checked"])

                code, out, err = invoke([
                    "verify-try", "--events", str(ev_path), "--id", "refund@1", "--agent", "payments",
                    "--timeout", "5000", "--component", f"payments={comp}", str(try_path),
                ])
                self.assertEqual(code, 0, out + err)
                self.assertIn("PASS refund@1 perform#1 (payments)", out)
                self.assertIn("(events matched)", out)

                code, out, err = invoke(["verify-try", "--json", "--store", str(store), "--component", str(other)])
                self.assertEqual(code, 1, out + err)
                self.assertEqual(json.loads(out.strip())["tries"][0]["reason"], "component_sha256_mismatch")

                for bad_args in (
                    ["verify-try", "--store", str(store)],
                    ["verify-try", "--store", str(store), str(try_path), "--component", str(comp)],
                    ["verify-try", "--component", str(comp)],
                    ["verify-try", "--timeout", "0", "--store", str(store), "--component", str(comp)],
                    ["verify-try", "--store", str(store), "--component", str(comp), "--component", str(other)],
                    ["verify-try", "--store", str(store), "--component", f"payments={comp}", "--component", f"payments={other}"],
                    ["verify-try", str(root / "missing.jsonl"), "--component", str(comp)],
                ):
                    code, _out, _err = invoke(bad_args)
                    self.assertEqual(code, 2, bad_args)

            with unittest.mock.patch("caveat_lang._cli.load_default_wasmtime_box", side_effect=caveat.RunnerError("config", "missing wasmtime")):
                code, _out, err = invoke(["verify-try", "--store", str(store), "--component", str(comp)])
                self.assertEqual(code, 2)
                self.assertIn("wasmtime", err)


if __name__ == "__main__":
    unittest.main()
