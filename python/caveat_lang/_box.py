"""Python capability-boxed WebAssembly task engine (Step 3, from 1.7.0).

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
import hashlib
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
import stat as stat_module
import subprocess
import sys
import threading
import time
import urllib.parse
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Tuple, Union, cast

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
from ._box_wasi import WasiHost, engine_supports_wasi

_CASE_INSENSITIVE_FS = sys.platform in ("win32", "darwin")
_MAX_OPEN_FILES_PER_TRY = 64
_MAX_WRITE_CHUNK_BYTES = 1024 * 1024
_MAX_READ_CHUNK_BYTES = 196608
_HTTP_METHOD_RE = re.compile(r"^[A-Z][A-Z0-9_-]{0,15}$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_DRIVE_PREFIX_RE = re.compile(r"^[a-zA-Z]:")
_CRLF_OR_NUL_RE = re.compile(r"[\r\n\x00]")
# A request target the box sends: a path of printable ASCII (D132).
_REQUEST_TARGET_RE = re.compile(r"/[\x21-\x7e]*")
TRY_VERIFY_SCHEMA = "caveat-try-verify/0.1"
_TRY_INPUTS_SCHEMA = "caveat-try-inputs/0.1"
_HEX_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
_EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
_STRICT_BASE64_RE = re.compile(r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")
_LINE_SPLIT_RE = re.compile(r"\r?\n")
_MAX_TRY_INPUT_LINE_BYTES = 1024 * 1024
_MAX_RECORDED_ERROR_BYTES = 1024
_MAX_TRY_ERROR_BYTES = 4096
_MAX_RAW_ERROR_CHARS = 32_768
_TRY_ERROR_MESSAGES: Dict[str, str] = {
    "task_error": "boxed task failed",
    "box_stopped": "boxed task stopped unexpectedly",
    "box_protocol_error": "boxed task returned a malformed host message",
    "box_aborted": "boxed task was aborted",
    "box_error": "boxed task worker failed",
}
_VALID_TRY_ERROR_CODES = frozenset(_TRY_ERROR_MESSAGES)


class _BoxTryError(RuntimeError):
    """RuntimeError carrying a closed structural error code for try-inputs.jsonl."""

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self._caveat_try_error_code = code


_MAX_SAFE_INT = (1 << 53) - 1
_VALID_TRY_OUTCOMES = frozenset(("returned", "error", "timed_out", "closed"))
_VALID_TRY_OPS = frozenset((
    "waiting",
    "report",
    "clock_wall",
    "clock_monotonic",
    "random_bytes",
    "insecure_seed",
    "http",
    "fs_stat",
    "fs_readdir",
    "fs_open",
    "fs_read",
    "fs_write",
    "fs_close",
    "fs_mkdir",
    "fs_unlink",
))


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


def child_code_dirs(extra_sys_path: Sequence[str] = ()) -> Tuple[Tuple[str, str], ...]:
    """The folders the box's child process loads Python code from, with labels.

    Each try starts a fresh child, which imports Caveat, the engine and the
    standard library again, and reads the installation's ``.pth`` files. A task
    that could write in one of these folders could change the code the next
    try runs, so read-write grants may not overlap them (D121).
    """
    candidates: List[Tuple[str, str]] = [
        ("the folder Python loads Caveat from", str(pathlib.Path(__file__).resolve().parent.parent))
    ]
    for item in extra_sys_path:
        if item:
            candidates.append(("the folder Python loads the engine from", item))
    candidates.append(("the Python standard library", os.path.dirname(os.__file__)))
    for prefix in (sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix):
        if prefix:
            candidates.append(("the Python installation", prefix))
    found: List[Tuple[str, str]] = []
    seen: List[str] = []
    for label, raw in candidates:
        canonical = _canonical_path(raw)
        # A filesystem root would refuse every folder; Caveat's own folder,
        # protected for every grant, already refuses a grant of the root.
        if os.path.dirname(canonical) == canonical or canonical in seen:
            continue
        seen.append(canonical)
        found.append((label, canonical))
    return tuple(found)


def validate_protected_dirs(
    dirs: Sequence[NormalizedDirGrant],
    protected_paths: Optional[Mapping[str, Any]] = None,
    *,
    read_write_protected: Sequence[Tuple[str, str]] = (),
) -> Tuple[ResolvedDirGrant, ...]:
    """Resolve ``realpath`` on every ``grant.dirs`` entry and refuse any overlap
    with the store, program, tasks module, components, or the Caveat package.

    A read-write entry may also not overlap ``read_write_protected``, labelled
    canonical paths such as ``child_code_dirs()``.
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
        if entry.mode == "rw":
            for label, prot_path in read_write_protected:
                if paths_overlap(real_dir, prot_path, case_insensitive=_CASE_INSENSITIVE_FS):
                    raise RunnerError(
                        "config",
                        f"grant.dirs path {entry.path} ({real_dir}) is read-write and overlaps {label} "
                        f"({prot_path}), where each try's box process loads its code, and is refused",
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


def _resolve_stat_target(root_real: str, rel_path: Any, no_follow: bool) -> Tuple[bool, str, bool]:
    """The path ``fs_stat`` examines, as Node's ``resolveStatTarget``.

    Without ``no_follow`` every segment is followed and must stay inside
    ``root_real``. With it, the last segment is examined itself: its parent
    must resolve inside ``root_real``, and a symbolic link there is reported
    as a link, whatever it points at (D118). wasi-libc reads every directory
    entry this way. The third value says whether to examine without following.
    """
    if not no_follow:
        ok, target, _ = _resolve_confined_path(root_real, rel_path)
        return ok, target, False
    parts = _split_clean_relative(rel_path)
    if parts is None:
        return False, "not-permitted", False
    if not parts:
        return True, root_real, False
    ok, parent, _ = _resolve_confined_path(root_real, "/".join(parts[:-1]))
    if not ok:
        return False, parent, False
    return True, os.path.join(parent, parts[-1]), True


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
            return {"ok": False, "error_tag": "destination-IP-prohibited"}
        pinned_ip = allowed.hostname
        pinned_family = int(socket.AF_INET6 if ":" in pinned_ip else socket.AF_INET)
    else:
        literal_family = _is_ip_literal(allowed.hostname)
        if literal_family is not None:
            if is_blocked_ip(allowed.hostname) and not (
                grant.allow_loopback_http and is_loopback_ip(allowed.hostname)
            ):
                return {"ok": False, "error_tag": "destination-IP-prohibited"}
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
                    return {"ok": False, "error_tag": "destination-IP-prohibited"}
                normalized_addrs.append((addr, fam))
            pinned_ip, pinned_family = normalized_addrs[0]

    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "error_tag": "connection-terminated"}

    # The box sends the request target as the task set it (D132); without
    # one, the URL's own path and query are used.
    path_with_query = parsed.path or "/"
    if parsed.query:
        path_with_query = f"{path_with_query}?{parsed.query}"
    if request.get("path") is not None:
        path_with_query = str(request.get("path"))
        if not _REQUEST_TARGET_RE.fullmatch(path_with_query):
            return {"ok": False, "error_tag": "HTTP-request-URI-invalid"}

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


_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_SENSITIVE_HEADER_RE = re.compile(
    r"(?:^|[-_])(?:auth(?:enticate|orization)?|cookie|token|secret|pass(?:word|wd|phrase)?|pwd"
    r"|credential|signature|session|api[-_]?key|apikey|access[-_]?key|private[-_]?key"
    r"|client[-_]?key|secret[-_]?key|signing[-_]?key|subscription[-_]?key)(?:$|[-_])",
    re.IGNORECASE,
)
_SENSITIVE_QUERY_PARAM_RE = re.compile(
    r"(?:^|[-_.])(?:key|sig|sid|jwt|pwd|bearer|cookie|auth(?:enticate|orization)?|token|secret"
    r"|pass(?:word|wd|phrase)?|credential|signature|session|api[-_.]?key|apikey"
    r"|access[-_.]?key|private[-_.]?key|client[-_.]?key)(?:$|[-_.])",
    re.IGNORECASE,
)
_URL_USERINFO_RE = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*://)([^/?#@]+)@")
_URL_IN_TEXT_RE = re.compile(r"""[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"'<>()[\]{}]+""")
_TRAILING_URL_PUNCT_RE = re.compile(r"[.,;:]+$")
_CONTROL_RUN_RE = re.compile(r"[\x00-\x1f\x7f]+")
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
_LEADING_TRIM_RE = re.compile(r"^[\s\x00-\x1f\x7f]+")
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")
_PATH_BEFORE_RE = re.compile(r"""^[\s:'",({[<=/\\]$""")
_PATH_AFTER_RE = re.compile(r"""^[\s/\\:'",;)}\]>?#]$""")
_ASSIGNMENT_KEY_RE = re.compile(r"""(?<![A-Za-z0-9_.-])(["']?)([A-Za-z][A-Za-z0-9_.-]{0,63})\1\s*[:=]\s*""")
# The raw-message cap can cut off a closing quote. Still redact to the end.
_ASSIGNMENT_VALUE_RE = re.compile(
    r"""(?:(?:Bearer|Basic|Digest)[ \t]+)?("(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s,;'"<>()[\]}]+)""",
    re.IGNORECASE,
)
_BEARER_TOKEN_RE = re.compile(r"\b(Bearer)([ \t]+)[A-Za-z0-9\-._~+/=]+", re.IGNORECASE)


def _split_camel(text: str) -> str:
    return _CAMEL_BOUNDARY_RE.sub(r"\1_\2", text)


def _redact_assignments(text: str) -> str:
    # Only consume a value after a sensitive key. Otherwise a prefix such as
    # "Error:" swallows the next assignment in "Error: token=...".
    out: List[str] = []
    start = 0
    for key in _ASSIGNMENT_KEY_RE.finditer(text):
        if key.start() < start or not _SENSITIVE_HEADER_RE.search(_split_camel(key.group(2)).replace(".", "_")):
            continue
        match = _ASSIGNMENT_VALUE_RE.match(text, key.end())
        if not match:
            continue
        value = match.group(1)
        quote = value[0] if value[0] in ("'", '"') else ""
        out.append(text[start : match.start(1)] + quote + "[REDACTED]" + quote)
        start = match.end()
    out.append(text[start:])
    return "".join(out)


def _redact_query_pairs(raw: str) -> str:
    parts: List[str] = []
    for segment in raw.split("&"):
        eq = segment.find("=")
        if eq <= 0:
            parts.append(segment)
            continue
        raw_name = segment[:eq]
        try:
            decoded = urllib.parse.unquote_plus(raw_name)
        except Exception:  # noqa: BLE001
            decoded = raw_name
        if _SENSITIVE_QUERY_PARAM_RE.search(_split_camel(decoded)):
            parts.append(f"{raw_name}=[REDACTED]")
        else:
            parts.append(segment)
    return "&".join(parts)


def _recorded_http_url(raw_url: Any, raw_path: Any) -> str:
    base = str(raw_url or "")
    full = base
    if isinstance(raw_path, str) and raw_path:
        full = f"{base[:-1]}{raw_path}" if (base.endswith("/") and raw_path.startswith("/")) else f"{base}{raw_path}"
    full = _URL_USERINFO_RE.sub(r"\1[REDACTED]@", full, count=1)
    hash_idx = full.find("#")
    before_hash = full[:hash_idx] if hash_idx >= 0 else full
    fragment: Optional[str] = full[hash_idx + 1 :] if hash_idx >= 0 else None
    query_idx = before_hash.find("?")
    result = before_hash
    if query_idx >= 0:
        result = f"{before_hash[:query_idx]}?{_redact_query_pairs(before_hash[query_idx + 1 :])}"
    if fragment is not None:
        if "=" in fragment:
            fragment = _redact_query_pairs(fragment)
        result = f"{result}#{fragment}"
    return result


