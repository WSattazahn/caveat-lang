"""Persistence stores for the Python host, byte-compatible with kit/lib/starter-node.mjs.

Handles filesystem persistence for checkpoint.json, archive.jsonl, events.jsonl,
and runner.json, plus the loopback-only (127.0.0.1) TCP lock used when log=True.
"""

from __future__ import annotations

import errno
import json
import os
import pathlib
import re
import secrets
import socket
import sys
import threading
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Protocol, Tuple, Union

from ._json import format_payload

if TYPE_CHECKING:
    from . import JsonObject

CHECKPOINT_FILE = "checkpoint.json"
ARCHIVE_FILE = "archive.jsonl"
EVENTS_FILE = "events.jsonl"
TRY_INPUTS_FILE = "try-inputs.jsonl"
RUNNER_STATE_FILE = "runner.json"
LOCK_FILE = "store.lock"
RECLAIM_FILE = "store.lock.reclaim"
LOCK_SCHEMA = "caveat-starter-lock/0.1"
LOCK_PREFIX = f"{LOCK_SCHEMA} "
_NONCE_RE = re.compile(r"^[a-f0-9]{32}$")


def random_key() -> str:
    """Generate a fresh 128-bit random idempotency key (matching JS defaultGenerateKey)."""
    return f"rk_{secrets.token_hex(16)}"


def read_text_file(file_path: Union[str, os.PathLike[str]]) -> str:
    """Read a UTF-8 text file via os.open and os.read."""
    return _read_bytes(pathlib.Path(file_path)).decode("utf-8")


class Store(Protocol):
    """Persistence contract for ``open_host``."""

    durable: bool

    def read_checkpoint(self) -> Optional[str]: ...

    def write_checkpoint(self, text: str) -> None: ...

    def read_chunks(self) -> List[JsonObject]: ...

    def append_chunks(self, chunks: List[JsonObject]) -> None: ...


class LogStore(Store, Protocol):
    """Extended store contract required when ``open_host(..., log=True)``."""

    def read_log(self) -> List[str]: ...

    def append_log(self, line: str) -> None: ...

    def acquire_lock(self) -> Callable[[], None]: ...


class RunnerStore(LogStore, Protocol):
    """Extended store contract required by ``open_runner``."""

    def read_runner_state(self) -> Optional[str]: ...

    def write_runner_state(self, text: str) -> None: ...


def _store_error(message: str) -> Exception:
    from . import StarterError

    return StarterError("store", message)


