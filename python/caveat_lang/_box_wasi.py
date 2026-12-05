"""Deny-by-default WASI 0.2 host for boxed tasks under Wasmtime (from 1.7.0).

This module runs inside the boxed child process (``python -m caveat_lang._box``)
and gives a component the same WASI 0.2 calls, with the same answers, as the
Node box's shim (``createWasiShim`` in ``kit/lib/box-worker.mjs``):

- ``wasi:cli``: no arguments, no environment and no working folder; stdin is
  empty and stdout and stderr are discarded.
- ``wasi:clocks``: both clocks read zero unless ``grant.clock``; a wait
  returns at once.
- ``wasi:random``: secure random numbers trap unless ``grant.random``; the
  insecure calls give zeros without it.
- ``wasi:filesystem``: only the folders in ``grant.dirs``; every call crosses
  to the parent process, which confines the path.
- ``wasi:http``: every request crosses to the parent process, which applies
  the origin allowlist.
- ``wasi:sockets``: always denied.

It reaches nothing itself: clocks, random numbers, files and web calls all come
through the child's bridge (``_ChildHostBridge`` in ``_box.py``), and the
Wasmtime classes come from the caller's engine module.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any, Callable, Dict, List, Optional, Tuple, Union, cast

_WASI_02_VERSION = re.compile(r"^0\.2\.\d+")
_MAX_STREAM_CHUNK_BYTES = 196608
_MAX_CHECK_WRITE_BYTES = 65536
_MAX_RANDOM_BYTES = 16 * 1024 * 1024
_MAX_HTTP_RESPONSES_PER_TRY = 32
_FNV_PRIME_64 = 0x100000001B3
_MASK_64 = 0xFFFFFFFFFFFFFFFF
_MAX_REP = 0xFFFFFFFF

# A request's parts are checked by the rules of WASI's reference host
# (Wasmtime's wasi-http, through the http crate), so a task gets the same
# refusals on both boxes and on Wasmtime's own host (D132, D136).
_AUTHORITY = re.compile(r"[A-Za-z0-9!$&'()*+,\-.:;=@\[\]_~%]+")
_TOKEN = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
# The http crate takes any scheme of up to 64 of these; only http and https are sent.
_SCHEME = re.compile(r"[A-Za-z0-9+.~\-]{0,64}")
# Headers WASI's reference host does not let a guest set.
_FORBIDDEN_HEADERS = frozenset(
    (
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "transfer-encoding",
        "upgrade",
        "host",
        "http2-settings",
    )
)

# Host resource type ids. A resource that an interface `use`s from another
# interface is the same resource, so it is defined once, where it is declared.
_ERROR = 1
_POLLABLE = 2
_INPUT_STREAM = 3
_OUTPUT_STREAM = 4
_TERMINAL_INPUT = 5
_TERMINAL_OUTPUT = 6
_DESCRIPTOR = 7
_DIRECTORY_ENTRY_STREAM = 8
_FIELDS = 9
_INCOMING_REQUEST = 10
_OUTGOING_REQUEST = 11
_REQUEST_OPTIONS = 12
_RESPONSE_OUTPARAM = 13
_INCOMING_RESPONSE = 14
_INCOMING_BODY = 15
_FUTURE_TRAILERS = 16
_OUTGOING_RESPONSE = 17
_OUTGOING_BODY = 18
_FUTURE_INCOMING_RESPONSE = 19
_NETWORK = 20
_RESOLVE_ADDRESS_STREAM = 21
_TCP_SOCKET = 22
_UDP_SOCKET = 23
_INCOMING_DATAGRAM_STREAM = 24
_OUTGOING_DATAGRAM_STREAM = 25


class GuestExit(Exception):
    """``wasi:cli/exit`` ends the try, as the Node box's WasiExitError does."""

    def __init__(self, code: int) -> None:
        super().__init__(f"component called wasi:cli/exit with status {code}")
        self.code = code


class _StreamClosed(Exception):
    pass


class _StreamFailed(Exception):
    def __init__(self, message: str, code: Optional[str] = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class _HostObject:
    _rep = 0


class _Error(_HostObject):
    def __init__(self, message: str, code: Optional[str] = None) -> None:
        self.message = message
        # The filesystem error code `filesystem-error-code` gives back, if any.
        self.code = code


class _Pollable(_HostObject):
    pass


class _InputStream(_HostObject):
    """Reads chunks of at most 196608 bytes; `None` from `read_chunk` closes it."""

    def __init__(self, read_chunk: Callable[[int], Optional[bytes]]) -> None:
        self._read_chunk = read_chunk
        self._closed = False

    def read(self, length: int) -> bytes:
        if self._closed:
            raise _StreamClosed()
        want = min(max(int(length), 0), _MAX_STREAM_CHUNK_BYTES)
        chunk = self._read_chunk(want)
        if chunk is None:
            self._closed = True
            raise _StreamClosed()
        return chunk


class _OutputStream(_HostObject):
    def __init__(self, write_chunk: Callable[[bytes], None], limit: Optional[int] = None) -> None:
        self._write_chunk = write_chunk
        self._limit = limit
        self._written = 0

    def check_write(self) -> int:
        if self._limit is None:
            return _MAX_CHECK_WRITE_BYTES
        if self._written >= self._limit:
            return 0
        return min(_MAX_CHECK_WRITE_BYTES, self._limit - self._written)

    def write(self, contents: bytes) -> None:
        if self._limit is not None and self._written + len(contents) > self._limit:
            raise _StreamFailed("output stream size limit exceeded")
        self._written += len(contents)
        self._write_chunk(bytes(contents))

    def write_zeroes(self, length: int) -> None:
        if length > 0:
            self.write(bytes(min(int(length), _MAX_CHECK_WRITE_BYTES)))

    def splice(self, source: _InputStream, length: int) -> int:
        data = source.read(length)
        self.write(data)
        return len(data)


def _discard(_data: bytes) -> None:
    return None


def _normalize_guest_path(rel_path: Any) -> str:
    """Drops empty and `.` segments, as the Node shim's normalizeGuestPath does (D118)."""
    return "/".join(part for part in str(rel_path or "").split("/") if part and part != ".")


def _fnv1a64(data: bytes, basis: int) -> int:
    value = basis
    for byte in data:
        value ^= byte
        value = (value * _FNV_PRIME_64) & _MASK_64
    return value


class _Descriptor(_HostObject):
    def __init__(self, dir_index: int, mode: str, rel_path: str, fd: Optional[int], is_dir: bool) -> None:
        self.dir_index = dir_index
        self.mode = mode
        self.rel_path = rel_path
        self.fd = fd
        self.is_dir = is_dir
        self.on_close: Optional[Callable[[int], Any]] = None

    def join(self, sub_path: Any) -> str:
        return _normalize_guest_path(f"{self.rel_path}/{sub_path if sub_path is not None else ''}")

    def close(self) -> None:
        # Dropping a file's last handle closes it in the parent, so that the
        # try's open-file limit counts files the guest still holds (D126).
        fd = self.fd
        self.fd = None
        if fd is not None and self.on_close is not None:
            self.on_close(fd)


class _DirectoryEntryStream(_HostObject):
    def __init__(self, entries: Sequence[Mapping[str, Any]]) -> None:
        self.entries = list(entries)
        self.index = 0


class _Fields(_HostObject):
    def __init__(self, entries: Sequence[Tuple[Any, Any]] = (), immutable: bool = False) -> None:
        self.entries: List[Tuple[str, bytes]] = [(str(name).lower(), _field_bytes(value)) for name, value in entries]
        # A request's or a response's own headers cannot be changed (D136).
        self.immutable = immutable

    def get(self, name: str) -> List[bytes]:
        lower = str(name).lower()
        return [value for key, value in self.entries if key.lower() == lower]

    def has(self, name: str) -> bool:
        lower = str(name).lower()
        return any(key.lower() == lower for key, _ in self.entries)

    def delete(self, name: str) -> None:
        lower = str(name).lower()
        self.entries = [(key, value) for key, value in self.entries if key.lower() != lower]

    def append(self, name: str, value: Any) -> None:
        self.entries.append((str(name), _field_bytes(value)))


def _field_bytes(value: Any) -> bytes:
    """A field value's bytes. A text value is a header the parent read, one character per byte (D133)."""
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value)
    text = str(value)
    try:
        return text.encode("latin-1")
    except UnicodeEncodeError:
        return text.encode("utf-8")


