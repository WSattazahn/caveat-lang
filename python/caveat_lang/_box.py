"""Python capability-boxed WebAssembly task engine (Step 3, 1.7 draft).

This is the sole Python box module permitted filesystem, subprocess, outbound
HTTP/HTTPS and on-demand ``wasmtime`` engine imports (declared per file in
``scripts/pypi-publish.mjs`` and ``docs/PACKAGE_SECURITY.md``).

Each boxed try executes inside a fresh spawned child process
(``python -m caveat_lang._box``) that receives no store path, no session, no
host, no ``store.lock`` and no host environment variables. All allowed
``waiting()``, ``report()``, ``wasi:http/outgoing-handler`` and
``wasi:filesystem/*`` calls cross a framed JSON-lines pipe to the parent
process, where Caveat enforces Wall Rules 1 & 2, exact HTTP origin allowlists,
DNS-pinned SSRF protection, manual redirects and symlink-confined directory
access. On ``timeout``, cancellation or ``close()``, the parent immediately
closes active sockets and terminates/kills the child process.
"""

from __future__ import annotations

import base64
import errno
import http.client
import importlib
import json
import math
import os
import pathlib
import re
import secrets
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.parse
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from . import RunnerError
from ._box_policy import (
    COMPONENT_WORLD,
    DEFAULT_MAX_COMPONENT_BYTES,
    DEFAULT_MAX_HTTP_BYTES,
    DEFAULT_MAX_REPORT_BYTES,
    DEFAULT_MEMORY_MB,
    DEFAULT_PREPARE_TIMEOUT_S,
    HOST_INTERFACE,
    NormalizedBoxGrant,
    NormalizedDirGrant,
    is_ancestor_or_equal,
    is_blocked_ip,
    is_loopback_ip,
    normalize_grant,
    paths_overlap,
    validate_task_component,
)

