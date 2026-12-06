"""Pure WebAssembly Component Model inspection and Step 3 capability-grant
validation for Caveat boxed tasks (docs/design/boxed-tasks.md).

Performs zero filesystem, network, subprocess, dynamic-import or environment I/O.
Mirrors ``kit/lib/box.mjs`` so Python and JavaScript enforce the same startup
and runtime rules.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple, Union

from . import RunnerError

COMPONENT_WORLD = "caveat:task@0.1.0"
HOST_INTERFACE = "caveat:task/host@0.1.0"
ALLOWED_WASI_PREFIXES: Tuple[str, ...] = (
    "wasi:io/",
    "wasi:cli/",
    "wasi:clocks/",
    "wasi:random/",
    "wasi:filesystem/",
    "wasi:sockets/",
    "wasi:http/",
)
DEFAULT_MEMORY_MB = 64
DEFAULT_MAX_HTTP_BYTES = 4 * 1024 * 1024
DEFAULT_MAX_REPORT_BYTES = 1024 * 1024
DEFAULT_MAX_COMPONENT_BYTES = 16 * 1024 * 1024
DEFAULT_PREPARE_TIMEOUT_S = 30.0

# The WASI 0.2 interfaces both boxes provide (_box_wasi.py and the Node box's
# box-worker.mjs). A component importing any other WASI interface would pass
# startup and then fail every try, so startup refuses it (D131).
PROVIDED_WASI_INTERFACES = frozenset(
    (
        "wasi:io/error",
        "wasi:io/poll",
        "wasi:io/streams",
        "wasi:cli/environment",
        "wasi:cli/exit",
        "wasi:cli/stdin",
        "wasi:cli/stdout",
        "wasi:cli/stderr",
        "wasi:cli/terminal-input",
        "wasi:cli/terminal-output",
        "wasi:cli/terminal-stdin",
        "wasi:cli/terminal-stdout",
        "wasi:cli/terminal-stderr",
        "wasi:clocks/wall-clock",
        "wasi:clocks/monotonic-clock",
        "wasi:random/random",
        "wasi:random/insecure",
        "wasi:random/insecure-seed",
        "wasi:filesystem/types",
        "wasi:filesystem/preopens",
        "wasi:http/types",
        "wasi:http/outgoing-handler",
        "wasi:sockets/instance-network",
        "wasi:sockets/network",
        "wasi:sockets/ip-name-lookup",
        "wasi:sockets/tcp",
        "wasi:sockets/tcp-create-socket",
        "wasi:sockets/udp",
        "wasi:sockets/udp-create-socket",
    )
)
_WASI_02_VERSION = re.compile(r"^0\.2\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
_VALID_GRANT_KEYS = frozenset(
    ("http", "dirs", "clock", "random", "memory_mb", "max_http_bytes", "allow_loopback_http")
)
_VALID_DIR_KEYS = frozenset(("path", "guest", "mode"))
_IPV4_PART = re.compile(r"^(?:0|[1-9]\d{0,2})$")
_HEX_GROUP = re.compile(r"^[0-9a-f]{1,4}$")
_SCHEME_RE = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*)://(.*)$")
_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
_DRIVE_ROOT_RE = re.compile(r"^[a-zA-Z]:/$")
_WHITESPACE_OR_NUL = re.compile(r"[\s\x00]")
_HOST_CHARS = re.compile(r"^[a-z0-9._-]+$")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


@dataclass(frozen=True)
class ComponentExtern:
    """One top-level import or export recorded in a WebAssembly Component binary."""

    name: str
    kind: str
    type_bound: Optional[str] = None


@dataclass(frozen=True)
class ComponentInspection:
    """Result of inspecting a WebAssembly Component binary without executing it."""

    world: str
    imports: Tuple[ComponentExtern, ...]
    exports: Tuple[ComponentExtern, ...]


@dataclass(frozen=True)
class NormalizedHttpOrigin:
    """One validated, normalized origin allowed by ``grant.http``."""

    origin: str
    protocol: str
    hostname: str
    port: int
    host_header: str
    loopback_http: bool


@dataclass(frozen=True)
class NormalizedDirGrant:
    """One validated directory mount requested by ``grant.dirs``."""

    path: str
    guest: str
    mode: str


@dataclass(frozen=True)
class NormalizedBoxGrant:
    """Normalized capability grant for one boxed WebAssembly task."""

    http: Tuple[NormalizedHttpOrigin, ...]
    dirs: Tuple[NormalizedDirGrant, ...]
    clock: bool
    random: bool
    memory_mb: int
    max_http_bytes: int
    allow_loopback_http: bool


# ------------------------------------------------------------------ Component Model binary parser

_EXTERN_KINDS: Dict[int, str] = {
    0x00: "core:module",
    0x01: "func",
    0x02: "value",
    0x03: "type",
    0x04: "component",
    0x05: "instance",
}

_CORE_SORTS: Dict[int, str] = {
    0x00: "core:func",
    0x01: "core:table",
    0x02: "core:memory",
    0x03: "core:global",
    0x10: "core:type",
    0x11: "core:module",
    0x12: "core:instance",
}


class _BinaryReader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.offset = 0

    def remaining(self) -> int:
        return len(self.data) - self.offset

    def read_byte(self, limit: Optional[int] = None) -> int:
        end = len(self.data) if limit is None else limit
        if self.offset >= end:
            raise RunnerError("config", "component binary ended unexpectedly")
        value = self.data[self.offset]
        self.offset += 1
        return value

    def read_slice(self, length: int, limit: Optional[int] = None) -> bytes:
        end = len(self.data) if limit is None else limit
        if length < 0 or self.offset + length > end:
            raise RunnerError("config", "component binary section or string exceeds bounds")
        chunk = self.data[self.offset : self.offset + length]
        self.offset += length
        return chunk

    def read_u32(self, limit: Optional[int] = None) -> int:
        result = 0
        shift = 0
        for i in range(5):
            byte = self.read_byte(limit)
            if i == 4 and (byte & 0xF0) != 0:
                raise RunnerError("config", "component binary contains invalid u32 LEB128")
            result |= (byte & 0x7F) << shift
            if (byte & 0x80) == 0:
                return result
            shift += 7
        raise RunnerError("config", "component binary contains overlong u32 LEB128")

    def read_s33(self, limit: Optional[int] = None) -> int:
        result = 0
        shift = 0
        for _ in range(5):
            byte = self.read_byte(limit)
            result |= (byte & 0x7F) << shift
            shift += 7
            if (byte & 0x80) == 0:
                if (byte & 0x40) != 0:
                    result |= -(1 << shift)
                return result
        raise RunnerError("config", "component binary contains overlong s33 LEB128")

    def read_utf8(self, limit: Optional[int] = None) -> str:
        length = self.read_u32(limit)
        raw = self.read_slice(length, limit)
        try:
            return raw.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            raise RunnerError("config", "component binary contains invalid UTF-8 name") from None

    def read_extern_name(self, limit: Optional[int] = None) -> str:
        discriminant = self.read_byte(limit)
        if discriminant not in (0x00, 0x01):
            raise RunnerError(
                "config",
                f"component binary contains unsupported extern name tag 0x{discriminant:x}",
            )
        return self.read_utf8(limit)

    def read_extern_desc(self, limit: Optional[int] = None) -> str:
        tag = self.read_byte(limit)
        if tag == 0x00:
            sub = self.read_byte(limit)
            if sub != 0x11:
                raise RunnerError(
                    "config",
                    f"component binary contains unsupported core extern desc 0x00 0x{sub:x}",
                )
            self.read_u32(limit)
            return "core:module"
        if tag == 0x01:
            self.read_u32(limit)
            return "func"
        if tag == 0x02:
            self.read_s33(limit)
            return "value"
        if tag == 0x03:
            bound = self.read_byte(limit)
            if bound == 0x00:
                self.read_u32(limit)
            elif bound != 0x01:
                raise RunnerError(
                    "config",
                    f"component binary contains unsupported typebound tag 0x{bound:x}",
                )
            return "type:eq" if bound == 0x00 else "type:subresource"
        if tag == 0x04:
            self.read_u32(limit)
            return "component"
        if tag == 0x05:
            self.read_u32(limit)
            return "instance"
        raise RunnerError("config", f"component binary contains unsupported externdesc tag 0x{tag:x}")

    def read_sort(self, limit: Optional[int] = None) -> str:
        tag = self.read_byte(limit)
        if tag == 0x00:
            core_sort = self.read_byte(limit)
            name = _CORE_SORTS.get(core_sort)
            if name is None:
                raise RunnerError(
                    "config",
                    f"component binary contains unsupported core sort 0x{core_sort:x}",
                )
            return name
        kind = _EXTERN_KINDS.get(tag)
        if kind is None:
            raise RunnerError("config", f"component binary contains unsupported sort tag 0x{tag:x}")
        return kind


def inspect_component(
    data: Union[bytes, bytearray, memoryview],
    *,
    max_component_bytes: int = DEFAULT_MAX_COMPONENT_BYTES,
) -> ComponentInspection:
    """Inspect a WebAssembly Component binary (layer 1, version 0x0d) without running it."""
    if isinstance(data, (bytes, bytearray, memoryview)):
        raw = bytes(data)
    else:
        raise RunnerError("config", "component must be a WebAssembly Component binary (bytes)")
    if not _is_int(max_component_bytes) or max_component_bytes < 8:
        raise RunnerError("config", "max_component_bytes must be an integer >= 8")
    if len(raw) < 8:
        raise RunnerError("config", "component must be a WebAssembly Component binary (at least 8 bytes)")
    if len(raw) > max_component_bytes:
        raise RunnerError(
            "config",
            f"component binary ({len(raw)} bytes) exceeds max_component_bytes ({max_component_bytes} bytes)",
        )
    if raw[0:4] != b"\x00asm":
        raise RunnerError("config", "component does not start with the WebAssembly magic header")
    version = raw[4] | (raw[5] << 8)
    layer = raw[6] | (raw[7] << 8)
    if version == 1 and layer == 0:
        raise RunnerError("config", "expected a WebAssembly Component (layer 1), got a core WebAssembly module")
    if version != 0x0D or layer != 0x01:
        raise RunnerError(
            "config",
            f"unsupported WebAssembly Component header (version 0x{version:x}, layer 0x{layer:x})",
        )

    reader = _BinaryReader(raw)
    reader.offset = 8
    imports: List[ComponentExtern] = []
    exports: List[ComponentExtern] = []

    while reader.remaining() > 0:
        section_id = reader.read_byte()
        if section_id > 12:
            raise RunnerError("config", f"component binary contains unknown section id {section_id}")
        section_size = reader.read_u32()
        section_end = reader.offset + section_size
        if section_end > len(raw):
            raise RunnerError("config", f"component section {section_id} extends past end of binary")

        if section_id == 10:
            count = reader.read_u32(section_end)
            for _ in range(count):
                name = reader.read_extern_name(section_end)
                kind = reader.read_extern_desc(section_end)
                if kind.startswith("type:"):
                    imports.append(ComponentExtern(name=name, kind="type", type_bound=kind[5:]))
                else:
                    imports.append(ComponentExtern(name=name, kind=kind))
            if reader.offset != section_end:
                raise RunnerError("config", "component import section has trailing bytes")
        elif section_id == 11:
            count = reader.read_u32(section_end)
            for _ in range(count):
                name = reader.read_extern_name(section_end)
                kind = reader.read_sort(section_end)
                reader.read_u32(section_end)
                has_desc = reader.read_byte(section_end)
                if has_desc == 0x01:
                    reader.read_extern_desc(section_end)
                elif has_desc != 0x00:
                    raise RunnerError(
                        "config",
                        f"component export section has invalid descriptor flag 0x{has_desc:x}",
                    )
                exports.append(ComponentExtern(name=name, kind=kind))
            if reader.offset != section_end:
                raise RunnerError("config", "component export section has trailing bytes")
        else:
            reader.offset = section_end

    return ComponentInspection(world=COMPONENT_WORLD, imports=tuple(imports), exports=tuple(exports))


_WASM_MAGIC = b"\x00asm"


def _count_core_module_memories(raw: bytes, start: int, end: int) -> int:
    """Count the linear memories a core module's own memory section defines.

    Imported memories are not counted: only a memory section creates one.
    """
    if end - start < 8 or raw[start : start + 4] != _WASM_MAGIC:
        raise RunnerError("config", "component binary contains a core module without the WebAssembly header")
    reader = _BinaryReader(raw)
    reader.offset = start + 8
    count = 0
    while reader.offset < end:
        section_id = reader.read_byte(end)
        section_size = reader.read_u32(end)
        section_end = reader.offset + section_size
        if section_end > end:
            raise RunnerError(
                "config", "component binary contains a core module section that extends past its module"
            )
        if section_id == 5:
            count += reader.read_u32(section_end)
        reader.offset = section_end
    return count


def _count_component_memories(raw: bytes) -> int:
    """Count the linear memories the core modules inside a component define, at any depth (D119).

    A boxed task may define only one, so that its memory limit holds for the
    whole try. A module instantiated more than once is caught when the try
    instantiates it.
    """
    total = 0
    bodies: List[Tuple[int, int]] = [(8, len(raw))]
    while bodies:
        start, end = bodies.pop()
        reader = _BinaryReader(raw)
        reader.offset = start
        while reader.offset < end:
            section_id = reader.read_byte(end)
            section_size = reader.read_u32(end)
            section_end = reader.offset + section_size
            if section_end > end:
                raise RunnerError("config", f"component section {section_id} extends past end of binary")
            if section_id == 1:
                total += _count_core_module_memories(raw, reader.offset, section_end)
            elif section_id == 4:
                if section_size < 8 or raw[reader.offset : reader.offset + 4] != _WASM_MAGIC:
                    raise RunnerError(
                        "config", "component binary contains a nested component without the WebAssembly header"
                    )
                bodies.append((reader.offset + 8, section_end))
            reader.offset = section_end
    return total


def is_allowed_component_import(name: str) -> bool:
    """True iff ``name`` is ``caveat:task/host@0.1.0`` or, at a 0.2.x version, a WASI interface the box provides."""
    if not isinstance(name, str) or not name:
        return False
    if name == HOST_INTERFACE:
        return True
    base, sep, version = name.partition("@")
    return bool(sep) and base in PROVIDED_WASI_INTERFACES and bool(_WASI_02_VERSION.match(version))


def validate_task_component(
    data: Union[bytes, bytearray, memoryview],
    *,
    max_component_bytes: int = DEFAULT_MAX_COMPONENT_BYTES,
) -> ComponentInspection:
    """Validate that a component imports only allowed interfaces and exports perform and lookup."""
    info = inspect_component(data, max_component_bytes=max_component_bytes)
    seen_host = False
    seen_request_type = False
    for imp in info.imports:
        # WIT's "use host.{request}" encodes an equality, not a capability.
        if (seen_host and not seen_request_type and imp.name == "request"
                and imp.kind == "type" and imp.type_bound == "eq"):
            seen_request_type = True
            continue
        if imp.kind != "instance" or not is_allowed_component_import(imp.name):
            raise RunnerError(
                "config",
                f"component imports disallowed interface {imp.name}; "
                f"only {HOST_INTERFACE} and the WASI 0.2.x interfaces the box provides are allowed",
            )
        if imp.name == HOST_INTERFACE:
            seen_host = True
    exported_funcs = {exp.name for exp in info.exports if exp.kind == "func"}
    for required in ("perform", "lookup"):
        if required not in exported_funcs:
            raise RunnerError(
                "config",
                f"component does not export required {COMPONENT_WORLD} function {required}",
            )
    memories = _count_component_memories(bytes(data))
    if memories > 1:
        raise RunnerError(
            "config",
            f"component defines {memories} linear memories; a boxed task may define only one, "
            "so that its memory limit holds for the whole try",
        )
    return info


# ------------------------------------------------------------------ IP & SSRF classification


def _parse_ipv4(text: str) -> Optional[Tuple[int, int, int, int]]:
    parts = text.split(".")
    if len(parts) != 4:
        return None
    octets: List[int] = []
    for part in parts:
        if not _IPV4_PART.match(part):
            return None
        val = int(part)
        if val < 0 or val > 255:
            return None
        octets.append(val)
    return (octets[0], octets[1], octets[2], octets[3])


def _is_blocked_ipv4_octets(octets: Tuple[int, int, int, int]) -> bool:
    a, b, c, _ = octets
    if a == 0:
        return True
    if a == 10:
        return True
    if a == 100 and 64 <= b <= 127:
        return True
    if a == 127:
        return True
    if a == 169 and b == 254:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 0 and c == 0:
        return True
    if a == 192 and b == 0 and c == 2:
        return True
    if a == 192 and b == 168:
        return True
    if a == 198 and b in (18, 19):
        return True
    if a == 198 and b == 51 and c == 100:
        return True
    if a == 203 and b == 0 and c == 113:
        return True
    if a >= 224:
        return True
    return False


def _parse_ipv6(raw: str) -> Optional[List[int]]:
    stripped = raw[1:-1] if raw.startswith("[") and raw.endswith("]") else raw
    no_zone = stripped.split("%", 1)[0]
    if ":" not in no_zone:
        return None
    text = no_zone.lower()
    last_colon = text.rfind(":")
    tail = text[last_colon + 1 :]
    if "." in tail:
        v4 = _parse_ipv4(tail)
        if v4 is None:
            return None
        hi = f"{(v4[0] << 8) | v4[1]:x}"
        lo = f"{(v4[2] << 8) | v4[3]:x}"
        text = f"{text[: last_colon + 1]}{hi}:{lo}"

    halves = text.split("::")
    if len(halves) > 2:
        return None

    def parse_part(part: str) -> Optional[List[int]]:
        if part == "":
            return []
        out: List[int] = []
        for g in part.split(":"):
            if not _HEX_GROUP.match(g):
                return None
            out.append(int(g, 16))
        return out

    left = parse_part(halves[0])
    if left is None:
        return None
    if len(halves) == 1:
        return left if len(left) == 8 else None
    right = parse_part(halves[1])
    if right is None:
        return None
    missing = 8 - (len(left) + len(right))
    if missing < 1:
        return None
    return left + [0] * missing + right


def _ipv6_embedded_ipv4(groups: List[int]) -> Tuple[int, int, int, int]:
    return (
        (groups[6] >> 8) & 0xFF,
        groups[6] & 0xFF,
        (groups[7] >> 8) & 0xFF,
        groups[7] & 0xFF,
    )


def is_blocked_ip(ip: str) -> bool:
    """True iff ``ip`` lies in a private, loopback, link-local, metadata, ULA,
    multicast, unspecified or reserved range (or is unparseable; fails closed).
    """
    if not isinstance(ip, str) or not ip.strip():
        return True
    trimmed = ip.strip()
    v4 = _parse_ipv4(trimmed)
    if v4 is not None:
        return _is_blocked_ipv4_octets(v4)
    v6 = _parse_ipv6(trimmed)
    if v6 is None:
        return True

    if v6[0] == 0 and v6[1] == 0 and v6[2] == 0 and v6[3] == 0 and v6[4] == 0 and v6[5] == 0:
        return True
    if v6[0] == 0 and v6[1] == 0 and v6[2] == 0 and v6[3] == 0 and v6[4] == 0 and v6[5] == 0xFFFF:
        return _is_blocked_ipv4_octets(_ipv6_embedded_ipv4(v6))
    if v6[0] == 0 and v6[1] == 0 and v6[2] == 0 and v6[3] == 0 and v6[4] == 0xFFFF and v6[5] == 0:
        return True
    if v6[0] == 0x0064 and v6[1] == 0xFF9B:
        if v6[2] == 0 and v6[3] == 0 and v6[4] == 0 and v6[5] == 0:
            return _is_blocked_ipv4_octets(_ipv6_embedded_ipv4(v6))
        return True
    if v6[0] == 0x0100 and v6[1] == 0 and v6[2] == 0 and v6[3] == 0:
        return True
    if v6[0] == 0x2001 and v6[1] == 0x0DB8:
        return True
    if v6[0] == 0x2002:
        return True
    if (v6[0] & 0xFE00) == 0xFC00:
        return True
    if (v6[0] & 0xFFC0) == 0xFE80:
        return True
    if (v6[0] & 0xFFC0) == 0xFEC0:
        return True
    if (v6[0] & 0xFF00) == 0xFF00:
        return True
    return False


def is_loopback_ip(ip: str) -> bool:
    """True iff ``ip`` is strictly ``127.0.0.1`` or ``::1``."""
    if not isinstance(ip, str):
        return False
    trimmed = ip.strip()
    if trimmed == "127.0.0.1":
        return True
    v6 = _parse_ipv6(trimmed)
    if v6 is None:
        return False
    return v6 == [0, 0, 0, 0, 0, 0, 0, 1]


# ------------------------------------------------------------------ Origin and grant validation


def _split_authority(authority: str) -> Tuple[str, Optional[int]]:
    if not authority:
        raise RunnerError("config", "grant.http origin has no host")
    if authority.startswith("["):
        end = authority.find("]")
        if end <= 1:
            raise RunnerError("config", f"grant.http origin {authority} has malformed IPv6 host")
        host = authority[1:end].lower()
        rest = authority[end + 1 :]
        if _parse_ipv6(host) is None:
            raise RunnerError("config", f"grant.http origin {authority} has invalid IPv6 address")
        if rest == "":
            return host, None
        if not rest.startswith(":") or not rest[1:].isdigit():
            raise RunnerError("config", f"grant.http origin {authority} has invalid port")
        return host, int(rest[1:])
    if authority.count(":") > 1:
        raise RunnerError("config", f"grant.http origin {authority} must bracket IPv6 hosts")
    if ":" in authority:
        host_part, port_part = authority.split(":", 1)
        if not host_part or not port_part.isdigit():
            raise RunnerError("config", f"grant.http origin {authority} has invalid host or port")
        host = host_part.lower()
        if not _HOST_CHARS.match(host):
            raise RunnerError("config", f"grant.http origin {authority} has invalid host characters")
        return host, int(port_part)
    host = authority.lower()
    if not _HOST_CHARS.match(host):
        raise RunnerError("config", f"grant.http origin {authority} has invalid host characters")
    return host, None


def normalize_http_origin(entry: str, *, allow_loopback_http: bool = False) -> NormalizedHttpOrigin:
    """Validate and normalize one ``grant.http`` origin string."""
    if not isinstance(entry, str) or not entry.strip():
        raise RunnerError("config", "grant.http entries must be non-empty origin strings")
    raw = entry.strip()
    if _WHITESPACE_OR_NUL.search(raw):
        raise RunnerError("config", f"grant.http origin {entry!r} contains whitespace or control characters")
    if "*" in raw:
        raise RunnerError("config", f"grant.http origin {entry} must not contain wildcards")
    if "@" in raw:
        raise RunnerError("config", f"grant.http origin {entry} must not contain userinfo")
    if "?" in raw or "#" in raw:
        raise RunnerError("config", f"grant.http origin {entry} must not include a query or fragment")

    match = _SCHEME_RE.match(raw)
    if match is not None:
        scheme = match.group(1).lower()
        rest = match.group(2)
    else:
        scheme = "https"
        rest = raw

    if scheme not in ("https", "http"):
        raise RunnerError("config", f"grant.http origin {entry} must use https:// (or opt-in loopback http://)")
    if "/" in rest:
        raise RunnerError("config", f"grant.http origin {entry} must name an origin only, without a path or trailing slash")

    hostname, explicit_port = _split_authority(rest)
    if explicit_port is not None and (explicit_port < 1 or explicit_port > 65535):
        raise RunnerError("config", f"grant.http origin {entry} has an invalid port")

    protocol = f"{scheme}:"
    if protocol == "http:":
        if not allow_loopback_http:
            raise RunnerError(
                "config",
                f"grant.http origin {entry} uses plain http://, which requires allow_loopback_http=True "
                "and a 127.0.0.1 or [::1] origin with an explicit port",
            )
        if not is_loopback_ip(hostname):
            raise RunnerError(
                "config",
                f"grant.http origin {entry} with allow_loopback_http must target strictly 127.0.0.1 or [::1], not {hostname}",
            )
        if explicit_port is None:
            raise RunnerError("config", f"grant.http loopback origin {entry} must specify an explicit port")
    else:
        is_ip_literal = _parse_ipv4(hostname) is not None or _parse_ipv6(hostname) is not None
        if is_ip_literal and is_blocked_ip(hostname) and not (allow_loopback_http and is_loopback_ip(hostname)):
            raise RunnerError(
                "config",
                f"grant.http origin {entry} targets a blocked private, loopback or metadata IP address",
            )

    default_port = 443 if protocol == "https:" else 80
    port = default_port if explicit_port is None else explicit_port
    formatted_host = f"[{hostname}]" if ":" in hostname else hostname
    host_header = formatted_host if port == default_port else f"{formatted_host}:{port}"
    origin = f"{protocol}//{host_header}"
    return NormalizedHttpOrigin(
        origin=origin,
        protocol=protocol,
        hostname=hostname,
        port=port,
        host_header=host_header,
        loopback_http=(protocol == "http:"),
    )


def normalize_guest_mount_path(guest: str) -> str:
    """Validate and normalize a virtual POSIX mount path for ``grant.dirs``."""
    if not isinstance(guest, str) or not guest.strip():
        raise RunnerError("config", "grant.dirs[].guest must be a non-empty virtual mount path")
    if "\x00" in guest or "\\" in guest or _DRIVE_RE.match(guest):
        raise RunnerError("config", f"grant.dirs[].guest {guest!r} is not a clean POSIX mount path")
    parts = [part for part in guest.split("/") if part]
    if not parts:
        raise RunnerError("config", f"grant.dirs[].guest {guest!r} must name a mount directory")
    for part in parts:
        if part in (".", ".."):
            raise RunnerError("config", f'grant.dirs[].guest {guest!r} must not contain "." or ".." segments')
    return "/" + "/".join(parts)


def normalize_grant(grant: Optional[Mapping[str, Any]] = None) -> NormalizedBoxGrant:
    """Validate and normalize a boxed task's capability grant mapping."""
    if grant is None:
        raw: Mapping[str, Any] = {}
    elif isinstance(grant, Mapping):
        raw = grant
    else:
        raise RunnerError("config", "task grant must be a mapping")

    for key in raw:
        if key not in _VALID_GRANT_KEYS:
            raise RunnerError("config", f"unknown grant option {key}")

    allow_loopback_http = raw.get("allow_loopback_http", False)
    if not isinstance(allow_loopback_http, bool):
        raise RunnerError("config", "grant.allow_loopback_http must be a bool")

    clock = raw.get("clock", False)
    if not isinstance(clock, bool):
        raise RunnerError("config", "grant.clock must be a bool")

    random_flag = raw.get("random", False)
    if not isinstance(random_flag, bool):
        raise RunnerError("config", "grant.random must be a bool")

    memory_mb = raw.get("memory_mb", DEFAULT_MEMORY_MB)
    if not _is_int(memory_mb) or memory_mb < 1 or memory_mb > 4096:
        raise RunnerError("config", "grant.memory_mb must be an integer between 1 and 4096")

    max_http_bytes = raw.get("max_http_bytes", DEFAULT_MAX_HTTP_BYTES)
    if not _is_int(max_http_bytes) or max_http_bytes < 1:
        raise RunnerError("config", "grant.max_http_bytes must be a positive integer")

    raw_http = raw.get("http", ())
    if isinstance(raw_http, (str, bytes)) or not isinstance(raw_http, Sequence):
        raise RunnerError("config", "grant.http must be a sequence of origin strings")
    seen_origins = set()
    normalized_http: List[NormalizedHttpOrigin] = []
    for entry in raw_http:
        parsed = normalize_http_origin(entry, allow_loopback_http=allow_loopback_http)
        if parsed.origin not in seen_origins:
            seen_origins.add(parsed.origin)
            normalized_http.append(parsed)

    raw_dirs = raw.get("dirs", ())
    if isinstance(raw_dirs, (str, bytes)) or not isinstance(raw_dirs, Sequence):
        raise RunnerError("config", "grant.dirs must be a sequence of {path, guest, mode} mappings")
    seen_guests = set()
    normalized_dirs: List[NormalizedDirGrant] = []
    for i, item in enumerate(raw_dirs):
        if not isinstance(item, Mapping):
            raise RunnerError("config", f"grant.dirs[{i}] must be a mapping")
        for key in item:
            if key not in _VALID_DIR_KEYS:
                raise RunnerError("config", f"grant.dirs[{i}] has unknown option {key}")
        host_path = item.get("path")
        if not isinstance(host_path, str) or not host_path.strip():
            raise RunnerError("config", f"grant.dirs[{i}].path must be a non-empty host directory path")
        mode = item.get("mode")
        if mode not in ("ro", "rw"):
            raise RunnerError("config", f'grant.dirs[{i}].mode must be "ro" or "rw"')
        guest = normalize_guest_mount_path(item.get("guest", ""))
        if guest in seen_guests:
            raise RunnerError("config", f"grant.dirs mounts guest path {guest} more than once")
        seen_guests.add(guest)
        normalized_dirs.append(NormalizedDirGrant(path=host_path, guest=guest, mode=mode))

    return NormalizedBoxGrant(
        http=tuple(normalized_http),
        dirs=tuple(normalized_dirs),
        clock=clock,
        random=random_flag,
        memory_mb=int(memory_mb),
        max_http_bytes=int(max_http_bytes),
        allow_loopback_http=allow_loopback_http,
    )


