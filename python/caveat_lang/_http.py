"""Loopback HTTP transport for ``python -m caveat_lang run --http PORT``.

Mirrors ``kit/lib/serve-http.mjs`` (spec/caveat-serve-0.1.md and
spec/caveat-runner-0.1.md): listens on 127.0.0.1 only, requires a fresh
256-bit random bearer token (checked in constant time), refuses any Origin
header and any non-loopback Host header, requires POST / with
application/json UTF-8 JSON object bodies, and disables close unless enabled.
"""

from __future__ import annotations

import hashlib
import hmac
import http.server
import json
import secrets
import signal
import threading
from collections.abc import Iterable
from typing import Any, Callable, Dict, List, Optional, Tuple

from .run import RUN_SCHEMA, RunServer

HTTP_DEFAULT_DISABLED_OPS: Tuple[str, ...] = ("close",)
_FLAG_FOR_OP: Dict[str, str] = {
    "close": "--allow-close",
}


def http_listen_error(port: int, error: BaseException, schema: str = RUN_SCHEMA) -> Dict[str, Any]:
    return {
        "schema": schema,
        "ready": False,
        "error": {"kind": "http", "message": f"cannot listen on 127.0.0.1:{port}: {error}"},
    }


def _is_loopback_host(header: Optional[str], port: int) -> bool:
    if not isinstance(header, str):
        return False
    lower = header.lower()
    if lower in (f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"):
        return True
    return port == 80 and lower in ("127.0.0.1", "localhost", "[::1]")


def _is_json_content_type(header: Optional[str]) -> bool:
    if not isinstance(header, str):
        return False
    return header.split(";", 1)[0].strip().lower() == "application/json"


def _check_disabled_op(text: str, disabled: frozenset[str]) -> Optional[Dict[str, Any]]:
    if not disabled:
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    req_id = parsed.get("id", None)
    op = parsed.get("op")
    if isinstance(op, str) and op in disabled:
        flag = _FLAG_FOR_OP.get(op)
        hint = f"; start with {flag} to enable it" if flag else ""
        return {"id": req_id, "ok": False, "error": {"kind": "request", "message": f"{op} is disabled over HTTP{hint}"}}
    return None


class _LoopbackHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True


class HttpServerHandle:
    """Running loopback HTTP listener handle returned by ``start_http_server``."""

    def __init__(
        self,
        *,
        info: Dict[str, Any],
        wait_fn: Callable[[], int],
        close_fn: Callable[[bool], int],
    ) -> None:
        self.info = info
        self._wait_fn = wait_fn
        self._close_fn = close_fn

    def wait(self) -> int:
        return self._wait_fn()

    def close(self, close_session: bool = False) -> int:
        return self._close_fn(close_session)


def start_http_server(
    *,
    server: RunServer,
    port: int,
    disabled_ops: Iterable[str] = HTTP_DEFAULT_DISABLED_OPS,
    token: Optional[str] = None,
    signals: bool = True,
) -> HttpServerHandle:
    """Start the 127.0.0.1 HTTP listener for a ``RunServer``."""
    disabled_set = frozenset(disabled_ops)
    disabled_list: List[str] = [
        *[op for op in HTTP_DEFAULT_DISABLED_OPS if op in disabled_set],
        *[op for op in sorted(disabled_set) if op not in HTTP_DEFAULT_DISABLED_OPS],
    ]
    secret_token = secrets.token_hex(32) if token is None else token
    expected_auth_digest = hashlib.sha256(f"Bearer {secret_token}".encode()).digest()

    def is_authorized(header: Optional[str]) -> bool:
        if not isinstance(header, str):
            return False
        actual = hashlib.sha256(header.encode("utf-8", errors="surrogatepass")).digest()
        return hmac.compare_digest(actual, expected_auth_digest)

    state_lock = threading.Lock()
    dispatch_lock = threading.Lock()
    done_event = threading.Event()
    state: Dict[str, Any] = {
        "closing": False,
        "finalized": False,
        "exit_status": 0,
        "should_close_session": False,
        "bound_port": port,
    }
    previous_handlers: Dict[int, Any] = {}

    def restore_signals() -> None:
        for sig_num, prev in list(previous_handlers.items()):
            try:
                signal.signal(sig_num, prev)
            except (ValueError, OSError):
                pass
        previous_handlers.clear()

    def begin_shutdown(status: int, close_session: bool) -> None:
        with state_lock:
            if state["closing"]:
                return
            state["closing"] = True
            state["exit_status"] = status
            state["should_close_session"] = close_session

        def shutdown_thread() -> None:
            httpd.shutdown()
            httpd.server_close()
            with state_lock:
                if state["finalized"]:
                    return
                state["finalized"] = True
                close_runner = bool(state["should_close_session"])
            if close_runner:
                try:
                    server.close()
                except BaseException:  # noqa: BLE001
                    pass
            done_event.set()

        threading.Thread(target=shutdown_thread, name="caveat-http-shutdown", daemon=True).start()

    class RequestHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return None

        def _send_json(self, status: int, payload: Dict[str, Any], close_conn: bool = False) -> None:
            body = (json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if close_conn:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            self.wfile.write(body)

        def _handle_any(self) -> None:
            if not _is_loopback_host(self.headers.get("Host"), int(state["bound_port"])):
                self._send_json(
                    403,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "Host must be loopback"}},
                    close_conn=True,
                )
                return
            if self.headers.get("Origin") is not None:
                self._send_json(
                    403,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "browser Origin requests are not allowed"}},
                    close_conn=True,
                )
                return
            if not is_authorized(self.headers.get("Authorization")):
                self._send_json(
                    401,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "missing or invalid bearer token"}},
                    close_conn=True,
                )
                return
            if self.command != "POST":
                body = (
                    json.dumps(
                        {"id": None, "ok": False, "error": {"kind": "request", "message": "only POST / is accepted"}},
                        separators=(",", ":"),
                    )
                    + "\n"
                ).encode("utf-8")
                self.send_response(405)
                self.send_header("Allow", "POST")
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path != "/":
                self._send_json(404, {"id": None, "ok": False, "error": {"kind": "request", "message": "only / is served"}})
                return
            if not _is_json_content_type(self.headers.get("Content-Type")):
                self._send_json(
                    415,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "Content-Type must be application/json"}},
                )
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(
                    400,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "invalid Content-Length"}},
                    close_conn=True,
                )
                return
            raw = self.rfile.read(max(0, length))
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                self._send_json(
                    400,
                    {"id": None, "ok": False, "error": {"kind": "request", "message": "request body must be valid UTF-8"}},
                )
                return

            disabled_reply = _check_disabled_op(text, disabled_set)
            if disabled_reply is not None:
                self._send_json(403, disabled_reply)
                return

            with dispatch_lock:
                with state_lock:
                    if state["closing"]:
                        self._send_json(
                            503,
                            {"id": None, "ok": False, "error": {"kind": "closed", "message": "the server is closing"}},
                            close_conn=True,
                        )
                        return
                handled = server.handle(text)
                response = handled["response"]
                exit_code = handled["exit"]
                status = 200 if response.get("ok") else (400 if (response.get("error") or {}).get("kind") == "request" else 500)
                if isinstance(exit_code, int):
                    self._send_json(status, response, close_conn=True)
                    begin_shutdown(exit_code, exit_code != 0)
                    return
                self._send_json(status, response)

        do_GET = _handle_any
        do_POST = _handle_any
        do_PUT = _handle_any
        do_DELETE = _handle_any
        do_PATCH = _handle_any
        do_HEAD = _handle_any
        do_OPTIONS = _handle_any

    httpd = _LoopbackHTTPServer(("127.0.0.1", port), RequestHandler)
    bound_port = int(httpd.server_address[1])
    state["bound_port"] = bound_port

    if signals and threading.current_thread() is threading.main_thread():
        def on_signal(_signum: int, _frame: Any) -> None:
            begin_shutdown(0, True)

        for sig_name in ("SIGINT", "SIGTERM"):
            sig_val = getattr(signal, sig_name, None)
            if sig_val is not None:
                try:
                    previous_handlers[int(sig_val)] = signal.signal(sig_val, on_signal)
                except (ValueError, OSError):
                    pass

    serve_thread = threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, name="caveat-run-http", daemon=True
    )
    serve_thread.start()

    info: Dict[str, Any] = {
        "url": f"http://127.0.0.1:{bound_port}",
        "host": "127.0.0.1",
        "port": bound_port,
        "token": secret_token,
        "disabled": disabled_list,
    }

    def wait_fn() -> int:
        while not done_event.wait(timeout=0.2):
            pass
        restore_signals()
        serve_thread.join(timeout=2.0)
        return int(state["exit_status"])

    def close_fn(close_session: bool = False) -> int:
        begin_shutdown(0, close_session)
        return wait_fn()

    return HttpServerHandle(info=info, wait_fn=wait_fn, close_fn=close_fn)