_CASE_INSENSITIVE_FS = sys.platform in ("win32", "darwin")
_MAX_OPEN_FILES_PER_TRY = 64
_MAX_WRITE_CHUNK_BYTES = 1024 * 1024
_MAX_READ_CHUNK_BYTES = 196608
_HTTP_METHOD_RE = re.compile(r"^[A-Z][A-Z0-9_-]{0,15}$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_DRIVE_PREFIX_RE = re.compile(r"^[a-zA-Z]:")
_CRLF_OR_NUL_RE = re.compile(r"[\r\n\x00]")


@dataclass(frozen=True)
class ResolvedDirGrant:
    """One validated, realpath-resolved directory mount."""

    path: str
    real_path: str
    guest: str
    mode: str


def _canonical_path(raw_path: Union[str, os.PathLike[str]]) -> str:
    resolved = os.path.abspath(os.fspath(raw_path))
    if os.path.exists(resolved) or os.path.islink(resolved):
        return os.path.realpath(resolved)
    # Leaf does not exist yet: canonicalize its deepest existing ancestor.
    tail: List[str] = []
    current = resolved
    while True:
        parent = os.path.dirname(current)
        if parent == current:
            return resolved
        tail.append(os.path.basename(current))
        current = parent
        if os.path.exists(current) or os.path.islink(current):
            real_parent = os.path.realpath(current)
            return os.path.join(real_parent, *reversed(tail))


def validate_protected_dirs(
    dirs: Sequence[NormalizedDirGrant],
    protected_paths: Optional[Mapping[str, Any]] = None,
) -> Tuple[ResolvedDirGrant, ...]:
    """Resolve ``realpath`` on every ``grant.dirs`` entry and refuse any overlap
    with the store, program, tasks module, components, or the Caveat package.
    """
    pkg_root = _canonical_path(pathlib.Path(__file__).resolve().parent)
    protected: List[Tuple[str, str]] = [("the Caveat package directory", pkg_root)]

    if protected_paths:
        store_path = protected_paths.get("store")
        if store_path:
            protected.append(("the store directory", _canonical_path(store_path)))
        prog_path = protected_paths.get("program")
        if prog_path:
            protected.append(("the program path", _canonical_path(prog_path)))
        tasks_path = protected_paths.get("tasks")
        if tasks_path:
            protected.append(("the tasks module path", _canonical_path(tasks_path)))
        for comp in protected_paths.get("components") or ():
            if isinstance(comp, (str, os.PathLike)) and os.fspath(comp):
                protected.append((f"component path {comp}", _canonical_path(comp)))
        for extra in protected_paths.get("extra") or ():
            if isinstance(extra, (str, os.PathLike)) and os.fspath(extra):
                protected.append((f"protected path {extra}", _canonical_path(extra)))

    resolved_dirs: List[ResolvedDirGrant] = []
    for entry in dirs:
        candidate = os.path.abspath(entry.path)
        if not os.path.exists(candidate):
            raise RunnerError("config", f"grant.dirs path {entry.path} does not exist")
        real_dir = os.path.realpath(candidate)
        if not os.path.isdir(real_dir):
            raise RunnerError("config", f"grant.dirs path {entry.path} is not a directory")
        for label, prot_path in protected:
            if paths_overlap(real_dir, prot_path, case_insensitive=_CASE_INSENSITIVE_FS):
                raise RunnerError(
                    "config",
                    f"grant.dirs path {entry.path} ({real_dir}) overlaps {label} ({prot_path}) and is refused",
                )
        resolved_dirs.append(
            ResolvedDirGrant(path=entry.path, real_path=real_dir, guest=entry.guest, mode=entry.mode)
        )
    return tuple(resolved_dirs)


# ------------------------------------------------------------------ Parent-side confined filesystem


def _map_fs_error(error: OSError) -> str:
    code = error.errno
    if code == errno.ENOENT:
        return "no-entry"
    if code == errno.EEXIST:
        return "exist"
    if code == errno.EACCES:
        return "access"
    if code in (errno.EPERM, getattr(errno, "ELOOP", -1)):
        return "not-permitted"
    if code == errno.EROFS:
        return "read-only"
    if code == errno.EISDIR:
        return "is-directory"
    if code == errno.ENOTDIR:
        return "not-directory"
    if code == errno.ENOTEMPTY:
        return "not-empty"
    if code in (errno.EINVAL, errno.ENAMETOOLONG):
        return "invalid"
    return "io"


def _split_clean_relative(rel_path: Any) -> Optional[List[str]]:
    if not isinstance(rel_path, str):
        return None
    if rel_path in ("", "."):
        return []
    if "\x00" in rel_path or "\\" in rel_path or rel_path.startswith("/") or _DRIVE_PREFIX_RE.match(rel_path):
        return None
    parts = [p for p in rel_path.split("/") if p]
    for part in parts:
        if part in (".", ".."):
            return None
    return parts


def _resolve_confined_path(
    root_real: str, rel_path: Any, *, allow_missing_leaf: bool = False
) -> Tuple[bool, str, bool]:
    parts = _split_clean_relative(rel_path)
    if parts is None:
        return False, "not-permitted", False
    current = root_real
    for idx, seg in enumerate(parts):
        is_last = idx == len(parts) - 1
        candidate = os.path.join(current, seg)
        try:
            os.lstat(candidate)
        except OSError as error:
            if error.errno == errno.ENOENT and allow_missing_leaf and is_last:
                return True, candidate, False
            return False, _map_fs_error(error), False
        try:
            resolved = os.path.realpath(candidate)
        except OSError as error:
            return False, _map_fs_error(error), False
        if not is_ancestor_or_equal(root_real, resolved, case_insensitive=_CASE_INSENSITIVE_FS):
            return False, "not-permitted", False
        current = resolved
    return True, current, True


# ------------------------------------------------------------------ Parent-side allowlisted HTTP


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, pinned_ip: str, port: int, family: int, timeout: float) -> None:
        super().__init__(pinned_ip, port=port, timeout=timeout)
        self._pinned_ip = pinned_ip
        self._family = family

    def connect(self) -> None:
        sock = socket.socket(self._family, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect((self._pinned_ip, self.port))
            self.sock = sock
        except BaseException:
            sock.close()
            raise


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(
        self,
        pinned_ip: str,
        port: int,
        server_hostname: str,
        family: int,
        timeout: float,
        context: ssl.SSLContext,
    ) -> None:
        super().__init__(pinned_ip, port=port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip
        self._server_hostname = server_hostname
        self._family = family

    def connect(self) -> None:
        raw_sock = socket.socket(self._family, socket.SOCK_STREAM)
        raw_sock.settimeout(self.timeout)
        try:
            raw_sock.connect((self._pinned_ip, self.port))
            self.sock = self._context.wrap_socket(raw_sock, server_hostname=self._server_hostname)
        except BaseException:
            raw_sock.close()
            raise


def _default_lookup(hostname: str) -> List[Tuple[str, int]]:
    infos = socket.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP)
    out: List[Tuple[str, int]] = []
    for family, _socktype, _proto, _canon, sockaddr in infos:
        if family in (socket.AF_INET, socket.AF_INET6) and sockaddr:
            out.append((str(sockaddr[0]), int(family)))
    return out


def _is_ip_literal(hostname: str) -> Optional[int]:
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(family, hostname)
            return int(family)
        except OSError:
            continue
    return None


def _sanitize_headers(raw_headers: Sequence[Sequence[str]], host_header: str) -> Tuple[bool, Any]:
    clean: Dict[str, str] = {}
    for pair in raw_headers:
        if len(pair) != 2:
            return False, "HTTP-request-header-section-size"
        key = str(pair[0]).strip()
        val = str(pair[1])
        if not _HEADER_NAME_RE.match(key) or _CRLF_OR_NUL_RE.search(val):
            return False, "HTTP-request-header-section-size"
        lower = key.lower()
        if lower in ("host", "connection", "transfer-encoding", "keep-alive", "proxy-authorization"):
            continue
        clean[lower] = val if lower not in clean else f"{clean[lower]}, {val}"
    clean["host"] = host_header
    return True, clean


def execute_granted_http(
    request: Mapping[str, Any],
    grant: NormalizedBoxGrant,
    *,
    cancel_event: Optional[threading.Event] = None,
    lookup_fn: Optional[Callable[[str], Sequence[Any]]] = None,
    timeout: float = 30.0,
) -> Dict[str, Any]:
    """Execute one outbound HTTP/HTTPS request strictly under ``grant``.

    Enforces exact origin allowlist, single host DNS lookup with private /
    loopback / metadata IP blocking, direct connect to pinned IP with TLS SNI,
    manual redirects (never auto-follows 3xx), ``max_http_bytes`` caps on both
    request and response bodies, and immediate cancellation via ``cancel_event``.
    """
    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "error_tag": "connection-terminated"}
    if not grant.http:
        return {"ok": False, "error_tag": "HTTP-request-denied"}

    raw_url = str(request.get("url") or "")
    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except ValueError:
        return {"ok": False, "error_tag": "HTTP-request-URI-invalid"}
    if parsed.username is not None or parsed.password is not None:
        return {"ok": False, "error_tag": "HTTP-request-denied"}
    scheme = parsed.scheme.lower()
    if scheme not in ("https", "http"):
        return {"ok": False, "error_tag": "HTTP-request-denied"}
    protocol = f"{scheme}:"
    if not parsed.hostname:
        return {"ok": False, "error_tag": "HTTP-request-URI-invalid"}
    hostname = parsed.hostname.lower()
    default_port = 443 if protocol == "https:" else 80
    try:
        port = default_port if parsed.port is None else int(parsed.port)
    except ValueError:
        return {"ok": False, "error_tag": "HTTP-request-URI-invalid"}

    allowed = next(
        (o for o in grant.http if o.protocol == protocol and o.hostname == hostname and o.port == port),
        None,
    )
    if allowed is None:
        return {"ok": False, "error_tag": "HTTP-request-denied"}

    method = str(request.get("method") or "GET").upper()
    if not _HTTP_METHOD_RE.match(method):
        return {"ok": False, "error_tag": "HTTP-request-method-invalid"}

    raw_body = request.get("body")
    if raw_body is None:
        body = b""
    elif isinstance(raw_body, (bytes, bytearray, memoryview)):
        body = bytes(raw_body)
    else:
        return {"ok": False, "error_tag": "HTTP-request-body-size"}
    if len(body) > grant.max_http_bytes:
        return {"ok": False, "error_tag": "HTTP-request-body-size"}

    ok_headers, sanitized = _sanitize_headers(request.get("headers") or (), allowed.host_header)
    if not ok_headers:
        return {"ok": False, "error_tag": str(sanitized)}
    headers: Dict[str, str] = sanitized
    if body:
        headers["content-length"] = str(len(body))

    # Resolve DNS once and verify EVERY returned IP before connecting.
    if allowed.loopback_http:
        if not grant.allow_loopback_http or not is_loopback_ip(allowed.hostname):
            return {"ok": False, "error_tag": "destination-ip-prohibited"}
        pinned_ip = allowed.hostname
        pinned_family = int(socket.AF_INET6 if ":" in pinned_ip else socket.AF_INET)
    else:
        literal_family = _is_ip_literal(allowed.hostname)
        if literal_family is not None:
            if is_blocked_ip(allowed.hostname) and not (
                grant.allow_loopback_http and is_loopback_ip(allowed.hostname)
            ):
                return {"ok": False, "error_tag": "destination-ip-prohibited"}
            pinned_ip = allowed.hostname
            pinned_family = literal_family
        else:
            resolver = _default_lookup if lookup_fn is None else lookup_fn
            try:
                resolved_list = list(resolver(allowed.hostname))
            except BaseException:  # noqa: BLE001
                return {"ok": False, "error_tag": "DNS-error"}
            if not resolved_list:
                return {"ok": False, "error_tag": "DNS-error"}
            normalized_addrs: List[Tuple[str, int]] = []
            for item in resolved_list:
                if isinstance(item, Mapping):
                    addr = str(item.get("address") or "")
                    fam_raw = item.get("family")
                    fam = int(socket.AF_INET6 if (fam_raw == 6 or ":" in addr) else socket.AF_INET)
                elif isinstance(item, (tuple, list)) and len(item) >= 2:
                    addr = str(item[0])
                    fam_raw = item[1]
                    fam = int(socket.AF_INET6 if (fam_raw in (6, socket.AF_INET6) or ":" in addr) else socket.AF_INET)
                else:
                    addr = str(item)
                    fam = int(socket.AF_INET6 if ":" in addr else socket.AF_INET)
                if not addr or is_blocked_ip(addr):
                    return {"ok": False, "error_tag": "destination-ip-prohibited"}
                normalized_addrs.append((addr, fam))
            pinned_ip, pinned_family = normalized_addrs[0]

    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "error_tag": "connection-terminated"}

    path_with_query = parsed.path or "/"
    if parsed.query:
        path_with_query = f"{path_with_query}?{parsed.query}"

    conn_timeout = max(0.05, float(timeout))
    if protocol == "https:":
        ctx = ssl.create_default_context()
        conn: http.client.HTTPConnection = _PinnedHTTPSConnection(
            pinned_ip, allowed.port, allowed.hostname, pinned_family, conn_timeout, ctx
        )
    else:
        conn = _PinnedHTTPConnection(pinned_ip, allowed.port, pinned_family, conn_timeout)

    done_event = threading.Event()

    def watch_cancel() -> None:
        assert cancel_event is not None
        while not done_event.is_set():
            if cancel_event.wait(timeout=0.02):
                try:
                    sock = getattr(conn, "sock", None)
                    if sock is not None:
                        sock.close()
                except OSError:
                    pass
                try:
                    conn.close()
                except OSError:
                    pass
                return

    watcher: Optional[threading.Thread] = None
    if cancel_event is not None:
        watcher = threading.Thread(target=watch_cancel, name="caveat-box-http-cancel", daemon=True)
        watcher.start()

    try:
        conn.putrequest(method, path_with_query, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", headers["host"])
        for h_key, h_val in headers.items():
            if h_key == "host":
                continue
            conn.putheader(h_key, h_val)
        conn.endheaders(body if body else None)

        resp = conn.getresponse()
        chunks: List[bytes] = []
        total = 0
        while True:
            if cancel_event is not None and cancel_event.is_set():
                return {"ok": False, "error_tag": "connection-terminated"}
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > grant.max_http_bytes:
                return {"ok": False, "error_tag": "HTTP-response-body-size"}
            chunks.append(chunk)

        resp_headers = [(str(k), str(v)) for k, v in resp.getheaders()]
        return {
            "ok": True,
            "status": int(resp.status),
            "headers": resp_headers,
            "body": b"".join(chunks),
        }
    except ConnectionRefusedError:
        return {"ok": False, "error_tag": "connection-refused"}
    except socket.timeout:
        return {"ok": False, "error_tag": "connection-timeout"}
    except BaseException:  # noqa: BLE001
        return {"ok": False, "error_tag": "connection-terminated"}
    finally:
        done_event.set()
        try:
            conn.close()
        except OSError:
            pass
        if watcher is not None and watcher.is_alive():
            watcher.join(timeout=0.5)


# ------------------------------------------------------------------ Child-process RPC bridge & Wasmtime execution


class _ChildHostBridge:
    """Synchronous framed JSON-lines RPC bridge inside the isolated child process."""

    def __init__(self, grant: Dict[str, Any], max_report_bytes: int) -> None:
        self._grant = grant
        self._max_report_bytes = max_report_bytes

    def _rpc(self, op: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        frame: Dict[str, Any] = {"op": op}
        if payload:
            frame.update(payload)
        sys.stdout.write(json.dumps(frame, separators=(",", ":"), ensure_ascii=False) + "\n")
        sys.stdout.flush()
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("parent pipe closed")
        reply = json.loads(line)
        if not isinstance(reply, dict):
            raise RuntimeError("malformed parent RPC reply")
        return reply

    # --- caveat:task/host@0.1.0 ---
    def waiting(self) -> bool:
        return bool(self._rpc("waiting").get("waiting"))

    def report(self, event: str, payload_json: str) -> Dict[str, Any]:
        if not isinstance(event, str) or not isinstance(payload_json, str):
            return {
                "tag": "refused",
                "val": {
                    "origin": "input",
                    "code": "payload_invalid",
                    "message": "report requires (event: str, payload_json: str)",
                },
            }
        if len(payload_json.encode("utf-8")) > self._max_report_bytes:
            return {
                "tag": "refused",
                "val": {
                    "origin": "input",
                    "code": "payload_invalid",
                    "message": f"report payload exceeds {self._max_report_bytes} bytes",
                },
            }
        return self._rpc("report", {"event": event, "payload_json": payload_json})

    # --- Deny-by-default WASI 0.2 host surface ---
    def wasi_env(self) -> List[Tuple[str, str]]:
        return []

    def wasi_args(self) -> List[str]:
        return []

    def wasi_wall_clock_now(self) -> Tuple[int, int]:
        if not self._grant.get("clock"):
            return (0, 0)
        ns = time.time_ns()
        return (ns // 1_000_000_000, ns % 1_000_000_000)

    def wasi_monotonic_clock_now(self) -> int:
        return time.monotonic_ns() if self._grant.get("clock") else 0

    def wasi_random_bytes(self, length: int) -> bytes:
        if not self._grant.get("random"):
            raise PermissionError("capability denied: grant.random is false")
        if length < 0 or length > 16 * 1024 * 1024:
            raise ValueError("invalid random byte length")
        return secrets.token_bytes(length)

    def wasi_insecure_seed(self) -> Tuple[int, int]:
        if not self._grant.get("random"):
            return (0, 0)
        return (secrets.randbits(64), secrets.randbits(64))

    def wasi_sockets_denied(self) -> None:
        raise PermissionError("access-denied")

    def wasi_http_request(
        self,
        method: str,
        url: str,
        headers: Sequence[Tuple[str, str]] = (),
        body: bytes = b"",
    ) -> Dict[str, Any]:
        if not self._grant.get("http"):
            return {"ok": False, "error_tag": "HTTP-request-denied"}
        if len(body) > int(self._grant.get("max_http_bytes", DEFAULT_MAX_HTTP_BYTES)):
            return {"ok": False, "error_tag": "HTTP-request-body-size"}
        reply = self._rpc(
            "http_request",
            {
                "method": method,
                "url": url,
                "headers": [[str(k), str(v)] for k, v in headers],
                "body_b64": base64.b64encode(body).decode("ascii"),
            },
        )
        if reply.get("ok"):
            reply["body"] = base64.b64decode(reply.pop("body_b64", ""))
        return reply

    def wasi_fs_preopens(self) -> List[Tuple[int, str, str]]:
        return [(idx, str(d["guest"]), str(d["mode"])) for idx, d in enumerate(self._grant.get("dirs") or ())]

    def wasi_fs_stat(self, dir_index: int, rel_path: str = "") -> Dict[str, Any]:
        return self._rpc("fs_stat", {"dir_index": dir_index, "rel_path": rel_path})

    def wasi_fs_readdir(self, dir_index: int, rel_path: str = "") -> Dict[str, Any]:
        return self._rpc("fs_readdir", {"dir_index": dir_index, "rel_path": rel_path})

    def wasi_fs_open(
        self,
        dir_index: int,
        rel_path: str,
        *,
        create: bool = False,
        directory: bool = False,
        exclusive: bool = False,
        truncate: bool = False,
        write: bool = False,
    ) -> Dict[str, Any]:
        return self._rpc(
            "fs_open",
            {
                "dir_index": dir_index,
                "rel_path": rel_path,
                "create": create,
                "directory": directory,
                "exclusive": exclusive,
                "truncate": truncate,
                "write": write,
            },
        )

    def wasi_fs_read(self, fd: int, offset: int, length: int) -> Dict[str, Any]:
        reply = self._rpc("fs_read", {"fd": fd, "offset": offset, "length": min(length, _MAX_READ_CHUNK_BYTES)})
        if reply.get("ok"):
            reply["bytes"] = base64.b64decode(reply.pop("bytes_b64", ""))
        return reply

    def wasi_fs_write(self, fd: int, offset: int, data: bytes) -> Dict[str, Any]:
        return self._rpc(
            "fs_write",
            {"fd": fd, "offset": offset, "bytes_b64": base64.b64encode(data).decode("ascii")},
        )

    def wasi_fs_close(self, fd: int) -> Dict[str, Any]:
        return self._rpc("fs_close", {"fd": fd})

    def wasi_fs_mkdir(self, dir_index: int, rel_path: str) -> Dict[str, Any]:
        return self._rpc("fs_mkdir", {"dir_index": dir_index, "rel_path": rel_path})

    def wasi_fs_unlink(self, dir_index: int, rel_path: str) -> Dict[str, Any]:
        return self._rpc("fs_unlink", {"dir_index": dir_index, "rel_path": rel_path})


def _link_wasmtime_host(linker: Any, bridge: _ChildHostBridge, record_cls: Any = None) -> None:
    """Bind ``caveat:task/host@0.1.0`` onto a ``wasmtime.component.Linker``."""

    def _report(_store: Any, event: str, payload_json: str) -> Any:
        reply = bridge.report(event, payload_json)
        if record_cls is None:
            return reply
        # In wasmtime.component, `variant reply { accepted, refused(refusal) }`
        # is untagged: `None` lowers to `accepted` and a `Record` lowers to `refused(refusal)`.
        if reply.get("tag") == "accepted":
            return None
        val = reply.get("val") if isinstance(reply.get("val"), Mapping) else {}
        ref = record_cls()
        ref.origin = str(val.get("origin", "input"))
        ref.code = str(val.get("code", "payload_invalid"))
        ref.message = str(val.get("message", "refused"))
        return ref

    with linker.root() as root:
        with root.add_instance(HOST_INTERFACE) as host_inst:
            host_inst.add_func("waiting", lambda _store: bridge.waiting())
            host_inst.add_func("report", _report)


def _build_wasmtime_request(request: Mapping[str, Any], record_cls: Any) -> Any:
    raw_val = request.get("value")
    f64_val = float(raw_val) if raw_val is not None else None
    grounds_raw = request.get("grounds") or ()
    if record_cls is None:
        return {
            "id": request["id"],
            "revision": int(request["revision"]),
            "key": request["key"],
            "value": f64_val,
            "grounds": [
                {
                    "name": g["name"],
                    "value": float(g["value"]) if g.get("value") is not None else None,
                    "note": g.get("note"),
                }
                for g in grounds_raw
            ],
        }
    grounds = []
    for g in grounds_raw:
        gr = record_cls()
        gr.name = str(g["name"])
        gr.value = float(g["value"]) if g.get("value") is not None else None
        gr.note = str(g["note"]) if g.get("note") is not None else None
        grounds.append(gr)
    rec = record_cls()
    rec.id = str(request["id"])
    rec.revision = int(request["revision"])
    rec.key = str(request["key"])
    rec.value = f64_val
    rec.grounds = grounds
    return rec


def _run_wasmtime_in_child(
    engine_mod: Any,
    component_bytes: bytes,
    mode: str,
    request: Dict[str, Any],
    bridge: _ChildHostBridge,
    grant: Dict[str, Any],
    timeout_s: float,
) -> None:
    # Engine adapter protocol (for test engines or alternative bindings).
    run_component = getattr(engine_mod, "run_component", None)
    if callable(run_component):
        run_component(component_bytes, mode, request, bridge, grant)
        return

    config = engine_mod.Config()
    config.epoch_interruption = True
    if hasattr(config, "wasm_component_model"):
        config.wasm_component_model = True
    engine = engine_mod.Engine(config)
    store = engine_mod.Store(engine)
    if hasattr(store, "set_limits"):
        # Wasmtime limits each memory's size, so the try gets one memory:
        # memory_mb then holds for the whole try (D119).
        store.set_limits(
            memory_size=int(grant.get("memory_mb", DEFAULT_MEMORY_MB)) * 1024 * 1024,
            instances=64,
            memories=1,
            tables=16,
        )
    if hasattr(store, "set_epoch_deadline"):
        store.set_epoch_deadline(1)

    if hasattr(engine_mod, "WasiConfig") and hasattr(store, "set_wasi"):
        wasi = engine_mod.WasiConfig()
        # Deny by default: empty argv, empty env, zero preopened host directories.
        wasi.argv = []
        wasi.env = []
        store.set_wasi(wasi)

    comp_ns = engine_mod.component
    record_cls = getattr(comp_ns, "Record", None)
    linker = comp_ns.Linker(engine)
    _link_wasmtime_host(linker, bridge, record_cls=record_cls)
    component = comp_ns.Component(engine, component_bytes)

    stop_ticker = threading.Event()

    def epoch_ticker() -> None:
        if not stop_ticker.wait(timeout=max(0.05, timeout_s)):
            try:
                engine.increment_epoch()
            except BaseException:  # noqa: BLE001
                pass

    ticker = threading.Thread(target=epoch_ticker, name="caveat-wasmtime-epoch", daemon=True)
    ticker.start()
    try:
        instance = linker.instantiate(store, component)
        fn = instance.get_func(store, mode)
        if fn is None:
            raise RuntimeError(f"component does not export {mode}")
        wit_req = _build_wasmtime_request(request, record_cls)
        outcome = fn(store, wit_req)
        if hasattr(fn, "post_return"):
            fn.post_return(store)
        if isinstance(outcome, str):
            raise RuntimeError(outcome)
    finally:
        stop_ticker.set()
        if hasattr(store, "close"):
            try:
                store.close()
            except BaseException:  # noqa: BLE001
                pass


def _import_engine_module(name: str) -> Any:
    module = importlib.import_module(name)
    if name == "wasmtime":
        # Wasmtime does not expose its component API until this submodule loads.
        importlib.import_module("wasmtime.component")
    return module


def _child_main() -> int:
    """Entry point executed inside the isolated child process (``python -m caveat_lang._box``)."""
    line = sys.stdin.readline()
    if not line:
        return 1
    try:
        start = json.loads(line)
        if not isinstance(start, dict) or start.get("op") != "start":
            raise ValueError("expected start frame")
        engine_module_name = str(start["engine_module"])
        extra_paths = start.get("extra_sys_path") or []
        for entry in extra_paths:
            if isinstance(entry, str) and entry and entry not in sys.path:
                sys.path.insert(0, entry)
        engine_mod = _import_engine_module(engine_module_name)
        component_bytes = base64.b64decode(start["component_b64"])
        mode = str(start["mode"])
        request = dict(start["request"])
        grant = dict(start["grant"])
        max_report_bytes = int(start["max_report_bytes"])
        timeout_s = float(start.get("timeout", 30.0))

        bridge = _ChildHostBridge(grant, max_report_bytes)
        _run_wasmtime_in_child(engine_mod, component_bytes, mode, request, bridge, grant, timeout_s)
        sys.stdout.write(json.dumps({"op": "done", "ok": True}, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return 0
    except BaseException as error:  # noqa: BLE001
        try:
            sys.stdout.write(
                json.dumps({"op": "done", "ok": False, "error": str(error)}, separators=(",", ":")) + "\n"
            )
            sys.stdout.flush()
        except BaseException:  # noqa: BLE001
            pass
        return 1


# ------------------------------------------------------------------ Parent-side child process runner


def _clean_child_env(extra_pythonpath: Sequence[str] = ()) -> Dict[str, str]:
    pkg_parent = str(pathlib.Path(__file__).resolve().parent.parent)
    entries = [pkg_parent]
    for item in extra_pythonpath:
        if item and item not in entries:
            entries.append(item)
    env: Dict[str, str] = {
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
        "PYTHONPATH": os.pathsep.join(entries),
    }
    if sys.platform == "win32":
        system_root = os.environ.get("SYSTEMROOT")
        # Wasmtime uses platform.machine() to select its native Windows DLL.
        # Only copy known architecture labels, not the surrounding environment.
        architecture = os.environ.get("PROCESSOR_ARCHITECTURE", "").upper()
        if architecture in {"AMD64", "ARM64"}:
            env["PROCESSOR_ARCHITECTURE"] = architecture
        if system_root:
            env["SYSTEMROOT"] = system_root
    return env


def _kill_process(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=0.15)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=1.0)
    except subprocess.TimeoutExpired:
        pass


def _handle_parent_rpc(
    msg: Dict[str, Any],
    *,
    hooks: Mapping[str, Any],
    grant: NormalizedBoxGrant,
    resolved_dirs: Tuple[ResolvedDirGrant, ...],
    open_fds: Dict[int, Tuple[int, str]],
    next_fd_box: List[int],
    try_cancel: threading.Event,
    lookup_fn: Optional[Callable[[str], Sequence[Any]]],
    http_timeout: float,
) -> Dict[str, Any]:
    op = msg.get("op")
    if op == "waiting":
        return {"waiting": bool(hooks["waiting"]())}

    if op == "report":
        event = msg.get("event")
        payload_json = msg.get("payload_json")
        if not isinstance(event, str) or not isinstance(payload_json, str):
            return {
                "tag": "refused",
                "val": {"origin": "input", "code": "payload_invalid", "message": "report arguments must be strings"},
            }
        try:
            parsed = json.loads(payload_json)
        except ValueError:
            return {
                "tag": "refused",
                "val": {"origin": "input", "code": "payload_invalid", "message": "payload-json is not valid JSON"},
            }
        if not isinstance(parsed, dict):
            return {
                "tag": "refused",
                "val": {"origin": "input", "code": "payload_invalid", "message": "payload-json must be a JSON object"},
            }
        res = hooks["report"](event, parsed)
        if res.get("accepted"):
            return {"tag": "accepted"}
        if res.get("handled") and isinstance(res.get("rejection"), Mapping):
            rej = res["rejection"]
            return {
                "tag": "refused",
                "val": {
                    "origin": str(rej.get("origin", "input")),
                    "code": str(rej.get("code", "payload_invalid")),
                    "message": str(rej.get("message", "refused")),
                },
            }
        err = res.get("error") if isinstance(res.get("error"), Mapping) else {}
        return {
            "tag": "refused",
            "val": {
                "origin": "input",
                "code": str(err.get("kind", "closed")),
                "message": str(err.get("message", "report failed")),
            },
        }

    if op == "http_request":
        try:
            body_bytes = base64.b64decode(str(msg.get("body_b64") or ""))
        except BaseException:  # noqa: BLE001
            return {"ok": False, "error_tag": "HTTP-request-body-size"}
        outcome = execute_granted_http(
            {
                "method": msg.get("method"),
                "url": msg.get("url"),
                "headers": msg.get("headers") or (),
                "body": body_bytes,
            },
            grant,
            cancel_event=try_cancel,
            lookup_fn=lookup_fn,
            timeout=http_timeout,
        )
        if not outcome.get("ok"):
            return {"ok": False, "error_tag": outcome.get("error_tag", "HTTP-request-denied")}
        return {
            "ok": True,
            "status": outcome["status"],
            "headers": outcome["headers"],
            "body_b64": base64.b64encode(outcome["body"]).decode("ascii"),
        }

    if op == "fs_stat":
        idx = msg.get("dir_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            return {"ok": False, "error_code": "bad-descriptor"}
        ok, target, _ = _resolve_confined_path(resolved_dirs[idx].real_path, msg.get("rel_path", ""))
        if not ok:
            return {"ok": False, "error_code": target}
        try:
            st = os.stat(target)
            is_dir = os.path.isdir(target)
            return {"ok": True, "type": "directory" if is_dir else "regular-file", "size": int(st.st_size)}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    if op == "fs_readdir":
        idx = msg.get("dir_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            return {"ok": False, "error_code": "bad-descriptor"}
        ok, target, _ = _resolve_confined_path(resolved_dirs[idx].real_path, msg.get("rel_path", ""))
        if not ok:
            return {"ok": False, "error_code": target}
        try:
            names = sorted(os.listdir(target))
            entries = []
            for name in names:
                full = os.path.join(target, name)
                if os.path.islink(full):
                    kind = "symbolic-link"
                elif os.path.isdir(full):
                    kind = "directory"
                else:
                    kind = "regular-file"
                entries.append({"name": name, "type": kind})
            return {"ok": True, "entries": entries}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    if op == "fs_open":
        idx = msg.get("dir_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        wants_write = bool(msg.get("write") or msg.get("create") or msg.get("truncate") or msg.get("exclusive"))
        if wants_write and d.mode != "rw":
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(
            d.real_path, msg.get("rel_path", ""), allow_missing_leaf=bool(msg.get("create"))
        )
        if not ok:
            return {"ok": False, "error_code": target}
        if msg.get("directory"):
            if not os.path.exists(target):
                return {"ok": False, "error_code": "no-entry"}
            if not os.path.isdir(target):
                return {"ok": False, "error_code": "not-directory"}
            return {"ok": True, "is_dir": True, "fd": None}
        if len(open_fds) >= _MAX_OPEN_FILES_PER_TRY:
            return {"ok": False, "error_code": "too-many-links"}
        flags = os.O_RDWR if wants_write else os.O_RDONLY
        if msg.get("create"):
            flags |= os.O_CREAT
        if msg.get("exclusive"):
            flags |= os.O_EXCL
        if msg.get("truncate"):
            flags |= os.O_TRUNC
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            raw_fd = os.open(target, flags, 0o600)
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}
        handle_id = next_fd_box[0]
        next_fd_box[0] += 1
        open_fds[handle_id] = (raw_fd, d.mode)
        return {"ok": True, "is_dir": False, "fd": handle_id}

    if op == "fs_read":
        handle_id = msg.get("fd")
        item = open_fds.get(handle_id) if isinstance(handle_id, int) else None
        if item is None:
            return {"ok": False, "error_code": "bad-descriptor"}
        raw_fd, _ = item
        length = max(0, min(int(msg.get("length", 65536)), _MAX_READ_CHUNK_BYTES))
        offset = max(0, int(msg.get("offset", 0)))
        try:
            os.lseek(raw_fd, offset, os.SEEK_SET)
            chunk = os.read(raw_fd, length)
            return {"ok": True, "eof": len(chunk) == 0, "bytes_b64": base64.b64encode(chunk).decode("ascii")}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    if op == "fs_write":
        handle_id = msg.get("fd")
        item = open_fds.get(handle_id) if isinstance(handle_id, int) else None
        if item is None:
            return {"ok": False, "error_code": "bad-descriptor"}
        raw_fd, mode = item
        if mode != "rw":
            return {"ok": False, "error_code": "read-only"}
        raw_bytes = base64.b64decode(str(msg.get("bytes_b64") or ""))
        if len(raw_bytes) > _MAX_WRITE_CHUNK_BYTES:
            return {"ok": False, "error_code": "file-too-large"}
        offset = max(0, int(msg.get("offset", 0)))
        try:
            os.lseek(raw_fd, offset, os.SEEK_SET)
            written = os.write(raw_fd, raw_bytes)
            return {"ok": True, "written": int(written)}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    if op == "fs_close":
        handle_id = msg.get("fd")
        if isinstance(handle_id, int) and handle_id in open_fds:
            raw_fd, _ = open_fds.pop(handle_id)
            try:
                os.close(raw_fd)
            except OSError:
                pass
        return {"ok": True}

    if op == "fs_mkdir":
        idx = msg.get("dir_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        if d.mode != "rw":
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(d.real_path, msg.get("rel_path", ""), allow_missing_leaf=True)
        if not ok:
            return {"ok": False, "error_code": target}
        try:
            os.mkdir(target)
            return {"ok": True}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    if op == "fs_unlink":
        idx = msg.get("dir_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        if d.mode != "rw":
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(d.real_path, msg.get("rel_path", ""))
        if not ok:
            return {"ok": False, "error_code": target}
        try:
            os.unlink(target)
            return {"ok": True}
        except OSError as error:
            return {"ok": False, "error_code": _map_fs_error(error)}

    return {"ok": False, "error_code": "unsupported"}


# ------------------------------------------------------------------ Public TaskBox factory


class _PreparedPythonBoxTask:
    def __init__(
        self,
        *,
        agent: str,
        answers: str,
        component_bytes: bytes,
        inspection: Any,
        grant: NormalizedBoxGrant,
        resolved_dirs: Tuple[ResolvedDirGrant, ...],
        engine_module_name: str,
        extra_sys_path: Tuple[str, ...],
        max_report_bytes: int,
        lookup_fn: Optional[Callable[[str], Sequence[Any]]],
    ) -> None:
        self.agent = agent
        self.answers = answers
        self.inspection = inspection
        self.grant = grant
        self._component_b64 = base64.b64encode(component_bytes).decode("ascii")
        self._resolved_dirs = resolved_dirs
        self._engine_module_name = engine_module_name
        self._extra_sys_path = extra_sys_path
        self._max_report_bytes = max_report_bytes
        self._lookup_fn = lookup_fn

    def _run_boxed(self, mode: str, request: Mapping[str, Any], hooks: Mapping[str, Any]) -> None:
        signal_event: threading.Event = hooks["signal"]
        if signal_event.is_set():
            return

        timeout_s = float(hooks.get("timeout", 30.0))
        try_cancel = threading.Event()
        open_fds: Dict[int, Tuple[int, str]] = {}
        next_fd_box = [1]

        proc = subprocess.Popen(
            [sys.executable, "-m", "caveat_lang._box"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_clean_child_env(self._extra_sys_path),
        )

        finished = threading.Event()

        def watch_abort() -> None:
            while not finished.is_set():
                if signal_event.wait(timeout=0.02):
                    try_cancel.set()
                    _kill_process(proc)
                    return

        watcher = threading.Thread(target=watch_abort, name=f"caveat-box-abort-{self.agent}", daemon=True)
        watcher.start()

        try:
            assert proc.stdin is not None and proc.stdout is not None
            child_grant = {
                "http": [o.origin for o in self.grant.http],
                "dirs": [{"guest": d.guest, "mode": d.mode} for d in self._resolved_dirs],
                "clock": self.grant.clock,
                "random": self.grant.random,
                "memory_mb": self.grant.memory_mb,
                "max_http_bytes": self.grant.max_http_bytes,
                "allow_loopback_http": self.grant.allow_loopback_http,
            }
            start_frame = {
                "op": "start",
                "engine_module": self._engine_module_name,
                "extra_sys_path": list(self._extra_sys_path),
                "component_b64": self._component_b64,
                "mode": mode,
                "request": {
                    "id": request["id"],
                    "revision": int(request["revision"]),
                    "key": request["key"],
                    "value": request["value"],
                    "grounds": list(request.get("grounds") or ()),
                },
                "grant": child_grant,
                "max_report_bytes": self._max_report_bytes,
                "timeout": timeout_s,
            }
            proc.stdin.write((json.dumps(start_frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()

            while True:
                if signal_event.is_set() or try_cancel.is_set():
                    break
                raw_line = proc.stdout.readline()
                if not raw_line:
                    break
                try:
                    msg = json.loads(raw_line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    break
                if not isinstance(msg, dict):
                    break
                if msg.get("op") == "done":
                    break
                reply = _handle_parent_rpc(
                    msg,
                    hooks=hooks,
                    grant=self.grant,
                    resolved_dirs=self._resolved_dirs,
                    open_fds=open_fds,
                    next_fd_box=next_fd_box,
                    try_cancel=try_cancel,
                    lookup_fn=self._lookup_fn,
                    http_timeout=timeout_s,
                )
                if signal_event.is_set() or try_cancel.is_set():
                    break
                try:
                    proc.stdin.write((json.dumps(reply, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))
                    proc.stdin.flush()
                except OSError:
                    break
        except OSError:
            pass
        finally:
            finished.set()
            try_cancel.set()
            _kill_process(proc)
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass
            for raw_fd, _ in list(open_fds.values()):
                try:
                    os.close(raw_fd)
                except OSError:
                    pass
            open_fds.clear()
            if watcher.is_alive():
                watcher.join(timeout=1.0)

    def run_perform(self, request: Mapping[str, Any], hooks: Mapping[str, Any]) -> None:
        self._run_boxed("perform", request, hooks)

    def run_lookup(self, request: Mapping[str, Any], hooks: Mapping[str, Any]) -> None:
        self._run_boxed("lookup", request, hooks)

    def dispose(self) -> None:
        return None


def _prevalidate_with_wasmtime(wasmtime_mod: Any, component_bytes: bytes, timeout_s: float) -> None:
    """Validate/prepare component with caller's wasmtime module under ``prepare_timeout``."""
    # Engine adapter protocol skips raw wasmtime compilation if it supplies its own validator.
    validate_fn = getattr(wasmtime_mod, "validate_component", None)
    if callable(validate_fn):
        err_box: List[Optional[BaseException]] = [None]
        done = threading.Event()

        def worker() -> None:
            try:
                validate_fn(component_bytes)
            except BaseException as error:  # noqa: BLE001
                err_box[0] = error
            finally:
                done.set()

        t = threading.Thread(target=worker, name="caveat-box-prepare", daemon=True)
        t.start()
        if not done.wait(timeout=timeout_s):
            raise RunnerError("config", f"preparing component timed out after {timeout_s}s")
        if err_box[0] is not None:
            if isinstance(err_box[0], RunnerError):
                raise err_box[0]
            raise RunnerError("config", f"failed to prepare component: {err_box[0]}")
        return

    if callable(getattr(wasmtime_mod, "run_component", None)):
        return

    err_box2: List[Optional[BaseException]] = [None]
    done2 = threading.Event()

    def build_worker() -> None:
        try:
            cfg = wasmtime_mod.Config()
            cfg.epoch_interruption = True
            if hasattr(cfg, "wasm_component_model"):
                cfg.wasm_component_model = True
            eng = wasmtime_mod.Engine(cfg)
            wasmtime_mod.component.Component(eng, component_bytes)
        except BaseException as error:  # noqa: BLE001
            err_box2[0] = error
        finally:
            done2.set()

    t2 = threading.Thread(target=build_worker, name="caveat-wasmtime-prepare", daemon=True)
    t2.start()
    if not done2.wait(timeout=timeout_s):
        raise RunnerError("config", f"preparing component timed out after {timeout_s}s")
    if err_box2[0] is not None:
        if isinstance(err_box2[0], RunnerError):
            raise err_box2[0]
        raise RunnerError("config", f"wasmtime rejected component: {err_box2[0]}")


class _WasmtimeBox:
    engine = "wasmtime"

    def __init__(
        self,
        *,
        wasmtime_module: Any,
        engine_module_name: str,
        extra_sys_path: Tuple[str, ...],
        max_component_bytes: int,
        max_report_bytes: int,
        prepare_timeout: float,
        lookup_fn: Optional[Callable[[str], Sequence[Any]]],
    ) -> None:
        self._wasmtime_module = wasmtime_module
        self._engine_module_name = engine_module_name
        self._extra_sys_path = extra_sys_path
        self._max_component_bytes = max_component_bytes
        self._max_report_bytes = max_report_bytes
        self._prepare_timeout = prepare_timeout
        self._lookup_fn = lookup_fn

    def prepare_task(
        self,
        *,
        agent: str,
        answers: str,
        component: Union[str, os.PathLike[str], bytes, bytearray, memoryview],
        grant: Optional[Mapping[str, Any]] = None,
        protected_paths: Optional[Mapping[str, Any]] = None,
    ) -> _PreparedPythonBoxTask:
        component_paths: List[str] = [str(p) for p in ((protected_paths or {}).get("components") or ())]
        if isinstance(component, (str, os.PathLike)):
            comp_str = os.fspath(component)
            if not comp_str.strip():
                raise RunnerError("config", f"task {agent} component path must be a non-empty path")
            p = pathlib.Path(comp_str)
            try:
                st = p.stat()
            except OSError as error:
                raise RunnerError("config", f"cannot read component {comp_str}: {error}") from None
            if not p.is_file():
                raise RunnerError("config", f"component {comp_str} is not a regular file")
            if st.st_size > self._max_component_bytes:
                raise RunnerError(
                    "config",
                    f"component {comp_str} ({st.st_size} bytes) exceeds max_component_bytes ({self._max_component_bytes} bytes)",
                )
            try:
                raw_bytes = p.read_bytes()
            except OSError as error:
                raise RunnerError("config", f"cannot read component {comp_str}: {error}") from None
            component_paths.append(comp_str)
        elif isinstance(component, (bytes, bytearray, memoryview)):
            raw_bytes = bytes(component)
        else:
            raise RunnerError("config", f"task {agent} component must be a .wasm path or bytes")

        # 1. Inspect component header, imports and exports BEFORE calling wasmtime.
        inspection = validate_task_component(raw_bytes, max_component_bytes=self._max_component_bytes)

        # 1b. Wasmtime itself is given only Caveat's host interface (D117). A
        # component that imports a WASI interface would pass startup and then
        # fail every try, so it is refused here. An engine adapter that
        # supplies run_component provides its own host and is not limited.
        if not callable(getattr(self._wasmtime_module, "run_component", None)):
            wasi_imports = [
                imp.name for imp in inspection.imports if imp.kind == "instance" and imp.name != HOST_INTERFACE
            ]
            if wasi_imports:
                named = ", ".join(wasi_imports[:3])
                if len(wasi_imports) > 3:
                    named += f" and {len(wasi_imports) - 3} more"
                raise RunnerError(
                    "config",
                    f"task {agent} component imports {named}; the Python box gives a component "
                    f"only {HOST_INTERFACE}, not WASI files, clocks, random numbers or web calls, "
                    "so run this task with the Node runner (caveat run)",
                )

        # 2. Validate grant shape, origins and protected-path exclusions.
        normalized_grant = normalize_grant(grant)
        merged_protected = dict(protected_paths or {})
        merged_protected["components"] = component_paths
        resolved_dirs = validate_protected_dirs(normalized_grant.dirs, merged_protected)

        # 3. Validate/prepare with the caller's engine under startup timeout.
        _prevalidate_with_wasmtime(self._wasmtime_module, raw_bytes, self._prepare_timeout)

        return _PreparedPythonBoxTask(
            agent=agent,
            answers=answers,
            component_bytes=raw_bytes,
            inspection=inspection,
            grant=normalized_grant,
            resolved_dirs=resolved_dirs,
            engine_module_name=self._engine_module_name,
            extra_sys_path=self._extra_sys_path,
            max_report_bytes=self._max_report_bytes,
            lookup_fn=self._lookup_fn,
        )


def _validate_engine_module(wasmtime_module: Any) -> Tuple[str, Tuple[str, ...]]:
    if wasmtime_module is None:
        raise RunnerError(
            "config",
            "create_wasmtime_box requires a caller-supplied wasmtime module (pip install wasmtime)",
        )
    if getattr(wasmtime_module, "__name__", None) == "wasmtime" and not hasattr(wasmtime_module, "component"):
        try:
            _import_engine_module("wasmtime")
        except ImportError:
            pass  # The engine capability check below provides the configuration error.
    has_adapter = callable(getattr(wasmtime_module, "run_component", None))
    comp_ns = getattr(wasmtime_module, "component", None)
    has_wasmtime = (
        callable(getattr(wasmtime_module, "Config", None))
        and callable(getattr(wasmtime_module, "Engine", None))
        and callable(getattr(wasmtime_module, "Store", None))
        and comp_ns is not None
        and hasattr(comp_ns, "Component")
        and hasattr(comp_ns, "Linker")
    )
    if not has_adapter and not has_wasmtime:
        raise RunnerError(
            "config",
            "wasmtime_module must expose Config, Engine, Store and component.{Component, Linker}",
        )
    mod_name = getattr(wasmtime_module, "__name__", None)
    if not isinstance(mod_name, str) or not mod_name:
        raise RunnerError("config", "wasmtime_module must have an importable __name__")
    extra_paths: List[str] = []
    mod_file = getattr(wasmtime_module, "__file__", None)
    if isinstance(mod_file, str) and mod_file:
        p = pathlib.Path(mod_file).resolve()
        parent = p.parent.parent if p.name == "__init__.py" else p.parent
        extra_paths.append(str(parent))
    return mod_name, tuple(extra_paths)


def create_wasmtime_box(
    wasmtime_module: Any,
    *,
    max_component_bytes: int = DEFAULT_MAX_COMPONENT_BYTES,
    max_report_bytes: int = DEFAULT_MAX_REPORT_BYTES,
    prepare_timeout: float = DEFAULT_PREPARE_TIMEOUT_S,
    lookup_fn: Optional[Callable[[str], Sequence[Any]]] = None,
) -> _WasmtimeBox:
    """Create a Step 3 capability-boxed WebAssembly task engine for Python.

    ``caveat-lang`` itself carries zero PyPI dependencies; callers install
    ``wasmtime`` in their own environment and pass the imported module here.
    """
    mod_name, extra_paths = _validate_engine_module(wasmtime_module)
    if isinstance(max_component_bytes, bool) or not isinstance(max_component_bytes, int) or max_component_bytes < 8:
        raise RunnerError("config", "max_component_bytes must be an integer >= 8")
    if isinstance(max_report_bytes, bool) or not isinstance(max_report_bytes, int) or max_report_bytes < 64:
        raise RunnerError("config", "max_report_bytes must be an integer >= 64")
    if (
        isinstance(prepare_timeout, bool)
        or not isinstance(prepare_timeout, (int, float))
        or not math.isfinite(prepare_timeout)
        or prepare_timeout <= 0
    ):
        raise RunnerError("config", "prepare_timeout must be a positive finite number")
    if lookup_fn is not None and not callable(lookup_fn):
        raise RunnerError("config", "lookup_fn must be callable")
    return _WasmtimeBox(
        wasmtime_module=wasmtime_module,
        engine_module_name=mod_name,
        extra_sys_path=extra_paths,
        max_component_bytes=max_component_bytes,
        max_report_bytes=max_report_bytes,
        prepare_timeout=float(prepare_timeout),
        lookup_fn=lookup_fn,
    )


def load_default_wasmtime_box() -> _WasmtimeBox:
    """Import ``wasmtime`` on demand for CLI boxed tasks, or fail with ``RunnerError('config', ...)``."""
    try:
        mod = _import_engine_module("wasmtime")
    except ImportError:
        raise RunnerError(
            "config",
            "boxed WebAssembly component tasks require wasmtime; install it in your environment (pip install wasmtime)",
        ) from None
    return create_wasmtime_box(mod)


if __name__ == "__main__":
    raise SystemExit(_child_main())