def _redact_headers(headers: Sequence[Any]) -> List[List[str]]:
    result: List[List[str]] = []
    for pair in headers or ():
        name = str(pair[0])
        val = "[REDACTED]" if _SENSITIVE_HEADER_RE.search(_split_camel(name)) else str(pair[1])
        result.append([name, val])
    return result


def _strip_trailing_separators(value: str) -> str:
    end = len(value)
    while end > 1 and value[end - 1] in ("/", "\\"):
        if end == 3 and _WINDOWS_DRIVE_RE.match(value):
            break
        end -= 1
    return value[:end]


def _scrub_host_dirs(text: str, dirs: Sequence[Any]) -> str:
    if not dirs:
        return text
    candidates: List[Tuple[str, str, bool]] = []
    seen: set[str] = set()
    for entry in dirs:
        if entry is None:
            continue
        if isinstance(entry, Mapping):
            guest_val = entry.get("guest")
            host_values = (entry.get("real_path"), entry.get("realPath"), entry.get("path"))
        else:
            guest_val = getattr(entry, "guest", None)
            host_values = (
                getattr(entry, "real_path", None),
                getattr(entry, "realPath", None),
                getattr(entry, "path", None),
            )
        if not isinstance(guest_val, str) or not guest_val:
            continue
        raw_guest = _strip_trailing_separators(guest_val)
        for host_value in host_values:
            if not isinstance(host_value, str) or not host_value:
                continue
            cleaned = _strip_trailing_separators(host_value)
            variants = (cleaned, cleaned.replace("\\", "/")) if "\\" in cleaned else (cleaned,)
            for variant in variants:
                if len(variant) < 2 or variant == raw_guest:
                    continue
                case_insensitive = bool(_WINDOWS_DRIVE_RE.match(variant))
                dedup_key = f"{'i' if case_insensitive else 's'}:{variant.lower() if case_insensitive else variant}"
                if dedup_key in seen:
                    continue
                seen.add(dedup_key)
                candidates.append((variant, raw_guest, case_insensitive))
    if not candidates:
        return text
    candidates.sort(key=lambda item: (-len(item[0]), item[0]))
    out = text
    for needle, guest, case_insensitive in candidates:
        flags = re.IGNORECASE if case_insensitive else 0
        pattern = re.compile(re.escape(needle), flags)

        def _replace(match: re.Match[str], _guest: str = guest, _full: str = out) -> str:
            start, end = match.span()
            before = _full[start - 1] if start > 0 else ""
            after = _full[end] if end < len(_full) else ""
            ok_before = before == "" or bool(_PATH_BEFORE_RE.match(before))
            ok_after = after == "" or bool(_PATH_AFTER_RE.match(after))
            return _guest if (ok_before and ok_after) else match.group(0)

        out = pattern.sub(_replace, out)
    return out


def _truncate_utf8(text: str, max_bytes: int) -> Tuple[str, bool]:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text, False
    return encoded[:max_bytes].decode("utf-8", errors="ignore"), True


def _classify_try_error(error: Any) -> str:
    """Classify a failed boxed try strictly from structural markers.

    Never inspects ``str(error)``, so arbitrary exception text cannot influence
    ``error_code`` or the fixed default ``error`` message.
    """
    if error is not None:
        tagged = getattr(error, "_caveat_try_error_code", None)
        if isinstance(tagged, str) and tagged in _VALID_TRY_ERROR_CODES:
            return tagged
        if isinstance(error, RunnerError) and error.kind == "aborted":
            return "box_aborted"
    return "task_error"


def _format_try_error_record(
    error: Any,
    *,
    include_message: bool = False,
    dirs: Sequence[Any] = (),
) -> Dict[str, Any]:
    """Build ``caveat-try-inputs/0.1`` diagnostic fields for ``outcome == 'error'``.

    By default (``include_message=False``), emits only ``error_code`` and its
    fixed safe ``error`` message. When ``include_message=True`` (explicit
    opt-in), also emits bounded, best-effort-redacted ``error_detail`` (and
    ``error_detail_truncated: True`` when clipped).
    """
    code = _classify_try_error(error)
    out: Dict[str, Any] = {"error_code": code, "error": _TRY_ERROR_MESSAGES[code]}
    if include_message:
        detail = _format_try_error(error, dirs)
        if detail is not None:
            out["error_detail"] = detail["error"]
            if detail.get("error_truncated"):
                out["error_detail_truncated"] = True
    return out


def _format_try_error(error: Any, dirs: Sequence[Any] = ()) -> Optional[Dict[str, Any]]:
    """Format a caught error from a failed boxed try (``outcome == 'error'``).

    Produces a single-line, redacted, host-path-scrubbed UTF-8 string capped at
    1 KiB (matching ``kit/lib/try-redact.mjs``), or ``None`` when empty.
    """
    if error is None:
        raw = ""
    elif isinstance(error, str):
        raw = error
    else:
        raw = str(error)

    raw = _LEADING_TRIM_RE.sub("", raw, count=1)
    was_raw_trimmed = False
    if len(raw) > _MAX_RAW_ERROR_CHARS:
        raw = raw[:_MAX_RAW_ERROR_CHARS]
        was_raw_trimmed = True
    raw = _SURROGATE_RE.sub("\ufffd", raw)

    text = _CONTROL_RUN_RE.sub(" ", raw).strip()
    if not text:
        return None

    text = _scrub_host_dirs(text, dirs)

    def _redact_url_match(match: re.Match[str]) -> str:
        whole = match.group(0)
        trail_match = _TRAILING_URL_PUNCT_RE.search(whole)
        trail = trail_match.group(0) if trail_match else ""
        core = whole[: -len(trail)] if trail else whole
        return f"{_recorded_http_url(core, None)}{trail}" if core else whole

    text = _URL_IN_TEXT_RE.sub(_redact_url_match, text)
    text = _redact_assignments(text)
    text = _BEARER_TOKEN_RE.sub(r"\1\2[REDACTED]", text)

    sliced, clipped = _truncate_utf8(text, _MAX_RECORDED_ERROR_BYTES)
    if clipped or was_raw_trimmed:
        return {"error": sliced, "error_truncated": True}
    return {"error": sliced}


def _capture_bytes(raw: bytes, recorder: Any) -> Dict[str, Any]:
    digest = hashlib.sha256(raw).hexdigest()
    take = int(recorder.consume_bytes(len(raw)))
    chunk = raw[:take] if take < len(raw) else raw
    truncated = take < len(raw)
    if b"\x00" not in chunk:
        try:
            text = chunk.decode("utf-8")
            out: Dict[str, Any] = {"bytes": len(raw), "sha256": digest, "utf8": text}
            if truncated:
                out["bytes_truncated"] = True
            return out
        except UnicodeDecodeError:
            pass
    out = {"bytes": len(raw), "sha256": digest, "base64": base64.b64encode(chunk).decode("ascii")}
    if truncated:
        out["bytes_truncated"] = True
    return out