def _header_error(name: str, values: Sequence[bytes] = ()) -> Optional[str]:
    """The header-error WASI's reference host gives for a field, before it checks mutability (D136)."""
    if not _TOKEN.fullmatch(name):
        return "invalid-syntax"
    if name.lower() in _FORBIDDEN_HEADERS:
        return "forbidden"
    for value in values:
        if any((byte < 0x20 and byte != 0x09) or byte == 0x7F for byte in value):
            return "invalid-syntax"
    return None


def _valid_authority(text: str) -> bool:
    """The http crate's rule for an authority, as Wasmtime applies it (D132)."""
    if not _AUTHORITY.fullmatch(text):
        return False
    colons = 0
    opened = closed = percent = False
    at = -1
    for index, char in enumerate(text):
        if char == ":":
            if colons >= 8:
                return False
            colons += 1
        elif char == "[":
            if percent or opened:
                return False
            opened = True
        elif char == "]":
            if not opened or closed:
                return False
            closed = True
            colons = 0
            percent = False
        elif char == "@":
            # What came before was the user part, whose colons and escapes are allowed.
            at = index
            colons = 0
            percent = False
        elif char == "%":
            percent = True
    return opened == closed and colons <= 1 and at != len(text) - 1 and not percent


def _valid_path_with_query(text: str) -> bool:
    """The http crate's rule for a request's path and query, as Wasmtime applies it (D132)."""
    in_query = False
    for char in text:
        code = ord(char)
        if code == 0x23:  # '#' begins the fragment, which is not sent
            return True
        if code >= 0x7F:  # DEL and every non-ASCII character
            continue
        if not in_query and code == 0x3F:
            in_query = True
            continue
        if in_query:
            allowed = code == 0x21 or 0x24 <= code <= 0x3B or code == 0x3D or 0x3F <= code <= 0x7E
        else:
            allowed = code in (0x21, 0x22, 0x3D) or 0x24 <= code <= 0x3B or 0x40 <= code <= 0x5F or 0x61 <= code <= 0x7E
        if not allowed:
            return False
    return True


def _request_target(path_with_query: Optional[str]) -> str:
    """The request line's target: the path as the task set it, without its
    fragment, with each byte outside printable ASCII percent-encoded (D132)."""
    path = (path_with_query or "").split("#", 1)[0]
    if not path.startswith("/"):
        path = "/" + path
    return "".join(chr(byte) if 0x21 <= byte <= 0x7E else f"%{byte:02X}" for byte in path.encode("utf-8"))


class _OutgoingBody(_HostObject):
    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max_bytes
        self.chunks: List[bytes] = []
        self.stream_taken = False

    def collect(self) -> bytes:
        return b"".join(self.chunks)


class _OutgoingRequest(_HostObject):
    def __init__(self, headers: _Fields, max_body_bytes: int, variant_cls: Any) -> None:
        self.headers = headers
        self.method: Any = variant_cls("get")
        self.scheme: Any = variant_cls("HTTPS")
        self.authority: Optional[str] = None
        self.path_with_query: Optional[str] = "/"
        self.body = _OutgoingBody(max_body_bytes)
        self.body_taken = False


class _RequestOptions(_HostObject):
    def __init__(self) -> None:
        self.connect_timeout: Optional[int] = None
        self.first_byte_timeout: Optional[int] = None
        self.between_bytes_timeout: Optional[int] = None


class _IncomingResponse(_HostObject):
    def __init__(self, response_id: int, status: int, headers: _Fields) -> None:
        self.response_id = response_id
        self.status = status
        self.headers = headers
        self.consumed = False


class _IncomingBody(_HostObject):
    def __init__(self, response_id: int) -> None:
        self.response_id = response_id
        self.stream_taken = False


class _FutureTrailers(_HostObject):
    def __init__(self) -> None:
        self.taken = False


class _FutureIncomingResponse(_HostObject):
    def __init__(self, outcome: Any) -> None:
        self.outcome = outcome
        self.taken = False


class _Placeholder(_HostObject):
    """A resource the box declares but never hands out (sockets, terminals, servers)."""


def _deny_with_trap(*_args: Any) -> Any:
    raise PermissionError("access-denied")