# ------------------------------------------------------------------ Pure canonical path overlap helpers


def _canonical_comparable_path(raw_path: str, case_insensitive: bool) -> str:
    text = str(raw_path).replace("\\", "/")
    if text.startswith("//?/"):
        text = text[4:]
    if len(text) > 1 and text.endswith("/") and not _DRIVE_ROOT_RE.match(text):
        text = text.rstrip("/")
    return text.lower() if case_insensitive else text


def is_ancestor_or_equal(ancestor: str, target: str, *, case_insensitive: bool = False) -> bool:
    """True iff canonical ``ancestor`` equals ``target`` or is an ancestor directory of it."""
    a = _canonical_comparable_path(ancestor, case_insensitive)
    b = _canonical_comparable_path(target, case_insensitive)
    if a == b:
        return True
    if a == "/":
        return b.startswith("/")
    if _DRIVE_ROOT_RE.match(a):
        return b.startswith(a)
    return b.startswith(f"{a}/")


def paths_overlap(path_a: str, path_b: str, *, case_insensitive: bool = False) -> bool:
    """True iff canonical ``path_a`` and ``path_b`` are equal or either contains the other."""
    return is_ancestor_or_equal(path_a, path_b, case_insensitive=case_insensitive) or is_ancestor_or_equal(
        path_b, path_a, case_insensitive=case_insensitive
    )