class _ChildHostBridge:
    """Synchronous framed JSON-lines RPC bridge inside the isolated child process."""

    def __init__(self, grant: Dict[str, Any], max_report_bytes: int, record_try_inputs: bool = False) -> None:
        self._grant = grant
        self._max_report_bytes = max_report_bytes
        self._record_try_inputs = record_try_inputs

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
        if self._record_try_inputs:
            reply = self._rpc("clock_wall")
            return (int(reply.get("seconds", 0)), int(reply.get("nanoseconds", 0)))
        # Millisecond precision, as the Node box's Date.now().
        ms = time.time_ns() // 1_000_000
        return (ms // 1000, (ms % 1000) * 1_000_000)

    def wasi_monotonic_clock_now(self) -> int:
        if not self._grant.get("clock"):
            return 0
        if self._record_try_inputs:
            return int(self._rpc("clock_monotonic").get("nanoseconds", 0))
        return time.monotonic_ns()

    def wasi_random_bytes(self, length: int) -> bytes:
        if not self._grant.get("random"):
            raise PermissionError("capability denied: grant.random is false")
        if length < 0 or length > 16 * 1024 * 1024:
            raise ValueError("invalid random byte length")
        if self._record_try_inputs:
            parts: List[bytes] = []
            remaining = length
            while remaining > 0:
                step = min(65536, remaining)
                reply = self._rpc("random_bytes", {"length": step})
                if not reply.get("ok"):
                    raise PermissionError("capability denied: grant.random is false")
                parts.append(base64.b64decode(str(reply.get("bytes_b64") or "")))
                remaining -= step
            return b"".join(parts)
        return secrets.token_bytes(length)

    def wasi_insecure_seed(self) -> Tuple[int, int]:
        if not self._grant.get("random"):
            return (0, 0)
        if self._record_try_inputs:
            reply = self._rpc("insecure_seed")
            return (int(reply.get("low", 0)), int(reply.get("high", 0)))
        return (secrets.randbits(64), secrets.randbits(64))

    def wasi_sockets_denied(self) -> None:
        raise PermissionError("access-denied")

    def wasi_http_request(
        self,
        method: str,
        url: str,
        headers: Sequence[Tuple[str, str]] = (),
        body: bytes = b"",
        path: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not self._grant.get("http"):
            return {"ok": False, "error_tag": "HTTP-request-denied"}
        if len(body) > int(self._grant.get("max_http_bytes", DEFAULT_MAX_HTTP_BYTES)):
            return {"ok": False, "error_tag": "HTTP-request-body-size"}
        message: Dict[str, Any] = {
            "method": method,
            "url": url,
            "headers": [[str(k), str(v)] for k, v in headers],
            "body_b64": base64.b64encode(body).decode("ascii"),
        }
        if path is not None:
            message["path"] = path
        reply = self._rpc("http_request", message)
        if reply.get("ok"):
            reply["body"] = base64.b64decode(reply.pop("body_b64", ""))
        return reply

    def wasi_fs_preopens(self) -> List[Tuple[int, str, str]]:
        return [(idx, str(d["guest"]), str(d["mode"])) for idx, d in enumerate(self._grant.get("dirs") or ())]

    def wasi_fs_stat(self, dir_index: int, rel_path: str = "", *, no_follow: bool = False) -> Dict[str, Any]:
        return self._rpc("fs_stat", {"dir_index": dir_index, "rel_path": rel_path, "no_follow": no_follow})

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


def _link_wasmtime_host(
    linker: Any,
    bridge: _ChildHostBridge,
    record_cls: Any = None,
    *,
    wasi: Any = None,
    import_names: Sequence[str] = (),
) -> None:
    """Bind ``caveat:task/host@0.1.0`` onto a ``wasmtime.component.Linker``.

    With ``wasi`` (a ``_box_wasi.WasiHost``), also defines each WASI 0.2
    interface named in ``import_names``.
    """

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
        if wasi is not None:
            wasi.define(root, import_names)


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

    comp_ns = engine_mod.component
    record_cls = getattr(comp_ns, "Record", None)
    component = comp_ns.Component(engine, component_bytes)
    linker = comp_ns.Linker(engine)
    # WASI comes from Caveat's own host (_box_wasi.py), never from Wasmtime's
    # WASI implementation: every file and web call crosses to the parent,
    # which confines it to the grant.
    wasi_host = None
    import_names: List[str] = []
    if engine_supports_wasi(comp_ns):
        wasi_host = WasiHost(comp_ns, bridge, grant)
        import_names = list(component.type.imports(engine).keys())
    _link_wasmtime_host(linker, bridge, record_cls=record_cls, wasi=wasi_host, import_names=import_names)
    if wasi_host is not None:
        # A WASI call the host does not provide traps when called, as a call
        # the Node shim lacks does.
        linker.define_unknown_imports_as_traps(component)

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
        record_try_inputs = bool(start.get("record_try_inputs"))

        bridge = _ChildHostBridge(grant, max_report_bytes, record_try_inputs=record_try_inputs)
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


def _child_working_dir() -> str:
    """The folder holding the caveat_lang package, already first on the child's PYTHONPATH."""
    return str(pathlib.Path(__file__).resolve().parent.parent)


def _child_command() -> List[str]:
    """The box child's command line.

    ``-m`` puts the working folder first on the module path, so the child runs
    in the folder that holds caveat_lang rather than the runner's (D121).
    ``-P`` (Python 3.11 and later) leaves even that out, and ``-s`` leaves out
    the user's site folder, so the child loads code only from its PYTHONPATH
    and the Python installation, which ``child_code_dirs`` protects.
    """
    command = [sys.executable, "-s"]
    if sys.version_info >= (3, 11):
        command.append("-P")
    command.extend(["-m", "caveat_lang._box"])
    return command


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
    open_fds: Dict[int, Tuple[int, str, str, str]],
    next_fd_box: List[int],
    try_cancel: threading.Event,
    lookup_fn: Optional[Callable[[str], Sequence[Any]]],
    http_timeout: float,
    request: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    op = msg.get("op")
    recorder = hooks.get("try_recorder")

    if op == "waiting":
        waiting = bool(hooks["waiting"]())
        if recorder is not None:
            recorder.record({"op": "waiting", "result": waiting})
        return {"waiting": waiting}

    if op == "report":
        event = msg.get("event")
        payload_json = msg.get("payload_json")
        if not isinstance(event, str) or not isinstance(payload_json, str):
            rej = {"origin": "input", "code": "payload_invalid", "message": "report arguments must be strings"}
            if recorder is not None:
                recorder.record({"op": "report", "event": str(event), "payload": None, "outcome": "refused", "rejection": rej})
            return {"tag": "refused", "val": rej}
        try:
            parsed = json.loads(payload_json)
        except ValueError:
            rej = {"origin": "input", "code": "payload_invalid", "message": "payload-json is not valid JSON"}
            if recorder is not None:
                recorder.record({"op": "report", "event": event, "payload": None, "outcome": "refused", "rejection": rej})
            return {"tag": "refused", "val": rej}
        if not isinstance(parsed, dict):
            rej = {"origin": "input", "code": "payload_invalid", "message": "payload-json must be a JSON object"}
            if recorder is not None:
                recorder.record({"op": "report", "event": event, "payload": None, "outcome": "refused", "rejection": rej})
            return {"tag": "refused", "val": rej}
        res = hooks["report"](event, parsed)
        if "revision" in parsed:
            recorded_payload = dict(parsed)
        elif request is not None and "revision" in request:
            recorded_payload = {**parsed, "revision": int(request["revision"])}
        else:
            recorded_payload = dict(parsed)
        if res.get("accepted"):
            if recorder is not None:
                recorder.record({"op": "report", "event": event, "payload": recorded_payload, "outcome": "accepted"})
            return {"tag": "accepted"}
        if res.get("handled") and isinstance(res.get("rejection"), Mapping):
            rej_raw = res["rejection"]
            rej = {
                "origin": str(rej_raw.get("origin", "input")),
                "code": str(rej_raw.get("code", "payload_invalid")),
                "message": str(rej_raw.get("message", "refused")),
            }
            if recorder is not None:
                recorder.record({"op": "report", "event": event, "payload": recorded_payload, "outcome": "refused", "rejection": rej})
            return {"tag": "refused", "val": rej}
        err = res.get("error") if isinstance(res.get("error"), Mapping) else {}
        rej = {
            "origin": "input",
            "code": str(err.get("kind", "closed")),
            "message": str(err.get("message", "report failed")),
        }
        if recorder is not None:
            recorder.record({"op": "report", "event": event, "payload": recorded_payload, "outcome": "refused", "rejection": rej})
        return {"tag": "refused", "val": rej}

    if op == "clock_wall":
        if not grant.clock:
            return {"seconds": 0, "nanoseconds": 0}
        ms = time.time_ns() // 1_000_000
        seconds = ms // 1000
        nanoseconds = (ms % 1000) * 1_000_000
        if recorder is not None:
            recorder.record({"op": "clock_wall", "seconds": seconds, "nanoseconds": nanoseconds})
        return {"seconds": seconds, "nanoseconds": nanoseconds}

    if op == "clock_monotonic":
        if not grant.clock:
            return {"nanoseconds": "0"}
        ns = str(time.monotonic_ns())
        if recorder is not None:
            recorder.record({"op": "clock_monotonic", "nanoseconds": ns})
        return {"nanoseconds": ns}

    if op == "random_bytes":
        if not grant.random:
            return {"ok": False, "error_code": "not-permitted"}
        length = max(0, min(int(msg.get("length", 0)), 65536))
        raw = secrets.token_bytes(length)
        if recorder is not None:
            digest = hashlib.sha256(raw).hexdigest()
            take = int(recorder.consume_bytes(len(raw)))
            chunk = raw[:take] if take < len(raw) else raw
            entry: Dict[str, Any] = {
                "op": "random_bytes",
                "bytes": len(raw),
                "sha256": digest,
                "base64": base64.b64encode(chunk).decode("ascii"),
            }
            if take < len(raw):
                entry["bytes_truncated"] = True
            recorder.record(entry)
        return {"ok": True, "bytes_b64": base64.b64encode(raw).decode("ascii")}

    if op == "insecure_seed":
        if not grant.random:
            return {"low": "0", "high": "0"}
        low = str(secrets.randbits(64))
        high = str(secrets.randbits(64))
        if recorder is not None:
            recorder.record({"op": "insecure_seed", "low": low, "high": high})
        return {"low": low, "high": high}

    if op == "http_request":
        full_url = _recorded_http_url(msg.get("url"), msg.get("path"))
        try:
            body_bytes = base64.b64decode(str(msg.get("body_b64") or ""))
        except BaseException:  # noqa: BLE001
            if recorder is not None:
                recorder.record({
                    "op": "http",
                    "method": str(msg.get("method") or "GET"),
                    "url": full_url,
                    "ok": False,
                    "error": "HTTP-request-body-size",
                })
            return {"ok": False, "error_tag": "HTTP-request-body-size"}
        outcome = execute_granted_http(
            {
                "method": msg.get("method"),
                "url": msg.get("url"),
                "path": msg.get("path"),
                "headers": msg.get("headers") or (),
                "body": body_bytes,
            },
            grant,
            cancel_event=try_cancel,
            lookup_fn=lookup_fn,
            timeout=http_timeout,
        )
        if not outcome.get("ok"):
            err_tag = outcome.get("error_tag", "HTTP-request-denied")
            if recorder is not None:
                recorder.record({
                    "op": "http",
                    "method": str(msg.get("method") or "GET"),
                    "url": full_url,
                    "request_headers": _redact_headers(msg.get("headers") or ()),
                    "ok": False,
                    "error": err_tag,
                })
            return {"ok": False, "error_tag": err_tag}
        if recorder is not None:
            rec_entry: Dict[str, Any] = {
                "op": "http",
                "method": str(msg.get("method") or "GET"),
                "url": full_url,
                "request_headers": _redact_headers(msg.get("headers") or ()),
            }
            if body_bytes:
                rec_entry["request_body"] = _capture_bytes(body_bytes, recorder)
            rec_entry["ok"] = True
            rec_entry["status"] = outcome["status"]
            rec_entry["response_headers"] = _redact_headers(outcome["headers"])
            rec_entry["response_body"] = _capture_bytes(outcome["body"], recorder)
            recorder.record(rec_entry)
        return {
            "ok": True,
            "status": outcome["status"],
            "headers": outcome["headers"],
            "body_b64": base64.b64encode(outcome["body"]).decode("ascii"),
        }

    if op == "fs_stat":
        idx = msg.get("dir_index")
        rel_path = str(msg.get("rel_path", ""))
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            if recorder is not None:
                recorder.record({"op": "fs_stat", "dir": None, "path": rel_path, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        guest_dir = resolved_dirs[idx].guest
        ok, target, no_follow = _resolve_stat_target(
            resolved_dirs[idx].real_path, rel_path, msg.get("no_follow") is True
        )
        if not ok:
            if recorder is not None:
                recorder.record({"op": "fs_stat", "dir": guest_dir, "path": rel_path, "ok": False, "error": target})
            return {"ok": False, "error_code": target}
        try:
            st = os.lstat(target) if no_follow else os.stat(target)
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_stat", "dir": guest_dir, "path": rel_path, "ok": False, "error": code})
            return {"ok": False, "error_code": code}
        if stat_module.S_ISLNK(st.st_mode):
            if recorder is not None:
                recorder.record({"op": "fs_stat", "dir": guest_dir, "path": rel_path, "ok": True, "type": "symbolic-link", "size": 0})
            return {"ok": True, "type": "symbolic-link", "size": 0}
        kind = "directory" if stat_module.S_ISDIR(st.st_mode) else "regular-file"
        size = int(st.st_size)
        if recorder is not None:
            recorder.record({"op": "fs_stat", "dir": guest_dir, "path": rel_path, "ok": True, "type": kind, "size": size})
        return {"ok": True, "type": kind, "size": size}

    if op == "fs_readdir":
        idx = msg.get("dir_index")
        rel_path = str(msg.get("rel_path", ""))
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            if recorder is not None:
                recorder.record({"op": "fs_readdir", "dir": None, "path": rel_path, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        guest_dir = resolved_dirs[idx].guest
        ok, target, _ = _resolve_confined_path(resolved_dirs[idx].real_path, rel_path)
        if not ok:
            if recorder is not None:
                recorder.record({"op": "fs_readdir", "dir": guest_dir, "path": rel_path, "ok": False, "error": target})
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
            if recorder is not None:
                recorder.record({"op": "fs_readdir", "dir": guest_dir, "path": rel_path, "ok": True, "entries": entries})
            return {"ok": True, "entries": entries}
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_readdir", "dir": guest_dir, "path": rel_path, "ok": False, "error": code})
            return {"ok": False, "error_code": code}

    if op == "fs_open":
        idx = msg.get("dir_index")
        rel_path = str(msg.get("rel_path", ""))
        wants_write = bool(msg.get("write") or msg.get("create") or msg.get("truncate") or msg.get("exclusive"))
        open_mode = "rw" if wants_write else "r"
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": None, "path": rel_path, "mode": open_mode, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        if wants_write and d.mode != "rw":
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": "read-only"})
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(
            d.real_path, rel_path, allow_missing_leaf=bool(msg.get("create"))
        )
        if not ok:
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": target})
            return {"ok": False, "error_code": target}
        if msg.get("directory"):
            if not os.path.exists(target):
                if recorder is not None:
                    recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": "no-entry"})
                return {"ok": False, "error_code": "no-entry"}
            if not os.path.isdir(target):
                if recorder is not None:
                    recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": "not-directory"})
                return {"ok": False, "error_code": "not-directory"}
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": True, "is_dir": True})
            return {"ok": True, "is_dir": True, "fd": None}
        if len(open_fds) >= _MAX_OPEN_FILES_PER_TRY:
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": "too-many-links"})
            return {"ok": False, "error_code": "too-many-links"}
        # A folder opened to read without the directory flag is a folder
        # descriptor, as in the Node box. Windows cannot os.open a folder, so
        # it is recognized before opening (D137).
        if not wants_write:
            try:
                if stat_module.S_ISDIR(os.lstat(target).st_mode):
                    if recorder is not None:
                        recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": True, "is_dir": True})
                    return {"ok": True, "is_dir": True, "fd": None}
            except OSError:
                pass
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
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": code})
            return {"ok": False, "error_code": code}
        # A folder opened without the directory flag is a folder descriptor,
        # as in the Node box: it holds no open file.
        try:
            opened_dir = stat_module.S_ISDIR(os.fstat(raw_fd).st_mode)
        except OSError as error:
            os.close(raw_fd)
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": False, "error": code})
            return {"ok": False, "error_code": code}
        if opened_dir:
            os.close(raw_fd)
            if recorder is not None:
                recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": True, "is_dir": True})
            return {"ok": True, "is_dir": True, "fd": None}
        handle_id = next_fd_box[0]
        next_fd_box[0] += 1
        open_fds[handle_id] = (raw_fd, d.mode, d.guest, rel_path)
        if recorder is not None:
            recorder.record({"op": "fs_open", "dir": d.guest, "path": rel_path, "mode": open_mode, "ok": True, "fd": handle_id})
        return {"ok": True, "is_dir": False, "fd": handle_id}

    if op == "fs_read":
        handle_id = msg.get("fd")
        item = open_fds.get(handle_id) if isinstance(handle_id, int) else None
        if item is None:
            if recorder is not None:
                recorder.record({"op": "fs_read", "fd": handle_id, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        raw_fd, _, guest_dir, rel_path = item
        length = max(0, min(int(msg.get("length", 65536)), _MAX_READ_CHUNK_BYTES))
        offset = max(0, int(msg.get("offset", 0)))
        try:
            os.lseek(raw_fd, offset, os.SEEK_SET)
            chunk = os.read(raw_fd, length)
            eof = len(chunk) == 0
            if recorder is not None:
                read_entry: Dict[str, Any] = {
                    "op": "fs_read",
                    "dir": guest_dir,
                    "path": rel_path,
                    "offset": offset,
                    "ok": True,
                    "eof": eof,
                }
                if chunk:
                    read_entry.update(_capture_bytes(chunk, recorder))
                else:
                    read_entry["bytes"] = 0
                recorder.record(read_entry)
            return {"ok": True, "eof": eof, "bytes_b64": base64.b64encode(chunk).decode("ascii")}
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_read", "dir": guest_dir, "path": rel_path, "offset": offset, "ok": False, "error": code})
            return {"ok": False, "error_code": code}

    if op == "fs_write":
        handle_id = msg.get("fd")
        item = open_fds.get(handle_id) if isinstance(handle_id, int) else None
        if item is None:
            if recorder is not None:
                recorder.record({"op": "fs_write", "fd": handle_id, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        raw_fd, mode, guest_dir, rel_path = item
        offset = max(0, int(msg.get("offset", 0)))
        if mode != "rw":
            if recorder is not None:
                recorder.record({"op": "fs_write", "dir": guest_dir, "path": rel_path, "offset": offset, "ok": False, "error": "read-only"})
            return {"ok": False, "error_code": "read-only"}
        raw_bytes = base64.b64decode(str(msg.get("bytes_b64") or ""))
        if len(raw_bytes) > _MAX_WRITE_CHUNK_BYTES:
            if recorder is not None:
                recorder.record({"op": "fs_write", "dir": guest_dir, "path": rel_path, "offset": offset, "ok": False, "error": "file-too-large"})
            return {"ok": False, "error_code": "file-too-large"}
        try:
            os.lseek(raw_fd, offset, os.SEEK_SET)
            written = os.write(raw_fd, raw_bytes)
            if recorder is not None:
                recorder.record({
                    "op": "fs_write",
                    "dir": guest_dir,
                    "path": rel_path,
                    "offset": offset,
                    "ok": True,
                    "written": int(written),
                    "sha256": hashlib.sha256(raw_bytes[:written]).hexdigest(),
                })
            return {"ok": True, "written": int(written)}
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_write", "dir": guest_dir, "path": rel_path, "offset": offset, "ok": False, "error": code})
            return {"ok": False, "error_code": code}

    if op == "fs_close":
        handle_id = msg.get("fd")
        if isinstance(handle_id, int) and handle_id in open_fds:
            raw_fd, _, _, _ = open_fds.pop(handle_id)
            try:
                os.close(raw_fd)
            except OSError:
                pass
        if recorder is not None:
            recorder.record({"op": "fs_close", "fd": handle_id, "ok": True})
        return {"ok": True}

    if op == "fs_mkdir":
        idx = msg.get("dir_index")
        rel_path = str(msg.get("rel_path", ""))
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            if recorder is not None:
                recorder.record({"op": "fs_mkdir", "dir": None, "path": rel_path, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        if d.mode != "rw":
            if recorder is not None:
                recorder.record({"op": "fs_mkdir", "dir": d.guest, "path": rel_path, "ok": False, "error": "read-only"})
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(d.real_path, rel_path, allow_missing_leaf=True)
        if not ok:
            if recorder is not None:
                recorder.record({"op": "fs_mkdir", "dir": d.guest, "path": rel_path, "ok": False, "error": target})
            return {"ok": False, "error_code": target}
        try:
            os.mkdir(target)
            if recorder is not None:
                recorder.record({"op": "fs_mkdir", "dir": d.guest, "path": rel_path, "ok": True})
            return {"ok": True}
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_mkdir", "dir": d.guest, "path": rel_path, "ok": False, "error": code})
            return {"ok": False, "error_code": code}

    if op == "fs_unlink":
        idx = msg.get("dir_index")
        rel_path = str(msg.get("rel_path", ""))
        if not isinstance(idx, int) or idx < 0 or idx >= len(resolved_dirs):
            if recorder is not None:
                recorder.record({"op": "fs_unlink", "dir": None, "path": rel_path, "ok": False, "error": "bad-descriptor"})
            return {"ok": False, "error_code": "bad-descriptor"}
        d = resolved_dirs[idx]
        if d.mode != "rw":
            if recorder is not None:
                recorder.record({"op": "fs_unlink", "dir": d.guest, "path": rel_path, "ok": False, "error": "read-only"})
            return {"ok": False, "error_code": "read-only"}
        ok, target, _ = _resolve_confined_path(d.real_path, rel_path)
        if not ok:
            if recorder is not None:
                recorder.record({"op": "fs_unlink", "dir": d.guest, "path": rel_path, "ok": False, "error": target})
            return {"ok": False, "error_code": target}
        try:
            os.unlink(target)
            if recorder is not None:
                recorder.record({"op": "fs_unlink", "dir": d.guest, "path": rel_path, "ok": True})
            return {"ok": True}
        except OSError as error:
            code = _map_fs_error(error)
            if recorder is not None:
                recorder.record({"op": "fs_unlink", "dir": d.guest, "path": rel_path, "ok": False, "error": code})
            return {"ok": False, "error_code": code}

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
        self.component_sha256 = hashlib.sha256(component_bytes).hexdigest()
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
        open_fds: Dict[int, Tuple[int, str, str, str]] = {}
        next_fd_box = [1]

        proc = subprocess.Popen(
            _child_command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_clean_child_env(self._extra_sys_path),
            cwd=_child_working_dir(),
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

        # A try that fails inside the box (a trap, a raise, a second memory, an
        # exit) raises with the child's message, so the runner can record why
        # (D122). A try the runner ended through its signal ends quietly: the
        # runner already knows why.
        failure: Optional[str] = None
        failure_code: Optional[str] = None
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
                "record_try_inputs": hooks.get("try_recorder") is not None,
            }
            proc.stdin.write((json.dumps(start_frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()

            while True:
                if signal_event.is_set() or try_cancel.is_set():
                    break
                raw_line = proc.stdout.readline()
                if not raw_line:
                    failure = "the box process stopped before the try ended"
                    failure_code = "box_stopped"
                    break
                try:
                    msg = json.loads(raw_line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    msg = None
                if not isinstance(msg, dict):
                    failure = "the box process sent a line that is not a JSON object"
                    failure_code = "box_protocol_error"
                    break
                if msg.get("op") == "done":
                    if msg.get("ok") is not True:
                        failure = str(msg.get("error") or "the boxed try failed")
                        failure_code = "task_error"
                    break
                reply = _handle_parent_rpc(
                    msg,
                    hooks=hooks,
                    request=request,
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
                    failure = "the box process stopped before the try ended"
                    failure_code = "box_stopped"
                    break
        except OSError:
            failure = "the box process stopped before the try ended"
            failure_code = "box_stopped"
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
            for raw_fd, _, _, _ in list(open_fds.values()):
                try:
                    os.close(raw_fd)
                except OSError:
                    pass
            open_fds.clear()
            if watcher.is_alive():
                watcher.join(timeout=1.0)
        if failure is not None and not signal_event.is_set():
            raise _BoxTryError(failure, failure_code or "task_error")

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
    linking = [False]
    done2 = threading.Event()

    def build_worker() -> None:
        try:
            cfg = wasmtime_mod.Config()
            cfg.epoch_interruption = True
            if hasattr(cfg, "wasm_component_model"):
                cfg.wasm_component_model = True
            eng = wasmtime_mod.Engine(cfg)
            comp_ns = wasmtime_mod.component
            component = comp_ns.Component(eng, component_bytes)
            if engine_supports_wasi(comp_ns):
                # Link Caveat's host as every try will, without instantiating, so
                # a wasmtime whose component API no longer fits the host is
                # refused here rather than failing every try (D138).
                linking[0] = True
                linker = comp_ns.Linker(eng)
                import_names = list(component.type.imports(eng).keys())
                _link_wasmtime_host(
                    linker,
                    cast(Any, None),
                    record_cls=getattr(comp_ns, "Record", None),
                    wasi=WasiHost(comp_ns, None, {}),
                    import_names=import_names,
                )
                linker.define_unknown_imports_as_traps(component)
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
        if linking[0]:
            raise RunnerError(
                "config",
                f"this wasmtime cannot link Caveat's host for the component: {err_box2[0]}; "
                "use a wasmtime the box is tested with (51.0.0)",
            )
        raise RunnerError("config", f"wasmtime rejected component: {err_box2[0]}")


class _PreparedPythonReplayTask:
    """Offline replay handle for a validated component (no host FS, network, clock or RNG)."""

    def __init__(
        self,
        *,
        agent: str,
        component_bytes: bytes,
        inspection: Any,
        engine_module_name: str,
        extra_sys_path: Tuple[str, ...],
        max_report_bytes: int,
    ) -> None:
        self.agent = agent
        self.inspection = inspection
        self.component_sha256 = hashlib.sha256(component_bytes).hexdigest()
        self._component_b64 = base64.b64encode(component_bytes).decode("ascii")
        self._engine_module_name = engine_module_name
        self._extra_sys_path = extra_sys_path
        self._max_report_bytes = max_report_bytes

    def run_replay(
        self,
        record: Mapping[str, Any],
        *,
        decoded_inputs: Mapping[int, bytes],
        timeout: float = 30.0,
        signal: Optional[threading.Event] = None,
    ) -> Dict[str, Any]:
        if signal is not None and signal.is_set():
            raise RunnerError("aborted", "offline replay was aborted")

        timeout_s = float(timeout)
        timeout_ms = int(round(timeout_s * 1000.0))
        rec_grant = record["grant"]
        replay_dirs = [{"guest": d["guest"], "mode": d["mode"]} for d in rec_grant["dirs"]]
        grant_clock = bool(rec_grant["clock"])
        grant_random = bool(rec_grant["random"])
        child_grant: Dict[str, Any] = {
            "http": list(rec_grant["http"]),
            "dirs": replay_dirs,
            "clock": grant_clock,
            "random": grant_random,
            "memory_mb": int(rec_grant["memory_mb"]),
            "max_http_bytes": DEFAULT_MAX_HTTP_BYTES,
            "allow_loopback_http": False,
        }
        rec_inputs: Sequence[Mapping[str, Any]] = record["inputs"]
        rec_request = record["request"]

        virtual_fds: Dict[int, Tuple[Any, Any]] = {}
        replayed_reports: List[Dict[str, Any]] = []
        cursor = 0
        mismatch: Optional[Tuple[str, str]] = None
        try_cancel = threading.Event()
        timed_out = threading.Event()
        aborted = threading.Event()
        finished = threading.Event()

        proc = subprocess.Popen(
            _child_command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_clean_child_env(self._extra_sys_path),
            cwd=_child_working_dir(),
        )

        def abort_child() -> None:
            try_cancel.set()
            _kill_process(proc)

        def diverge(reason: str, detail: str) -> None:
            nonlocal mismatch
            if mismatch is None:
                mismatch = (reason, detail)
            abort_child()

        def next_entry(expected_op: str) -> Optional[Mapping[str, Any]]:
            nonlocal cursor
            if cursor >= len(rec_inputs):
                diverge("call_mismatch", f"extra call {expected_op} after all {len(rec_inputs)} recorded inputs")
                return None
            entry = rec_inputs[cursor]
            cursor += 1
            if entry["op"] != expected_op:
                diverge(
                    "call_mismatch",
                    f"at seq {_js_str(entry['seq'])}: recorded op {_js_str(entry['op'])} != replayed op {expected_op}",
                )
                return None
            return entry

        def check_dir_path(entry: Mapping[str, Any], dir_index: Any, rel_path: Any) -> bool:
            guest_dir = replay_dirs[dir_index]["guest"] if (_is_safe_int(dir_index) and 0 <= dir_index < len(replay_dirs)) else None
            actual_path = "" if rel_path is None else str(rel_path)
            if entry.get("dir") != guest_dir or entry.get("path") != actual_path:
                diverge(
                    "call_mismatch",
                    f"at seq {_js_str(entry['seq'])} ({entry['op']}): recorded ({_js_str(entry.get('dir'))}, {_js_str(entry.get('path'))}) != replayed ({_js_str(guest_dir)}, {actual_path})",
                )
                return False
            return True

        def handle_replay_rpc(msg: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            op = msg.get("op")

            if op == "waiting":
                entry = next_entry("waiting")
                if entry is None:
                    return None
                return {"waiting": bool(entry.get("result"))}

            if op == "report":
                event_raw = msg.get("event")
                event_name = event_raw if isinstance(event_raw, str) else _js_str(event_raw)
                payload_json = msg.get("payload_json")
                actual_payload: Any = None
                if isinstance(event_raw, str) and isinstance(payload_json, str):
                    try:
                        parsed = json.loads(payload_json, parse_constant=_reject_json_constant)
                        if isinstance(parsed, dict):
                            if "revision" in parsed:
                                actual_payload = dict(parsed)
                            else:
                                actual_payload = {**parsed, "revision": int(rec_request["revision"])}
                    except ValueError:
                        pass
                entry = next_entry("report")
                if entry is None:
                    replayed_reports.append({"event": event_name, "payload": actual_payload, "outcome": "refused"})
                    return None
                replayed_reports.append({"event": event_name, "payload": actual_payload, "outcome": entry["outcome"]})
                if event_name != entry["event"] or _canonical_json(actual_payload) != _canonical_json(entry["payload"]):
                    diverge(
                        "report_mismatch",
                        f"at seq {_js_str(entry['seq'])} (report): recorded {_js_str(entry['event'])} {_canonical_json(entry['payload'])} != replayed {event_name} {_canonical_json(actual_payload)}",
                    )
                    return None
                if entry["outcome"] == "accepted":
                    return {"tag": "accepted"}
                rej = entry.get("rejection")
                if isinstance(rej, Mapping):
                    return {"tag": "refused", "val": dict(rej)}
                return {"tag": "refused", "val": {"origin": "input", "code": "payload_invalid", "message": "refused"}}

            if op == "clock_wall":
                if not grant_clock:
                    return {"seconds": 0, "nanoseconds": 0}
                entry = next_entry("clock_wall")
                if entry is None:
                    return None
                return {"seconds": int(entry["seconds"]), "nanoseconds": int(entry["nanoseconds"])}

            if op == "clock_monotonic":
                if not grant_clock:
                    return {"nanoseconds": "0"}
                entry = next_entry("clock_monotonic")
                if entry is None:
                    return None
                return {"nanoseconds": str(entry["nanoseconds"])}

            if op == "random_bytes":
                if not grant_random:
                    return {"ok": False, "error_code": "not-permitted"}
                entry = next_entry("random_bytes")
                if entry is None:
                    return None
                length = max(0, min(int(msg.get("length", 0)), 65536))
                if length != entry.get("bytes"):
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (random_bytes): recorded length {_js_str(entry.get('bytes'))} != replayed {length}",
                    )
                    return None
                raw_rand = decoded_inputs.get(entry["seq"], b"")
                return {"ok": True, "bytes_b64": base64.b64encode(raw_rand).decode("ascii")}

            if op == "insecure_seed":
                if not grant_random:
                    return {"low": "0", "high": "0"}
                entry = next_entry("insecure_seed")
                if entry is None:
                    return None
                return {"low": str(entry["low"]), "high": str(entry["high"])}

            if op == "http_request":
                entry = next_entry("http")
                if entry is None:
                    return None
                method_raw = msg.get("method")
                method = "GET" if method_raw is None else str(method_raw)
                full_url = _recorded_http_url(msg.get("url"), msg.get("path"))
                if method != entry.get("method") or full_url != entry.get("url"):
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (http): recorded {_js_str(entry.get('method'))} {_js_str(entry.get('url'))} != replayed {method} {full_url}",
                    )
                    return None
                if "request_headers" in entry:
                    req_headers = _redact_headers(msg.get("headers") or ())
                    if _canonical_json(req_headers) != _canonical_json(entry["request_headers"]):
                        diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (http): request headers differed")
                        return None
                try:
                    req_body = base64.b64decode(str(msg.get("body_b64") or ""))
                except BaseException:  # noqa: BLE001
                    if not entry.get("ok") and entry.get("error") == "HTTP-request-body-size":
                        return {"ok": False, "error_tag": "HTTP-request-body-size"}
                    diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (http): invalid request body encoding")
                    return None
                if "request_body" in entry:
                    rec_body = entry["request_body"]
                    if len(req_body) != rec_body["bytes"] or _sha256_hex(req_body) != rec_body["sha256"]:
                        diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (http): request body differed")
                        return None
                elif entry.get("ok") is True and len(req_body) > 0:
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (http): unexpected request body ({len(req_body)} bytes)",
                    )
                    return None
                if not entry.get("ok"):
                    return {"ok": False, "error_tag": entry.get("error") or "HTTP-request-denied"}
                resp_body = decoded_inputs.get(entry["seq"], b"")
                return {
                    "ok": True,
                    "status": entry["status"],
                    "headers": list(entry.get("response_headers") or ()),
                    "body_b64": base64.b64encode(resp_body).decode("ascii"),
                }

            if op == "fs_stat":
                entry = next_entry("fs_stat")
                if entry is None or not check_dir_path(entry, msg.get("dir_index"), msg.get("rel_path")):
                    return None
                if entry.get("ok"):
                    return {"ok": True, "type": entry["type"], "size": entry["size"]}
                return {"ok": False, "error_code": entry.get("error")}

            if op == "fs_readdir":
                entry = next_entry("fs_readdir")
                if entry is None or not check_dir_path(entry, msg.get("dir_index"), msg.get("rel_path")):
                    return None
                if entry.get("ok"):
                    return {"ok": True, "entries": entry["entries"]}
                return {"ok": False, "error_code": entry.get("error")}

            if op == "fs_open":
                entry = next_entry("fs_open")
                if entry is None or not check_dir_path(entry, msg.get("dir_index"), msg.get("rel_path")):
                    return None
                wants_write = bool(msg.get("write") or msg.get("create") or msg.get("truncate") or msg.get("exclusive"))
                open_mode = "rw" if wants_write else "r"
                if entry.get("mode") != open_mode:
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (fs_open): recorded mode {_js_str(entry.get('mode'))} != replayed {open_mode}",
                    )
                    return None
                if not entry.get("ok"):
                    return {"ok": False, "error_code": entry.get("error")}
                if entry.get("is_dir"):
                    return {"ok": True, "is_dir": True, "fd": None}
                virtual_fds[entry["fd"]] = (entry["dir"], entry["path"])
                return {"ok": True, "is_dir": False, "fd": entry["fd"]}

            if op == "fs_read":
                entry = next_entry("fs_read")
                if entry is None:
                    return None
                fd = msg.get("fd")
                item = virtual_fds.get(fd) if _is_safe_int(fd) else None
                offset = max(0, int(msg.get("offset", 0)))
                if item is None:
                    rec_fd = entry.get("fd")
                    if entry.get("ok") or isinstance(fd, bool) != isinstance(rec_fd, bool) or rec_fd != fd:
                        diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (fs_read): bad descriptor {_js_str(fd)}")
                        return None
                    return {"ok": False, "error_code": entry.get("error")}
                item_dir, item_path = item
                if entry.get("dir") != item_dir or entry.get("path") != item_path or entry.get("offset") != offset:
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (fs_read): recorded ({_js_str(entry.get('dir'))}, {_js_str(entry.get('path'))}, @{_js_str(entry.get('offset'))}) != replayed ({_js_str(item_dir)}, {_js_str(item_path)}, @{offset})",
                    )
                    return None
                if not entry.get("ok"):
                    return {"ok": False, "error_code": entry.get("error")}
                buf = decoded_inputs.get(entry["seq"], b"")
                max_len = max(0, min(int(msg.get("length", 65536)), _MAX_READ_CHUNK_BYTES))
                if max_len < len(buf):
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (fs_read): requested length {max_len} < recorded bytes {len(buf)}",
                    )
                    return None
                return {"ok": True, "eof": bool(entry.get("eof")), "bytes_b64": base64.b64encode(buf).decode("ascii")}

            if op == "fs_write":
                entry = next_entry("fs_write")
                if entry is None:
                    return None
                fd = msg.get("fd")
                item = virtual_fds.get(fd) if _is_safe_int(fd) else None
                offset = max(0, int(msg.get("offset", 0)))
                if item is None:
                    rec_fd = entry.get("fd")
                    if entry.get("ok") or isinstance(fd, bool) != isinstance(rec_fd, bool) or rec_fd != fd:
                        diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (fs_write): bad descriptor {_js_str(fd)}")
                        return None
                    return {"ok": False, "error_code": entry.get("error")}
                item_dir, item_path = item
                if entry.get("dir") != item_dir or entry.get("path") != item_path or entry.get("offset") != offset:
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (fs_write): recorded ({_js_str(entry.get('dir'))}, {_js_str(entry.get('path'))}, @{_js_str(entry.get('offset'))}) != replayed ({_js_str(item_dir)}, {_js_str(item_path)}, @{offset})",
                    )
                    return None
                if not entry.get("ok"):
                    return {"ok": False, "error_code": entry.get("error")}
                raw_bytes = base64.b64decode(str(msg.get("bytes_b64") or ""))
                written = int(entry["written"])
                if len(raw_bytes) < written or _sha256_hex(raw_bytes[:written]) != entry["sha256"]:
                    diverge("call_mismatch", f"at seq {_js_str(entry['seq'])} (fs_write): written bytes differed")
                    return None
                return {"ok": True, "written": written}

            if op == "fs_close":
                entry = next_entry("fs_close")
                if entry is None:
                    return None
                fd = msg.get("fd")
                rec_fd = entry.get("fd")
                if isinstance(fd, bool) != isinstance(rec_fd, bool) or rec_fd != fd:
                    diverge(
                        "call_mismatch",
                        f"at seq {_js_str(entry['seq'])} (fs_close): recorded fd {_js_str(rec_fd)} != replayed {_js_str(fd)}",
                    )
                    return None
                if _is_safe_int(fd):
                    virtual_fds.pop(fd, None)
                return {"ok": True}

            if op in ("fs_mkdir", "fs_unlink"):
                entry = next_entry(str(op))
                if entry is None or not check_dir_path(entry, msg.get("dir_index"), msg.get("rel_path")):
                    return None
                if entry.get("ok"):
                    return {"ok": True}
                return {"ok": False, "error_code": entry.get("error")}

            diverge("call_mismatch", f"unsupported replay op {_js_str(op)}")
            return None

        deadline = time.monotonic() + timeout_s

        def watch_limits() -> None:
            while not finished.is_set():
                if signal is not None and signal.is_set():
                    aborted.set()
                    abort_child()
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out.set()
                    abort_child()
                    return
                finished.wait(timeout=min(0.02, remaining))

        watcher = threading.Thread(target=watch_limits, name=f"caveat-box-replay-{self.agent}", daemon=True)
        watcher.start()

        failure: Optional[str] = None
        try:
            assert proc.stdin is not None and proc.stdout is not None
            # Give the child epoch ticker headroom so the parent watcher classifies
            # timeouts deterministically as replay_timeout rather than a child trap.
            child_timeout_s = max(timeout_s + 5.0, timeout_s * 2.0)
            start_frame = {
                "op": "start",
                "engine_module": self._engine_module_name,
                "extra_sys_path": list(self._extra_sys_path),
                "component_b64": self._component_b64,
                "mode": record["step"],
                "request": {
                    "id": rec_request["id"],
                    "revision": int(rec_request["revision"]),
                    "key": rec_request["key"],
                    "value": rec_request["value"],
                    "grounds": list(rec_request["grounds"]),
                },
                "grant": child_grant,
                "max_report_bytes": self._max_report_bytes,
                "timeout": child_timeout_s,
                "record_try_inputs": True,
            }
            proc.stdin.write((json.dumps(start_frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()

            while True:
                if try_cancel.is_set():
                    break
                raw_line = proc.stdout.readline()
                if not raw_line:
                    if not try_cancel.is_set():
                        failure = "the box process stopped before the try ended"
                    break
                try:
                    msg = json.loads(raw_line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    msg = None
                if not isinstance(msg, dict):
                    failure = "the box process sent a line that is not a JSON object"
                    break
                if msg.get("op") == "done":
                    if msg.get("ok") is not True:
                        failure = str(msg.get("error") or "the boxed try failed")
                    break
                try:
                    reply = handle_replay_rpc(msg)
                except BaseException as error:  # noqa: BLE001
                    diverge("call_mismatch", str(error))
                    break
                if reply is None or try_cancel.is_set():
                    break
                try:
                    proc.stdin.write((json.dumps(reply, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))
                    proc.stdin.flush()
                except OSError:
                    if not try_cancel.is_set():
                        failure = "the box process stopped before the try ended"
                    break
        except OSError:
            if not try_cancel.is_set():
                failure = "the box process stopped before the try ended"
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
            virtual_fds.clear()
            if watcher.is_alive():
                watcher.join(timeout=1.0)

        if mismatch is not None:
            return {
                "status": "mismatch",
                "reason": mismatch[0],
                "detail": mismatch[1],
                "replayed_outcome": None,
                "inputs_replayed": cursor,
                "replayed_reports": replayed_reports,
            }
        if timed_out.is_set():
            return {
                "status": "mismatch",
                "reason": "replay_timeout",
                "detail": f"offline replay timed out after {timeout_ms}ms",
                "replayed_outcome": "timed_out",
                "inputs_replayed": cursor,
                "replayed_reports": replayed_reports,
            }
        if aborted.is_set():
            raise RunnerError("aborted", "offline replay was aborted")
        replayed_outcome = "returned" if failure is None else "error"
        if replayed_outcome != record["outcome"]:
            suffix = f" ({failure})" if failure else ""
            return {
                "status": "mismatch",
                "reason": "outcome_mismatch",
                "detail": f"recorded outcome {record['outcome']} != replayed outcome {replayed_outcome}{suffix}",
                "replayed_outcome": replayed_outcome,
                "inputs_replayed": cursor,
                "replayed_reports": replayed_reports,
            }
        if cursor < len(rec_inputs):
            nxt = rec_inputs[cursor]
            return {
                "status": "mismatch",
                "reason": "unconsumed_inputs",
                "detail": f"replay ended after {cursor}/{len(rec_inputs)} recorded inputs (next: seq {_js_str(nxt['seq'])} {nxt['op']})",
                "replayed_outcome": replayed_outcome,
                "inputs_replayed": cursor,
                "replayed_reports": replayed_reports,
            }
        return {
            "status": "verified",
            "replayed_outcome": replayed_outcome,
            "inputs_replayed": cursor,
            "replayed_reports": replayed_reports,
        }

    def dispose(self) -> None:
        return None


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

    def _load_and_validate_component(
        self,
        agent: str,
        component: Union[str, os.PathLike[str], bytes, bytearray, memoryview],
    ) -> Tuple[Optional[str], bytes, Any]:
        comp_path: Optional[str] = None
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
            comp_path = comp_str
        elif isinstance(component, (bytes, bytearray, memoryview)):
            raw_bytes = bytes(component)
        else:
            raise RunnerError("config", f"task {agent} component must be a .wasm path or bytes")

        # Inspect component header, imports and exports BEFORE calling wasmtime.
        inspection = validate_task_component(raw_bytes, max_component_bytes=self._max_component_bytes)

        # Caveat's WASI host (_box_wasi.py) needs an engine that can define
        # host resources. With an older engine, a component that imports a
        # WASI interface would pass startup and then fail every try, so it is
        # refused here (D117). An engine adapter that supplies run_component
        # provides its own host and is not limited.
        if not callable(getattr(self._wasmtime_module, "run_component", None)) and not engine_supports_wasi(
            getattr(self._wasmtime_module, "component", None)
        ):
            wasi_imports = [
                imp.name for imp in inspection.imports if imp.kind == "instance" and imp.name != HOST_INTERFACE
            ]
            if wasi_imports:
                named = ", ".join(wasi_imports[:3])
                if len(wasi_imports) > 3:
                    named += f" and {len(wasi_imports) - 3} more"
                raise RunnerError(
                    "config",
                    f"task {agent} component imports {named}; this wasmtime cannot define host "
                    f"resources, so the Python box can give a component only {HOST_INTERFACE}, "
                    "not WASI files, clocks, random numbers or web calls; install a newer wasmtime "
                    "(pip install --upgrade wasmtime) or run this task with the Node runner (caveat run)",
                )

        return comp_path, raw_bytes, inspection

    def prepare_replay(
        self,
        *,
        agent: str,
        component: Union[str, os.PathLike[str], bytes, bytearray, memoryview],
    ) -> _PreparedPythonReplayTask:
        _, raw_bytes, inspection = self._load_and_validate_component(agent, component)
        _prevalidate_with_wasmtime(self._wasmtime_module, raw_bytes, self._prepare_timeout)
        return _PreparedPythonReplayTask(
            agent=agent,
            component_bytes=raw_bytes,
            inspection=inspection,
            engine_module_name=self._engine_module_name,
            extra_sys_path=self._extra_sys_path,
            max_report_bytes=self._max_report_bytes,
        )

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
        comp_path, raw_bytes, inspection = self._load_and_validate_component(agent, component)
        if comp_path is not None:
            component_paths.append(comp_path)

        # Validate grant shape, origins and protected-path exclusions.
        normalized_grant = normalize_grant(grant)
        merged_protected = dict(protected_paths or {})
        merged_protected["components"] = component_paths
        resolved_dirs = validate_protected_dirs(
            normalized_grant.dirs, merged_protected, read_write_protected=child_code_dirs(self._extra_sys_path)
        )

        # Validate/prepare with the caller's engine under startup timeout.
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


# ------------------------------------------------------------------ Offline try-inputs verification


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_safe_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and -_MAX_SAFE_INT <= value <= _MAX_SAFE_INT


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Unexpected token {token}")


def _js_str(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return "0" if value == 0.0 else str(int(value))
    return str(value)


def _js_json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _canonicalize_json(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        if value == 0.0:
            return 0
        return int(value) if value.is_integer() else value
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)):
        return [_canonicalize_json(item) for item in value]
    if isinstance(value, Mapping):
        return {str(key): _canonicalize_json(value[key]) for key in sorted(value.keys(), key=str)}
    return None


def _canonical_json(value: Any) -> str:
    return json.dumps(_canonicalize_json(value), separators=(",", ":"), ensure_ascii=False)


def _decode_recorded_bytes(obj: Any, label: str) -> Tuple[Optional[bytes], Optional[str], Optional[str]]:
    if not isinstance(obj, Mapping):
        return (None, None, f"{label}: expected byte capture object")
    if obj.get("bytes_truncated") is True:
        return (None, f"{label} bytes were truncated", None)
    byte_count = obj.get("bytes")
    if not _is_safe_int(byte_count) or byte_count < 0:
        return (None, None, f"{label}: invalid bytes count")
    if byte_count == 0:
        if "sha256" in obj and obj["sha256"] != _EMPTY_SHA256:
            return (None, None, f"{label}: sha256 mismatch for empty bytes")
        if ("utf8" in obj and obj["utf8"] != "") or ("base64" in obj and obj["base64"] != ""):
            return (None, None, f"{label}: non-empty payload for 0 bytes")
        return (b"", None, None)
    sha_val = obj.get("sha256")
    if not isinstance(sha_val, str) or not _HEX_SHA256_RE.fullmatch(sha_val):
        return (None, None, f"{label}: missing or invalid sha256")
    if isinstance(obj.get("utf8"), str):
        try:
            raw = obj["utf8"].encode("utf-8")
        except UnicodeEncodeError:
            return (None, None, f"{label}: invalid utf8")
    elif isinstance(obj.get("base64"), str):
        b64_val = obj["base64"]
        if not _STRICT_BASE64_RE.fullmatch(b64_val):
            return (None, None, f"{label}: invalid base64")
        try:
            raw = base64.b64decode(b64_val, validate=True)
        except ValueError:
            return (None, None, f"{label}: invalid base64")
    else:
        return (None, None, f"{label}: missing utf8 or base64 payload")
    if len(raw) != byte_count:
        return (None, None, f"{label}: recorded bytes ({byte_count}) != decoded length ({len(raw)})")
    actual_sha = _sha256_hex(raw)
    if actual_sha != sha_val:
        return (None, None, f"{label}: sha256 mismatch (recorded {sha_val} != decoded {actual_sha})")
    return (raw, None, None)


def _validate_try_record(record: Any, line_num: int) -> None:
    def fail(msg: str) -> None:
        raise RunnerError("config", f"try-inputs line {line_num}: {msg}")

    if not isinstance(record, Mapping):
        fail("must be a JSON object")
    if record.get("schema") != _TRY_INPUTS_SCHEMA:
        fail(f"unsupported schema {_js_json(record.get('schema'))}")
    for field in ("id", "series", "key", "agent"):
        val = record.get(field)
        if not isinstance(val, str) or not val:
            fail(f"{field} must be a non-empty string")
    if not _is_safe_int(record.get("revision")) or record["revision"] < 1:
        fail("revision must be a positive integer")
    step = record.get("step")
    if step not in ("perform", "lookup"):
        fail("step must be perform or lookup")
    if step == "perform" and (not _is_safe_int(record.get("attempt")) or record["attempt"] < 1):
        fail("perform try must include a positive integer attempt")
    comp_sha = record.get("component_sha256")
    if comp_sha is not None and (not isinstance(comp_sha, str) or not _HEX_SHA256_RE.fullmatch(comp_sha)):
        fail("component_sha256 must be null or a 64-char lowercase hex sha256")
    grant = record.get("grant")
    if not isinstance(grant, Mapping):
        fail("grant must be an object")
    grant_http = grant.get("http")
    if not isinstance(grant_http, list) or not all(isinstance(h, str) for h in grant_http):
        fail("grant.http must be an array of strings")
    grant_dirs = grant.get("dirs")
    if not isinstance(grant_dirs, list) or not all(
        isinstance(d, Mapping)
        and isinstance(d.get("guest"), str)
        and d["guest"].startswith("/")
        and d.get("mode") in ("ro", "rw")
        for d in grant_dirs
    ):
        fail("grant.dirs must be an array of { guest, mode } entries")
    if not isinstance(grant.get("clock"), bool) or not isinstance(grant.get("random"), bool):
        fail("grant.clock and grant.random must be booleans")
    mem_mb = grant.get("memory_mb")
    if not _is_safe_int(mem_mb) or mem_mb < 1 or mem_mb > 4096:
        fail("grant.memory_mb must be an integer between 1 and 4096")
    req = record.get("request")
    if not isinstance(req, Mapping):
        fail("request must be an object")
    if (
        req.get("id") != record["id"]
        or not _is_safe_int(req.get("revision"))
        or req.get("revision") != record["revision"]
        or req.get("key") != record["key"]
    ):
        fail("request id/revision/key must match the try record")
    req_val = req.get("value")
    if req_val is not None and not _is_finite_number(req_val):
        fail("request.value must be null or a finite number")
    grounds = req.get("grounds")
    if not isinstance(grounds, list) or not all(
        isinstance(g, Mapping)
        and isinstance(g.get("name"), str)
        and (g.get("value") is None or _is_finite_number(g.get("value")))
        and (g.get("note") is None or isinstance(g.get("note"), str))
        for g in grounds
    ):
        fail("request.grounds must be an array of { name, value, note } entries")
    outcome = record.get("outcome")
    if not isinstance(outcome, str) or outcome not in _VALID_TRY_OUTCOMES:
        fail(f"unsupported outcome {_js_json(outcome)}")
    if "error_code" in record:
        if outcome != "error":
            fail("error_code is only allowed when outcome is error")
        err_code = record["error_code"]
        if not isinstance(err_code, str) or err_code not in _VALID_TRY_ERROR_CODES:
            fail(f"unsupported error_code {_js_json(err_code)}")
    if "error" in record:
        if outcome != "error":
            fail("error is only allowed when outcome is error")
        err_val = record["error"]
        if not isinstance(err_val, str) or not err_val:
            fail("error must be a non-empty string")
        if len(err_val.encode("utf-8", errors="surrogatepass")) > _MAX_TRY_ERROR_BYTES:
            fail(f"error exceeds {_MAX_TRY_ERROR_BYTES} bytes")
    if "error_detail" in record:
        if outcome != "error":
            fail("error_detail is only allowed when outcome is error")
        detail_val = record["error_detail"]
        if not isinstance(detail_val, str) or not detail_val:
            fail("error_detail must be a non-empty string")
        if len(detail_val.encode("utf-8", errors="surrogatepass")) > _MAX_TRY_ERROR_BYTES:
            fail(f"error_detail exceeds {_MAX_TRY_ERROR_BYTES} bytes")
    if "error_detail_truncated" in record:
        if not isinstance(record["error_detail_truncated"], bool):
            fail("error_detail_truncated must be a boolean")
        if "error_detail" not in record:
            fail("error_detail_truncated requires error_detail")
    # Read-only compatibility for earlier pre-1.9.0 recordings; new writers never emit error_truncated.
    if "error_truncated" in record:
        if not isinstance(record["error_truncated"], bool):
            fail("error_truncated must be a boolean")
        if "error" not in record:
            fail("error_truncated requires error")
    if not isinstance(record.get("truncated"), bool):
        fail("truncated must be a boolean")
    omitted = record.get("omitted_events", 0)
    if not _is_safe_int(omitted) or omitted < 0 or (omitted > 0 and not record["truncated"]):
        fail("omitted_events must be a non-negative integer and requires truncated when positive")
    inputs = record.get("inputs")
    if not isinstance(inputs, list):
        fail("inputs must be an array")
    # Older writers also numbered omitted calls. Only allow strictly increasing
    # gaps covered by the omission count. Such tries never reach replay.
    previous = 0
    for idx, entry in enumerate(inputs):
        if not isinstance(entry, Mapping):
            fail(f"inputs[{idx}] must be an object")
        seq = entry.get("seq")
        if not _is_safe_int(seq) or seq <= previous or seq - (idx + 1) > omitted:
            if omitted:
                fail(f"inputs[{idx}].seq must increase with gaps covered by omitted_events")
            fail(f"inputs[{idx}].seq must be {idx + 1}, got {_js_json(seq)}")
        previous = seq
        op = entry.get("op")
        if not isinstance(op, str) or op not in _VALID_TRY_OPS:
            fail(f"inputs[{idx}] has unsupported op {_js_json(op)}")
        if op == "report":
            if not isinstance(entry.get("event"), str):
                fail(f"inputs[{idx}].event must be a string")
            if entry.get("outcome") not in ("accepted", "refused"):
                fail(f"inputs[{idx}].outcome must be accepted or refused")
            payload = entry.get("payload")
            if payload is not None and not isinstance(payload, Mapping):
                fail(f"inputs[{idx}].payload must be null or a JSON object")


def parse_try_inputs(text: str) -> List[Dict[str, Any]]:
    """Parse and validate a ``try-inputs.jsonl`` string (``caveat-try-inputs/0.1``)."""
    if not isinstance(text, str):
        raise RunnerError("config", "tryInputs must be a JSONL string")
    body = text[1:] if text.startswith("\ufeff") else text
    lines = _LINE_SPLIT_RE.split(body)
    parsed: List[Dict[str, Any]] = []
    for idx, raw_line in enumerate(lines):
        trimmed = raw_line.strip()
        if not trimmed:
            continue
        line_num = idx + 1
        try:
            byte_len = len(trimmed.encode("utf-8"))
        except UnicodeEncodeError as error:
            raise RunnerError("config", f"try-inputs line {line_num}: invalid UTF-8 ({error})") from None
        if byte_len > _MAX_TRY_INPUT_LINE_BYTES:
            raise RunnerError(
                "config",
                f"try-inputs line {line_num}: line exceeds {_MAX_TRY_INPUT_LINE_BYTES} bytes ({byte_len})",
            )
        try:
            record = json.loads(trimmed, parse_constant=_reject_json_constant)
        except ValueError as error:
            raise RunnerError("config", f"try-inputs line {line_num}: invalid JSON ({error})") from None
        _validate_try_record(record, line_num)
        parsed.append({"line": line_num, "record": record})
    return parsed


def _inspect_try_inputs(record: Mapping[str, Any]) -> Dict[str, Any]:
    # Older writers also flagged a clipped HTTP request as a truncated log.
    # Replay checks its full length and digest against the component's request.
    def clipped(body: Any) -> bool:
        return isinstance(body, Mapping) and body.get("bytes_truncated") is True

    if record["truncated"] and (
        record.get("omitted_events")
        or not any(e["op"] == "http" and clipped(e.get("request_body")) for e in record["inputs"])
        or any(e.get("bytes_truncated") or clipped(e.get("response_body")) for e in record["inputs"])
    ):
        return {"status": "unreplayable", "reason": "truncated_log", "detail": "try input log was truncated"}
    if record["outcome"] not in ("returned", "error"):
        return {
            "status": "unreplayable",
            "reason": "non_deterministic_outcome",
            "detail": f"try ended with non-deterministic outcome {record['outcome']}",
        }
    decoded: Dict[int, bytes] = {}
    redacted_response_headers = False
    for entry in record["inputs"]:
        label = f"input seq {entry['seq']} ({entry['op']})"
        op = entry["op"]
        if (op == "fs_read" and entry.get("ok") is True) or op == "random_bytes":
            raw, unrep, corr = _decode_recorded_bytes(entry, label)
            if unrep is not None:
                return {"status": "unreplayable", "reason": "truncated_input_bytes", "detail": unrep}
            if corr is not None or raw is None:
                return {"status": "mismatch", "reason": "corrupted_input", "detail": corr or f"{label}: invalid bytes"}
            decoded[entry["seq"]] = raw
        elif op == "http":
            if "request_body" in entry:
                rb = entry["request_body"]
                if (
                    not isinstance(rb, Mapping)
                    or not _is_safe_int(rb.get("bytes"))
                    or rb["bytes"] < 0
                    or not isinstance(rb.get("sha256"), str)
                    or not _HEX_SHA256_RE.fullmatch(rb["sha256"])
                ):
                    return {"status": "mismatch", "reason": "corrupted_input", "detail": f"{label}: invalid request_body digest"}
            if entry.get("ok") is True:
                raw, unrep, corr = _decode_recorded_bytes(entry.get("response_body"), f"{label} response_body")
                if unrep is not None:
                    return {"status": "unreplayable", "reason": "truncated_input_bytes", "detail": unrep}
                if corr is not None or raw is None:
                    return {"status": "mismatch", "reason": "corrupted_input", "detail": corr or f"{label}: invalid bytes"}
                decoded[entry["seq"]] = raw
                resp_headers = entry.get("response_headers")
                if isinstance(resp_headers, list) and any(
                    isinstance(pair, (list, tuple)) and len(pair) >= 2 and pair[1] == "[REDACTED]"
                    for pair in resp_headers
                ):
                    redacted_response_headers = True
        elif op == "fs_write" and entry.get("ok") is True:
            written = entry.get("written")
            sha_val = entry.get("sha256")
            if (
                not _is_safe_int(written)
                or written < 0
                or not isinstance(sha_val, str)
                or not _HEX_SHA256_RE.fullmatch(sha_val)
            ):
                return {"status": "mismatch", "reason": "corrupted_input", "detail": f"{label}: invalid written count or sha256"}
    return {"status": "ready", "decoded": decoded, "redacted_response_headers": redacted_response_headers}


def _recorded_reports_of(record: Mapping[str, Any]) -> List[Dict[str, Any]]:
    return [
        {"event": entry["event"], "payload": entry["payload"], "outcome": entry["outcome"]}
        for entry in record["inputs"]
        if entry["op"] == "report"
    ]


def _parse_events_list(events: Any) -> Optional[List[Dict[str, Any]]]:
    if events is None:
        return None
    items: List[Any] = []
    if isinstance(events, str):
        body = events[1:] if events.startswith("\ufeff") else events
        for idx, raw_line in enumerate(_LINE_SPLIT_RE.split(body)):
            trimmed = raw_line.strip()
            if not trimmed:
                continue
            try:
                items.append(json.loads(trimmed, parse_constant=_reject_json_constant))
            except ValueError as error:
                raise RunnerError("config", f"events line {idx + 1}: invalid JSON ({error})") from None
    elif isinstance(events, Sequence) and not isinstance(events, (bytes, bytearray, memoryview)):
        for idx, entry in enumerate(events):
            if isinstance(entry, str):
                try:
                    items.append(json.loads(entry, parse_constant=_reject_json_constant))
                except ValueError as error:
                    raise RunnerError("config", f"events[{idx}]: invalid JSON ({error})") from None
            else:
                items.append(entry)
    else:
        raise RunnerError("config", "events must be a JSONL string or array of event objects")
    out: List[Dict[str, Any]] = []
    for idx, item in enumerate(items):
        if not isinstance(item, Mapping) or not isinstance(item.get("event"), str) or not item["event"]:
            raise RunnerError("config", f"events[{idx}] must be an object with a non-empty event name")
        payload = item.get("payload", {})
        if not isinstance(payload, Mapping):
            raise RunnerError("config", f"events[{idx}].payload must be a JSON object")
        out.append({
            "event": item["event"],
            "agent": item["agent"] if isinstance(item.get("agent"), str) else None,
            "payload": payload,
            "payload_canonical": _canonical_json(payload),
            "used": False,
        })
    return out


_MISSING = object()


def _resolve_component_for_agent(components: Any, agent: str) -> Any:
    if isinstance(components, (str, os.PathLike, bytes, bytearray, memoryview)):
        return components
    if isinstance(components, Mapping):
        if agent in components:
            return components[agent]
        if "*" in components:
            return components["*"]
    return _MISSING


def verify_try_inputs(
    box: Any = None,
    try_inputs: Any = None,
    components: Any = None,
    *,
    events: Any = None,
    id: Optional[str] = None,  # noqa: A002
    agent: Optional[str] = None,
    line: Optional[int] = None,
    timeout: float = 30.0,
    signal: Optional[threading.Event] = None,
) -> Dict[str, Any]:
    """Replay boxed tries strictly offline from ``try-inputs.jsonl`` and return a ``caveat-try-verify/0.1`` report."""
    if box is None or not callable(getattr(box, "prepare_replay", None)):
        raise RunnerError("config", "verify_try_inputs requires a box created with create_wasmtime_box()")
    if not _is_finite_number(timeout) or float(timeout) <= 0:
        raise RunnerError("config", "timeout must be a positive finite number")
    if line is not None and (not _is_safe_int(line) or line < 1):
        raise RunnerError("config", "line filter must be a positive integer")
    timeout_s = float(timeout)

    parsed_entries: List[Dict[str, Any]]
    if isinstance(try_inputs, str):
        parsed_entries = parse_try_inputs(try_inputs)
    elif isinstance(try_inputs, Sequence) and not isinstance(try_inputs, (bytes, bytearray, memoryview)):
        parsed_entries = []
        for idx, item in enumerate(try_inputs):
            if (
                isinstance(item, Mapping)
                and _is_safe_int(item.get("line"))
                and item["line"] >= 1
                and isinstance(item.get("record"), Mapping)
            ):
                _validate_try_record(item["record"], item["line"])
                parsed_entries.append({"line": item["line"], "record": item["record"]})
            else:
                _validate_try_record(item, idx + 1)
                parsed_entries.append({"line": idx + 1, "record": item})
    else:
        raise RunnerError("config", "tryInputs must be a JSONL string or array of try records")
    if not parsed_entries:
        raise RunnerError("config", "try-inputs log contains no tries")

    selected = [
        item
        for item in parsed_entries
        if (id is None or item["record"]["id"] == id)
        and (agent is None or item["record"]["agent"] == agent)
        and (line is None or item["line"] == line)
    ]
    if not selected:
        raise RunnerError("config", "no tries in try-inputs log matched the requested filter")

    parsed_events = _parse_events_list(events)
    events_checked = parsed_events is not None

    prepared_by_agent: Dict[str, Any] = {}
    prepared_by_key: Dict[str, Any] = {}
    tries: List[Dict[str, Any]] = []
    try:
        for item in selected:
            rec_agent = item["record"]["agent"]
            if rec_agent in prepared_by_agent:
                continue
            comp = _resolve_component_for_agent(components, rec_agent)
            if comp is _MISSING:
                raise RunnerError("config", f"no component provided for agent {rec_agent}")
            if isinstance(comp, (str, os.PathLike)):
                cache_key = f"path:{os.path.abspath(os.fspath(comp))}"
            elif isinstance(comp, (bytes, bytearray, memoryview)):
                cache_key = f"sha:{_sha256_hex(bytes(comp))}"
            else:
                raise RunnerError("config", f"task {rec_agent} component must be a .wasm path or bytes")
            prepared = prepared_by_key.get(cache_key)
            if prepared is None:
                prepared = box.prepare_replay(agent=rec_agent, component=comp)
                prepared_by_key[cache_key] = prepared
            prepared_by_agent[rec_agent] = prepared

        for item in selected:
            line_num = item["line"]
            record = item["record"]
            prepared = prepared_by_agent[record["agent"]]
            reports = _recorded_reports_of(record)
            base: Dict[str, Any] = {
                "line": line_num,
                "id": record["id"],
                "series": record["series"],
                "revision": record["revision"],
                "key": record["key"],
                "agent": record["agent"],
                "step": record["step"],
            }
            if record["step"] == "perform":
                base["attempt"] = record["attempt"]
            base["status"] = "verified"
            base["component_sha256"] = prepared.component_sha256
            base["recorded_outcome"] = record["outcome"]
            base["replayed_outcome"] = None
            base["inputs_replayed"] = 0
            base["reports"] = reports

            rec_sha = record.get("component_sha256")
            if rec_sha and prepared.component_sha256 != rec_sha:
                base["status"] = "mismatch"
                base["reason"] = "component_sha256_mismatch"
                base["detail"] = f"recorded component_sha256 {rec_sha} != supplied {prepared.component_sha256}"
            else:
                check = _inspect_try_inputs(record)
                if check["status"] != "ready":
                    base["status"] = check["status"]
                    base["reason"] = check["reason"]
                    base["detail"] = check["detail"]
                else:
                    if check["redacted_response_headers"]:
                        base["redacted_response_headers"] = True
                    outcome = prepared.run_replay(
                        record,
                        decoded_inputs=check["decoded"],
                        timeout=timeout_s,
                        signal=signal,
                    )
                    base["status"] = outcome["status"]
                    base["replayed_outcome"] = outcome["replayed_outcome"]
                    base["inputs_replayed"] = outcome["inputs_replayed"]
                    if outcome["status"] != "verified":
                        base["reason"] = outcome["reason"]
                        base["detail"] = outcome["detail"]
                        if _canonical_json(outcome["replayed_reports"]) != _canonical_json(reports):
                            base["replayed_reports"] = outcome["replayed_reports"]

            if events_checked and parsed_events is not None:
                matched_all = True
                missing_report: Optional[Dict[str, Any]] = None
                for rep in reports:
                    if rep["outcome"] != "accepted":
                        continue
                    rep_canon = _canonical_json(rep["payload"])
                    hit = next(
                        (
                            ev
                            for ev in parsed_events
                            if not ev["used"]
                            and ev["agent"] == record["agent"]
                            and ev["event"] == rep["event"]
                            and ev["payload_canonical"] == rep_canon
                        ),
                        None,
                    )
                    if hit is not None:
                        hit["used"] = True
                    else:
                        matched_all = False
                        if missing_report is None:
                            missing_report = rep
                base["events_matched"] = matched_all
                if not matched_all and base["status"] == "verified" and missing_report is not None:
                    base["status"] = "mismatch"
                    base["reason"] = "events_mismatch"
                    base["detail"] = (
                        f"accepted report {missing_report['event']} {_canonical_json(missing_report['payload'])} "
                        f"for {record['id']} is not matched in events.jsonl"
                    )

            tries.append(base)
    finally:
        for prepared in prepared_by_key.values():
            dispose_fn = getattr(prepared, "dispose", None)
            if callable(dispose_fn):
                try:
                    dispose_fn()
                except BaseException:  # noqa: BLE001
                    pass

    if events_checked and parsed_events is not None and line is None:
        last_try_by_agent_rev: Dict[Tuple[str, int], Dict[str, Any]] = {}
        for entry in tries:
            last_try_by_agent_rev[(entry["agent"], entry["revision"])] = entry
        for (ev_agent, rev), entry in last_try_by_agent_rev.items():
            extra = next(
                (
                    ev
                    for ev in parsed_events
                    if not ev["used"]
                    and ev["agent"] == ev_agent
                    and _is_finite_number(ev["payload"].get("revision"))
                    and ev["payload"].get("revision") == rev
                ),
                None,
            )
            if extra is not None:
                entry["events_matched"] = False
                if entry["status"] == "verified":
                    entry["status"] = "mismatch"
                    entry["reason"] = "events_mismatch"
                    entry["detail"] = (
                        f"events.jsonl contains unaccounted event {extra['event']} {extra['payload_canonical']} "
                        f"for {ev_agent} revision {rev}"
                    )

    verified = sum(1 for t in tries if t["status"] == "verified")
    mismatched = sum(1 for t in tries if t["status"] == "mismatch")
    unreplayable = sum(1 for t in tries if t["status"] == "unreplayable")
    return {
        "schema": TRY_VERIFY_SCHEMA,
        "ok": mismatched == 0 and unreplayable == 0,
        "checked": len(tries),
        "verified": verified,
        "mismatched": mismatched,
        "unreplayable": unreplayable,
        "events_checked": events_checked,
        "tries": tries,
    }


def format_try_verify(report: Mapping[str, Any]) -> str:
    """Format a ``caveat-try-verify/0.1`` report identically to ``formatTryVerify`` in JS."""
    lines: List[str] = []
    events_checked = bool(report["events_checked"])
    for item in report["tries"]:
        step_label = f"perform#{item['attempt']}" if item["step"] == "perform" else str(item["step"])
        if item["status"] == "verified":
            report_count = len(item["reports"])
            report_word = "report" if report_count == 1 else "reports"
            ev_suffix = " (events matched)" if events_checked else ""
            lines.append(
                f"PASS {item['id']} {step_label} ({item['agent']}) \u2014 "
                f"{item['inputs_replayed']} inputs replayed, {report_count} {report_word} matched{ev_suffix}"
            )
        elif item["status"] == "unreplayable":
            lines.append(f"UNREPLAYABLE {item['id']} {step_label} ({item['agent']}) [{item['reason']}] \u2014 {item['detail']}")
        else:
            lines.append(f"FAIL {item['id']} {step_label} ({item['agent']}) [{item['reason']}] \u2014 {item['detail']}")
    lines.append(
        f"Verified {report['verified']}/{report['checked']} tries "
        f"({report['mismatched']} mismatched, {report['unreplayable']} unreplayable)."
    )
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(_child_main())