class WasiHost:
    """One try's WASI host: its handle table, open responses and definitions."""

    def __init__(self, component_ns: Any, bridge: Any, grant: Mapping[str, Any]) -> None:
        self._ns = component_ns
        self._variant = component_ns.Variant
        self._record = component_ns.Record
        self._bridge = bridge
        self._grant = grant
        self._objects: Dict[int, _HostObject] = {}
        self._counts: Dict[int, int] = {}
        self._next_rep = 1
        self._http_bodies: Dict[int, List[Any]] = {}
        self._next_response_id = 1
        self._definers: Dict[str, Callable[[Any], None]] = {
            "wasi:io/error": self._define_io_error,
            "wasi:io/poll": self._define_io_poll,
            "wasi:io/streams": self._define_io_streams,
            "wasi:cli/environment": self._define_cli_environment,
            "wasi:cli/exit": self._define_cli_exit,
            "wasi:cli/stdin": self._define_cli_stdin,
            "wasi:cli/stdout": self._define_cli_stdout,
            "wasi:cli/stderr": self._define_cli_stderr,
            "wasi:cli/terminal-input": self._define_cli_terminal_input,
            "wasi:cli/terminal-output": self._define_cli_terminal_output,
            "wasi:cli/terminal-stdin": self._define_cli_terminal_stdin,
            "wasi:cli/terminal-stdout": self._define_cli_terminal_stdout,
            "wasi:cli/terminal-stderr": self._define_cli_terminal_stderr,
            "wasi:clocks/wall-clock": self._define_wall_clock,
            "wasi:clocks/monotonic-clock": self._define_monotonic_clock,
            "wasi:random/random": self._define_random,
            "wasi:random/insecure": self._define_random_insecure,
            "wasi:random/insecure-seed": self._define_random_insecure_seed,
            "wasi:filesystem/types": self._define_filesystem_types,
            "wasi:filesystem/preopens": self._define_filesystem_preopens,
            "wasi:http/types": self._define_http_types,
            "wasi:http/outgoing-handler": self._define_http_outgoing_handler,
            "wasi:sockets/instance-network": self._define_sockets_instance_network,
            "wasi:sockets/network": self._define_sockets_network,
            "wasi:sockets/ip-name-lookup": self._define_sockets_ip_name_lookup,
            "wasi:sockets/tcp": self._define_sockets_tcp,
            "wasi:sockets/tcp-create-socket": self._define_sockets_tcp_create_socket,
            "wasi:sockets/udp": self._define_sockets_udp,
            "wasi:sockets/udp-create-socket": self._define_sockets_udp_create_socket,
        }

    # ------------------------------------------------------------ linking

    def interface_base(self, import_name: str) -> Optional[str]:
        """The interface this host defines for ``import_name``, or None."""
        base, sep, version = import_name.partition("@")
        if not sep or base not in self._definers or not _WASI_02_VERSION.match(version):
            return None
        return base

    def define(self, root: Any, import_names: Sequence[str]) -> None:
        """Defines every WASI interface the component imports, under its exact name.

        Raises ``RuntimeError`` for a WASI import this host does not provide,
        as the Node shim does when the component is instantiated.
        """
        for name in import_names:
            if not name.startswith("wasi:"):
                continue
            base = self.interface_base(name)
            if base is None:
                raise RuntimeError(f"disallowed component import {name}")
            with root.add_instance(name) as instance:
                self._definers[base](instance)

    # ------------------------------------------------------------ handles

    def _resource(self, instance: Any, name: str, kind: int) -> None:
        instance.add_resource(name, self._ns.ResourceType.host(kind), self._drop)

    def _own(self, obj: _HostObject, kind: int) -> Any:
        rep = obj._rep
        if not rep or self._objects.get(rep) is not obj:
            if self._next_rep > _MAX_REP:
                raise RuntimeError("the try has created too many resources")
            rep = self._next_rep
            self._next_rep += 1
            obj._rep = rep
            self._objects[rep] = obj
            self._counts[rep] = 0
        self._counts[rep] += 1
        return self._ns.ResourceHost.own(rep, kind)

    def _get(self, store: Any, handle: Any, kind: int) -> Any:
        host = handle.to_host(store)
        if host.type != kind:
            raise TypeError("a resource of another type was passed to the host")
        obj = self._objects.get(host.rep)
        if obj is None:
            raise RuntimeError("a resource the host no longer holds was passed to the host")
        return obj

    def _take(self, store: Any, handle: Any, kind: int) -> Any:
        """An owned handle the guest gives the host: it is the host's to drop."""
        obj = self._get(store, handle, kind)
        self._release(obj._rep)
        return obj

    def _drop(self, _store: Any, rep: int) -> None:
        self._release(rep)

    def _end_borrows(self, store: Any, *values: Any) -> None:
        """Ends the borrows of handles a call does not otherwise use.

        Wasmtime traps a host call that returns while a borrowed handle it was
        given is still open; converting the handle ends the borrow.
        """
        for value in values:
            if callable(getattr(value, "to_host", None)):
                value.to_host(store)

    def _release(self, rep: int) -> None:
        count = self._counts.get(rep)
        if count is None:
            return
        if count > 1:
            self._counts[rep] = count - 1
            return
        del self._counts[rep]
        obj = self._objects.pop(rep)
        if isinstance(obj, _Descriptor):
            obj.close()
        # A response body the guest can no longer read no longer counts
        # toward the responses a try may hold (D135).
        elif isinstance(obj, _IncomingBody) or (isinstance(obj, _IncomingResponse) and not obj.consumed):
            self._http_bodies.pop(obj.response_id, None)
        elif isinstance(obj, _FutureIncomingResponse) and not obj.taken and isinstance(obj.outcome, _IncomingResponse):
            self._http_bodies.pop(obj.outcome.response_id, None)

    # ------------------------------------------------------------ values

    def _stream_error(self, error: Exception) -> Any:
        """`stream-error` untagged: None is `closed`, an error handle is `last-operation-failed`."""
        if isinstance(error, _StreamFailed):
            return self._own(_Error(error.message, error.code), _ERROR)
        return None

    def _datetime(self, seconds: int, nanoseconds: int) -> Any:
        value = self._record()
        value.seconds = int(seconds)
        value.nanoseconds = int(nanoseconds)
        return value

    def _stat_record(self, meta: Mapping[str, Any]) -> Any:
        value = self._record()
        value.type = str(meta.get("type", "unknown"))
        setattr(value, "link-count", 1)
        value.size = int(meta.get("size", 0))
        setattr(value, "data-access-timestamp", None)
        setattr(value, "data-modification-timestamp", None)
        setattr(value, "status-change-timestamp", None)
        return value

    def _metadata_hash(self, dir_index: int, rel_path: str) -> Any:
        data = f"{dir_index}\0{_normalize_guest_path(rel_path)}".encode()
        value = self._record()
        value.lower = _fnv1a64(data, 0xCBF29CE484222325)
        value.upper = _fnv1a64(data, 0x84222325CBF29CE4)
        return value

    def _http_error(self, tag: Any) -> Any:
        """The wasi:http error-code for a refusal the parent names.

        A case's optional payload lowers from None. DNS-error carries a
        record; without one the guest would trap (D127).
        """
        name = str(tag or "HTTP-request-denied")
        if name == "DNS-error":
            payload = self._record()
            payload.rcode = None
            setattr(payload, "info-code", None)
            return self._variant(name, payload)
        return self._variant(name)

    # ------------------------------------------------------------ wasi:io

    def _define_io_error(self, instance: Any) -> None:
        self._resource(instance, "error", _ERROR)
        instance.add_func(
            "[method]error.to-debug-string",
            lambda store, this: self._get(store, this, _ERROR).message,
        )

    def _define_io_poll(self, instance: Any) -> None:
        self._resource(instance, "pollable", _POLLABLE)

        def ready(store: Any, this: Any) -> bool:
            self._get(store, this, _POLLABLE)
            return True

        def block(store: Any, this: Any) -> None:
            self._get(store, this, _POLLABLE)
            return None

        def poll(store: Any, pollables: Sequence[Any]) -> List[int]:
            # Every pollable the box makes is ready, so a poll answers all of them.
            for pollable in pollables:
                self._get(store, pollable, _POLLABLE)
            return list(range(len(pollables)))

        instance.add_func("[method]pollable.ready", ready)
        instance.add_func("[method]pollable.block", block)
        instance.add_func("poll", poll)

    def _define_io_streams(self, instance: Any) -> None:
        self._resource(instance, "input-stream", _INPUT_STREAM)
        self._resource(instance, "output-stream", _OUTPUT_STREAM)

        def read(store: Any, this: Any, length: int) -> Any:
            try:
                return self._get(store, this, _INPUT_STREAM).read(length)
            except (_StreamClosed, _StreamFailed) as error:
                return self._stream_error(error)

        def skip(store: Any, this: Any, length: int) -> Any:
            try:
                return len(self._get(store, this, _INPUT_STREAM).read(length))
            except (_StreamClosed, _StreamFailed) as error:
                return self._stream_error(error)

        def subscribe(store: Any, this: Any) -> Any:
            self._end_borrows(store, this)
            return self._own(_Pollable(), _POLLABLE)

        def check_write(store: Any, this: Any) -> Any:
            return self._get(store, this, _OUTPUT_STREAM).check_write()

        def written(action: Callable[..., None]) -> Callable[..., Any]:
            # result<_, stream-error> is tagged in wasmtime-py: Variant('ok') or Variant('err', ...).
            def run(store: Any, this: Any, *args: Any) -> Any:
                stream = self._get(store, this, _OUTPUT_STREAM)
                try:
                    action(stream, *args)
                except (_StreamClosed, _StreamFailed) as error:
                    return self._variant("err", self._stream_error(error))
                return self._variant("ok")

            return run

        def splice(store: Any, this: Any, source: Any, length: int) -> Any:
            stream = self._get(store, this, _OUTPUT_STREAM)
            try:
                return stream.splice(self._get(store, source, _INPUT_STREAM), length)
            except (_StreamClosed, _StreamFailed) as error:
                return self._stream_error(error)

        instance.add_func("[method]input-stream.read", read)
        instance.add_func("[method]input-stream.blocking-read", read)
        instance.add_func("[method]input-stream.skip", skip)
        instance.add_func("[method]input-stream.blocking-skip", skip)
        instance.add_func("[method]input-stream.subscribe", subscribe)
        instance.add_func("[method]output-stream.check-write", check_write)
        instance.add_func("[method]output-stream.write", written(lambda s, data: s.write(data)))
        instance.add_func("[method]output-stream.blocking-write-and-flush", written(lambda s, data: s.write(data)))
        instance.add_func("[method]output-stream.flush", written(lambda s: None))
        instance.add_func("[method]output-stream.blocking-flush", written(lambda s: None))
        instance.add_func("[method]output-stream.write-zeroes", written(lambda s, n: s.write_zeroes(n)))
        instance.add_func(
            "[method]output-stream.blocking-write-zeroes-and-flush", written(lambda s, n: s.write_zeroes(n))
        )
        instance.add_func("[method]output-stream.splice", splice)
        instance.add_func("[method]output-stream.blocking-splice", splice)
        instance.add_func("[method]output-stream.subscribe", subscribe)

    # ------------------------------------------------------------ wasi:cli

    def _define_cli_environment(self, instance: Any) -> None:
        instance.add_func("get-environment", lambda store: [])
        instance.add_func("get-arguments", lambda store: [])
        instance.add_func("initial-cwd", lambda store: None)

    def _define_cli_exit(self, instance: Any) -> None:
        def exit_(store: Any, status: Any) -> None:
            raise GuestExit(1 if getattr(status, "tag", "ok") == "err" else 0)

        instance.add_func("exit", exit_)

    def _define_cli_stdin(self, instance: Any) -> None:
        instance.add_func("get-stdin", lambda store: self._own(_InputStream(lambda _want: None), _INPUT_STREAM))

    def _define_cli_stdout(self, instance: Any) -> None:
        instance.add_func("get-stdout", lambda store: self._own(_OutputStream(_discard), _OUTPUT_STREAM))

    def _define_cli_stderr(self, instance: Any) -> None:
        instance.add_func("get-stderr", lambda store: self._own(_OutputStream(_discard), _OUTPUT_STREAM))

    def _define_cli_terminal_input(self, instance: Any) -> None:
        self._resource(instance, "terminal-input", _TERMINAL_INPUT)

    def _define_cli_terminal_output(self, instance: Any) -> None:
        self._resource(instance, "terminal-output", _TERMINAL_OUTPUT)

    def _define_cli_terminal_stdin(self, instance: Any) -> None:
        instance.add_func("get-terminal-stdin", lambda store: None)

    def _define_cli_terminal_stdout(self, instance: Any) -> None:
        instance.add_func("get-terminal-stdout", lambda store: None)

    def _define_cli_terminal_stderr(self, instance: Any) -> None:
        instance.add_func("get-terminal-stderr", lambda store: None)

    # ------------------------------------------------------------ wasi:clocks

    def _define_wall_clock(self, instance: Any) -> None:
        def now(store: Any) -> Any:
            seconds, nanoseconds = self._bridge.wasi_wall_clock_now()
            return self._datetime(seconds, nanoseconds)

        instance.add_func("now", now)
        instance.add_func("resolution", lambda store: self._datetime(0, 1_000_000))

    def _define_monotonic_clock(self, instance: Any) -> None:
        instance.add_func("now", lambda store: int(self._bridge.wasi_monotonic_clock_now()))
        instance.add_func("resolution", lambda store: 1000)
        # Time does not pass inside the box: a wait is ready at once.
        instance.add_func("subscribe-instant", lambda store, when: self._own(_Pollable(), _POLLABLE))
        instance.add_func("subscribe-duration", lambda store, when: self._own(_Pollable(), _POLLABLE))

    # ------------------------------------------------------------ wasi:random

    def _define_random(self, instance: Any) -> None:
        instance.add_func("get-random-bytes", lambda store, length: self._bridge.wasi_random_bytes(length))
        instance.add_func("get-random-u64", lambda store: int.from_bytes(self._bridge.wasi_random_bytes(8), "little"))

    def _define_random_insecure(self, instance: Any) -> None:
        def insecure_bytes(store: Any, length: int) -> bytes:
            if length < 0 or length > _MAX_RANDOM_BYTES:
                raise ValueError("invalid random byte count")
            if not self._grant.get("random"):
                return bytes(length)
            return bytes(self._bridge.wasi_random_bytes(length))

        def insecure_u64(store: Any) -> int:
            if not self._grant.get("random"):
                return 0
            return int.from_bytes(self._bridge.wasi_random_bytes(8), "little")

        instance.add_func("get-insecure-random-bytes", insecure_bytes)
        instance.add_func("get-insecure-random-u64", insecure_u64)

    def _define_random_insecure_seed(self, instance: Any) -> None:
        instance.add_func("insecure-seed", lambda store: tuple(self._bridge.wasi_insecure_seed()))

    # ------------------------------------------------------------ wasi:filesystem

    def _define_filesystem_preopens(self, instance: Any) -> None:
        def get_directories(store: Any) -> List[Tuple[Any, str]]:
            return [
                (self._own(self._descriptor(index, mode, "", None, True), _DESCRIPTOR), guest)
                for index, guest, mode in self._bridge.wasi_fs_preopens()
            ]

        instance.add_func("get-directories", get_directories)

    def _descriptor(self, dir_index: int, mode: str, rel_path: str, fd: Optional[int], is_dir: bool) -> _Descriptor:
        descriptor = _Descriptor(dir_index, mode, rel_path, fd, is_dir)
        descriptor.on_close = self._bridge.wasi_fs_close
        return descriptor

    def _fs_read(self, descriptor: _Descriptor, length: int, offset: int) -> Union[str, Tuple[bytes, bool]]:
        if descriptor.fd is None:
            return "bad-descriptor"
        meta = self._bridge.wasi_fs_read(descriptor.fd, int(offset), min(int(length), _MAX_STREAM_CHUNK_BYTES))
        if not meta.get("ok"):
            return str(meta.get("error_code", "io"))
        return (bytes(meta.get("bytes") or b""), bool(meta.get("eof")))

    def _fs_write(self, descriptor: _Descriptor, data: bytes, offset: int) -> Any:
        if descriptor.fd is None:
            return "bad-descriptor"
        if descriptor.mode != "rw":
            return "read-only"
        meta = self._bridge.wasi_fs_write(descriptor.fd, int(offset), bytes(data))
        if not meta.get("ok"):
            return str(meta.get("error_code", "io"))
        return int(meta.get("written", 0))

    def _fs_stat(self, descriptor: _Descriptor, rel_path: str, no_follow: bool) -> Any:
        meta = self._bridge.wasi_fs_stat(descriptor.dir_index, rel_path, no_follow=no_follow)
        if not meta.get("ok"):
            return str(meta.get("error_code", "io"))
        return self._stat_record(meta)

    def _define_filesystem_types(self, instance: Any) -> None:
        self._resource(instance, "descriptor", _DESCRIPTOR)
        self._resource(instance, "directory-entry-stream", _DIRECTORY_ENTRY_STREAM)

        def descriptor(store: Any, this: Any) -> _Descriptor:
            return cast(_Descriptor, self._get(store, this, _DESCRIPTOR))

        def read_via_stream(store: Any, this: Any, offset: int) -> Any:
            target = descriptor(store, this)
            cursor = [int(offset)]

            def read_chunk(want: int) -> Optional[bytes]:
                result = self._fs_read(target, want, cursor[0])
                if isinstance(result, str):
                    # A failed read is `last-operation-failed`, not a trap (D128).
                    raise _StreamFailed(result, result)
                chunk, eof = result
                cursor[0] += len(chunk)
                if not chunk and eof:
                    return None
                return chunk

            return self._own(_InputStream(read_chunk), _INPUT_STREAM)

        def write_via_stream(store: Any, this: Any, offset: int) -> Any:
            target = descriptor(store, this)
            cursor = [int(offset)]

            def write_chunk(data: bytes) -> None:
                result = self._fs_write(target, data, cursor[0])
                if isinstance(result, str):
                    raise _StreamFailed(result, result)
                cursor[0] += result

            return self._own(_OutputStream(write_chunk), _OUTPUT_STREAM)

        def get_flags(store: Any, this: Any) -> Any:
            target = descriptor(store, this)
            flags = {"read"}
            if target.mode == "rw":
                flags.add("write")
                if target.is_dir:
                    flags.add("mutate-directory")
            return flags

        def get_type(store: Any, this: Any) -> Any:
            # result<descriptor-type, error-code> is tagged: both sides are enums.
            return self._variant("ok", "directory" if descriptor(store, this).is_dir else "regular-file")

        def read(store: Any, this: Any, length: int, offset: int) -> Any:
            return self._fs_read(descriptor(store, this), length, offset)

        def write(store: Any, this: Any, data: bytes, offset: int) -> Any:
            return self._fs_write(descriptor(store, this), data, offset)

        def read_directory(store: Any, this: Any) -> Any:
            target = descriptor(store, this)
            meta = self._bridge.wasi_fs_readdir(target.dir_index, target.rel_path)
            if not meta.get("ok"):
                return str(meta.get("error_code", "io"))
            return self._own(_DirectoryEntryStream(meta.get("entries") or ()), _DIRECTORY_ENTRY_STREAM)

        def create_directory_at(store: Any, this: Any, path: str) -> Any:
            target = descriptor(store, this)
            if target.mode != "rw":
                return "read-only"
            meta = self._bridge.wasi_fs_mkdir(target.dir_index, target.join(path))
            return None if meta.get("ok") else str(meta.get("error_code", "io"))

        def stat(store: Any, this: Any) -> Any:
            target = descriptor(store, this)
            return self._fs_stat(target, target.rel_path, False)

        def stat_at(store: Any, this: Any, path_flags: Any, path: str) -> Any:
            target = descriptor(store, this)
            return self._fs_stat(target, target.join(path), "symlink-follow" not in path_flags)

        def open_at(store: Any, this: Any, path_flags: Any, path: str, open_flags: Any, flags: Any) -> Any:
            target = descriptor(store, this)
            rel_path = target.join(path)
            meta = self._bridge.wasi_fs_open(
                target.dir_index,
                rel_path,
                create="create" in open_flags,
                directory="directory" in open_flags,
                exclusive="exclusive" in open_flags,
                truncate="truncate" in open_flags,
                write="write" in flags or "mutate-directory" in flags,
            )
            if not meta.get("ok"):
                return str(meta.get("error_code", "io"))
            fd = meta.get("fd")
            opened = self._descriptor(
                target.dir_index, target.mode, rel_path, fd if isinstance(fd, int) else None, bool(meta.get("is_dir"))
            )
            return self._own(opened, _DESCRIPTOR)

        def unlink_file_at(store: Any, this: Any, path: str) -> Any:
            target = descriptor(store, this)
            if target.mode != "rw":
                return "read-only"
            meta = self._bridge.wasi_fs_unlink(target.dir_index, target.join(path))
            return None if meta.get("ok") else str(meta.get("error_code", "io"))

        def is_same_object(store: Any, this: Any, other: Any) -> bool:
            first = descriptor(store, this)
            second = descriptor(store, other)
            return first.dir_index == second.dir_index and _normalize_guest_path(
                first.rel_path
            ) == _normalize_guest_path(second.rel_path)

        def metadata_hash(store: Any, this: Any) -> Any:
            target = descriptor(store, this)
            return self._metadata_hash(target.dir_index, target.rel_path)

        def metadata_hash_at(store: Any, this: Any, path_flags: Any, path: str) -> Any:
            target = descriptor(store, this)
            rel_path = target.join(path)
            meta = self._bridge.wasi_fs_stat(target.dir_index, rel_path, no_follow="symlink-follow" not in path_flags)
            if not meta.get("ok"):
                return str(meta.get("error_code", "io"))
            return self._metadata_hash(target.dir_index, rel_path)

        def unsupported(store: Any, *args: Any) -> str:
            # result<_, error-code> and result<own<...>, error-code> are untagged: the code is the error.
            self._end_borrows(store, *args)
            return "unsupported"

        def readlink_at(store: Any, this: Any, path: str) -> Any:
            # result<string, error-code> is tagged: both sides lower from str.
            self._end_borrows(store, this)
            return self._variant("err", "unsupported")

        def read_directory_entry(store: Any, this: Any) -> Any:
            stream = self._get(store, this, _DIRECTORY_ENTRY_STREAM)
            if stream.index >= len(stream.entries):
                return None
            entry = stream.entries[stream.index]
            stream.index += 1
            value = self._record()
            value.type = str(entry.get("type", "unknown"))
            value.name = str(entry.get("name", ""))
            return value

        def filesystem_error_code(store: Any, error: Any) -> Any:
            return self._get(store, error, _ERROR).code

        method = "[method]descriptor."
        instance.add_func(method + "read-via-stream", read_via_stream)
        instance.add_func(method + "write-via-stream", write_via_stream)
        instance.add_func(method + "get-flags", get_flags)
        instance.add_func(method + "get-type", get_type)
        instance.add_func(method + "read", read)
        instance.add_func(method + "write", write)
        instance.add_func(method + "read-directory", read_directory)
        instance.add_func(method + "create-directory-at", create_directory_at)
        instance.add_func(method + "stat", stat)
        instance.add_func(method + "stat-at", stat_at)
        instance.add_func(method + "open-at", open_at)
        instance.add_func(method + "unlink-file-at", unlink_file_at)
        instance.add_func(method + "is-same-object", is_same_object)
        instance.add_func(method + "metadata-hash", metadata_hash)
        instance.add_func(method + "metadata-hash-at", metadata_hash_at)
        for name in (
            "append-via-stream",
            "advise",
            "sync-data",
            "sync",
            "set-size",
            "set-times",
            "set-times-at",
            "link-at",
            "remove-directory-at",
            "rename-at",
            "symlink-at",
        ):
            instance.add_func(method + name, unsupported)
        instance.add_func(method + "readlink-at", readlink_at)
        instance.add_func("[method]directory-entry-stream.read-directory-entry", read_directory_entry)
        instance.add_func("filesystem-error-code", filesystem_error_code)

    # ------------------------------------------------------------ wasi:http

    def _define_http_types(self, instance: Any) -> None:
        for name, kind in (
            ("fields", _FIELDS),
            ("incoming-request", _INCOMING_REQUEST),
            ("outgoing-request", _OUTGOING_REQUEST),
            ("request-options", _REQUEST_OPTIONS),
            ("response-outparam", _RESPONSE_OUTPARAM),
            ("incoming-response", _INCOMING_RESPONSE),
            ("incoming-body", _INCOMING_BODY),
            ("future-trailers", _FUTURE_TRAILERS),
            ("outgoing-response", _OUTGOING_RESPONSE),
            ("outgoing-body", _OUTGOING_BODY),
            ("future-incoming-response", _FUTURE_INCOMING_RESPONSE),
        ):
            self._resource(instance, name, kind)
        # A `result` with no payloads is tagged.
        ok = self._variant("ok")
        err = self._variant("err")

        def fields(store: Any, this: Any) -> _Fields:
            return cast(_Fields, self._get(store, this, _FIELDS))

        # result<_, header-error> is untagged: None is `ok`, a header-error `err`.
        def refusal(target: _Fields, name: str, values: Sequence[bytes] = ()) -> Any:
            problem = _header_error(name, values) or ("immutable" if target.immutable else None)
            return None if problem is None else self._variant(problem)

        def fields_set(store: Any, this: Any, name: str, values: Sequence[bytes]) -> Any:
            target = fields(store, this)
            refused = refusal(target, name, values)
            if refused is None:
                target.delete(name)
                for value in values:
                    target.append(name, value)
            return refused

        def fields_delete(store: Any, this: Any, name: str) -> Any:
            target = fields(store, this)
            refused = refusal(target, name)
            if refused is None:
                target.delete(name)
            return refused

        def fields_append(store: Any, this: Any, name: str, value: bytes) -> Any:
            target = fields(store, this)
            refused = refusal(target, name, [value])
            if refused is None:
                target.append(name, value)
            return refused

        def fields_from_list(store: Any, entries: Sequence[Tuple[str, bytes]]) -> Any:
            # result<own<fields>, header-error> is untagged: a handle is `ok`.
            for name, value in entries:
                problem = _header_error(name, [value])
                if problem is not None:
                    return self._variant(problem)
            return self._own(_Fields(entries), _FIELDS)

        def http_error_code(store: Any, error: Any) -> None:
            self._get(store, error, _ERROR)
            return None

        instance.add_func("http-error-code", http_error_code)
        instance.add_func("[constructor]fields", lambda store: self._own(_Fields(), _FIELDS))
        instance.add_func("[static]fields.from-list", fields_from_list)
        instance.add_func("[method]fields.get", lambda store, this, name: fields(store, this).get(name))
        instance.add_func("[method]fields.has", lambda store, this, name: fields(store, this).has(name))
        instance.add_func("[method]fields.set", fields_set)
        instance.add_func("[method]fields.delete", fields_delete)
        instance.add_func("[method]fields.append", fields_append)
        instance.add_func("[method]fields.entries", lambda store, this: list(fields(store, this).entries))
        instance.add_func(
            "[method]fields.clone", lambda store, this: self._own(_Fields(fields(store, this).entries), _FIELDS)
        )

        def request(store: Any, this: Any) -> _OutgoingRequest:
            return cast(_OutgoingRequest, self._get(store, this, _OUTGOING_REQUEST))

        def new_request(store: Any, headers: Any) -> Any:
            owned = self._take(store, headers, _FIELDS)
            max_bytes = int(self._grant.get("max_http_bytes", 0))
            return self._own(_OutgoingRequest(owned, max_bytes, self._variant), _OUTGOING_REQUEST)

        # The setters refuse what WASI's reference host refuses (D132, D136).
        def set_method(store: Any, this: Any, value: Any) -> Any:
            target = request(store, this)
            if getattr(value, "tag", None) == "other" and not _TOKEN.fullmatch(str(getattr(value, "payload", ""))):
                return err
            target.method = value
            return ok

        def set_path_with_query(store: Any, this: Any, value: Optional[str]) -> Any:
            target = request(store, this)
            if value is not None and not _valid_path_with_query(value):
                return err
            target.path_with_query = "/" if value is None else value
            return ok

        def set_scheme(store: Any, this: Any, value: Any) -> Any:
            target = request(store, this)
            if getattr(value, "tag", None) == "other" and not _SCHEME.fullmatch(str(getattr(value, "payload", ""))):
                return err
            target.scheme = value
            return ok

        def set_authority(store: Any, this: Any, value: Optional[str]) -> Any:
            target = request(store, this)
            if value is not None and not _valid_authority(value):
                return err
            target.authority = value
            return ok

        def request_body(store: Any, this: Any) -> Any:
            # result<own<outgoing-body>> is untagged: a handle is `ok`, None `err`.
            # A request's body may be taken once (D136).
            target = request(store, this)
            if target.body_taken:
                return None
            target.body_taken = True
            return self._own(target.body, _OUTGOING_BODY)

        def request_headers(store: Any, this: Any) -> Any:
            # A request's headers cannot be changed once it is made (D136).
            return self._own(_Fields(request(store, this).headers.entries, immutable=True), _FIELDS)

        instance.add_func("[constructor]outgoing-request", new_request)
        instance.add_func("[method]outgoing-request.body", request_body)
        instance.add_func("[method]outgoing-request.method", lambda store, this: request(store, this).method)
        instance.add_func("[method]outgoing-request.set-method", set_method)
        instance.add_func(
            "[method]outgoing-request.path-with-query", lambda store, this: request(store, this).path_with_query
        )
        instance.add_func("[method]outgoing-request.set-path-with-query", set_path_with_query)
        instance.add_func("[method]outgoing-request.scheme", lambda store, this: request(store, this).scheme)
        instance.add_func("[method]outgoing-request.set-scheme", set_scheme)
        instance.add_func("[method]outgoing-request.authority", lambda store, this: request(store, this).authority)
        instance.add_func("[method]outgoing-request.set-authority", set_authority)
        instance.add_func("[method]outgoing-request.headers", request_headers)

        def options(store: Any, this: Any) -> _RequestOptions:
            return cast(_RequestOptions, self._get(store, this, _REQUEST_OPTIONS))

        def option_setter(attribute: str) -> Callable[..., Any]:
            def run(store: Any, this: Any, value: Optional[int]) -> Any:
                setattr(options(store, this), attribute, value)
                return ok

            return run

        instance.add_func("[constructor]request-options", lambda store: self._own(_RequestOptions(), _REQUEST_OPTIONS))
        for wit_name, attribute in (
            ("connect-timeout", "connect_timeout"),
            ("first-byte-timeout", "first_byte_timeout"),
            ("between-bytes-timeout", "between_bytes_timeout"),
        ):
            instance.add_func(
                f"[method]request-options.{wit_name}",
                lambda store, this, attribute=attribute: getattr(options(store, this), attribute),
            )
            instance.add_func(f"[method]request-options.set-{wit_name}", option_setter(attribute))

        # A body's stream, and a response's body, may each be taken once; a
        # second call answers `err` (None), as WASI says, not a trap (D134).
        def body_write(store: Any, this: Any) -> Any:
            body = self._get(store, this, _OUTGOING_BODY)
            if body.stream_taken:
                return None
            body.stream_taken = True
            return self._own(_OutputStream(body.chunks.append, body.max_bytes), _OUTPUT_STREAM)

        def body_finish(store: Any, this: Any, trailers: Any) -> None:
            self._take(store, this, _OUTGOING_BODY)
            if trailers is not None:
                self._take(store, trailers, _FIELDS)
            return None

        instance.add_func("[method]outgoing-body.write", body_write)
        instance.add_func("[static]outgoing-body.finish", body_finish)

        def response(store: Any, this: Any) -> _IncomingResponse:
            return cast(_IncomingResponse, self._get(store, this, _INCOMING_RESPONSE))

        def consume(store: Any, this: Any) -> Any:
            target = response(store, this)
            if target.consumed:
                return None
            target.consumed = True
            return self._own(_IncomingBody(target.response_id), _INCOMING_BODY)

        def response_headers(store: Any, this: Any) -> Any:
            # A response's headers cannot be changed (D136).
            return self._own(_Fields(response(store, this).headers.entries, immutable=True), _FIELDS)

        instance.add_func("[method]incoming-response.status", lambda store, this: response(store, this).status)
        instance.add_func("[method]incoming-response.headers", response_headers)
        instance.add_func("[method]incoming-response.consume", consume)

        def body_stream(store: Any, this: Any) -> Any:
            body = self._get(store, this, _INCOMING_BODY)
            if body.stream_taken:
                return None
            body.stream_taken = True
            return self._own(_InputStream(self._http_body_reader(body.response_id)), _INPUT_STREAM)

        def body_finish_incoming(store: Any, this: Any) -> Any:
            self._take(store, this, _INCOMING_BODY)
            return self._own(_FutureTrailers(), _FUTURE_TRAILERS)

        instance.add_func("[method]incoming-body.stream", body_stream)
        instance.add_func("[static]incoming-body.finish", body_finish_incoming)

        def trailers_get(store: Any, this: Any) -> Any:
            # option<result<result<option<trailers>, error-code>>>: the outer option is
            # untagged and the middle result tagged. The box reads no trailers (D118).
            future = self._get(store, this, _FUTURE_TRAILERS)
            if future.taken:
                return self._variant("err")
            future.taken = True
            return self._variant("ok", None)

        def future_subscribe(store: Any, this: Any) -> Any:
            self._end_borrows(store, this)
            return self._own(_Pollable(), _POLLABLE)

        instance.add_func("[method]future-trailers.subscribe", future_subscribe)
        instance.add_func("[method]future-trailers.get", trailers_get)

        def response_get(store: Any, this: Any) -> Any:
            # option<result<result<incoming-response, error-code>>>: the outer option is
            # tagged; the two results are untagged, and None is the middle result's `err`.
            future = self._get(store, this, _FUTURE_INCOMING_RESPONSE)
            if future.taken:
                return self._variant("some", None)
            future.taken = True
            outcome = future.outcome
            if isinstance(outcome, _IncomingResponse):
                return self._variant("some", self._own(outcome, _INCOMING_RESPONSE))
            return self._variant("some", outcome)

        instance.add_func("[method]future-incoming-response.subscribe", future_subscribe)
        instance.add_func("[method]future-incoming-response.get", response_get)

    def _http_body_reader(self, response_id: int) -> Callable[[int], Optional[bytes]]:
        eof_reached = [False]

        def read_chunk(want: int) -> Optional[bytes]:
            if eof_reached[0]:
                return None
            entry = self._http_bodies.get(response_id)
            if entry is None:
                raise _StreamFailed("invalid HTTP response handle")
            body, offset = entry
            remaining = len(body) - offset
            if remaining <= 0:
                del self._http_bodies[response_id]
                chunk, eof = b"", True
            else:
                take = min(max(int(want), 0), _MAX_STREAM_CHUNK_BYTES, remaining)
                chunk = body[offset : offset + take]
                entry[1] = offset + take
                eof = entry[1] >= len(body)
                if eof:
                    del self._http_bodies[response_id]
            if eof:
                eof_reached[0] = True
            if not chunk and eof:
                return None
            return chunk

        return read_chunk

    def _send(self, request: _OutgoingRequest) -> Any:
        """Sends one request through the parent; gives an incoming response or an error-code."""
        if not self._grant.get("http"):
            return self._http_error("HTTP-request-denied")
        # Only http and https are sent; WASI's reference host answers any other
        # scheme with HTTP-protocol-error (D132).
        if getattr(request.scheme, "tag", None) == "other":
            return self._http_error("HTTP-protocol-error")
        authority = request.authority
        if not authority:
            return self._http_error("HTTP-request-URI-invalid")
        scheme = _decode_scheme(request.scheme)
        # The origin travels as a URL and the request target beside it, as the
        # task set it, so neither box rewrites the path (D132).
        url = f"{scheme}//{authority}/"
        # A try holds at most 32 response bodies the guest can still read, as Node's does (D135).
        if len(self._http_bodies) >= _MAX_HTTP_RESPONSES_PER_TRY:
            return self._http_error("HTTP-request-denied")
        # Header values cross as one character per byte, so the parent sends the guest's bytes (D133).
        headers = [(name, value.decode("latin-1")) for name, value in request.headers.entries]
        target = _request_target(request.path_with_query)
        reply = self._bridge.wasi_http_request(
            _decode_method(request.method), url, headers, request.body.collect(), target
        )
        if not reply.get("ok"):
            return self._http_error(reply.get("error_tag"))
        response_id = self._next_response_id
        self._next_response_id += 1
        self._http_bodies[response_id] = [bytes(reply.get("body") or b""), 0]
        response_headers = _Fields([(str(name), str(value)) for name, value in reply.get("headers") or ()])
        return _IncomingResponse(response_id, int(reply.get("status", 0)), response_headers)

    def _define_http_outgoing_handler(self, instance: Any) -> None:
        def handle(store: Any, request: Any, options: Any) -> Any:
            target = self._take(store, request, _OUTGOING_REQUEST)
            if options is not None:
                self._take(store, options, _REQUEST_OPTIONS)
            # result<own<future-incoming-response>, error-code> is untagged: a handle is `ok`.
            return self._own(_FutureIncomingResponse(self._send(target)), _FUTURE_INCOMING_RESPONSE)

        instance.add_func("handle", handle)

    # ------------------------------------------------------------ wasi:sockets (always denied)

    def _define_sockets_instance_network(self, instance: Any) -> None:
        instance.add_func("instance-network", _deny_with_trap)

    def _define_sockets_network(self, instance: Any) -> None:
        self._resource(instance, "network", _NETWORK)
        instance.add_func("network-error-code", _deny_with_trap)

    def _define_sockets_ip_name_lookup(self, instance: Any) -> None:
        self._resource(instance, "resolve-address-stream", _RESOLVE_ADDRESS_STREAM)

        def resolve_addresses(store: Any, network: Any, name: str) -> str:
            self._end_borrows(store, network)
            return "access-denied"

        instance.add_func("resolve-addresses", resolve_addresses)

    def _define_sockets_tcp(self, instance: Any) -> None:
        self._resource(instance, "tcp-socket", _TCP_SOCKET)

    def _define_sockets_tcp_create_socket(self, instance: Any) -> None:
        instance.add_func("create-tcp-socket", lambda store, family: "access-denied")

    def _define_sockets_udp(self, instance: Any) -> None:
        self._resource(instance, "udp-socket", _UDP_SOCKET)
        self._resource(instance, "incoming-datagram-stream", _INCOMING_DATAGRAM_STREAM)
        self._resource(instance, "outgoing-datagram-stream", _OUTGOING_DATAGRAM_STREAM)

    def _define_sockets_udp_create_socket(self, instance: Any) -> None:
        instance.add_func("create-udp-socket", lambda store, family: "access-denied")


def _decode_method(method: Any) -> str:
    tag = getattr(method, "tag", None)
    if tag is None:
        return "GET"
    if tag == "other":
        return str(getattr(method, "payload", None) or "GET").upper()
    return str(tag).upper()


def _decode_scheme(scheme: Any) -> str:
    tag = getattr(scheme, "tag", None)
    if tag is None:
        raw = "https:"
    elif tag == "other":
        raw = str(getattr(scheme, "payload", None) or "").lower()
    else:
        raw = str(tag).lower()
    return raw if raw.endswith(":") else f"{raw}:"


def engine_supports_wasi(component_ns: Any) -> bool:
    """True when the engine's component API can define host resources."""
    linker_cls = getattr(component_ns, "Linker", None)
    resource_type = getattr(component_ns, "ResourceType", None)
    return (
        linker_cls is not None
        and callable(getattr(linker_cls, "define_unknown_imports_as_traps", None))
        and callable(getattr(resource_type, "host", None))
        and callable(getattr(getattr(component_ns, "ResourceHost", None), "own", None))
        and getattr(component_ns, "Variant", None) is not None
        and getattr(component_ns, "Record", None) is not None
    )
