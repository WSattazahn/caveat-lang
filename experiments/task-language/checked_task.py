"""Verify an experimental build record against the bytes about to run."""
import hashlib
import json
from pathlib import Path
import re


def verify_task_binding(record, source, agent, component):
    if (not isinstance(record, dict) or record.get("schema") != "caveat-experimental-task-binding/1"
            or record.get("status") != "built" or not isinstance(record.get("taskSha256"), str)
            or re.fullmatch(r"[a-f0-9]{64}", record["taskSha256"]) is None
            or record.get("abilities") != []):
        raise ValueError("invalid checked task build record")
    if record.get("agent") != agent:
        raise ValueError("checked task agent mismatch")
    if record.get("programSha256") != hashlib.sha256(source.encode("utf-8")).hexdigest():
        raise ValueError("checked task program mismatch")
    if record.get("componentSha256") != hashlib.sha256(component).hexdigest():
        raise ValueError("checked task component mismatch")


def read_utf8(path):
    file = Path(path)
    data = file.read_bytes()
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError(f"Invalid UTF-8 in {file.name}") from None


def checked_component(path, source, agent):
    file = Path(path)
    record = json.loads(read_utf8(file.with_name("task-binding.json")))
    component = file.read_bytes()
    verify_task_binding(record, source, agent, component)
    return component
