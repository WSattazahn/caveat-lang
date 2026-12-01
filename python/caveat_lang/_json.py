"""JavaScript-compatible JSON and number formatting helpers.

The Rust runtime serializes finite floats (e.g. ``1.0``), and the JavaScript
kit reads and prints them via ECMAScript ``Number::toString`` / ``JSON.stringify``
(so ``1.0`` prints as ``1`` and ``-0.0`` prints as ``0``). Every number and
JSON text rendered by ``payload_text``, ``explain`` and ``dependents`` passes
through these helpers so the Python package matches the npm kit byte for byte.
"""

from __future__ import annotations

import json
import math
import operator
from collections.abc import Mapping
from typing import Callable, List, Optional

# JavaScript's Number.MAX_SAFE_INTEGER is 2**53 - 1; payload_text historically
# allows exact integers up to abs(integer) <= 2**53.
MAX_SAFE_INTEGER = 2**53 - 1
_PAYLOAD_SAFE_INTEGER = 2**53


def number_text(value: float) -> str:
    """``value`` as JavaScript's ``Number::toString`` / ``JSON.stringify`` writes it.

    Both languages find the same shortest digits; only the layout differs
    (ECMAScript Number::toString).
    """
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    mantissa, _, exponent = repr(abs(value)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = (whole + fraction).lstrip("0").rstrip("0")
    # ECMAScript's n: the value is 0.DIGITS times ten to the power `point`.
    point = int(exponent or 0)
    if whole == "0":
        point -= len(fraction) - len(fraction.lstrip("0"))
    else:
        point += len(whole)
    count = len(digits)
    if count <= point <= 21:
        return sign + digits + "0" * (point - count)
    if 0 < point <= 21:
        return sign + digits[:point] + "." + digits[point:]
    if -6 < point <= 0:
        return sign + "0." + "0" * -point + digits
    shown = digits[0] + ("." + digits[1:] if count > 1 else "")
    power = point - 1
    return f"{sign}{shown}e{'+' if power > 0 else '-'}{abs(power)}"


def is_safe_integer(value: object) -> bool:
    """True when ``value`` would pass JavaScript's ``Number.isSafeInteger``."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return abs(value) <= MAX_SAFE_INTEGER
    if isinstance(value, float):
        return math.isfinite(value) and value.is_integer() and abs(value) <= MAX_SAFE_INTEGER
    return False


def as_pos_safe_integer(value: object) -> Optional[int]:
    """Return ``int(value)`` when ``value`` is a positive JavaScript safe integer, else None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if 0 < value <= MAX_SAFE_INTEGER else None
    if isinstance(value, float):
        if math.isfinite(value) and value.is_integer() and 0 < value <= MAX_SAFE_INTEGER:
            return int(value)
    return None


def is_pos_safe_integer(value: object) -> bool:
    """True when ``value`` is a positive JavaScript safe integer."""
    return as_pos_safe_integer(value) is not None


def is_finite_number(value: object) -> bool:
    """True when ``value`` would pass JavaScript's ``Number.isFinite``."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    if isinstance(value, float):
        return math.isfinite(value)
    return False


def js_show(value: object) -> str:
    """Match ``show = value => typeof value === 'string' ? JSON.stringify(value) : String(value)``."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return number_text(float(value)) if abs(value) >= 10**21 else str(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "NaN"
        if math.isinf(value):
            return "Infinity" if value > 0 else "-Infinity"
        return number_text(value)
    return str(value)


def _write_js_json(value: object, out: List[str], *, sort_keys: bool) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(json.dumps(value, ensure_ascii=False))
    elif isinstance(value, int):
        out.append(number_text(float(value)) if abs(value) >= 10**21 else str(value))
    elif isinstance(value, float):
        out.append(number_text(value) if math.isfinite(value) else "null")
    elif isinstance(value, (list, tuple)):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _write_js_json(item, out, sort_keys=sort_keys)
        out.append("]")
    elif isinstance(value, Mapping):
        out.append("{")
        keys = sorted(value.keys()) if sort_keys else list(value.keys())
        for index, key in enumerate(keys):
            if index:
                out.append(",")
            out.append(json.dumps(str(key), ensure_ascii=False))
            out.append(":")
            _write_js_json(value[key], out, sort_keys=sort_keys)
        out.append("}")
    else:
        raise TypeError(f"cannot serialize {type(value).__name__} as JSON")


def js_json(value: object, *, sort_keys: bool = False) -> str:
    """Compact JSON matching JavaScript's ``JSON.stringify`` byte for byte."""
    out: List[str] = []
    _write_js_json(value, out, sort_keys=sort_keys)
    return "".join(out)


def string_text(value: str, at: str, error_cls: Callable[[str], Exception]) -> str:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise error_cls(f"payload {at or 'value'} has a lone surrogate, which UTF-8 cannot carry") from None
    return json.dumps(value, ensure_ascii=False)


def _write_payload(value: object, at: str, out: List[str], error_cls: Callable[[str], Exception]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(string_text(value, at, error_cls))
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise error_cls(f"payload {at or 'value'} is not a finite number")
        out.append(number_text(value))
    elif isinstance(value, (list, tuple)):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _write_payload(item, f"{at}/{index}", out, error_cls)
        out.append("]")
    elif isinstance(value, Mapping):
        out.append("{")
        for index, (key, item) in enumerate(value.items()):
            if not isinstance(key, str):
                raise error_cls(f"payload {at or 'value'} has a key that is not a string: {key!r}")
            if index:
                out.append(",")
            out.append(string_text(key, at, error_cls))
            out.append(":")
            _write_payload(item, f"{at}/{key}", out, error_cls)
        out.append("}")
    else:
        _write_payload_integer(value, at, out, error_cls)


def _write_payload_integer(value: object, at: str, out: List[str], error_cls: Callable[[str], Exception]) -> None:
    """An int, or anything that is one (such as numpy.int64), as JSON."""
    try:
        integer = operator.index(value)  # type: ignore[arg-type]
    except TypeError:
        raise error_cls(f"payload {at or 'value'} cannot be sent as JSON: {type(value).__name__}") from None
    if abs(integer) > _PAYLOAD_SAFE_INTEGER:
        raise error_cls(f"payload {at or 'value'} is an integer JSON numbers cannot hold exactly")
    out.append(number_text(float(integer)))


def format_payload(payload: object, error_cls: Callable[[str], Exception]) -> str:
    out: List[str] = []
    _write_payload(payload, "", out, error_cls)
    return "".join(out)