def _sync_directory(directory: pathlib.Path) -> None:
    if sys.platform == "win32":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(directory, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_synced(file_path: pathlib.Path, text: str, *, mode: str) -> None:
    data = text.encode("utf-8")
    if mode == "w":
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    elif mode == "wx":
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    elif mode == "a":
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
    else:
        raise ValueError(f"unsupported write mode {mode!r}")
    flags |= getattr(os, "O_BINARY", 0)
    fd = os.open(file_path, flags, 0o666)
    try:
        view = memoryview(data)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    finally:
        os.close(fd)


def _read_bytes(file_path: pathlib.Path) -> bytes:
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    fd = os.open(file_path, flags)
    try:
        chunks: List[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _read_text_if_present(file_path: pathlib.Path) -> Optional[str]:
    try:
        return _read_bytes(file_path).decode("utf-8")
    except FileNotFoundError:
        return None


def _read_complete_lines(file_path: pathlib.Path) -> Tuple[List[str], int]:
    try:
        data = _read_bytes(file_path)
    except FileNotFoundError:
        return [], 0
    complete = data.rfind(b"\n") + 1
    if complete == 0:
        return [], 0
    lines = data[: complete - 1].decode("utf-8").split("\n")
    return lines, complete


def _mend_file(file_path: pathlib.Path) -> None:
    """Truncate a torn trailing line (missing LF) left by a crash or partial write."""
    try:
        size = file_path.stat().st_size
    except FileNotFoundError:
        return
    if size == 0:
        return
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    fd = os.open(file_path, flags)
    try:
        os.lseek(fd, size - 1, os.SEEK_SET)
        last = os.read(fd, 1)
    finally:
        os.close(fd)
    if last == b"\n":
        return
    _, complete = _read_complete_lines(file_path)
    wflags = os.O_RDWR | getattr(os, "O_BINARY", 0)
    wfd = os.open(file_path, wflags)
    try:
        os.ftruncate(wfd, complete)
        os.fsync(wfd)
    finally:
        os.close(wfd)


def _read_archive(file_path: pathlib.Path) -> List[JsonObject]:
    lines, _ = _read_complete_lines(file_path)
    chunks: List[JsonObject] = []
    for line in lines:
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except ValueError:
            raise _store_error(f"{file_path} holds a line that is not JSON") from None
        chunks.append(parsed)
    return chunks


def _parse_lock(text: str) -> Optional[Dict[str, Any]]:
    try:
        value = json.loads(text)
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    if value.get("schema") != LOCK_SCHEMA:
        return None
    port = value.get("port")
    if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
        return None
    nonce = value.get("nonce")
    if not isinstance(nonce, str) or not _NONCE_RE.match(nonce):
        return None
    return value


def _probe_lock(port: int, nonce: str) -> bool:
    """Connect to a lock holder on 127.0.0.1 and verify its exact nonce banner."""
    expected = f"{LOCK_PREFIX}{nonce}\n".encode()
    sock: Optional[socket.socket] = None
    try:
        sock = socket.create_connection(("127.0.0.1", port), timeout=1.5)
        sock.settimeout(1.5)
        received = bytearray()
        while len(received) < len(expected):
            chunk = sock.recv(len(expected) - len(received) + 1)
            if not chunk:
                break
            received.extend(chunk)
            if b"\n" in chunk:
                break
        return bytes(received) == expected
    except OSError:
        return False
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


class _LockServer:
    """Ephemeral 127.0.0.1 TCP listener that answers probes with one banner line."""

    def __init__(self, nonce: str) -> None:
        self._banner = f"{LOCK_PREFIX}{nonce}\n".encode()
        self._stop = threading.Event()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", 0))
            sock.listen(16)
            sock.settimeout(0.25)
            address = sock.getsockname()
            self.port: int = int(address[1])
        except Exception:
            sock.close()
            raise
        self._socket = sock
        self._thread = threading.Thread(target=self._serve, name="caveat-store-lock", daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                client, _ = self._socket.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                client.settimeout(1.0)
                client.sendall(self._banner)
            except OSError:
                pass
            finally:
                try:
                    client.close()
                except OSError:
                    pass

    def close(self) -> None:
        self._stop.set()
        try:
            self._socket.close()
        except OSError:
            pass
        if self._thread.is_alive():
            self._thread.join(timeout=1.0)


def _try_acquire_path(temp_path: pathlib.Path, target_path: pathlib.Path, text: str) -> bool:
    try:
        os.link(temp_path, target_path)
        return True
    except FileExistsError:
        return False
    except OSError as error:
        if error.errno in (
            errno.EXDEV,
            errno.EPERM,
            errno.EACCES,
            getattr(errno, "ENOTSUP", -1),
            errno.ENOSYS,
        ):
            try:
                _write_synced(target_path, text, mode="wx")
                return True
            except FileExistsError:
                return False
        raise


def _unlink_quiet(file_path: pathlib.Path) -> None:
    try:
        os.unlink(file_path)
    except FileNotFoundError:
        pass


def _unlink_if_matches(file_path: pathlib.Path, expected_text: str) -> None:
    current = _read_text_if_present(file_path)
    if current == expected_text:
        _unlink_quiet(file_path)


def _acquire_directory_lock(directory: pathlib.Path) -> Callable[[], None]:
    lock_file = directory / LOCK_FILE
    reclaim_file = directory / RECLAIM_FILE
    nonce = secrets.token_hex(16)
    server = _LockServer(nonce)
    lock_text = (
        json.dumps(
            {"schema": LOCK_SCHEMA, "pid": os.getpid(), "port": server.port, "nonce": nonce},
            separators=(",", ":"),
        )
        + "\n"
    )
    temp_file = directory / f"{LOCK_FILE}.{os.getpid()}.{nonce}.tmp"

    def make_release() -> Callable[[], None]:
        released = False

        def release() -> None:
            nonlocal released
            if released:
                return
            released = True
            try:
                _unlink_if_matches(lock_file, lock_text)
            finally:
                server.close()

        return release

    try:
        _write_synced(temp_file, lock_text, mode="w")
        for _ in range(8):
            if _try_acquire_path(temp_file, lock_file, lock_text):
                _sync_directory(directory)
                return make_release()
            existing_text = _read_text_if_present(lock_file)
            if existing_text is None:
                continue
            existing = _parse_lock(existing_text)
            if existing is not None and _probe_lock(existing["port"], existing["nonce"]):
                raise _store_error(f"the store at {directory} is held by another open host")
            # Dead or malformed lock file: serialize reclamation through RECLAIM_FILE.
            if not _try_acquire_path(temp_file, reclaim_file, lock_text):
                reclaim_text = _read_text_if_present(reclaim_file)
                if reclaim_text is None:
                    continue
                reclaiming = _parse_lock(reclaim_text)
                if reclaiming is not None and _probe_lock(reclaiming["port"], reclaiming["nonce"]):
                    raise _store_error(f"the store at {directory} is held by another open host")
                _unlink_if_matches(reclaim_file, reclaim_text)
                continue
            try:
                rechecked = _read_text_if_present(lock_file)
                if rechecked == existing_text:
                    _unlink_quiet(lock_file)
                if _try_acquire_path(temp_file, lock_file, lock_text):
                    _sync_directory(directory)
                    return make_release()
            finally:
                _unlink_if_matches(reclaim_file, lock_text)
        raise _store_error(f"could not acquire the lock on {directory}")
    except BaseException:
        server.close()
        raise
    finally:
        try:
            _unlink_quiet(temp_file)
        except OSError:
            pass


class MemoryStore:
    """In-memory store for tests and demonstrations. Nothing survives the process."""

    durable: bool = False

    def __init__(self) -> None:
        self._checkpoint: Optional[str] = None
        self._chunks: List[JsonObject] = []
        self._log: List[str] = []
        self._try_inputs: List[str] = []
        self._runner_state: Optional[str] = None
        self._locked: bool = False
        self._lock = threading.Lock()

    def read_checkpoint(self) -> Optional[str]:
        return self._checkpoint

    def write_checkpoint(self, text: str) -> None:
        self._checkpoint = text

    def read_chunks(self) -> List[JsonObject]:
        return [json.loads(json.dumps(chunk, ensure_ascii=False)) for chunk in self._chunks]

    def append_chunks(self, chunks: List[JsonObject]) -> None:
        for chunk in chunks:
            self._chunks.append(json.loads(json.dumps(chunk, ensure_ascii=False)))

    def read_log(self) -> List[str]:
        return list(self._log)

    def append_log(self, line: str) -> None:
        self._log.append(str(line))

    def read_try_inputs(self) -> List[str]:
        return list(self._try_inputs)

    def append_try_input(self, line: str) -> None:
        self._try_inputs.append(str(line))

    def acquire_lock(self) -> Callable[[], None]:
        with self._lock:
            if self._locked:
                raise _store_error("the store is held by another open host")
            self._locked = True
        released = False

        def release() -> None:
            nonlocal released
            with self._lock:
                if not released:
                    released = True
                    self._locked = False

        return release

    def read_runner_state(self) -> Optional[str]:
        return self._runner_state

    def write_runner_state(self, text: str) -> None:
        self._runner_state = text

    def close(self) -> None:
        return None


def memory_store() -> MemoryStore:
    """Create a fresh in-memory store."""
    return MemoryStore()


class FileStore:
    """Directory store compatible with Node's ``fileStore`` (``caveat-lang/starter/node``).

    Keeps ``checkpoint.json``, ``archive.jsonl``, and (when opened with
    ``log=True``) ``events.jsonl`` and ``store.lock`` in the exact formats the
    Node starter reads and writes.
    """

    durable: bool = True

    def __init__(self, directory: Union[str, os.PathLike[str]]) -> None:
        if isinstance(directory, str):
            if not directory:
                raise TypeError("directory must be a non-empty path")
            path = pathlib.Path(directory)
        elif isinstance(directory, os.PathLike):
            path = pathlib.Path(directory)
        else:
            raise TypeError("directory must be a path")
        os.makedirs(path, exist_ok=True)
        self.directory: pathlib.Path = path
        self._checkpoint = path / CHECKPOINT_FILE
        self._archive = path / ARCHIVE_FILE
        self._events = path / EVENTS_FILE
        self._try_inputs = path / TRY_INPUTS_FILE
        self._runner_state = path / RUNNER_STATE_FILE
        _mend_file(self._archive)

    def read_checkpoint(self) -> Optional[str]:
        return _read_text_if_present(self._checkpoint)

    def write_checkpoint(self, text: str) -> None:
        temporary = self.directory / f"{CHECKPOINT_FILE}.tmp"
        _write_synced(temporary, text, mode="w")
        os.replace(temporary, self._checkpoint)
        _sync_directory(self.directory)

    def read_chunks(self) -> List[JsonObject]:
        return _read_archive(self._archive)

    def append_chunks(self, chunks: List[JsonObject]) -> None:
        from . import PayloadError

        if not chunks:
            return
        _mend_file(self._archive)
        lines = "".join(f"{format_payload(chunk, PayloadError)}\n" for chunk in chunks)
        _write_synced(self._archive, lines, mode="a")

    def read_log(self) -> List[str]:
        _mend_file(self._events)
        lines, _ = _read_complete_lines(self._events)
        return lines

    def append_log(self, line: str) -> None:
        _mend_file(self._events)
        _write_synced(self._events, f"{line}\n", mode="a")

    def read_try_inputs(self) -> List[str]:
        _mend_file(self._try_inputs)
        lines, _ = _read_complete_lines(self._try_inputs)
        return lines

    def append_try_input(self, line: str) -> None:
        _mend_file(self._try_inputs)
        _write_synced(self._try_inputs, f"{line}\n", mode="a")

    def acquire_lock(self) -> Callable[[], None]:
        return _acquire_directory_lock(self.directory)

    def read_runner_state(self) -> Optional[str]:
        return _read_text_if_present(self._runner_state)

    def write_runner_state(self, text: str) -> None:
        temporary = self.directory / f"{RUNNER_STATE_FILE}.tmp"
        _write_synced(temporary, text, mode="w")
        os.replace(temporary, self._runner_state)
        _sync_directory(self.directory)

    def close(self) -> None:
        return None


def file_store(directory: Union[str, os.PathLike[str]]) -> FileStore:
    """Open or create a durable directory store readable by both Python and Node hosts."""
    return FileStore(directory)


StoreInput = Union[Store, str, os.PathLike[str]]


def resolve_store(store: StoreInput) -> Store:
    """Accept a ``Store`` instance or a directory path (opened via ``file_store``)."""
    if isinstance(store, (str, os.PathLike)):
        return file_store(store)
    if store is None:
        raise TypeError("store is required")
    return store
